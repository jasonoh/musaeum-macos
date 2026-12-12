import { randomUUID } from 'node:crypto'
import type { AiStatus } from '@shared/ai.types'
import type { AiUsage, AskDoneReason, AskRequest, ChatMessage } from '@shared/ai.types'
import { buildAskMessages, describeEgress, type AssembledAsk, type AskRung } from '@ask/ask-context'
import {
  admitBookSend,
  approveBudget,
  bookPromptUsd,
  chargeBookRequest,
  EMPTY_BOOK_BUDGET,
  type BookBudget
} from '@ask/book-budget'
import { canPrice, costsNothing, firstSendUsd, followUpUsd, promptTokensOf } from '@ask/book-cost'
import { BOOK_QUESTION_PLACEHOLDER } from '@ask/book-chapters'
import { parseProbe, scoreRecall } from '@ask/recall'
import * as ai from '../ai'
import type { BookSections } from '../book-sections'
import {
  askBookDisclosurePayload,
  askBookDonePayload,
  askBookErrorPayload,
  askGatePayload,
  prepareBookBlock,
  type BookUsage
} from './ask-book'
import {
  askDeltaPayload,
  askDisclosurePayload,
  askDonePayload,
  askErrorPayload,
  askVerdictPayload,
  type HealthAi
} from './shape'

/**
 * The phone's ask, as the Mac receives it (`docs/rest-api.md` § `POST /api/ai/ask`,
 * D3 of `docs/superpowers/specs/2026-10-13-phone-ask-design.md`).
 *
 * This file is the relay's brain and none of its socket: it parses the request,
 * runs the *same* assembler and scorer the desktop panel runs, and reports what
 * happened as events a socket module can frame. Pure over its inputs apart from
 * the model call, which goes through `services/ai.ts`.
 */

/**
 * The longest section text a request may carry, in characters. The same ceiling
 * `services/ai.ts` already refuses a request above (`MAX_MESSAGE_CHARS`), against
 * the longest section the AI-panel work measured (18,405 characters). A request
 * past it is a 400, never a clamp: the text is a *prefix* of the section by the
 * contract, and a silently shortened prefix would score a probe against less
 * than the phone thought it sent.
 */
export const ASK_SECTION_TEXT_MAX_CHARS = 200_000

/** The route's body cap: the text at four UTF-8 bytes a character is 800,000, and the rest is small. */
export const ASK_BODY_MAX_BYTES = 1_048_576

const MAX_BOOK_ID_CHARS = 200
const MAX_LABEL_CHARS = 500
const MAX_SELECTION_CHARS = 50_000
const MAX_QUESTION_CHARS = 10_000

/** `preview` assembles and discloses without calling the model. */
export type AskWireMode = 'preview' | 'probe' | 'ask'

/**
 * The most characters the `turns` of a book-rung request may carry, counted as
 * the sum of every question's and every answer's length. Past it is a 400.
 */
export const ASK_TURNS_MAX_CHARS = 200_000

const MAX_BOOK_CHAPTERS = 10_000
const MAX_CHAPTER_KEY_CHARS = 32
const MAX_APPROVED_BUDGET_USD = 10_000
const MAX_HREF_CHARS = 2_000

/** The book rung's member (R9): the chosen chapter keys, the phone's budget, and its frozen place. */
export interface AskWireBook {
  chapters: string[]
  budget: BookBudget
  approvedBudgetUsd: number | null
  at: { href: string | null; fraction: number | null }
}

export interface AskWireRequest {
  bookId: string
  mode: AskWireMode
  rung: AskRung
  section: {
    label: string | null
    /** The section from its start — a prefix, never a window. */
    text: string | null
    /** Where the reader is within `text`, in characters. */
    offset: number | null
    truncated: boolean
  }
  fraction: number | null
  selection: string | null
  question: string | null
  /** Non-null exactly when `rung === 'book'`. */
  book: AskWireBook | null
  /** The stretch's earlier exchanges; `[]` off the book rung. */
  turns: { question: string; answer: string }[]
}

const BAD: unique symbol = Symbol('bad')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Absent and `null` are both "no value"; anything but a short-enough string is not a request. */
function textOrNull(value: unknown, max: number): string | null | typeof BAD {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > max) return BAD
  return value
}

function numberOrNull(value: unknown, min: number, max: number): number | null | typeof BAD {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return BAD
  return value
}

