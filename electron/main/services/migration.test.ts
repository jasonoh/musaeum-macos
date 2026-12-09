import { mkdtempSync, rmSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import * as bookFiles from './book-files'
import { readCatalog } from './catalog'
import { closeDb, getBook, getBooks, insertBook } from './db'
import {
  confirmCutover,
  getMigrationProgress,
  getMigrationTarget,
  setMigrationTarget,
  startMigration,
  startPdfTopUp
} from './migration'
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
  // The cache holds this machine's library (book `a`); the target is another
  // folder, and is not the current library until the cutover
  let target: string
  const migrate = async (): Promise<string> => {
    vi.mocked(sidecar.call).mockResolvedValue({ books: [{ id: 'm-1', title: 'The Migrated' }] })
    setMigrationTarget(target)
    const { jobId } = startMigration({ calibrePath: '/calibre', hydrate: false })
    await vi.waitFor(() => expect(getMigrationProgress(jobId)?.phase).not.toBe('scanning'))
    await vi.waitFor(() => expect(['done', 'error']).toContain(getMigrationProgress(jobId)?.phase))
    return jobId
  }

  beforeEach(() => {
    target = mkdtempSync(join(tmpdir(), 'musaeum-target-'))
    setMigrationTarget(null)
  })
  afterEach(() => {
    rmSync(target, { recursive: true, force: true })
  })

  it('refuses a target whose books folder already holds books, before anything runs', async () => {
    await fs.mkdir(join(target, 'books', 'an-earlier-copy'), { recursive: true })

    setMigrationTarget(target)
    expect(() => startMigration({ calibrePath: '/calibre', hydrate: false })).toThrow(
      'That folder already holds books'
    )
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('will not start before a folder has been chosen in main', () => {
    expect(() => startMigration({ calibrePath: '/calibre', hydrate: false })).toThrow(
      'Choose a folder for the new library first'
    )
    expect(sidecar.call).not.toHaveBeenCalled()
  })

  it('uses up the chosen folder when it starts, so a retry chooses again', async () => {
    await migrate()

    expect(getMigrationTarget()).toBeNull()
  })

  it('takes a target whose books folder holds only dotfiles', async () => {
    await fs.mkdir(join(target, 'books'), { recursive: true })
    await fs.writeFile(join(target, 'books', '.DS_Store'), '')

    const jobId = await migrate()

    expect(getMigrationProgress(jobId)?.phase).toBe('done')
  })

  it('leaves the current library’s cache alone until the cutover', async () => {
    const jobId = await migrate()

    expect(getMigrationProgress(jobId)?.phase).toBe('done')
    expect(getBooks().map((b) => b.id)).toEqual(['a'])
    expect(getBook('m-1')).toBeNull()
  })

  it('has written the target’s catalog, of the migrated books only, by the time it reports done', async () => {
    await migrate()

    const written = await readCatalog(target)
    expect(written?.books.map((b) => b.id)).toEqual(['m-1'])
    expect(nas.getLibraryRoot()).toBe(root)
  })

  it('fails when the target’s catalog cannot be written, rather than offering an empty library', async () => {
    // A folder, with something in it, where catalog.json should be: the write
    // cannot replace it, and the target itself is still an empty library folder
    await fs.mkdir(join(target, 'catalog.json', 'in-the-way'), { recursive: true })

    const jobId = await migrate()

    expect(getMigrationProgress(jobId)?.phase).toBe('error')
  })

  it('withdraws an earlier migration’s unconfirmed cutover when a new one starts', async () => {
    await migrate()
    // The second run fails, so it has no cutover of its own to offer
    const first = target
    target = join(first, 'second')
    await fs.mkdir(join(target, 'catalog.json', 'in-the-way'), { recursive: true })

    await migrate()

    await expect(confirmCutover()).rejects.toThrow('No completed migration awaiting cutover')
    expect(nas.getLibraryRoot()).toBe(root)
    target = first
  })

  it('switches to the target at the cutover and adopts its catalog', async () => {
    await migrate()

    await confirmCutover()

    expect(nas.getLibraryRoot()).toBe(target)
    // What the target's catalog holds is what the library now shows
    const adopted = (await readCatalog(target))?.books.map((b) => b.id)
    expect(getBooks().map((b) => b.id)).toEqual(adopted)
    expect(adopted).toContain('m-1')
  })
})
