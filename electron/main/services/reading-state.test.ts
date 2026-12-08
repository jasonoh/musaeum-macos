import { mkdtempSync, rmSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import { readCatalog, writeCatalog } from './catalog'
import { closeDb, getBook, insertBook, setReadingState, updateBook } from './db'
import * as librarySync from './library-sync'
import * as nas from './nas-manager'
import {
  flushPending,
  flushPendingBeforeQuit,
  nextReadStatus,
  noteStatusChange,
  resetForTests,
  saveProgress
} from './reading-state'

let root: string

async function seed(id: string, readStatus = 'unread' as const) {
  const book = { ...makeBook(id), readStatus }
  insertBook(book)
  const dir = join(root, 'books', id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(join(dir, 'metadata.json'), JSON.stringify({ id }))
  return dir
}

async function readJson(dir: string) {
  return JSON.parse(await fs.readFile(join(dir, 'metadata.json'), 'utf8'))
}

beforeEach(async () => {
  closeDb()
  const userData = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(userData, f), { force: true })
  }
  librarySync.resetForTests()
  resetForTests()
  root = mkdtempSync(join(tmpdir(), 'musaeum-reading-'))
  await nas.setLibraryRoot(root)
  await writeCatalog(root, [])
})

afterEach(async () => {
  // Stop the health-check/reconnect timers the offline test can arm — left
  // running, a pending reconnect fires after teardown and shells out to
  // `open -g smb://...` on the real machine.
  nas.stopHealthChecks()
  // Let any fire-and-forget catalog upsert queued by a final report land
  // before the temp root is removed, so it can't race a later test's rmSync.
  await librarySync.flushForTests()
  rmSync(root, { recursive: true, force: true })
})

describe('nextReadStatus', () => {
  it('starts a book reading on first progress', () => {
    expect(nextReadStatus('unread', 0.01)).toBe('reading')
  })

  it('finishes a book at 98%', () => {
    expect(nextReadStatus('reading', 0.98)).toBe('read')
  })

  it('never demotes a book already marked read', () => {
    // Manual override wins: reopening a finished book must not undo it
    expect(nextReadStatus('read', 0.05)).toBe('read')
  })
})

