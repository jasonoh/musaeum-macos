import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AiChunkEvent, AiDoneEvent, AiErrorEvent, AiUsage } from '@shared/ai.types'
import type { Book, ReaderFormat, ReflowProgress, ReflowResult } from '@shared/book.types'
import { primaryFormat, readerTarget } from '@shared/book.types'
import { TTS_DEFAULT_VOICE, TTS_VOICES, clampTtsSpeed, type TtsVoice } from '@shared/tts.types'
import type { Annotation, AnnotationsState } from '@shared/annotation.types'
import type { AnnotationLocator } from '@/lib/annotations'
import type { ModelFigures } from '@shared/ai-figures.types'
import type { AskRung, BookBlock } from '@ask/ask-context'
import type { ChapterRow } from '@ask/book-chapters'
import {
  admitBookSend,
  approveBudget,
  bookPromptUsd,
  chargeBookRequest,
  EMPTY_BOOK_BUDGET,
  reservedUsd,
  type BookBudget,
  type BookGate
} from '@ask/book-budget'
import {
  appendProbeDelta,
  effectiveRung,
  EMPTY_ASK_SESSION,
  probeVerdict,
  reduceAsk,
  type AskProbe,
  type AskSession
} from '@/lib/ask-session'
import type { RecallVerdict } from '@ask/recall'
// The reader's page theme is the palette module's type, so the store, the
// resolver and the two rows cannot drift into three spellings of one union.
import type { ReaderPageTheme } from '@/lib/theme/reader-palette'
import { EMPTY_SEARCH, type SearchGroup } from '@/lib/reader-search'
import { useLibraryStore } from '@/stores/library.store'
import { useUIStore } from '@/stores/ui.store'

export interface ReaderTocItem {
  label: string
  href: string
  /** Nesting level in the book's own TOC; the panel indents by it. */
  depth?: number
}

/**
 * The book rung's conversation (spec D3, D4). `selected` non-empty is what puts
 * the panel on the book rung; `block` is null until the stretch's first send,
 * which freezes it, and `turns` are the stretch's settled answers only.
 */
export interface AskBook {
  rows: ChapterRow[]
  selected: string[]
  block: BookBlock | null
  turns: { role: 'user' | 'assistant'; content: string }[]
}

/** What a book request in flight will be charged against when it ends (D7). */
export interface BookAskCharge {
  block: BookBlock
  figures: ModelFigures
  estimatedPromptUsd: number
}

/** A book send the panel has assembled and wants gated (D6, D7). */
export interface BookSendDraft {
  block: BookBlock
  promptTokens: number
  isFirstOfStretch: boolean
  thresholdUsd: number
  /** The budget the reader just allowed in the dialog, applied before the send is gated again. */
  approvedBudget?: number
}

/**
 * What a gated book send may do, with the figures it was priced on. Only a
 * `send` carries a charge; `gone` is a panel that closed, or a book rung that
 * ended, while the figures were read.
 */
export type BookAdmission = { figures: ModelFigures } & (
  { kind: 'send'; charge: BookAskCharge } | Exclude<BookGate, { kind: 'send' }> | { kind: 'gone' }
)

/**
 * The section being rendered, as the engine reports it on `load`.
 *
 * Both halves are kept rather than the text alone: the callback identifies a
 * *section*, and the spine index is what a session-keyed cache (the deferred
 * item in D8) would key on. Nothing else may derive it — `tocItem.label` is
 * the reader's index into the book, and a section index is ours.
 */
export interface ReaderSection {
  index: number
  text: string
}

export type ReaderStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface ReaderPrefs {
  typeface: 'serif' | 'sans'
  fontSize: number // px
  lineHeight: number
  margin: number // px
  /**
   * The side margins, as foliate's paginator `gap`: a percentage of the page that
   * sets the outer inset on both sides and the gutter between two columns. The
   * one setting that moves the text's left edge (`prefs.margin` does not).
   */
  sideMargin: number // percent
  theme: ReaderPageTheme
  /** The voice reader's voice and speed; persisted with the typography. */
  voice: TtsVoice
  speed: number
}

export const DEFAULT_PREFS: ReaderPrefs = {
  typeface: 'serif',
  fontSize: 18,
  lineHeight: 1.6,
  margin: 48,
  // foliate's own default, so a reader who never touches the control sees the
  // page they saw before it existed
  sideMargin: 7,
  // The app theme, by default: the reader's chrome *is* app chrome, so a page
  // that disagreed with the frame around it would be the same defect the reader's
  // z-index history warns about.
  theme: 'auto',
  voice: TTS_DEFAULT_VOICE,
  speed: 1.0
}

/**
 * The choices the popover offers, labeled — and, because they are the same
 * lists `sanitizePrefs` validates against, a value the UI cannot produce is
 * also a value storage cannot smuggle in.
 */
export const TYPEFACE_OPTIONS: readonly { value: ReaderPrefs['typeface']; label: string }[] = [
  { value: 'serif', label: 'Serif' },
  { value: 'sans', label: 'Sans' }
]

/**
 * `auto` first because it is the default and the one the page usually is;
 * `ink` and `paper` stay as they were, so a stored `'ink'` keeps meaning exactly
 * what it meant before this slice (AC5.3). This list and `sanitizePrefs`'s
 * validator are extended together — that is what the shared-list comment above
 * is for, and widening one without the other is how a control ends up producing
 * a value storage rejects.
 */
export const THEME_OPTIONS: readonly { value: ReaderPrefs['theme']; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'ink', label: 'Ink' },
  { value: 'paper', label: 'Paper' }
]

