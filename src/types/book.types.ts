import type { OwnedFields } from './metadata.types'

export type BookFormat = 'epub' | 'mobi' | 'azw3' | 'pdf'

/**
 * The on-disk extension for each format, with its dot. The one declaration of
 * "what is a book file" the on-ramps share: the drag-drop gate and the native
 * picker's filter are both derived from this map, so they cannot disagree.
 *
 * The `Record<BookFormat, …>` is load-bearing — a sixth format without an
 * extension is a `npm run typecheck` failure, which is the only place a new
 * union member can be caught before it leaves an on-ramp behind. Five other
 * declarations of this fact still exist in the main process
 * (`services/importer.ts`, `services/book-files.ts`, `ipc/migration.ts`,
 * `services/file-watcher.ts`, `sidecar/pipeline/migrate.py`); they are
 * deliberately not folded in here, and each one still has to be updated by
 * hand when a format is added.
 */
export const BOOK_FILE_EXTENSIONS: Record<BookFormat, string> = {
  epub: '.epub',
  mobi: '.mobi',
  azw3: '.azw3',
  pdf: '.pdf'
}

/**
 * Whether a filename is one the import pipeline accepts. Case-insensitive
 * because Finder hands over the on-disk name, and a suffix match rather than a
 * `split('.')` so a name with no extension at all ("epub") is rejected.
 *
 * Exported (rather than left in the drop handler) because a file either on-ramp
 * rejects never reaches main — a missing extension there is a silent no-op, not
 * a failed import — and PDF became first-class in Phase 1.5 with the drop gate
 * left behind on the old three formats.
 */
export function isBookFile(name: string): boolean {
  const lower = name.toLowerCase()
  return Object.values(BOOK_FILE_EXTENSIONS).some((ext) => lower.endsWith(ext))
}

/**
 * `dialog.showOpenDialog`'s filter for the book-file picker, derived from the
 * same map. Electron takes extensions without their dots, so the derivation
 * lives here beside the list rather than at the call site: a hand-written
 * filter array in the handler would be the sixth declaration of this fact, and
 * the one a new format is most likely to miss.
 */
export function bookFileFilter(): { name: string; extensions: string[] } {
  return {
    name: 'Book files',
    extensions: Object.values(BOOK_FILE_EXTENSIONS).map((ext) => ext.replace(/^\./, ''))
  }
}

export type ReadStatus = 'unread' | 'reading' | 'read'

/**
 * Where the reader left off. `position` is opaque to Musaeum — an EPUB CFI,
 * whatever mobi.js yields for KF8, a page number for PDF — because three
 * engines have to share one schema and none of them agree on a format.
 * `percent` is the portable fallback: when a position no longer resolves,
 * the reader seeks to the fraction instead.
 */
export interface ReadingState {
  position: string | null
  percent: number
  updatedAt: string
}

/**
 * What the reader reports as the user moves through a book. `final` marks a
 * session boundary (reader closed, app quitting) — see reading-state.ts for
 * what that costs. Shared because the renderer sends it and the main process
 * consumes it.
 */
export interface ProgressReport {
  bookId: string
  position: string | null
  percent: number
  final: boolean
}

/**
 * What one reflow came to, in the app's spelling rather than the sidecar's.
 *
 * `status` is the pipeline's own three answers (D2/D9): `produced` wrote an
 * artifact on this call, `cached` found a current one, `fallback` wrote nothing
 * and `reason` is the one sentence to show (D6). `epub` and `stampFile` are
 * relative to the book folder and `''` when nothing was written; `pages`,
 * `bytes` and `seconds` are the pass's own measurements.
 */
export interface ReflowResult {
  status: 'produced' | 'cached' | 'fallback'
  reason: string
  verdict: string
  epub: string
  stampFile: string
  pages: number
  bytes: number
  seconds: number
}

/**
 * One `reflow_progress` frame, in the app's spelling.
 *
 * `phase` is the pipeline's — `start`, `layout`, `reading`, `writing`, `done`,
 * `cached`, `fallback` — plus one this app adds, `retrying`, and the two page
 * phases carry `completed` of `total` against the same page count. The sidecar
 * sends `book_id`; this is `bookId`, because it crosses into the renderer here
 * and every renderer type in this repo is camelCase.
 */
