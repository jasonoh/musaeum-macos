import { promises as fs } from 'fs'
import { basename, dirname, join, relative, resolve } from 'path'
import type { Book } from '@shared/book.types'
import type { Device, DeviceKind } from '@shared/device.types'
import * as db from './db'
import { bookFolderFor, deviceDisplayName } from './device-kind'
import { runBackfill, type BackfillOrphan } from './device-backfill'
import { fillDeviceCovers, type DeviceCoverOwner } from './device-covers'
import { broadcast } from './events'
import { isMobiFamily, readEmbeddedIdentity } from './mobi-header'
import * as nas from './nas-manager'
import { sanitizeTitle } from './sanitize'

const POLL_INTERVAL_MS = 5_000
const VOLUMES = '/Volumes'
const MAX_SCAN_DEPTH = 2

/**
 * How many device files have their header read at once. The mount is
 * latency-bound, not throughput-bound — one read per file costs ~400ms whether
 * or not other reads are in flight, so this bounds how long a cold pass takes
 * without pretending more parallelism would help (12 workers measured the same
 * as 8 on a real Kindle).
 */
const KEY_WORKERS = 8

/** Identities that land before the renderer is told presence moved. */
const IDENTITY_BATCH = 100

const devices = new Map<string, Device>()
/** deviceId → (lowercased file stem → absolute paths of the files with it). */
const deviceContents = new Map<string, Map<string, string[]>>()
/** deviceId → (path → what that file says about itself). Derived; rebuilt per connect. */
const deviceIdentities = new Map<string, Map<string, db.DeviceFileIdentityRecord>>()
let pollTimer: NodeJS.Timeout | null = null

export function getConnectedDevices(): Device[] {
  return [...devices.values()]
}

export function getDevice(id: string): Device | null {
  return devices.get(id) ?? null
}

/**
 * A mounted volume is treated as a Kindle when its name says so, or when it
 * has the Kindle filesystem signature (documents/ + system/ directories).
 */
async function looksLikeKindle(mountPath: string, name: string): Promise<boolean> {
  if (/kindle/i.test(name)) return true
  try {
    const [docs, system] = await Promise.all([
      fs.stat(join(mountPath, 'documents')),
      fs.stat(join(mountPath, 'system'))
    ])
    return docs.isDirectory() && system.isDirectory()
  } catch {
    return false
  }
}

/**
 * A Kobo is a volume with a `.kobo` directory. Only the directory's own `stat`
 * is taken: nothing inside it is listed or opened (`.kobo/version` holds the
 * device's serial number), and a file called `.kobo` is not the marker.
 */
async function looksLikeKobo(mountPath: string): Promise<boolean> {
  try {
    return (await fs.stat(join(mountPath, '.kobo'))).isDirectory()
  } catch {
    return false
  }
}

/**
 * Free space on the device's own volume, or null when `mountPath` is not a
 * mounted volume.
 *
 * `statfs` answers about whichever filesystem *contains* the path, so a
 * `/Volumes/Kindle` that is a bare directory — a mount point left behind by an
 * unclean unplug, or the volume in the moment before macOS has attached it —
 * reports the free space of the boot disk. That is how the device row came to
 * show 73.2 GB free for a Kindle with 21.3 GB: `looksLikeKindle` matched the
 * name, the row was created from the directory, and one reading was all it ever
 * got. A directory is a mount point only when its device differs from its
 * parent's, which is cheap to check and the only way to know the number is
 * about the device at all.
 */
async function freeBytes(mountPath: string): Promise<number | null> {
  try {
    const [dir, parent] = await Promise.all([fs.stat(mountPath), fs.stat(dirname(mountPath))])
    if (dir.dev === parent.dev) return null

    const s = await fs.statfs(mountPath)
    return s.bavail * s.bsize
  } catch {
    return null
  }
}

/**
 * Recursively walk the device's book folder (`bookFolderFor(kind)`: `documents/` on a Kindle, `Musaeum/` on a Kobo; max depth 2), mapping the
 * lowercased, extension-stripped basename of every file to the paths carrying
 * it — used to determine which books are physically present on the device,
 * and to find their files again when one is removed.
 *
 * `{book}.sdr` sidecar folders are skipped: the Kindle names the annotation
 * and page-index files inside them after the book, so walking into one would
 * report a book as present from its leftovers alone.
 */
export async function scanDocuments(
  mountPath: string,
  kind: DeviceKind = 'kindle'
): Promise<Map<string, string[]>> {
  const stems = new Map<string, string[]>()
  const bookFolder = join(mountPath, bookFolderFor(kind))

  async function walk(dir: string, depth: number): Promise<void> {
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (isSidecarDir(entry.name)) continue
        if (depth < MAX_SCAN_DEPTH) await walk(full, depth + 1)
      } else if (entry.isFile()) {
        const stem = fileStem(entry.name)
        const paths = stems.get(stem)
        if (paths) paths.push(full)
        else stems.set(stem, [full])
      }
    }
  }

  try {
    await walk(bookFolder, 1)
  } catch {
    return new Map()
  }
  return stems
}

