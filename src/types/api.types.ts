import type { BulkEditOps, BulkEditProgress } from './bulk-edit.types'
import type {
  AiChunkEvent,
  AiDoneEvent,
  AiErrorEvent,
  AiProbeRequest,
  AiProbeResult,
  AiStatus,
  AskRequest
} from './ai.types'
import type { ModelFigures } from './ai-figures.types'
import type {
  Annotation,
  AnnotationsRead,
  CreateAnnotationResult,
  NewAnnotationInput
} from './annotation.types'
import type {
  Book,
  BookFilters,
  BookFormat,
  BookSort,
  CatalogSyncOutcome,
  DuplicateDecision,
  ImportProgress,
  ImportResult,
  LibraryFacets,
  ProgressReport,
  ReaderFormat,
  ReflowProgress,
  ReflowResult
} from './book.types'
import type { Device, TransferJob, TransferProgress } from './device.types'
import type {
  BulkHydrateProgress,
  ConflictChoices,
  CoverCandidate,
  CoverChoice,
  HydrateOutcome,
  HydratedField,
  MetadataConflict,
  MigrationJob,
  MigrationOptions,
  MigrationProgress,
  MigrationScan,
  NASStatus
} from './metadata.types'
import type {
  EditableSettings,
  ExecutableKind,
  GoogleBooksProbeRequest,
  GoogleBooksProbeResult,
  PythonEnvProgress,
  SettingsView
} from './settings.types'
import type {
  ShelfAddResult,
  ShelfKind,
  ShelfMembership,
  ShelfPlacement,
  ShelfScope,
  ShelfSummary
} from './shelf.types'
import type {
  LexiconEntryView,
  LexiconPreviewRequest,
  LexiconRead,
  LexiconSaveInput
} from './lexicon.types'
import type { ThemeImportResult, ThemeView } from './theme.types'
import type {
  TtsAudio,
  TtsDownloadProgress,
  TtsDownloadResult,
  TtsModelStatus,
  TtsRequest,
  TtsWarmRequest,
  TtsWarmResult
} from './tts.types'

/**
 * All IPC results cross the bridge as IPCResult — handlers never throw
 * across the process boundary.
 */
export type IPCResult<T> = { success: true; data: T } | { success: false; error: string }

export type Unsubscribe = () => void

/**
 * Actions the native application menu can trigger. The menu owns the
 * keyboard shortcut (macOS expects Cmd+, for settings), the renderer owns
 * what the action does — so every item here maps to something the UI can
 * also do on its own.
 */
export type MenuCommand =
  | 'open-settings'
  /**
   * File ▸ Add Books… (⌘O). The menu owns the chord; the renderer runs the same
   * picker the toolbar's Add Books menu opens as its first item.
   */
  | 'add-books'
  | 'view-grid'
  | 'view-list'
  /**
   * View ▸ Reload Library (⌘R): re-read the shared catalog, the same job as
   * Settings' Reload and the sidebar's icon. A no-op while one is running or
   * the library is unreachable.
   */
  | 'reload-library'
  | 'select-all'
  /**
   * Find inside the open book. A no-op with no book open — the library has its
   * own search field, and a panel with no book behind it is worse than nothing.
   */
  | 'reader-find'

/** Outcome of a batched delete: partial success is normal, not an error. */
export interface BulkDeleteResult {
  deleted: number
  failed: { id: string; title: string; error: string }[]
}

/**
 * What the cover-file dialog answered: the book as it now is, or a canceled
 * pick.
 *
 * A cancellation is an **answer**, not a failure: nothing was written and there
 * is no book to report, so the renderer never has to test a path it never
 * received (D6-a). It is also the only thing this call can tell the renderer
 * about the file — the absolute path the dialog chose is written and digested in
 * the main process, and never crosses the boundary.
 */
export type CoverUploadOutcome = Book | { canceled: true }