/** Slider bounds, shared with the popover so a control can't produce a value
 *  the validator would reject — or reject one the control still shows. */
export const PREF_RANGES = {
  fontSize: { min: 12, max: 28, step: 1 },
  lineHeight: { min: 1.2, max: 2.2, step: 0.1 },
  margin: { min: 16, max: 160, step: 8 },
  // Measured at 1440px (triage item 45): 3% puts the text 42px from the edge, 7%
  // 102px, 16% about 230px; past that two columns shrink toward 280px each
  sideMargin: { min: 3, max: 16, step: 1 }
} as const

function oneOf<T extends string>(options: readonly { value: T }[], value: unknown, fallback: T): T {
  return options.find((o) => o.value === value)?.value ?? fallback
}

function inRange(
  value: unknown,
  { min, max }: { min: number; max: number },
  fallback: number
): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : fallback
}

/**
 * Every pref, checked one field at a time. `localStorage` is only as
 * trustworthy as the build that wrote it — a renamed theme or a hand-edited
 * entry can hand back a string `fontSize` or an out-of-union `theme`, and both
 * the popover and the CSS the engine injects consume these unchecked. A bad
 * field falls back to its default rather than discarding the whole object, so
 * one stale value can't cost someone the rest of their typography.
 */
export function sanitizePrefs(value: unknown): ReaderPrefs {
  const p = (typeof value === 'object' && value !== null ? value : {}) as Partial<
    Record<keyof ReaderPrefs, unknown>
  >
  return {
    typeface: oneOf(TYPEFACE_OPTIONS, p.typeface, DEFAULT_PREFS.typeface),
    theme: oneOf(THEME_OPTIONS, p.theme, DEFAULT_PREFS.theme),
    fontSize: inRange(p.fontSize, PREF_RANGES.fontSize, DEFAULT_PREFS.fontSize),
    lineHeight: inRange(p.lineHeight, PREF_RANGES.lineHeight, DEFAULT_PREFS.lineHeight),
    margin: inRange(p.margin, PREF_RANGES.margin, DEFAULT_PREFS.margin),
    sideMargin: inRange(p.sideMargin, PREF_RANGES.sideMargin, DEFAULT_PREFS.sideMargin),
    voice: TTS_VOICES.find((v) => v === p.voice) ?? DEFAULT_PREFS.voice,
    speed: typeof p.speed === 'number' ? clampTtsSpeed(p.speed) : DEFAULT_PREFS.speed
  }
}

interface ReaderState {
  bookId: string | null
  format: ReaderFormat | null
  status: ReaderStatus
  error: string | null
  toc: ReaderTocItem[]
  percent: number
  /**
   * The reflow pass, while one is running for the open book.
   *
   * `null` is how the view knows there is nothing to wait for — either this is
   * not a reflow book, or the artifact is in hand and the engine may mount. Kept
   * as state rather than as a ref because the progress surface reads it, and
   * written only by `setReflow` so the identity guard below is the single place
   * a frame can or cannot move it.
   */
  reflow: ReflowProgress | null
  tocOpen: boolean
  /** Typography panel — session state like `tocOpen`, never persisted. */
  prefsOpen: boolean
  prefs: ReaderPrefs
  /** The listen bar — session state like `prefsOpen`, never persisted, closed with the book. */
  listenOpen: boolean

  /**
   * The ask panel. It shares the reader's one side slot rather than getting one
   * of its own, so it is a session flag exactly like `tocOpen` — and opening any
   * of the three occupants closes the other two (D4). The transcript is *not*
   * cleared by closing the panel: it belongs to the book, and the book's own
   * open/close are what end it (D8).
   */
  askOpen: boolean
  /** The last `tocItem.label` the engine reported — an index, never a chapter number (D5). */
  sectionLabel: string | null
  /** The section currently rendered, text and all. The passage rung's only source. */
  section: ReaderSection | null
  /**
   * Where the rendered page starts *within* `section.text`, as a character
   * offset, or null while the engine cannot say. The ask panel's passage window
   * is anchored on it: a section longer than the cap has to send the part of
   * itself the reader is on, not its head (see `passageWindow`).
   *
   * Separate from `section` rather than a field on it, because the two arrive on
   * different events: the text on `load`, the offset on every `relocate` — and
   * `setSection` clears this, so a stale offset can never window a section it
   * was not measured against.
   */
  sectionOffset: number | null
  /** The reader's live selection — the one thing sent verbatim (D5). */
  selection: string | null
  /** The probe's verdict for this book this session. Null means "not probed yet". */
  askVerdict: RecallVerdict | null
  /** The composer's "send the passage too" switch. It can widen the payload, never narrow it. */
  askOverride: boolean
  /** What will actually be sent: `effectiveRung(askVerdict, askOverride)`. */
  askRung: AskRung
  /** The transcript and its stream. Written only through `reduceAsk`. */
  askSession: AskSession
  /** The probe in flight, or null. Its reply accumulates here and is never rendered. */
  askProbe: AskProbe | null
  /** The book rung's conversation, or null when the panel has never opened the picker. */
  askBook: AskBook | null
  /** What the book has cost this panel session, and what the reader allowed (D7). */
  askBookBudget: BookBudget
  /**
   * Every book request not yet charged, by id, with the characters it streamed.
   * Keyed rather than single: a question superseded mid-answer is canceled, and
   * its cancel still has to be charged once the next one is in flight (AC15).
   */
  askBookCharges: Record<string, BookAskCharge & { streamedChars: number }>

