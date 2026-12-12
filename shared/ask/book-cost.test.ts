import { describe, expect, it } from 'vitest'
import type { ModelFigures } from '@shared/ai-figures.types'
import {
  bookCharCap,
  canPrice,
  costsNothing,
  estimateTokens,
  firstSendUsd,
  fitsContext,
  followUpUsd,
  suggestBudgetUsd,
  usageUsd
} from './book-cost'

const sonnet: ModelFigures = {
  contextWindow: 1_000_000,
  inputPerMTok: 3,
  outputPerMTok: 15,
  cachedInputPerMTok: 0.3,
  source: 'catalog',
  catalogFetchedAt: null,
  candidates: [],
  localHint: null,
  overridden: [],
  catalogFailed: false
}

describe('book cost', () => {
  it('counts Latin text at four characters a token', () =>
    expect(estimateTokens('abcdefgh')).toBe(2))
  it('counts each CJK character as a token', () => expect(estimateTokens('日本語の本')).toBe(5))
  it('rounds a remainder up', () => expect(estimateTokens('abcde')).toBe(2))
  it('prices a first send with the assumed answer', () => {
    expect(firstSendUsd(sonnet, 100_000)).toBeCloseTo(0.315, 6)
  })
  it('prices a follow-up with the selection at the cached price', () => {
    expect(followUpUsd(sonnet, 100_000, 2_000)).toBeCloseTo(0.051, 6)
  })
  it('prices the selection at full input price when no cached price is known', () => {
    expect(followUpUsd({ ...sonnet, cachedInputPerMTok: null }, 100_000, 0)).toBeCloseTo(0.315, 6)
  })
  it('prices output at the input price when no output price is known', () => {
    expect(firstSendUsd({ ...sonnet, outputPerMTok: null }, 100_000)).toBeCloseTo(0.303, 6)
  })
  it('suggests first send plus ten follow-ups, rounded up to a quarter', () =>
    expect(suggestBudgetUsd(0.56, 0.07)).toBe(1.5))
  it('does not bump an exact quarter to the next step', () => {
    expect(suggestBudgetUsd(0.25, 0)).toBe(0.25)
    // (0.029 + 10 × 0.0221) / 0.25 is 1.0000000000000002 in floating point
    expect(suggestBudgetUsd(0.029, 0.0221)).toBe(0.25)
  })
  it('suggests zero for a zero cost', () => expect(suggestBudgetUsd(0, 0)).toBe(0))
  it('gates with the safety factor and the answer reserve', () => {
    expect(fitsContext({ ...sonnet, contextWindow: 100_000 }, 87_185)).toEqual({
      fits: true,
      overBy: 0
    })
    expect(fitsContext({ ...sonnet, contextWindow: 100_000 }, 87_186)).toEqual({
      fits: false,
      overBy: 1
    })
  })
  it('never fits a model with no known window', () =>
    expect(fitsContext({ ...sonnet, contextWindow: null }, 1)).toEqual({ fits: false, overBy: 0 }))
  it('derives the book character cap from the window', () =>
    expect(bookCharCap(1_000_000)).toBe(4_400_000))
  it('prices reported usage with cached tokens split out', () => {
    expect(
      usageUsd(sonnet, { promptTokens: 100_000, cachedTokens: 10_000, completionTokens: 500 })
    ).toBeCloseTo(0.2805, 6)
  })
  it('can price only with a window and an input price', () => {
    expect(canPrice(sonnet)).toBe(true)
    expect(canPrice({ ...sonnet, inputPerMTok: null })).toBe(false)
    expect(canPrice({ ...sonnet, contextWindow: null })).toBe(false)
  })
})

describe('figures with undefined fields', () => {
  const blank = { ...sonnet } as Partial<ModelFigures> as ModelFigures
  delete (blank as Partial<ModelFigures>).inputPerMTok
  delete (blank as Partial<ModelFigures>).contextWindow
  it('cannot price what has no input price or window', () => expect(canPrice(blank)).toBe(false))
  it('does not fit an unknown window', () =>
    expect(fitsContext(blank, 10)).toEqual({ fits: false, overBy: 0 }))
})

describe('costsNothing — the one definition of free', () => {
  it('reads the prices: zero, or unset on a local endpoint', () => {
    const local = { ...sonnet, source: 'local' as const }
    expect(costsNothing({ ...local, inputPerMTok: 0, outputPerMTok: 0 })).toBe(true)
    expect(costsNothing({ ...local, inputPerMTok: null, outputPerMTok: null })).toBe(true)
    // A typed price on a local endpoint is a price
    expect(costsNothing(local)).toBe(false)
    expect(costsNothing({ ...local, inputPerMTok: 0, outputPerMTok: 2 })).toBe(false)
    // A free remote model is free; an unpriced one is not
    expect(costsNothing({ ...sonnet, inputPerMTok: 0, outputPerMTok: 0 })).toBe(true)
    expect(costsNothing({ ...sonnet, inputPerMTok: null, outputPerMTok: null })).toBe(false)
  })
})
