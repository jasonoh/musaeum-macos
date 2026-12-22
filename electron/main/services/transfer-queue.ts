import { randomUUID } from 'crypto'
import { createWriteStream, promises as fs } from 'fs'
import { extname, join } from 'path'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import type { Book, BookFormat } from '@shared/book.types'
import type { TransferJob } from '@shared/device.types'
import { resolveReflowFile } from './book-bytes'
import { computeFileSizeBytes } from './book-files'
import { writeDeviceCover } from './device-covers'
import * as db from './db'
import { bookFolderFor } from './device-kind'
import { getDevice, noteSentFile, refreshDeviceContents } from './device-manager'
import { broadcast } from './events'
import * as importer from './importer'
import * as librarySync from './library-sync'
import { readEmbeddedIdentity } from './mobi-header'
import * as nas from './nas-manager'
import * as reflow from './reflow'
import { sanitizeTitle } from './sanitize'
import * as sidecar from './sidecar'

/** Kindle format preference: azw3 renders best on modern devices. */
const KINDLE_FORMAT_PREFERENCE: BookFormat[] = ['azw3', 'mobi']

/** A Kobo reads EPUB natively and MOBI as a fallback; AZW3 is Amazon's and is not a Kobo format. */
const KOBO_FORMAT_PREFERENCE: BookFormat[] = ['epub', 'mobi']
const KOBO_AZW3_ONLY = "This book is only in AZW3, which a Kobo can't read."
const KOBO_NOTHING_READABLE =
  "This book's folder has no EPUB, MOBI or PDF — nothing a Kobo can read."

const jobs = new Map<string, TransferJob>()
const queue: string[] = []
let processing = false

export function getTransferProgress(jobId: string): TransferJob | null {
  return jobs.get(jobId) ?? null
}

function emit(job: TransferJob, patch: Partial<TransferJob>): void {
  Object.assign(job, patch)
  broadcast('transferProgress', { ...job })
}

export function sendToDevice(bookId: string, deviceId: string): TransferJob {
  const book = db.getBook(bookId)
  if (!book) throw new Error('Book not found')
  const device = getDevice(deviceId)
  if (!device) throw new Error('Device is not connected')
  nas.assertOnline()

  const job: TransferJob = {
    jobId: randomUUID(),
    bookId,
    bookTitle: book.title,
    deviceId,
    deviceName: device.name,
    format: null,
    status: 'queued',
    progress: 0
  }
  jobs.set(job.jobId, job)
  queue.push(job.jobId)
  broadcast('transferProgress', { ...job })
  void processQueue()
  return job
}

async function processQueue(): Promise<void> {
  if (processing) return
  processing = true
  try {
    while (queue.length) {
      const jobId = queue.shift()!
      const job = jobs.get(jobId)
      if (job) await runTransfer(job)
    }
  } finally {
    processing = false
  }
}