/**
 * The key a device file is matched under: lowercased, extension stripped, NFC.
 * The device's filesystem returns accented names decomposed (`e` + U+0301) while
 * the library holds them precomposed, so unnormalized the same name is two keys.
 */
function fileStem(name: string): string {
  return name
    .replace(/\.[^.]+$/, '')
    .normalize('NFC')
    .toLowerCase()
}

function isSidecarDir(name: string): boolean {
  return name.toLowerCase().endsWith('.sdr')
}

function keysEqual(a: Map<string, unknown>, b: Map<string, unknown>): boolean {
  if (a.size !== b.size) return false
  for (const k of a.keys()) if (!b.has(k)) return false
  return true
}

/** Re-scan a connected device's book folder (`documents/` on a Kindle, `Musaeum/` on a Kobo) and broadcast the change. */
export async function refreshDeviceContents(deviceId: string): Promise<void> {
  const device = getDevice(deviceId)
  if (!device) return
  deviceContents.set(deviceId, await scanDocuments(device.mountPath, device.kind))
  broadcast('deviceContentsChanged', deviceId)
  scheduleKeyPass(deviceId)
}

// --- Reading what the files on a device say about themselves ---

/** deviceId → the pass currently reading it. */
const keyPasses = new Map<string, Promise<void>>()
/** Devices whose contents moved while their pass was running. */
const keyPassQueued = new Set<string>()

/**
 * Read the books' own headers, in the background, after the scan that found
 * them.
 *
 * Deliberately not part of the scan. A cold pass measures ~72s on a real Kindle
 * — one `open` per file, the mount's per-file latency rather than the bytes —
 * and the scan runs on the 5s `/Volumes` poll, on connect, and on every send.
 * So the poll stays readdir-only (its job is to notice the file set moved), the
 * headers are read behind it by a bounded pool, and presence is allowed to
 * settle: the renderer recomputes on `deviceContentsChanged`, which is
 * broadcast as batches land.
 *
 * A running pass is never restarted; a change that arrives mid-pass re-runs it
 * once afterwards, because the second pass is the one that sees the file that
 * was just written.
 */
function scheduleKeyPass(deviceId: string): void {
  // Only a Kindle's files are read: a Kobo connect opens nothing on the device
  if (getDevice(deviceId)?.kind !== 'kindle') return
  if (keyPasses.has(deviceId)) {
    keyPassQueued.add(deviceId)
    return
  }
  const pass = runKeyPass(deviceId)
    .catch((err: unknown) => {
      // Best-effort by design: the device can be unplugged mid-pass, and a
      // failed read costs a book its content rule, not its presence
      console.error(`[device] reading ${deviceId} headers failed:`, err)
    })
    .finally(() => {
      keyPasses.delete(deviceId)
      if (keyPassQueued.delete(deviceId)) scheduleKeyPass(deviceId)
    })
  keyPasses.set(deviceId, pass)
}

async function runKeyPass(deviceId: string): Promise<void> {
  const device = getDevice(deviceId)
  if (!device) return
  const candidates = [...(deviceContents.get(deviceId)?.values() ?? [])].flat().filter(isMobiFamily)
  if (!candidates.length) return

  const known = deviceIdentities.get(deviceId) ?? new Map<string, db.DeviceFileIdentityRecord>()
  deviceIdentities.set(deviceId, known)

  // A file that left the device must leave the reading too: this map is what
  // presence matches against, so a stale entry would keep claiming a book that
  // is no longer there
  const enumerated = new Set(candidates)
  for (const path of [...known.keys()]) if (!enumerated.has(path)) known.delete(path)

  // The cache is a report about files by path and version, so a file that was
  // replaced under the same name is read again rather than believed
  const cached = db.getDeviceFileIdentities(candidates)

  let next = 0
  let landed = 0
  let announced = 0
  const toWrite: db.DeviceFileIdentityRecord[] = []

  const flush = (): void => {
    if (toWrite.length) db.putDeviceFileIdentities(toWrite.splice(0))
  }
  const announce = (): void => {
    if (landed === announced) return
    announced = landed
    broadcast('deviceContentsChanged', deviceId)
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      if (!devices.has(deviceId)) return
      const path = candidates[next++]
      if (!path) return

      const read = await readKey(path, cached.get(path))
      if (read) {
        known.set(path, read.record)
        if (read.fresh) toWrite.push(read.record)
        // Only a title can move presence — a file we read and found nothing in
        // (a KFX stub, an odd header) changed no answer, so it is not news
        if (read.record.title) landed++
        if (landed - announced >= IDENTITY_BATCH) {
          flush()
          announce()
        }
      }
    }
  }

  await Promise.all(Array.from({ length: KEY_WORKERS }, () => worker()))
  flush()
  announce()

  pruneKeyCache(deviceId, candidates)

  // The entries behind the reading that just landed. Deliberately the *last*
  // thing this pass does and deliberately not awaited: the scan's own work is
  // done, presence has been announced, and a device that leaves mid-write must
  // not hold the header pass open (D6).
  scheduleCoverPass(deviceId)
  // Once per connection and likewise not awaited: it reads the share, which can
  // be slow, and nothing here may wait on it (`scheduleBackfillPass`)
  scheduleBackfillPass(deviceId)
}

