import { describe, expect, it } from 'vitest'
import type { ModelFigures } from '@shared/ai-figures.types'
import { DEFAULT_THRESHOLD_USD, suggestBudgetUsd } from './book-cost'
import {
  admitBookSend,
  approveBudget,
  armFreeSend,
  bookPromptUsd,
  bookSendQuoteUsd,
  chargeBookRequest,
  EMPTY_BOOK_BUDGET,
  gateBookSend,
  reservedUsd
} from './book-budget'

describe('the book budget', () => {
  const figures = (over: Partial<ModelFigures> = {}): ModelFigures => ({
    contextWindow: 1_000_000,
    inputPerMTok: 5,
    outputPerMTok: 10,
    cachedInputPerMTok: 0.1,
    source: 'catalog',
    catalogFetchedAt: null,
    candidates: [],
    localHint: null,
    overridden: [],
    catalogFailed: false,
    ...over
  })
  const gate = (over: Partial<Parameters<typeof gateBookSend>[0]> = {}) =>
    gateBookSend({
      figures: figures(),
      budget: EMPTY_BOOK_BUDGET,
      promptTokens: 110_000,
      selectionTokens: 100_000,
      isFirstOfStretch: true,
      thresholdUsd: 0.1,
      reservedUsd: 0,
      ...over
    })

  it('asks over the threshold, suggesting 1.5 for first 0.56 / follow-up 0.07', () => {
    // 110k prompt tokens at $5 + 1000 out at $10 = 0.56; follow-up 100k cached at 0.1 + 10k at 5 + out = 0.07
    expect(gate()).toEqual({
      kind: 'approve',
      firstUsd: expect.closeTo(0.56, 9),
      perFollowUpUsd: expect.closeTo(0.07, 9),
      suggestedBudget: 1.5,
      minimumBudget: expect.closeTo(0.56, 9)
    })
  })

  it('counts money in flight against the budget, and in the dialog’s minimum (D7)', () => {
    // The review's case: $1.25 allowed, $1.15 spent, a follow-up still streaming. Alone the
    // next follow-up fits; with the in-flight one's charge reserved it does not.
    const budget = { spent: 1.15, budget: 1.25, estimated: false, freeSendUsed: true }
    expect(gate({ budget, isFirstOfStretch: false }).kind).toBe('send')
    const g = gate({ budget, isFirstOfStretch: false, reservedUsd: 0.06 })
    expect(g).toMatchObject({
      kind: 'approve',
      minimumBudget: expect.closeTo(1.15 + 0.06 + 0.07, 9)
    })
  })

  it('counts money in flight against the threshold too', () => {
    // A cheap first send: 0.006 + 10 × 0.00159 ≈ 0.022 fits $0.10 alone, not with $0.08 in flight.
    const cheap = {
      figures: figures({ outputPerMTok: 1 }),
      promptTokens: 1000,
      selectionTokens: 900,
      thresholdUsd: DEFAULT_THRESHOLD_USD
    }
    expect(gate(cheap)).toEqual({ kind: 'send' })
    expect(gate({ ...cheap, reservedUsd: 0.07 }).kind).toBe('send')
    expect(gate({ ...cheap, reservedUsd: 0.08 }).kind).toBe('approve')
  })

  it('reserves what each request in flight would be charged if it ended now', () => {
    const f = figures()
    // 0.5 prompt + 101 streamed tokens at $10/M, plus 0.25 with nothing streamed yet
    expect(
      reservedUsd([
        { figures: f, estimatedPromptUsd: 0.5, streamedChars: 401 },
        { figures: f, estimatedPromptUsd: 0.25, streamedChars: 0 }
      ])
    ).toBeCloseTo(0.75 + 0.00101, 9)
    expect(reservedUsd([])).toBe(0)
  })

  it('arms the free send in the same step it grants it, and only then', () => {
    const cheap = {
      figures: figures({ outputPerMTok: 1 }),
      budget: EMPTY_BOOK_BUDGET,
      reservedUsd: 0,
      promptTokens: 1000,
      selectionTokens: 900,
      isFirstOfStretch: true,
      thresholdUsd: DEFAULT_THRESHOLD_USD
    }
    expect(admitBookSend(cheap)).toEqual({
      gate: { kind: 'send' },
      budget: { spent: 0, budget: 0.1, estimated: false, freeSendUsed: true }
    })
    // A send that costs nothing takes no free send; one that must ask leaves the budget alone
    const local = figures({ inputPerMTok: 0, outputPerMTok: 0, source: 'local' })
    expect(admitBookSend({ ...cheap, figures: local }).budget).toBe(EMPTY_BOOK_BUDGET)
    expect(admitBookSend({ ...cheap, promptTokens: 110_000 }).budget).toBe(EMPTY_BOOK_BUDGET)
  })

  it('sends a cheap first send free, and never a second free one (AC16)', () => {
    const cheap = {
      figures: figures({ outputPerMTok: 1 }),
      promptTokens: 1000,
      selectionTokens: 900,
      thresholdUsd: DEFAULT_THRESHOLD_USD
    }
    expect(gate(cheap)).toEqual({ kind: 'send' })
    const armed = armFreeSend(EMPTY_BOOK_BUDGET, DEFAULT_THRESHOLD_USD)
    expect(armed).toEqual({ spent: 0, budget: 0.1, estimated: false, freeSendUsed: true })
    // A second stretch's first send costing more than threshold - spent asks.
    expect(gate({ ...cheap, budget: { ...armed, spent: 0.098 } }).kind).toBe('approve')
    // A used free send with no budget never re-arms.
    expect(gate({ ...cheap, budget: { ...EMPTY_BOOK_BUDGET, freeSendUsed: true } }).kind).toBe(
      'approve'
    )
  })

  it('compares the unrounded estimate to the threshold: exactly $0.10 sends, just over asks', () => {
    // Free output and a fully-cached selection: first = P / 1e6, follow-up = 0, so the estimate is P / 1e6.
    const free = figures({ inputPerMTok: 1, outputPerMTok: 0, cachedInputPerMTok: 0 })
    const at = (p: number) =>
      gate({
        figures: free,
        promptTokens: p,
        selectionTokens: p,
        thresholdUsd: DEFAULT_THRESHOLD_USD
      })
    expect(at(100_000)).toEqual({ kind: 'send' })
    expect(at(100_001).kind).toBe('approve')
  })

  it('asks again past the budget with budget plus the follow-up increment', () => {
    const budget = { spent: 1.45, budget: 1.5, estimated: false, freeSendUsed: true }
    const g = gate({ budget, isFirstOfStretch: false })
    const per = 0.07
    expect(g).toMatchObject({ kind: 'approve', suggestedBudget: 1.5 + suggestBudgetUsd(0, per) })
    // Where the budget is not on a $0.25 step, the increment is what wins: 1.51 + 0.75, not
    // spent-plus-send rounded (1.45 + 0.07 + 0.70 → 2.25). The case above cannot tell them apart.
    expect(gate({ budget: { ...budget, budget: 1.51 }, isFirstOfStretch: false })).toMatchObject({
      kind: 'approve',
      suggestedBudget: expect.closeTo(2.26, 9)
    })
    expect(gate({ budget: { ...budget, spent: 1.0 }, isFirstOfStretch: false })).toEqual({
      kind: 'send'
    })
  })

  it('suggests a budget that covers the send it quotes, in one dialog', () => {
    // 800k-token selection: first ~4.015, follow-up ~0.095, after the free send (budget 0.1, spent 0.05).
    const budget = { spent: 0.05, budget: 0.1, estimated: false, freeSendUsed: true }
    const g = gate({ budget, promptTokens: 801_000, selectionTokens: 800_000 })
    expect(g).toMatchObject({ kind: 'approve', suggestedBudget: 5.25 })
    if (g.kind === 'approve') expect(g.suggestedBudget).toBeGreaterThanOrEqual(0.05 + g.firstUsd)
  })

  it('suggests past an overspend, never below spent plus the send', () => {
    const budget = { spent: 3, budget: 1, estimated: false, freeSendUsed: true }
    const g = gate({ budget, isFirstOfStretch: false })
    expect(g).toMatchObject({ kind: 'approve', suggestedBudget: 4 })
  })

  it('clamps a selection larger than the prompt, so it cannot price negative', () => {
    // Unclamped, the "other" tokens go negative and the follow-up prices below zero.
    expect(gate({ promptTokens: 110_000, selectionTokens: 200_000 }).kind).toBe('approve')
  })

  it('does not treat free input with a priced output as local', () => {
    const budget = { spent: 9, budget: 1, estimated: false, freeSendUsed: true }
    expect(gate({ figures: figures({ inputPerMTok: 0, outputPerMTok: 10 }), budget }).kind).toBe(
      'approve'
    )
  })

  it('never asks for a local model, even past the budget', () => {
    const budget = { spent: 9, budget: 1, estimated: false, freeSendUsed: true }
    expect(gate({ figures: figures({ inputPerMTok: 0, outputPerMTok: 0 }), budget })).toEqual({
      kind: 'send'
    })
  })

  it('reports no figures when the window is unknown', () => {
    expect(gate({ figures: figures({ contextWindow: null }) })).toEqual({ kind: 'no-figures' })
  })

  it('reports too-large with how far over', () => {
    const g = gate({ figures: figures({ contextWindow: 100_000 }) })
    expect(g.kind).toBe('too-large')
    expect(g).toMatchObject({ overBy: Math.ceil(110_000 * 1.1 + 4096 - 100_000) })
  })

  it('approveBudget consumes the free send', () => {
    expect(approveBudget(EMPTY_BOOK_BUDGET, 1.5)).toEqual({
      spent: 0,
      budget: 1.5,
      estimated: false,
      freeSendUsed: true
    })
  })

  describe('chargeBookRequest (AC15)', () => {
    const base = { spent: 0.2, budget: 1, estimated: false, freeSendUsed: true }
    it('charges reported usage exactly', () => {
      const out = chargeBookRequest(base, {
        figures: figures(),
        usage: { promptTokens: 100_000, completionTokens: 500, cachedTokens: 0 },
        accepted: true,
        estimatedPromptUsd: 9,
        streamedChars: 9999
      })
      expect(out.spent).toBeCloseTo(0.2 + 0.505, 9)
      expect(out.estimated).toBe(false)
    })
    it('estimates when accepted with no usage, and marks it', () => {
      const out = chargeBookRequest(base, {
        figures: figures(),
        usage: null,
        accepted: true,
        estimatedPromptUsd: 0.5,
        streamedChars: 401
      })
      // 101 tokens at $10/MTok
      expect(out.spent).toBeCloseTo(0.2 + 0.5 + 0.00101, 9)
      expect(out.estimated).toBe(true)
    })
    it('charges nothing when the request was not accepted', () => {
      expect(
        chargeBookRequest(base, {
          figures: figures(),
          usage: null,
          accepted: false,
          estimatedPromptUsd: 0.5,
          streamedChars: 400
        })
      ).toEqual(base)
    })
  })
})