export interface ReflowProgress {
  bookId: string
  phase: string
  completed: number
  total: number
  /** The pipeline's own sentence — on `fallback`, and on this app's `retrying`. */
  reason?: string
}

/**
 * What a manual Refresh or Rebuild reports back. Both return the same *shape*
 * because either can become the other: `library-sync.refreshLibrary` walks and
 * rebuilds when the catalog is missing, so a caller cannot tell which ran
 * without being told. `canceled` is true only for a rebuild the user stopped,
 * and in that case nothing was written (and every count is 0).
 *
 * The counts are the run's report on rows it could not take at face value
 * (`docs/invariants/nas-and-catalog.md` → _A folder that is gone, and one that
 * cannot be read_):
 */
export interface CatalogSyncOutcome {
  books: number
  canceled: boolean
  /** Books this machine held whose folder is gone from `books/`: dropped, not kept. */
  gone: number
  /** Folders that could not be read: their books were kept exactly as they were. */
  unreadable: number
  /**
   * Books whose `metadata.json` claims a format with no file on disk: kept, with
   * only the formats a file is there for. Only the rebuild walk reads a book's
   * folder, so a Refresh reports 0 unless it fell back to that walk.
   */
  filesMissing: number
}

/**
 * The refresh-or-rebuild the status bar is showing. One shape for the whole
 * lifecycle — a live counter, then a settled line — because the job outlives
 * both the Settings dialog that triggers it and the sidebar row that used to
 * carry its progress. `outcome` settles in place rather than the line simply
 * disappearing, which is the failure `docs/invariants/refresh-feedback.md`
 * records for a job that stops reporting at the moment it matters.
 */
export interface CatalogSyncState {
  kind: 'refresh' | 'rebuild'
  completed: number
  /** Null until the walk's first progress event reports the folder count. */
  total: number | null
  outcome: 'running' | 'done' | 'canceled' | 'failed'
  /** Books the settled run produced; null while running, and when canceled. */
  books: number | null
  /** The settled run's report (`CatalogSyncOutcome`); 0 unless it finished. */
  gone: number
  unreadable: number
  filesMissing: number
}

export interface Book {
  id: string
  title: string
  sortTitle: string | null
  author: string | null
  authorSort: string | null
  publisher: string | null
  publishedDate: string | null
  language: string | null
  description: string | null
  isbn10: string | null
  isbn13: string | null
  goodreadsId: string | null
  openlibraryId: string | null
  seriesName: string | null
  seriesIndex: number | null
  seriesTotal: number | null
  coverThumbPath: string | null
  coverFullPath: string | null
  formats: BookFormat[]
  tags: string[]
  rating: number | null
  dateAdded: string | null
  lastModified: string | null
  fileSizeBytes: number | null
  readStatus: ReadStatus
  /** ISO time the user (or the reader's automatic advance) last set `readStatus`. `null` = no clock recorded; travels in metadata.json (`read_status_at`). */
  readStatusAt: string | null
  nasPath: string | null
  readingState: ReadingState | null
  /** { field: ISO time the user claimed it }. Travels in metadata.json (`owned_fields`). */
  ownedFields: OwnedFields
}

/** Reference compare, except arrays, which are compared by value. */
export function sameBookValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b)
  return false
}

/**
 * The format the in-app reader should open, in preference order. PDF is
 * deliberately absent until C2 ships — a PDF-only book falls through to the
 * system opener, where Preview handles it well.
 *
 * Exported because the order is not the reader's alone: a re-fetch asks the
 * sidecar to read a book's embedded metadata, and only an EPUB (or a PDF)
 * carries any as far as that extractor is concerned — so the file a card
 * would open and the file a re-fetch reads have to be the same choice.
 */
export const READABLE_FORMATS: BookFormat[] = ['epub', 'azw3', 'mobi']

export function readableFormat(book: Book): BookFormat | null {
  return READABLE_FORMATS.find((f) => book.formats.includes(f)) ?? null
}