/**
 * One file's identity, and whether it had to be read to get it.
 *
 * `null` means the file could not be stat'd — it is gone, or the volume went
 * away mid-pass. A file that stats but cannot be parsed is recorded with a
 * `null` title instead, so it is not re-opened on every connect; the filename
 * rule is all it offers either way. A file that stats and then *fails to read*
 * is recorded as neither: `readEmbeddedIdentity` throws on an I/O error, this
 * returns `null`, and the next pass reads it again rather than believing the
 * failure was a fact about the book.
 */
async function readKey(
  path: string,
  cached: db.DeviceFileIdentityRecord | undefined
): Promise<{ record: db.DeviceFileIdentityRecord; fresh: boolean } | null> {
  try {
    const stats = await fs.stat(path)
    const mtimeMs = Math.floor(stats.mtimeMs)
    if (cached && cached.size === stats.size && cached.mtimeMs === mtimeMs) {
      return { record: cached, fresh: false }
    }
    const identity = await readEmbeddedIdentity(path)
    return {
      record: {
        path,
        size: stats.size,
        mtimeMs,
        title: identity?.title ?? null,
        author: identity?.author ?? null,
        uuid: identity?.uuid ?? null,
        cdetype: identity?.cdetype ?? null
      },
      fresh: true
    }
  } catch {
    return null
  }
}

/**
 * Drop cached rows for files this device no longer has. A row is keyed by
 * absolute path, so a file renamed on the device would otherwise keep its entry
 * forever.
 *
 * Skipped for a pass that enumerated nothing: an empty file list is also what a
 * volume mid-unmount looks like, and throwing the cache away there would cost a
 * full ~72s re-read on the next connect for no reason.
 */
function pruneKeyCache(deviceId: string, candidates: string[]): void {
  if (!candidates.length) return
  const device = getDevice(deviceId)
  if (!device) return
  const present = new Set(candidates)
  const stale = db
    .deviceFileIdentityPathsUnder(`${join(device.mountPath, 'documents')}/`)
    .filter((path) => !present.has(path))
  if (stale.length) db.deleteDeviceFileIdentities(stale)
  // The backfill's examined pairs are about the same files and go with them,
  // under the same empty-enumeration guard above
  db.pruneBackfillExamined(`${join(device.mountPath, 'documents')}/`, present)
}

// --- The cover pass: the entries a device cannot draw for itself ---

/** deviceId → the cover pass currently writing it. */
const coverPasses = new Map<string, Promise<void>>()
/** Devices whose file set moved while their cover pass was running. */
const coverPassQueued = new Set<string>()

/**
 * Fill in the device's cover cache, behind the identity pass, one device at a
 * time.
 *
 * Scheduled from the tail of `runKeyPass` rather than from the scan, because the
 * identities *are* this pass's input: run it first and every file is a miss. The
 * coalescing pair mirrors the header pass's own, and for the same reason — the
 * header pass is re-run whenever the file set moves, so a cover pass already
 * writing would otherwise be joined by a second one reading the same jackets off
 * the share and racing it through `readdir`.
 *
 * A device whose scan found nothing to read never gets here at all: `runKeyPass`
 * returns before its tail, which is the guard this pass and `pruneKeyCache`
 * share (`device-manager.ts`'s empty-candidates return is the one place a volume
 * mid-unmount is distinguishable from a device with no books on it).
 */
function scheduleCoverPass(deviceId: string): void {
  if (coverPasses.has(deviceId)) {
    coverPassQueued.add(deviceId)
    return
  }
  const pass = runCoverPass(deviceId)
    .catch((err: unknown) => {
      // Best-effort by design (invariant 12): the device can be unplugged
      // mid-pass, and a missing cover is a cosmetic device-side cache miss
      console.error(`[device] writing ${deviceId} covers failed:`, err)
    })
    .finally(() => {
      coverPasses.delete(deviceId)
      if (coverPassQueued.delete(deviceId)) scheduleCoverPass(deviceId)
    })
  coverPasses.set(deviceId, pass)
}

