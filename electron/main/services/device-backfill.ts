import type { Book } from '@shared/book.types'
import { resolveBookFile } from './book-bytes'
import * as db from './db'
import { readEmbeddedIdentity } from './mobi-header'

/**
 * Backfilling the EXTH 113 receipt for books sent before receipts existed
 * (`docs/superpowers/specs/2026-12-06-device-presence-backfill-design.md`).
 *
 * A send now records the identity it put on the device (`book_device_identity`,
 * migration 010), but a book sent before that has no receipt, so a retitle plus
 * an unplug reads it as absent. This pass gives such a book a receipt — written
 * with `source = 'backfill'` and trusted exactly like a sent one — when, and only
 * when, a device file nothing else owns carries the same EXTH 113 as the book's
 * own library `.azw3`/`.mobi`.
 *
 * It writes **rows and nothing else**. Which device file carries which book stays
 * the one match rule's business (`pathsCarryingBook`); this module cannot add a
 * second one, and it imports nothing from `device-manager` (which schedules it) —
 * what it needs from there arrives in the input, the way `fillDeviceCovers`'s does.
 *
 * Every narrowing key is a cost filter and may be wrong in the safe direction: a
 * renamed volume, an edited author or a missing history row each leave a book
 * absent, as it is today, and never credit the wrong one. Correctness is the
 * final equality of two EXTH 113s plus the match rule's own guards.
 */

/** Distinct library books read per pass; the rest wait for the next connect. */
export const BACKFILL_MAX_BOOK_READS = 200

/**
 * Library files read at once. The share, not the device, is the contended
 * resource here, so this is half the header pass's pool.
 */
const BACKFILL_WORKERS = 4

/** A device file nothing owns, as the identity pass read it. */
export interface BackfillOrphan {
  path: string
  /** The device file's size and mtime — the other half of an examined pair's key. */
  size: number
  mtimeMs: number
  /** Its EXTH 113, already normalized and never empty. */
  uuid: string
  /** Its EXTH 100, as cached. A file with none has no candidates. */
  author: string | null
}

/** What one read of a library file found. A throw means "could not read", not "no". */
export type LibraryRead = { file: false } | { file: true; uuid: string | null }

export type LibraryReader = (bookId: string, format: 'azw3' | 'mobi') => Promise<LibraryRead>

export interface BackfillInput {
  deviceId: string
  /** The orphans of this device in the current scan. */
  orphans: BackfillOrphan[]
  /** Every live library book. */
  books: Book[]
  /** The match rule's author comparison (order-insensitive); lives in `device-manager`. */
  authorKey: (author: string) => string
  /** Whether the share is up. The pass reads nothing and records nothing while it is not. */
  isOnline: () => boolean
  /** Whether the device is still connected; checked before each read. */
  isConnected: () => boolean
  /** Reads a library file's 113. Defaults to the real one; a test may count or fail it. */
  readLibrary?: LibraryReader
}

/** What one pass did. Every count except `orphans` and `candidates` is zero until the pass runs. */
export interface BackfillReport {
  /** True when the pass ran to the end online and connected — the caller marks the connection done. */
  completed: boolean
  /** Unowned device files carrying a 113 nobody holds a receipt for. */
  orphans: number
  /** Distinct books that are a candidate for at least one orphan. */
  candidates: number
  /** Books whose library file was read this pass. */
  read: number
  /** Receipts written. */
  receipts: number
  /** Pairs already examined at the current versions, which cost no read. */
  cached: number
  /** Books left for the next connect by the cap. */
  deferred: number
  /** Books whose read threw; nothing is recorded for them. */
  failed: number
}

/** The book half of an examined pair's key: its size and its formats as a set. */
export function bookStamp(book: Book): string {
  return `${book.fileSizeBytes ?? ''}|${[...book.formats].sort((a, b) => a.localeCompare(b)).join(',')}`
}

