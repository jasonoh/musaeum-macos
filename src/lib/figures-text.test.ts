import { describe, expect, it } from 'vitest'
import type { ModelFigures } from '@shared/ai-figures.types'
import { describeFigureSource } from './figures-text'

/** Noon local time, so a day's arithmetic is never a DST hour away from midnight. */
const NOW = new Date(2026, 11, 12, 12, 0, 0).getTime()
const daysAgo = (n: number, hour = 12) => new Date(2026, 11, 12 - n, hour, 0, 0).getTime()

const CATALOG: ModelFigures = {
  contextWindow: 1_000_000,
  inputPerMTok: 3,
  outputPerMTok: 15,
  cachedInputPerMTok: 0.3,
  source: 'catalog',
  catalogFetchedAt: daysAgo(0, 8),
  candidates: [],
  localHint: null,
  overridden: [],
  catalogFailed: false
}

describe('describeFigureSource', () => {
  it('names the catalog and how old it is, in calendar days', () => {
    expect(describeFigureSource(CATALOG, NOW)).toBe("OpenRouter's listed price, fetched today")
    // 23:30 yesterday is one calendar day back, though under a day of hours
    const lateYesterday = { ...CATALOG, catalogFetchedAt: daysAgo(1, 23) }
    expect(describeFigureSource(lateYesterday, NOW)).toBe(
      "OpenRouter's listed price, fetched yesterday"
    )
    const older = { ...CATALOG, catalogFetchedAt: daysAgo(3, 1) }
    expect(describeFigureSource(older, NOW)).toBe("OpenRouter's listed price, fetched 3 days ago")
  })

  it('names the fields the reader overrode on top of the catalog', () => {
    const f: ModelFigures = { ...CATALOG, source: 'manual', overridden: ['contextWindow'] }
    expect(describeFigureSource(f, NOW)).toBe(
      "OpenRouter's listed price, fetched today; context window yours"
    )
    const two: ModelFigures = {
      ...CATALOG,
      source: 'manual',
      overridden: ['inputPerMTok', 'cachedInputPerMTok']
    }
    expect(describeFigureSource(two, NOW)).toBe(
      "OpenRouter's listed price, fetched today; input price and cached price yours"
    )
  })

  it('says "your figures" when nothing came from the catalog', () => {
    const all: ModelFigures = {
      ...CATALOG,
      source: 'manual',
      overridden: ['contextWindow', 'inputPerMTok', 'outputPerMTok', 'cachedInputPerMTok']
    }
    expect(describeFigureSource(all, NOW)).toBe('your figures')
    // No catalog at all: the unset fields are null, not the catalog's
    const typed: ModelFigures = {
      ...CATALOG,
      source: 'manual',
      catalogFetchedAt: null,
      outputPerMTok: null,
      cachedInputPerMTok: null,
      overridden: ['contextWindow', 'inputPerMTok']
    }
    expect(describeFigureSource(typed, NOW)).toBe('your figures')
  })

  it('calls a local model free, and an empty one unpriced', () => {
    const local: ModelFigures = {
      ...CATALOG,
      contextWindow: null,
      inputPerMTok: 0,
      outputPerMTok: 0,
      cachedInputPerMTok: 0,
      source: 'local',
      catalogFetchedAt: null
    }
    expect(describeFigureSource(local, NOW)).toBe('free (local)')
    // A typed window makes the source `manual`; the zero prices are still the local server's
    const typedLocal: ModelFigures = {
      ...local,
      contextWindow: 32_768,
      source: 'manual',
      catalogFetchedAt: daysAgo(1),
      overridden: ['contextWindow']
    }
    expect(describeFigureSource(typedLocal, NOW)).toBe('free (local); context window yours')
    const none: ModelFigures = {
      ...CATALOG,
      contextWindow: null,
      inputPerMTok: null,
      outputPerMTok: null,
      cachedInputPerMTok: null,
      source: 'none'
    }
    expect(describeFigureSource(none, NOW)).toBe('No prices yet')
  })

  it('says when the refresh failed and an older copy is in use', () => {
    const stale = { ...CATALOG, catalogFetchedAt: daysAgo(2), catalogFailed: true }
    expect(describeFigureSource(stale, NOW)).toBe(
      "OpenRouter's listed price, fetched 2 days ago (couldn't refresh)"
    )
  })
})
