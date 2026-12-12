/**
 * How the book rung's figures read in the Ask panel (spec D5): a dollar amount,
 * a token count and the picker's cost line, in the app's voice. Presentation
 * only, so they stay with the renderer; the decisions they display live in
 * `shared/ask/` (D9).
 */
import type { ModelFigures } from '@shared/ai-figures.types'
import { costsNothing, firstSendUsd, followUpUsd } from '@ask/book-cost'
import { describeFigureSource } from '@ask/figures-text'

/** `$0.56`; a non-zero amount under half a cent reads `$0.01`, so "about" never says nothing. */
export function usd(amount: number): string {
  return `$${amount > 0 && amount < 0.005 ? '0.01' : amount.toFixed(2)}`
}

/** `182k`; under a thousand the exact count. */
export function tokensShort(tokens: number): string {
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}k`
}

/**
 * The picker's footer: `~182k tokens · about $0.56 to send, then about $0.07
 * per follow-up (OpenRouter's listed price)`. Dollars are left out only when
 * the send costs nothing by the gate's own rule (`costsNothing`), so a cost the
 * gate charges is never one the footer hid (D5).
 */
export function bookCostLine(
  figures: ModelFigures,
  selectionTokens: number,
  promptTokens: number,
  now: number
): string {
  const tokens = `~${tokensShort(selectionTokens)} tokens`
  const source = describeFigureSource(figures, now)
  if (costsNothing(figures)) return `${tokens} · ${source}`
  const first = firstSendUsd(figures, promptTokens)
  const per = followUpUsd(figures, selectionTokens, Math.max(0, promptTokens - selectionTokens))
  return `${tokens} · about ${usd(first)} to send, then about ${usd(per)} per follow-up (${source})`
}
