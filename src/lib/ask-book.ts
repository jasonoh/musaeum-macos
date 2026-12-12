/**
 * The book rung's small decisions for the Ask panel, pure so vitest can hold
 * them (spec D3, D4, D5): which block a selection makes, what its prompt is
 * estimated at, and how a dollar figure reads.
 */
import type { ChatMessage } from '@shared/ai.types'
import type { ModelFigures } from '@shared/ai-figures.types'
import type { BookBlock } from '@ask/ask-context'
import { assembleBookText, readerChapter, type ChapterRow } from '@ask/book-chapters'
import { estimateTokens } from '@ask/book-cost'

/**
 * The block a selection sends. `positionLine` reads the reader's place now, so
 * the caller freezes the block at the stretch's first send (D4); the
 * no-spoilers line is earned by any selected row past the reader's chapter (D3).
 */
export function buildBookBlock(input: {
  rows: ChapterRow[]
  selected: readonly string[]
  texts: readonly string[]
  currentSection: number | null
  fraction: number | null
}): BookBlock {
  const { rows, texts, currentSection } = input
  const keys = new Set(input.selected)
  const text = assembleBookText(rows, keys, (i) => texts[i] ?? '')
  const here = readerChapter(rows, currentSection)
  const chosen = rows.filter((r) => keys.has(r.key))
  const pct = input.fraction == null ? null : Math.round(input.fraction * 100)
  const at = here ? ` at ${here.label}` : ''
  return {
    text,
    tokens: estimateTokens(text),
    chapterCount: chosen.length,
    whole: rows.length > 0 && chosen.length === rows.length,
    readerChapterLabel: here?.label ?? null,
    extendsPastReader: here !== null && chosen.some((r) => r.firstSection > here.lastSection),
    positionLine:
      pct === null
        ? `The reader is${at || ' somewhere'} in the book.`
        : `The reader is about ${pct}% through the book${at}.`
  }
}

/** Every message a request carries, estimated as the gate counts it (D6). */
export function promptTokensOf(messages: readonly ChatMessage[]): number {
  return estimateTokens(messages.map((m) => m.content).join('\n'))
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

/** `$0.56`; a non-zero amount under half a cent reads `$0.01`, so "about" never says nothing. */
export function usd(amount: number): string {
  return `$${amount > 0 && amount < 0.005 ? '0.01' : amount.toFixed(2)}`
}

/** `182k`; under a thousand the exact count. */
export function tokensShort(tokens: number): string {
  return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}k`
}
