import { mkdtempSync, readdirSync, rmSync, type PathLike } from 'fs'
import { promises as fs } from 'fs'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TransferJob } from '@shared/device.types'
import { makeBook } from '../../../test/helpers/book'
import { mobiFile } from '../../../test/helpers/mobi'
import {
  closeDb,
  getBook,
  getBookDeviceIdentities,
  getDb,
  insertBook,
  putBookDeviceIdentity,
  setConfig,
  updateBook
} from './db'
import { setCoverEncoderForTests } from './device-covers'
import * as deviceManager from './device-manager'
import * as events from './events'
import * as librarySync from './library-sync'
import * as nas from './nas-manager'
import * as reflow from './reflow'
import { LIBRARY_KIND_KEY } from './storage-kind'
import * as sidecar from './sidecar'
import { getTransferProgress, sendToDevice } from './transfer-queue'

/**
 * Stubbed for the same reason as importer's suite: `call` would start a Python
 * process, and whether the queue reaches it — and with which arguments — is
 * exactly what these tests are asking about.
 */
vi.mock('./sidecar', () => ({ call: vi.fn() }))

/**
 * The reflow pass is minutes of Vision work in the sidecar, so what these cases
 * decide is only how the queue *reacts* to its verdict. `resolveReflowFile`
 * stays real: the artifact is a file the case puts in `derived/`.
 */
vi.mock('./reflow', () => ({ ensure: vi.fn() }))

const REFUSED = {
  status: 'fallback' as const,
  reason: 'This PDF has no text layer.',
  verdict: 'no_text_layer',
  epub: '',
  stampFile: '',
  pages: 0,
  bytes: 0,
  seconds: 0
}
const PRODUCED = { ...REFUSED, status: 'produced' as const, reason: '', verdict: '' }

/**
 * The device half is stubbed rather than staged: `getDevice` reads a map that
 * only the private `/Volumes` poll fills (device-manager's own suite drives
 * that), and `refreshDeviceContents` would re-scan afterwards. Everything the
 * queue itself decides — format, name, bytes — still runs for real, against a
 * temp directory standing in for the mounted Kindle.
 */
vi.mock('./device-manager', () => ({
  getDevice: vi.fn(),
  refreshDeviceContents: vi.fn(),
  noteSentFile: vi.fn()
}))

/**
 * The catalog write is a tracked fire-and-forget promise against a NAS file, so
 * it is asserted at the call rather than on the file: what these cases decide is
 * that the transfer path announces a newly cached format to the same writers
 * every other gain-a-format path uses. Spread over the real module so a
 * neighbor's call still lands.
 */
vi.mock('./library-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./library-sync')>()),
  upsertCatalog: vi.fn()
}))

const DEVICE_ID = 'kindle:Kindle'
const TITLE = 'Leviathan Wakes'
/** The name on the NAS is deliberately not the title — see the copy tests. */
const STEM = 'leviathan-wakes-2011'

const realFs = { open: fs.open, stat: fs.stat, mkdir: fs.mkdir }

/** What the injected codec returns — the entry must carry it byte for byte. */
const COVER_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03])
/** The azw3's identity, and the mobi's — different on purpose (see D1). */
const UUID = '5f8e82e4-671f-46b8-9d7c-808c2755dc8b'
const OTHER_UUID = '1b3e27dc-8ba1-4c74-9920-838a02c3c444'
const ENTRY = `thumbnail_${UUID}_EBOK_portrait.jpg`

let root: string
let mount: string
let bookDir: string

async function put(name: string, contents: string | Buffer): Promise<void> {
  await fs.writeFile(join(bookDir, name), contents)
}

/** A book with a jacket on the share, and a row that points at it. */
async function putCover(): Promise<string> {
  await put('cover_full.jpg', COVER_JPEG)
  updateBook('a', { coverFullPath: 'cover_full.jpg' })
  return join(bookDir, 'cover_full.jpg')
}

/** What the device's cover cache holds, if the app ever created it. */
async function thumbnails(): Promise<string[]> {
  return fs.readdir(join(mount, 'system', 'thumbnails')).catch(() => [])
}

async function documents(): Promise<string[]> {
  return (await fs.readdir(join(mount, 'documents'))).sort()
}

async function delivered(name: string): Promise<string> {
  return fs.readFile(join(mount, 'documents', name), 'utf8')
}

/** Queue a send and wait for the job to reach a terminal state. */
async function transfer(): Promise<TransferJob> {
  const { jobId } = sendToDevice('a', DEVICE_ID)
  await vi.waitFor(() => {
    expect(['done', 'error']).toContain(getTransferProgress(jobId)?.status)
  })
  return getTransferProgress(jobId)!
}

