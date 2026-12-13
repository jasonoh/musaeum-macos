import { assembleBookText, buildChapterRows } from '@ask/book-chapters'
import { describe, expect, it } from 'vitest'
import type { BookSections } from '../book-sections'
import type { AskWireBook } from './ask'
import { askBookDonePayload, prepareBookBlock } from './ask-book'

/**
 * The book rung's block and payloads, as the relay builds them (phone book 3b,
 * R3, R8). Pure: the rows are rebuilt from the sidecar's sections exactly as the
 * chapters route builds them, so the picker and the send cannot disagree.
 */

const SECTIONS: BookSections = {
  sections: [
    { href: 'OEBPS/c1.xhtml', text: 'Front matter text.' },
    { href: 'OEBPS/c2.xhtml', text: 'Chapter one begins.\n\nA second   paragraph.' },
    { href: 'OEBPS/c3.xhtml', text: 'Chapter two begins.' },
    { href: 'OEBPS/c4.xhtml', text: 'Chapter two continues.' }
  ],
  toc: [
    { label: 'One', href: 'OEBPS/c2.xhtml', depth: 0 },
    { label: 'Two', href: 'OEBPS/c3.xhtml#start', depth: 0 }
  ]
}

const book = (over: Partial<AskWireBook> = {}): AskWireBook => ({
  chapters: ['s0', 's1'],
  budget: { spent: 0, budget: 0, estimated: false, freeSendUsed: false },
  approvedBudgetUsd: null,
  at: { href: null, fraction: null },
  ...over
})

describe('prepareBookBlock', () => {
  it('refuses a chapter key the rebuilt rows do not hold', () => {
    expect(prepareBookBlock(SECTIONS, book({ chapters: ['s0', 's9'] }))).toEqual({ ok: false })
  })

  it('builds the same text assembleBookText builds over the rows', () => {
    const rows = buildChapterRows(SECTIONS.toc, SECTIONS.sections.length, (href) => {
      const i = SECTIONS.sections.findIndex((s) => s.href === href.split('#')[0])
      return i < 0 ? null : i
    })
    const expected = assembleBookText(
      rows,
      new Set(['s1', 's2']),
      (i) => SECTIONS.sections[i]!.text
    )

    const result = prepareBookBlock(SECTIONS, book({ chapters: ['s1', 's2'] }))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.block.text).toBe(expected)
    expect(result.block.text).toContain('## Two\n\nChapter two begins.\n\nChapter two continues.')
  })

  it('resolves an at.href that carries a #fragment to its section', () => {
    const result = prepareBookBlock(
      SECTIONS,
      book({ at: { href: 'OEBPS/c3.xhtml#p5', fraction: 0.42 } })
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.block.readerChapterLabel).toBe('Two')
    expect(result.block.positionLine).toBe('The reader is about 42% through the book at Two.')
  })

  it('names no chapter for an at.href that is not in the spine', () => {
    const result = prepareBookBlock(
      SECTIONS,
      book({ at: { href: 'OEBPS/elsewhere.xhtml', fraction: 0.42 } })
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.block.readerChapterLabel).toBeNull()
    expect(result.block.positionLine).toBe('The reader is about 42% through the book.')
  })
})

describe('askBookDonePayload', () => {
  it('carries no usage key for a gated request', () => {
    const payload = askBookDonePayload('gated', null)
    expect(payload).toEqual({ reason: 'gated' })
    expect(Object.keys(payload)).toEqual(['reason'])
  })
})
