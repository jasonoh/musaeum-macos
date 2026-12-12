import { describe, expect, it } from 'vitest'
import type { ModelFigures } from '@shared/ai-figures.types'
import type { ChapterRow } from '@ask/book-chapters'
import { bookPromptUsd, buildBookBlock, usd } from './ask-book'

const ROWS: ChapterRow[] = [
  { key: 's0', label: 'Chapter 1', firstSection: 0, lastSection: 1 },
  { key: 's2', label: 'Chapter 2', firstSection: 2, lastSection: 2 },
  { key: 's3', label: 'Chapter 3', firstSection: 3, lastSection: 3 }
]
const TEXTS = ['one', 'one more', 'two', 'three']

describe('buildBookBlock', () => {
  it('earns the no-spoilers line only with a row past the reader’s chapter (AC12)', () => {
    const upTo = buildBookBlock({
      rows: ROWS,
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
      rows: ROWS,
      selected: ['s0', 's2', 's3'],
      texts: TEXTS,
      currentSection: 1,
      fraction: 0.2
    })
    expect(past.extendsPastReader).toBe(true)
    expect(past.whole).toBe(true)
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

describe('usd', () => {
  it('never shows a real cost as nothing', () => {
    expect(usd(0.561)).toBe('$0.56')
    expect(usd(0.001)).toBe('$0.01')
    expect(usd(0)).toBe('$0.00')
  })
})