describe('saveProgress write tiering', () => {
  it('writes SQLite on every report but not the catalog', async () => {
    const dir = await seed('b1')
    await saveProgress({ bookId: 'b1', position: 'p1', percent: 0.1, final: false }, 1_000)

    expect(getBook('b1')?.readingState?.position).toBe('p1')
    await librarySync.flushForTests()
    expect((await readCatalog(root))?.books ?? []).toHaveLength(0)
    // First report is always past the interval, so metadata.json is written
    expect((await readJson(dir)).reading_state.position).toBe('p1')
  })

  it('does not rewrite metadata.json inside the throttle window', async () => {
    const dir = await seed('b2')
    await saveProgress({ bookId: 'b2', position: 'p1', percent: 0.1, final: false }, 1_000)
    await saveProgress({ bookId: 'b2', position: 'p2', percent: 0.2, final: false }, 6_000)

    expect(getBook('b2')?.readingState?.position).toBe('p2')
    expect((await readJson(dir)).reading_state.position).toBe('p1')
  })

  it('rewrites metadata.json once the throttle window passes', async () => {
    const dir = await seed('b3')
    await saveProgress({ bookId: 'b3', position: 'p1', percent: 0.1, final: false }, 1_000)
    await saveProgress({ bookId: 'b3', position: 'p2', percent: 0.2, final: false }, 40_000)

    expect((await readJson(dir)).reading_state.position).toBe('p2')
  })

  it('writes everything on a final report', async () => {
    const dir = await seed('b4')
    await saveProgress({ bookId: 'b4', position: 'p1', percent: 0.1, final: false }, 1_000)
    await saveProgress({ bookId: 'b4', position: 'p9', percent: 0.9, final: true }, 6_000)

    expect((await readJson(dir)).reading_state.position).toBe('p9')
    await librarySync.flushForTests()
    const cataloged = (await readCatalog(root))?.books.find((b) => b.id === 'b4')
    expect(cataloged?.readingState?.position).toBe('p9')
  })

  it('pushes a position without overwriting fields edited on another machine', async () => {
    await seed('b10')
    // Machine B edited this book after machine A's snapshot of it. Reading is
    // not an edit, so A's stale title/tags/rating must not ride along with
    // the position it pushes.
    await writeCatalog(root, [{ ...makeBook('b10', 'Edited On B'), tags: ['from-b'], rating: 5 }])

    await saveProgress({ bookId: 'b10', position: 'p1', percent: 0.5, final: true }, 1_000)
    await librarySync.flushForTests()

    const entry = (await readCatalog(root))?.books.find((b) => b.id === 'b10')
    expect(entry?.title).toBe('Edited On B')
    expect(entry?.tags).toEqual(['from-b'])
    expect(entry?.rating).toBe(5)
    // …while the reading fields it is actually responsible for do land
    expect(entry?.readingState?.position).toBe('p1')
    expect(entry?.readStatus).toBe('reading')
  })

  it('adds a book the catalog has never seen as a whole record', async () => {
    await seed('b11')
    await saveProgress({ bookId: 'b11', position: 'p1', percent: 0.5, final: true }, 1_000)
    await librarySync.flushForTests()

    const entry = (await readCatalog(root))?.books.find((b) => b.id === 'b11')
    expect(entry?.title).toBe('Book b11')
    expect(entry?.readingState?.position).toBe('p1')
  })

  it('advances read status as progress is saved', async () => {
    await seed('b5')
    await saveProgress({ bookId: 'b5', position: 'p1', percent: 0.1, final: false }, 1_000)
    expect(getBook('b5')?.readStatus).toBe('reading')

    await saveProgress({ bookId: 'b5', position: 'p2', percent: 0.99, final: true }, 40_000)
    expect(getBook('b5')?.readStatus).toBe('read')
  })

  it('stamps the status clock when it advances the status', async () => {
    await seed('b-clock')
    await saveProgress({ bookId: 'b-clock', position: 'p1', percent: 0.1, final: false }, 1_000)

    const book = getBook('b-clock')
    expect(book?.readStatus).toBe('reading')
    // The advance is a status change, so its clock is the same reading event
    expect(book?.readStatusAt).toBe(book?.readingState?.updatedAt)
  })

  it('clamps a percent outside 0-1', async () => {
    await seed('b6')
    await saveProgress({ bookId: 'b6', position: 'p1', percent: 1.5, final: false }, 1_000)
    expect(getBook('b6')?.readingState?.percent).toBe(1)
  })

  it('ignores a report for a book that no longer exists', async () => {
    await expect(
      saveProgress({ bookId: 'ghost', position: 'p1', percent: 0.1, final: false }, 1_000)
    ).resolves.toBeUndefined()
  })
})

