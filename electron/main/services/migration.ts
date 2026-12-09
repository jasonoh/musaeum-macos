import { randomUUID } from 'crypto'
import { promises as fs, readdirSync } from 'fs'
import { extname, join } from 'path'
import type { Book, BookFormat, ReadStatus } from '@shared/book.types'
import type {
  MigrationJob,
  MigrationOptions,
  MigrationProgress,
  MigrationScan
} from '@shared/metadata.types'
import { computeFileSizeBytes } from './book-files'
import * as catalog from './catalog'
import * as db from './db'
import { broadcast } from './events'
import * as librarySync from './library-sync'
import * as nasManager from './nas-manager'
import * as sidecar from './sidecar'

const BOOK_EXTENSIONS = new Set(['.epub', '.mobi', '.azw3', '.pdf'])

const jobs = new Map<string, MigrationProgress>()
let pendingCutoverRoot: string | null = null
/**
 * The folder the user chose for the next migration, from main's own dialog
 * (`ipc/migration.ts`). The renderer only shows it: taking the target from the
 * renderer let a path from IPC reach a directory read here and the sidecar's
 * copies (Sonar `tssecurity:S2083`, 2026-12-09). A migration consumes it, so a
 * retry chooses again.
 */
let chosenTarget: string | null = null

export function setMigrationTarget(path: string | null): void {
  chosenTarget = path
}

export function getMigrationTarget(): string | null {
  return chosenTarget
}

export function getMigrationProgress(jobId: string): MigrationProgress | null {
  return jobs.get(jobId) ?? null
}

/**
 * Read-only scan of a Calibre library: counts book files and checks for
 * metadata.db. Never modifies the source library.
 */