/**
 * A format the in-app reader can be asked for.
 *
 * `'reflow'` is not a `BookFormat` and never becomes one (D3, AC2): it names a
 * *rendering* of the book's PDF, served from `{book}/derived/reflow.epub`, and
 * adding it to `formats` would make a PDF-only book claim an EPUB — changing its
 * format chip, its facet count, the phone's `preferredFormat` and what a Kindle
 * is offered.
 */
export type ReaderFormat = BookFormat | 'reflow'

/**
 * Whether the reader opens this book itself, and as what — or `null`, meaning
 * nothing the reader or the OS can open.
 *
 * The order is the feature (D1): a book with an EPUB, AZW3 or MOBI is read
 * exactly as it always was, and **a PDF-only book** opens the reader, which
 * produces a reflowed EPUB on demand (D7) and hands the book to the system
 * opener only if the pass refuses (D6).
 *
 * Deliberately narrower than the *feature's* trigger, which D1 sets at "holds a
 * PDF and no EPUB" (1,534 books) for the wire's benefit. This is the rule for
 * **when this Mac spends a pass**, and it asks only for a book the reader has no
 * other way to show: reflowing a `mobi`+`pdf` paper costs seconds and reads
 * worse when it fails, because a textless book that also holds a `mobi` would
 * forfeit a view this engine can render for Preview. The residual — those 45
 * books need an artifact before the phone can read them — is slice 4's, and R6
 * of `plans/2026-10-09-pdf-reflow-slice-3.md` records the trade.
 */
export function readerTarget(
  book: Book
): { kind: 'format'; format: BookFormat } | { kind: 'reflow' } | null {
  const readable = readableFormat(book)
  if (readable) return { kind: 'format', format: readable }
  return book.formats.includes('pdf') ? { kind: 'reflow' } : null
}

/**
 * Whether the wire advertises this book as reflowable (D1): it **holds a PDF and
 * no EPUB**.
 *
 * Deliberately broader than `readerTarget`: this is the trigger the *phone*
 * reads, and the EPUB is the only format both engines render, so a paper holding
 * a `mobi` beside its PDF is one the Mac reads today and the phone cannot. Both
 * rules read `formats` as a set, never by position (invariant 3). Shared by the
 * payload's `reflow.available` and the reflow route's refusal, so the member a
 * client reads and the answer it then gets cannot disagree.
 */
export function reflowAvailable(book: Pick<Book, 'formats'>): boolean {
  return book.formats.includes('pdf') && !book.formats.includes('epub')
}

/**
 * Format preference order: what the reader would open first, PDF last — it
 * has no in-app reader and is never converted, so it is the odd one out rather
 * than anyone's first choice.
 */
const FORMAT_ORDER: BookFormat[] = [...READABLE_FORMATS, 'pdf']

/**
 * The book's formats in preference order. One ordering rule for every label,
 * so a card's chip and its tooltip cannot disagree — the database's own array
 * order is not stable (`["epub","mobi"]` and `["mobi","epub"]` are both
 * common), which is why nothing may read `formats[0]` directly. Formats the
 * order doesn't know are kept, after the known ones.
 */
export function orderedFormats(book: Book): BookFormat[] {
  const known = FORMAT_ORDER.filter((f) => book.formats.includes(f))
  return [...known, ...book.formats.filter((f) => !known.includes(f))]
}

/**
 * The format a card names: the one the reader would open. A PDF-only book has
 * no *readable* format and still gets labeled — "PDF" is the one worth seeing
 * from across the grid (never converted, no in-app reader).
 */
export function primaryFormat(book: Book): BookFormat | null {
  return orderedFormats(book)[0] ?? null
}

export type SortField =
  | 'title'
  | 'author'
  | 'series'
  | 'date_added'
  | 'rating'
  | 'read_status'
  /**
   * When a book was put on the open shelf (bookshelves D8). Offered only inside a
   * shelf; reaching main without a `shelfId` it falls back to title, like any
   * field `SORT_SQL` has no expression for.
   */
  | 'shelf_added'
  /**
   * A queue's own order — the position the user gave each book. Ascending only:
   * main normalizes the direction, so `desc` reaching it still reads front to
   * back. Offered only inside a queue; without a `shelfId` it falls back to
   * title, like `shelf_added`.
   */
  | 'shelf_position'