describe('offline', () => {
  it('keeps recording position without touching the NAS', async () => {
    const dir = await seed('b7')
    // `nas.setLibraryRoot` only accepts a string path (verified against
    // nas-manager.ts), so offline is reached by pointing the root at a
    // directory that doesn't exist: checkHealth() fails isMounted() and
    // settles into 'disconnected', which is what saveProgress actually
    // branches on (nas.isOnline()) rather than the root itself.
    await nas.setLibraryRoot(join(root, 'does-not-exist'))
    // Prove the precondition actually holds — without this, a broken
    // setLibraryRoot substitution could silently leave the suite "online"
    // and the assertions below would pass for the wrong reason.
    expect(nas.isOnline()).toBe(false)

    // Distinguishes "write skipped" from "write attempted and failed silently
    // the same way": saveProgress's only failure path for writeMetadataJson
    // logs via console.warn (`[reading] could not write metadata.json...`).
    // If the `!nas.isOnline()` guard were removed, the code would still reach
    // an unwritable path, but it would ATTEMPT the write, hit ENOENT, and
    // warn — so asserting the warn was never called catches that regression
    // even though the other two assertions below would still hold either way.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await saveProgress({ bookId: 'b7', position: 'p1', percent: 0.3, final: false }, 1_000)

      // Reading is not interrupted by a dropped share
      expect(getBook('b7')?.readingState?.position).toBe('p1')
      expect((await readJson(dir)).reading_state).toBeUndefined()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('flushPending', () => {
  it('writes an unsaved position at quit', async () => {
    const dir = await seed('b8')
    await saveProgress({ bookId: 'b8', position: 'p1', percent: 0.1, final: false }, 1_000)
    await saveProgress({ bookId: 'b8', position: 'p2', percent: 0.2, final: false }, 6_000)

    await flushPending()

    expect((await readJson(dir)).reading_state.position).toBe('p2')
    await librarySync.flushForTests()
    const cataloged = (await readCatalog(root))?.books.find((b) => b.id === 'b8')
    expect(cataloged?.readingState?.position).toBe('p2')
  })

  it('does nothing when every book was already flushed', async () => {
    await seed('b9')
    await saveProgress({ bookId: 'b9', position: 'p1', percent: 0.1, final: true }, 1_000)
    await expect(flushPending()).resolves.toBeUndefined()
  })

  /**
   * The flush's job is to land a *position*. Re-deriving the status from a
   * report parked before the user's decision is what came back as "the three
   * reading books returned after a restart": the parked report said
   * `percent: 0.06` of a book that was Reading when it was parked, and the row
   * said Unread because the user had said so since.
   */
  it('does not re-derive the status from a report it replays', async () => {
    const dir = await seed('b-manual')
    // A page turn parks a report, and advances the status as it does so
    await saveProgress({ bookId: 'b-manual', position: 'p1', percent: 0.06, final: false }, 1_000)
    expect(getBook('b-manual')?.readStatus).toBe('reading')

    // …then the user decides otherwise, from the detail panel
    updateBook('b-manual', { readStatus: 'unread' })

    await flushPending()

    expect(getBook('b-manual')?.readStatus).toBe('unread')
    // And the flush still does its own job: the position reaches the file, and
    // the status it publishes is the row's, not the report's
    const written = await readJson(dir)
    expect(written.reading_state.position).toBe('p1')
    expect(written.read_status).toBe('unread')
  })

  /**
   * `reading_updated_at` is the clock adoption compares, so a position flushed
   * at quit must carry the time of the page turn it describes, not the time of
   * the quit. Stamped with `Date.now()`, a parked report outranked a genuinely
   * newer position from the other machine.
   */
  it('stamps a replayed position with its page turn, not the quit time', async () => {
    const dir = await seed('b-stamp')
    await saveProgress({ bookId: 'b-stamp', position: 'p1', percent: 0.1, final: false }, 1_000)
    await saveProgress({ bookId: 'b-stamp', position: 'p2', percent: 0.2, final: false }, 6_000)

    await flushPending()

    const expected = new Date(6_000).toISOString()
    expect(getBook('b-stamp')?.readingState?.updatedAt).toBe(expected)
    expect((await readJson(dir)).reading_state.updated_at).toBe(expected)
  })

  it('keeps the stamp of the latest report when a book is parked more than once', async () => {
    await seed('b-latest')
    await saveProgress({ bookId: 'b-latest', position: 'p1', percent: 0.1, final: false }, 2_000)
    await saveProgress({ bookId: 'b-latest', position: 'p2', percent: 0.2, final: false }, 9_000)
    await saveProgress({ bookId: 'b-latest', position: 'p3', percent: 0.3, final: false }, 12_000)

    await flushPending()

    expect(getBook('b-latest')?.readingState?.updatedAt).toBe(new Date(12_000).toISOString())
  })

  /**
   * Adoption reconciles a newer position from the other machine into SQLite
   * without touching the parked queue. Replaying the stale parked report over
   * it put this machine's older page back, under its own older stamp.
   */
  it('skips a parked report that a newer position in SQLite has superseded', async () => {
    await seed('b-adopted')
    await saveProgress(
      { bookId: 'b-adopted', position: 'p-ours', percent: 0.1, final: false },
      1_000
    )
    const theirs = new Date(50_000).toISOString()
    setReadingState('b-adopted', { position: 'p-theirs', percent: 0.4, updatedAt: theirs })

    await flushPending()

    expect(getBook('b-adopted')?.readingState).toMatchObject({
      position: 'p-theirs',
      updatedAt: theirs
    })
  })

  /**
   * A reader's last report can arrive while the quit flush is awaiting a
   * write. The flush used to snapshot the queue once, so a report that parked
   * after the snapshot was never written to the NAS.
   */
  it('writes a report that parked while the flush was running', async () => {
    await seed('b-first')
    await saveProgress({ bookId: 'b-first', position: 'p1', percent: 0.1, final: false }, 1_000)
    const late = await seed('b-late')
    await saveProgress({ bookId: 'b-late', position: 'p0', percent: 0.05, final: true }, 1_000)

    const flushing = flushPending() // suspended in b-first's metadata.json write
    // Inside the 30s throttle, so this parks synchronously rather than writing
    await saveProgress({ bookId: 'b-late', position: 'p-late', percent: 0.2, final: false }, 2_000)
    await flushing

    expect((await readJson(late)).reading_state.position).toBe('p-late')
  })

  /**
   * The replay is a final report, and a final report clears the book's parked
   * entry once its write lands. A newer report for the same book that parked
   * during that write is not the replay's to clear.
   */
  it("keeps a newer report that parked during its own book's replay", async () => {
    const dir = await seed('b-same')
    await saveProgress({ bookId: 'b-same', position: 'p1', percent: 0.1, final: false }, 1_000)

    const flushing = flushPending() // suspended in b-same's own replay write
    await saveProgress({ bookId: 'b-same', position: 'p2', percent: 0.2, final: false }, 2_000)
    await flushing

    expect((await readJson(dir)).reading_state.position).toBe('p2')
  })

  it('waits for the catalog write, not just metadata.json', async () => {
    const dir = await seed('b12')
    await saveProgress({ bookId: 'b12', position: 'p1', percent: 0.1, final: false }, 1_000)
    await saveProgress({ bookId: 'b12', position: 'p2', percent: 0.2, final: false }, 6_000)

    await flushPending()

    // Deliberately NO flushForTests() here. At quit there is no such step:
    // the moment this resolves, the handshake calls quit() and teardown
    // closes the database and exits. Awaiting a test-only helper would prove
    // a property the shipped path does not have.
    const cataloged = (await readCatalog(root))?.books.find((b) => b.id === 'b12')
    expect(cataloged?.readingState?.position).toBe('p2')
    expect((await readJson(dir)).reading_state.position).toBe('p2')
  })
})

describe('noteStatusChange', () => {
  /**
   * `read_status_at` is what adoption orders the *status* by, so a decision
   * that does not move it is a decision adoption cannot see — and moving the
   * *position* clock instead is what let a status decision drag an older
   * position with it (the residual slice 2 ends).
   */
  it('stamps the status clock, so adoption can order the decision', () => {
    insertBook(makeBook('nsc'))
    noteStatusChange('nsc', { readStatus: 'reading' }, makeBook('nsc'))

    const stamped = getBook('nsc')?.readStatusAt
    expect(stamped).toBeTruthy()
    expect(Number.isNaN(Date.parse(stamped!))).toBe(false)
    // The position clock is untouched: this was a status decision, not a page turn
    expect(getBook('nsc')?.readingState).toBeNull()
  })

  it('stamps nothing when the patch restates the row', () => {
    insertBook(makeBook('nsc-same')) // readStatus is 'unread'
    noteStatusChange('nsc-same', { readStatus: 'unread' }, makeBook('nsc-same'))

    expect(getBook('nsc-same')?.readStatusAt).toBeNull()
  })
})

describe('flushPendingBeforeQuit', () => {
  it('resolves once the flush completes, well inside the timeout', async () => {
    await expect(flushPendingBeforeQuit(1_000, () => Promise.resolve())).resolves.toBeUndefined()
  })

  it('lands the catalog write through the real default flush, inside the timeout', async () => {
    await seed('b13')
    await saveProgress({ bookId: 'b13', position: 'p1', percent: 0.1, final: false }, 1_000)
    await saveProgress({ bookId: 'b13', position: 'p2', percent: 0.2, final: false }, 6_000)

    // Only a timeout is passed, so this exercises the production `flushPending`
    // — the catalog write must land inside the existing 3s bound, with no
    // second timer of its own.
    await flushPendingBeforeQuit(1_000)

    const cataloged = (await readCatalog(root))?.books.find((b) => b.id === 'b13')
    expect(cataloged?.readingState?.position).toBe('p2')
  })

  it('does not wait for a stalled flush — quit is never blocked by a dead NAS write', async () => {
    const hangingFlush = () => new Promise<void>(() => undefined) // never settles
    const start = Date.now()
    await flushPendingBeforeQuit(30, hangingFlush)
    // Generous slack for CI scheduling jitter; a real hang would be >>100ms late.
    expect(Date.now() - start).toBeLessThan(500)
  })

  it('propagates a flush rejection rather than hanging or swallowing it', async () => {
    const failingFlush = () => Promise.reject(new Error('nas write failed'))
    await expect(flushPendingBeforeQuit(1_000, failingFlush)).rejects.toThrow('nas write failed')
  })
})
