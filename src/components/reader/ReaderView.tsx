import { useCallback, useEffect, useRef, useState } from 'react'
import type { FoliateView } from '@vendor/foliate-js/view.js'
import type { ReadingState, ReflowProgress } from '@shared/book.types'
import { primaryFormat } from '@shared/book.types'
import { TITLEBAR_STRIP_HEIGHT, TRAFFIC_LIGHT_RIGHT_EDGE } from '@shared/window-chrome'
import { isTypingTarget } from '@/hooks/useBookNavigation'
import { useSpeech } from '@/hooks/useSpeech'
import { resolveReaderPalette } from '@/lib/theme/reader-palette'
import { useLibraryStore } from '@/stores/library.store'
import { useReaderStore } from '@/stores/reader.store'
import { useThemeStore } from '@/stores/theme.store'
import { useUIStore } from '@/stores/ui.store'
import { ListenBar } from './ListenBar'
import { ReaderEngine } from './ReaderEngine'
import { ReaderNotes } from './ReaderNotes'
import { ReaderPrefsPopover } from './ReaderPrefsPopover'
import { ReaderAsk } from './ReaderAsk'
import { ReaderSearch } from './ReaderSearch'
import { ReaderToc } from './ReaderToc'
import {
  AskIcon,
  CloseIcon,
  ListIcon,
  ListenIcon,
  NotesIcon,
  SearchIcon
} from '@/components/shared/icons'

/** Position reports are debounced: a page turn is cheap, a NAS write is not. */
const REPORT_DEBOUNCE_MS = 2_000

/**
 * What the header's controls clear, in px: the traffic lights' group plus one
 * `px-3` of breathing room.
 *
 * The reader is an overlay across the whole window, so while a book is open this
 * header *is* the titlebar — and the dots paint over whatever sits in the first
 * 74px, which is where the close, contents, search and ask controls used to
 * start. The width comes from `@shared/window-chrome`, the one place the dots'
 * geometry lives (the window's own `trafficLightPosition` and the sidebar's
 * wordmark read the same constant), never a copied number.
 *
 * The space is spent on a spacer rather than on the header's own padding, so it
 * can also give the window back its drag handle: every other top strip in the
 * app is draggable, and the overlay had covered the only one there was. The
 * spacer holds no control, so it cannot swallow a click meant for one.
 */
const TRAFFIC_LIGHT_INSET = TRAFFIC_LIGHT_RIGHT_EDGE + 12

/** A header button that opens a layer must not keep focus, or a later Space re-presses it. */
const noFocus = (e: { preventDefault(): void }) => e.preventDefault()

