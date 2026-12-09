import { mkdtempSync, rmSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import * as bookFiles from './book-files'
import { closeDb, getBook, insertBook } from './db'
import * as librarySync from './library-sync'
import { getMigrationProgress, startMigration, startPdfTopUp } from './migration'
import * as nas from './nas-manager'
import * as sidecar from './sidecar'

/**
 * Stubbed: `topup_pdfs` copies PDFs out of a Calibre library in Python. What
 * these cases decide is what the main process records once the sidecar reports
 * a PDF attached, so the case does the copy itself and scripts the report.
 */
vi.mock('./sidecar', () => ({ call: vi.fn(), onNotification: vi.fn(() => () => undefined) }))

/** Real, behind a seam, so one case can make the recompute fail the way a flaky share does. */
vi.mock('./book-files', async (importOriginal) => {
  const real = await importOriginal<typeof import('./book-files')>()
  return { ...real, computeFileSizeBytes: vi.fn(real.computeFileSizeBytes) }
})

/** The catalog writes are NAS files the cases do not read; one case reads what was asked. */
vi.mock('./library-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./library-sync')>()),
  writeFullCatalog: vi.fn(),
  writeCatalogOf: vi.fn()
}))

/** A stored size no folder could produce, so a case can tell a recompute from a carry-forward. */
const STALE = 999_999
const EPUB = 'epub bytes on the share'
const PDF = 'pdf bytes the top-up copied'
/** What the sidecar reports for the PDF it attached: deliberately not the PDF's real size. */
const REPORTED = 4242

let root: string
let bookDir: string

/** Script the sidecar to have attached a PDF to book `a`, and wait for the job to finish. */
async function topUp(): Promise<void> {
  vi.mocked(sidecar.call).mockImplementation(async () => {
    await fs.writeFile(join(bookDir, 'Dune.pdf'), PDF)
    return {
      attached: [{ book_id: 'a', file_size_bytes: REPORTED }],
      already_present: [],
      new_books: []
    }
  })
  const { jobId } = startPdfTopUp('/calibre')
  await vi.waitFor(() => expect(getMigrationProgress(jobId)?.phase).toBe('done'))
}

beforeEach(async () => {
  closeDb()
  const userData = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(userData, f), { force: true })
  }
  root = mkdtempSync(join(tmpdir(), 'musaeum-library-'))
  await nas.setLibraryRoot(root)
  bookDir = join(root, 'books/a')
  await fs.mkdir(bookDir, { recursive: true })
  await fs.writeFile(join(bookDir, 'Dune.epub'), EPUB)
  insertBook({ ...makeBook('a', 'Dune'), formats: ['epub'], fileSizeBytes: STALE })
  vi.mocked(sidecar.call).mockReset()
  vi.mocked(bookFiles.computeFileSizeBytes).mockClear()
})

afterEach(() => {
  nas.stopHealthChecks()
  rmSync(root, { recursive: true, force: true })
})

describe('the PDF top-up', () => {
  it('records the attached PDF and recomputes the size from the folder', async () => {
    await topUp()

    const book = getBook('a')
    expect(book?.formats).toEqual(['epub', 'pdf'])
    // The disk's sum: neither the stored value nor the stored value plus the report
    expect(book?.fileSizeBytes).toBe(EPUB.length + PDF.length)
  })

  it('falls back to the stored size plus the reported one when the folder cannot be measured', async () => {
    vi.mocked(bookFiles.computeFileSizeBytes).mockResolvedValueOnce(null)

    await topUp()

    expect(bookFiles.computeFileSizeBytes).toHaveBeenCalledWith(bookDir)
    expect(getBook('a')?.fileSizeBytes).toBe(STALE + REPORTED)
  })
})

describe('the migration', () => {
  it('writes the target’s catalog from the books it migrated, not from the whole cache', async () => {
    // The cache already holds this machine's library (book `a`); the target is
    // another folder, not the current root until the cutover (cache_root)
    const target = mkdtempSync(join(tmpdir(), 'musaeum-target-'))
    vi.mocked(sidecar.call).mockResolvedValue({ books: [{ id: 'm-1', title: 'The Migrated' }] })
    const { jobId } = startMigration({
      calibrePath: '/calibre',
      targetLibraryRoot: target,
      hydrate: false
    })
    await vi.waitFor(() => expect(getMigrationProgress(jobId)?.phase).toBe('done'))

    expect(librarySync.writeCatalogOf).toHaveBeenCalledTimes(1)
    const [where, books] = vi.mocked(librarySync.writeCatalogOf).mock.calls[0]!
    expect(where).toBe(target)
    expect(books.map((b) => b.id)).toEqual(['m-1'])
    rmSync(target, { recursive: true, force: true })
  })
})