async function runTransfer(job: TransferJob): Promise<void> {
  try {
    const book = db.getBook(job.bookId)
    const device = getDevice(job.deviceId)
    if (!book || !book.nasPath) throw new Error(NO_LONGER_IN_LIBRARY)
    if (!device) {
      throw new Error(
        `${job.deviceName} was disconnected before the send started — reconnect it, then send again.`
      )
    }

    const libraryRoot = nas.getLibraryRoot()!
    const bookDir = join(libraryRoot, book.nasPath)

    const kind = device.kind
    const { sourceFile, format } =
      kind === 'kindle'
        ? await chooseKindleSource(book, bookDir, job)
        : await chooseKoboSource(book, bookDir, job)

    emit(job, { status: 'copying', format })
    const bookFolder = join(device.mountPath, bookFolderFor(kind))
    await fs.mkdir(bookFolder, { recursive: true }).catch((err: unknown) => {
      throw copyFailure(err, device.name, device.mountPath)
    })
    // Named from the book's *current* title, not the source file: renaming a
    // book never renames its files on the NAS, and on-device presence matches
    // sanitizeTitle(book.title) against the device's file stems. Copying under
    // the on-disk name would leave a book that was retitled after import
    // reading "Send to Kindle" forever, even right after a successful send.
    const deviceName = `${sanitizeTitle(book.title)}${extname(sourceFile)}`
    try {
      await copyToDevice(sourceFile, bookFolder, deviceName, (p) => emit(job, { progress: p }))
    } catch (err) {
      throw copyFailure(err, device.name, device.mountPath)
    }

    db.logDeviceTransfer(job.bookId, job.deviceId, job.deviceName, format)
    // The name it went out under, remembered against the book: the destination
    // filename is built from the title *now*, and once the device holds the file
    // nothing on the device says which book it was once the title moves on.
    noteSentFile(job.deviceId, job.bookId, deviceName)

    // A Kobo has no identity to record and no cover cache to fill: it reads the
    // EPUB itself, and nothing here may open a file on it or write outside
    // `Musaeum/`. Both steps are the Kindle's alone.
    if (kind === 'kindle') {
      // Read the identity inside the file that was copied — once. `sourceFile` is
      // the file whose bytes were just copied and size-checked, so its EXTH 113 is
      // the device copy's. It names the cover entry below and is recorded against
      // the book, because a retitle can never reach the device's copy: the 113 is
      // the one fact in it that still finds the book after an unplug. A header
      // that cannot be read yields nothing and fails nothing (invariant 12).
      const identity = await readEmbeddedIdentity(sourceFile).catch(() => null)
      try {
        db.putBookDeviceIdentity(job.bookId, identity?.uuid ?? null, 'sent')
      } catch (err) {
        console.warn(`[transfer] could not record the device identity for “${book.title}”:`, err)
      }

      // The device's own cover cache, which it no longer fills in for itself. The
      // entry is named from the identity inside *this* file — not the book, which
      // carries a different uuid per format — so it is written here, where the
      // file that was copied is known. Nothing in it can fail the send: the bytes
      // verified above are what "sent" means, and a missing cover is a cosmetic
      // device-side cache miss (invariant 12).
      const cover = await writeDeviceCover({
        mountPath: device.mountPath,
        sourceFile,
        coverPath: book.coverFullPath ? join(bookDir, book.coverFullPath) : null,
        identity
      })
      // A PDF send and a book with no jacket are ordinary: they write no entry and
      // have nothing to say. A jacket that cannot be turned into one, or a device
      // that refuses the write, is worth a line — but never an error, because the
      // book's bytes are on the device either way.
      if (!cover.ok && cover.reason !== 'identity' && cover.reason !== 'cover') {
        console.warn(`[transfer] no cover entry for “${book.title}”: ${cover.reason}`)
      }
    }

    emit(job, { status: 'done', progress: 1 })
    await refreshDeviceContents(job.deviceId)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    db.logDeviceTransfer(job.bookId, job.deviceId, job.deviceName, job.format ?? 'unknown', message)
    emit(job, { status: 'error', error: message })
  }
}

/** A book's chosen file, and the format recorded for the send. */
interface ChosenSource {
  sourceFile: string
  format: BookFormat
}

/**
 * The Kobo's choice (K3): the EPUB, else the MOBI, else — for a book with a PDF
 * — the reflow's EPUB, else the PDF. Nothing is converted and no format is
 * added to the book; AZW3 is not a Kobo format, but a PDF beside it still wins.
 */
async function chooseKoboSource(
  book: Book,
  bookDir: string,
  job: TransferJob
): Promise<ChosenSource> {
  for (const candidate of KOBO_FORMAT_PREFERENCE) {
    const found = await findFormatFile(bookDir, candidate)
    if (found) return { sourceFile: found, format: candidate }
  }
  const pdf = await findFormatFile(bookDir, 'pdf')
  if (pdf) {
    emit(job, { status: 'converting', format: 'epub' })
    const reflowed = await reflowedEpub(book.id)
    return reflowed ? { sourceFile: reflowed, format: 'epub' } : { sourceFile: pdf, format: 'pdf' }
  }
  if (await findFormatFile(bookDir, 'azw3')) {
    throw new Error(KOBO_AZW3_ONLY)
  }
  throw new Error(KOBO_NOTHING_READABLE)
}