beforeEach(async () => {
  closeDb()
  const userData = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(userData, f), { force: true })
  }
  root = mkdtempSync(join(tmpdir(), 'musaeum-library-'))
  mount = mkdtempSync(join(tmpdir(), 'musaeum-kindle-'))
  await nas.setLibraryRoot(root)
  bookDir = join(root, 'books/a')
  await fs.mkdir(bookDir, { recursive: true })
  insertBook(makeBook('a', TITLE))

  vi.mocked(sidecar.call).mockReset()
  // Unless a case says otherwise, a PDF has no readable reflow
  vi.mocked(reflow.ensure).mockReset().mockResolvedValue(REFUSED)
  vi.mocked(deviceManager.getDevice).mockReturnValue({
    id: DEVICE_ID,
    kind: 'kindle',
    name: 'Kindle',
    mountPath: mount,
    freeBytes: 4_000_000_000
  })
  vi.mocked(deviceManager.refreshDeviceContents).mockResolvedValue()
  // The codec is Chromium's, which vitest has no access to; everything the cover
  // entry's *naming and placement* depends on stays real (see device-covers.ts)
  setCoverEncoderForTests(() => COVER_JPEG)
})

afterEach(() => {
  Object.assign(fs, realFs)
  setCoverEncoderForTests(null)
  vi.restoreAllMocks()
  // The offline case schedules a reconnect, and a reconnect shells out to
  // `open smb://…` — cancel it before it can reach the real NAS
  nas.stopHealthChecks()
  rmSync(root, { recursive: true, force: true })
  rmSync(mount, { recursive: true, force: true })
})

