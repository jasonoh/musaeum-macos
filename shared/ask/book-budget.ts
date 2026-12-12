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
  | { kind: 'approve'; firstUsd: number; perFollowUpUsd: number; suggestedBudget: number }
  | { kind: 'too-large'; overBy: number }
  | { kind: 'no-figures' }

/**
 * Whether a book send may go, must be approved first, or cannot be priced or
 * fitted at all. A free send under the threshold goes without asking; the
 * caller then arms it with `armFreeSend` so a second one cannot.
 */
export function gateBookSend(input: {
  figures: ModelFigures
  budget: BookBudget
  promptTokens: number
  selectionTokens: number
  isFirstOfStretch: boolean
  thresholdUsd: number
}): BookGate {
  const { figures: f, budget, promptTokens, selectionTokens, thresholdUsd } = input
  if (!canPrice(f)) return { kind: 'no-figures' }
  const fit = fitsContext(f, promptTokens)
  if (!fit.fits) return { kind: 'too-large', overBy: fit.overBy }
  // A local model costs nothing, so there is nothing to approve. Free input with a priced output is not local.
  if (f.inputPerMTok === 0 && (f.outputPerMTok ?? 0) === 0) return { kind: 'send' }

  const first = firstSendUsd(f, promptTokens)
  const perFollowUp = followUpUsd(f, selectionTokens, Math.max(0, promptTokens - selectionTokens))
  const next = input.isFirstOfStretch ? first : perFollowUp

  if (budget.budget === 0 && !budget.freeSendUsed) {
    // Unrounded on purpose: the suggested budget rounds up to $0.25, so against the $0.10
    // default every non-zero cost would exceed the threshold and "ask only above $0.10" could never happen.
    const estimate = next + FOLLOW_UPS_IN_BUDGET * perFollowUp
    if (estimate <= thresholdUsd) return { kind: 'send' }
    return {
      kind: 'approve',
      firstUsd: next,
      perFollowUpUsd: perFollowUp,
      suggestedBudget: suggestBudgetUsd(next, perFollowUp)
    }
  }
  if (budget.spent + next <= budget.budget) return { kind: 'send' }
  return {
    kind: 'approve',
    firstUsd: next,
    perFollowUpUsd: perFollowUp,
    // Never below the send it quotes: after an overspend, or a first send far larger than the budget,
    // one more increment would leave the next dialog asking again for the same send.
    suggestedBudget: Math.max(
      budget.budget + suggestBudgetUsd(0, perFollowUp),
      suggestBudgetUsd(budget.spent + next, perFollowUp)
    )
  }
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