/** The Kindle's choice: azw3, else mobi, else convert the EPUB, else the PDF's reflow or the PDF. */
async function chooseKindleSource(
  book: Book,
  bookDir: string,
  job: TransferJob
): Promise<ChosenSource> {
  // Pick the best cached format, or convert (and cache the result on NAS)
  let sourceFile: string | null = null
  let format: BookFormat | null = null
  for (const candidate of KINDLE_FORMAT_PREFERENCE) {
    const found = await findFormatFile(bookDir, candidate)
    if (found) {
      sourceFile = found
      format = candidate
      break
    }
  }

  if (!sourceFile) {
    const epub = await findFormatFile(bookDir, 'epub')
    if (epub) {
      format = 'azw3'
      emit(job, { status: 'converting', format })
      const target = epub.replace(/\.epub$/i, '.azw3')
      try {
        await sidecar.call('convert_format', { input_path: epub, output_path: target }, 300_000)
      } catch (err) {
        throw conversionFailure(err)
      }
      sourceFile = target
      const formats = [...new Set([...book.formats, format])]
      // The converted file is cached on the NAS permanently, so it belongs in
      // file_size_bytes like any other format the book gains.
      const fileSizeBytes = (await computeFileSizeBytes(bookDir)) ?? book.fileSizeBytes
      db.updateBook(book.id, { formats, fileSizeBytes })
      // …and the **canonical** record has to say so, not just the cache.
      // `db.updateBook` writes SQLite, which is a disposable local cache:
      // `metadata.json` is what a catalog rebuild and another machine's
      // adoption read back, so a format recorded only here is a format those
      // paths lose. The add-format import path does the same three things
      // (`importer.ts:580-582`) for the same reason. Re-read the row rather
      // than reusing `book`: the patch above moved `last_modified`, and the
      // file would otherwise claim the old one.
      const updated = db.getBook(book.id)
      if (!updated) throw new Error(NO_LONGER_IN_LIBRARY)
      await importer.writeMetadataJson(bookDir, updated)
      librarySync.upsertCatalog([updated])
      broadcast('libraryChanged')
    } else {
      // PDF-only book. The original is the *last resort*, not the plan: a
      // Kindle renders a PDF at the page's fixed size, which on a six-inch
      // screen is barely readable. The reflowed EPUB the reader already makes
      // (`services/reflow.ts`) is the readable rendering, so it is laid out,
      // converted by the same writer an EPUB send uses, and that goes out.
      const pdf = await findFormatFile(bookDir, 'pdf')
      if (!pdf) {
        throw new Error(
          "This book's folder has no EPUB, AZW3, MOBI or PDF — nothing a Kindle can read."
        )
      }
      emit(job, { status: 'converting', format: 'azw3' })
      const reflowed = await reflowedAzw3(book.id, bookDir)
      if (reflowed) {
        sourceFile = reflowed
        format = 'azw3'
      } else {
        sourceFile = pdf
        format = 'pdf'
      }
    }
  }
  return { sourceFile: sourceFile!, format: format! }
}

/**
 * A PDF-only book's reflow as a Kindle file, or null when it has none.
 *
 * Lives at `{book}/derived/reflow.azw3` beside the artifact it is built from, and
 * **never enters `formats` or `file_size_bytes`**: like `reflow.epub` it is a
 * disposable rendering cache, and a PDF-only book must not start claiming an
 * azw3 it does not hold (`docs/invariants/files-and-deletion.md` → *The
 * `derived/` folder*). That is the difference from the EPUB branch above, whose
 * converted file is a real ebook and is recorded.
 *
 * Reused while it is at least as new as `reflow.epub`; a regenerated reflow
 * (replaced PDF, new converter version) is therefore converted again.
 *
 * Null — and the PDF goes out as before — when the reflow refuses the book (no
 * text layer, D6), the metadata engine is down, or the conversion fails: the
 * book's bytes reaching the device is what "sent" means (invariant 12), and a
 * readable copy is the improvement, not the precondition.
 */