/** The API surface exposed on window.Musaeum via contextBridge. */
export interface MusaeumAPI {
  library: {
    getBooks(filters?: BookFilters): Promise<Book[]>
    getBook(id: string): Promise<Book>
    /**
     * Sorted by `sort` when given, otherwise by FTS relevance rank. A `scope`
     * searches inside one shelf; the facet filters are not applied to a search.
     */
    searchBooks(query: string, sort?: BookSort, scope?: ShelfScope): Promise<Book[]>
    updateBook(id: string, updates: Partial<Book>): Promise<void>
    /** Fields the user has set, which a metadata fetch must not replace (a lock
     * stops a fetch replacing a value, it does not exempt the field from the
     * absence rule, so a field no source supplies is still blanked). */
    getFieldOverrides(id: string): Promise<HydratedField[]>
    /** Hand one field back to Musaeum. The value is untouched. */
    releaseFieldOverride(id: string, field: HydratedField): Promise<HydratedField[]>
    deleteBook(id: string): Promise<void>
    /**
     * Delete many books in one batched operation. Partial success is normal:
     * `failed` names the books that survived and why.
     */
    deleteBooks(ids: string[]): Promise<BulkDeleteResult>
    /**
     * Start a bulk edit of tags, series and read status (bulk edit D3/D4). Returns
     * once the job is validated; progress and the final report arrive as
     * `bulkEditProgress`. Refused offline, and while a bulk edit or a bulk
     * refresh is running.
     */
    bulkEdit(ids: string[], ops: BulkEditOps): Promise<void>
    /** Stop the bulk edit after the book in flight. */
    cancelBulkEdit(): Promise<void>
    /**
     * Delete individual format files. Selecting every format deletes the book
     * outright — `bookDeleted` tells the caller that happened.
     */
    deleteFormats(id: string, formats: BookFormat[]): Promise<{ bookDeleted: boolean }>
    /** The filter sidebar's counts — one shelf's, when a `scope` is given. */
    getFacets(scope?: ShelfScope): Promise<LibraryFacets>
    /**
     * Re-read catalog.json into the local cache. Falls back to a full rebuild
     * when the catalog can't be read — the same call, minutes instead of
     * seconds, which is what `canceled` and the Settings copy both disclose.
     */
    refreshLibrary(): Promise<CatalogSyncOutcome>
    /** Recovery: walk books/&#42;/metadata.json, rewrite catalog.json, reload. */
    rebuildCatalog(): Promise<CatalogSyncOutcome>
    /** Stop a running rebuild; nothing is written. A no-op when none is running. */
    cancelRefresh(): Promise<void>
  }

  /**
   * User-made shelves (bookshelves D6). Every write lands in
   * `{library_root}/shelves.json` first and the cache second, so each rejects
   * while the library is unreachable, while shelves.json is unreadable, and for
   * a shelf deleted on another Mac — with main's sentence as the message.
   */
  shelves: {
    /** Alphabetical, case-insensitive. `count` counts only books the library holds. */
    list(): Promise<ShelfSummary[]>
    forBook(bookId: string): Promise<ShelfSummary[]>
    /**
     * Names are trimmed, non-empty, ≤ 80 characters and unique case-insensitively
     * across manual shelves and queues alike. `kind` defaults to `'manual'`.
     */
    create(name: string, bookIds?: string[], kind?: ShelfKind): Promise<ShelfSummary>
    rename(id: string, name: string): Promise<void>
    /** Removes the shelf; its books stay in the library. */
    delete(id: string): Promise<void>
    /** Idempotent: a book already on the shelf keeps its place and counts as `alreadyOn`. */
    addBooks(id: string, bookIds: string[]): Promise<ShelfAddResult>
    /** Resolves to what was removed, timestamps included — hand it to `restoreBooks` to Undo. */
    removeBooks(id: string, bookIds: string[]): Promise<ShelfMembership[]>
    restoreBooks(id: string, memberships: ShelfMembership[]): Promise<void>
    /**
     * Reorder a reading queue: the named members, in their current relative
     * order, go to the top, the bottom, or beside another member. A queue only —
     * a manual shelf rejects — and, like every shelf write, it rejects while the
     * library is unreachable or shelves.json is unreadable, with main's sentence.
     * A move that changes nothing writes nothing.
     */
    move(id: string, bookIds: string[], placement: ShelfPlacement): Promise<void>
    /** Shelves or membership changed — here, over REST, or by adoption. */
    onChanged(cb: () => void): Unsubscribe
  }