async function runCoverPass(deviceId: string): Promise<void> {
  const device = getDevice(deviceId)
  if (!device) return

  const owners = deviceFileOwners(deviceId)
  if (!owners.length) return

  // The library root is resolved once for the whole pass, and only while the
  // share is up. These are hundreds of jackets read off a share that may be
  // away, and the encoder is synchronous on this process (`nativeImage`), so a
  // path under a share that has gone is a stall rather than a caught error.
  // Offline costs the entries and nothing else; `library-edit.ts` resolves a
  // book's folder behind the same question.
  const root = nas.isOnline() ? nas.getLibraryRoot() : null
  const books = new Map(db.getBooks().map((book) => [book.id, book]))
  const coverPathFor = (bookId: string): string | null => {
    if (!root) return null
    const book = books.get(bookId)
    if (!book?.nasPath || !book.coverFullPath) return null
    return join(root, book.nasPath, book.coverFullPath)
  }

  const report = await fillDeviceCovers({ mountPath: device.mountPath, owners, coverPathFor })

  // The pass's whole surface, and D6's reason for having one: the *first* connect
  // after this ships reads a jacket per coverless book off the share, and this
  // line is what makes that cost visible. Every later connect reports the same
  // books under `present` and writes nothing.
  console.log(
    `[device] covers on ${device.name}: ${report.written} written, ${report.present} already there, ` +
      `${report.unnamed} unnameable, ${report.coverless} with no jacket, ${report.failed} failed`
  )
}

// --- The backfill pass: receipts for books sent before there were any ---

/** deviceId → the backfill pass currently reading the share. */
const backfillPasses = new Map<string, Promise<void>>()
/** Devices whose backfill ran to the end this connection. Cleared with the device. */
const backfillDone = new Set<string>()

/**
 * Give a book sent before receipts existed its EXTH 113 receipt
 * (`device-backfill.ts`), once per connection, behind the header pass.
 *
 * Scheduled from the tail of `runKeyPass` — never from `scan()`, so the 5s poll
 * cannot cost a share read — and gated by `backfillDone`, so a file-set change or
 * a send later in the same connection does not run it again. A pass that finds
 * the share offline does not mark the connection done, so the next `runKeyPass`
 * tries again. Not queued behind itself: a second request while one is reading is
 * dropped, and `backfillDone` is what decides whether a later one is needed.
 *
 * Non-fatal like its siblings (invariant 12): a failure costs a book its receipt,
 * never a connect, a send, the header pass or the cover pass.
 */
function scheduleBackfillPass(deviceId: string): void {
  if (backfillDone.has(deviceId) || backfillPasses.has(deviceId)) return
  const pass = runBackfillPass(deviceId)
    .catch((err: unknown) => {
      console.error(`[device] backfill on ${deviceId} failed:`, err)
    })
    .finally(() => {
      backfillPasses.delete(deviceId)
    })
  backfillPasses.set(deviceId, pass)
}

/**
 * The device files no book owns: files the identity pass has read, in the current
 * scan, carrying a 113 — minus every path `deviceFileOwners` attributes to a book.
 * The complement of the one match rule, never a second rule.
 */
function orphanFiles(deviceId: string): BackfillOrphan[] {
  const stems = deviceContents.get(deviceId)
  if (!stems || stems.size === 0) return []
  const present = new Set([...stems.values()].flat())
  const owned = new Set(deviceFileOwners(deviceId).map((o) => o.path))

  const orphans: BackfillOrphan[] = []
  for (const record of deviceIdentities.get(deviceId)?.values() ?? []) {
    if (!present.has(record.path) || owned.has(record.path)) continue
    const uuid = db.normalizeDeviceUuid(record.uuid)
    if (!uuid) continue
    orphans.push({
      path: record.path,
      size: record.size,
      mtimeMs: record.mtimeMs,
      uuid,
      author: record.author
    })
  }
  return orphans
}

async function runBackfillPass(deviceId: string): Promise<void> {
  const device = getDevice(deviceId)
  if (!device) return

  const report = await runBackfill({
    deviceId,
    orphans: orphanFiles(deviceId),
    books: db.getBooks(),
    authorKey,
    isOnline: nas.isOnline,
    isConnected: () => devices.has(deviceId)
  })
  if (!report.completed) return
  // Marked only on an online, connected finish: offline is not an examination
  if (devices.has(deviceId)) backfillDone.add(deviceId)

  console.log(
    `[device] backfill on ${device.name}: ${report.orphans} orphans, ${report.candidates} candidate books, ` +
      `${report.read} read, ${report.receipts} receipts, ${report.cached} pairs already examined, ` +
      `${report.deferred} deferred by the cap, ${report.failed} failed`
  )

  // A receipt moves presence and which files the library can name an entry for,
  // so the renderer hears it and the cover pass runs once more (it coalesces)
  if (report.receipts > 0) {
    broadcast('deviceContentsChanged', deviceId)
    scheduleCoverPass(deviceId)
  }
}

/**
 * Files we wrote to the device ourselves, per device and book: the one
 * book-keeping fact a device file cannot give back once the title moves on.
 *
 * The destination name is built from the title *at send time*, and the file
 * keeps it for good — so a book retitled after a send used to read as absent
 * and invite a second one, which is how a byte-identical duplicate of "The
 * Nerd Reich" (same EXTH 113, same md5) ended up on a real device. We know the
 * pair exactly when we write it and verify the bytes, so it is recorded here.
 *
 * Only ever a *match key*: the file still has to be in the scan for the claim to
 * hold, so deleting or renaming it on the device drops the book like any other.
 * Cleared with the device — a receipt is about this connection's sends.
 */
