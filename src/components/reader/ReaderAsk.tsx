import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject
} from 'react'
import type { FoliateView } from '@vendor/foliate-js/view.js'
import type { AiStatus, ChatMessage } from '@shared/ai.types'
import type { ModelFigures } from '@shared/ai-figures.types'
import { buildAskMessages, describeEgress, type BookBlock } from '@ask/ask-context'
import type { BookGate } from '@ask/book-budget'
import { buildBookBlock } from '@ask/book-chapters'
import { DEFAULT_THRESHOLD_USD, promptTokensOf } from '@ask/book-cost'
import { usd } from '@/lib/ask-book'
import { askStatusOf, citationFor, nextRequestId, verdictNotice } from '@/lib/ask-session'
import { useLibraryStore } from '@/stores/library.store'
import {
  reservedBookUsd,
  useReaderStore,
  type BookAskCharge,
  type BookSendDraft
} from '@/stores/reader.store'
import { useUIStore } from '@/stores/ui.store'
import { AskBookApproval, AskBookPicker } from './AskBookPicker'
import { BookIcon, CloseIcon, InfoIcon, SendIcon, WarningIcon } from '@/components/shared/icons'

/**
 * The ask panel — the third occupant of the reader's side slot (D4).
 *
 * It is deliberately thin. What travels is decided by `shared/ask/ask-context.ts`,
 * what a verdict does is decided by `src/lib/ask-session.ts`, and how it travels
 * is decided in the main process (`services/ai.ts`). This file lays out the
 * transcript, holds the one piece of state that is genuinely local — what the
 * reader has typed — and asks the two questions the panel exists to ask: *does
 * the model have this book* (the probe, once per book per session), and *the
 * reader's question*.
 *
 * The renderer has no socket and no key: `index.html`'s CSP is untouched (D2),
 * and the panel only ever sees the masked endpoint and model strings.
 */

/** The endpoint read, on its own so a failed read is not an empty panel. */
type EndpointRead =
  { kind: 'loading' } | { kind: 'failed'; reason: string } | { kind: 'ready'; status: AiStatus }

/** How much of a highlight the composer shows. The payload has its own cap. */
const SELECTION_PREVIEW_CHARS = 160

/**
 * The composer's disclosure has to describe a payload *before* a question
 * exists, and `buildAskMessages` refuses an empty ask on purpose (that refusal
 * is a caller bug, not a failure mode). The placeholder stands in for the
 * question, not for a member: the member list is derived from the payload's own
 * fields, and an ask always carries its question — so the previewed members are
 * exactly the ones the real send will have.
 */
