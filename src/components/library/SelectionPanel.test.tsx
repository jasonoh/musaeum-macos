// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDeviceStore } from '@/stores/device.store'
import { useLibraryStore } from '@/stores/library.store'
import { useNASStore } from '@/stores/nas.store'
import { useUIStore } from '@/stores/ui.store'
import { makeBook } from '../../../test/helpers/book'
import { nasStatus } from '../../../test/helpers/nas'
import { SelectionPanel } from './SelectionPanel'

/**
 * The panel's notice under its disabled actions is the main process's sentence
 * (`actBlocked`), rendered verbatim — not a line the component types itself.
 */

// Distinctive fixtures, not storage-copy's sentences: the renderer must not restate them (storage-copy-scan.test.ts)
const ACT = 'ACT-SENTENCE the panel must render verbatim'
const DELETE = 'DELETE-SENTENCE the panel must not show'
const SAVE = 'SAVE-SENTENCE the panel must not show'

function button(name: RegExp): HTMLButtonElement {
  return screen.getByRole('button', { name }) as HTMLButtonElement
}

function mount(status: ReturnType<typeof nasStatus>): void {
  useNASStore.setState({ status })
  render(<SelectionPanel />)
}

beforeEach(() => {
  vi.stubGlobal('Musaeum', { metadata: { rehydrateBooks: vi.fn() } })
  useLibraryStore.setState({ books: [makeBook('a'), makeBook('b')], activeShelfId: null })
  useDeviceStore.setState({ devices: [] })
  useUIStore.setState({
    selection: { ids: new Set(['a', 'b']), anchor: 'a', cursor: 'b' }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useNASStore.setState({ status: null })
  useUIStore.setState({ selection: { ids: new Set(), anchor: null, cursor: null } })
  useLibraryStore.setState({ books: [] })
})

describe('SelectionPanel blocked-action notice', () => {
  it('shows main’s sentence and disables the actions when the folder is missing', () => {
    mount(nasStatus('missing', { actBlocked: ACT }))

    expect(screen.getByText(ACT).tagName).toBe('P')
    expect(button(/Refresh metadata/).disabled).toBe(true)
    expect(button(/Add to Shelf/).disabled).toBe(true)
    expect(button(/Delete 2 books/).disabled).toBe(true)
  })

  it('shows nothing when connected, even if the field held a string, and the actions are enabled', () => {
    mount(nasStatus('connected', { actBlocked: ACT }))

    expect(screen.queryByText(ACT)).toBeNull()
    expect(button(/Refresh metadata/).disabled).toBe(false)
    expect(button(/Add to Shelf/).disabled).toBe(false)
    expect(button(/Delete 2 books/).disabled).toBe(false)
  })

  it('renders no notice paragraph when not connected and the field is null', () => {
    mount(nasStatus('missing', { actBlocked: null }))

    expect(document.querySelector('p.text-danger-400')).toBeNull()
    expect(button(/Delete 2 books/).disabled).toBe(true)
  })

  it('reads actBlocked, not its siblings', () => {
    mount(nasStatus('missing', { actBlocked: ACT, deleteBlocked: DELETE, saveBlocked: SAVE }))

    expect(screen.getByText(ACT)).toBeTruthy()
    expect(screen.queryByText(DELETE)).toBeNull()
    expect(screen.queryByText(SAVE)).toBeNull()
  })
})

describe('SelectionPanel bulk edit entry', () => {
  it('opens the bulk edit dialog, and is disabled offline like the other actions', () => {
    mount(nasStatus('connected'))
    fireEvent.click(button(/Edit tags/))
    expect(useUIStore.getState().bulkEditing).toBe(true)
    useUIStore.setState({ bulkEditing: false })
    cleanup()
    mount(nasStatus('missing'))
    expect(button(/Edit tags/).disabled).toBe(true)
  })
})
