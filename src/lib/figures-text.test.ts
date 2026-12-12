import { describe, expect, it } from 'vitest'
import type { ModelFigures } from '@shared/ai-figures.types'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describeFigureSource, isLocalFigures } from './figures-text'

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

  it('reads the catalog off the prices it left alone, not the window', () => {
    // Every price typed: the catalog supplied only the window, so the prices are not its listing
    const prices: ModelFigures = {
      ...CATALOG,
      source: 'manual',
      overridden: ['inputPerMTok', 'outputPerMTok', 'cachedInputPerMTok']
    }
    expect(describeFigureSource(prices, NOW)).toBe('your figures')
  })

  it('never calls a free remote model local because its prices are zero', () => {
    const free: ModelFigures = {
      ...CATALOG,
      inputPerMTok: 0,
      outputPerMTok: 0,
      cachedInputPerMTok: 0,
      source: 'manual',
      overridden: ['contextWindow']
    }
    expect(describeFigureSource(free, NOW)).toBe(
      "OpenRouter's listed price, fetched today; context window yours"
    )
    expect(isLocalFigures(free)).toBe(false)
  })

  it('has a short form for Settings that names the catalog without the price claim', () => {
    expect(describeFigureSource(CATALOG, NOW, { short: true })).toBe('OpenRouter, fetched today')
    const over: ModelFigures = { ...CATALOG, source: 'manual', overridden: ['contextWindow'] }
    expect(describeFigureSource(over, NOW, { short: true })).toBe(
      'OpenRouter, fetched today; context window yours'
    )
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
    // A typed window keeps the source `local`: the endpoint, not the prices, is what makes it free
    const typedLocal: ModelFigures = {
      ...local,
      contextWindow: 32_768,
      catalogFetchedAt: daysAgo(1),
      overridden: ['contextWindow']
    }
    expect(describeFigureSource(typedLocal, NOW)).toBe('free (local); context window yours')
    expect(isLocalFigures(typedLocal)).toBe(true)
    // A typed price of zero is still free: the rule is the prices, not whether one was typed
    const zeroTyped: ModelFigures = { ...typedLocal, overridden: ['contextWindow', 'inputPerMTok'] }
    expect(describeFigureSource(zeroTyped, NOW)).toBe(
      'free (local); context window and input price yours'
    )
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

describe('the picker decides free by the gate’s rule, and local by the source', () => {
  it('reads isLocalFigures only for the Ollama hint, never an all-zero price test', () => {
    // No DOM harness for the picker: the wiring is decided by reading the file.
    // The footer and the manual fields follow `costsNothing`, the gate's own rule, so a
    // local endpoint with a typed price shows its price; only the local server's hint is local.
    const picker = readFileSync(
      join(process.cwd(), 'src', 'components', 'reader', 'AskBookPicker.tsx'),
      'utf8'
    )
    expect(picker.split('isLocalFigures(figures)').length - 1).toBe(1)
    expect(picker).toContain('costsNothing(figures)')
    expect(picker).not.toMatch(/inputPerMTok === 0/)
  })
})