const sentFiles = new Map<string, Map<string, string[]>>()

/** Record the name a book was written under, at the moment it is written. */
export function noteSentFile(deviceId: string, bookId: string, filename: string): void {
  const byBook = sentFiles.get(deviceId) ?? new Map<string, string[]>()
  sentFiles.set(deviceId, byBook)

  const names = byBook.get(bookId)
  if (!names) byBook.set(bookId, [filename])
  else if (!names.includes(filename)) names.push(filename)
}

/**
 * The names a book was sent under, resolved against what the device still holds.
 *
 * A send receipt is only ever a second *match key*: the file named has to be in
 * the scan for the claim to hold, so deleting or renaming it on the device drops
 * the claim with everything else.
 */
function pathsWeSent(deviceId: string, bookId: string, stems: Map<string, string[]>): string[] {
  const names = sentFiles.get(deviceId)?.get(bookId)
  if (!names) return []
  const paths: string[] = []
  for (const name of names) {
    for (const path of stems.get(fileStem(name)) ?? []) {
      if (basename(path) === name) paths.push(path)
    }
  }
  return paths
}

/** The key a library title and a file's own title are compared under. */
export function titleKey(title: string): string {
  return sanitizeTitle(title).normalize('NFC').toLowerCase()
}

/**
 * An author as a comparison key: case, punctuation and *word order* gone, so
 * `Banks, Iain M.` and `Iain M. Banks` are one author.
 *
 * Order is the whole point. The two sides are written by different tools — the
 * library says "Iain M. Banks", Calibre's EXTH 100 for the same book says
 * "Banks, Iain M." — and an author that fails to match costs the book the
 * title+author rule, leaving it present only where its title happens to be
 * unique in the library (rule 2).
 */
export function authorKey(author: string): string {
  return sanitizeTitle(author)
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .sort((a, b) => Number(a > b) - Number(a < b))
    .join(' ')
}

/** A device file's title-and-author, as the match rule needs to see it. */
interface DeviceFile {
  path: string
  author: string | null
}

/** Both sides of the match: what the library holds, and what the device says. */
interface DeviceLibrary {
  /** titleKey → how many library books carry that title. */
  titleCounts: Map<string, number>
  /** titleKey → the device files whose own title normalizes to it. */
  files: Map<string, DeviceFile[]>
  /**
   * bookId → the device files the identity arm credits it with: those carrying
   * an EXTH 113 the book holds a send receipt for, when the value is not a
   * placeholder (its files do not disagree about their own title) and exactly
   * one live library book holds a receipt for it.
   */
  receipts: Map<string, string[]>
}

/**
 * The device files that carry this book, by the design's match rule.
 *
 * `uniqueTitle` is the guard against the one direction this rule can lie in: a
 * false positive makes the badge claim a book that is on the device when a
 * different book is. When exactly one library book has this normalized title,
 * any file carrying that title is it; when two books share the title the file
 * has to say *which* one, and it does that with its author — so a file that
 * carries no author is taken as neither of them. A re-send costs one copy; a
 * false positive costs trust in the count.
 */
function filesCarryingBook(book: Book, device: DeviceLibrary): string[] {
  const key = titleKey(book.title)
  const files = device.files.get(key) ?? []
  if (!files.length) return []
  if (device.titleCounts.get(key) === 1) return files.map((f) => f.path)
  const author = book.author ? authorKey(book.author) : null
  if (!author) return []
  return files.filter((f) => f.author && authorKey(f.author) === author).map((f) => f.path)
}

/**
 * What a device says about itself, keyed the way the match rule compares it.
 * Files whose own title could not be read are absent here: the filename rule is
 * all they offer, and C/KFX files stay that way.
 *
 * Only files the current scan still holds are in here. The header pass prunes
 * too, but it runs *behind* the scan, and in between a file that was removed —
 * by the user, or on the device itself — would otherwise keep claiming a book
 * that is no longer there. Presence is `f(scan, headers)`, and the scan half
 * decides what exists.
 */
function deviceLibrary(deviceId: string, books: Book[], present: Set<string>): DeviceLibrary {
  const files = new Map<string, DeviceFile[]>()
  for (const key of deviceIdentities.get(deviceId)?.values() ?? []) {
    if (!key.title || !present.has(key.path)) continue
    const title = titleKey(key.title)
    const carrying = files.get(title)
    if (carrying) carrying.push({ path: key.path, author: key.author })
    else files.set(title, [{ path: key.path, author: key.author }])
  }

  const titleCounts = new Map<string, number>()
  for (const book of books) {
    const title = titleKey(book.title)
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1)
  }
  return { titleCounts, files, receipts: identityClaims(deviceId, books, present) }
}