  import: {
    addFiles(filePaths: string[]): Promise<ImportResult[]>
    /**
     * Native multi-select picker for book files. Empty when the dialog is
     * canceled — an empty list is already the no-op the caller wants, so
     * "canceled" needs no second representation.
     */
    fromDialog(): Promise<string[]>
    getImportProgress(jobId: string): Promise<ImportProgress | null>
    resolveDuplicate(jobId: string, decision: DuplicateDecision): Promise<void>
  }

  metadata: {
    getConflictQueue(): Promise<MetadataConflict[]>
    resolveConflict(conflictId: number, choices: ConflictChoices): Promise<void>
    /**
     * Clear a queued conflict without applying any candidate — "none of these".
     * Changes nothing about the book, locks nothing, and teaches the merge no
     * source preference.
     */
    dismissConflict(conflictId: number): Promise<void>
    /**
     * Re-fetch one book's metadata and report what it did, rather than
     * returning as soon as the work is queued. Rejects only for the pre-flight
     * failures (offline, no metadata engine, nothing to hydrate from); a
     * hydration that fails in flight comes back as `{ ok: false }`.
     */
    rehydrateBook(bookId: string): Promise<HydrateOutcome>
    /** Re-hydrate many books as one sequential job; progress via events. */
    rehydrateBooks(bookIds: string[]): Promise<void>
    /** Stop a running bulk re-hydrate after the book in flight. */
    cancelRehydrate(): Promise<void>
    /**
     * Inlined `data:` previews for cover-candidate URLs, keyed by URL. The only
     * way an image from a remote origin can reach the renderer (the CSP names no
     * `https:` origin), so a cover conflict's candidates are visible rather than
     * two empty tiles. A URL the sidecar could not fetch is absent from the map.
     */
    coverPreviews(urls: string[]): Promise<Record<string, string>>
    /**
     * Every jacket a metadata fetch would consider for this book, gathered live
     * — nothing is written and nothing is persisted (`metadata.json` is
     * untouched). Each candidate carries a `data:` thumbnail, so a person can see
     * the choice before making it.
     *
     * Rejects with the reason when the gather cannot run: the library is offline,
     * there is no metadata engine, or the book's folder holds no EPUB/MOBI/AZW3
     * — a sentence, never an empty grid.
     */
    coverCandidates(bookId: string): Promise<CoverCandidate[]>
    /**
     * The jackets that exist under the book's *other* identifiers, and — only
     * when every identifier misses — under its title and author. The one
     * question a **fetch** deliberately never asks (D1 of the cover-sources
     * design): Google's jackets outrank OpenLibrary's by construction, so a
     * fetch that asked this would flip the applied cover for every book whose
     * stored ISBN misses Google, on its next run, library-wide and unreviewed.
     *
     * The same payload as `coverCandidates`, over its own hits, with `winner`
     * false on **every** entry: the mark means "what a fetch would write", and
     * no fetch would write a jacket it never asked for. Nothing is written and
     * nothing is persisted (D4) — every press re-asks the network.
     *
     * Rejects with the reason when the search cannot run, on `coverCandidates`'
     * three pre-flight conditions.
     */
    searchCovers(bookId: string): Promise<CoverCandidate[]>
    /**
     * Choose one of those candidates: writes the cover bytes, updates the row,
     * rewrites `metadata.json`, upserts the catalog and records `cover` as the
     * user's own decision (so the next fetch cannot move it again). Returns the
     * updated book.
     *
     * Rejects — writing nothing, recording nothing, and reaching no network —
     * for a pair the gather never produced.
     */
    setCover(bookId: string, choice: CoverChoice): Promise<Book>
    /**
     * Use an image from this machine as the book's cover — the fallback for the
     * jacket that is in no database, or in none this app can reach.
     *
     * The **dialog is the main process's** (D6-a): the renderer sends a bookId
     * and receives either `{ canceled: true }` or the updated book, so the
     * absolute path the dialog chose is never a value a renderer can name, and
     * `file://` reaches no component.
     *
     * The image is written through the path a picked jacket takes, so the cover
     * is `cover_full.jpg` at 600 px, `cover_thumb.jpg` at 200 px, and **locked
     * against the next fetch** exactly as a pick is. Rejects — writing nothing —
     * when the file is not an image, or is under 120 px on either side: the
     * message is the sentence to show.
     *
     * Deliberately needs no EPUB/MOBI/AZW3 in the book's folder (D6-e): an upload
     * needs neither identifiers nor an embedded jacket, so a PDF-only book can be
     * dressed.
     */
    chooseCoverFromFile(bookId: string): Promise<CoverUploadOutcome>
  }