export interface BookSort {
  field: SortField
  direction: 'asc' | 'desc'
}

/** Human labels for every field/direction pair the sort UI can produce. */
const SORT_LABELS: Record<SortField, { asc: string; desc: string }> = {
  title: { asc: 'Title A–Z', desc: 'Title Z–A' },
  author: { asc: 'Author A–Z', desc: 'Author Z–A' },
  series: { asc: 'Series', desc: 'Series (reversed)' },
  date_added: { asc: 'Oldest First', desc: 'Recently Added' },
  rating: { asc: 'Lowest Rated', desc: 'Highest Rated' },
  read_status: { asc: 'Read Status', desc: 'Read Status (reversed)' },
  shelf_added: {
    asc: 'Date Added to Shelf, Oldest First',
    desc: 'Date Added to Shelf, Newest First'
  },
  // One label for both directions: the direction is normalized in SQL, so a
  // reversed label would promise an order the read never produces
  shelf_position: { asc: 'Queue Order', desc: 'Queue Order' }
}

export function sortLabel(sort: BookSort): string {
  return SORT_LABELS[sort.field][sort.direction]
}

/**
 * Guard for a sort that came from outside the type system — a restored
 * preference from a build whose fields differed would otherwise reach
 * `db.SORT_SQL`, which has no expression for it.
 */
export function isBookSort(value: unknown): value is BookSort {
  if (typeof value !== 'object' || value === null) return false
  const { field, direction } = value as { field?: unknown; direction?: unknown }
  return (
    typeof field === 'string' &&
    Object.prototype.hasOwnProperty.call(SORT_LABELS, field) &&
    (direction === 'asc' || direction === 'desc')
  )
}

/**
 * The direction a field sorts on first click: alphabetical fields read best
 * ascending, while dates and ratings are most useful highest-first.
 */
export function defaultSortDirection(field: SortField): 'asc' | 'desc' {
  return field === 'date_added' || field === 'rating' || field === 'shelf_added' ? 'desc' : 'asc'
}

export interface BookFilters {
  authors?: string[]
  /**
   * One person, matched against every name in a book's author string — "Neil
   * Gaiman" finds *Good Omens* though the column holds "Neil Gaiman & Terry
   * Pratchett". Distinct from `authors`, which is the sidebar's exact-string
   * facet (and the REST API's `authors` parameter) and must stay one.
   */
  coAuthor?: string
  series?: string[]
  tags?: string[]
  formats?: BookFormat[]
  readStatus?: ReadStatus[]
  minRating?: number
  /**
   * Narrow to one shelf's books (bookshelves D7). A scope rather than a facet —
   * the UI's Clear keeps it — but it reaches SQL through the same WHERE builder
   * as the filters, so the list, the page, the count and the facets agree.
   */
  shelfId?: string
  sort?: BookSort
}

/** Facet values with counts, for the filter sidebar. */
export interface LibraryFacets {
  authors: { value: string; count: number }[]
  series: { value: string; count: number }[]
  tags: { value: string; count: number }[]
  formats: { value: BookFormat; count: number }[]
  readStatus: { value: ReadStatus; count: number }[]
}

export type ImportStep =
  | 'received'
  | 'extracting'
  | 'duplicate_check'
  | 'awaiting_dedup_decision'
  | 'copying'
  | 'hydrating'
  | 'cover'
  | 'done'
  | 'skipped'
  | 'error'

export type DuplicateMatchType = 'isbn' | 'title_author'
export type DuplicateAction = 'skip' | 'add_new' | 'add_format'

export interface DuplicateContext {
  existingBookId: string
  existingTitle: string
  existingAuthor: string | null
  matchType: DuplicateMatchType
}

export interface DuplicateDecision {
  action: DuplicateAction
}

export interface ImportProgress {
  jobId: string
  fileName: string
  bookId: string | null
  step: ImportStep
  /** Set when step === 'error' */
  error?: string
  /** Set when step === 'awaiting_dedup_decision' */
  duplicate?: DuplicateContext
  /**
   * The sidecar could not read this file's own metadata — the extraction call
   * rejected (a broken EPUB or PDF, or the call timed out), so the import fell
   * back to the filename for the title. Set from that moment on, on every later
   * progress event and on the result. Absent when the file was read, including
   * a readable file that simply carries no metadata, when the format has no
   * extractor (MOBI/AZW3), and when the sidecar was not available to ask.
   */
  metadataUnreadable?: true
}

