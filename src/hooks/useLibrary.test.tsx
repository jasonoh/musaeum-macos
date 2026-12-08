// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ShelfSummary } from '@shared/shelf.types'
import { useLibraryStore } from '@/stores/library.store'
import { useShelvesStore } from '@/stores/shelves.store'
import { useLibrary } from './useLibrary'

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
      importProgress: quiet
    }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useLibraryStore.setState(useLibraryStore.getInitialState(), true)
  useShelvesStore.setState(useShelvesStore.getInitialState(), true)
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