/**
 * The identity arm's inputs: which device files a book's send receipt may name.
 *
 * Both guards resolve doubt toward "absent", because removal runs through the
 * same rule and a wrong positive deletes a file:
 *
 * - **One claimant.** A 113 that two live books hold receipts for (a file
 *   imported twice, then both sent) credits neither. Counting *receipts* rather
 *   than books with the same file means an unsent duplicate does not poison the
 *   one that was sent.
 * - **A real identity.** Device files sharing one 113 must not disagree about
 *   their own title — otherwise the value is a placeholder a tool wrote into
 *   many books. Files with no readable title are neutral; byte-identical
 *   duplicates share a title and pass.
 *
 * Only files in the current scan count, and a file with no 113 never appears.
 */
function identityClaims(
  deviceId: string,
  books: Book[],
  present: Set<string>
): Map<string, string[]> {
  const claimants = new Map<string, Set<string>>()
  const live = new Set(books.map((b) => b.id))
  for (const { bookId, uuid } of db.getBookDeviceIdentities()) {
    if (!live.has(bookId)) continue
    const set = claimants.get(uuid) ?? new Set<string>()
    set.add(bookId)
    claimants.set(uuid, set)
  }
  if (claimants.size === 0) return new Map()

  const byUuid = new Map<string, { paths: string[]; titles: Set<string> }>()
  for (const key of deviceIdentities.get(deviceId)?.values() ?? []) {
    if (!present.has(key.path)) continue
    const uuid = db.normalizeDeviceUuid(key.uuid)
    if (!uuid || !claimants.has(uuid)) continue
    const entry = byUuid.get(uuid) ?? { paths: [], titles: new Set<string>() }
    entry.paths.push(key.path)
    if (key.title) entry.titles.add(titleKey(key.title))
    byUuid.set(uuid, entry)
  }

  const out = new Map<string, string[]>()
  for (const [uuid, entry] of byUuid) {
    const who = claimants.get(uuid)!
    if (who.size !== 1 || entry.titles.size > 1) continue
    const bookId = [...who][0]!
    out.set(bookId, [...(out.get(bookId) ?? []), ...entry.paths])
  }
  return out
}

/**
 * Whether this book is the only one in the library with its normalized title.
 *
 * The filename rule is extension-agnostic and author-blind, so it can only speak
 * for a title one book owns. A PDF and an EPUB of the same volume share one — and
 * the file sent for either is named for the title, so the name alone would credit
 * (and, on removal, delete) both. Where the title is shared the file has to say
 * which book it is, through its own title and author or a send receipt.
 */
function titleIsUnique(book: Book, device: DeviceLibrary): boolean {
  return device.titleCounts.get(titleKey(book.title)) === 1
}

/**
 * The device files that carry this book — **the match rule, in one place**.
 *
 * Four arms, and the order they are gathered in is not a priority: a file is
 * carrying the book if *any* of them says so, which is exactly what presence has
 * always answered. They are gathered here, as paths, for one reason: the
 * direction the cover pass needs is *"which book does this file carry"*, and a
 * second implementation of the rule answering that is the drift class this
 * repo's invariants exist to prevent. Inverting a function is not a second
 * function — the client pass reads this one through `deviceFileOwners`, and the
 * two answers cannot disagree.
 *
 * The fourth arm is the EXTH 113 receipt a send recorded (`book_device_identity`):
 * it finds a copy whose name and embedded title a later retitle has left behind,
 * across an unplug, where `pathsWeSent` (in memory, per connection) cannot.
 */
function pathsCarryingBook(
  deviceId: string,
  book: Book,
  stems: Map<string, string[]>,
  device: DeviceLibrary
): string[] {
  const paths = new Set<string>()
  if (titleIsUnique(book, device)) {
    for (const path of stems.get(titleKey(book.title)) ?? []) paths.add(path)
  }
  for (const path of filesCarryingBook(book, device)) paths.add(path)
  for (const path of pathsWeSent(deviceId, book.id, stems)) paths.add(path)
  for (const path of device.receipts.get(book.id) ?? []) paths.add(path)
  return [...paths]
}

/**
 * Book IDs the device holds.
 *
 * A book is present when any of the three readings above finds a file carrying
 * it: the filename rule (what Musaeum writes itself, plus the names of files we
 * sent under a title that has since moved), the title *and* author inside the
 * file, and the title inside the file alone where the library holds exactly one
 * book with that title.
 *
 * The middle pair is why this reaches a device another tool filled: matching
 * the title each file carries inside it reaches 1,343 of 1,555 files on the
 * measured Kindle, against 86 for the name alone.
 *
 * The identities arrive asynchronously — a cold device takes ~72s to read
 * through, so this answers with whatever has landed and the pass broadcasts
 * `deviceContentsChanged` as it goes, which is the event the renderer already
 * recomputes presence on.
 */
export function getOnDeviceBookIds(deviceId: string): string[] {
  const stems = deviceContents.get(deviceId)
  if (!stems || stems.size === 0) return []

  const books = db.getBooks()
  const device = deviceLibrary(deviceId, books, new Set([...stems.values()].flat()))

  return books
    .filter((book) => pathsCarryingBook(deviceId, book, stems, device).length > 0)
    .map((book) => book.id)
}