export interface ImportResult {
  jobId: string
  fileName: string
  success: boolean
  bookId?: string
  error?: string
  skipped?: boolean
  action?: DuplicateAction
  /**
   * The collision the pre-copy gate found, when the import was told to answer
   * it by policy rather than by asking (`duplicate: 'add-new'`, D3 of the
   * phone-upload design).
   *
   * It travels on the *result* and not on a progress event, deliberately: from
   * the copy onward `ImportProgress.duplicate` means one thing — a collision
   * *hydration* found — and a second meaning on that channel would make the
   * finished card present the gate's answer as a post-hydration finding. The
   * caller that answered the gate by policy is the one that needs to hear what
   * it answered, and it is holding this value.
   */
  duplicate?: DuplicateContext
  /** As `ImportProgress.metadataUnreadable`. */
  metadataUnreadable?: true
}

/** Format "The Expanse #1" — drops trailing .0 on whole-number indices. */
export function seriesDisplay(name: string, index: number | null): string {
  if (index == null) return name
  // JS number formatting already drops the trailing .0 (String(1.0) === '1')
  return `${name} #${index}`
}

/**
 * Sort keys. Sorting reads `sort_title`/`author_sort` and falls back to the
 * display value, so a book that reaches the library without them sorts under
 * the wrong letter ("Seth Dickinson" under S). Only Calibre migration and the
 * occasional EPUB supply them, so every other write path derives them here.
 */

/** "The Great Gatsby" → "Great Gatsby, The" */
export function sortableTitle(title: string): string {
  // `\S` starts the rest, so the whitespace run splits one way only (Sonar S8786)
  const m = title.match(/^(The|A|An)\s+(\S.*)$/i)
  return m ? `${m[2]}, ${m[1]}` : title
}

/** Name particles that belong to the surname: "Ursula K. Le Guin" → "Le Guin, Ursula K." */
const NAME_PARTICLES = new Set([
  'af',
  'bin',
  'da',
  'de',
  'del',
  'della',
  'der',
  'di',
  'do',
  'dos',
  'du',
  'la',
  'le',
  'san',
  'st',
  'st.',
  'ten',
  'ter',
  'van',
  'von',
  'zu'
])

/** Generational suffixes, kept with the surname so "King Jr." still sorts under K. */
const NAME_SUFFIXES = new Set(['jr', 'jr.', 'sr', 'sr.', 'i', 'ii', 'iii', 'iv', 'v'])

/**
 * The names inside a book's author string. The schema keeps one string
 * (`tasks.md`: no multi-author editing), so a co-authored book reads
 * "A & B", "A and B", "A; B" or "A, B, C" depending on its source.
 *
 * A *single* comma is never a separator — "Pratchett, Terry" is one inverted
 * name, the same call `sortableAuthor` makes. The residual is "A, B & C", whose
 * "A, B" half stays whole; a rare shape, and a wrong split would be worse.
 */
export function splitAuthors(author: string | null | undefined): string[] {
  if (!author) return []
  const names: string[] = []
  // No `\s*` around the separator: every piece is trimmed below, and a leading
  // `\s*` rescanned a long run of spaces from each start in it (Sonar S8786)
  for (const part of author.split(/&|;|\band\b/i)) {
    const commas = part.split(',')
    for (const piece of commas.length > 2 ? commas : [part]) {
      const name = piece.trim().replace(/\s+/g, ' ')
      if (name) names.push(name)
    }
  }
  return names
}

/** The separator a co-authored book's single author string is joined with. */
const AUTHOR_JOINER = ' & '

/**
 * Names → the one author string a book stores ("A & B"). The schema keeps one
 * string, so this is the only way a list of names is ever written; the
 * `metadata.json` `authors` array stays one element.
 */