  devices: {
    getConnectedDevices(): Promise<Device[]>
    sendToDevice(bookId: string, deviceId: string): Promise<TransferJob>
    getTransferProgress(jobId: string): Promise<TransferProgress | null>
    exportToAppleBooks(bookId: string): Promise<void>
    getOnDeviceBookIds(deviceId: string): Promise<string[]>
    /** Delete the book's files (plus `.sdr` sidecars) from a connected device. */
    removeFromDevice(bookId: string, deviceId: string): Promise<{ removed: number }>
    /** Bulk removal: one rescan, one refresh; per-book failures land in `failed`. */
    removeBooksFromDevice(
      bookIds: string[],
      deviceId: string
    ): Promise<{ removed: string[]; failed: { bookId: string; error: string }[] }>
  }

  nas: {
    getStatus(): Promise<NASStatus>
    reconnect(): Promise<boolean>
    setLibraryRoot(path: string): Promise<void>
    /**
     * Choose a library folder, and adopt what is in it; null when canceled.
     *
     * `locateAt` is the *Locate* path (D6): a library whose folder went missing
     * recovers through this same picker, opened where the folder used to be. The
     * hint is resolved in the main process to its nearest **surviving ancestor**
     * — `showOpenDialog` ignores a `defaultPath` that does not exist, so a hint
     * that has vanished is worse than none.
     */
    chooseLibraryRoot(locateAt?: string): Promise<string | null>
  }

  settings: {
    /** Configured values plus what each one actually resolves to. */
    get(): Promise<SettingsView>
    /**
     * Apply the given fields; absent fields are untouched, blank fields are
     * cleared back to auto-detection. Rejects without writing anything when a
     * value doesn't validate. Restarts the sidecar when its inputs changed, and
     * restarts the phone API's listener when the flag, the port, the bind or
     * the token changed — the values it captures when the socket is created.
     *
     * Answers with the freshly-composed view, so a caller that has to re-render
     * (the API row's switch, which must show the state the socket is *in*)
     * needs no second round trip — and cannot read a status that predates its
     * own write.
     */
    save(updates: Partial<EditableSettings>): Promise<SettingsView>
    /**
     * One live request to Google Books with the form's key, unsaved — or, when
     * the form's is blank, the key the app would use. Never rejects for a
     * network or HTTP failure: those are verdicts.
     */
    testGoogleBooksKey(request: GoogleBooksProbeRequest): Promise<GoogleBooksProbeResult>
    /** Native file picker for a tool path; null when canceled. */
    chooseExecutable(kind: ExecutableKind): Promise<string | null>
    /**
     * The last unresolved Python-bootstrap state, or null when there is none.
     *
     * The `pythonEnvProgress` event fires before the renderer subscribes, so
     * this is how a late mount learns the metadata engine never started.
     */
    getPythonEnv(): Promise<PythonEnvProgress | null>
    /**
     * Run the metadata engine's setup again after it failed (Settings → Tools →
     * Try again), restarting the sidecar on success. Answers whether the engine
     * is ready; progress and the reason for a failure arrive on
     * `pythonEnvProgress`, as at launch.
     */
    setUpPythonEnv(): Promise<boolean>
  }