describe('bookPromptUsd', () => {
  const F = { inputPerMTok: 3, cachedInputPerMTok: 0.3 } as ModelFigures

  it('prices a follow-up’s selection at the cached rate and the first send at the full one', () => {
    expect(bookPromptUsd(F, 1_000_000, 900_000, true)).toBeCloseTo(3)
    // 900k cached at $0.30/M + 100k at $3/M
    expect(bookPromptUsd(F, 1_000_000, 900_000, false)).toBeCloseTo(0.27 + 0.3)
  })
})

describe('bookSendQuoteUsd', () => {
  const f = (over: Partial<ModelFigures> = {}): ModelFigures => ({
    contextWindow: 128_000,
    inputPerMTok: 2.5,
    outputPerMTok: 10,
    cachedInputPerMTok: 1.25,
    source: 'catalog',
    catalogFetchedAt: null,
    candidates: [],
    localHint: null,
    overridden: [],
    catalogFailed: false,
    ...over
  })

  it('quotes the first send, a follow-up, a free model and an unpriceable one', () => {
    // First: 10,000 prompt at $2.50 + 1,000 output at $10 = $0.035
    expect(bookSendQuoteUsd(f(), 10_000, 8_000, true)).toBeCloseTo(0.035, 12)
    // Follow-up: 8,000 cached at $1.25 + 2,000 at $2.50 + 1,000 output at $10 = $0.025
    expect(bookSendQuoteUsd(f(), 10_000, 8_000, false)).toBeCloseTo(0.025, 12)
    expect(bookSendQuoteUsd(f({ inputPerMTok: 0, outputPerMTok: 0 }), 10_000, 8_000, true)).toBe(0)
    expect(bookSendQuoteUsd(f({ contextWindow: null }), 10_000, 8_000, true)).toBeNull()
  })
})