async function reflowedAzw3(bookId: string, bookDir: string): Promise<string | null> {
  try {
    const epub = await reflowedEpub(bookId)
    if (!epub) return null
    const target = join(bookDir, 'derived', 'reflow.azw3')
    const [epubStat, azwStat] = await Promise.all([
      fs.stat(epub),
      fs.stat(target).catch(() => null)
    ])
    if (!azwStat || azwStat.mtimeMs < epubStat.mtimeMs) {
      await sidecar.call('convert_format', { input_path: epub, output_path: target }, 300_000)
    }
    return target
  } catch (err) {
    console.warn(`[transfer] could not reflow ${bookId} for the device; sending the PDF:`, err)
    return null
  }
}

/**
 * The reflow's EPUB for a PDF-only book, or null when it refuses, the engine is
 * down or the pass throws (one log line). The file is `derived/reflow.epub`, a
 * rendering cache that never enters `formats`.
 */
async function reflowedEpub(bookId: string): Promise<string | null> {
  try {
    const result = await reflow.ensure(bookId)
    if (result.status === 'fallback') {
      console.warn(`[transfer] sending the original PDF for ${bookId}: ${result.reason}`)
      return null
    }
    return await resolveReflowFile(bookId)
  } catch (err) {
    console.warn(`[transfer] could not reflow ${bookId} for the device; sending the PDF:`, err)
    return null
  }
}

async function findFormatFile(bookDir: string, format: BookFormat): Promise<string | null> {
  try {
    const files = await fs.readdir(bookDir)
    const match = files.find((f) => extname(f).toLowerCase() === `.${format}`)
    return match ? join(bookDir, match) : null
  } catch {
    return null
  }
}

/** Said when the book left the library while its send was queued or running. */
const NO_LONGER_IN_LIBRARY = 'This book is no longer in the library.'

/**
 * A failed `convert_format` as one sentence that names the step (triage item
 * 48). The sidecar's reason is kept — it is the only description of what was
 * wrong with the book — without its `conversion failed: ` prefix, and either
 * timeout (the sidecar's own 300 s, or the main process's call timer, whichever
 * fires first) reads the same.
 */
function conversionFailure(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err)
  if (/timed out/i.test(raw)) {
    return new Error('Could not convert the book for the Kindle: it took longer than 5 minutes.')
  }
  const reason = raw.replace(/^conversion failed: /, '')
  return new Error(
    `Could not convert the book for the Kindle: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}`
  )
}

/**
 * A failed copy as a sentence that says which side failed and what to do
 * (triage item 48), instead of Node's errno text (`ENOSPC: no space left on
 * device, write`). The side is the error's `path` when it has one — under the
 * device's mount or not — and otherwise its syscall: a stream's `read` is the
 * library's file, anything else is the device. An error with no errno code (the
 * size check's *Copy incomplete*, already a sentence) is passed through.
 */
function copyFailure(err: unknown, deviceName: string, mountPath: string): unknown {
  const { code, path, syscall } = (err ?? {}) as {
    code?: unknown
    path?: unknown
    syscall?: unknown
  }
  if (typeof code !== 'string') return err
  const onDevice = typeof path === 'string' ? path.startsWith(mountPath) : syscall !== 'read'
  if (!onDevice) {
    return new Error(
      code === 'ENOENT'
        ? "The book's file is gone from the library folder — refresh the library, then send again."
        : `Could not read the book from the library folder (${code}) — check the share, then send again.`
    )
  }
  if (code === 'ENOSPC') {
    return new Error(`${deviceName} is full — free some space on it, then send again.`)
  }
  if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
    return new Error(
      `${deviceName} refused the write (${code}) — eject it, reconnect it, then send again.`
    )
  }
  return new Error(
    `${deviceName} stopped answering during the copy (${code}) — reconnect it, then send again.`
  )
}