/**
 * Which book each file on the device carries — the match rule read the other way
 * round, for a caller that starts from the file.
 *
 * The cover pass is that caller, and it is why this exists: the device looks an
 * entry up by the identity *inside* the file (`thumbnail_<uuid>_<cdetype>_
 * portrait.jpg`), so a pass filling those entries in starts from the files and
 * needs each one's book. It is derived here rather than in the pass, from the
 * same inputs `getOnDeviceBookIds` uses and — through `pathsCarryingBook` — from
 * the very same function, so "which files carry book X" and "which book does
 * this file carry" cannot answer differently.
 *
 * Only files the identity pass has actually read appear: a file whose header
 * carries no uuid has no entry to be named after it, and one the current scan no
 * longer holds is not a file at all. `uuid`/`cdetype` stay nullable here because
 * that is a fact about the reading, not about the match — deciding what can be
 * *named* is the writer's business (`fillDeviceCovers`).
 */
export function deviceFileOwners(deviceId: string): DeviceCoverOwner[] {
  const stems = deviceContents.get(deviceId)
  if (!stems || stems.size === 0) return []

  const books = db.getBooks()
  const device = deviceLibrary(deviceId, books, new Set([...stems.values()].flat()))
  const identities = deviceIdentities.get(deviceId)

  const owners: DeviceCoverOwner[] = []
  for (const book of books) {
    for (const path of pathsCarryingBook(deviceId, book, stems, device)) {
      const identity = identities?.get(path)
      if (!identity) continue
      owners.push({ path, bookId: book.id, uuid: identity.uuid, cdetype: identity.cdetype })
    }
  }
  return owners
}

/**
 * Delete these files from a connected device, together with each one's `._`
 * AppleDouble sibling (macOS writes these onto the FAT volume). On a Kindle
 * only, each also takes its `{book}.sdr` folder — matching what deleting from
 * the Kindle itself does; reading position and annotations go with the `.sdr`.
 * A Kobo keeps no `.sdr`. Only paths inside the book folder
 * (`bookFolderFor(kind)`) are touched.
 */
export async function removeFilesAt(
  mountPath: string,
  paths: string[],
  kind: DeviceKind = 'kindle'
): Promise<number> {
  const bookFolder = resolve(join(mountPath, bookFolderFor(kind)))

  let removed = 0
  for (const path of paths) {
    // The paths come from our own walk of bookFolder, so this can only fail
    // on a symlink pointing off the volume — never delete through one
    const inside = relative(bookFolder, resolve(path))
    if (!inside || inside.startsWith('..')) continue

    const dir = dirname(path)
    const name = basename(path)
    await fs.rm(path, { force: true })
    await fs.rm(join(dir, `._${name}`), { force: true })
    // A Kobo keeps no `.sdr`; a folder that happens to carry that name there is not ours
    if (kind === 'kindle') {
      await fs.rm(join(dir, `${name.replace(/\.[^.]+$/, '')}.sdr`), {
        recursive: true,
        force: true
      })
    }
    removed++
  }
  return removed
}

/**
 * Delete every file under the device's book folder (`bookFolderFor(kind)`: `documents/` on a Kindle, `Musaeum/` on a Kobo) whose stem matches.
 *
 * Rescans rather than trusting the cached contents: that cache is up to one
 * poll interval stale, and a file added since the last scan has to go too or
 * the book stays "on device" after a successful removal.
 */
export async function removeFilesWithStem(
  mountPath: string,
  stem: string,
  kind: DeviceKind = 'kindle'
): Promise<number> {
  return removeFilesAt(mountPath, (await scanDocuments(mountPath, kind)).get(stem) ?? [], kind)
}

/**
 * Delete a book's files from a connected device.
 *
 * The book is located the same way presence is — by sanitized title against the
 * scan's file stems, by the names of files we sent it under a previous title,
 * and by the title and author inside each file — so this removes exactly what
 * made it read as "on device", and nothing a rename or a coincidence could have
 * pointed at. The content half is what lets a book Calibre wrote come off at
 * all: presence says "On {device}" for it, and without this the app would
 * refuse to remove a book it claims is there.
 *
 * Ambiguity follows the match rule, so a title two library books share removes
 * the file that made either of them read as present.
 */
export async function removeBookFromDevice(
  bookId: string,
  deviceId: string
): Promise<{ removed: number }> {
  const device = getDevice(deviceId)
  if (!device) throw new Error('Device is not connected')
  const book = db.getBook(bookId)
  if (!book) throw new Error('Book not found')

  // One rescan for both halves, taken before either is applied: the contents
  // cache is up to a poll interval stale, and a file added since it was taken
  // would otherwise survive and keep the book reading as "on device"
  const scanned = await scanDocuments(device.mountPath, device.kind)
  const library = deviceLibrary(deviceId, db.getBooks(), new Set([...scanned.values()].flat()))

  const removed = await removeFilesAt(
    device.mountPath,
    targetsForBook(deviceId, book, scanned, library),
    device.kind
  )
  if (removed === 0) throw new Error(`“${book.title}” is not on ${device.name}`)

  await refreshDeviceContents(deviceId)
  return { removed }
}

