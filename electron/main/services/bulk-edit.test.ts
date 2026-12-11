import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Book } from '@shared/book.types'
import type { BulkEditOps, BulkEditProgress } from '@shared/bulk-edit.types'
import { makeBook } from '../../../test/helpers/book'
import * as bookFiles from './book-files'
import * as sidecar from './sidecar'
import { writeCatalog } from './catalog'
import { closeDb, getBook, insertBook } from './db'
import * as db from './db'
import * as events from './events'
import * as importer from './importer'
import * as librarySync from './library-sync'
import * as nas from './nas-manager'
import { resetForTests as resetHydrate, startBulkHydrate } from './bulk-hydrate'
import * as bulkHydrate from './bulk-hydrate'
import { CHUNK, cancelBulkEdit, flushForTests, resetForTests, startBulkEdit } from './bulk-edit'

// The real `assertAvailable` starts the sidecar; see bulk-hydrate.test.ts
vi.mock('./sidecar', () => ({ assertAvailable: vi.fn() }))

let root: string
/** Everything observable, in the order it happened: `w:id` file written, `u:id` catalog upsert. */
let log: string[]
let upserts: Book[][]
let written: Book[]
let rejectFor: Set<string>

const TAG: BulkEditOps = { addTags: ['Sci-Fi'] }

function seed(id: string, over: Partial<Book> = {}): Book {
  const book = { ...makeBook(id), ...over }
  insertBook(book)
  return book
}

function seedMany(n: number, over: Partial<Book> = {}): string[] {
  return Array.from({ length: n }, (_, i) => {
    const id = `b${String(i).padStart(4, '0')}`
    seed(id, over)
    return id
  })
}

async function run(ids: string[], ops: BulkEditOps): Promise<void> {
  startBulkEdit(ids, ops)
  await flushForTests()
}

function progressEvents(spy: { mock: { calls: unknown[][] } }): BulkEditProgress[] {
  return spy.mock.calls
    .filter(([channel]) => channel === 'bulkEditProgress')
    .map(([, payload]) => payload as BulkEditProgress)
}