/** The real reader: the cached file found by extension, its header read for the 113. */
export const readLibraryUuid: LibraryReader = async (bookId, format) => {
  const path = await resolveBookFile(bookId, format)
  if (!path) return { file: false }
  const identity = await readEmbeddedIdentity(path)
  return { file: true, uuid: db.normalizeDeviceUuid(identity?.uuid) }
}

/** What reading a candidate book's sent formats found, folded over the formats. */
interface BookRead {
  uuids: Set<string>
  anyFile: boolean
  failed: boolean
}

type PairKind = 'equal' | 'mismatch' | 'noid' | 'nofile' | 'failed'

/** A (device file, book) pair, and the examination that is on record for it, if one is current. */
interface Pair {
  orphan: BackfillOrphan
  book: Book
  stamp: string
  cached: db.BackfillOutcome | null
}

const EQUAL_OUTCOMES: ReadonlySet<db.BackfillOutcome> = new Set([
  'matched',
  'ambiguous',
  'declined'
])

function emptyReport(): BackfillReport {
  return {
    completed: false,
    orphans: 0,
    candidates: 0,
    read: 0,
    receipts: 0,
    cached: 0,
    deferred: 0,
    failed: 0
  }
}

/** The 113s held by a receipt on a live book. */
function claimedUuids(live: Map<string, Book>): Set<string> {
  const claimed = new Set<string>()
  for (const { bookId, uuid } of db.getBookDeviceIdentities()) {
    if (live.has(bookId)) claimed.add(uuid)
  }
  return claimed
}

function kindFor(read: BookRead, uuid: string): PairKind {
  if (read.uuids.has(uuid)) return 'equal'
  if (read.failed) return 'failed'
  if (read.uuids.size > 0) return 'mismatch'
  return read.anyFile ? 'noid' : 'nofile'
}

/**
 * One pass over one device. Never throws on a read: a failure costs a book its
 * receipt for this connection and nothing else (invariant 12).
 *
 * In order: the orphans nobody holds a receipt for; the live books
 * `device_history` says were sent here whose author is the orphan's; the pairs
 * not already examined at the current versions; at most `BACKFILL_MAX_BOOK_READS`
 * of those books read, most recently sent first; then a decision per group of
 * orphans sharing one 113. Nothing is read while the share is down, and a pass
 * that was interrupted records nothing, because offline is not an examination.
 */
