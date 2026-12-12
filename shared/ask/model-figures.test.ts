import { describe, expect, it } from 'vitest'
import type { CatalogEntry } from '@shared/ai-figures.types'
import {
  baseModelId,
  matchCatalogModel,
  normalizeCatalogEntry,
  normalizeModelId,
  parseCatalog,
  resolveFigures
} from './model-figures'

const cat = (id: string): CatalogEntry => ({
  id,
  contextWindow: 400000,
  inputPerMTok: 1.25,
  outputPerMTok: 10,
  cachedInputPerMTok: 0.125
})

describe('parseCatalog', () => {
  it('parses per-token dollar strings into per-million figures', () => {
    const [e] = parseCatalog({
      data: [
        {
          id: 'openai/gpt-5',
          context_length: 400000,
          pricing: { prompt: '0.00000125', completion: '0.00001', input_cache_read: '0.000000125' }
        }
      ]
    })
    expect(e).toEqual({
      id: 'openai/gpt-5',
      contextWindow: 400000,
      inputPerMTok: 1.25,
      outputPerMTok: 10,
      cachedInputPerMTok: 0.125
    })
  })

  it('skips malformed rows and never throws', () => {
    expect(parseCatalog('nope')).toEqual([])
    expect(parseCatalog({ data: [{ id: 3 }, null, { id: 'x/y' }] })).toEqual([
      {
        id: 'x/y',
        contextWindow: null,
        inputPerMTok: null,
        outputPerMTok: null,
        cachedInputPerMTok: null
      }
    ])
  })

  it('reads a blank price string as unknown, not free', () => {
    const [e] = parseCatalog({ data: [{ id: 'a/b', pricing: { prompt: '  ', completion: '' } }] })
    expect(e?.inputPerMTok).toBeNull()
    expect(e?.outputPerMTok).toBeNull()
  })

  it("reads OpenRouter's negative variable-price marker as unknown", () => {
    const [e] = parseCatalog({ data: [{ id: 'a/b', pricing: { prompt: '-1', completion: '0' } }] })
    expect(e?.inputPerMTok).toBeNull()
    expect(e?.outputPerMTok).toBe(0)
  })
})

describe('normalizeCatalogEntry', () => {
  it('keeps an object with a string id and nulls figures that are not finite numbers >= 0', () => {
    expect(normalizeCatalogEntry(null)).toBeNull()
    expect(normalizeCatalogEntry({ id: 3 })).toBeNull()
    expect(
      normalizeCatalogEntry({ id: 'c/d', inputPerMTok: 'x', outputPerMTok: -1, contextWindow: 0 })
    ).toEqual({
      id: 'c/d',
      contextWindow: null,
      inputPerMTok: null,
      outputPerMTok: null,
      cachedInputPerMTok: null
    })
    expect(normalizeCatalogEntry({ id: 'a/b', inputPerMTok: 0 })?.inputPerMTok).toBe(0)
  })
})