  /**
   * The search panel — the third occupant of the one side slot, and session
   * state like the other two. `query` is the input's text, which is *not* the
   * query that was run: the run's own results are the only record of what was
   * searched for. Nothing here is persisted (D6), so reopening a book starts
   * with an empty panel (AC1.8).
   */
  searchOpen: boolean
  query: string
  /** A run is in flight. Its progress and results arrive through `setSearchState`. */
  searching: boolean
  progress: number
  results: SearchGroup[]
  /** The hit the reader last jumped to — the anchor Enter steps on from. */
  activeCfi: string | null

  /**
   * The Notes panel — the side slot's **fourth** occupant (spec D8.2), session
   * state on exactly the terms the search panel's is: the list belongs to the
   * book, nothing about it reaches storage (AC18), and opening any occupant
   * closes the other three.
   *
   * The list is the renderer's *copy* of what the service last answered, and
   * every mutation is what refreshes it — because the write re-reads the file,
   * so a local append could show a list the file does not agree with (slice 1's
   * annex R1).
   */
  notesOpen: boolean
  annotations: Annotation[]
  /**
   * The read's own state. `missing` and `unreadable` are different sentences on
   * screen and only this can tell them apart (slice 1's R3): a panel that folded
   * the second into an empty list would claim the person never wrote a note.
   */
  annotationsState: AnnotationsState
  annotationsLoading: boolean
  /** The row the panel is editing, or null. */
  activeAnnotationId: string | null

  openBook(book: Book): void
  /** Ask the app for the open book's reflow and land what comes back (D6, D7). */
  beginReflow(bookId: string): Promise<void>
  /** One progress frame, or `null` when the artifact is in hand. */
  setReflow(progress: ReflowProgress | null): void
  close(): void
  setStatus(status: ReaderStatus, error?: string | null): void
  setToc(toc: ReaderTocItem[]): void
  setPercent(percent: number): void
  toggleToc(): void
  togglePrefs(): void
  closePrefs(): void
  setPrefs(prefs: Partial<ReaderPrefs>): void
  toggleAsk(): void
  closeAsk(): void
  setSection(section: ReaderSection): void
  setSectionLabel(label: string | null): void
  /** Where the rendered page starts within the current section's text. */
  setSectionOffset(offset: number | null): void
  setSelection(selection: string | null): void
  setVerdict(verdict: RecallVerdict): void
  setOverride(sendPassage: boolean): void
  /** Marks a probe in flight *before* the request goes out — see `beginProbe`. */
  beginProbe(requestId: string): void
  /** `book` marks a book-rung request, charged against the budget when it ends. */
  beginAsk(requestId: string, question: string, book?: BookAskCharge): void
  /** Make sure there is a book conversation to pick chapters into. */
  openBookPicker(): void
  /** The measured rows; never touches the selection or the stretch. */
  setBookRows(rows: ChapterRow[]): void
  /** A new selection; mid-stretch it starts a new stretch (D4, D7: the budget stays). */
  setBookSelection(keys: string[]): void
  /** Freeze the block for a stretch's first send. */
  startBookStretch(block: BookBlock): void
  /** D6's fresh book conversation: the same block, no earlier turns, and no answer still in flight landing in it. */
  startFreshBookStretch(): void
  /** Back to the probe-decided rung (D1); the spend and budget stay. */
  stopBookStretch(): void
  recordBookTurn(question: string, answer: string): void
  /**
   * Gate one book send against fresh figures and the store as it is now (D7):
   * the spend, the requests still in flight, and the free send, armed in the
   * same step it is granted.
   */
  gateBookAsk(draft: BookSendDraft): Promise<BookAdmission>
  aiChunk(event: AiChunkEvent): void
  aiDone(event: AiDoneEvent): void
  aiError(event: AiErrorEvent): void

  /** Open the search panel, or close it — either way the other two occupants go. */
  toggleSearch(): void
  closeSearch(): void
  toggleListen(): void
  closeListen(): void
  setQuery(query: string): void
  /** The only writer of a live run's state. See `startSearch`. */
  setSearchState(patch: SearchPatch): void
  /** Drop the results and the query, and keep the panel open — Esc's first step. */
  clearSearch(): void

  /**
   * Read the open book's highlights. Called when the panel mounts, and by
   * nothing else — every write answers the list it produced (R19).
   */
  loadAnnotations(): Promise<void>
  /** Add one highlight from the selection chip (D8.1). */
  addHighlight(locator: AnnotationLocator): Promise<void>
  /** Change one highlight's note — `null` is the "keep it, drop the note" gesture. */
  saveAnnotationNote(id: string, note: string | null): Promise<void>
  /** Delete one highlight. */
  deleteHighlight(id: string): Promise<void>
  /** Open the Notes panel, or close it — either way the other three occupants go. */
  toggleNotes(): void
  closeNotes(): void
  /** D8.2's second opener: a click on a drawn highlight, which carries its own `cfi`. */
  openNotes(cfi: string): void
  setActiveAnnotation(id: string | null): void
}

/**
 * What the running loop may write. Deliberately not `query`: the input belongs to
 * the reader, and a run that could rewrite it would fight the caret.
 */
export type SearchPatch = Partial<
  Pick<ReaderState, 'searching' | 'progress' | 'results' | 'activeCfi'>
>

/**
 * Everything the ask panel owns, at rest: a book is a new conversation.
 * `askVerdict: null` is the state that lets the panel probe again, so this is
 * also what "one probe per (book, session)" is counted against.
 */