  migration: {
    scanCalibreLibrary(path: string): Promise<MigrationScan>
    startMigration(options: MigrationOptions): Promise<MigrationJob>
    /** Re-runnable: attach Calibre PDFs to existing books + import PDF-only books. */
    startPdfTopUp(calibrePath: string): Promise<MigrationJob>
    getMigrationProgress(jobId: string): Promise<MigrationProgress | null>
    confirmCutover(): Promise<void>
    chooseCalibrePath(): Promise<string | null>
    /** A folder for the migration to copy into — chosen, not switched to (the cutover does that). */
    chooseTargetFolder(): Promise<string | null>
  }

  files: {
    /** Resolve dropped File objects to absolute paths (must run in preload). */
    getPathForFile(file: File): string
    /**
     * Open the book's folder in Finder, with `format`'s file selected when the
     * book has one (defaults to the book's first format).
     */
    revealBook(bookId: string, format?: BookFormat): Promise<void>
    /** Open one of the book's files in the system default app for its type. */
    openBookFile(bookId: string, format: BookFormat): Promise<void>
  }

  reader: {
    saveProgress(report: ProgressReport): Promise<void>

    /**
     * Produce — or find — this book's reflowed EPUB (D2, D7).
     *
     * Resolves with the pass's answer; progress arrives as `on.reflowProgress`
     * frames, not through this promise, because the frames are emitted whether
     * or not anything is awaiting it.
     *
     * **Rejects only for the pre-flight failures** — the metadata engine is
     * unavailable, or the book holds no PDF — which is `metadata.rehydrateBook`'s
     * own contract and the reason this is not an `{ ok: false }` answer. A pass
     * that runs and refuses the book **resolves** with `status: 'fallback'` and
     * the pipeline's one sentence (D6): a book that cannot be laid out
     * confidently is a normal outcome, not an error.
     */
    reflow(bookId: string): Promise<ReflowResult>
  }

  /**
   * A book's highlights and notes, in its own file beside `metadata.json`
   * (`docs/superpowers/specs/2026-10-13-annotations-design.md`, slice 1).
   *
   * Every call carries the `format` the reader has open, because a stored `cfi` is a path
   * into *a* document: the resolution of what is stale (D6) is per call, and the artifact a
   * `cfi` points into is not something the renderer is told or may name — the bridge shape
   * carries `stale` where the file carries the artifact, so `derived/` stays out of `src/`.
   *
   * `list` never rejects: it answers with a state, because "no notes yet" and "notes that
   * could not be read" are different sentences on screen and only the state can tell them
   * apart. The three mutations reject with main's sentence — a gone highlight, a book the
   * library does not hold, or a file that cannot be read — and each answers with the book's
   * **whole** list as the file now holds it, because the write re-reads the file and the
   * other Mac may have annotated the book since (annex R1).
   */
  annotations: {
    list(bookId: string, format: ReaderFormat): Promise<AnnotationsRead>
    /**
     * Add one highlight. The id, the timestamps, the `type` and the artifact are main's —
     * so the answer carries the minted record as well as the list (annex R1's refinement).
     */
    create(input: NewAnnotationInput): Promise<CreateAnnotationResult>
    update(
      bookId: string,
      id: string,
      note: string | null,
      format: ReaderFormat
    ): Promise<Annotation[]>
    remove(bookId: string, id: string, format: ReaderFormat): Promise<Annotation[]>
  }

