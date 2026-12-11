// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PythonEnvProgress } from '@shared/settings.types'
import { useUIStore } from '@/stores/ui.store'
import { MetadataEngineRow } from './MetadataEngineRow'

/**
 * Settings → Tools → the metadata engine's Try again. What main does with the
 * click is `metadata-engine.test.ts`'s; these pin what the row shows and when
 * its button can be pressed.
 */

const FAILED: PythonEnvProgress = {
  stage: 'failed',
  message: 'Could not prepare the metadata engine',
  detail: 'pip install failed (exit 1) — no network'
}

const setUpPythonEnv = vi.fn<() => Promise<boolean>>()

function button(): HTMLButtonElement {
  return screen.getByRole('button') as HTMLButtonElement
}

beforeEach(() => {
  setUpPythonEnv.mockReset()
  vi.stubGlobal('Musaeum', { settings: { setUpPythonEnv } })
  useUIStore.setState({ pythonEnv: null })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('MetadataEngineRow', () => {
  it('shows nothing while the engine is ready', () => {
    const { container } = render(<MetadataEngineRow />)
    expect(container.innerHTML).toBe('')
  })

  it('shows a failure with its reason, and runs the setup again from Try again', async () => {
    useUIStore.setState({ pythonEnv: FAILED })
    let answer: (ready: boolean) => void = () => undefined
    setUpPythonEnv.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    render(<MetadataEngineRow />)

    expect(screen.getByText(FAILED.message)).toBeTruthy()
    expect(screen.getByText(FAILED.detail!)).toBeTruthy()
    fireEvent.click(button())

    expect(setUpPythonEnv).toHaveBeenCalledTimes(1)
    // Pressed once, it waits: a second press would only join the same run
    expect(button().disabled).toBe(true)
    await act(async () => answer(false))
  })

  it('cannot be pressed while a setup is running, whoever started it', () => {
    useUIStore.setState({ pythonEnv: { stage: 'installing', message: 'Installing…' } })
    render(<MetadataEngineRow />)
    expect(button().disabled).toBe(true)
  })

  it('says the engine is ready once a retry succeeds', async () => {
    useUIStore.setState({ pythonEnv: FAILED })
    setUpPythonEnv.mockImplementation(async () => {
      // Main's ready event clears the store before the call answers
      useUIStore.setState({ pythonEnv: null })
      return true
    })
    render(<MetadataEngineRow />)

    await act(async () => fireEvent.click(button()))

    expect(screen.getByText('The metadata engine is ready.')).toBeTruthy()
  })

  it('offers Try again again after a retry that failed', async () => {
    useUIStore.setState({ pythonEnv: FAILED })
    setUpPythonEnv.mockResolvedValue(false)
    render(<MetadataEngineRow />)

    await act(async () => fireEvent.click(button()))

    expect(screen.queryByText('The metadata engine is ready.')).toBeNull()
    expect(button().disabled).toBe(false)
    expect(button().textContent).toBe('Try again')
  })
})