/**
 * The book conversation at rest. Its budget is the *panel's*, not the book's
 * (D7): every path that closes the panel spreads this, so a closed panel
 * cannot carry spend or a stretch into the next open.
 */
const BOOK_IDLE = {
  askBook: null,
  askBookBudget: EMPTY_BOOK_BUDGET,
  askBookCharges: {}
} satisfies Partial<ReaderState>

const ASK_IDLE = {
  ...BOOK_IDLE,
  askOpen: false,
  askVerdict: null,
  askOverride: false,
  askRung: 'pointer',
  askSession: EMPTY_ASK_SESSION,
  askProbe: null,
  section: null,
  sectionLabel: null,
  sectionOffset: null,
  selection: null
} satisfies Partial<ReaderState>

/**
 * A run at rest: no query, no results, no active hit, nothing left to write into.
 *
 * Two names for one reset because the panel and the *run* are separable —
 * Escape's first step clears the results and leaves the panel standing, and the
 * second closes it (AC1.6).
 */
const SEARCH_CLEARED = {
  query: '',
  searching: false,
  progress: 0,
  // The same array the lib's own empty state holds: an identity the panel's
  // "changed nothing" check can compare against
  results: EMPTY_SEARCH.results,
  activeCfi: null
} satisfies Partial<ReaderState>

/** The cleared run *and* the panel gone (AC1.8). */
const SEARCH_IDLE = { searchOpen: false, ...SEARCH_CLEARED } satisfies Partial<ReaderState>

/**
 * The Notes panel at rest: closed, nothing loaded, nothing active.
 *
 * A book is a new list rather than a new conversation — the record lives in the
 * book's own folder on the share (D1), so the next open *reads* it instead of
 * showing a session's copy, and `missing` is the honest state until that read
 * answers. Closing the panel alone does not come through here: the list belongs
 * to the book the way the ask transcript does.
 */
const NOTES_IDLE = {
  notesOpen: false,
  annotations: [],
  annotationsState: 'missing',
  annotationsLoading: false,
  activeAnnotationId: null
} satisfies Partial<ReaderState>

/** The verdict and the rung move together: the rung is derived, never set. */
function verdictState(
  verdict: RecallVerdict | null,
  override: boolean
): Pick<ReaderState, 'askVerdict' | 'askRung'> {
  return { askVerdict: verdict, askRung: effectiveRung(verdict, override) }
}

/** What the book requests still in flight are committed to, though not yet in `spent` (D7). */
export function reservedBookUsd(s: Pick<ReaderState, 'askBookCharges'>): number {
  return reservedUsd(Object.values(s.askBookCharges))
}

/** Append one settled exchange to the stretch; no stretch, no turn. */
function withBookTurn(
  s: ReaderState,
  question: string,
  answer: string
): Partial<ReaderState> | ReaderState {
  if (!s.askBook?.block) return s
  const turns = [
    ...s.askBook.turns,
    { role: 'user' as const, content: question },
    { role: 'assistant' as const, content: answer }
  ]
  return { askBook: { ...s.askBook, turns } }
}

/**
 * A book request's terminal event: charge it with the event's own usage and
 * acceptance (D7), and record the exchange only when it finished *and* still
 * belongs to the live stretch — a selection changed mid-answer started another.
 */
function settleBookRequest(
  s: ReaderState,
  askSession: AskSession,
  requestId: string,
  end: { usage: AiUsage | null; accepted: boolean; finished: boolean }
): Partial<ReaderState> {
  const { [requestId]: pending, ...rest } = s.askBookCharges
  if (!pending) return { askSession }
  const askBookBudget = chargeBookRequest(s.askBookBudget, {
    figures: pending.figures,
    usage: end.usage,
    accepted: end.accepted,
    estimatedPromptUsd: pending.estimatedPromptUsd,
    streamedChars: pending.streamedChars
  })
  let next: Partial<ReaderState> = { askSession, askBookBudget, askBookCharges: rest }
  if (end.finished && s.askSession.requestId === requestId && s.askBook?.block === pending.block) {
    const turns = s.askSession.turns
    const question = turns[turns.length - 2]
    const answer = turns[turns.length - 1]
    if (question?.role === 'user' && answer?.role === 'assistant' && answer.text) {
      next = { ...next, ...withBookTurn(s, question.text, answer.text) }
    }
  }
  return next
}

/**
 * What survives a restart: typography, and nothing else (AC1.8).
 *
 * Exported because it is handed to the persist middleware as `partialize`, and
 * the criterion "nothing about a search is persisted" is decided against *this
 * function* rather than a copy of it — the middleware cannot use another one.
 */
export function persistedReaderState(s: ReaderState): Partial<ReaderState> {
  return { prefs: s.prefs }
}

/**
 * The original path (D6, AC4): the reader closes, the book goes to the OS's own
 * app for its format, and the pipeline's own sentence goes on screen.
 *
 * `notify` rather than `notifyError`: a refused reflow is a normal outcome — the
 * ~10% of PDF-only books with no text layer are D6's whole justification — and
 * the toast kind is what says so. The message is short and the measurement is
 * the `detail`, so a long reason reads as detail rather than as a wall.
 *
 * Deliberately does not touch `book.readingState` or `reading_state`: a book that
 * fell back was never read here, and the reader's own position rules are not this
 * path's to bend.
 */