const QUESTION_PLACEHOLDER = 'the question you type'

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`
}

/** A book send as assembled: what goes on the wire, and what the gate prices. */
interface BookSend {
  text: string
  messages: ChatMessage[]
  draft: BookSendDraft
}

/** A gated book send waiting on the reader's approval, with everything it will send. */
interface PendingApproval {
  gate: Extract<BookGate, { kind: 'approve' }>
  send: BookSend
}

/** Why a book send did not go: a sentence, or D6's grown conversation with its way out. */
type BookNotice = { kind: 'text'; text: string } | { kind: 'refit' }

export function ReaderAsk({
  onNavigate,
  viewRef
}: {
  onNavigate: (href: string) => void
  viewRef: MutableRefObject<FoliateView | null>
}) {
  const bookId = useReaderStore((s) => s.bookId)
  const book = useLibraryStore((s) => s.books.find((b) => b.id === bookId) ?? null)
  const toc = useReaderStore((s) => s.toc)
  const percent = useReaderStore((s) => s.percent)
  const sectionLabel = useReaderStore((s) => s.sectionLabel)
  const section = useReaderStore((s) => s.section)
  const sectionOffset = useReaderStore((s) => s.sectionOffset)
  const selection = useReaderStore((s) => s.selection)
  const verdict = useReaderStore((s) => s.askVerdict)
  const rung = useReaderStore((s) => s.askRung)
  const session = useReaderStore((s) => s.askSession)
  const probe = useReaderStore((s) => s.askProbe)
  const setOverride = useReaderStore((s) => s.setOverride)
  const closeAsk = useReaderStore((s) => s.closeAsk)
  const beginProbe = useReaderStore((s) => s.beginProbe)
  const beginAsk = useReaderStore((s) => s.beginAsk)
  const aiError = useReaderStore((s) => s.aiError)
  const askBook = useReaderStore((s) => s.askBook)
  const budget = useReaderStore((s) => s.askBookBudget)
  const reserved = useReaderStore(reservedBookUsd)
  const openBookPicker = useReaderStore((s) => s.openBookPicker)
  const setBookSelection = useReaderStore((s) => s.setBookSelection)
  const startBookStretch = useReaderStore((s) => s.startBookStretch)
  const startFreshBookStretch = useReaderStore((s) => s.startFreshBookStretch)
  const stopBookStretch = useReaderStore((s) => s.stopBookStretch)
  const gateBookAsk = useReaderStore((s) => s.gateBookAsk)
  const openModal = useUIStore((s) => s.openModal)

  // The book rung's local state. All of it lives exactly as long as the panel,
  // like the store's `askBook`, which every panel-closing path resets (D7).
  const [picking, setPicking] = useState(false)
  const [texts, setTexts] = useState<string[] | null>(null)
  const [figures, setFigures] = useState<ModelFigures | null>(null)
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD_USD)
  const [approval, setApproval] = useState<PendingApproval | null>(null)
  const [bookNotice, setBookNotice] = useState<BookNotice | null>(null)

  const [endpoint, setEndpoint] = useState<EndpointRead>({ kind: 'loading' })
  const [question, setQuestion] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  /** Every request this panel started, so the panel leaving ends all of them. */
  const inFlight = useRef<Set<string>>(new Set())
  /** A book send between its figures read and its dispatch: a second press is dropped rather than gated twice. */
  const gatingBook = useRef(false)
  /** False once the panel has gone, so a gate that resolves late puts nothing on the wire. */
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  // Read once per open rather than once per app: the endpoint and the model are
  // editable in Settings while the reader is open, and the disclosure line has
  // to name what this session will actually reach.
  useEffect(() => {
    let live = true
    void window.Musaeum.ai.getStatus().then(
      (status) => live && setEndpoint({ kind: 'ready', status }),
      (err: unknown) => live && setEndpoint({ kind: 'failed', reason: errorText(err) })
    )
    return () => {
      live = false
    }
  }, [])

  /**
   * A question is canceled when the panel closes, and when the next one
   * starts — a second question while the first is still streaming is the reader
   * changing their mind, not a queue. `cancel` returns false for a request that
   * has already finished, so this needs no bookkeeping beyond the ids.
   */
  const cancelInFlight = useCallback(() => {
    for (const id of inFlight.current) void window.Musaeum.ai.cancel(id).catch(() => {})
    inFlight.current.clear()
  }, [])

  useEffect(() => cancelInFlight, [cancelInFlight])

  const ready = endpoint.kind === 'ready' && endpoint.status.configured
  const modelName = endpoint.kind === 'ready' ? (endpoint.status.model.value ?? 'the model') : ''

  /**
   * The book rung is on while a selection is committed (D1). Before the
   * stretch's first send the block follows the reader's place; that send
   * freezes it in the store, so every later request repeats it byte for byte (D4).
   */
  const bookBlock = useMemo<BookBlock | null>(() => {
    if (!askBook || !askBook.selected.length || !texts) return null
    if (askBook.block) return askBook.block
    return buildBookBlock({
      rows: askBook.rows,
      selected: askBook.selected,
      texts,
      currentSection: section?.index ?? null,
      fraction: percent
    })
  }, [askBook, texts, section, percent])
  const bookTurns = askBook?.turns
  const askRungNow = bookBlock ? 'book' : rung

  /** The one assembly for a question, so the sent messages and the disclosure cannot differ. */
  const assemble = useCallback(
    (text: string) => {
      if (!book) return null
      return buildAskMessages({
        mode: 'ask',
        rung: askRungNow,
        title: book.title,
        author: book.author,
        sectionLabel,
        fraction: percent,
        question: text,
        sectionText: section?.text ?? null,
        sectionOffset,
        selection,
        book: bookBlock,
        history: bookTurns ?? []
      })
    },
    [
      book,
      askRungNow,
      sectionLabel,
      percent,
      section,
      sectionOffset,
      selection,
      bookBlock,
      bookTurns
    ]
  )

  /**
   * One probe per (book, session), issued the first time the panel is open on
   * this book **and** the section's text is in hand — the verdict is scored
   * against that text, so probing before it loads would spend a request on a
   * claim nothing could check. `beginProbe` writes the probe synchronously,
   * which is what makes StrictMode's second effect run a no-op.
   */
  useEffect(() => {
    // The book is in context on the book rung, so there is nothing to probe (D1)
    if (!book || !ready || !section || verdict !== null || probe !== null || bookBlock) return
    const requestId = nextRequestId()
    const { messages } = buildAskMessages({
      mode: 'probe',
      title: book.title,
      author: book.author,
      sectionLabel,
      fraction: percent
    })
    inFlight.current.add(requestId)
    beginProbe(requestId)
    void window.Musaeum.ai
      .ask({ requestId, mode: 'probe', messages })
      .catch((err: unknown) => aiError({ requestId, message: errorText(err), accepted: false }))
  }, [book, ready, section, verdict, probe, bookBlock, sectionLabel, percent, beginProbe, aiError])

  /** Put one question on the wire; `charge` marks it a book request (D6's cap, D7's charge). */
  const dispatch = useCallback(
    (text: string, messages: ChatMessage[], charge?: BookAskCharge) => {
      cancelInFlight()
      const requestId = nextRequestId()
      // The stretch's first send freezes the block it was gated and priced on
      if (charge && !useReaderStore.getState().askBook?.block) startBookStretch(charge.block)
      inFlight.current.add(requestId)
      beginAsk(requestId, text, charge)
      setQuestion('')
      void window.Musaeum.ai
        .ask({ requestId, mode: 'ask', messages, ...(charge && { book: true }) })
        .catch((err: unknown) => aiError({ requestId, message: errorText(err), accepted: false }))
    },
    [cancelInFlight, startBookStretch, beginAsk, aiError]
  )

  /**
   * Gate a book send in the store, against the spend, what is still in flight
   * and freshly read figures (D7), then do what the gate says. The store arms
   * the free send and applies an approved budget itself, so nothing here does
   * budget arithmetic on render-time state.
   */
  const gateAndSend = useCallback(
    async (send: BookSend) => {
      if (gatingBook.current) return
      gatingBook.current = true
      try {
        const admitted = await gateBookAsk(send.draft)
        if (!live.current) return
        setFigures(admitted.figures)
        switch (admitted.kind) {
          case 'send':
            dispatch(send.text, send.messages, admitted.charge)
            return
          case 'approve':
            setApproval({ gate: admitted, send })
            return
          case 'too-large':
            setBookNotice(
              send.draft.isFirstOfStretch
                ? {
                    kind: 'text',
                    text: `This selection is ${admitted.overBy.toLocaleString()} tokens over what ${modelName} can hold.`
                  }
                : { kind: 'refit' }
            )
            return
          case 'no-figures':
            setBookNotice({
              kind: 'text',
              text: `${modelName} has no context window or price yet — enter them in Send chapters….`
            })
            return
          case 'gone':
            return
        }
      } catch (err) {
        if (live.current) {
          setBookNotice({
            kind: 'text',
            text: `Could not read ${modelName}’s prices: ${errorText(err)}`
          })
        }
      } finally {
        gatingBook.current = false
      }
    },
    [gateBookAsk, dispatch, modelName]
  )

  const send = useCallback(() => {
    const text = question.trim()
    if (!book || !ready || !text) return
    const assembled = assemble(text)
    if (!assembled) return
    setBookNotice(null)
    if (!bookBlock) {
      dispatch(text, assembled.messages)
      return
    }
    // The gate runs before every request of the stretch: a long one can stop fitting (D6)
    void gateAndSend({
      text,
      messages: assembled.messages,
      draft: {
        block: bookBlock,
        promptTokens: promptTokensOf(assembled.messages),
        isFirstOfStretch: (bookTurns?.length ?? 0) === 0,
        thresholdUsd: threshold
      }
    })
  }, [question, book, ready, assemble, bookBlock, bookTurns, threshold, dispatch, gateAndSend])

  const allow = (newBudget: number) => {
    if (!approval) return
    setApproval(null)
    // Gated again by the store: money that went in flight while the dialog was open counts too
    void gateAndSend({
      ...approval.send,
      draft: { ...approval.send.draft, approvedBudget: newBudget }
    })
  }

  const openPicker = () => {
    openBookPicker()
    setBookNotice(null)
    setPicking(true)
  }

  const commitChapters = (keys: string[]) => {
    const current = askBook?.selected ?? []
    // Confirming the same chapters keeps the stretch; a different set starts a new one (D4)
    if (keys.length !== current.length || keys.some((k, i) => k !== current[i])) {
      setBookSelection(keys)
    }
    setPicking(false)
  }

  const startFresh = () => {
    startFreshBookStretch()
    setBookNotice(null)
  }

  /** A first send's prompt for the picker's footer and gate, assembled as the panel would. */
  const promptFor = useCallback(
    (block: BookBlock) => {
      if (!book) return block.tokens
      const { messages } = buildAskMessages({
        mode: 'ask',
        rung: 'book',
        title: book.title,
        author: book.author,
        sectionLabel,
        fraction: percent,
        question: QUESTION_PLACEHOLDER,
        selection,
        book: block,
        history: []
      })
      return promptTokensOf(messages)
    },
    [book, sectionLabel, percent, selection]
  )

  /**
   * What the *question* will send, from the assembler's own payload — so the
   * line cannot claim less than it sends, and cannot drift as members are added.
   */
  const egress = useMemo(() => {
    if (endpoint.kind !== 'ready' || !endpoint.status.configured) return null
    const assembled = assemble(question.trim() || QUESTION_PLACEHOLDER)
    if (!assembled) return null
    return describeEgress({
      endpoint: endpoint.status.endpoint.value,
      model: endpoint.status.model.value,
      payload: assembled.payload
    })
  }, [endpoint, assemble, question])

  /** Spend beside the disclosure while the book rung is on (D7); a free model has none to show. */
  const spendLine =
    bookBlock && budget.budget > 0
      ? `${usd(budget.spent)} of ${usd(budget.budget)}${budget.estimated ? ' · estimated' : ''}`
      : null

  /**
   * The probe is a send too, so it gets a line of its own while it is out. The
   * disclosure rule is that nothing leaves quietly (D5) — and the probe is the
   * one request the reader did not press anything for.
   */
  const probeEgress = useMemo(() => {
    if (!book || !probe || endpoint.kind !== 'ready') return null
    const { payload } = buildAskMessages({
      mode: 'probe',
      title: book.title,
      author: book.author,
      sectionLabel,
      fraction: percent
    })
    return describeEgress({
      endpoint: endpoint.status.endpoint.value,
      model: endpoint.status.model.value,
      payload
    })
  }, [book, probe, endpoint, sectionLabel, percent])

  const lastTurn = session.turns[session.turns.length - 1]
  const answer = lastTurn?.role === 'assistant' && !lastTurn.streaming ? lastTurn.text : null
  const citation = useMemo(() => (answer ? citationFor(answer, toc) : null), [answer, toc])

  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [session])

  useEffect(() => {
    composer.current?.focus()
  }, [])

  /**
   * The panel owns the keys while focus is inside it. Escape closes the panel
   * rather than the book — a panel the reader owns is not something Escape
   * should take the book away from, the same shape the typography popover
   * already uses — and every other unmodified key stops here, so Space on one
   * of the panel's own buttons is a press and not also a page turn underneath.
   */
  const onPanelKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      // Innermost first: the approval, then the picker, then the panel
      if (approval) setApproval(null)
      else if (picking) setPicking(false)
      else closeAsk()
      return
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey) e.stopPropagation()
  }

  const passageReady = Boolean(section?.text)
  const passageLocked = verdict === 'weak'
  const notice = verdictNotice(verdict, passageReady)
  const status = askStatusOf(session, probe !== null)
  const canSend = ready && question.trim().length > 0
  const streaming = session.turns.some((turn) => turn.streaming)

  return (
    <aside
      onKeyDown={onPanelKeyDown}
      className="flex w-72 shrink-0 flex-col border-r border-ink-800 bg-ink-950"
    >
      <div className="flex shrink-0 items-center justify-between px-5 pb-2 pt-4">
        <span className="text-[11px] font-semibold uppercase tracking-widest text-parchment-faint">
          Ask
        </span>
        <div className="flex items-center gap-1">
          {streaming && <span className="text-[10px] italic text-parchment-faint">answering…</span>}
          {status === 'probing' && !streaming && (
            <span className="text-[10px] italic text-parchment-faint">checking…</span>
          )}
          <button
            onClick={closeAsk}
            title="Close (Esc)"
            aria-label="Close the ask panel"
            className="rounded-sm p-1 text-parchment-faint hover:bg-ink-800 hover:text-parchment"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {notice && (
        <p className="mx-4 mb-2 flex shrink-0 items-start gap-1.5 rounded-md border border-ink-700 px-2.5 py-1.5 text-[11px] leading-snug text-parchment-dim">
          {verdict === 'weak' ? (
            <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-gold-400" />
          ) : (
            <InfoIcon className="mt-px h-3.5 w-3.5 shrink-0 text-parchment-faint" />
          )}
          <span>{notice}</span>
        </p>
      )}

      {probeEgress && (
        <p className="mx-4 mb-2 shrink-0 text-[10px] leading-tight text-parchment-faint">
          Checking whether the model knows this book. {probeEgress}
        </p>
      )}

      {picking && ready ? (
        <AskBookPicker
          viewRef={viewRef}
          model={modelName}
          texts={texts}
          onTexts={setTexts}
          figures={figures}
          onFigures={setFigures}
          onThreshold={setThreshold}
          threshold={threshold}
          budget={budget}
          reserved={reserved}
          promptFor={promptFor}
          onCommit={commitChapters}
          onCancel={() => setPicking(false)}
        />
      ) : (
        <>
          <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-4">
            {session.turns.length === 0 ? (
              <p className="pt-1 text-[12px] leading-relaxed text-parchment-faint">
                Ask anything about the book you are reading. Where you are — the section and how far
                through — tells the model what you are looking at.
              </p>
            ) : (
              session.turns.map((turn, i) => (
                <div key={i}>
                  {turn.role === 'user' ? (
                    <p className="text-[12px] font-medium leading-snug text-gold-300">
                      {turn.text}
                    </p>
                  ) : (
                    <p className="whitespace-pre-wrap wrap-break-word text-[13px] leading-relaxed text-parchment-dim">
                      {turn.text}
                      {turn.streaming && (
                        <span className="ml-0.5 inline-block h-3 w-[2px] translate-y-px animate-pulse bg-gold-300 align-baseline" />
                      )}
                    </p>
                  )}
                </div>
              ))
            )}
            {session.notice && (
              <p className="rounded-md border border-ink-700 px-2.5 py-1.5 text-[11px] leading-snug text-parchment-dim">
                {session.notice}
              </p>
            )}
          </div>

          {/* The answer's one verifiable claim about *where*: a label the book's own
          TOC carries, which resolves through the path the TOC panel uses. */}
          {citation && (
            <div className="shrink-0 border-t border-ink-800 px-4 py-2">
              <button
                onClick={() => onNavigate(citation.href)}
                className="w-full truncate rounded-md border border-ink-600 px-2.5 py-1.5 text-left text-[11px] text-parchment-dim transition-colors hover:border-gold-500/50 hover:text-gold-300"
              >
                Go to “{citation.label}”
              </button>
            </div>
          )}

          <div className="shrink-0 space-y-2 border-t border-ink-800 p-3">
            {endpoint.kind === 'loading' ? (
              <p className="text-[11px] italic text-parchment-faint">Looking for the endpoint…</p>
            ) : endpoint.kind === 'failed' ? (
              <Unavailable reason={endpoint.reason} onOpenSettings={() => openModal('settings')} />
            ) : !endpoint.status.configured ? (
              <Unavailable
                reason={endpoint.status.reason ?? 'The ask panel is unavailable.'}
                onOpenSettings={() => openModal('settings')}
              />
            ) : (
              <>
                {bookNotice && (
                  <div className="space-y-1.5 rounded-md border border-ink-700 px-2.5 py-1.5 text-[11px] leading-snug text-parchment-dim">
                    <p className="flex items-start gap-1.5">
                      <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-gold-400" />
                      <span>
                        {bookNotice.kind === 'refit'
                          ? `This conversation no longer fits ${modelName}'s context.`
                          : bookNotice.text}
                      </span>
                    </p>
                    {bookNotice.kind === 'refit' && (
                      <button
                        onClick={startFresh}
                        className="w-full rounded-md border border-ink-600 px-2.5 py-1 text-[11px] text-parchment-dim transition-colors hover:border-gold-500/50 hover:text-gold-300"
                      >
                        Start fresh with the same chapters
                      </button>
                    )}
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={openPicker}
                    className="flex items-center gap-1.5 rounded-md border border-ink-600 px-2 py-1 text-[11px] text-parchment-dim transition-colors hover:border-gold-500/50 hover:text-gold-300"
                  >
                    <BookIcon className="h-3.5 w-3.5" />
                    Send chapters…
                  </button>
                  {bookBlock && (
                    <button
                      onClick={() => {
                        stopBookStretch()
                        setBookNotice(null)
                      }}
                      className="rounded-md border border-ink-600 px-2 py-1 text-[11px] text-parchment-dim transition-colors hover:border-gold-500/50 hover:text-gold-300"
                    >
                      Stop sending the book
                    </button>
                  )}
                </div>
                {selection && (
                  <p className="rounded-md border border-ink-700 bg-ink-900 px-2 py-1.5 text-[11px] italic leading-snug text-parchment-faint">
                    About “{truncate(selection, SELECTION_PREVIEW_CHARS)}”
                  </p>
                )}
                <textarea
                  ref={composer}
                  value={question}
                  rows={3}
                  onChange={(e) => setQuestion(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      send()
                    }
                  }}
                  placeholder="Ask about this part of the book…"
                  className="w-full resize-none rounded-md border border-ink-700 bg-ink-900 px-2.5 py-2 text-[13px] leading-snug text-parchment placeholder:text-parchment-faint focus:border-gold-500/50 focus:outline-hidden"
                />
                {!bookBlock && (
                  <label
                    title={
                      passageLocked
                        ? 'The model could not place this book, so the passage goes with this session’s questions.'
                        : passageReady
                          ? undefined
                          : 'This section’s text has not loaded yet.'
                    }
                    className={`flex items-start gap-2 text-[11px] leading-snug ${
                      passageReady ? 'text-parchment-dim' : 'text-parchment-faint'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={rung === 'passage'}
                      disabled={passageLocked || !passageReady}
                      onChange={(e) => setOverride(e.target.checked)}
                      className="mt-px accent-gold-500"
                    />
                    <span>Send this section’s text too</span>
                  </label>
                )}
                <button
                  onClick={send}
                  disabled={!canSend}
                  className="flex w-full items-center justify-center gap-1.5 rounded-md border border-gold-500/40 bg-gold-500/10 px-3 py-1.5 text-[12px] text-gold-300 transition-colors hover:bg-gold-500/20 disabled:cursor-not-allowed disabled:border-ink-700 disabled:bg-transparent disabled:text-parchment-faint"
                >
                  <SendIcon className="h-3.5 w-3.5" />
                  Ask
                </button>
                {egress && (
                  <p className="text-[10px] leading-tight text-parchment-faint">
                    {egress}
                    {spendLine && (
                      <span className="block pt-0.5 tabular-nums text-parchment-dim">
                        {spendLine}
                      </span>
                    )}
                    <span className="block pt-0.5">
                      {endpoint.status.isLocal
                        ? 'local — nothing leaves this machine'
                        : `remote — ${hostOf(endpoint.status.endpoint.value ?? '')} receives this`}
                      {endpoint.status.hasKey && ' · with the stored key'}
                    </span>
                  </p>
                )}
              </>
            )}
          </div>
        </>
      )}

      {approval && (
        <AskBookApproval
          gate={approval.gate}
          chapterCount={approval.send.draft.block.chapterCount}
          onAllow={allow}
          onCancel={() => setApproval(null)}
        />
      )}
    </aside>
  )
}

/** Why the panel cannot ask, and the shortest route to fixing it. */
function Unavailable({ reason, onOpenSettings }: { reason: string; onOpenSettings: () => void }) {
  return (
    <div className="space-y-2">
      <p className="flex items-start gap-1.5 text-[11px] leading-snug text-parchment-dim">
        <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-gold-400" />
        <span>{reason}</span>
      </p>
      <button
        onClick={onOpenSettings}
        className="w-full rounded-md border border-ink-600 px-2.5 py-1.5 text-[11px] text-parchment-dim transition-colors hover:border-gold-500/50 hover:text-gold-300"
      >
        Open Settings
      </button>
    </div>
  )
}