describe('normalizeModelId', () => {
  it('normalizes prefix, case, dots and a trailing date', () => {
    expect(normalizeModelId('anthropic/Claude-Sonnet-4.5')).toBe('claude-sonnet-4-5')
    expect(normalizeModelId('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5')
    expect(normalizeModelId('gpt-4o-2024-08-06')).toBe('gpt-4o')
  })
})

describe('baseModelId', () => {
  it('keeps a trailing date', () => {
    expect(baseModelId('openai/GPT-4o-2024-08-06')).toBe('gpt-4o-2024-08-06')
    expect(baseModelId('anthropic/Claude-Sonnet-4.5')).toBe('claude-sonnet-4-5')
  })
})

describe('matchCatalogModel', () => {
  const gpt4o = [
    cat('openai/gpt-4o'),
    cat('openai/gpt-4o-2024-08-06'),
    cat('openai/gpt-4o-2024-11-20')
  ]

  it('an undated id takes the undated row over its dated siblings', () => {
    expect(matchCatalogModel('gpt-4o', gpt4o, false)).toEqual({
      entry: cat('openai/gpt-4o'),
      candidates: []
    })
  })

  it('a dated id takes its own dated row', () => {
    expect(matchCatalogModel('gpt-4o-2024-08-06', gpt4o, false).entry?.id).toBe(
      'openai/gpt-4o-2024-08-06'
    )
  })

  it('a dated id with no row of its own refuses several date-stage matches', () => {
    const entries = [cat('openai/gpt-4o'), cat('openai/gpt-4o-2024-08-06')]
    expect(matchCatalogModel('gpt-4o-2024-05-13', entries, false)).toEqual({
      entry: null,
      candidates: ['openai/gpt-4o', 'openai/gpt-4o-2024-08-06']
    })
  })

  it('matches exactly one entry, ignoring a sibling with a longer name', () => {
    const entries = [cat('anthropic/claude-sonnet-4.5'), cat('anthropic/claude-sonnet-4.5-haiku')]
    expect(matchCatalogModel('claude-sonnet-4-5-20250929', entries, false).entry?.id).toBe(
      'anthropic/claude-sonnet-4.5'
    )
  })

  it('refuses to guess between several matches and lists them', () => {
    const r = matchCatalogModel('gpt-5', [cat('openai/gpt-5'), cat('azure/gpt-5')], false)
    expect(r).toEqual({ entry: null, candidates: ['openai/gpt-5', 'azure/gpt-5'] })
  })

  it('a tie at the exact stage lists only the exact candidates', () => {
    const entries = [cat('openai/gpt-5'), cat('azure/gpt-5'), cat('openai/gpt-5-2025-08-07')]
    expect(matchCatalogModel('gpt-5', entries, false)).toEqual({
      entry: null,
      candidates: ['openai/gpt-5', 'azure/gpt-5']
    })
  })

  it('uses the id verbatim on OpenRouter', () => {
    expect(
      matchCatalogModel('openai/gpt-5', [cat('openai/gpt-5'), cat('azure/gpt-5')], true).entry?.id
    ).toBe('openai/gpt-5')
  })
})

describe('resolveFigures', () => {
  const base = {
    modelId: 'openai/gpt-5',
    isLocal: false,
    endpointIsOpenRouter: true,
    override: null,
    catalog: { entries: [cat('openai/gpt-5')], fetchedAt: 1000 },
    localHint: null
  }
  const local = { ...base, isLocal: true, endpointIsOpenRouter: false, catalog: null }

  it('takes catalog figures and stamps the fetch time', () => {
    expect(resolveFigures(base)).toMatchObject({
      contextWindow: 400000,
      inputPerMTok: 1.25,
      source: 'catalog',
      catalogFetchedAt: 1000,
      candidates: []
    })
  })

  it('lets a manual override win over the catalog, field by field', () => {
    const r = resolveFigures({ ...base, override: { contextWindow: 200000 } })
    expect(r.contextWindow).toBe(200000)
    expect(r.inputPerMTok).toBe(1.25)
    expect(r.source).toBe('manual')
  })

  it('prices a local endpoint at zero and takes its window only from the override', () => {
    expect(resolveFigures({ ...local, override: null, localHint: 131072 })).toMatchObject({
      contextWindow: null,
      inputPerMTok: 0,
      outputPerMTok: 0,
      cachedInputPerMTok: 0,
      source: 'local',
      localHint: 131072
    })
  })

  it('takes a local endpoint window from the override and keeps prices at zero', () => {
    // The source stays `local`: the endpoint is what makes it free, and a free
    // remote model with an override must not be mistaken for one
    expect(resolveFigures({ ...local, override: { contextWindow: 32768 } })).toMatchObject({
      contextWindow: 32768,
      inputPerMTok: 0,
      source: 'local',
      overridden: ['contextWindow']
    })
  })

  it('lists the overridden fields in order and none when nothing is typed', () => {
    expect(resolveFigures(base).overridden).toEqual([])
    expect(
      resolveFigures({ ...base, override: { outputPerMTok: 1, contextWindow: 5 } })
    ).toMatchObject({
      overridden: ['contextWindow', 'outputPerMTok'],
      catalogFailed: false
    })
  })

  it('falls to none when nothing matches', () => {
    const r = resolveFigures({
      ...base,
      modelId: 'zzz/unknown',
      catalog: { entries: [], fetchedAt: 5 }
    })
    expect(r).toMatchObject({
      contextWindow: null,
      inputPerMTok: null,
      outputPerMTok: null,
      cachedInputPerMTok: null,
      source: 'none',
      candidates: [],
      catalogFetchedAt: 5
    })
    expect(resolveFigures({ ...base, catalog: null }).catalogFetchedAt).toBeNull()
  })
})
