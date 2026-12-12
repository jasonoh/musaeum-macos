import { describe, expect, it } from 'vitest'
import type { ModelFigures } from '@shared/ai-figures.types'
import { EMPTY_BOOK_BUDGET, gateBookSend } from '@ask/book-budget'
import { bookCostLine, usd } from './ask-book'

describe('usd', () => {
  it('never shows a real cost as nothing', () => {
    expect(usd(0.561)).toBe('$0.56')
    expect(usd(0.001)).toBe('$0.01')
    expect(usd(0)).toBe('$0.00')
  })
})

describe('bookCostLine — the picker’s footer (D5)', () => {
  const NOW = new Date(2026, 11, 12, 12, 0, 0).getTime()
  const local: ModelFigures = {
    contextWindow: 32_768,
    inputPerMTok: 0,
    outputPerMTok: 0,
    cachedInputPerMTok: 0,
    source: 'local',
    catalogFetchedAt: null,
    candidates: [],
    localHint: null,
    overridden: ['contextWindow'],
    catalogFailed: false
  }
  /** A cloud model's override, followed by its id to a loopback endpoint (or a local proxy). */
  const typed: ModelFigures = {
    ...local,
    inputPerMTok: 3,
    outputPerMTok: 15,
    cachedInputPerMTok: null,
    overridden: ['contextWindow', 'inputPerMTok', 'outputPerMTok']
  }

  it('shows no dollars only for a send that costs nothing', () => {
    expect(bookCostLine(local, 2000, 2100, NOW)).toBe(
      '~2k tokens · free (local); context window yours'
    )
  })

  it('shows a local endpoint’s typed price, sourced as the reader’s', () => {
    // 2,100 in at $3/M + 1,000 out at $15/M; the follow-up with no cached price at the input price
    expect(bookCostLine(typed, 2000, 2100, NOW)).toBe(
      '~2k tokens · about $0.02 to send, then about $0.02 per follow-up (your figures)'
    )
  })

  it('agrees with the gate: the footer shows a cost exactly when the gate prices one', () => {
    const gate = (f: ModelFigures) =>
      gateBookSend({
        figures: f,
        budget: { ...EMPTY_BOOK_BUDGET, freeSendUsed: true, budget: 0.001 },
        reservedUsd: 0,
        promptTokens: 2100,
        selectionTokens: 2000,
        isFirstOfStretch: true,
        thresholdUsd: 0.1
      })
    // Past a tiny budget a priced send asks; a free one never does
    expect(bookCostLine(typed, 2000, 2100, NOW)).toContain('$')
    expect(gate(typed).kind).toBe('approve')
    expect(bookCostLine(local, 2000, 2100, NOW)).not.toContain('$')
    expect(gate(local).kind).toBe('send')
  })
})
