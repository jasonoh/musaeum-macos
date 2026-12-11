// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportProgress } from '@shared/book.types'
import type { ShelfSummary } from '@shared/shelf.types'
import { useLibraryStore } from '@/stores/library.store'
import type { BulkEditProgress } from '@shared/bulk-edit.types'
import { useShelvesStore } from '@/stores/shelves.store'
import { useUIStore } from '@/stores/ui.store'
import { CARD_LINGER_MS, NOTED_CARD_LINGER_MS, useLibrary } from './useLibrary'

/**
 * The one hook that subscribes to main-process events, rendered for its
 * `shelves:changed` path (AC23) and its startup read. The stores are real; the
 * four actions this path calls are replaced with spies on them, so a case can
 * hold the shelf read open and see what runs before and after it. What those
 * actions *do* is decided by `src/stores/shelves.store.test.ts` and
 * `src/stores/library.store.test.ts`; that App mounts the hook, by
 * `src/App.test.tsx`.
 */

const shelf = (id: string): ShelfSummary => ({ id, name: id, kind: 'manual', count: 0 })
const BEFORE = [shelf('hook-shelf-before')]
const AFTER = [shelf('hook-shelf-before'), shelf('hook-shelf-made-elsewhere')]

/** The `shelves:changed` listener the hook registered, so a case can play main's event. */
let shelvesChanged: (() => void) | null
const releaseShelves = vi.fn()
const onChanged = vi.fn((cb: () => void) => {
  shelvesChanged = cb
  return releaseShelves
})
const load = vi.fn(() => Promise.resolve())
const reconcileScope = vi.fn()
const invalidate = vi.fn()
/** Resolves the shelf read a case left open; the read lands `AFTER` first. */
let finishShelfRead: () => void
const loadShelves = vi.fn(
  () =>
    new Promise<void>((resolve) => {
      finishShelfRead = () => {
        useShelvesStore.setState({ shelves: AFTER })
        resolve()
      }
    })
)

/** The `importProgress` listener the hook registered, so a case can play main's event. */
let importProgress: ((p: ImportProgress) => void) | null
const onImportProgress = (cb: (p: ImportProgress) => void) => {
  importProgress = cb
  return () => undefined
}

/** The `bulkEditProgress` listener the hook registered, and its release. */
let bulkEditProgress: ((p: BulkEditProgress) => void) | null
const releaseBulkEdit = vi.fn()
const onBulkEditProgress = (cb: (p: BulkEditProgress) => void) => {
  bulkEditProgress = cb
  return releaseBulkEdit
}

/** Every other `on.*` the hook subscribes to: registered, never fired here. */
const quiet = () => () => undefined

function Probe(): React.JSX.Element {
  useLibrary()
  return <p>library</p>
}

/** Mount, and settle the startup shelf read so a case starts from a quiet hook. */
async function mount() {
  const view = render(<Probe />)
  await act(async () => finishShelfRead())
  useShelvesStore.setState({ shelves: BEFORE })
  for (const spy of [load, loadShelves, reconcileScope, invalidate]) spy.mockClear()
  return view
}

/** Play main's `shelves:changed`, and land the shelf read it starts. */
async function changeShelves() {
  act(() => shelvesChanged!())
  await act(async () => finishShelfRead())
}

