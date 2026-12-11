// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibraryStore } from '@/stores/library.store'
import { StatusBar } from './StatusBar'

const cancelBulkEdit = vi.fn()

beforeEach(() => {
  cancelBulkEdit.mockClear()
  vi.stubGlobal('Musaeum', { library: { cancelBulkEdit } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useLibraryStore.setState({ bulkEdit: null })
})

describe('StatusBar bulk edit (B4)', () => {
  it('shows nothing while no edit runs', () => {
    render(<StatusBar />)
    expect(screen.queryByText(/Editing metadata/)).toBeNull()
  })

  it('shows the count while it runs, and Cancel stops the job', () => {
    useLibraryStore.setState({
      bulkEdit: {
        completed: 4,
        total: 12,
        changed: 4,
        unchanged: 0,
        skipped: 0,
        failed: 0,
        failedIds: [],
        running: true
      }
    })
    render(<StatusBar />)
    expect(screen.getByText('Editing metadata 4/12…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(cancelBulkEdit).toHaveBeenCalledTimes(1)
  })
})