function parseBook(value: unknown): AskWireBook | typeof BAD {
  if (!isRecord(value)) return BAD
  const { chapters } = value
  if (!Array.isArray(chapters) || chapters.length === 0 || chapters.length > MAX_BOOK_CHAPTERS) {
    return BAD
  }
  if (!chapters.every((k) => typeof k === 'string' && k.length <= MAX_CHAPTER_KEY_CHARS)) {
    return BAD
  }

  // No default: a missing budget would re-arm the free send.
  const raw = value.budget
  if (!isRecord(raw)) return BAD
  const { spent, budget, estimated, freeSendUsed } = raw
  if (typeof spent !== 'number' || !Number.isFinite(spent) || spent < 0) return BAD
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget < 0) return BAD
  if (typeof estimated !== 'boolean' || typeof freeSendUsed !== 'boolean') return BAD

  const approvedBudgetUsd = numberOrNull(value.approvedBudgetUsd, 0, MAX_APPROVED_BUDGET_USD)
  if (approvedBudgetUsd === BAD) return BAD

  const rawAt = value.at === undefined || value.at === null ? {} : value.at
  if (!isRecord(rawAt)) return BAD
  const href = textOrNull(rawAt.href, MAX_HREF_CHARS)
  const atFraction = numberOrNull(rawAt.fraction, 0, 1)
  if (href === BAD || atFraction === BAD) return BAD

  return {
    chapters: chapters as string[],
    budget: { spent, budget, estimated, freeSendUsed },
    approvedBudgetUsd,
    at: { href, fraction: atFraction }
  }
}

function parseTurns(value: unknown): AskWireRequest['turns'] | typeof BAD {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return BAD
  let chars = 0
  const turns: AskWireRequest['turns'] = []
  for (const t of value) {
    if (!isRecord(t) || typeof t.question !== 'string' || typeof t.answer !== 'string') return BAD
    chars += t.question.length + t.answer.length
    if (chars > ASK_TURNS_MAX_CHARS) return BAD
    turns.push({ question: t.question, answer: t.answer })
  }
  return turns
}

/**
 * Validate a request body. **Never throws** (invariant 12): a body this route
 * cannot make sense of is `{ ok: false }`, which the socket answers 400 — and
 * members it does not know are ignored, at both levels, because that is the
 * sentence that lets the contract grow without a version bump.
 */
export function parseAskRequest(
  body: unknown
): { ok: true; request: AskWireRequest } | { ok: false } {
  const bad = { ok: false } as const
  if (!isRecord(body)) return bad

  const bookId = typeof body.bookId === 'string' ? body.bookId.trim() : ''
  if (!bookId || bookId.length > MAX_BOOK_ID_CHARS) return bad

  const mode = body.mode
  if (mode !== 'preview' && mode !== 'probe' && mode !== 'ask') return bad

  const rung = body.rung === undefined || body.rung === null ? 'pointer' : body.rung
  if (rung !== 'pointer' && rung !== 'passage' && rung !== 'book') return bad
  if (rung === 'book' && mode === 'probe') return bad

  const rawSection = body.section === undefined || body.section === null ? {} : body.section
  if (!isRecord(rawSection)) return bad

  const label = textOrNull(rawSection.label, MAX_LABEL_CHARS)
  const text = textOrNull(rawSection.text, ASK_SECTION_TEXT_MAX_CHARS)
  const offset = numberOrNull(rawSection.offset, 0, Number.MAX_SAFE_INTEGER)
  const truncated = rawSection.truncated ?? false
  if (label === BAD || text === BAD || offset === BAD || typeof truncated !== 'boolean') return bad

  const fraction = numberOrNull(body.fraction, 0, 1)
  const selection = textOrNull(body.selection, MAX_SELECTION_CHARS)
  const question = textOrNull(body.question, MAX_QUESTION_CHARS)
  if (fraction === BAD || selection === BAD || question === BAD) return bad

  if (mode === 'ask' && !question?.trim()) return bad

  // `book` and `turns` exist on the book rung only; off it they are ignored.
  let book: AskWireBook | null = null
  let turns: AskWireRequest['turns'] = []
  if (rung === 'book') {
    const parsedBook = parseBook(body.book)
    const parsedTurns = parseTurns(body.turns)
    if (parsedBook === BAD || parsedTurns === BAD) return bad
    book = parsedBook
    turns = parsedTurns
  }

  return {
    ok: true,
    request: {
      bookId,
      mode,
      rung,
      section: { label, text, offset, truncated },
      fraction,
      selection,
      question,
      book,
      turns
    }
  }
}

// ---------------------------------------------------------------------------
// The stream
// ---------------------------------------------------------------------------

export type AskEventName = 'disclosure' | 'gate' | 'verdict' | 'delta' | 'done' | 'error'

/** How `runAsk` reports. The socket module turns each call into a frame on the wire. */
export type AskEmit = (event: AskEventName, data: object) => void

/** One server-sent event. `JSON.stringify` never emits a raw newline, so `data:` is one line. */
export function frame(event: AskEventName, data: object): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** `host[:port]` of an endpoint URL, or `''` when there is none or it does not parse. */
function hostOf(endpoint: string | null): string {
  if (!endpoint) return ''
  try {
    return new URL(endpoint).host
  } catch {
    return ''
  }
}