  /** The voice reader's engine (docs/superpowers/specs/2026-10-15-voice-reader-design.md). */
  tts: {
    /** Whether the model files are on disk; cheap (existence and size). */
    status(): Promise<TtsModelStatus>
    /**
     * Load the voice and pay its first inference, without speaking anything audible — called
     * when the Listen bar opens, so the model's cold load is not in front of the first sentence
     * (AC21). Never rejects: an unknown voice, an unavailable engine or a missing model answers
     * `{ warmed: false }`, and neither answer is shown.
     */
    warm(request: TtsWarmRequest): Promise<TtsWarmResult>
    /**
     * One sentence → mono 16-bit PCM at 24 kHz. An empty `samples` is silence (text with
     * nothing to say). **Rejects with a sentence** when there is no model yet or the
     * pronunciation data is missing — a normal outcome the bar shows in one line.
     */
    synthesize(request: TtsRequest): Promise<TtsAudio>
    /**
     * Speak one word as a respelling says it (D8's Preview) — the respelling phonemized
     * and spliced at the word boundary, exactly as reading the word aloud after Save
     * would do. Writes nothing. Rejects with a sentence for a word with nothing in it, a
     * respelling that is not letters/hyphens, or an engine that is not ready.
     */
    preview(request: LexiconPreviewRequest): Promise<TtsAudio>
    /** Resolves with the outcome; progress arrives as `on.ttsModelProgress`. */
    downloadModel(): Promise<TtsDownloadResult>
    cancelDownload(): Promise<void>
  }
  /**
   * The library's pronunciation list — `{library root}/lexicon.json`
   * (`docs/superpowers/specs/2026-10-15-voice-reader-design.md`, D8; slice annex
   * `docs/superpowers/plans/2026-10-22-voice-reader-lexicon.md`).
   *
   * `list` never rejects: it answers a state, because "no pronunciations yet" and "a
   * pronunciation list that could not be read" are different sentences on screen. The
   * two mutations reject with main's own sentence and answer with the file's **whole**
   * list as it now stands, since another Mac may have edited it since this one looked.
   */
  lexicon: {
    list(): Promise<LexiconRead>
    /** Add or replace one respelling. `addedAt` is main's — stamped on add, kept on an edit. */
    save(input: LexiconSaveInput): Promise<LexiconEntryView[]>
    /** A word that is not in the file rejects by name rather than doing nothing quietly. */
    remove(word: string): Promise<LexiconEntryView[]>
  }
  ai: {
    /**
     * Whether the ask panel can work at all, and what it would send where.
     * `configured` is false until a model is set — the endpoint has a
     * compiled-in localhost default, the model deliberately has none.
     */
    getStatus(): Promise<AiStatus>
    /**
     * Start a streamed request and return immediately: the text arrives as
     * `on.aiChunk` events and ends with exactly one `on.aiDone` or
     * `on.aiError`. The caller mints `requestId` so it can subscribe *before*
     * asking — a refused connection fails faster than this reply arrives.
     */
    ask(request: AskRequest): Promise<{ requestId: string }>
    /**
     * Stop a request. False when it had already finished, which is how a
     * settled request reports that it released its slot.
     */
    cancel(requestId: string): Promise<boolean>
    /**
     * Settings' Test button: one `GET {base}/models` against the endpoint,
     * model and key **as typed in the form**, returning one verdict about
     * whether the key is hitting the endpoint. Writes nothing, and takes its
     * values as arguments for exactly that reason — a probe that read the
     * stored config could not report on a key just pasted.
     */
    test(request: AiProbeRequest): Promise<AiProbeResult>
    /** The selected model's context window and prices from typed figures and the cached catalog; never fetches the catalog (a loopback endpoint may be asked for its context size). */
    getFigures(): Promise<ModelFigures>
    /** Same, but refreshes the catalog first when it is over a day old (never for a local endpoint) — the picker opening or Settings' Fetch prices. */
    fetchFigures(): Promise<ModelFigures>
    /** The cost below which a book-text send needs no confirmation, in dollars. */
    getBookThreshold(): Promise<number>
  }

  theme: {
    /** The active theme, the built-in default's id, and whether the row is stale. */
    get(): Promise<ThemeView>
    /**
     * Switch the active theme. Rejects with the reason when the id cannot be
     * resolved — a theme the user picked that cannot be read is a value with a
     * reason at the service boundary (`CLAUDE.md` #12), surfaced as this
     * rejection — and never for a write: a write that cannot happen leaves the
     * stored pair alone.
     */
    set(id: string): Promise<ThemeView>
    /**
     * Import provider files by path. Partial success is normal: a malformed
     * member is a *rejection row*, never a rejection of the call, so four good
     * themes in a batch of five are still imported (AC4.2). Applying is not
     * implied — importing adds rows, clicking one applies it (AC4.5).
     */
    importPaths(paths: string[]): Promise<ThemeImportResult>
    /** Native multi-select picker. A canceled dialog imports nothing. */
    importFromDialog(): Promise<ThemeImportResult>
    /**
     * Re-scan the drop-box directory and import whatever is new. Read-only:
     * nothing is copied, normalized or moved, so the folder's contents are the
     * user's and hash-identical before and after (AC4.3).
     */
    scanFolder(): Promise<ThemeImportResult>
    /**
     * Reveal the drop-box directory in Finder, creating it when it does not
     * exist yet. The app creates the folder; it never writes files into it.
     */
    openFolder(): Promise<void>
  }