export function joinAuthors(names: readonly string[]): string {
  return names
    .map((n) => n.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .join(AUTHOR_JOINER)
}

/**
 * True when `name` is exactly one author name as `splitAuthors` reads it, so a
 * name entered in a single-name field can never be re-split into two on the
 * way back out ("Barnes & Noble", "A; B" and "A, B, C" are refused;
 * "Pratchett, Terry" and "Martin Luther King, Jr." are accepted).
 */
export function isOneAuthorName(name: string): boolean {
  const names = splitAuthors(name)
  return names.length === 1 && names[0] === name.trim().replace(/\s+/g, ' ')
}

/**
 * "Seth Dickinson" → "Dickinson, Seth"; a co-authored string keys each name
 * and joins them: "Neil Gaiman & Terry Pratchett" → "Gaiman, Neil & Pratchett, Terry".
 */
export function sortableAuthor(name: string | null | undefined): string | null {
  if (!name) return null
  const names = splitAuthors(name)
  if (names.length >= 2) {
    return names.map((n) => nameSortKey(n)).join(AUTHOR_JOINER)
  }
  return nameSortKey(name)
}

/**
 * What may follow a name's one comma without making it an inverted name:
 * "Frederick P. Brooks, Jr.", "Harvey Karp, M. D.", "John Gottman, Ph.D.".
 * Compared with spaces and dots dropped, so "M. D.", "M.D." and "MD" are one
 * entry. No single letter: "Thomas, D." is a surname and an initial.
 */
const COMMA_SUFFIXES = new Set([
  'jr',
  'sr',
  'ii',
  'iii',
  'iv',
  'md',
  'phd',
  'jd',
  'edd',
  'psyd',
  'dds',
  'dvm',
  'rn',
  'mba',
  'esq'
])

/**
 * One name's key. A name whose one comma is followed by a suffix or a
 * credential is not inverted ("Frederick P. Brooks, Jr." is Brooks, not
 * Frederick), so it is keyed like the same name without the comma, the
 * suffix after the surname: "Brooks Jr., Frederick P.", which is also what
 * "Frederick P. Brooks Jr." keys to. Every other name keys as before.
 * On the owner's library (2026-12-11) that was 19 books, every one of them
 * among the 51 repaired from Calibre's `|` that day, all sorting under a
 * first name until this.
 */
function nameSortKey(name: string): string | null {
  const clean = name.trim().replace(/\s+/g, ' ')
  const comma = clean.indexOf(',')
  if (comma > 0 && comma === clean.lastIndexOf(',')) {
    const head = clean.slice(0, comma).trim()
    const tail = clean.slice(comma + 1).trim()
    if (head && COMMA_SUFFIXES.has(tail.replace(/[\s.]/g, '').toLowerCase())) {
      const key = legacySortableAuthor(head)!
      const split = key.indexOf(',')
      return split < 0 ? `${key} ${tail}` : `${key.slice(0, split)} ${tail}${key.slice(split)}`
    }
  }
  return legacySortableAuthor(clean)
}

/**
 * The derivation `sortableAuthor` had before co-authors were keyed per name
 * (a multi-author string passed through unchanged). Exists only so a stored key
 * that equals it can be recognized as "not custom"; nothing else may call it.
 */
export function legacySortableAuthor(name: string | null | undefined): string | null {
  if (!name) return null
  const clean = name.trim().replace(/\s+/g, ' ')
  // Already inverted, or a multi-author string we'd only mangle by reordering
  if (!clean || clean.includes(',') || clean.includes('&') || / and /i.test(clean)) {
    return clean || null
  }

  const parts = clean.split(' ')
  const suffix =
    parts.length > 2 && NAME_SUFFIXES.has(parts[parts.length - 1]!.toLowerCase())
      ? parts.pop()!
      : null
  if (parts.length < 2) return clean

  let firstOfLast = parts.length - 1
  while (firstOfLast > 1 && NAME_PARTICLES.has(parts[firstOfLast - 1]!.toLowerCase())) {
    firstOfLast--
  }
  const last = parts.slice(firstOfLast).join(' ')
  const rest = parts.slice(0, firstOfLast).join(' ')
  return `${last}${suffix ? ` ${suffix}` : ''}, ${rest}`
}
