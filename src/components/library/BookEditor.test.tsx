// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibraryStore } from '@/stores/library.store'
import { useNASStore } from '@/stores/nas.store'
import { useUIStore } from '@/stores/ui.store'
import { makeBook } from '../../../test/helpers/book'
import { nasStatus } from '../../../test/helpers/nas'
import { BookEditor } from './BookEditor'

/**
 * The editor's notice beside a disabled Save is the main process's sentence
 * (`saveBlocked`), rendered verbatim — not a line the component types itself.
 */

// Distinctive fixtures, not storage-copy's sentences: the renderer must not restate them (storage-copy-scan.test.ts)
const SAVE = 'SAVE-SENTENCE the editor must render verbatim'
const DELETE = 'DELETE-SENTENCE the editor must not show'
const ACT = 'ACT-SENTENCE the editor must not show'

const library = {
  getFieldOverrides: vi.fn(async () => []),
  releaseFieldOverride: vi.fn(async () => []),
  updateBook: vi.fn()
}

function save(): HTMLButtonElement {
  return screen.getByRole('button', { name: /Save changes/ }) as HTMLButtonElement
}

function mount(status: ReturnType<typeof nasStatus>): void {
  useNASStore.setState({ status })
  render(<BookEditor />)
}

beforeEach(() => {
  vi.stubGlobal('Musaeum', { library })
  useLibraryStore.setState({ books: [makeBook('b1', 'Dune')] })
  useUIStore.setState({ editingBookId: 'b1' })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useNASStore.setState({ status: null })
  useUIStore.setState({ editingBookId: null })
  useLibraryStore.setState({ books: [] })
})

describe('BookEditor blocked-save notice', () => {
  it('shows main’s sentence and disables Save when the folder is missing', () => {
    mount(nasStatus('missing', { saveBlocked: SAVE }))

    expect(screen.getByText(SAVE).tagName).toBe('P')
    expect(save().disabled).toBe(true)
  })

  it('shows nothing when connected, even if the field held a string, and Save is enabled', () => {
    mount(nasStatus('connected', { saveBlocked: SAVE }))

    expect(screen.queryByText(SAVE)).toBeNull()
    expect(save().disabled).toBe(false)
  })

  it('renders no notice paragraph when not connected and the field is null', () => {
    mount(nasStatus('missing', { saveBlocked: null }))

    expect(document.querySelector('p.text-danger-400')).toBeNull()
    expect(save().disabled).toBe(true)
  })

  it('reads saveBlocked, not its siblings', () => {
    mount(nasStatus('missing', { saveBlocked: SAVE, deleteBlocked: DELETE, actBlocked: ACT }))

    expect(screen.getByText(SAVE)).toBeTruthy()
    expect(screen.queryByText(DELETE)).toBeNull()
    expect(screen.queryByText(ACT)).toBeNull()
  })
})

describe('BookEditor author list', () => {
  // Keyed the current way: the legacy key's handling is `book-form`'s own case
  const pair = 'Neil Gaiman & Terry Pratchett'
  beforeEach(() => {
    library.updateBook.mockReset()
    library.updateBook.mockResolvedValue(undefined)
    useLibraryStore.setState({
      books: [
        {
          ...makeBook('b1', 'Good Omens'),
          author: pair,
          authorSort: 'Gaiman, Neil & Pratchett, Terry'
        }
      ],
      load: vi.fn(async () => {})
    })
    mount(nasStatus('connected'))
  })

  it('sends the reordered author, with its re-derived key, on a ⌘↵ save (AC23)', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Move author 2 up' }))
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
    expect(library.updateBook).toHaveBeenCalledWith('b1', {
      author: 'Terry Pratchett & Neil Gaiman',
      authorSort: 'Pratchett, Terry & Gaiman, Neil'
    })
  })

  it('disables Save and ignores ⌘↵ while a name would be read as two (AC21)', () => {
    fireEvent.change(screen.getByLabelText('Author 1'), { target: { value: 'Barnes & Noble' } })
    expect(save().disabled).toBe(true)
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
    expect(library.updateBook).not.toHaveBeenCalled()
  })
})
