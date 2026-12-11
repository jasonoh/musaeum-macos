// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibraryStore } from '@/stores/library.store'
import { useNASStore } from '@/stores/nas.store'
import { useUIStore } from '@/stores/ui.store'
import { makeBook } from '../../../test/helpers/book'
import { nasStatus } from '../../../test/helpers/nas'
import { BulkEditDialog } from './BulkEditDialog'

/**
 * AC15 and the selection half of AC17. Apply's disabled sentence is main's
 * `actBlocked`, fed here as a missing-folder string no component could type.
 */

const ACT = 'ACT-SENTENCE choose the folder again, said by main'
const DELETE = 'DELETE-SENTENCE the dialog must not show'

const bulkEdit = vi.fn()

function apply(): HTMLButtonElement {
  return screen.getByRole('button', { name: /Apply to/ }) as HTMLButtonElement
}

function mount(status = nasStatus('connected')): void {
  useNASStore.setState({ status })
  render(<BulkEditDialog />)
}

function typeTags(value: string): void {
  fireEvent.change(screen.getByPlaceholderText('Comma-separated'), { target: { value } })
}

beforeEach(() => {
  bulkEdit.mockReset()
  bulkEdit.mockResolvedValue(undefined)
  vi.stubGlobal('Musaeum', { library: { bulkEdit } })
  useLibraryStore.setState({
    books: [
      { ...makeBook('a'), tags: ['wip', 'Sci-Fi'] },
      { ...makeBook('b'), tags: ['wip'] },
      makeBook('c')
    ]
  })
  useUIStore.setState({
    bulkEditing: true,
    selection: { ids: new Set(['a', 'b']), anchor: 'a', cursor: 'b' }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useNASStore.setState({ status: null })
  useUIStore.setState({
    bulkEditing: false,
    selection: { ids: new Set(), anchor: null, cursor: null }
  })
  useLibraryStore.setState({ books: [] })
})

describe('BulkEditDialog', () => {
  it('disables Apply while no section is touched', () => {
    mount()
    expect(apply().disabled).toBe(true)
  })

  it('disables Apply offline even with a section touched', () => {
    mount(nasStatus('missing', { actBlocked: ACT }))
    typeTags('new')
    expect(apply().disabled).toBe(true)
  })

  it('prints main’s actBlocked verbatim offline, not its siblings, and nothing online', () => {
    mount(nasStatus('missing', { actBlocked: ACT, deleteBlocked: DELETE }))
    expect(screen.getByText(ACT).tagName).toBe('P')
    expect(screen.queryByText(DELETE)).toBeNull()
    cleanup()
    mount(nasStatus('connected', { actBlocked: ACT }))
    expect(screen.queryByText(ACT)).toBeNull()
  })

  it('lists the union of the selection’s tags with how many books carry each', () => {
    mount()
    const wip = screen.getByRole('button', { name: /wip/ })
    expect(wip.textContent).toBe('wip2')
    expect(screen.getByRole('button', { name: /Sci-Fi/ }).textContent).toBe('Sci-Fi1')
  })

  it('sends the selected ids and only the touched sections, then closes', async () => {
    mount()
    typeTags('new')
    fireEvent.click(screen.getByRole('button', { name: /wip/ }))
    fireEvent.click(apply())
    await waitFor(() => expect(useUIStore.getState().bulkEditing).toBe(false))
    expect(bulkEdit).toHaveBeenCalledWith(['a', 'b'], { addTags: ['new'], removeTags: ['wip'] })
  })

  it('leaves the selection alone on Apply', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Read' }))
    fireEvent.click(apply())
    await waitFor(() => expect(useUIStore.getState().bulkEditing).toBe(false))
    expect([...useUIStore.getState().selection.ids]).toEqual(['a', 'b'])
  })

  it('shows a start refusal and stays open', async () => {
    bulkEdit.mockRejectedValue(new Error('A metadata refresh is already running'))
    mount()
    typeTags('new')
    fireEvent.click(apply())
    expect(await screen.findByText('A metadata refresh is already running')).toBeTruthy()
    expect(useUIStore.getState().bulkEditing).toBe(true)
  })

  it('warns that tags and series stop being replaced, only when one is touched', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Read' }))
    expect(screen.queryByText(/stop being replaced/)).toBeNull()
    typeTags('new')
    expect(screen.getByText(/stop being replaced/)).toBeTruthy()
  })

  it('previews the effect over the loaded books', () => {
    mount()
    typeTags('Sci-Fi')
    // The wiring only: the counts are previewBulkEdit's, pinned in bulk-edit-form.test.ts
    expect(screen.getByText(/^Adds Sci-Fi to /)).toBeTruthy()
  })

  it('closes on Escape', () => {
    mount()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useUIStore.getState().bulkEditing).toBe(false)
  })
})