export async function runBackfill(input: BackfillInput): Promise<BackfillReport> {
  const report = emptyReport()
  if (!input.isOnline()) return report

  const live = new Map(input.books.map((book) => [book.id, book]))
  const readLibrary = input.readLibrary ?? readLibraryUuid

  // A 113 somebody already holds a receipt for cannot improve, and one slice 1's
  // guards declined stays declined: a receipt must not be born inert
  const claimed = claimedUuids(live)
  const orphans = input.orphans.filter((o) => !claimed.has(o.uuid))
  report.orphans = orphans.length

  const sent = new Map(
    db
      .getBackfillCandidates(input.deviceId)
      .filter((c) => live.has(c.bookId))
      .map((c) => [c.bookId, c])
  )
  if (!orphans.length || !sent.size) {
    report.completed = true
    return report
  }

  const rows = new Map<string, db.BackfillExamined>()
  for (const row of db.getBackfillExamined(orphans.map((o) => o.path))) {
    rows.set(`${row.path}\u0000${row.bookId}`, row)
  }

  const pairs: Pair[] = []
  for (const orphan of orphans) {
    if (!orphan.author) continue
    const wanted = input.authorKey(orphan.author)
    for (const candidate of sent.values()) {
      const book = live.get(candidate.bookId)!
      if (!book.author || input.authorKey(book.author) !== wanted) continue
      const stamp = bookStamp(book)
      const found = rows.get(`${orphan.path}\u0000${book.id}`)
      const row =
        found &&
        found.size === orphan.size &&
        found.mtimeMs === orphan.mtimeMs &&
        found.bookStamp === stamp
          ? found
          : null
      if (row) report.cached++
      pairs.push({ orphan, book, stamp, cached: row?.outcome ?? null })
    }
  }
  report.candidates = new Set(pairs.map((p) => p.book.id)).size

  // Only a pair with no current examination costs a read, and a book that is a
  // candidate for three orphans is read once
  const pendingBooks = [...new Set(pairs.filter((p) => !p.cached).map((p) => p.book.id))].sort(
    (a, b) => (sent.get(b)!.lastSentAt > sent.get(a)!.lastSentAt ? 1 : -1)
  )
  const toRead = pendingBooks.slice(0, BACKFILL_MAX_BOOK_READS)
  report.deferred = pendingBooks.length - toRead.length

  const reads = new Map<string, BookRead>()
  let aborted = false
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      if (aborted || !input.isConnected()) {
        aborted = true
        return
      }
      const bookId = toRead[next++]
      if (!bookId) return
      const read: BookRead = { uuids: new Set(), anyFile: false, failed: false }
      for (const format of sent.get(bookId)!.formats) {
        try {
          const found = await readLibrary(bookId, format)
          if (!found.file) continue
          read.anyFile = true
          if (found.uuid) read.uuids.add(found.uuid)
        } catch {
          // A share hiccup is not a fact about the book: nothing is recorded, so
          // the next connect reads it again
          read.failed = true
        }
      }
      reads.set(bookId, read)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(BACKFILL_WORKERS, toRead.length) }, () => worker())
  )

  // A share that went away mid-pass answers "no such file" for everything after
  // it, which is not an examination either
  if (aborted || !input.isOnline() || !input.isConnected()) return report
  report.read = reads.size
  for (const read of reads.values()) if (read.failed) report.failed++

  const record: db.BackfillExamined[] = []
  const stamped = (pair: Pair, outcome: db.BackfillOutcome): db.BackfillExamined => ({
    path: pair.orphan.path,
    bookId: pair.book.id,
    size: pair.orphan.size,
    mtimeMs: pair.orphan.mtimeMs,
    bookStamp: pair.stamp,
    outcome
  })

  const groups = new Map<string, Pair[]>()
  for (const pair of pairs) {
    const group = groups.get(pair.orphan.uuid)
    if (group) group.push(pair)
    else groups.set(pair.orphan.uuid, [pair])
  }

  for (const [uuid, group] of groups) {
    const equalBooks = new Set<string>()
    const freshEqual: Pair[] = []
    let undecided = false
    for (const pair of group) {
      if (pair.cached) {
        if (EQUAL_OUTCOMES.has(pair.cached)) equalBooks.add(pair.book.id)
        continue
      }
      const read = reads.get(pair.book.id)
      if (!read) {
        // Not reached: whether this book also carries the 113 is unknown, so the
        // group cannot be called unambiguous
        undecided = true
        continue
      }
      const kind = kindFor(read, uuid)
      if (kind === 'failed') {
        // As unknown as an unread book: it may carry the 113 too
        undecided = true
        continue
      }
      if (kind === 'equal') {
        equalBooks.add(pair.book.id)
        freshEqual.push(pair)
      } else {
        record.push(stamped(pair, kind))
      }
    }
    if (undecided || freshEqual.length === 0) continue

    if (equalBooks.size > 1) {
      for (const pair of freshEqual) record.push(stamped(pair, 'ambiguous'))
      continue
    }
    const bookId = [...equalBooks][0]!
    // Re-asked at the moment of the write: a send can land while the pass reads
    if (claimedUuids(live).has(uuid)) {
      for (const pair of freshEqual) record.push(stamped(pair, 'declined'))
      continue
    }
    db.putBookDeviceIdentity(bookId, uuid, 'backfill')
    report.receipts++
    for (const pair of freshEqual) record.push(stamped(pair, 'matched'))
  }

  db.putBackfillExamined(record)
  report.completed = true
  return report
}