export function ReaderView() {
  const bookId = useReaderStore((s) => s.bookId)
  const format = useReaderStore((s) => s.format)
  const status = useReaderStore((s) => s.status)
  const error = useReaderStore((s) => s.error)
  const percent = useReaderStore((s) => s.percent)
  const reflow = useReaderStore((s) => s.reflow)
  const setReflow = useReaderStore((s) => s.setReflow)
  const tocOpen = useReaderStore((s) => s.tocOpen)
  const prefsOpen = useReaderStore((s) => s.prefsOpen)
  const prefs = useReaderStore((s) => s.prefs)
  const askOpen = useReaderStore((s) => s.askOpen)
  const searchOpen = useReaderStore((s) => s.searchOpen)
  const query = useReaderStore((s) => s.query)
  const notesOpen = useReaderStore((s) => s.notesOpen)
  const annotations = useReaderStore((s) => s.annotations)
  const sectionLabel = useReaderStore((s) => s.sectionLabel)
  const openNotes = useReaderStore((s) => s.openNotes)
  const addHighlight = useReaderStore((s) => s.addHighlight)
  const toggleNotes = useReaderStore((s) => s.toggleNotes)
  const closeNotes = useReaderStore((s) => s.closeNotes)
  const close = useReaderStore((s) => s.close)
  const setStatus = useReaderStore((s) => s.setStatus)
  const setToc = useReaderStore((s) => s.setToc)
  const setPercent = useReaderStore((s) => s.setPercent)
  const setSection = useReaderStore((s) => s.setSection)
  const setSectionLabel = useReaderStore((s) => s.setSectionLabel)
  const setSectionOffset = useReaderStore((s) => s.setSectionOffset)
  const setSelection = useReaderStore((s) => s.setSelection)
  const toggleToc = useReaderStore((s) => s.toggleToc)
  const toggleAsk = useReaderStore((s) => s.toggleAsk)
  const toggleSearch = useReaderStore((s) => s.toggleSearch)
  const closeSearch = useReaderStore((s) => s.closeSearch)
  const clearSearch = useReaderStore((s) => s.clearSearch)
  const togglePrefs = useReaderStore((s) => s.togglePrefs)
  const closePrefs = useReaderStore((s) => s.closePrefs)
  const listenOpen = useReaderStore((s) => s.listenOpen)
  const toggleListen = useReaderStore((s) => s.toggleListen)
  const closeListen = useReaderStore((s) => s.closeListen)

  const books = useLibraryStore((s) => s.books)
  const book = books.find((b) => b.id === bookId) ?? null

  /**
   * The color the highlight layer fills with — the `annotation` role on the
   * reader's derived palette (D9), resolved **here** because this is the one
   * place both halves are already in hand: the reader store's page theme and the
   * theme store's tokens. It travels down as a literal, never a `var(--…)`: the
   * overlayer lives in foliate-view's closed shadow root, where a custom property
   * is a bet this repo does not take (`docs/invariants/reader.md:67`).
   */
  const tokens = useThemeStore((s) => s.view?.active.tokens ?? null)
  const annotationColor = resolveReaderPalette(prefs.theme, tokens).annotation

  // **The loaded list is not the resume source (D17).** Its copy is as old as
  // the last `load()`: nothing broadcasts for a progress write, so a book the
  // phone moved — or one this Mac moved in another window — still reads here with
  // the state the list was loaded with, and the engine would resume from *that*
  // (a stale `percent: null` lands on page one, `ReaderEngine.tsx:179`).
  //
  // So the open path asks the database for the row it is about to resume from.
  // It is an in-process SQLite read — never the share — and the wait is the
  // reader's own "Opening…" state, which is strictly better than opening at the
  // wrong place and jumping to the right one. The engine mounts only once the
  // answer is in hand, because its restore runs **once per `(bookId, format)`**
  // and would ignore a value that arrived later.
  //
  // The answer carries the id it is about, so opening a second book does not
  // read the first one's row and no effect has to reset anything: a row read for
  // another book is simply not an answer about this one.
  //
  // `failed` is separate from a successful `state: null` on purpose. "No reading
  // state" is a fact the database is entitled to give, and it must beat a list
  // row that still holds a position; "the read failed" is the case that falls
  // back to the list, since a reader that refused to open would be a worse
  // answer than a stale one (invariant 12 — this is not a fatal path).
  const [resume, setResume] = useState<
    { id: string; ok: true; state: ReadingState | null } | { id: string; ok: false } | null
  >(null)

  useEffect(() => {
    if (!bookId) return
    let live = true
    void window.Musaeum.library
      .getBook(bookId)
      .then((fresh) => {
        if (live) setResume({ id: bookId, ok: true, state: fresh.readingState })
      })
      .catch(() => {
        if (live) setResume({ id: bookId, ok: false })
      })
    return () => {
      live = false
      // The answer is about this open, not about the book: left in place, the
      // next open of the same book would mount the engine from it (its id still
      // matches) and ignore the fresh read, which its once-only restore cannot use.
      setResume(null)
    }
  }, [bookId])

  /** `undefined` means "still asking" — the engine is not mounted, and says so. */
  const resumeState: ReadingState | null | undefined =
    resume?.id !== bookId ? undefined : resume.ok ? resume.state : (book?.readingState ?? null)

  /**
   * The pass's frames, wired once. `ReaderView` is mounted unconditionally by
   * `App.tsx`, so this is one subscription for the process — the property
   * `src/hooks/useAi.ts` documents for the ask stream — without a hook of its
   * own and without an `App.tsx` mount line. A frame for a book that is not
   * open is dropped by `setReflow`'s own guard, not by this listener.
   */
  useEffect(() => window.Musaeum.on.reflowProgress(setReflow), [setReflow])

  // Modals and dialogs render *after* the reader in App.tsx at the same z-50,
  // so they sit on top of an open book and own the keyboard while they do.
  const modal = useUIStore((s) => s.modal)
  const contextMenu = useUIStore((s) => s.contextMenu)
  const deletingBookId = useUIStore((s) => s.deletingBookId)
  const editingBookId = useUIStore((s) => s.editingBookId)
  const removingFromDevice = useUIStore((s) => s.removingFromDevice)
  const overlaid =
    modal !== null ||
    contextMenu !== null ||
    deletingBookId !== null ||
    editingBookId !== null ||
    removingFromDevice !== null

  const viewRef = useRef<FoliateView | null>(null)
  // Mounted here so it lives and dies with the reader: the hook tears speech down when the book
  // changes, when the bar closes and on unmount (`docs/invariants/reader.md`, voice reader).
  const speech = useSpeech({ viewRef, bookId })
  const { onRelocate: speechRelocate } = speech
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef<{ position: string | null; percent: number } | null>(null)

  const flush = useCallback(
    (final: boolean) => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      const report = latest.current
      if (!report || !bookId) return
      void window.Musaeum.reader.saveProgress({ bookId, ...report, final }).catch(() => {})
      if (final) {
        latest.current = null
        // Nothing broadcasts libraryChanged for a progress write, so the
        // cached Book still holds the position this session started from —
        // and reopening would resume there instead of here.
        void useLibraryStore.getState().load()
      }
    },
    [bookId]
  )

  const onRelocate = useCallback(
    (detail: {
      position: string | null
      percent: number
      label: string | null
      sectionOffset: number | null
      range: Range | null
    }) => {
      // Only the two fields the report carries: `latest` is spread straight
      // into `saveProgress`, so anything else here would ride along — the
      // offset is a reader-session fact and has no business in `metadata.json`.
      latest.current = { position: detail.position, percent: detail.percent }
      setPercent(detail.percent)
      setSectionLabel(detail.label)
      setSectionOffset(detail.sectionOffset)
      speechRelocate(detail.range)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => flush(false), REPORT_DEBOUNCE_MS)
    },
    [flush, setPercent, setSectionLabel, setSectionOffset, speechRelocate]
  )

  const closeReader = useCallback(() => {
    flush(true)
    close()
  }, [flush, close])

  /**
   * Shared by the overlay's window listener and every section document the
   * engine loads — the book's iframe takes focus as soon as a page renders,
   * so window alone would only work until the first click.
   *
   * It bails for whatever is on top of the reader the same way
   * `useBookNavigation` bails for whatever is on top of the library — the
   * inverse of that guard, and needed just as much: ⌘, over an open book
   * paints Settings above it, and without this a space typed into one of its
   * fields would turn the page underneath while Escape closed both at once.
   */
  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (overlaid || isTypingTarget(e.target)) return
      // The typography panel is the reader's own rather than something painted
      // over it, so Escape dismisses the panel instead of taking the book with
      // it — and while it is open it owns every other key, so Space can't both
      // press one of its buttons and turn the page underneath.
      if (prefsOpen) {
        if (e.key !== 'Escape') return
        e.preventDefault()
        closePrefs()
        return
      }
      // The search panel is the reader's own too, and Escape steps back out the
      // way the reader came in: results, then the panel, then the book (AC1.6).
      //
      // Only Escape is intercepted here. Every other key is left to the switch
      // below, because the panel already owns the keys *while focus is inside
      // it* — its own handler stops them there, and `isTypingTarget` bails for
      // the query box above — whereas swallowing them here would kill page turns
      // for as long as the panel is open, which is not what a find bar does
      // (AC1.2). Measured: with this arm taking every unmodified key, an arrow
      // key did nothing while the panel stood.
      if (searchOpen && e.key === 'Escape') {
        e.preventDefault()
        if (query.trim()) clearSearch()
        else closeSearch()
        return
      }
      // The notes panel is the reader's own too, so Escape closes the panel
      // rather than taking the book with it — the same step the find panel gets.
      // The panel handles the key itself while focus is inside it (its own
      // handler stops it there); this is the arm for a reader whose focus is
      // still in the book.
      if (notesOpen && e.key === 'Escape') {
        e.preventDefault()
        closeNotes()
        return
      }
      // The listen bar is the last rung before the book: a listener who presses Escape to quiet
      // the voice must not lose their page. Closing the bar stops speech (the hook tears down
      // whenever `listenOpen` is false).
      if (listenOpen && e.key === 'Escape') {
        e.preventDefault()
        closeListen()
        return
      }
      switch (e.key) {
        case 'Escape':
          e.preventDefault()
          closeReader()
          break
        case 'ArrowRight':
        case 'PageDown':
        case ' ':
          e.preventDefault()
          void viewRef.current?.next()
          break
        case 'ArrowLeft':
        case 'PageUp':
          e.preventDefault()
          void viewRef.current?.prev()
          break
        case 'l':
        case 'L':
          // Unmodified and not typing: both guards are at the top of this handler.
          e.preventDefault()
          toggleListen()
          break
      }
    },
    [
      closeReader,
      closePrefs,
      clearSearch,
      closeSearch,
      closeNotes,
      toggleListen,
      closeListen,
      listenOpen,
      overlaid,
      prefsOpen,
      searchOpen,
      notesOpen,
      query
    ]
  )

  useEffect(() => {
    if (!bookId) return
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [bookId, onKeyDown])

  /**
   * A book deleted while it is open takes the reader with it. The pending
   * report is dropped rather than flushed: the book has no folder left to
   * write metadata.json into, and how far someone got through a deleted book
   * is moot. Without this the overlay unmounts on its own (no `book` to
   * render) but `bookId` stays set, so the debounce fires into the void.
   */
  useEffect(() => {
    if (!bookId || book) return
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    latest.current = null
    close()
  }, [bookId, book, close])

  // A close that skips the button — the window closing, a switch to another
  // book — still reports
  useEffect(() => () => flush(true), [flush])

  if (!bookId || !format || !book) return null

  // The reader gets a layer of its own, between the library and the modals:
  // above all library chrome (ImportOverlay's drop target is z-40, its
  // progress toasts z-30) and below every modal, dialog and context menu
  // (all z-50), so a modal opened over an open book always paints on top.
  // Sharing z-50 would leave that to tie-break on mount order in App.tsx —
  // correct today, and silently broken by anyone who reorders it.
  return (
    <div className="fixed inset-0 z-45 flex animate-fade-in flex-col bg-ink-950">
      <header
        // `app-drag` is declared here rather than inherited by accident: this
        // header *is* the window's titlebar while a book is open, so the empty
        // space among these controls must drag the window — and until this
        // class was added that drag came from the *library's* two strips still
        // sitting under the overlay, which is also what made every control
        // here unclickable. **Draggable regions ignore pointer events**, and
        // the browser process collects them from the whole document: an
        // overlay does not subtract the regions of the chrome it covers
        // (Electron docs, *Custom Window Interactions* — "a button element
        // that overlaps a draggable region will not emit mouse clicks"). The
        // library's strips span the top 52px of the window, so the four
        // controls below had no mouse input at all — hover, click, nothing —
        // while the keyboard, the DOM and every synthetic `element.click()`
        // reported them perfectly healthy. Hence `app-no-drag` on each of them
        // and on the typography button: the documented pairing for a custom
        // title bar. Reasoning: `docs/invariants/reader.md`.
        className="app-drag flex shrink-0 items-center gap-1 border-b border-ink-800 bg-ink-900 pr-3"
        // The strip's height is derived from the lights' line rather than chosen:
        // this header *is* the window's titlebar while a book is open, and its
        // controls have to sit level with the dots behind the spacer below
        // (`TITLEBAR_STRIP_HEIGHT`). `h-11` centered the row 4px above them.
        style={{ height: TITLEBAR_STRIP_HEIGHT }}
      >
        {/* The dots' strip, and the window's drag handle while a book is open —
            see TRAFFIC_LIGHT_INSET. Empty by design: nothing here but the
            traffic lights macOS paints over it. */}
        <div
          className="app-drag h-full shrink-0"
          style={{ width: TRAFFIC_LIGHT_INSET }}
          aria-hidden
        />
        <button
          onClick={closeReader}
          title="Close reader (Esc)"
          aria-label="Close reader"
          className="app-no-drag rounded-sm p-1.5 text-parchment-faint hover:bg-ink-800 hover:text-parchment"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
        <button
          onClick={toggleToc}
          title="Table of contents"
          aria-label="Table of contents"
          aria-pressed={tocOpen}
          className={`app-no-drag rounded p-1.5 hover:bg-ink-800 hover:text-parchment ${
            tocOpen ? 'text-gold-300' : 'text-parchment-faint'
          }`}
        >
          <ListIcon className="h-4 w-4" />
        </button>
        <button
          onClick={toggleSearch}
          title="Find in this book (⌘F)"
          aria-label="Find in this book"
          aria-pressed={searchOpen}
          className={`app-no-drag rounded p-1.5 hover:bg-ink-800 hover:text-parchment ${
            searchOpen ? 'text-gold-300' : 'text-parchment-faint'
          }`}
        >
          <SearchIcon className="h-4 w-4" />
        </button>
        <button
          onClick={toggleAsk}
          title="Ask about this book"
          aria-label="Ask about this book"
          aria-pressed={askOpen}
          className={`app-no-drag rounded p-1.5 hover:bg-ink-800 hover:text-parchment ${
            askOpen ? 'text-gold-300' : 'text-parchment-faint'
          }`}
        >
          <AskIcon className="h-4 w-4" />
        </button>
        <button
          onClick={toggleNotes}
          title="Highlights and notes"
          aria-label="Highlights and notes"
          aria-pressed={notesOpen}
          className={`app-no-drag rounded p-1.5 hover:bg-ink-800 hover:text-parchment ${
            notesOpen ? 'text-gold-300' : 'text-parchment-faint'
          }`}
        >
          <NotesIcon className="h-4 w-4" />
        </button>
        <button
          onMouseDown={noFocus}
          onClick={toggleListen}
          title="Listen to this book (L)"
          aria-label="Listen to this book"
          aria-pressed={listenOpen}
          className={`app-no-drag rounded p-1.5 hover:bg-ink-800 hover:text-parchment ${
            listenOpen ? 'text-gold-300' : 'text-parchment-faint'
          }`}
        >
          <ListenIcon className="h-4 w-4" />
        </button>

        <div className="mx-3 min-w-0 flex-1 text-center">
          <h1 className="truncate font-display text-[15px] leading-tight text-parchment">
            {book.title}
          </h1>
          {book.author && (
            <p className="truncate text-[11px] leading-tight text-parchment-faint">{book.author}</p>
          )}
        </div>

        <button
          onClick={togglePrefs}
          title="Typography"
          aria-label="Typography"
          aria-expanded={prefsOpen}
          className={`app-no-drag rounded px-1.5 py-1 hover:bg-ink-800 hover:text-parchment ${
            prefsOpen ? 'text-gold-300' : 'text-parchment-faint'
          }`}
        >
          <span className="font-display text-[15px] leading-4">Aa</span>
        </button>
        <span className="w-12 shrink-0 text-right text-[11px] tabular-nums text-parchment-faint">
          {status === 'ready' ? `${Math.round(percent * 100)}%` : ''}
        </span>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* One side slot (D4, D8.2): whichever panel is open, and only one is */}
        {tocOpen && <ReaderToc onNavigate={(href) => void viewRef.current?.goTo(href)} />}
        {searchOpen && <ReaderSearch viewRef={viewRef} />}
        {notesOpen && <ReaderNotes viewRef={viewRef} />}
        {askOpen && (
          <ReaderAsk viewRef={viewRef} onNavigate={(href) => void viewRef.current?.goTo(href)} />
        )}
        <main className="relative min-w-0 flex-1">
          {status === 'error' ? (
            <div className="flex h-full flex-col items-center justify-center gap-5 px-8 text-center">
              <p className="max-w-md text-[13px] leading-relaxed text-parchment-dim">{error}</p>
              <div className="flex gap-2">
                <button
                  onClick={() => {
                    void window.Musaeum.files
                      .openBookFile(
                        book.id,
                        format === 'reflow' ? (primaryFormat(book) ?? 'pdf') : format
                      )
                      .catch(() => {})
                    closeReader()
                  }}
                  className="rounded-md border border-ink-600 px-3 py-1.5 text-[12px] text-parchment-dim hover:border-gold-500/50 hover:text-gold-300"
                >
                  Open externally
                </button>
                <button
                  onClick={closeReader}
                  className="rounded-md border border-ink-600 px-3 py-1.5 text-[12px] text-parchment-dim hover:bg-ink-800 hover:text-parchment"
                >
                  Close
                </button>
              </div>
            </div>
          ) : (
            <>
              {/*
                While a pass is running the pane below *is* the loading state
                ("Preparing this book…"), and the reader's own "Opening…" would
                paint an italic line straight over it — two loading messages for
                one wait. The reflow panel owns the screen until the artifact
                arrives; this line returns when the engine has something to open.
              */}
              {status === 'loading' && !reflow && (
                <p className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-[13px] italic text-parchment-faint">
                  Opening…
                </p>
              )}
              {resumeState === undefined ? null : reflow ? (
                <ReflowProgressPanel progress={reflow} />
              ) : (
                <ReaderEngine
                  bookId={book.id}
                  format={format}
                  initial={resumeState}
                  prefs={prefs}
                  viewRef={viewRef}
                  percent={percent}
                  sectionLabel={sectionLabel}
                  annotations={annotations}
                  annotationColor={annotationColor}
                  onShowAnnotation={openNotes}
                  onHighlight={addHighlight}
                  onReady={(toc) => {
                    setToc(toc)
                    setStatus('ready')
                  }}
                  onRelocate={onRelocate}
                  onSection={setSection}
                  onSelection={setSelection}
                  onError={(message) => setStatus('error', message)}
                  onKeyDown={onKeyDown}
                  onReadFromHere={(range) => {
                    // Open the bar first: the hook tears speech down whenever it is closed.
                    if (!useReaderStore.getState().listenOpen) toggleListen()
                    void speech.play(range)
                  }}
                />
              )}
            </>
          )}
        </main>
      </div>

      {listenOpen && <ListenBar speech={speech} />}

      <div className="h-0.5 shrink-0 bg-ink-800">
        <div
          className="h-full bg-gold-500 transition-[width] duration-200"
          style={{ width: `${Math.min(100, Math.max(0, percent * 100))}%` }}
        />
      </div>

      {prefsOpen && <ReaderPrefsPopover onClose={closePrefs} />}
    </div>
  )
}

