// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibraryStore } from '@/stores/library.store'
import { useReaderStore } from '@/stores/reader.store'
import { useUIStore } from '@/stores/ui.store'
import { EMPTY_SELECTION } from '@/lib/selection'
import { BookCard } from '@/components/library/BookCard'
import { makeBook } from '../../test/helpers/book'
import { useBookNavigation } from './useBookNavigation'

/**
 * Enter opens the selected book (`docs/invariants/selection-and-keyboard.md`).
 * The stores are real; `openBook` is replaced with a spy on the reader store,
 * because what it does with a book is `reader.store.test.ts`'s to decide — this
 * file decides only when the library's Enter reaches it, and with which book.
 * The probe paints the targets that matter: a real `BookCard` (its own button,
 * which carries the marker, and its Delete button), an unrelated button, and
 * the body.
 */

const { openBook } = vi.hoisted(() => ({ openBook: vi.fn() }))

const BOOKS = [makeBook('enter-a', 'Alpha'), makeBook('enter-b', 'Beta')]

function Probe(): React.JSX.Element {
  useBookNavigation({ node: null, columns: 1, rowHeight: 36, contentTop: 0, ready: true })
  return (
    <div>
      <BookCard book={BOOKS[0]!} />
      <button>elsewhere</button>
    </div>
  )
}

function select(...ids: string[]): void {
  const last = ids.at(-1) ?? null
  act(() => {
    useUIStore.setState({ selection: { ids: new Set(ids), anchor: last, cursor: last } })
  })
}

/** The card's own button: the one in the card with no label of its own. */
function cardButton(container: HTMLElement): HTMLElement {
  const buttons = [...container.querySelectorAll<HTMLElement>('[data-book-id] button')]
  const card = buttons.filter((b) => !b.hasAttribute('aria-label'))
  expect(card).toHaveLength(1)
  return card[0]!
}

/** Enter at `target`; true when the handler took the key (default prevented). */
function enter(target: Element, init: KeyboardEventInit = {}): boolean {
  return !fireEvent.keyDown(target, { key: 'Enter', ...init })
}

beforeEach(() => {
  openBook.mockClear()
  vi.stubGlobal('Musaeum', {})
  useLibraryStore.setState({ books: BOOKS })
  useReaderStore.setState({ bookId: null, openBook })
  useUIStore.setState({ selection: EMPTY_SELECTION, modal: null, contextMenu: null })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Enter in the library', () => {
  it('opens the one selected book when nothing has focus', () => {
    render(<Probe />)
    select('enter-b')
    expect(enter(document.body)).toBe(true)
    expect(openBook).toHaveBeenCalledExactlyOnceWith(BOOKS[1])
  })

  it("opens it from a card's focused button, and keeps the button's own click from firing", () => {
    const view = render(<Probe />)
    select('enter-a')
    expect(enter(cardButton(view.container))).toBe(true)
    expect(openBook).toHaveBeenCalledExactlyOnceWith(BOOKS[0])
  })

  it("leaves every other control its Enter, the card's Delete button included", () => {
    const view = render(<Probe />)
    select('enter-a')
    expect(enter(view.getByLabelText('Delete Alpha'))).toBe(false)
    expect(enter(view.getByText('elsewhere'))).toBe(false)
    expect(openBook).not.toHaveBeenCalled()
  })

  it("opens nothing with several books selected, and still keeps the card's click from collapsing them", () => {
    const view = render(<Probe />)
    select('enter-a', 'enter-b')
    expect(enter(cardButton(view.container))).toBe(true)
    expect(openBook).not.toHaveBeenCalled()
  })

  it('opens nothing with nothing selected', () => {
    render(<Probe />)
    enter(document.body)
    expect(openBook).not.toHaveBeenCalled()
  })

  it('leaves ⌘Enter alone', () => {
    render(<Probe />)
    select('enter-a')
    enter(document.body, { metaKey: true })
    expect(openBook).not.toHaveBeenCalled()
  })

  it('belongs to a modal while one is open', () => {
    useUIStore.setState({ modal: 'settings' })
    render(<Probe />)
    select('enter-a')
    enter(document.body)
    expect(openBook).not.toHaveBeenCalled()
  })

  it('belongs to the reader while a book is open', () => {
    useReaderStore.setState({ bookId: 'enter-b' })
    render(<Probe />)
    select('enter-a')
    enter(document.body)
    expect(openBook).not.toHaveBeenCalled()
  })

  it('leaves Escape to the bulk edit dialog, which closes itself', () => {
    useUIStore.setState({ bulkEditing: true })
    render(<Probe />)
    select('enter-a', 'enter-b')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(useUIStore.getState().selection.ids.size).toBe(2)
    useUIStore.setState({ bulkEditing: false })
  })
})
