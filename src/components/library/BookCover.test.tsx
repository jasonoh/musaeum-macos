// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Book } from '@shared/book.types'
import { makeBook } from '../../../test/helpers/book'
import { BookCover } from './BookCard'

/**
 * A cover on a slow share (triage item 49): the title card stands in until the
 * bytes arrive, and a cover the cache already holds never shows it.
 *
 * jsdom loads no images, so `complete` and `naturalWidth` are stubbed per case
 * — they are the two facts the layout effect reads — and `load`/`error` are
 * fired by hand, the way Chromium would deliver them.
 */

function withCover(lastModified = '2026-12-09T10:00:00Z'): Book {
  return {
    ...makeBook('b1', 'The Name of the Rose'),
    coverThumbPath: 'b1/cover_thumb.jpg',
    coverFullPath: 'b1/cover_full.jpg',
    lastModified
  }
}

/** What the next `<img>` to mount reports, as Chromium's cache would. */
function imageState(complete: boolean, naturalWidth: number): void {
  vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(complete)
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(naturalWidth)
}

const pending = (c: HTMLElement) => c.querySelector('[data-cover-pending]')
const image = (c: HTMLElement) => c.querySelector('img')

beforeEach(() => imageState(false, 0))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('BookCover while its bytes are on the way', () => {
  it('shows the title card, with the image laid over it but not yet visible', () => {
    const { container } = render(<BookCover book={withCover()} size="thumb" />)

    expect(pending(container)?.textContent).toContain('The Name of the Rose')
    expect(image(container)?.className).toContain('opacity-0')
  })

  it('swaps to the cover once it has loaded, and drops the title card', () => {
    const { container } = render(<BookCover book={withCover()} size="thumb" />)

    act(() => {
      fireEvent.load(image(container)!)
    })

    expect(pending(container)).toBeNull()
    expect(image(container)?.className).toContain('opacity-100')
  })

  it('shows a cover the cache already holds at once, with no title card', () => {
    imageState(true, 200)
    const { container } = render(<BookCover book={withCover()} size="thumb" />)

    // No load event has fired: the layout effect alone decided it
    expect(pending(container)).toBeNull()
    expect(image(container)?.className).toContain('opacity-100')
  })

  it('does not take an image that finished broken for a loaded one', () => {
    imageState(true, 0)
    const { container } = render(<BookCover book={withCover()} size="thumb" />)

    expect(pending(container)).not.toBeNull()
  })

  it('shows the title card again while a replaced cover’s new bytes arrive', () => {
    const { container, rerender } = render(<BookCover book={withCover()} size="thumb" />)
    act(() => {
      fireEvent.load(image(container)!)
    })

    rerender(<BookCover book={withCover('2026-12-09T11:00:00Z')} size="thumb" />)

    expect(image(container)?.getAttribute('src')).toContain('2026-12-09T11')
    expect(pending(container)).not.toBeNull()
  })

  it('leaves only the title card when the cover cannot be served', () => {
    const { container } = render(<BookCover book={withCover()} size="thumb" />)

    act(() => {
      fireEvent.error(image(container)!)
    })

    expect(image(container)).toBeNull()
    expect(container.textContent).toContain('The Name of the Rose')
  })
})