beforeEach(() => {
  shelvesChanged = null
  importProgress = null
  bulkEditProgress = null
  releaseBulkEdit.mockClear()
  releaseShelves.mockClear()
  onChanged.mockClear()
  for (const spy of [load, loadShelves, reconcileScope, invalidate]) spy.mockClear()
  useLibraryStore.setState({ books: [], activeShelfId: null, load, reconcileScope })
  useShelvesStore.setState({ shelves: BEFORE, load: loadShelves, invalidate })
  vi.stubGlobal('Musaeum', {
    metadata: { getConflictQueue: () => Promise.resolve([]) },
    shelves: { onChanged },
    on: {
      libraryChanged: quiet,
      conflictQueueUpdated: quiet,
      catalogRebuildProgress: quiet,
      bulkHydrateProgress: quiet,
      bulkEditProgress: onBulkEditProgress,
      importProgress: onImportProgress
    }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useLibraryStore.setState(useLibraryStore.getInitialState(), true)
  useShelvesStore.setState(useShelvesStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
})

describe('startup', () => {
  it('reads the shelf list once, so the sidebar is not empty on first paint', () => {
    render(<Probe />)
    expect(loadShelves).toHaveBeenCalledTimes(1)
  })
})

describe('shelves:changed (AC23)', () => {
  it('is subscribed to once, and let go of on unmount', async () => {
    const { unmount } = await mount()
    // A second listener would be a second reload path, and the first place a
    // change would be applied twice
    expect(onChanged).toHaveBeenCalledTimes(1)

    unmount()
    expect(releaseShelves).toHaveBeenCalledTimes(1)
  })

  it('drops the per-book cache and re-reads the list', async () => {
    await mount()
    await changeShelves()
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(loadShelves).toHaveBeenCalledTimes(1)
  })

  it('reconciles against the list it just read, not the one already in the store', async () => {
    await mount()
    act(() => shelvesChanged!())
    // The store still holds the previous change's list: reconciling now would
    // clear a scope whose shelf was created a moment ago
    expect(reconcileScope).not.toHaveBeenCalled()

    await act(async () => finishShelfRead())
    expect(reconcileScope).toHaveBeenCalledTimes(1)
    expect(reconcileScope).toHaveBeenCalledWith(AFTER.map((s) => s.id))
  })

  it('re-reads the rows of an open shelf, and leaves the library alone', async () => {
    await mount()
    useLibraryStore.setState({ activeShelfId: 'hook-shelf-before' })
    await changeShelves()
    expect(load).toHaveBeenCalledTimes(1)

    load.mockClear()
    useLibraryStore.setState({ activeShelfId: null })
    await changeShelves()
    expect(load).not.toHaveBeenCalled()
  })
})

describe('a finished import card (importProgress)', () => {
  const job = (extra: Partial<ImportProgress>): ImportProgress => ({
    jobId: 'job-1',
    fileName: 'not-an-epub.epub',
    bookId: 'book-1',
    step: 'done',
    ...extra
  })
  const cardIsUp = () => 'job-1' in useLibraryStore.getState().importJobs

  /** Play one finished event, then report whether the card is up just before and after each window. */
  async function lingerOf(progress: ImportProgress): Promise<'short' | 'long'> {
    await mount()
    vi.useFakeTimers()
    act(() => {
      importProgress!(progress)
    })
    act(() => {
      vi.advanceTimersByTime(CARD_LINGER_MS - 1)
    })
    expect(cardIsUp()).toBe(true)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    if (!cardIsUp()) return 'short'
    act(() => {
      vi.advanceTimersByTime(NOTED_CARD_LINGER_MS - CARD_LINGER_MS - 1)
    })
    expect(cardIsUp()).toBe(true)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(cardIsUp()).toBe(false)
    return 'long'
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stays up longer when the file’s metadata could not be read', async () => {
    expect(await lingerOf(job({ metadataUnreadable: true }))).toBe('long')
  })

  it('stays up longer when hydration found a possible duplicate', async () => {
    const duplicate = {
      existingBookId: 'other',
      existingTitle: 'Dune',
      existingAuthor: null,
      matchType: 'isbn' as const
    }
    expect(await lingerOf(job({ duplicate }))).toBe('long')
  })

  it('clears a card with no note at the usual time', async () => {
    expect(await lingerOf(job({}))).toBe('short')
  })

  it('clears a failed card at the usual time, flag or not — the note is not shown on it', async () => {
    expect(await lingerOf(job({ step: 'error', error: 'boom', metadataUnreadable: true }))).toBe(
      'short'
    )
  })
})

describe('bulkEditProgress (B4)', () => {
  const progress = (extra: Partial<BulkEditProgress>): BulkEditProgress => ({
    completed: 0,
    total: 3,
    changed: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    failedIds: [],
    running: true,
    ...extra
  })
  const notify = vi.fn()

  beforeEach(() => {
    notify.mockClear()
    useUIStore.setState({ notify })
  })

  it('holds the running job in the store, and clears it with one toast at the end', async () => {
    await mount()
    act(() => bulkEditProgress!(progress({ completed: 1, changed: 1 })))
    expect(useLibraryStore.getState().bulkEdit?.completed).toBe(1)
    expect(notify).not.toHaveBeenCalled()

    act(() => bulkEditProgress!(progress({ completed: 3, changed: 3, running: false })))
    expect(useLibraryStore.getState().bulkEdit).toBeNull()
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]![0].message).toBe('Edited 3 books')
  })

  it('adds the failed books to the selection and keeps what was selected (AC17)', async () => {
    const book = (id: string) => ({ id }) as never
    useLibraryStore.setState({ books: [book('a'), book('b'), book('c')] })
    useUIStore.getState().selectBook('a')
    await mount()
    act(() =>
      bulkEditProgress!(
        progress({
          completed: 3,
          failed: 2,
          failedIds: ['b', 'gone'],
          lastError: 'x',
          running: false
        })
      )
    )
    expect([...useUIStore.getState().selection.ids].sort()).toEqual(['a', 'b'])
  })

  it('lets go of the subscription on unmount', async () => {
    const { unmount } = await mount()
    unmount()
    expect(releaseBulkEdit).toHaveBeenCalledTimes(1)
  })
})
