/**
 * Book cost — what sending a book's text to a model costs, and whether it fits
 * (`docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` D2).
 *
 * Pure on purpose: the main process enforces the gate and the budget, the
 * renderer shows the same numbers, and both call these functions. No I/O.
 * Prices are dollars per million tokens (`ModelFigures`).
 */
import type { ChatMessage } from '@shared/ai.types'
import type { ModelFigures } from '@shared/ai-figures.types'

/** An answer is assumed to run about this long when a send is priced ahead of time. */
export const ASSUMED_OUTPUT_TOKENS = 1000
/** The character estimate is rough; the gate leaves 10% headroom rather than trust it. */
export const CONTEXT_SAFETY = 1.1
/** Room the model keeps for its reply, subtracted from the window by the gate. */
export const ANSWER_RESERVE = 4096
export const FOLLOW_UPS_IN_BUDGET = 10
export const BUDGET_STEP_USD = 0.25
/** Characters of book text one token of window can hold, at most; caps what is extracted. */
export const BOOK_CHARS_PER_TOKEN_CAP = 4.4
export const DEFAULT_THRESHOLD_USD = 0.1

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu

/** Non-CJK characters at four a token; each CJK character is a token of its own (they run about one each). */
export function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0
  const others = text.replace(CJK, '').length
  return Math.ceil(others / 4) + cjk
}

/** A missing input price prices as 0: callers check `canPrice` first. */
function rates(f: ModelFigures): { input: number; output: number; cached: number } {
  const input = f.inputPerMTok ?? 0
  return {
    input,
    output: f.outputPerMTok ?? input,
    cached: f.cachedInputPerMTok ?? input
  }
}

const M = 1_000_000

export function firstSendUsd(f: ModelFigures, promptTokens: number): number {
  const r = rates(f)
  return (promptTokens * r.input + ASSUMED_OUTPUT_TOKENS * r.output) / M
}

/** The selection is the book already sent, so it reads from the provider's cache when a cached price is known. */
export function followUpUsd(
  f: ModelFigures,
  selectionTokens: number,
  otherPromptTokens: number
): number {
  const r = rates(f)
  return (
    (selectionTokens * r.cached + otherPromptTokens * r.input + ASSUMED_OUTPUT_TOKENS * r.output) /
    M
  )
}

/** Rounded at 1e-9 before the ceil so float noise cannot bump an exact quarter up a step. */
export function suggestBudgetUsd(first: number, perFollowUp: number): number {
  const steps = (first + FOLLOW_UPS_IN_BUDGET * perFollowUp) / BUDGET_STEP_USD
  return Math.ceil(Number(steps.toFixed(9))) * BUDGET_STEP_USD
}

export function fitsContext(
  f: ModelFigures,
  promptTokens: number
): { fits: boolean; overBy: number } {
  if (f.contextWindow == null) return { fits: false, overBy: 0 }
  const need = promptTokens * CONTEXT_SAFETY + ANSWER_RESERVE
  if (need <= f.contextWindow) return { fits: true, overBy: 0 }
  return { fits: false, overBy: Math.ceil(need - f.contextWindow) }
}

export function bookCharCap(contextWindow: number): number {
  return Math.floor(contextWindow * BOOK_CHARS_PER_TOKEN_CAP)
}

/** Actual spend from a reply's reported usage; `promptTokens` includes the cached ones. */
export function usageUsd(
  f: ModelFigures,
  usage: { promptTokens: number; completionTokens: number; cachedTokens: number }
): number {
  const r = rates(f)
  const uncached = Math.max(0, usage.promptTokens - usage.cachedTokens)
  return (
    (uncached * r.input + usage.cachedTokens * r.cached + usage.completionTokens * r.output) / M
  )
}

/**
 * The one definition of free: both prices zero, or unset on a local endpoint.
 * Read off the prices, not the source, because a typed price follows its model
 * id to a loopback endpoint (or a local proxy fronts a paid API), and a cost
 * the gate charges must be one the picker shows (D5, "shown, never hidden").
 */
export function costsNothing(f: ModelFigures): boolean {
  const zero = (v: number | null) => v === 0 || (v === null && f.source === 'local')
  return zero(f.inputPerMTok) && zero(f.outputPerMTok)
}

export function canPrice(f: ModelFigures): boolean {
  return f.contextWindow != null && f.inputPerMTok != null
}

/** Every message a request carries, estimated as the gate counts it (D6). */
export function promptTokensOf(messages: readonly ChatMessage[]): number {
  return estimateTokens(messages.map((m) => m.content).join('\n'))
}
