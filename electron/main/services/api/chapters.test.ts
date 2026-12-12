import type { ModelFigures } from '@shared/ai-figures.types'
import { estimateTokens } from '@ask/book-cost'
import { describe, expect, it } from 'vitest'
import { chaptersPayload } from './chapters'

const NOW = Date.parse('2026-12-12T12:00:00Z')

const sections = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    href: `OEBPS/c${i + 1}.xhtml`,
    text: `Text of document ${i + 1}. `.repeat(20)
  }))

const CATALOG: ModelFigures = {
  contextWindow: 128000,
  inputPerMTok: 2.5,
  outputPerMTok: 10,
  cachedInputPerMTok: 1.25,
  source: 'catalog',
  catalogFetchedAt: NOW,
  candidates: [],
  localHint: null,
  overridden: [],
  catalogFailed: false
}

const build = (over: Partial<Parameters<typeof chaptersPayload>[0]> = {}) =>
  chaptersPayload({
    sections: { sections: sections(3), toc: [] },
    model: 'gpt-x',
    figures: CATALOG,
    isLocal: false,
    thresholdUsd: 0.5,
    now: NOW,
    ...over
  })

describe('the chapters payload (phone book rung, P2)', () => {
  it('builds rows from the TOC, with Front matter before the first entry', () => {
    const p = build({
      sections: {
        sections: sections(4),
        toc: [
          { label: 'One', href: 'OEBPS/c2.xhtml', depth: 0 },
          { label: 'Two', href: 'OEBPS/c4.xhtml', depth: 0 }
        ]
      }
    })
    expect(p.chapters.map((c) => [c.key, c.label, c.href])).toEqual([
      ['s0', 'Front matter', 'OEBPS/c1.xhtml'],
      ['s1', 'One', 'OEBPS/c2.xhtml'],
      ['s3', 'Two', 'OEBPS/c4.xhtml']
    ])
  })

  it('resolves a TOC entry with a #fragment to its document', () => {
    const p = build({
      sections: {
        sections: sections(2),
        toc: [
          { label: 'A', href: 'OEBPS/c1.xhtml', depth: 0 },
          { label: 'B', href: 'OEBPS/c2.xhtml#part-2', depth: 0 }
        ]
      }
    })
    expect(p.chapters.map((c) => c.label)).toEqual(['A', 'B'])
    expect(p.chapters[1]!.href).toBe('OEBPS/c2.xhtml')
  })

  it('skips an entry naming a document the spine does not hold', () => {
    const p = build({
      sections: {
        sections: sections(2),
        toc: [
          { label: 'Ghost', href: 'OEBPS/nowhere.xhtml', depth: 0 },
          { label: 'B', href: 'OEBPS/c2.xhtml', depth: 0 }
        ]
      }
    })
    expect(p.chapters.map((c) => c.label)).toEqual(['Front matter', 'B'])
  })

  it('gives a book with no TOC one Section N row per document', () => {
    const p = build()
    expect(p.chapters.map((c) => c.label)).toEqual(['Section 1', 'Section 2', 'Section 3'])
  })

  it("counts a row's tokens over its assembled text", () => {
    const secs = sections(2)
    const p = build({ sections: { sections: secs, toc: [] } })
    const first = `## Section 1\n\n${secs[0]!.text.replace(/\s+/g, ' ').trim()}`
    expect(p.chapters[0]!.tokens).toBe(estimateTokens(first))
    expect(p.chapters[0]!.tokens).toBeGreaterThan(0)
  })

  it('carries null figures and priceSource with no model', () => {
    // figures are handed over anyway: a model-less answer must not carry them
    const p = build({ model: null, figures: CATALOG })
    expect(p.model).toBeNull()
    expect(p.figures).toBeNull()
    expect(p.priceSource).toBeNull()
  })

  it("carries null figures and priceSource for source 'none'", () => {
    const none: ModelFigures = {
      ...CATALOG,
      contextWindow: null,
      inputPerMTok: null,
      outputPerMTok: null,
      cachedInputPerMTok: null,
      source: 'none'
    }
    const p = build({ figures: none })
    expect(p.model).toBe('gpt-x')
    expect(p.figures).toBeNull()
    expect(p.priceSource).toBeNull()
  })

  it('carries a null contextWindow for a local endpoint with none typed', () => {
    const local: ModelFigures = {
      ...CATALOG,
      contextWindow: null,
      inputPerMTok: 0,
      outputPerMTok: 0,
      cachedInputPerMTok: 0,
      source: 'local',
      catalogFetchedAt: null
    }
    const p = build({ figures: local, isLocal: true })
    expect(p.figures).toEqual({
      contextWindow: null,
      inputPerMTok: 0,
      outputPerMTok: 0,
      cachedInputPerMTok: 0
    })
    expect(p.isLocal).toBe(true)
    expect(p.priceSource).toBe('free (local)')
  })

  it('says the price source in the long form', () => {
    expect(build().priceSource).toBe("OpenRouter's listed price, fetched today")
  })
})