describe('format choice', () => {
  it('prefers azw3 over a cached mobi, and names the copy from the book’s title', async () => {
    await put(`${STEM}.mobi`, 'mobi bytes')
    await put(`${STEM}.azw3`, 'azw3 bytes')

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'azw3', progress: 1 })
    // Not `${STEM}.azw3`: presence matches the current title against device
    // file stems, so a book retitled after import has to land under the title
    expect(await documents()).toEqual([`${TITLE}.azw3`])
    expect(await delivered(`${TITLE}.azw3`)).toBe('azw3 bytes')
    // And the name it went out under is remembered against the book: the file
    // keeps it whatever the title does next, and nothing on the device can say
    // which book it was once the title moves
    expect(deviceManager.noteSentFile).toHaveBeenCalledWith(DEVICE_ID, 'a', `${TITLE}.azw3`)
  })

  it('falls through to mobi when no azw3 is cached, without converting anything', async () => {
    await put(`${STEM}.mobi`, 'mobi bytes')

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'mobi' })
    expect(await documents()).toEqual([`${TITLE}.mobi`])
    expect(await delivered(`${TITLE}.mobi`)).toBe('mobi bytes')
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('converts an epub to azw3 when neither preferred format is cached', async () => {
    await put(`${STEM}.epub`, 'epub bytes')
    vi.mocked(sidecar.call).mockImplementation(async (_method, params) => {
      await fs.writeFile(String(params.output_path), 'converted azw3 bytes')
      return {}
    })
    const spy = vi.spyOn(events, 'broadcast')

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'azw3' })
    expect(sidecar.call).toHaveBeenCalledWith(
      'convert_format',
      { input_path: join(bookDir, `${STEM}.epub`), output_path: join(bookDir, `${STEM}.azw3`) },
      300_000
    )
    // Cached on the NAS beside the epub, and recorded, so the next send skips
    // the conversion entirely
    expect(await fs.readdir(bookDir)).toContain(`${STEM}.azw3`)
    expect(getBook('a')?.formats).toEqual(['epub', 'azw3'])
    // Recorded in the *canonical* file too, not only in SQLite — the cache is
    // what a rebuild and another machine's adoption discard, so a format living
    // only there is a format they lose (measured on the real library before this
    // was fixed). `last_modified` is the row's post-update value: writing the
    // pre-patch book would leave the file claiming the old one.
    const metadata = JSON.parse(await fs.readFile(join(bookDir, 'metadata.json'), 'utf8'))
    expect(metadata.formats).toEqual(['epub', 'azw3'])
    expect(metadata.last_modified).toBe(getBook('a')?.lastModified)
    expect(librarySync.upsertCatalog).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'a', formats: ['epub', 'azw3'] })
    ])
    expect(await delivered(`${TITLE}.azw3`)).toBe('converted azw3 bytes')

    const statuses = spy.mock.calls
      .filter(([channel]) => channel === 'transferProgress')
      .map(([, payload]) => (payload as TransferJob).status)
    expect(statuses).toContain('converting')
    expect(spy.mock.calls.map(([channel]) => channel)).toContain('libraryChanged')
  })

  it('recomputes the size from the folder once the converted file is cached', async () => {
    // A stored size no folder could produce, so the value written can only be the
    // disk's: the epub plus the azw3 the conversion left beside it
    updateBook('a', { fileSizeBytes: 999_999 })
    // The convert case above writes the same bytes, so its call must not answer for this one
    vi.mocked(librarySync.upsertCatalog).mockClear()
    await put(`${STEM}.epub`, 'epub bytes')
    vi.mocked(sidecar.call).mockImplementation(async (_method, params) => {
      await fs.writeFile(String(params.output_path), 'converted azw3 bytes')
      return {}
    })

    expect(await transfer()).toMatchObject({ status: 'done', format: 'azw3' })

    const onDisk = 'epub bytes'.length + 'converted azw3 bytes'.length
    expect(getBook('a')?.fileSizeBytes).toBe(onDisk)
    expect(librarySync.upsertCatalog).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'a', fileSizeBytes: onDisk })
    ])
  })

  it('sends a PDF-only book as PDF, unconverted, when its reflow is refused', async () => {
    updateBook('a', { formats: ['pdf'] })
    await put(`${STEM}.pdf`, '%PDF-1.4 bytes')

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'pdf' })
    expect(await documents()).toEqual([`${TITLE}.pdf`])
    expect(await delivered(`${TITLE}.pdf`)).toBe('%PDF-1.4 bytes')
    // A refused reflow (no text layer) leaves only the original; the PDF is
    // never itself fed to the converter
    expect(sidecar.call).not.toHaveBeenCalled()
    expect(getBook('a')?.formats).toEqual(['pdf'])
  })

  describe('a PDF-only book with a readable reflow', () => {
    const derived = (): string => join(bookDir, 'derived')

    beforeEach(async () => {
      updateBook('a', { formats: ['pdf'] })
      await put(`${STEM}.pdf`, '%PDF-1.4 bytes')
      await fs.mkdir(derived())
      await fs.writeFile(join(derived(), 'reflow.epub'), 'reflowed epub')
      vi.mocked(reflow.ensure).mockResolvedValue(PRODUCED)
      vi.mocked(sidecar.call).mockImplementation(async (_method, params) => {
        await fs.writeFile((params as { output_path: string }).output_path, 'reflow azw3 bytes')
        return {}
      })
    })

    it('sends the reflow as azw3, not the original PDF', async () => {
      const job = await transfer()

      expect(job).toMatchObject({ status: 'done', format: 'azw3' })
      expect(sidecar.call).toHaveBeenCalledWith(
        'convert_format',
        { input_path: join(derived(), 'reflow.epub'), output_path: join(derived(), 'reflow.azw3') },
        expect.any(Number)
      )
      expect(await documents()).toEqual([`${TITLE}.azw3`])
      expect(await delivered(`${TITLE}.azw3`)).toBe('reflow azw3 bytes')
    })

    it('keeps the rendering cache out of the book: formats and metadata stay as they were', async () => {
      await transfer()

      // A derived artifact is never a format the book holds (files-and-deletion.md)
      expect(getBook('a')?.formats).toEqual(['pdf'])
      expect(librarySync.upsertCatalog).not.toHaveBeenCalled()
      expect(existsSync(join(bookDir, 'metadata.json'))).toBe(false)
    })

    it('reuses a converted file that is as new as the reflow', async () => {
      await transfer()
      await fs.rm(join(mount, 'documents'), { recursive: true })
      vi.mocked(sidecar.call).mockClear()

      const job = await transfer()

      expect(job).toMatchObject({ status: 'done', format: 'azw3' })
      expect(sidecar.call).not.toHaveBeenCalled()
    })

    it('converts again when the reflow was regenerated after the last conversion', async () => {
      await transfer()
      const later = new Date(Date.now() + 60_000)
      await fs.utimes(join(derived(), 'reflow.epub'), later, later)
      vi.mocked(sidecar.call).mockClear()

      await transfer()

      expect(sidecar.call).toHaveBeenCalledTimes(1)
    })

    it('still sends the PDF when the conversion fails', async () => {
      vi.mocked(sidecar.call).mockRejectedValue(new Error('conversion failed'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const job = await transfer()

      expect(job).toMatchObject({ status: 'done', format: 'pdf' })
      expect(await documents()).toEqual([`${TITLE}.pdf`])
      expect(warn).toHaveBeenCalled()
    })

    it('still sends the PDF when the reflow pass cannot start', async () => {
      vi.mocked(reflow.ensure).mockRejectedValue(new Error('metadata engine unavailable'))
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const job = await transfer()

      expect(job).toMatchObject({ status: 'done', format: 'pdf' })
    })
  })

  it('fails with an actionable message when there is nothing sendable at all', async () => {
    await put('cover_full.jpg', 'not a book')

    const job = await transfer()

    expect(job).toMatchObject({
      status: 'error',
      error: "This book's folder has no EPUB, AZW3, MOBI or PDF — nothing a Kindle can read."
    })
  })
})

