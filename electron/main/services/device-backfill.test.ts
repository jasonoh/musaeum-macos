import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import { mobiFile } from '../../../test/helpers/mobi'
import {
  BACKFILL_MAX_BOOK_READS,
  bookStamp,
  readLibraryUuid,
  runBackfill,
  type BackfillInput,
  type BackfillOrphan,
  type LibraryReader
} from './device-backfill'
import {
  closeDb,
  getBackfillExamined,
  getBookDeviceIdentities,
  getBooks,
  getDb,
  insertBook,
  logDeviceTransfer,
  putBackfillExamined,
  putBookDeviceIdentity,
  updateBook
} from './db'
import * as nas from './nas-manager'

vi.mock('./nas-manager', async () => {
  const actual = await vi.importActual<typeof import('./nas-manager')>('./nas-manager')
  return { ...actual, isOnline: vi.fn(() => true), getLibraryRoot: vi.fn(() => null) }
})

const DEVICE = 'kindle:Kindle'
const AUTHOR = 'Zxq Author'
// 9 characters, so the fixture's NUL padding to a 4-byte boundary is real
const U1 = 'ident-one'
const U2 = 'ident-two'
const U3 = 'ident-thr'

/** The share the library lives on, per case. */
let share: string
/** Filesystem calls that reached the share, and how many of them were opens. */
let shareCalls: string[]
let shareOpens: number
/** When set, the next open on the share throws this many times. */
let failOpens = 0

const realOpen = fs.open
const realReaddir = fs.readdir
const realStat = fs.stat

/** Count — and optionally fail — every call that reaches the fake share. */
function watchShare(): void {
  const onShare = (p: unknown): boolean => String(p).startsWith(share)
  vi.spyOn(fs, 'open').mockImplementation(((p: never, flags?: never) => {
    if (onShare(p)) {
      shareCalls.push(`open ${String(p)}`)
      shareOpens++
      if (failOpens > 0) {
        failOpens--
        return Promise.reject(new Error('EIO: the share hiccuped'))
      }
    }
    return realOpen(p, flags)
  }) as typeof fs.open)
  vi.spyOn(fs, 'readdir').mockImplementation(((p: never, o?: never) => {
    if (onShare(p)) shareCalls.push(`readdir ${String(p)}`)
    return realReaddir(p, o)
  }) as typeof fs.readdir)
  vi.spyOn(fs, 'stat').mockImplementation(((p: never, o?: never) => {
    if (onShare(p)) shareCalls.push(`stat ${String(p)}`)
    return realStat(p, o)
  }) as typeof fs.stat)
}

beforeEach(() => {
  closeDb()
  const userData = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(userData, f), { force: true })
  }
  share = mkdtempSync(join(tmpdir(), 'musaeum-share-'))
  shareCalls = []
  shareOpens = 0
  failOpens = 0
  vi.mocked(nas.isOnline).mockReturnValue(true)
  vi.mocked(nas.getLibraryRoot).mockReturnValue(share)
  watchShare()
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(share, { recursive: true, force: true })
})

interface LibraryFiles {
  /** The EXTH 113 each cached format carries; `null` is a file with none. */
  azw3?: string | null
  mobi?: string | null
}

/**
 * A live book whose cached files sit on the share under names that are *not*
 * the canonical one — the lookup is by extension (invariant 2).
 */
function libraryBook(
  id: string,
  files: LibraryFiles,
  overrides: Partial<ReturnType<typeof makeBook>> = {}
): ReturnType<typeof makeBook> {
  const formats = (Object.keys(files) as ('azw3' | 'mobi')[]).sort()
  const book = {
    ...makeBook(id, `Zxq Title ${id}`),
    author: AUTHOR,
    formats: ['epub' as const, ...formats],
    fileSizeBytes: 1000,
    ...overrides
  }
  insertBook(book)
  const dir = join(share, book.nasPath!)
  mkdirSync(dir, { recursive: true })
  for (const format of formats) {
    const uuid = files[format]
    writeFileSync(
      join(dir, `renamed after import.${format}`),
      mobiFile({ title: book.title, author: AUTHOR, uuid: uuid ?? undefined })
    )
  }
  return book
}

function sentTo(id: string, format = 'azw3', device = DEVICE): void {
  logDeviceTransfer(id, device, device.slice(7), format)
}

function orphan(
  path: string,
  uuid: string,
  overrides: Partial<BackfillOrphan> = {}
): BackfillOrphan {
  return { path, size: 100, mtimeMs: 1000, uuid, author: AUTHOR, ...overrides }
}