export async function scanCalibreLibrary(calibrePath: string): Promise<MigrationScan> {
  const formatCounts: Record<string, number> = {}
  let bookCount = 0
  let sizeBytes = 0

  // Calibre layout: {library}/{Author}/{Title (id)}/files
  const authors = await fs.readdir(calibrePath, { withFileTypes: true })
  for (const author of authors) {
    if (!author.isDirectory() || author.name.startsWith('.')) continue
    const authorDir = join(calibrePath, author.name)
    let titles
    try {
      titles = await fs.readdir(authorDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const title of titles) {
      if (!title.isDirectory()) continue
      const titleDir = join(authorDir, title.name)
      let files: string[]
      try {
        files = await fs.readdir(titleDir)
      } catch {
        continue
      }
      let hasBook = false
      for (const f of files) {
        const ext = extname(f).toLowerCase()
        if (!BOOK_EXTENSIONS.has(ext)) continue
        hasBook = true
        formatCounts[ext.slice(1)] = (formatCounts[ext.slice(1)] ?? 0) + 1
        try {
          sizeBytes += (await fs.stat(join(titleDir, f))).size
        } catch {
          /* unreadable file — skip from size estimate */
        }
      }
      if (hasBook) bookCount++
    }
  }

  const hasMetadataDb = await fs
    .access(join(calibrePath, 'metadata.db'))
    .then(() => true)
    .catch(() => false)

  return { calibrePath, bookCount, formatCounts, hasMetadataDb, estimatedSizeBytes: sizeBytes }
}

interface MigratedBookRecord {
  id: string
  title: string
  sort_title?: string
  author?: string
  author_sort?: string
  publisher?: string
  published_date?: string
  language?: string
  description?: string
  identifiers?: Record<string, string>
  series?: { name: string; index: number; total?: number } | null
  tags?: string[]
  rating?: number | null
  formats: string[]
  cover_thumb?: string
  cover_full?: string
  file_size_bytes?: number
  needs_review?: boolean
  read_status?: string
}

/**
 * A migration copies into a folder that holds no books yet.
 *
 * Every book the sidecar copies gets a fresh `uuid4()` folder and the ISBN
 * dedupe lasts one run, so a second migration into a folder that already has
 * books copies all of them again beside the first run's, which are on disk but
 * in no library (a later Rebuild would bring both in). Requiring an empty
 * `books/` is what makes a failed migration safe to try again: the retry goes
 * into a new folder, and it also stops a migration into an existing library.
 * Dotfiles (`.DS_Store`) are not books. A folder with no `books/` at all is
 * empty. Read synchronously: it is one listing, before any job exists.
 */
function assertEmptyTarget(root: string): void {
  let entries: string[]
  try {
    entries = readdirSync(join(root, 'books'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  if (entries.some((name) => !name.startsWith('.'))) {
    throw new Error(
      'That folder already holds books. Choose a new, empty folder for the migrated library.'
    )
  }
}

/**
 * Full migration, orchestrated by the Python sidecar (migrate_library).
 * The sidecar copies files into the target structure and streams progress
 * notifications; the original Calibre library is never modified. On success
 * the target's own catalog is written; the cache and the library root change
 * only on an explicit confirmCutover().
 */
export function startMigration(options: MigrationOptions): MigrationJob {
  const target = chosenTarget
  if (!target) throw new Error('Choose a folder for the new library first')
  if (options.calibrePath === target) {
    throw new Error('Target library must be a different folder than the Calibre library')
  }
  assertEmptyTarget(target)
  // Consumed only by a job that starts: a refusal leaves the choice the wizard
  // still shows, so pressing Start again refuses again rather than asking anew
  chosenTarget = null
  // A new migration supersedes one that finished without a cutover: its target
  // is not this one, and "Switch" must not jump to it if this run fails
  pendingCutoverRoot = null
  const jobId = randomUUID()
  const progress: MigrationProgress = {
    jobId,
    phase: 'scanning',
    total: 0,
    completed: 0,
    migrated: 0,
    needsReview: 0,
    noMetadata: 0,
    duplicates: 0,
    currentTitle: null
  }
  jobs.set(jobId, progress)

  const unsubscribe = sidecar.onNotification('migration_progress', (params) => {
    const p = params as Partial<MigrationProgress> & { job_id?: string }
    if (p.job_id !== jobId) return
    Object.assign(progress, {
      phase: p.phase ?? progress.phase,
      total: p.total ?? progress.total,
      completed: p.completed ?? progress.completed,
      migrated: p.migrated ?? progress.migrated,
      needsReview: p.needsReview ?? progress.needsReview,
      noMetadata: p.noMetadata ?? progress.noMetadata,
      duplicates: p.duplicates ?? progress.duplicates,
      currentTitle: p.currentTitle ?? progress.currentTitle
    })
  })

  void (async () => {
    try {
      const result = await sidecar.call<{ books: MigratedBookRecord[] }>(
        'migrate_library',
        {
          job_id: jobId,
          calibre_path: options.calibrePath,
          target_root: target,
          hydrate: options.hydrate
        },
        // Migrating thousands of books takes hours
        1000 * 60 * 60 * 12
      )
      // The target is not the current library until the cutover, so its books go
      // into the target's own catalog and nowhere else: the cache is the
      // library the user is still looking at, and a row of the target's in it
      // would show there, and be written into *that* library's catalog by its
      // next full write (`docs/invariants/nas-and-catalog.md`, invariant 1).
      // The cutover adopts this catalog the way any library switch does.
      // Awaited, not tracked: a target with no catalog would be adopted as an
      // empty library, so a write that fails fails the migration instead.
      await catalog.replaceCatalog(target, migratedBooks(result.books))
      pendingCutoverRoot = target
      progress.phase = 'done'
    } catch (err) {
      progress.phase = 'error'
      progress.error = err instanceof Error ? err.message : String(err)
    } finally {
      unsubscribe()
    }
  })()

  return { jobId }
}

interface TopUpResult {
  attached: { book_id: string; file_size_bytes: number }[]
  already_present: { book_id: string }[]
  new_books: MigratedBookRecord[]
  stats: { attached: number; added: number; skipped: number; errors: number }
}

/**
 * Re-runnable Calibre PDF top-up: attaches skipped PDFs to matched existing
 * books and imports PDF-only Calibre books as new entries. Matching happens
 * in the sidecar against an index of the current library.
 */
export function startPdfTopUp(calibrePath: string): MigrationJob {
  const libraryRoot = nasManager.getLibraryRoot()
  if (!libraryRoot) throw new Error('No library folder is configured')
  nasManager.assertOnline()

  const jobId = randomUUID()
  const progress: MigrationProgress = {
    jobId,
    phase: 'scanning',
    total: 0,
    completed: 0,
    migrated: 0,
    needsReview: 0,
    noMetadata: 0,
    duplicates: 0,
    attached: 0,
    added: 0,
    skipped: 0,
    errors: 0,
    currentTitle: null
  }
  jobs.set(jobId, progress)

  const unsubscribe = sidecar.onNotification('migration_progress', (params) => {
    const p = params as Partial<MigrationProgress> & { job_id?: string }
    if (p.job_id !== jobId) return
    Object.assign(progress, {
      phase: p.phase ?? progress.phase,
      total: p.total ?? progress.total,
      completed: p.completed ?? progress.completed,
      attached: p.attached ?? progress.attached,
      added: p.added ?? progress.added,
      skipped: p.skipped ?? progress.skipped,
      errors: p.errors ?? progress.errors,
      currentTitle: p.currentTitle ?? progress.currentTitle
    })
  })

  void (async () => {
    try {
      const libraryIndex = db.getBooks().map((b) => ({
        id: b.id,
        goodreads: b.goodreadsId,
        isbn_13: b.isbn13,
        title: b.title,
        author: b.author,
        nas_path: b.nasPath ?? join('books', b.id)
      }))
      const result = await sidecar.call<TopUpResult>(
        'topup_pdfs',
        {
          job_id: jobId,
          calibre_path: calibrePath,
          target_root: libraryRoot,
          library_index: libraryIndex
        },
        // Copying ~2k PDFs over SMB takes a while
        1000 * 60 * 60 * 12
      )
      for (const a of result.attached) {
        const book = db.getBook(a.book_id)
        if (!book) {
          console.error(`[migration] topup attached book ${a.book_id} not found in cache`)
          continue
        }
        // Recompute from disk rather than add the sidecar-reported PDF size on
        // top of the stored value: that stored value is exactly the "never
        // revisited" snapshot this recompute policy exists to stop trusting, so
        // an increment on top of it just carries forward whatever drift already
        // existed. Falls back to the increment only if the recompute itself
        // fails (flaky share).
        const bookDir = join(libraryRoot, book.nasPath ?? join('books', book.id))
        const fileSizeBytes =
          (await computeFileSizeBytes(bookDir)) ?? (book.fileSizeBytes ?? 0) + a.file_size_bytes
        db.updateBook(a.book_id, {
          formats: [...new Set<BookFormat>([...book.formats, 'pdf'])],
          fileSizeBytes
        })
      }
      // Self-heal: a folder that already had a PDF (e.g. from a crash-
      // interrupted earlier run) may not have its 'pdf' format recorded in
      // SQLite yet — ensure it idempotently, without touching file size.
      for (const p of result.already_present) {
        const book = db.getBook(p.book_id)
        if (!book) {
          console.error(`[migration] topup already-present book ${p.book_id} not found in cache`)
          continue
        }
        if (!book.formats.includes('pdf')) {
          db.updateBook(p.book_id, {
            formats: [...new Set<BookFormat>([...book.formats, 'pdf'])]
          })
        }
      }
      insertMigratedBooks(result.new_books)
      librarySync.writeFullCatalog()
      progress.phase = 'done'
      broadcast('libraryChanged')
    } catch (err) {
      progress.phase = 'error'
      progress.error = err instanceof Error ? err.message : String(err)
    } finally {
      unsubscribe()
    }
  })()

  return { jobId }
}

/**
 * The sidecar's records as books, for the target's catalog. Not inserted into
 * the cache: until the cutover the cache is another library's (see
 * `startMigration`), and the cutover's adopt is what brings these in.
 */
function migratedBooks(records: MigratedBookRecord[]): Book[] {
  const now = new Date().toISOString()
  return records.map((r): Book => ({
    id: r.id,
    title: r.title,
    sortTitle: r.sort_title ?? null,
    author: r.author ?? null,
    authorSort: r.author_sort ?? null,
    publisher: r.publisher ?? null,
    publishedDate: r.published_date ?? null,
    language: r.language ?? null,
    description: r.description ?? null,
    isbn10: r.identifiers?.isbn_10 ?? null,
    isbn13: r.identifiers?.isbn_13 ?? null,
    goodreadsId: r.identifiers?.goodreads ?? null,
    openlibraryId: r.identifiers?.openlibrary ?? null,
    seriesName: r.series?.name ?? null,
    seriesIndex: r.series?.index ?? null,
    seriesTotal: r.series?.total ?? null,
    coverThumbPath: r.cover_thumb ?? null,
    coverFullPath: r.cover_full ?? null,
    formats: (r.formats ?? []) as BookFormat[],
    tags: r.tags ?? [],
    rating: r.rating ?? null,
    dateAdded: now,
    lastModified: now,
    fileSizeBytes: r.file_size_bytes ?? null,
    readStatus: (r.read_status ?? 'unread') as ReadStatus,
    readStatusAt: null,
    nasPath: join('books', r.id),
    readingState: null,
    ownedFields: {}
  }))
}

/**
 * Insert records into the cache; returns the ids that went in. Only for the PDF
 * top-up, which adds to the library the user is on — a migration's books wait
 * for the cutover (see `migratedBooks`).
 */
function insertMigratedBooks(records: MigratedBookRecord[]): Set<string> {
  const inserted = new Set<string>()
  // One transaction for the whole batch. A failing insert is a single statement,
  // which SQLite rolls back on its own; the catch keeps it from escaping, so one
  // bad record is logged and skipped without undoing the rest.
  db.getDb().transaction(() => {
    for (const book of migratedBooks(records)) {
      try {
        db.insertBook(book)
        inserted.add(book.id)
      } catch (err) {
        console.error(`[migration] failed to insert ${book.title}:`, err)
      }
    }
  })()
  return inserted
}

/** Point the app at the migrated library. Explicit, user-confirmed. */
export async function confirmCutover(): Promise<void> {
  if (!pendingCutoverRoot) throw new Error('No completed migration awaiting cutover')
  await nasManager.setLibraryRoot(pendingCutoverRoot)
  // The switch the library picker makes, in the same order: the root, then the
  // adopt of the catalog the migration wrote — awaited here so the wizard's
  // reload after this call already sees the migrated books
  await librarySync.syncOnConnect()
  pendingCutoverRoot = null
  broadcast('libraryChanged')
}
