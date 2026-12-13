/**
 * The book conversation's budget (`docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md`
 * D7): what a send may cost before the reader is asked, what an approval
 * allows, and what a finished request is charged.
 *
 * Pure and in `shared/` on purpose (D9): the Mac's panel calls it today, and
 * the phone slice will call it from the main process, so it can import neither
 * the renderer nor its stores. Prices are dollars per million tokens.
 */
import type { AiUsage } from '@shared/ai.types'
import type { ModelFigures } from '@shared/ai-figures.types'
import {
  canPrice,
  costsNothing,
  FOLLOW_UPS_IN_BUDGET,
  firstSendUsd,
  fitsContext,
  followUpUsd,
  suggestBudgetUsd,
  usageUsd
} from './book-cost'

/**
 * What the book has cost so far, and what the reader has agreed to spend. It
 * lives for the panel's lifetime, not one stretch: re-entering the panel can
 * never re-arm the free send (AC16), because `freeSendUsed` outlives the stretch.
 */
export interface BookBudget {
  spent: number
  budget: number
  /** Some charge was a character-count estimate, not provider usage. */
  estimated: boolean
  freeSendUsed: boolean
}

export const EMPTY_BOOK_BUDGET: BookBudget = {
  spent: 0,
  budget: 0,
  estimated: false,
  freeSendUsed: false
}

export type BookGate =
  | { kind: 'send' }
  | {
      kind: 'approve'
      firstUsd: number
      perFollowUpUsd: number
      suggestedBudget: number
      /** Spent, plus what is still in flight, plus this send: a budget below it would ask again for the same send. */
      minimumBudget: number
    }
  | { kind: 'too-large'; overBy: number }
  | { kind: 'no-figures' }

/** A book request still in flight, as the store holds it until its terminal event charges it. */
export interface PendingBookCharge {
  figures: ModelFigures
  estimatedPromptUsd: number
  streamedChars: number
}

/**
 * What the requests still in flight would be charged if each ended now with no
 * usage: their estimated prompt plus what they have streamed (`chargeBookRequest`'s
 * own arithmetic). A follow-up sent mid-answer cancels the answer, and the cancel
 * is still charged, so the gate has to count that money before it lands.
 */
export function reservedUsd(pending: Iterable<PendingBookCharge>): number {
  let total = 0
  for (const p of pending) {
    total += chargeBookRequest(EMPTY_BOOK_BUDGET, { ...p, usage: null, accepted: true }).spent
  }
  return total
}

export interface BookSendInput {
  figures: ModelFigures
  budget: BookBudget
  /** `reservedUsd` of the requests in flight: committed, though not yet in `spent`. */
  reservedUsd: number
  promptTokens: number
  selectionTokens: number
  isFirstOfStretch: boolean
  thresholdUsd: number
}

/**
 * Whether a book send may go, must be approved first, or cannot be priced or
 * fitted at all. A free send under the threshold goes without asking; the
 * caller then arms it (`admitBookSend` does both) so a second one cannot.
 */
export function gateBookSend(input: BookSendInput): BookGate {
  const { figures: f, budget, promptTokens, selectionTokens, thresholdUsd } = input
  if (!canPrice(f)) return { kind: 'no-figures' }
  const fit = fitsContext(f, promptTokens)
  if (!fit.fits) return { kind: 'too-large', overBy: fit.overBy }
  // Nothing to approve for a send that costs nothing; free input with a priced output is not that.
  if (costsNothing(f)) return { kind: 'send' }
  // Money in flight is committed: without it, a follow-up sent mid-answer passes against
  // a spend that is about to grow by the canceled answer's charge.
  const committed = budget.spent + input.reservedUsd

  const perFollowUp = followUpUsd(f, selectionTokens, Math.max(0, promptTokens - selectionTokens))
  // Priced and not free here, so the quote is a number.
  const next = bookSendQuoteUsd(f, promptTokens, selectionTokens, input.isFirstOfStretch)!

  if (budget.budget === 0 && !budget.freeSendUsed) {
    // Unrounded on purpose: the suggested budget rounds up to $0.25, so against the $0.10
    // default every non-zero cost would exceed the threshold and "ask only above $0.10" could never happen.
    const estimate = committed + next + FOLLOW_UPS_IN_BUDGET * perFollowUp
    if (estimate <= thresholdUsd) return { kind: 'send' }
    return {
      kind: 'approve',
      firstUsd: next,
      perFollowUpUsd: perFollowUp,
      suggestedBudget: suggestBudgetUsd(committed + next, perFollowUp),
      minimumBudget: committed + next
    }
  }
  if (committed + next <= budget.budget) return { kind: 'send' }
  return {
    kind: 'approve',
    firstUsd: next,
    perFollowUpUsd: perFollowUp,
    // Never below the send it quotes: after an overspend, or a first send far larger than the budget,
    // one more increment would leave the next dialog asking again for the same send.
    suggestedBudget: Math.max(
      budget.budget + suggestBudgetUsd(0, perFollowUp),
      suggestBudgetUsd(committed + next, perFollowUp)
    ),
    minimumBudget: committed + next
  }
}

