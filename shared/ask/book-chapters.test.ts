import { describe, expect, it } from 'vitest'
import {
  assembleBookText,
  buildBookBlock,
  buildChapterRows,
  defaultSelection,
  readerChapter,
  type ChapterRow
} from './book-chapters'

/** href `sN.xhtml` (optionally with a fragment) resolves to section N. */
const resolve = (href: string): number | null => {
  const m = /^s(\d+)\.xhtml/.exec(href)
  return m ? Number(m[1]) : null
}
const entry = (label: string, href: string, depth?: number) => ({ label, href, depth })

describe('buildChapterRows', () => {
  it('puts sections before the first entry in Front matter', () => {
    const rows = buildChapterRows([entry('One', 's2.xhtml'), entry('Two', 's4.xhtml')], 6, resolve)
    expect(rows).toEqual([
      { key: 's0', label: 'Front matter', firstSection: 0, lastSection: 1 },
      { key: 's2', label: 'One', firstSection: 2, lastSection: 3 },
      { key: 's4', label: 'Two', firstSection: 4, lastSection: 5 }
    ])
  })

  it('has no Front matter when the first entry is section 0', () => {
    const rows = buildChapterRows([entry('One', 's0.xhtml')], 3, resolve)
    expect(rows).toEqual([{ key: 's0', label: 'One', firstSection: 0, lastSection: 2 }])
  })

  it('merges two entries into one section, first label wins', () => {
    const rows = buildChapterRows(
      [entry('One', 's0.xhtml'), entry('One, part b', 's0.xhtml#b'), entry('Two', 's1.xhtml')],
      2,
      resolve
    )
    expect(rows.map((r) => [r.label, r.firstSection, r.lastSection])).toEqual([
      ['One', 0, 0],
      ['Two', 1, 1]
    ])
  })

  it('resolves a fragment href through sectionIndexOf', () => {
    const rows = buildChapterRows([entry('Three', 's3.xhtml#p4')], 5, resolve)
    expect(rows.at(-1)).toMatchObject({ label: 'Three', firstSection: 3, lastSection: 4 })
  })

  it('ignores nested entries and skips unresolvable or out-of-order ones', () => {
    const rows = buildChapterRows(
      [
        entry('One', 's0.xhtml', 0),
        entry('Nested', 's1.xhtml', 1),
        entry('Dead', 'nowhere.xhtml'),
        entry('Three', 's3.xhtml'),
        entry('Back', 's2.xhtml'),
        entry('Four', 's4.xhtml', 0)
      ],
      5,
      resolve
    )
    expect(rows.map((r) => [r.label, r.firstSection, r.lastSection])).toEqual([
      ['One', 0, 2],
      ['Three', 3, 3],
      ['Four', 4, 4]
    ])
  })

  it('falls back to Section 1…N with no usable entries', () => {
    const rows = buildChapterRows([entry('Dead', 'x.xhtml')], 3, resolve)
    expect(rows.map((r) => [r.key, r.label, r.firstSection, r.lastSection])).toEqual([
      ['s0', 'Section 1', 0, 0],
      ['s1', 'Section 2', 1, 1],
      ['s2', 'Section 3', 2, 2]
    ])
    expect(buildChapterRows([], 0, resolve)).toEqual([])
  })
})

describe('defaultSelection and readerChapter', () => {
  const rows: ChapterRow[] = [
    { key: 's0', label: 'Front matter', firstSection: 0, lastSection: 1 },
    { key: 's2', label: 'A', firstSection: 2, lastSection: 3 },
    { key: 's4', label: 'B', firstSection: 4, lastSection: 5 },
    { key: 's6', label: 'C', firstSection: 6, lastSection: 7 }
  ]

  it('selects every row up to and including the reader’s row', () => {
    expect([...defaultSelection(rows, 5)]).toEqual(['s0', 's2', 's4'])
  })
  it('selects only Front matter when the reader is in it', () => {
    expect([...defaultSelection(rows, 1)]).toEqual(['s0'])
  })
  it('selects all rows with no position', () => {
    expect(defaultSelection(rows, null).size).toBe(4)
  })
  it('finds the reader’s row, or null', () => {
    expect(readerChapter(rows, 3)?.key).toBe('s2')
    expect(readerChapter(rows, 7)?.key).toBe('s6')
    expect(readerChapter(rows, null)).toBeNull()
    expect(readerChapter(rows, 8)).toBeNull()
    expect(readerChapter(rows, -1)).toBeNull()
  })
})

describe('assembleBookText', () => {
  const rows: ChapterRow[] = [
    { key: 's0', label: 'One', firstSection: 0, lastSection: 1 },
    { key: 's2', label: 'Two', firstSection: 2, lastSection: 2 },
    { key: 's3', label: 'Three', firstSection: 3, lastSection: 3 }
  ]
  const texts = [
    '  Hello   world.\nsame\tparagraph.\n\n\n\nSecond   para.  ',
    '',
    'Chapter two.',
    'never'
  ]

  it('pins the exact output', () => {
    const out = assembleBookText(rows, new Set(['s2', 's0']), (i) => texts[i] ?? '')
    expect(out).toBe(
      '## One\n\nHello world. same paragraph.\n\nSecond para.\n\n## Two\n\nChapter two.'
    )
  })
  it('joins the sections of one row with a blank line', () => {
    const out = assembleBookText(rows.slice(0, 1), new Set(['s0']), (i) => `text ${i}`)
    expect(out).toBe('## One\n\ntext 0\n\ntext 1')
  })
  it('returns an empty string for an empty selection', () => {
    expect(assembleBookText(rows, new Set(), (i) => texts[i] ?? '')).toBe('')
  })
})

const BLOCK_ROWS: ChapterRow[] = [
  { key: 's0', label: 'Chapter 1', firstSection: 0, lastSection: 1 },
  { key: 's2', label: 'Chapter 2', firstSection: 2, lastSection: 2 },
  { key: 's3', label: 'Chapter 3', firstSection: 3, lastSection: 3 }
]
const TEXTS = ['one', 'one more', 'two', 'three']

describe('buildBookBlock', () => {
  it('earns the no-spoilers line only with a row past the reader’s chapter (AC12)', () => {
    const upTo = buildBookBlock({
      rows: BLOCK_ROWS,
      selected: ['s0', 's2'],
      texts: TEXTS,
      currentSection: 2,
      fraction: 0.5
    })
    expect(upTo.extendsPastReader).toBe(false)
    expect(upTo.readerChapterLabel).toBe('Chapter 2')
    expect(upTo.whole).toBe(false)
    expect(upTo.chapterCount).toBe(2)
    expect(upTo.positionLine).toBe('The reader is about 50% through the book at Chapter 2.')

    const past = buildBookBlock({
      rows: BLOCK_ROWS,
      selected: ['s0', 's2', 's3'],
      texts: TEXTS,
      currentSection: 1,
      fraction: 0.2
    })
    expect(past.extendsPastReader).toBe(true)
    expect(past.whole).toBe(true)
  })
})