/** The `ai` member of the health payload. Reads the status; never the key. */
export function healthAi(status: AiStatus): HealthAi {
  return {
    available: status.configured,
    reason: status.reason,
    isLocal: status.isLocal,
    host: hostOf(status.endpoint.value),
    model: status.model.value
  }
}

export interface RunAskInput {
  request: AskWireRequest
  book: { title: string; author: string | null }
  status: AiStatus
  emit: AskEmit
  /** Fires when the phone hangs up. Aborts the upstream request and silences `emit`. */
  signal?: AbortSignal
  /** Overridden in tests; the default is `services/ai.ts`'s own idle deadline. */
  idleTimeoutMs?: number
  /** The book's text, read by the route. Required when `request.rung === 'book'`. */
  bookSections?: BookSections
}

/**
 * One ask, start to terminal event. The three modes are one assembler called
 * three ways (D4): `preview` stops at the disclosure, `probe` collects the
 * model's reply and returns only its score, `ask` streams.
 *
 * **Resolves when a terminal event has been emitted, or when the phone hung up.**
 * After an abort nothing more is emitted — the reader is gone — and the
 * upstream request is canceled through `services/ai.ts`, which releases its slot.
 *
 * **A `preview` with a question previews an ask; without one, a probe.** The
 * assembler refuses a blank ask by design, so the choice is made here, once.
 */
export async function runAsk(input: RunAskInput): Promise<void> {
  const { request, book, status, signal } = input
  if (signal?.aborted) return
  if (request.rung === 'book') return runBookAsk(input)

  const probing =
    request.mode === 'probe' || (request.mode === 'preview' && !request.question?.trim())
  const assembled = buildAskMessages({
    mode: probing ? 'probe' : 'ask',
    title: book.title,
    author: book.author,
    sectionLabel: request.section.label,
    fraction: request.fraction,
    question: request.question,
    sectionText: request.section.text,
    sectionOffset: request.section.offset,
    selection: request.selection,
    rung: request.rung
  })

  input.emit('disclosure', askDisclosurePayload(disclosureOf(assembled, status)))

  if (request.mode === 'preview') {
    input.emit('done', askDonePayload('stop'))
    return
  }

  let reply = ''
  await stream(input, {
    request: { mode: assembled.mode, messages: assembled.messages },
    onChunk: (delta) => {
      if (probing) reply += delta
      else input.emit('delta', askDeltaPayload(delta))
    },
    done: (reason) => {
      // A partial reply that parses is still scored — `RECALL: no` followed by
      // a dropped connection is the model saying it cannot place the book.
      if (probing) {
        input.emit(
          'verdict',
          askVerdictPayload(scoreRecall(parseProbe(reply), request.section.text))
        )
      }
      input.emit('done', askDonePayload(reason))
    },
    error: (message) => input.emit('error', askErrorPayload(message))
  })
}

/** The disclosure's members, from the payload the assembler built (the line cannot drift from it). */
function disclosureOf(
  assembled: AssembledAsk,
  status: AiStatus
): Parameters<typeof askDisclosurePayload>[0] {
  return {
    text: describeEgress({
      endpoint: status.endpoint.value,
      model: status.model.value,
      payload: assembled.payload
    }),
    members: assembled.payload.members,
    rung: assembled.rung,
    windowed: assembled.payload.windowed,
    truncated: assembled.payload.truncated,
    host: hostOf(status.endpoint.value),
    isLocal: status.isLocal,
    model: status.model.value
  }
}

/**
 * The book rung (phone book 3b, R3–R8): assemble the block from the phone's
 * chapters and frozen place, gate the send against the phone's budget, disclose,
 * then stream and charge — or stop. Every money figure comes from `shared/ask/`.
 *
 * The route has already validated the chapter keys against the same rows, so a
 * missing `bookSections` or an unknown key here is a caller bug and throws.
 */
