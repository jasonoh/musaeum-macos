import { describe, expect, it, vi } from 'vitest'
import type { FoliateBook } from '@vendor/foliate-js/view.js'
import { measureBook, sectionIndexOf } from './book-text'

function docOf(text: string): Document {
  return { body: { textContent: text } } as unknown as Document
}

function fakeBook(created: number[] = []): FoliateBook {
  return {
    sections: [
      {
        createDocument: async () => {
          created.push(0)
          return docOf('a')
        }
      },
      {
        createDocument: async () => {
          created.push(1)
          throw new Error('unreadable')
        }
      },
      {
        createDocument: async () => {
          created.push(2)
          return docOf('c')
        }
      }
    ]
  }
}

describe('measureBook', () => {
  it('reads one string per section, with a throwing section as empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const onProgress = vi.fn()
    const result = await measureBook({ book: fakeBook() }, { isStale: () => false, onProgress })
    expect(result).toEqual({ texts: ['a', '', 'c'] })
    expect(onProgress.mock.calls).toEqual([
      [1, 3],
      [2, 3],
      [3, 3]
    ])
    warn.mockRestore()
  })

  it('logs a failing section once per walk, not once per section', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const bad = async (): Promise<Document> => {
      throw new Error('no')
    }
    const book: FoliateBook = {
      sections: [{ createDocument: bad }, { createDocument: bad }, { createDocument: bad }]
    }
    await measureBook({ book }, { isStale: () => false, onProgress: () => undefined })
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('yields empty text for a section with no createDocument or no body', async () => {
    const book: FoliateBook = {
      sections: [{}, { createDocument: async () => ({ body: null }) as unknown as Document }]
    }
    const result = await measureBook(
      { book },
      { isStale: () => false, onProgress: () => undefined }
    )
    expect(result).toEqual({ texts: ['', ''] })
  })

  it('stops between sections when stale and never opens the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const created: number[] = []
    let stale = false
    const result = await measureBook(
      { book: fakeBook(created) },
      {
        isStale: () => stale,
        onProgress: () => {
          stale = true
        }
      }
    )
    expect(result).toEqual({ stale: true })
    expect(created).toEqual([0])
    warn.mockRestore()
  })
})

describe('sectionIndexOf', () => {
  it('delegates to resolveHref', () => {
    const book: FoliateBook = {
      resolveHref: (href) => (href === 'ch2.xhtml#x' ? { index: 4 } : null)
    }
    expect(sectionIndexOf({ book }, 'ch2.xhtml#x')).toBe(4)
    expect(sectionIndexOf({ book }, 'nope')).toBeNull()
  })

  it('answers null when the book has no resolveHref', () => {
    expect(sectionIndexOf({ book: {} }, 'a.xhtml')).toBeNull()
  })
})