/**
 * The one match rule for removal: the files that made `book` read as on the
 * device, which is `pathsCarryingBook` run over a fresh scan — never a second
 * implementation, so removal cannot take a file presence did not credit. The
 * identity cache can name a file the device no longer has; the library half
 * only ever holds what the scan found.
 */
function targetsForBook(
  deviceId: string,
  book: Book,
  scanned: Map<string, string[]>,
  library: ReturnType<typeof deviceLibrary>
): string[] {
  return pathsCarryingBook(deviceId, book, scanned, library)
}

/**
 * Remove several books from a connected device with ONE rescan and ONE
 * contents refresh. A book that is unknown, or has no file on the device,
 * lands in `failed` and does not stop the others. Throws only when the device
 * is not connected.
 */
export async function removeBooksFromDevice(
  bookIds: string[],
  deviceId: string
): Promise<{ removed: string[]; failed: { bookId: string; error: string }[] }> {
  const device = getDevice(deviceId)
  if (!device) throw new Error('Device is not connected')

  const scanned = await scanDocuments(device.mountPath, device.kind)
  const library = deviceLibrary(deviceId, db.getBooks(), new Set([...scanned.values()].flat()))

  const removed: string[] = []
  const failed: { bookId: string; error: string }[] = []
  for (const bookId of bookIds) {
    try {
      const book = db.getBook(bookId)
      if (!book) {
        failed.push({ bookId, error: 'Book not found' })
        continue
      }
      const count = await removeFilesAt(
        device.mountPath,
        targetsForBook(deviceId, book, scanned, library),
        device.kind
      )
      if (count === 0) failed.push({ bookId, error: `“${book.title}” is not on ${device.name}` })
      else removed.push(bookId)
    } catch (err) {
      failed.push({ bookId, error: err instanceof Error ? err.message : String(err) })
    }
  }

  await refreshDeviceContents(deviceId)
  return { removed, failed }
}

async function scan(): Promise<void> {
  let names: string[]
  try {
    names = await fs.readdir(VOLUMES)
  } catch {
    return
  }

  const seen = new Set<string>()
  for (const name of names) {
    const mountPath = join(VOLUMES, name)
    const id = devices.has(`kobo:${name}`) ? `kobo:${name}` : `kindle:${name}`
    if (devices.has(id)) {
      seen.add(id)
      // Re-scan so presence self-heals: books added/removed on the device
      // outside Musaeum, or a first scan that ran before the volume settled.
      const next = await scanDocuments(mountPath, devices.get(id)!.kind)
      const prev = deviceContents.get(id)
      if (!prev || !keysEqual(prev, next)) {
        deviceContents.set(id, next)
        broadcast('deviceContentsChanged', id)
        // The file set moved, so the headers behind it may have too. This is
        // the only thing the poll does about identities: it never reads one.
        scheduleKeyPass(id)
      }
      // Free space is re-read every poll, like the contents above: it is
      // measured at recognition, which is a moment the volume may not have been
      // mounted for yet, and it moves on its own as books are sent. Announced
      // only when it changes, so the renderer hears about the device and not
      // about the poll.
      const device = devices.get(id)!
      const free = await freeBytes(mountPath)
      if (free !== device.freeBytes) {
        device.freeBytes = free
        broadcast('deviceChanged', { ...device })
      }
      continue
    }
    // Before the Kindle test: a volume that is a Kobo says so with `.kobo/`
    const kind: DeviceKind | null = (await looksLikeKobo(mountPath))
      ? 'kobo'
      : (await looksLikeKindle(mountPath, name))
        ? 'kindle'
        : null
    if (kind) {
      const newId = `${kind}:${name}`
      const device: Device = {
        id: newId,
        kind,
        name: deviceDisplayName(kind, name),
        mountPath,
        freeBytes: await freeBytes(mountPath)
      }
      devices.set(newId, device)
      seen.add(newId)
      deviceContents.set(newId, await scanDocuments(mountPath, kind))
      broadcast('deviceConnected', device)
      broadcast('deviceContentsChanged', newId)
      scheduleKeyPass(newId)
    }
  }

  for (const [id, device] of devices) {
    if (!seen.has(id)) {
      try {
        await fs.access(device.mountPath)
        seen.add(id) // still mounted; volume just wasn't re-validated
      } catch {
        devices.delete(id)
        deviceContents.delete(id)
        // What the files said about themselves was read over this connection,
        // and so was the volume they were read from
        deviceIdentities.delete(id)
        // A send receipt is about this connection: the files it names may well
        // be gone with it, and the next scan decides afresh
        sentFiles.delete(id)
        // The backfill is once per connection, and this ends it
        backfillDone.delete(id)
        broadcast('deviceDisconnected', id)
      }
    }
  }
}

export function startDeviceDetection(): void {
  if (pollTimer) return
  void scan()
  pollTimer = setInterval(() => void scan(), POLL_INTERVAL_MS)
}

export function stopDeviceDetection(): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
}