function handOffToSystem(book: Book | null, reason: unknown, close: () => void): void {
  const format = book ? primaryFormat(book) : null
  const detail =
    typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : String(reason)
  close()
  if (book && format) void window.Musaeum.files.openBookFile(book.id, format).catch(() => {})
  useUIStore.getState().notify({
    kind: 'info',
    message: 'This book could not be prepared as a reflowed book.',
    detail
  })
}

/**
 * A failed annotation *write*, as the sentence main composed.
 *
 * Reported rather than swallowed: the gesture was the person's own action (a
 * chip they pressed, a Save they clicked), so a refusal that only appeared in
 * the console would read as a control that did nothing. Non-fatal is what
 * invariant 12 says about the *book* — the reader keeps the page either way —
 * and it is not the same claim as silent.
 */
function notifyAnnotationFailure(err: unknown): void {
  useUIStore.getState().notify({
    kind: 'error',
    message: err instanceof Error ? err.message : String(err)
  })
}

export const useReaderStore = create<ReaderState>()(
  persist(
    (set, get) => ({
      bookId: null,
      format: null,
      status: 'idle',
      error: null,
      toc: [],
      percent: 0,
      reflow: null,
      tocOpen: false,
      prefsOpen: false,
      listenOpen: false,
      prefs: DEFAULT_PREFS,
      ...ASK_IDLE,
      ...SEARCH_IDLE,
      ...NOTES_IDLE,

      /**
       * The readability rule, and the two doors it opens (D1, D6, D7).
       *
       * A book with a format the engine can open is unchanged. A **PDF-only**
       * book opens the reader and the reader asks for a reflow — which is the
       * whole of C2 on this side. A book with no format at all is still handed
       * to the OS, because there is nothing here to read and nothing to
       * reflow — and that is now the *only* branch that reaches
       * `openBookFile` synchronously, which is why the branch stays rather than
       * disappearing with the PDF case.
       */
      openBook: (book) => {
        const target = readerTarget(book)
        if (!target) {
          // By preference, not by array position (invariant 3)
          const fallback = primaryFormat(book)
          if (fallback) void window.Musaeum.files.openBookFile(book.id, fallback).catch(() => {})
          return
        }
        const format: ReaderFormat = target.kind === 'reflow' ? 'reflow' : target.format
        set((s) => {
          // A book that is already open is not a load (see the note this
          // replaced): the engine keys its effect on `(bookId, format)`.
          const reload = s.bookId !== book.id || s.format !== format
          return {
            bookId: book.id,
            format,
            status: reload ? 'loading' : s.status,
            // A reload clears the old failure; a non-reload **keeps** it, because
            // nothing re-ran and the session it describes is still the one on
            // screen. Nulling it left the error state's own surface — one message
            // and two buttons — drawing the buttons above nothing (measured in the
            // live pass on 2026-10-09: reopening a book that had failed showed
            // "Open externally" with no reason over it).
            error: reload ? null : s.error,
            toc: [],
            percent: reload ? (book.readingState?.percent ?? 0) : s.percent,
            tocOpen: false,
            prefsOpen: false,
            reflow:
              target.kind === 'reflow'
                ? { bookId: book.id, phase: 'start', completed: 0, total: 0 }
                : null,
            // A book is a new conversation: transcript, verdict, pointer and all
            listenOpen: false,
            ...ASK_IDLE,
            // …and a new search: results for another book's text are not results
            ...SEARCH_IDLE,
            // …and a new list: this one is read off the share when the book opens
            ...NOTES_IDLE
          }
        })
        if (target.kind === 'reflow') void get().beginReflow(book.id)
        // The book's highlights are read **as the book opens**, not when the Notes
        // panel does. A panel-only read leaves the draw layer with nothing to draw
        // for anyone who has never opened the panel — measured in the running app
        // (2026-10-13): a reopened book drew no highlight at all, and the record was
        // sitting correct in the book's own folder the whole time. The panel still
        // re-reads on its own mount, which is the refresh `annotations.ts`'s one-log
        // rule is written around.
        else void get().loadAnnotations()
      },

      // Every panel belongs to the session, not to the app: a book opened next
      // starts with none of them showing, however the last one was left
      close: () =>
        set({
          bookId: null,
          format: null,
          status: 'idle',
          error: null,
          toc: [],
          reflow: null,
          tocOpen: false,
          prefsOpen: false,
          listenOpen: false,
          ...ASK_IDLE,
          ...SEARCH_IDLE,
          ...NOTES_IDLE
        }),
      setStatus: (status, error = null) => set({ status, error }),
      setToc: (toc) => set({ toc }),
      setPercent: (percent) => set({ percent }),
      // One side slot, four claimants: opening any one closes the other three (D4, D8.2)
      toggleToc: () =>
        set((s) => ({
          tocOpen: !s.tocOpen,
          askOpen: false,
          notesOpen: false,
          ...SEARCH_IDLE,
          ...BOOK_IDLE
        })),
      toggleAsk: () =>
        set((s) => ({
          askOpen: !s.askOpen,
          tocOpen: false,
          notesOpen: false,
          ...SEARCH_IDLE,
          ...BOOK_IDLE
        })),
      closeAsk: () => set({ askOpen: false, ...BOOK_IDLE }),
      togglePrefs: () => set((s) => ({ prefsOpen: !s.prefsOpen })),
      closePrefs: () => set({ prefsOpen: false }),

      /**
       * The section text arrives on every `load`, so the write is guarded by
       * identity: a re-report of the section already held is not a state
       * change, and zustand skips notification when the updater hands back the
       * state it was given. Same rule for the label and the selection — a
       * `selectionchange` fires for every caret move.
       *
       * The offset is the one field a new section *clears*: it is a measurement
       * of the previous section's text, and a window built on it would slice the
       * new one at a position that means nothing in it.
       */
      setSection: (section) =>
        set((s) =>
          s.section?.index === section.index && s.section.text === section.text
            ? s
            : { section, sectionOffset: null }
        ),
      setSectionLabel: (label) =>
        set((s) => (s.sectionLabel === label ? s : { sectionLabel: label })),
      setSectionOffset: (offset) =>
        set((s) => (s.sectionOffset === offset ? s : { sectionOffset: offset })),
      setSelection: (selection) => set((s) => (s.selection === selection ? s : { selection })),

      /**
       * ⌘F, the header's button and the menu item all land here — one code path,
       * which is the repo's rule for a command and its in-app control.
       *
       * It toggles rather than opens, for the same reason ⌘F does in every other
       * reader: the key that opened the panel is the one a reader presses to get
       * rid of it. Closing takes the run with it, so ⌘F ⌘F leaves no results
       * behind for the next open to show (AC1.8).
       */
      toggleSearch: () =>
        set((s) =>
          s.searchOpen
            ? { ...SEARCH_IDLE }
            : { searchOpen: true, tocOpen: false, askOpen: false, notesOpen: false, ...BOOK_IDLE }
        ),
      closeSearch: () => set({ ...SEARCH_IDLE }),
      toggleListen: () => set((s) => ({ listenOpen: !s.listenOpen })),
      closeListen: () => set({ listenOpen: false }),
      setQuery: (query) => set({ query }),

      /**
       * The running loop's only writer (see `runSearch`). Identity is preserved
       * when the patch changes nothing, so a scan of a book where hundreds of
       * sections match nothing does not notify a subscriber per section.
       */
      setSearchState: (patch) =>
        set((s) => {
          const keys = Object.keys(patch) as (keyof SearchPatch)[]
          return keys.every((key) => s[key] === patch[key]) ? s : patch
        }),

      /**
       * Escape's first step: the results go and the **query goes with them**,
       * because that is what makes the second Escape's "panel open and empty"
       * true. Three steps, one key (AC1.6).
       *
       * Stopping a live run is not this action's job — a run in flight is stopped
       * by the caller's token, and a store that also had to know about tokens
       * would be two places deciding the same thing.
       */
      clearSearch: () => set({ ...SEARCH_CLEARED }),

      /**
       * The Notes panel is the fourth claimant on the one slot (D8.2), and it is
       * opened from two places that funnel through here: this toggle, and
       * `openNotes` for a click on a drawn highlight.
       *
       * Closing clears the *active row* and not the list: the list belongs to the
       * book, the way the ask transcript does (`closeAsk` keeps it too), and the
       * active row is a session gesture.
       */
      toggleNotes: () =>
        set((s) =>
          s.notesOpen
            ? { notesOpen: false, activeAnnotationId: null }
            : { notesOpen: true, tocOpen: false, askOpen: false, ...SEARCH_IDLE, ...BOOK_IDLE }
        ),
      closeNotes: () => set({ notesOpen: false, activeAnnotationId: null }),

      /**
       * The engine reported a click inside a drawn highlight (`show-annotation`,
       * `view.js:408-412`), and the value it hands back is the annotation's own
       * key — the `cfi` — because that is what the overlayer is keyed by. So the
       * row is found by position rather than by id, which is the one place the
       * two halves of this feature meet.
       */
      openNotes: (cfi) =>
        set((s) => ({
          notesOpen: true,
          tocOpen: false,
          askOpen: false,
          ...SEARCH_IDLE,
          ...BOOK_IDLE,
          activeAnnotationId: s.annotations.find((a) => a.cfi === cfi)?.id ?? null
        })),
      setActiveAnnotation: (id) => set({ activeAnnotationId: id }),

      /**
       * Read the open book's highlights (R19, R20).
       *
       * The service answers with a **state** rather than rejecting (slice 1's
       * R3), so an unreadable file lands as a sentence the panel renders — never
       * as an empty list, and never as an error state of the reader (invariant
       * 12). An answer for a book the reader has left is dropped: it is about a
       * session that is over.
       */
      loadAnnotations: async () => {
        const { bookId, format } = get()
        if (!bookId || !format) return
        set({ annotationsLoading: true })
        let read: { state: AnnotationsState; annotations: Annotation[] }
        try {
          read = await window.Musaeum.annotations.list(bookId, format)
        } catch {
          // `list` does not reject; a rejection here is the bridge itself (a
          // torn-down window), which is the same sentence as an unreadable file.
          read = { state: 'unreadable', annotations: [] }
        }
        if (get().bookId !== bookId) return
        set({
          annotations: read.annotations,
          annotationsState: read.state,
          annotationsLoading: false
        })
      },

      /**
       * Add one highlight, and adopt the list the answer carries (R19).
       *
       * The answer is the file's **whole** list because the write re-reads it
       * (slice 1's R1): another Mac may have annotated this book since, and a
       * local append would show a list the file does not agree with. It also
       * carries the record that was minted, whose id is what makes the new row
       * the active one.
       */
      addHighlight: async (locator) => {
        const { bookId, format } = get()
        if (!bookId || !format) return
        try {
          const answer = await window.Musaeum.annotations.create({ bookId, format, ...locator })
          if (get().bookId !== bookId) return
          set({
            annotations: answer.annotations,
            annotationsState: 'ok',
            activeAnnotationId: answer.created.id
          })
        } catch (err) {
          notifyAnnotationFailure(err)
        }
      },

      /** Change one highlight's note. `null` keeps the highlight and drops the note (slice 1's R4). */
      saveAnnotationNote: async (id, note) => {
        const { bookId, format } = get()
        if (!bookId || !format) return
        try {
          const annotations = await window.Musaeum.annotations.update(bookId, id, note, format)
          if (get().bookId !== bookId) return
          set({ annotations, annotationsState: 'ok' })
        } catch (err) {
          notifyAnnotationFailure(err)
        }
      },

      /**
       * Delete one highlight. The row that was active stops being it — a panel
       * with a Delete on a row it no longer holds is a panel editing nothing.
       */
      deleteHighlight: async (id) => {
        const { bookId, format } = get()
        if (!bookId || !format) return
        try {
          const annotations = await window.Musaeum.annotations.remove(bookId, id, format)
          if (get().bookId !== bookId) return
          set((s) => ({
            annotations,
            annotationsState: 'ok',
            activeAnnotationId: s.activeAnnotationId === id ? null : s.activeAnnotationId
          }))
        } catch (err) {
          notifyAnnotationFailure(err)
        }
      },

      setVerdict: (verdict) => set((s) => verdictState(verdict, s.askOverride)),
      setOverride: (sendPassage) =>
        set((s) => ({ askOverride: sendPassage, ...verdictState(s.askVerdict, sendPassage) })),

      /**
       * `askProbe` is set *synchronously*, before the request goes out. That is
       * what makes the panel's probe effect idempotent: React's StrictMode runs
       * an effect twice in development, and the second run sees a probe already
       * in flight rather than starting a second one.
       */
      beginProbe: (requestId) => set({ askProbe: { requestId, reply: '' } }),
      beginAsk: (requestId, question, book) =>
        set((s) => ({
          askSession: reduceAsk(s.askSession, { type: 'open', requestId, question }),
          ...(book && {
            askBookCharges: { ...s.askBookCharges, [requestId]: { ...book, streamedChars: 0 } }
          })
        })),

      openBookPicker: () =>
        set((s) =>
          s.askBook ? s : { askBook: { rows: [], selected: [], block: null, turns: [] } }
        ),
      setBookRows: (rows) => set((s) => (s.askBook ? { askBook: { ...s.askBook, rows } } : s)),
      setBookSelection: (keys) =>
        set((s) =>
          s.askBook ? { askBook: { ...s.askBook, selected: keys, block: null, turns: [] } } : s
        ),
      startBookStretch: (block) =>
        set((s) => (s.askBook ? { askBook: { ...s.askBook, block, turns: [] } } : s)),
      // A copy, not the same object: an answer still streaming was charged against the old block,
      // and `settleBookRequest` records a turn only when the block is identical.
      startFreshBookStretch: () =>
        set((s) =>
          s.askBook?.block
            ? { askBook: { ...s.askBook, block: { ...s.askBook.block }, turns: [] } }
            : s
        ),
      stopBookStretch: () =>
        set((s) =>
          s.askBook ? { askBook: { ...s.askBook, selected: [], block: null, turns: [] } } : s
        ),
      recordBookTurn: (question, answer) => set((s) => withBookTurn(s, question, answer)),

      gateBookAsk: async (draft) => {
        // Read on every send, not once per picker: Settings opens over the reader, and a
        // model changed there would otherwise be gated and charged at the old one's prices.
        // `getFigures` reads the cached catalog; only the picker's `fetchFigures` may fetch.
        const figures = await window.Musaeum.ai.getFigures()
        const s = get()
        if (!s.askBook?.selected.length) return { figures, kind: 'gone' }
        const budget =
          draft.approvedBudget === undefined
            ? s.askBookBudget
            : approveBudget(s.askBookBudget, draft.approvedBudget)
        // An approved send is gated again: what is in flight may have grown since the dialog opened
        const { gate, budget: next } = admitBookSend({
          figures,
          budget,
          reservedUsd: reservedBookUsd(s),
          promptTokens: draft.promptTokens,
          selectionTokens: draft.block.tokens,
          isFirstOfStretch: draft.isFirstOfStretch,
          thresholdUsd: draft.thresholdUsd
        })
        if (next !== s.askBookBudget) set({ askBookBudget: next })
        if (gate.kind !== 'send') return { figures, ...gate }
        const estimatedPromptUsd = bookPromptUsd(
          figures,
          draft.promptTokens,
          draft.block.tokens,
          draft.isFirstOfStretch
        )
        return {
          figures,
          kind: 'send',
          charge: { block: draft.block, figures, estimatedPromptUsd }
        }
      },

      /**
       * One reader for three event channels (D9), routed by the `requestId` the
       * caller minted. The probe's reply never lands in the transcript, and an
       * event for a superseded question cannot touch the current one. A chunk
       * the reducer does not want is returned as *the same state*, so it notifies
       * no subscriber — except a book request's chunk, canceled or not, which
       * returns new state to count its characters: a cancel is charged for the
       * output it streamed (D7).
       */
      aiChunk: (event) =>
        set((s) => {
          if (s.askProbe?.requestId === event.requestId) {
            const probe = appendProbeDelta(s.askProbe, event.requestId, event.delta)
            return probe === s.askProbe ? s : { askProbe: probe }
          }
          const askSession = reduceAsk(s.askSession, {
            type: 'chunk',
            requestId: event.requestId,
            delta: event.delta
          })
          const pending = s.askBookCharges[event.requestId]
          if (pending && event.delta) {
            const streamedChars = pending.streamedChars + event.delta.length
            return {
              askSession,
              askBookCharges: {
                ...s.askBookCharges,
                [event.requestId]: { ...pending, streamedChars }
              }
            }
          }
          return askSession === s.askSession ? s : { askSession }
        }),

      aiDone: (event) =>
        set((s) => {
          if (s.askProbe?.requestId === event.requestId) {
            // Whatever arrived is scored, even a reply cut short — `RECALL: no`
            // followed by a dropped connection is still the model saying it
            // cannot place the book. Both sides of that comparison are local.
            const verdict = probeVerdict(s.askProbe.reply, s.section?.text ?? null)
            return { askProbe: null, ...verdictState(verdict, s.askOverride) }
          }
          const askSession = reduceAsk(s.askSession, {
            type: 'settle',
            requestId: event.requestId,
            reason: event.reason
          })
          if (s.askBookCharges[event.requestId]) {
            // Only an answer that finished is a turn (D4): a canceled or timed-out
            // one is dropped with its question, though it is still charged.
            const finished = event.reason === 'stop' || event.reason === 'length'
            return settleBookRequest(s, askSession, event.requestId, {
              usage: event.usage ?? null,
              accepted: event.accepted,
              finished
            })
          }
          return askSession === s.askSession ? s : { askSession }
        }),

      aiError: (event) =>
        set((s) => {
          if (s.askProbe?.requestId === event.requestId) {
            // A probe that fails is not a failure of the feature (D6, invariant
            // 12): the reader keeps the panel, and `unknown` is the honest
            // verdict — unverified, which is exactly what we now know.
            return { askProbe: null, ...verdictState('unknown', s.askOverride) }
          }
          const askSession = reduceAsk(s.askSession, {
            type: 'fail',
            requestId: event.requestId,
            message: event.message
          })
          if (s.askBookCharges[event.requestId]) {
            return settleBookRequest(s, askSession, event.requestId, {
              usage: null,
              accepted: event.accepted,
              finished: false
            })
          }
          return askSession === s.askSession ? s : { askSession }
        }),

      /**
       * Ask for the open book's reflow and land what comes back.
       *
       * The waiting lives here rather than in a component for the same reason the
       * trigger does: the answer decides three different things — the book
       * becomes readable, or it goes to the system opener with a sentence, or
       * nothing happens because the reader has moved on — and one function that
       * reads all three is the only place that can be seen to agree with itself.
       *
       * Progress does **not** come through here. The frames are broadcast and
       * land in `setReflow`, because a bar fed by this closure would freeze the
       * moment React re-rendered anything (R5).
       */
      beginReflow: async (bookId) => {
        const book = useLibraryStore.getState().books.find((b) => b.id === bookId) ?? null
        let result: ReflowResult
        try {
          result = await window.Musaeum.reader.reflow(bookId)
        } catch (err) {
          // A pre-flight failure — no metadata engine, or no PDF on disk. The
          // book is still a book: it goes to the system opener, and the sentence
          // is the app's own (`metadata.rehydrateBook`'s contract, same shape).
          if (get().bookId === bookId) handOffToSystem(book, err, get().close)
          return
        }
        // The reader may have been closed, or another book opened, while the
        // pass ran: the answer is about a session that is over.
        if (get().bookId !== bookId) return
        if (result.status !== 'fallback') {
          // The artifact is there: the engine may mount and fetch it.
          set({ reflow: null })
          // **And only now** may a reflow book's annotations be read. The identity
          // comparison needs the stamp this pass has just written, so a read taken
          // before it finds no artifact identity at all and calls every derived
          // annotation **stale** (spec D6, annex R6) — which is exactly the
          // listed-not-drawn state AC24 exists to measure, arriving for the wrong
          // reason.
          void get().loadAnnotations()
          return
        }
        // D6: no artifact, the original path, one line of reason (R3).
        handOffToSystem(book, result.reason, get().close)
      },

      /**
       * One progress frame, or the artifact's arrival.
       *
       * Two guards, both of which are the difference between a bar and a bug: a
       * frame for another book is dropped (the sidecar's four threads can be
       * running two passes), and a repeat of the frame already held is returned
       * as *the same state*, so a long `reading` phase does not notify a
       * subscriber per page. `null` always clears — that is the terminal signal.
       */
      setReflow: (progress) =>
        set((s) => {
          if (progress === null) return s.reflow === null ? s : { reflow: null }
          if (s.reflow?.bookId !== progress.bookId) return s
          const same =
            s.reflow.phase === progress.phase &&
            s.reflow.completed === progress.completed &&
            s.reflow.total === progress.total
          return same ? s : { reflow: progress }
        }),

      // Sanitized on the way in as well as on the way out of storage, so the
      // store's own invariant holds no matter who calls it
      setPrefs: (prefs) => set((s) => ({ prefs: sanitizePrefs({ ...s.prefs, ...prefs }) }))
    }),
    {
      // Only typography survives a restart — which book was open does not,
      // matching how the library forgets selection and search. The search panel's
      // query and results are session state by the same rule, and partialize is
      // what enforces it rather than the panel remembering to clean up (AC1.8).
      name: 'musaeum.reader',
      partialize: persistedReaderState,
      merge: (persisted, current) => {
        const { prefs } = (persisted ?? {}) as { prefs?: unknown }
        return { ...current, prefs: sanitizePrefs(prefs) }
      }
    }
  )
)