/** The real author comparison is `device-manager`'s; this one is case-folding enough for fixtures. */
const authorKey = (a: string): string => a.toLowerCase()

function run(orphans: BackfillOrphan[], overrides: Partial<BackfillInput> = {}) {
  return runBackfill({
    deviceId: DEVICE,
    orphans,
    books: getBooks(),
    authorKey,
    isOnline: nas.isOnline,
    isConnected: () => true,
    ...overrides
  })
}

const rowsFor = (path: string): [string, string][] =>
  getBackfillExamined([path])
    .map((r) => [r.bookId, r.outcome] as [string, string])
    .sort()

const receipts = (): { bookId: string; uuid: string; source: string }[] =>
  (
    getDb().prepare('SELECT book_id, uuid, source FROM book_device_identity').all() as {
      book_id: string
      uuid: string
      source: string
    }[]
  ).map((r) => ({ bookId: r.book_id, uuid: r.uuid, source: r.source }))

describe('the backfill pass', () => {
  it('gives a retitled book the receipt of the unowned device file that carries its 113, and examines both copies as one group (AC1, AC2)', async () => {
    libraryBook('a', { azw3: U1 })
    sentTo('a')

    const report = await run([orphan('/d/Old Title.azw3', U1), orphan('/d/New Title.azw3', U1)])

    expect(receipts()).toEqual([{ bookId: 'a', uuid: U1, source: 'backfill' }])
    expect(report).toMatchObject({
      completed: true,
      orphans: 2,
      candidates: 1,
      read: 1,
      receipts: 1
    })
    expect(rowsFor('/d/Old Title.azw3')).toEqual([['a', 'matched']])
    expect(rowsFor('/d/New Title.azw3')).toEqual([['a', 'matched']])
    // One read for the book, however many device files carry the 113
    expect(shareOpens).toBe(1)
  })

  it('writes no receipt when the library file now carries another 113: the NAS file was replaced since the send (AC3)', async () => {
    libraryBook('a', { azw3: U2 })
    sentTo('a')

    const report = await run([orphan('/d/Old Title.azw3', U1)])

    expect(receipts()).toEqual([])
    expect(report.receipts).toBe(0)
    expect(rowsFor('/d/Old Title.azw3')).toEqual([['a', 'mismatch']])
  })

  it('records a library file with no 113, and a book with no such file, as what they are (AC3)', async () => {
    libraryBook('a', { azw3: null })
    libraryBook('b', {}, { formats: ['epub'] })
    sentTo('a')
    sentTo('b')

    await run([orphan('/d/x.azw3', U1)])

    expect(rowsFor('/d/x.azw3')).toEqual([
      ['a', 'noid'],
      ['b', 'nofile']
    ])
    expect(receipts()).toEqual([])
  })

  describe('an ambiguous device_history produces no receipt (AC4)', () => {
    it('refuses two live books whose library files carry the same 113 (a)', async () => {
      libraryBook('a', { azw3: U1 })
      libraryBook('b', { azw3: U1 })
      sentTo('a')
      sentTo('b')

      await run([orphan('/d/x.azw3', U1)])

      expect(receipts()).toEqual([])
      expect(rowsFor('/d/x.azw3')).toEqual([
        ['a', 'ambiguous'],
        ['b', 'ambiguous']
      ])
      expect(shareOpens).toBe(2)
    })

    it('reads nothing for history rows under another device id (b)', async () => {
      libraryBook('a', { azw3: U1 })
      sentTo('a', 'azw3', 'kindle:Kindle 2')

      await run([orphan('/d/x.azw3', U1)])

      expect(shareCalls).toEqual([])
      expect(receipts()).toEqual([])
    })

    it('reads nothing when the only history row is a failure (c)', async () => {
      libraryBook('a', { azw3: U1 })
      logDeviceTransfer('a', DEVICE, 'Kindle', 'azw3', 'copy failed')

      await run([orphan('/d/x.azw3', U1)])

      expect(shareCalls).toEqual([])
      expect(receipts()).toEqual([])
    })
  })

  describe('a pair is examined once (AC5, AC6)', () => {
    async function mismatchOnce(): Promise<void> {
      libraryBook('a', { azw3: U2 })
      sentTo('a')
      await run([orphan('/d/x.azw3', U1)])
      expect(shareOpens).toBe(1)
      shareCalls.length = 0
    }

    it('makes no read of the share at all for an already-examined pair (AC5)', async () => {
      await mismatchOnce()

      const report = await run([orphan('/d/x.azw3', U1)])

      // Not an open, not a readdir, not a stat
      expect(shareCalls).toEqual([])
      expect(report).toMatchObject({ completed: true, read: 0, cached: 1 })
    })

    it('reads again when the device file was rewritten, by size or by mtime (AC6a)', async () => {
      await mismatchOnce()

      await run([orphan('/d/x.azw3', U1, { size: 101 })])
      expect(shareOpens).toBe(2)
      await run([orphan('/d/x.azw3', U1, { size: 101, mtimeMs: 2000 })])
      expect(shareOpens).toBe(3)
    })

    it('reads again when the book gained a format, because its size and formats moved (AC6b)', async () => {
      await mismatchOnce()
      const before = getBooks()[0]!
      updateBook('a', { formats: ['epub', 'azw3', 'mobi'], fileSizeBytes: 2000 })
      expect(bookStamp(getBooks()[0]!)).not.toBe(bookStamp(before))

      await run([orphan('/d/x.azw3', U1)])

      expect(shareOpens).toBe(2)
    })

    it('does not read again for a retitle: it changes neither file’s 113 (AC6c)', async () => {
      await mismatchOnce()
      updateBook('a', { title: 'A Wholly New Title' })

      const report = await run([orphan('/d/x.azw3', U1)])

      expect(shareCalls).toEqual([])
      expect(report.cached).toBe(1)
    })
  })

  describe('while the share is away (AC7)', () => {
    it('reads nothing, records nothing, does not complete — and works once it is back', async () => {
      libraryBook('a', { azw3: U1 })
      sentTo('a')
      vi.mocked(nas.isOnline).mockReturnValue(false)

      const away = await run([orphan('/d/x.azw3', U1)])

      expect(away.completed).toBe(false)
      expect(shareCalls).toEqual([])
      expect(getBackfillExamined(['/d/x.azw3'])).toEqual([])
      expect(receipts()).toEqual([])

      vi.mocked(nas.isOnline).mockReturnValue(true)
      const back = await run([orphan('/d/x.azw3', U1)])

      expect(back.completed).toBe(true)
      expect(receipts()).toEqual([{ bookId: 'a', uuid: U1, source: 'backfill' }])
    })

    it('records nothing when the share goes away during the reads', async () => {
      libraryBook('a', { azw3: U1 })
      sentTo('a')
      const reader: LibraryReader = async (id, format) => {
        const read = await readLibraryUuid(id, format)
        vi.mocked(nas.isOnline).mockReturnValue(false)
        return read
      }

      const report = await run([orphan('/d/x.azw3', U1)], { readLibrary: reader })

      expect(report.completed).toBe(false)
      expect(getBackfillExamined(['/d/x.azw3'])).toEqual([])
      expect(receipts()).toEqual([])
    })

    it('stops at a disconnect, writing nothing', async () => {
      libraryBook('a', { azw3: U1 })
      sentTo('a')

      const report = await run([orphan('/d/x.azw3', U1)], { isConnected: () => false })

      expect(report.completed).toBe(false)
      expect(shareCalls).toEqual([])
      expect(receipts()).toEqual([])
    })
  })

  it('poisons nothing on a transient read failure, and succeeds on the next pass (AC8)', async () => {
    libraryBook('a', { azw3: U1 })
    sentTo('a')
    failOpens = 1

    const report = await run([orphan('/d/x.azw3', U1)])

    expect(report).toMatchObject({ completed: true, read: 1, failed: 1, receipts: 0 })
    expect(getBackfillExamined(['/d/x.azw3'])).toEqual([])
    expect(receipts()).toEqual([])

    const next = await run([orphan('/d/x.azw3', U1)])

    expect(next.receipts).toBe(1)
    expect(rowsFor('/d/x.azw3')).toEqual([['a', 'matched']])
  })

  it('does not call a group unambiguous while a candidate of it failed to read (AC4a, AC8)', async () => {
    // Both carry U1; b's read throws, so a's equality alone does not settle it
    libraryBook('a', { azw3: U1 })
    libraryBook('b', { azw3: U1 })
    sentTo('a')
    sentTo('b')
    const readLibrary = async (bookId: string, format: 'azw3' | 'mobi') => {
      if (bookId === 'b') throw new Error('share hiccup')
      return readLibraryUuid(bookId, format)
    }

    const report = await run([orphan('/d/x.azw3', U1)], { readLibrary })

    expect(report).toMatchObject({ completed: true, read: 2, failed: 1, receipts: 0 })
    expect(receipts()).toEqual([])
    expect(getBackfillExamined(['/d/x.azw3'])).toEqual([])

    // Once b reads, the 113 is held by two books and neither gets it
    await run([orphan('/d/x.azw3', U1)])
    expect(receipts()).toEqual([])
    expect(rowsFor('/d/x.azw3')).toEqual([
      ['a', 'ambiguous'],
      ['b', 'ambiguous']
    ])
  })

  describe('reads are bounded and deduplicated (AC9)', () => {
    it('reads at most the cap, most recently sent first, and the rest on the next pass', async () => {
      const total = BACKFILL_MAX_BOOK_READS + 50
      const ids = Array.from({ length: total }, (_, i) => `b${String(i).padStart(3, '0')}`)
      for (const id of ids) {
        libraryBook(id, { azw3: U2 })
        sentTo(id)
      }
      // Book i was sent i minutes into the epoch: the highest numbers are the newest
      const set = getDb().prepare('UPDATE device_history SET sent_at = ? WHERE book_id = ?')
      ids.forEach((id, i) => set.run(new Date(i * 60_000).toISOString(), id))

      const first = await run([orphan('/d/x.azw3', U1)])

      expect(shareOpens).toBe(BACKFILL_MAX_BOOK_READS)
      expect(first).toMatchObject({ read: BACKFILL_MAX_BOOK_READS, deferred: 50 })
      const done = new Set(getBackfillExamined(['/d/x.azw3']).map((r) => r.bookId))
      expect(done.size).toBe(BACKFILL_MAX_BOOK_READS)
      // The 50 oldest are the ones left over
      for (const id of ids.slice(0, 50)) expect(done.has(id)).toBe(false)

      shareCalls.length = 0
      shareOpens = 0
      const second = await run([orphan('/d/x.azw3', U1)])

      expect(shareOpens).toBe(50)
      expect(second).toMatchObject({ read: 50, deferred: 0, cached: BACKFILL_MAX_BOOK_READS })
    })

    it('reads a book that is a candidate for three orphans once', async () => {
      libraryBook('a', { azw3: U3 })
      sentTo('a')

      const report = await run([
        orphan('/d/one.azw3', U1),
        orphan('/d/two.azw3', U2),
        orphan('/d/three.azw3', U3)
      ])

      expect(shareOpens).toBe(1)
      expect(report.read).toBe(1)
      expect(receipts()).toEqual([{ bookId: 'a', uuid: U3, source: 'backfill' }])
      expect(rowsFor('/d/one.azw3')).toEqual([['a', 'mismatch']])
    })

    it('does not call a group unambiguous while a candidate of it is still unread', async () => {
      // a is read and carries U1; b, the oldest send, falls past the cap and might too
      libraryBook('a', { azw3: U1 })
      libraryBook('b', { azw3: U1 })
      sentTo('a')
      sentTo('b')
      for (let i = 0; i < BACKFILL_MAX_BOOK_READS - 1; i++) {
        libraryBook(`n${i}`, { azw3: U2 })
        sentTo(`n${i}`)
      }
      const set = getDb().prepare('UPDATE device_history SET sent_at = ? WHERE book_id = ?')
      set.run('2026-01-02T00:00:00.000Z', 'a')
      set.run('1970-01-01T00:00:00.000Z', 'b')
      getDb()
        .prepare(
          "UPDATE device_history SET sent_at = '2026-01-01T00:00:00.000Z' WHERE book_id LIKE 'n%'"
        )
        .run()

      const report = await run([orphan('/d/x.azw3', U1)])

      expect(report).toMatchObject({ read: BACKFILL_MAX_BOOK_READS, deferred: 1 })
      expect(receipts()).toEqual([])
      expect(rowsFor('/d/x.azw3').find(([id]) => id === 'a')).toBeUndefined()

      // Next pass, b is read too, the 113 is held by two books, and neither gets it
      await run([orphan('/d/x.azw3', U1)])
      expect(receipts()).toEqual([])
      expect(rowsFor('/d/x.azw3').filter(([, o]) => o === 'ambiguous')).toEqual([
        ['a', 'ambiguous'],
        ['b', 'ambiguous']
      ])
    })
  })

  describe('only unowned files for a 113 nobody claims are examined (AC10)', () => {
    it('skips an orphan whose 113 already has a receipt on a live book', async () => {
      libraryBook('a', { azw3: U1 })
      libraryBook('b', { azw3: U1 })
      sentTo('a')
      putBookDeviceIdentity('b', U1, 'sent')

      const report = await run([orphan('/d/x.azw3', U1)])

      expect(shareCalls).toEqual([])
      expect(report.orphans).toBe(0)
      expect(receipts()).toEqual([{ bookId: 'b', uuid: U1, source: 'sent' }])
    })

    it('does not let a receipt of a deleted book block the 113', async () => {
      libraryBook('a', { azw3: U1 })
      sentTo('a')
      putBookDeviceIdentity('gone', U1, 'sent')

      const report = await run([orphan('/d/x.azw3', U1)])

      expect(report.orphans).toBe(1)
      expect(
        receipts()
          .map((r) => [r.bookId, r.source])
          .sort()
      ).toEqual([
        ['a', 'backfill'],
        ['gone', 'sent']
      ])
    })
  })

  describe('the author gate and the format rule (AC11)', () => {
    it('does not read a candidate whose author differs from the device file’s', async () => {
      libraryBook('a', { azw3: U1 }, { author: 'Someone Else' })
      sentTo('a')

      await run([orphan('/d/x.azw3', U1)])

      expect(shareCalls).toEqual([])
      expect(getBackfillExamined(['/d/x.azw3'])).toEqual([])
    })

    it('has no candidates for a device file with no author', async () => {
      libraryBook('a', { azw3: U1 })
      sentTo('a')

      await run([orphan('/d/x.azw3', U1, { author: null })])

      expect(shareCalls).toEqual([])
    })

    it('reads only the format the history says was sent', async () => {
      // The .azw3 carries the device file's 113, but only a .mobi was sent
      libraryBook('a', { azw3: U1, mobi: U2 })
      sentTo('a', 'mobi')

      await run([orphan('/d/x.azw3', U1)])

      expect(shareOpens).toBe(1)
      expect(receipts()).toEqual([])
      expect(rowsFor('/d/x.azw3')).toEqual([['a', 'mismatch']])
    })

    it('finds the 113 in either of the formats that were sent', async () => {
      libraryBook('a', { azw3: U2, mobi: U1 })
      sentTo('a', 'azw3')
      sentTo('a', 'mobi')

      await run([orphan('/d/x.azw3', U1)])

      expect(shareOpens).toBe(2)
      expect(receipts()).toEqual([{ bookId: 'a', uuid: U1, source: 'backfill' }])
    })

    it('makes a pdf send no candidate', async () => {
      libraryBook('a', { azw3: U1 })
      sentTo('a', 'pdf')

      await run([orphan('/d/x.azw3', U1)])

      expect(shareCalls).toEqual([])
    })
  })

  it('does not write a receipt another book acquired while the pass was reading (AC13)', async () => {
    libraryBook('a', { azw3: U1 })
    libraryBook('z', { azw3: U2 }, { author: 'Nobody' })
    sentTo('a')
    // A send for another book lands between the plan and the write
    const reader: LibraryReader = async (id, format) => {
      const read = await readLibraryUuid(id, format)
      putBookDeviceIdentity('z', U1, 'sent')
      return read
    }

    await run([orphan('/d/x.azw3', U1)], { readLibrary: reader })

    expect(receipts()).toEqual([{ bookId: 'z', uuid: U1, source: 'sent' }])
    expect(rowsFor('/d/x.azw3')).toEqual([['a', 'declined']])
  })

  it('does not recreate a receipt the user undid, and reads nothing to find out (AC15)', async () => {
    libraryBook('a', { azw3: U1 })
    sentTo('a')
    await run([orphan('/d/x.azw3', U1)])
    expect(receipts()).toHaveLength(1)

    getDb().prepare("DELETE FROM book_device_identity WHERE source = 'backfill'").run()
    shareCalls.length = 0
    const report = await run([orphan('/d/x.azw3', U1)])

    expect(receipts()).toEqual([])
    expect(shareCalls).toEqual([])
    expect(report).toMatchObject({ read: 0, cached: 1, receipts: 0 })
    expect(rowsFor('/d/x.azw3')).toEqual([['a', 'matched']])
  })

  it('finds the file by extension, not by the canonical name (invariant 2)', async () => {
    // `libraryBook` names every file `renamed after import.<ext>`
    libraryBook('a', { azw3: U1 })
    sentTo('a')
    expect(await readLibraryUuid('a', 'azw3')).toEqual({ file: true, uuid: U1 })
    expect(await readLibraryUuid('a', 'mobi')).toEqual({ file: false })
  })

  it('leaves a pair examined at an older version of the row to be replaced, not duplicated', async () => {
    libraryBook('a', { azw3: U2 })
    sentTo('a')
    putBackfillExamined([
      { path: '/d/x.azw3', bookId: 'a', size: 1, mtimeMs: 1, bookStamp: 'old', outcome: 'mismatch' }
    ])

    await run([orphan('/d/x.azw3', U1)])

    expect(getBackfillExamined(['/d/x.azw3'])).toHaveLength(1)
    expect(getBookDeviceIdentities()).toEqual([])
  })
})
