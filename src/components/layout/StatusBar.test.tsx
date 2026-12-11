// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLibraryStore } from '@/stores/library.store'
import { useUIStore } from '@/stores/ui.store'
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
  useUIStore.setState({ pythonEnv: null })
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

describe('StatusBar metadata engine setup', () => {
  it('shows the step pip is on beside the message while it runs', () => {
    useUIStore.setState({
      pythonEnv: {
        stage: 'installing',
        message: 'Installing metadata dependencies…',
        detail: 'Downloading onnxruntime (14.1 MB)'
      }
    })
    render(<StatusBar />)
    expect(screen.getByText('Installing metadata dependencies…')).toBeTruthy()
    expect(screen.getByText('Downloading onnxruntime (14.1 MB)')).toBeTruthy()
  })

  it('keeps a failure’s long reason out of the bar, in its tooltip', () => {
    const detail = 'python pip failed (exit 1) — ERROR: No matching distribution found'
    useUIStore.setState({
      pythonEnv: { stage: 'failed', message: 'Could not prepare the metadata engine', detail }
    })
    render(<StatusBar />)
    expect(screen.queryByText(detail)).toBeNull()
    expect(screen.getByTitle(detail).textContent).toBe('Could not prepare the metadata engine')
  })
})