/**
 * What this one send is quoted at — the gate's own `next`, and the figure the
 * phone relay discloses as `estimateUsd`, so the two cannot drift apart. `null`
 * when the figures cannot price it; `0` when it costs nothing; otherwise the
 * first-send price on a stretch's first send and the follow-up price after it.
 */
export function bookSendQuoteUsd(
  f: ModelFigures,
  promptTokens: number,
  selectionTokens: number,
  isFirstOfStretch: boolean
): number | null {
  if (!canPrice(f)) return null
  if (costsNothing(f)) return 0
  if (isFirstOfStretch) return firstSendUsd(f, promptTokens)
  return followUpUsd(f, selectionTokens, Math.max(0, promptTokens - selectionTokens))
}

/**
 * The gate and its one side effect, decided together against one budget: a
 * priced send that goes without asking, with nothing approved yet, is the
 * panel's free send, and the threshold becomes the budget in the same step. The
 * caller applies the returned budget to the state it gated against.
 */
export function admitBookSend(input: BookSendInput): { gate: BookGate; budget: BookBudget } {
  const gate = gateBookSend(input)
  const { budget } = input
  const takesFreeSend =
    gate.kind === 'send' &&
    !costsNothing(input.figures) &&
    budget.budget === 0 &&
    !budget.freeSendUsed
  return { gate, budget: takesFreeSend ? armFreeSend(budget, input.thresholdUsd) : budget }
}

/** The free send was taken: the threshold becomes the budget, once, for the panel's life. */
export function armFreeSend(b: BookBudget, thresholdUsd: number): BookBudget {
  return { ...b, budget: thresholdUsd, freeSendUsed: true }
}

/** An approved budget consumes the free send too, so re-entering can never re-arm unasked spending (AC16). */
export function approveBudget(b: BookBudget, newBudget: number): BookBudget {
  return { ...b, budget: newBudget, freeSendUsed: true }
}

/**
 * Books a finished request against the budget. Reported usage is exact; with
 * none, an accepted request is charged its estimated prompt plus the streamed
 * characters at ~4 per token, and flagged estimated (AC15). A request the
 * provider never accepted cost nothing.
 */
export function chargeBookRequest(
  budget: BookBudget,
  input: {
    figures: ModelFigures
    usage: AiUsage | null
    accepted: boolean
    estimatedPromptUsd: number
    streamedChars: number
  }
): BookBudget {
  const f = input.figures
  if (input.usage) return { ...budget, spent: budget.spent + usageUsd(f, input.usage) }
  if (!input.accepted) return budget
  const outputRate = f.outputPerMTok ?? f.inputPerMTok ?? 0
  const outputUsd = (Math.ceil(input.streamedChars / 4) * outputRate) / 1e6
  return { ...budget, spent: budget.spent + input.estimatedPromptUsd + outputUsd, estimated: true }
}

/**
 * The prompt half of a send's estimate — what an accepted request that never
 * reports usage is charged (D7): the selection at the cached price on a
 * follow-up, everything else at the input price.
 */
export function bookPromptUsd(
  f: ModelFigures,
  promptTokens: number,
  selectionTokens: number,
  isFirstOfStretch: boolean
): number {
  const input = f.inputPerMTok ?? 0
  const cached = f.cachedInputPerMTok ?? input
  if (isFirstOfStretch) return (promptTokens * input) / 1e6
  const selection = Math.min(selectionTokens, promptTokens)
  return (selection * cached + (promptTokens - selection) * input) / 1e6
}