/** An unfinished copy: hidden, so neither the device scan nor the reader sees a book. */
const SCRATCH_PREFIX = '.musaeum-'
const SCRATCH_SUFFIX = '.part'

/**
 * Put `source` into the device's book folder as `name`, or leave the folder as
 * it was. A half-written file under the book's own name reads as "on the
 * device", and writing over an earlier copy lost that one when the send failed;
 * so the bytes land under a scratch name and are renamed once they are whole.
 *
 * The cost: a re-send needs room for both copies until the rename.
 */
async function copyToDevice(
  source: string,
  bookFolder: string,
  name: string,
  onProgress: (fraction: number) => void
): Promise<void> {
  // A send cut off by an unplug could not clean up after itself. Sends run one
  // at a time, so any scratch file here is a dead one
  await removeScratch(bookFolder)
  const scratch = join(bookFolder, `${SCRATCH_PREFIX}${randomUUID()}${SCRATCH_SUFFIX}`)
  try {
    await copyWithProgress(source, scratch, onProgress)
    await fs.rename(scratch, join(bookFolder, name))
  } catch (err) {
    await removeScratch(bookFolder)
    throw err
  }
}

/** Best-effort: never the reason a send fails, and never in place of its own error. */
async function removeScratch(bookFolder: string): Promise<void> {
  const names = await fs.readdir(bookFolder).catch(() => [])
  for (const name of names) {
    // `._` is the AppleDouble file macOS writes beside each file on FAT
    const own = name.replace(/^\._/, '')
    if (own.startsWith(SCRATCH_PREFIX) && own.endsWith(SCRATCH_SUFFIX)) {
      await fs.rm(join(bookFolder, name), { force: true }).catch(() => undefined)
    }
  }
}

/**
 * Stream a file to the device, reporting progress.
 *
 * The source fd is opened and closed by hand (`autoClose: false`) because
 * macOS's SMB client can fail `close()` with EBADF on a file it has just read
 * in full — observed on a 50MB azw3 whose bytes all arrived and whose copy on
 * the device was byte-identical, while the transfer was reported as failed.
 * A close error on a read-only fd cannot affect data that has already been
 * read, so it's logged rather than raised; the write side stays inside the
 * pipeline, where its errors do matter, and the byte count is verified after.
 *
 * Progress counts through a Transform rather than a `data` listener, which
 * would put the source into flowing mode before the pipeline is wired up.
 */
async function copyWithProgress(
  source: string,
  target: string,
  onProgress: (fraction: number) => void
): Promise<void> {
  const { size } = await fs.stat(source)
  let copied = 0
  let lastEmit = 0

  const handle = await fs.open(source, 'r')
  try {
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        copied += chunk.length
        const now = Date.now()
        if (now - lastEmit > 200 || copied === size) {
          lastEmit = now
          onProgress(size ? copied / size : 1)
        }
        callback(null, chunk)
      }
    })
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      counter,
      // Flushed to the device before it closes: the size check below is answered
      // from the Mac's cache, which a pulled cable would lose
      createWriteStream(target, { flush: true })
    )
  } finally {
    await handle.close().catch((err) => {
      console.warn(`[transfer] ignoring close() failure on ${source}:`, err)
    })
  }

  // Catches a truncated copy from any cause — a full device, a yanked cable,
  // or a stream torn down early — before the book is reported as sent
  const written = await fs.stat(target)
  if (written.size !== size) {
    throw new Error(
      `Copy incomplete: ${written.size} of ${size} bytes reached the device. ` +
        'Check free space and reconnect the device, then try again.'
    )
  }
}