beforeEach(async () => {
  closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
  librarySync.resetForTests()
  resetForTests()
  resetHydrate()
  root = mkdtempSync(join(tmpdir(), 'musaeum-bulk-edit-'))
  await nas.setLibraryRoot(root)
  await writeCatalog(root, [])

  log = []
  upserts = []
  written = []
  rejectFor = new Set()
  vi.spyOn(importer, 'writeMetadataJson').mockImplementation(async (_dir, book) => {
    await Promise.resolve()
    if (rejectFor.has(book.id)) throw new Error(`disk full for ${book.id}`)
    log.push(`w:${book.id}`)
    written.push(book)
  })
  vi.spyOn(librarySync, 'upsertCatalog').mockImplementation((books) => {
    upserts.push(books)
    for (const b of books) log.push(`u:${b.id}`)
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(sidecar.assertAvailable).mockReset()
  await librarySync.flushForTests()
  rmSync(root, { recursive: true, force: true })
})

describe('what a bulk edit writes', () => {
  it('builds each patch from the row as it is when that book is reached (AC2)', async () => {
    seed('a')
    seed('b', { tags: ['old'] })
    // A fetch lands on b while the job is busy with a
    vi.mocked(importer.writeMetadataJson).mockImplementationOnce(async () => {
      db.updateBook('b', { tags: ['old', 'landed'] })
    })

    await run(['a', 'b'], TAG)

    expect(getBook('b')!.tags).toEqual(['old', 'landed', 'Sci-Fi'])
  })

  it('leaves a book the patch would not change untouched: no write, clock, claim or count (AC3)', async () => {
    seed('a', { tags: ['sci-fi'], lastModified: '2020-01-01T00:00:00.000Z' })
    const spy = vi.spyOn(events, 'broadcast')

    await run(['a'], TAG)

    const book = getBook('a')!
    expect(book.lastModified).toBe('2020-01-01T00:00:00.000Z')
    expect(book.ownedFields).toEqual({})
    expect(book.tags).toEqual(['sci-fi'])
    expect(importer.writeMetadataJson).not.toHaveBeenCalled()
    expect(progressEvents(spy).at(-1)).toMatchObject({ unchanged: 1, changed: 0 })
  })

  it('claims tags and series on the books it changed, and a status takes no claim (AC8)', async () => {
    seed('a')
    seed('b')

    await run(['a'], { addTags: ['x'], series: { name: 'Saga' } })
    await run(['b'], { readStatus: 'read' })

    expect(Object.keys(getBook('a')!.ownedFields).sort()).toEqual(['series', 'tags'])
    expect(getBook('b')!.ownedFields).toEqual({})
  })

  it('stamps the status clock, carries the status in metadata.json, and leaves the position alone (AC8)', async () => {
    const readingState = {
      position: 'epubcfi(/6/2)',
      percent: 0.4,
      updatedAt: '2020-02-02T00:00:00.000Z'
    }
    seed('a', { readingState })

    await run(['a'], { readStatus: 'read' })

    const book = getBook('a')!
    expect(book.readStatusAt).not.toBeNull()
    expect(book.readingState).toEqual(readingState)
    expect(written[0]).toMatchObject({ readStatus: 'read', readStatusAt: book.readStatusAt })
  })

  it('never renames a book or writes a title or author (AC6)', async () => {
    seed('a', { title: 'Keep', tags: ['t'] })
    const rename = vi.spyOn(bookFiles, 'renameToTitle')

    await run(['a'], {
      addTags: ['n'],
      removeTags: ['t'],
      series: { name: 'S' },
      readStatus: 'read'
    })

    expect(rename).not.toHaveBeenCalled()
    expect(getBook('a')).toMatchObject({ title: 'Keep', author: null, sortTitle: null })
  })

  it('counts a book that is gone or has no files as skipped, not failed', async () => {
    seed('a', { nasPath: null })
    const spy = vi.spyOn(events, 'broadcast')

    await run(['a', 'missing'], TAG)

    expect(progressEvents(spy).at(-1)).toMatchObject({ skipped: 2, failed: 0, completed: 2 })
    expect(importer.writeMetadataJson).not.toHaveBeenCalled()
  })
})

describe('the catalog', () => {
  it('upserts a book only after its metadata.json write resolved (AC7, invariant 1)', async () => {
    const ids = seedMany(CHUNK + 1)
    const resolved = new Set<string>()
    vi.mocked(importer.writeMetadataJson).mockImplementation(async (_dir, book) => {
      await Promise.resolve()
      resolved.add(book.id)
    })
    const early: string[] = []
    vi.mocked(librarySync.upsertCatalog).mockImplementation((books) => {
      for (const b of books) if (!resolved.has(b.id)) early.push(b.id)
    })

    await run(ids, TAG)

    expect(early).toEqual([])
  })

  it('upserts in chunks, never once per book (AC7)', async () => {
    const ids = seedMany(250)

    await run(ids, TAG)

    expect(upserts.length).toBeLessThanOrEqual(Math.ceil(250 / CHUNK) + 1)
    expect(Math.max(...upserts.map((u) => u.length))).toBeLessThanOrEqual(CHUNK)
    expect(upserts.flat()).toHaveLength(250)
  })

  it('upserts the books that were written before an offline stop, not none', async () => {
    seed('a')
    seed('b')
    vi.spyOn(nas, 'isOnline').mockReturnValueOnce(true).mockReturnValue(false)

    await run(['a', 'b'], TAG)

    expect(upserts.flat().map((b) => b.id)).toEqual(['a'])
  })

  it('broadcasts libraryChanged once, after the last upsert and before the final report (AC13, AC14)', async () => {
    const ids = seedMany(CHUNK + 10)
    vi.spyOn(events, 'broadcast').mockImplementation((channel, payload) => {
      if (channel === 'libraryChanged') log.push('libraryChanged')
      if (channel === 'bulkEditProgress' && !(payload as BulkEditProgress).running)
        log.push('final')
    })

    await run(ids, TAG)

    expect(log.filter((e) => e === 'libraryChanged')).toHaveLength(1)
    const last = log.length - 1
    expect(log.slice(-2)).toEqual(['libraryChanged', 'final'])
    expect(log.lastIndexOf('libraryChanged')).toBe(last - 1)
    expect(log.slice(0, last - 1).filter((e) => e.startsWith('u:'))).toHaveLength(CHUNK + 10)
  })

  it('reloads nothing and upserts nothing when no book changed', async () => {
    seed('a', { tags: ['sci-fi'] })
    const spy = vi.spyOn(events, 'broadcast')

    await run(['a'], TAG)

    expect(spy.mock.calls.map(([c]) => c)).not.toContain('libraryChanged')
    expect(upserts).toEqual([])
  })
})

describe('a failed book', () => {
  const OPS: BulkEditOps = { addTags: ['x'], series: { name: 'S' }, readStatus: 'read' }
  const STAMP = '2020-03-03T00:00:00.000Z'
  const before: Partial<Book> = {
    tags: ['keep'],
    seriesName: 'Old',
    seriesIndex: 3,
    seriesTotal: 9,
    readStatus: 'reading',
    readStatusAt: STAMP,
    ownedFields: { tags: STAMP },
    lastModified: STAMP
  }

  it('is restored: patched columns, claims, status clock and last_modified (AC9)', async () => {
    seed('a', before)
    rejectFor.add('a')

    await run(['a'], OPS)

    const book = getBook('a')!
    expect(book).toMatchObject({
      tags: ['keep'],
      seriesName: 'Old',
      seriesIndex: 3,
      seriesTotal: 9,
      readStatus: 'reading'
    })
    expect(book.ownedFields).toEqual({ tags: STAMP })
    expect(book.readStatusAt).toBe(STAMP)
    expect(book.lastModified).toBe(STAMP)
  })

  it('is counted with its reason while the others are written and the job goes on (AC9)', async () => {
    seed('a')
    seed('b')
    seed('c')
    rejectFor.add('b')
    const spy = vi.spyOn(events, 'broadcast')

    await run(['a', 'b', 'c'], TAG)

    expect(progressEvents(spy).at(-1)).toMatchObject({
      completed: 3,
      changed: 2,
      failed: 1,
      failedIds: ['b'],
      lastError: 'disk full for b'
    })
    expect(getBook('a')!.tags).toEqual(['Sci-Fi'])
    expect(getBook('c')!.tags).toEqual(['Sci-Fi'])
    expect(upserts.flat().map((b) => b.id)).toEqual(['a', 'c'])
  })

  it('does not abort the job when the restore itself fails', async () => {
    seed('a')
    seed('b')
    rejectFor.add('a')
    // Only the restore calls this: the ops below carry no read status
    vi.spyOn(db, 'touchReadStatusAt').mockImplementation(() => {
      throw new Error('db locked')
    })
    const spy = vi.spyOn(events, 'broadcast')

    await run(['a', 'b'], TAG)

    expect(progressEvents(spy).at(-1)).toMatchObject({ completed: 2, changed: 1, failed: 1 })
    expect(getBook('b')!.tags).toEqual(['Sci-Fi'])
  })
})

describe('stopping', () => {
  it('stops when the library drops, leaving the rest untouched and uncounted as failures (AC10)', async () => {
    seed('a')
    seed('b')
    seed('c')
    vi.spyOn(nas, 'isOnline').mockReturnValueOnce(true).mockReturnValue(false)
    const spy = vi.spyOn(events, 'broadcast')

    await run(['a', 'b', 'c'], TAG)

    expect(progressEvents(spy).at(-1)).toMatchObject({
      completed: 1,
      changed: 1,
      failed: 0,
      stopped: 'offline'
    })
    expect(getBook('b')!.tags).toEqual([])
    expect(getBook('c')!.tags).toEqual([])
  })

  it('refuses to start while offline, with the library state’s own sentence (AC10)', () => {
    vi.spyOn(nas, 'assertOnline').mockImplementation(() => {
      throw new Error('Library is offline')
    })
    expect(() => startBulkEdit(['a'], TAG)).toThrow('Library is offline')
  })

  it('finishes the book in flight on cancel and starts no other (AC12)', async () => {
    seed('a')
    seed('b')
    seed('c')
    const spy = vi.spyOn(events, 'broadcast')

    startBulkEdit(['a', 'b', 'c'], TAG)
    cancelBulkEdit()
    await flushForTests()

    expect(progressEvents(spy).at(-1)).toMatchObject({
      completed: 1,
      changed: 1,
      stopped: 'canceled'
    })
    expect(getBook('a')!.tags).toEqual(['Sci-Fi'])
    expect(getBook('b')!.tags).toEqual([])
  })
})

describe('one bulk job at a time (AC11)', () => {
  it('refuses a second bulk edit while one runs', async () => {
    seed('a')
    startBulkEdit(['a'], TAG)
    expect(() => startBulkEdit(['a'], TAG)).toThrow(/already running/i)
    await flushForTests()
  })

  it('refuses a bulk edit while a bulk refresh runs', async () => {
    seed('a')
    vi.spyOn(importer, 'hydrate').mockResolvedValue({ ok: true, changed: [], conflicts: 0 })
    startBulkHydrate(['a'])
    expect(() => startBulkEdit(['a'], TAG)).toThrow(/refresh is running/i)
    await bulkHydrate.flushForTests()
  })

  it('refuses a bulk refresh while a bulk edit runs', async () => {
    seed('a')
    startBulkEdit(['a'], TAG)
    expect(() => startBulkHydrate(['a'])).toThrow(/bulk edit is running/i)
    await flushForTests()
  })

  it('lets the next job start once the first has finished', async () => {
    seed('a')
    await run(['a'], TAG)
    vi.spyOn(importer, 'hydrate').mockResolvedValue({ ok: true, changed: [], conflicts: 0 })
    expect(() => startBulkHydrate(['a'])).not.toThrow()
    await bulkHydrate.flushForTests()
    expect(() => startBulkEdit(['a'], TAG)).not.toThrow()
    await flushForTests()
  })
})

describe('progress (AC14)', () => {
  it('is monotonic, ends at the total, and reports running: false exactly once, last', async () => {
    const ids = seedMany(7)
    seed('dup', { tags: ['sci-fi'] })
    const spy = vi.spyOn(events, 'broadcast')

    await run([...ids, 'dup', 'gone'], TAG)

    const events_ = progressEvents(spy)
    expect(events_[0]).toMatchObject({ completed: 0, total: 9, running: true })
    const done = events_.map((p) => p.completed)
    expect(done).toEqual([...done].sort((x, y) => x - y))
    expect(events_.filter((p) => !p.running)).toHaveLength(1)
    expect(events_.at(-1)).toMatchObject({ running: false, completed: 9, total: 9 })
    expect(events_.at(-1)).toMatchObject({ changed: 7, unchanged: 1, skipped: 1, failed: 0 })
  })

  it('sends each event its own failedIds, so a later failure cannot rewrite an earlier frame', async () => {
    seed('a')
    seed('b')
    rejectFor.add('a')
    rejectFor.add('b')
    const spy = vi.spyOn(events, 'broadcast')

    await run(['a', 'b'], TAG)

    expect(progressEvents(spy).map((p) => p.failedIds.length)).toEqual([0, 1, 2, 2])
  })
})