async function runBookAsk(input: RunAskInput): Promise<void> {
  const { request, book, status } = input
  if (!request.book) throw new Error('A book-rung ask needs its book member.')
  if (!input.bookSections) throw new Error('A book-rung ask needs the book’s sections.')
  const prepared = prepareBookBlock(input.bookSections, request.book)
  if (!prepared.ok) throw new Error('A book-rung ask named a chapter the book does not hold.')
  const { block } = prepared

  const isFirst = request.turns.length === 0
  const history: ChatMessage[] = request.turns.flatMap((t): ChatMessage[] => [
    { role: 'user', content: t.question },
    { role: 'assistant', content: t.answer }
  ])
  // A preview with no question prices the Mac picker's placeholder (R6).
  const question = request.question?.trim() ? request.question : BOOK_QUESTION_PLACEHOLDER
  const assembled = buildAskMessages({
    mode: 'ask',
    rung: 'book',
    title: book.title,
    author: book.author,
    sectionLabel: request.section.label,
    fraction: request.fraction,
    question,
    sectionText: request.section.text,
    sectionOffset: request.section.offset,
    selection: request.selection,
    book: block,
    history
  })

  const promptTokens = promptTokensOf(assembled.messages)
  // Overrides plus the cached catalog: the ask route never fetches the catalog.
  const f = ai.getModelFiguresSync()
  const thresholdUsd = ai.resolveBookThreshold()

  const approved = request.book.approvedBudgetUsd
  const { gate, budget } = admitBookSend({
    figures: f,
    budget: approved === null ? request.book.budget : approveBudget(request.book.budget, approved),
    // One book request is in flight at a time (P4), so nothing else is committed.
    reservedUsd: 0,
    promptTokens,
    selectionTokens: block.tokens,
    isFirstOfStretch: isFirst,
    thresholdUsd
  })

  // The gate's own quote for this send (R7), in the gate's order: unpriceable first, then free.
  let estimateUsd: number | null
  if (!canPrice(f)) estimateUsd = null
  else if (costsNothing(f)) estimateUsd = 0
  else if (isFirst) estimateUsd = firstSendUsd(f, promptTokens)
  else estimateUsd = followUpUsd(f, block.tokens, Math.max(0, promptTokens - block.tokens))

  input.emit(
    'disclosure',
    askBookDisclosurePayload(askDisclosurePayload(disclosureOf(assembled, status)), {
      chapters: block.chapterCount,
      tokens: block.tokens,
      estimateUsd
    })
  )
  // On every book-rung request, `send` included: the phone holds the budget (R4).
  input.emit('gate', askGatePayload(gate, budget))

  if (request.mode === 'preview') {
    input.emit('done', askBookDonePayload('stop', null))
    return
  }
  if (gate.kind !== 'send') {
    input.emit('done', askBookDonePayload('gated', null))
    return
  }

  const estimatedPromptUsd = bookPromptUsd(f, promptTokens, block.tokens, isFirst)
  let streamedChars = 0
  const charge = (usage: AiUsage | null, accepted: boolean): BookUsage => {
    const charged = chargeBookRequest(EMPTY_BOOK_BUDGET, {
      figures: f,
      usage,
      accepted,
      estimatedPromptUsd,
      streamedChars
    })
    return { costUsd: charged.spent, estimated: charged.estimated }
  }

  await stream(input, {
    request: { mode: 'ask', messages: assembled.messages, book: true },
    onChunk: (delta) => {
      streamedChars += delta.length
      input.emit('delta', askDeltaPayload(delta))
    },
    done: (reason, end) => {
      input.emit('done', askBookDonePayload(reason, charge(end.usage, end.accepted)))
    },
    error: (message, end) => {
      input.emit('error', askBookErrorPayload(message, end.accepted ? charge(null, true) : null))
    },
    // A request that threw before it was sent was never accepted.
    thrown: (message) => input.emit('error', askBookErrorPayload(message, null))
  })
}

interface StreamHandlers {
  /** The request id is minted by `stream`. */
  request: Omit<AskRequest, 'requestId'>
  onChunk(delta: string): void
  /** Never called for `canceled` or after a hang-up: the reader is gone. */
  done(reason: AskDoneReason, end: ai.AskEnd): void
  error(message: string, end: Pick<ai.AskEnd, 'accepted'>): void
  /** `ai.ask` threw synchronously; defaults to `error` with `accepted: false`. */
  thrown?(message: string): void
}

/**
 * One model call, start to terminal event. **Resolves when a terminal event has
 * been emitted, or when the phone hung up.** After an abort nothing more is
 * emitted — the reader is gone — and the upstream request is canceled through
 * `services/ai.ts`, which releases its slot.
 */
function stream(input: RunAskInput, h: StreamHandlers): Promise<void> {
  const { signal } = input
  return new Promise<void>((resolve) => {
    const requestId = `relay-${randomUUID()}`
    let hungUp = false

    const onAbort = (): void => {
      hungUp = true
      ai.cancel(requestId)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (): void => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }

    const sink: ai.AskSink = {
      chunk: (delta) => {
        if (hungUp) return
        h.onChunk(delta)
      },
      done: (reason, end) => {
        // `canceled` is the arm that fires in practice — every abort that reaches
        // this sink does so through `ai.cancel`; `hungUp` only covers a terminal
        // that arrives after the reader is already gone.
        if (hungUp || reason === 'canceled') return finish()
        h.done(reason, end)
        finish()
      },
      error: (message, end) => {
        if (!hungUp) h.error(message, end)
        finish()
      }
    }

    try {
      ai.ask({ ...h.request, requestId }, { sink, idleTimeoutMs: input.idleTimeoutMs })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (h.thrown) h.thrown(message)
      else h.error(message, { accepted: false })
      finish()
    }
  })
}
