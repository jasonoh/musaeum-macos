/**
 * How the book rung's figures read in the Ask panel (spec D5): a dollar amount
 * and a token count, in the app's voice. Presentation only, so they stay with
 * the renderer; the decisions they display live in `shared/ask/` (D9).
 */

/** `$0.56`; a non-zero amount under half a cent reads `$0.01`, so "about" never says nothing. */
export function usd(amount: number): string {
  return `$${amount > 0 && amount < 0.005 ? '0.01' : amount.toFixed(2)}`
}

/** `182k`; under a thousand the exact count. */
export function tokensShort(tokens: number): string {
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}k`
}