/**
 * The pass, while it runs (D7, AC6).
 *
 * A pane of its own rather than a spinner over the book: the artifact is not
 * there yet, so there is no page to sit a spinner on — and the two page phases
 * share one page count (slice 2), so the bar is the same measure in both.
 */
function ReflowProgressPanel({ progress }: { progress: ReflowProgress }) {
  const fraction = progress.total > 0 ? progress.completed / progress.total : 0
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-8 text-center">
      <p className="font-display text-[15px] text-parchment">Preparing this book…</p>
      <div className="h-1 w-64 overflow-hidden rounded-sm bg-ink-800">
        <div
          className="h-full bg-gold-500 transition-[width] duration-200"
          style={{ width: `${Math.round(fraction * 100)}%` }}
        />
      </div>
      <p className="text-[12px] text-parchment-faint">{reflowLabel(progress)}</p>
    </div>
  )
}

/** The line under the bar — pages when the phase has them, the phase otherwise. */
function reflowLabel(progress: ReflowProgress): string {
  if (progress.phase === 'retrying') return 'Trying again…'
  if (progress.phase === 'queued') return 'Waiting for another book to finish…'
  if (progress.phase === 'start') return 'Measuring the book…'
  if (progress.phase === 'writing') return 'Writing the book…'
  if (progress.phase === 'cached') return 'Already prepared'
  if (progress.total > 0) return `${progress.completed} of ${progress.total} pages`
  return 'Working…'
}