describe('what a failed send says (triage item 48)', () => {
  /** An errno-shaped error, as Node's fs raises them. */
  function errno(code: string, extra: { path?: string; syscall?: string }): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: raw errno text`), { code, ...extra })
  }

  /** Make creating the device's `documents/` folder fail as `err`. */
  function failDocumentsFolder(err: NodeJS.ErrnoException): void {
    Object.assign(fs, {
      mkdir: async (p: PathLike, ...rest: unknown[]) => {
        if (String(p).startsWith(mount)) throw err
        return (realFs.mkdir as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
      }
    })
  }

  it('names the conversion step and keeps the sidecar’s reason, without its prefix', async () => {
    await put(`${STEM}.epub`, 'epub bytes')
    vi.mocked(sidecar.call).mockRejectedValue(
      new Error('conversion failed: File is not a zip file')
    )

    const job = await transfer()

    expect(job.error).toBe('Could not convert the book for the Kindle: File is not a zip file.')
  })

  it('reads a conversion that ran out of time the same way, whichever timer fired', async () => {
    await put(`${STEM}.epub`, 'epub bytes')
    vi.mocked(sidecar.call).mockRejectedValue(
      new Error('Sidecar call convert_format timed out after 300000ms')
    )

    const job = await transfer()

    expect(job.error).toBe(
      'Could not convert the book for the Kindle: it took longer than 5 minutes.'
    )
  })

  it('says the device is full', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    failDocumentsFolder(errno('ENOSPC', { path: join(mount, 'documents'), syscall: 'mkdir' }))

    const job = await transfer()

    expect(job.error).toBe('Kindle is full — free some space on it, then send again.')
  })

  it('says the device refused the write', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    failDocumentsFolder(errno('EROFS', { path: join(mount, 'documents'), syscall: 'mkdir' }))

    const job = await transfer()

    expect(job.error).toBe(
      'Kindle refused the write (EROFS) — eject it, reconnect it, then send again.'
    )
  })

  it('blames the device for a write that fails with no path', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    failDocumentsFolder(errno('EIO', { syscall: 'write' }))

    const job = await transfer()

    expect(job.error).toBe(
      'Kindle stopped answering during the copy (EIO) — reconnect it, then send again.'
    )
  })

  it('blames the library when the book’s own file has gone', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    const source = join(bookDir, `${STEM}.azw3`)
    Object.assign(fs, {
      open: async () => {
        throw errno('ENOENT', { path: source, syscall: 'open' })
      }
    })

    const job = await transfer()

    expect(job.error).toBe(
      "The book's file is gone from the library folder — refresh the library, then send again."
    )
  })

  it('names the device that was unplugged before the send started', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    const connected = vi.mocked(deviceManager.getDevice).getMockImplementation()
    // Connected when the send is queued, gone by the time it runs
    vi.mocked(deviceManager.getDevice).mockImplementationOnce(connected!).mockReturnValue(null)

    const job = await transfer()

    expect(job.error).toBe(
      'Kindle was disconnected before the send started — reconnect it, then send again.'
    )
  })
})

describe('the copy path', () => {
  /**
   * The failure this guards against is a copy that ends without an error and
   * without all the bytes — a full device, a yanked cable, a stream torn down
   * early. None of those are reproducible on demand, so the size the copy
   * expects is inflated instead: the same arithmetic reaches the same branch.
   */
  function shortenCopy(): void {
    const stat = realFs.stat as unknown as (p: PathLike) => Promise<{ size: number }>
    Object.assign(fs, {
      stat: async (p: PathLike) => {
        const stats = await stat(p)
        // Only the source measures large; the destination reports the truth
        if (String(p).startsWith(bookDir)) Object.assign(stats, { size: stats.size + 1024 })
        return stats
      }
    })
  }

  it('reports a short copy as an error rather than a completed send', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    shortenCopy()

    const job = await transfer()

    expect(job.status).toBe('error')
    expect(job.error).toMatch(/^Copy incomplete: 10 of 1034 bytes reached the device\./)
    // The book must not be reported as sent, nor read as present: a file under
    // its name is what the device scan calls "on the device"
    expect(job.progress).not.toBe(1)
    expect(await documents()).toEqual([])
  })

  it('leaves the copy already on the device intact when sending again fails', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    await fs.mkdir(join(mount, 'documents'))
    await fs.writeFile(join(mount, 'documents', `${TITLE}.azw3`), 'the good copy')
    shortenCopy()

    expect((await transfer()).status).toBe('error')

    expect(await documents()).toEqual([`${TITLE}.azw3`])
    expect(await delivered(`${TITLE}.azw3`)).toBe('the good copy')
  })

  it('replaces the copy already on the device when sending again works', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    await fs.mkdir(join(mount, 'documents'))
    await fs.writeFile(join(mount, 'documents', `${TITLE}.azw3`), 'an older, longer copy')

    expect((await transfer()).status).toBe('done')

    expect(await documents()).toEqual([`${TITLE}.azw3`])
    expect(await delivered(`${TITLE}.azw3`)).toBe('azw3 bytes')
  })

  it('keeps an unfinished copy under a hidden name, which the device scan skips', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    const during: string[][] = []
    vi.spyOn(events, 'broadcast').mockImplementation((_channel, payload) => {
      const job = payload as TransferJob
      if (job.status === 'copying' && job.progress > 0) {
        during.push(readdirSync(join(mount, 'documents')))
      }
    })

    await transfer()

    expect(during.length).toBeGreaterThan(0)
    expect(during.flat().filter((name) => !name.startsWith('.'))).toEqual([])
  })

  it('clears what an unplugged send left behind, and only that', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    await fs.mkdir(join(mount, 'documents'))
    for (const name of ['.musaeum-old.part', '._.musaeum-old.part', '.other.part', 'Mine.part']) {
      await fs.writeFile(join(mount, 'documents', name), 'x')
    }

    await transfer()

    expect(await documents()).toEqual(['.other.part', `${TITLE}.azw3`, 'Mine.part'])
  })

  /**
   * macOS's SMB client returns EBADF from `close()` on a file it has just read
   * in full. That cannot be reproduced on a local filesystem, and this test
   * does not try: it injects a rejecting `close()` at the `fs` boundary, which
   * is the shape the transfer has to survive. What it pins is the handling —
   * the source handle is owned here, its close failure is logged rather than
   * raised, and the destination is still verified byte-for-byte.
   */
  it('completes a transfer whose source close() fails, and logs the failure', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')
    Object.assign(fs, {
      open: async (p: PathLike, flags?: string | number) => {
        const handle = await realFs.open(p, flags)
        const close = handle.close.bind(handle)
        handle.close = async () => {
          // The descriptor really is released; only the report of it fails
          await close()
          throw Object.assign(new Error('EBADF: bad file descriptor, close'), { code: 'EBADF' })
        }
        return handle
      }
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'azw3', progress: 1 })
    expect(await delivered(`${TITLE}.azw3`)).toBe('azw3 bytes')
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('ignoring close() failure'),
      expect.objectContaining({ code: 'EBADF' })
    )
  })
})

describe('the device cover entry', () => {
  it('is named from the identity inside the file that was copied', async () => {
    // Two formats of one book, with different identities — measured on the real
    // library (Red Rising: 5f8e82e4… as azw3, 1b3e27dc… as mobi). The azw3 wins
    // the preference order, so the entry must carry the azw3's identity: this is
    // what makes "the book's uuid" the wrong answer.
    await put(`${STEM}.mobi`, mobiFile({ title: TITLE, uuid: OTHER_UUID, cdetype: 'EBOK' }))
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    await putCover()

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'azw3' })
    expect(await thumbnails()).toEqual([ENTRY])
    expect(await fs.readFile(join(mount, 'system', 'thumbnails', ENTRY))).toEqual(COVER_JPEG)
    // The book itself still landed, and under the name presence looks for
    expect(await documents()).toEqual([`${TITLE}.azw3`])
  })

  it('is on the device by the time the job reports done', async () => {
    // "Sent" has to mean the cover too, or the button reports a finished send
    // while the device is still showing a blank tile. The instrument is the
    // broadcast the renderer reacts to: the file is checked at that instant.
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    await putCover()
    const atDone: boolean[] = []
    const entry = join(mount, 'system', 'thumbnails', ENTRY)
    vi.spyOn(events, 'broadcast').mockImplementation((event: string, payload?: unknown) => {
      if (event === 'transferProgress' && (payload as TransferJob).status === 'done') {
        atDone.push(existsSync(entry))
      }
    })

    const job = await transfer()

    expect(job.status).toBe('done')
    expect(atDone).toEqual([true])
  })

  it('touches nothing on the device or the share but the cover cache', async () => {
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    await putCover()
    const shareBefore = (await fs.readdir(bookDir)).sort()

    await transfer()

    expect((await fs.readdir(mount)).sort()).toEqual(['documents', 'system'])
    expect(await fs.readdir(join(mount, 'system'))).toEqual(['thumbnails'])
    expect(await thumbnails()).toEqual([ENTRY])
    // The library is the canonical record and this path never writes to it
    expect((await fs.readdir(bookDir)).sort()).toEqual(shareBefore)
    expect(existsSync(join(bookDir, 'metadata.json'))).toBe(false)
  })

  it('sends a book with no jacket, writes no cache at all, and says nothing', async () => {
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'azw3' })
    expect(await thumbnails()).toEqual([])
    expect(existsSync(join(mount, 'system'))).toBe(false)
    // A book without a jacket is not news: a line per send would be noise
    expect(warn).not.toHaveBeenCalled()
  })

  it('sends a PDF with a jacket and no entry, because there is no identity to name one with', async () => {
    updateBook('a', { formats: ['pdf'] })
    await put(`${STEM}.pdf`, '%PDF-1.4 bytes')
    await putCover()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'pdf' })
    expect(await thumbnails()).toEqual([])
    // Likewise ordinary — every PDF send would log one otherwise
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('no cover entry'))
  })

  it('reports the send as done when the jacket cannot be encoded', async () => {
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    await putCover()
    setCoverEncoderForTests(() => null)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const job = await transfer()

    expect(job.status).toBe('done')
    expect(await thumbnails()).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('encode'))
  })

  it('reports the send as done when the device refuses the entry, and says why', async () => {
    // The book's bytes are verified onto the device before any of this runs, so
    // the send is a success whatever the cache does — invariant 12
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    await putCover()
    await fs.writeFile(join(mount, 'system'), 'not a directory')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const job = await transfer()

    expect(job.status).toBe('done')
    expect(await documents()).toEqual([`${TITLE}.azw3`])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no cover entry'))
  })
})

describe('the identity receipt', () => {
  it('records the 113 of the file that was copied, read once, before the job is done (AC1)', async () => {
    // Two formats, two identities: the receipt is the azw3's, the file sent
    await put(`${STEM}.mobi`, mobiFile({ title: TITLE, uuid: OTHER_UUID, cdetype: 'EBOK' }))
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    const opened: string[] = []
    Object.assign(fs, {
      open: (p: PathLike, flags?: string | number) => {
        opened.push(String(p))
        return realFs.open(p, flags)
      }
    })
    const seenAtDone: string[][] = []
    vi.spyOn(events, 'broadcast').mockImplementation((channel, payload) => {
      if (channel === 'transferProgress' && (payload as TransferJob).status === 'done') {
        seenAtDone.push(getBookDeviceIdentities().map((r) => r.uuid))
      }
    })

    const job = await transfer()

    expect(job.status).toBe('done')
    expect(getBookDeviceIdentities()).toEqual([{ bookId: 'a', uuid: UUID }])
    // Recorded before `done` is announced, not after
    expect(seenAtDone).toEqual([[UUID]])
    // One open to copy it, one to read its identity — the cover entry reuses that
    // read instead of making a third
    expect(opened.filter((p) => p === join(bookDir, `${STEM}.azw3`))).toHaveLength(2)
  })

  it('writes nothing for a PDF, or a file with no 113, and still lands the send (AC7)', async () => {
    updateBook('a', { formats: ['pdf'] })
    await put(`${STEM}.pdf`, '%PDF-1.4 bytes')
    expect((await transfer()).status).toBe('done')
    expect(getBookDeviceIdentities()).toEqual([])

    await fs.rm(join(bookDir, `${STEM}.pdf`))
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, cdetype: 'EBOK' }))
    expect((await transfer()).status).toBe('done')
    expect(getBookDeviceIdentities()).toEqual([])
  })

  it('records the copied reflow’s 113, which a later regeneration does not change (AC8)', async () => {
    updateBook('a', { formats: ['pdf'] })
    await put(`${STEM}.pdf`, '%PDF-1.4 bytes')
    const derived = join(bookDir, 'derived')
    await fs.mkdir(derived)
    await fs.writeFile(join(derived, 'reflow.epub'), 'reflowed epub')
    vi.mocked(reflow.ensure).mockResolvedValue(PRODUCED)
    vi.mocked(sidecar.call).mockImplementation(async (_method, params) => {
      await fs.writeFile(
        (params as { output_path: string }).output_path,
        mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' })
      )
      return {}
    })

    const job = await transfer()
    expect(job).toMatchObject({ status: 'done', format: 'azw3' })
    expect(getBookDeviceIdentities()).toEqual([{ bookId: 'a', uuid: UUID }])

    // The library's reflow is regenerated and carries a new identity; the copy
    // on the device does not, and the receipt is about the copy
    await fs.writeFile(
      join(derived, 'reflow.azw3'),
      mobiFile({ title: TITLE, uuid: OTHER_UUID, cdetype: 'EBOK' })
    )
    expect(getBookDeviceIdentities()).toEqual([{ bookId: 'a', uuid: UUID }])
  })

  it('lands the send and records nothing when the header cannot be read (AC12)', async () => {
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    const source = join(bookDir, `${STEM}.azw3`)
    let opens = 0
    Object.assign(fs, {
      open: (p: PathLike, flags?: string | number) => {
        // The copy's own open succeeds; the header read after it does not
        if (String(p) === source && ++opens > 1) {
          return Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }))
        }
        return realFs.open(p, flags)
      }
    })

    const job = await transfer()

    expect(job).toMatchObject({ status: 'done', format: 'azw3' })
    expect(job.error).toBeUndefined()
    expect(await documents()).toEqual([`${TITLE}.azw3`])
    expect(getBookDeviceIdentities()).toEqual([])
    expect(await thumbnails()).toEqual([])
    // The history row for the send is still written, as a success
    expect(deviceManager.noteSentFile).toHaveBeenCalledWith(DEVICE_ID, 'a', `${TITLE}.azw3`)
  })

  it('lands the send when the receipt itself cannot be stored (AC12)', async () => {
    await put(`${STEM}.azw3`, mobiFile({ title: TITLE, uuid: UUID, cdetype: 'EBOK' }))
    getDb().exec('DROP TABLE book_device_identity')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const job = await transfer()

    expect(job.status).toBe('done')
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not record the device identity'),
      expect.anything()
    )
  })
})

describe('a Kobo send', () => {
  const KOBO_ID = 'kobo:KOBOeReader'
  const KOBO_TITLE = 'The Fixture Codex'
  const AZW3_ONLY = "This book is only in AZW3, which a Kobo can't read."
  const NOTHING_READABLE = "This book's folder has no EPUB, MOBI or PDF — nothing a Kobo can read."

  beforeEach(() => {
    updateBook('a', { title: KOBO_TITLE })
    vi.mocked(deviceManager.getDevice).mockReturnValue({
      id: KOBO_ID,
      kind: 'kobo',
      name: 'Kobo',
      mountPath: mount,
      freeBytes: 4_000_000_000
    })
  })

  async function koboTransfer(): Promise<TransferJob> {
    const { jobId } = sendToDevice('a', KOBO_ID)
    await vi.waitFor(() => {
      expect(['done', 'error']).toContain(getTransferProgress(jobId)?.status)
    })
    return getTransferProgress(jobId)!
  }

  const musaeum = (): Promise<string[]> => fs.readdir(join(mount, 'Musaeum')).then((f) => f.sort())
  const arrived = (name: string): Promise<string> =>
    fs.readFile(join(mount, 'Musaeum', name), 'utf8')
  const logged = (): { format: string; error: string | null }[] =>
    getDb()
      .prepare('SELECT format_sent AS format, error FROM device_history WHERE book_id = ?')
      .all('a') as {
      format: string
      error: string | null
    }[]

  it('an EPUB book copies the EPUB into Musaeum/ and converts nothing', async () => {
    await put(`${STEM}.epub`, 'epub bytes')
    await putCover()

    const job = await koboTransfer()

    expect(job).toMatchObject({ status: 'done', format: 'epub', progress: 1 })
    expect(await musaeum()).toEqual([`${KOBO_TITLE}.epub`])
    expect((await fs.stat(join(mount, 'Musaeum', `${KOBO_TITLE}.epub`))).size).toBe(
      Buffer.byteLength('epub bytes')
    )
    expect(logged()).toEqual([{ format: 'epub', error: null }])
    expect(sidecar.call).not.toHaveBeenCalled()
    // The Kindle's cover cache is a `system/` tree; a Kobo send writes none
    expect(existsSync(join(mount, 'system'))).toBe(false)
    expect(existsSync(join(mount, 'documents'))).toBe(false)
  })

  it('EPUB beats MOBI', async () => {
    await put(`${STEM}.mobi`, 'mobi bytes')
    await put(`${STEM}.epub`, 'epub bytes')

    const job = await koboTransfer()

    expect(job).toMatchObject({ status: 'done', format: 'epub' })
    expect(await musaeum()).toEqual([`${KOBO_TITLE}.epub`])
  })

  it('a MOBI-only book sends the MOBI', async () => {
    await put(`${STEM}.mobi`, 'mobi bytes')

    const job = await koboTransfer()

    expect(job).toMatchObject({ status: 'done', format: 'mobi' })
    expect(await arrived(`${KOBO_TITLE}.mobi`)).toBe('mobi bytes')
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  describe('a PDF book', () => {
    const derived = (): string => join(bookDir, 'derived')

    beforeEach(async () => {
      updateBook('a', { formats: ['pdf'] })
      await put(`${STEM}.pdf`, '%PDF-1.4 bytes')
    })

    it('a PDF-only book sends its reflow as {title}.epub without touching formats', async () => {
      await fs.mkdir(derived())
      await fs.writeFile(join(derived(), 'reflow.epub'), 'reflowed epub')
      vi.mocked(reflow.ensure).mockResolvedValue(PRODUCED)

      const job = await koboTransfer()

      expect(job).toMatchObject({ status: 'done', format: 'epub' })
      expect(await musaeum()).toEqual([`${KOBO_TITLE}.epub`])
      expect(await arrived(`${KOBO_TITLE}.epub`)).toBe('reflowed epub')
      expect(logged()).toEqual([{ format: 'epub', error: null }])
      expect(sidecar.call).not.toHaveBeenCalled()
      expect(getBook('a')?.formats).toEqual(['pdf'])
      expect(librarySync.upsertCatalog).not.toHaveBeenCalled()
      expect(existsSync(join(bookDir, 'metadata.json'))).toBe(false)
    })

    it('a PDF the reflow refuses goes as the PDF', async () => {
      const job = await koboTransfer()

      expect(job).toMatchObject({ status: 'done', format: 'pdf' })
      expect(await arrived(`${KOBO_TITLE}.pdf`)).toBe('%PDF-1.4 bytes')
    })

    it('an AZW3 + PDF book takes the PDF branch', async () => {
      await put(`${STEM}.azw3`, 'azw3 bytes')

      const job = await koboTransfer()

      expect(job).toMatchObject({ status: 'done', format: 'pdf' })
      expect(await musaeum()).toEqual([`${KOBO_TITLE}.pdf`])
    })
  })

  it('an AZW3-only book fails with the Kobo sentence and copies nothing', async () => {
    await put(`${STEM}.azw3`, 'azw3 bytes')

    const job = await koboTransfer()

    expect(job).toMatchObject({ status: 'error', error: AZW3_ONLY })
    expect(await musaeum().catch(() => [])).toEqual([])
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('a folder with nothing readable fails with the Kobo sentence', async () => {
    await put('cover_full.jpg', 'not a book')

    const job = await koboTransfer()

    expect(job).toMatchObject({ status: 'error', error: NOTHING_READABLE })
  })

  it('a MOBI sent to a Kobo records no identity', async () => {
    await put(`${STEM}.mobi`, mobiFile({ title: KOBO_TITLE, uuid: UUID, cdetype: 'EBOK' }))
    await putCover()
    putBookDeviceIdentity('a', UUID, 'backfill')
    const rows = (): unknown[] =>
      getDb().prepare('SELECT book_id, uuid, source, recorded_at FROM book_device_identity').all()
    const before = rows()
    expect(before).toHaveLength(1)

    const job = await koboTransfer()

    expect(job.status).toBe('done')
    expect(rows()).toEqual(before)
    expect(existsSync(join(mount, 'system'))).toBe(false)
  })
})

describe('the queue’s preconditions', () => {
  it('refuses to queue a send while the library folder is gone', async () => {
    // A folder, so the refusal names the folder. This case pinned the word
    // "offline" until the local-library spec split the vocabulary: an
    // unavailable *folder* is missing — something moved it and only the user can
    // say where — while only a share that dropped is offline. The gate is
    // unchanged; the sentence is not.
    await nas.setLibraryRoot(join(root, 'gone'))

    expect(() => sendToDevice('a', DEVICE_ID)).toThrow(/library folder is missing/i)
    expect(() => sendToDevice('a', DEVICE_ID)).not.toThrow(/NAS/)
  })

  it('refuses to queue a send while a share is away', async () => {
    await nas.setLibraryRoot(join(root, 'gone'))
    // The picker derives a kind from the folder it is handed, so the share is
    // what a previous pick on a share would have recorded
    setConfig(LIBRARY_KIND_KEY, 'network')
    await nas.checkHealth()

    expect(() => sendToDevice('a', DEVICE_ID)).toThrow(/offline/)
    // A real retry would shell `open -g smb://…` on the machine running this
    // suite, so the ladder is disarmed before the case ends
    nas.stopHealthChecks()
  })

  it('refuses to queue a send to a device that is not connected', () => {
    vi.mocked(deviceManager.getDevice).mockReturnValue(null)

    expect(() => sendToDevice('a', DEVICE_ID)).toThrow('Device is not connected')
  })
})