  on: {
    nasStatusChanged(cb: (status: NASStatus) => void): Unsubscribe
    deviceConnected(cb: (device: Device) => void): Unsubscribe
    deviceDisconnected(cb: (deviceId: string) => void): Unsubscribe
    deviceChanged(cb: (device: Device) => void): Unsubscribe
    importProgress(cb: (progress: ImportProgress) => void): Unsubscribe
    conflictQueueUpdated(cb: (count: number) => void): Unsubscribe
    transferProgress(cb: (progress: TransferProgress) => void): Unsubscribe
    libraryChanged(cb: () => void): Unsubscribe
    catalogRebuildProgress(cb: (p: { completed: number; total: number }) => void): Unsubscribe
    bulkHydrateProgress(cb: (p: BulkHydrateProgress) => void): Unsubscribe
    bulkEditProgress(cb: (p: BulkEditProgress) => void): Unsubscribe
    deviceContentsChanged(cb: (deviceId: string) => void): Unsubscribe
    menuCommand(cb: (command: MenuCommand) => void): Unsubscribe
    pythonEnvProgress(cb: (progress: PythonEnvProgress) => void): Unsubscribe
    themeChanged(cb: (view: ThemeView) => void): Unsubscribe
    aiChunk(cb: (event: AiChunkEvent) => void): Unsubscribe
    aiDone(cb: (event: AiDoneEvent) => void): Unsubscribe
    aiError(cb: (event: AiErrorEvent) => void): Unsubscribe
    /** One reflow pass's frame, for whichever book it names (D7). */
    reflowProgress(cb: (progress: ReflowProgress) => void): Unsubscribe
    /** The speech model's download progress (voice reader D4). */
    ttsModelProgress(cb: (progress: TtsDownloadProgress) => void): Unsubscribe
  }
}

/** Event channel names (main → renderer). */
export const EVENT_CHANNELS = {
  nasStatusChanged: 'event:nas-status-changed',
  deviceConnected: 'event:device-connected',
  deviceDisconnected: 'event:device-disconnected',
  deviceChanged: 'event:device-changed',
  importProgress: 'event:import-progress',
  conflictQueueUpdated: 'event:conflict-queue-updated',
  transferProgress: 'event:transfer-progress',
  libraryChanged: 'event:library-changed',
  catalogRebuildProgress: 'event:catalog-rebuild-progress',
  bulkHydrateProgress: 'event:bulk-hydrate-progress',
  bulkEditProgress: 'event:bulk-edit-progress',
  deviceContentsChanged: 'event:device-contents-changed',
  menuCommand: 'event:menu-command',
  pythonEnvProgress: 'event:python-env-progress',
  themeChanged: 'event:theme-changed',
  /**
   * A reflow pass's progress for one book (D7). Carried as an event rather than
   * through the call's own promise because the frames arrive whether or not
   * anything is awaiting the result — and because a bar fed by the awaiting
   * closure would freeze the moment React re-rendered that component.
   */
  reflowProgress: 'event:reflow-progress',
  aiChunk: 'event:ai-chunk',
  aiDone: 'event:ai-done',
  aiError: 'event:ai-error',
  /** Shelves or their membership changed — a write here, over REST, or an adoption (bookshelves D6). */
  shelvesChanged: 'event:shelves-changed',
  /** The speech model's download progress (voice reader D4). */
  ttsModelProgress: 'event:tts-model-progress'
} as const
