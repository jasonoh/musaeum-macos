// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GoogleBooksProbeResult, SettingsView } from '@shared/settings.types'
import { SettingsModal } from './SettingsModal'

/**
 * The dialog rendered against a stubbed `window.Musaeum`, for triage item 16's
 * two renderer halves: the Google Books key's Test button, and the line a save
 * leaves while the sidecar's restart waits for its work in flight. The probe's
 * verdicts are decided by `electron/main/services/google-books-probe.test.ts`
 * and the restart by `electron/main/services/sidecar.test.ts`; these cases
 * decide what the dialog sends and shows.
 */

const resolved = (value: string | null = null) => ({ value, source: 'none' as const })
const closedSocket = {
  status: { state: 'disabled' as const, address: null, port: null, reason: null, at: null },
  url: null,
  address: null,
  addressSource: 'none' as const,
  addressReason: 'no tailnet address',
  port: 8788
}

function settingsView(overrides: Partial<SettingsView> = {}): SettingsView {
  return {
    values: {
      libraryRoot: '/library',
      libraryKind: null,
      restApiEnabled: null,
      restApiPort: null,
      restApiToken: null,
      restApiBind: null,
      opdsEnabled: null,
      opdsPort: null,
      opdsToken: null,
      opdsBind: null,
      smbUrl: null,
      aiBaseUrl: null,
      aiModel: null,
      aiApiKey: null,
      pythonPath: null,
      googleBooksApiKey: null
    },
    restApi: closedSocket,
    opds: { ...closedSocket, port: 8789 },
    syncRootNote: null,
    resolved: {
      smbUrl: resolved(),
      libraryKind: resolved(),
      aiBaseUrl: resolved('http://127.0.0.1:11434/v1'),
      aiModel: resolved(),
      aiApiKey: resolved(),
      pythonPath: resolved('/usr/bin/python3'),
      googleBooksApiKey: resolved()
    },
    sidecarRestartPending: false,
    ...overrides
  } as SettingsView
}

const REJECTED: GoogleBooksProbeResult = {
  verdict: 'rejected',
  message: 'Google rejected the key: API key not valid. Please pass a valid API key.',
  keySource: 'form',
  status: 400,
  elapsedMs: 120
}

const settings = {
  get: vi.fn(async () => settingsView()),
  save: vi.fn(async () => settingsView()),
  testGoogleBooksKey: vi.fn(async () => REJECTED),
  chooseExecutable: vi.fn(),
  getPythonEnv: vi.fn(async () => null)
}

/** Mount the dialog and let its first `settings.get` land. */
async function mount(): Promise<void> {
  render(<SettingsModal />)
  await screen.findByText('Test key')
}

function keyField(): HTMLInputElement {
  return screen.getByPlaceholderText('Unset — fetches run unauthenticated')
}

async function click(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByText(name))
  })
}

beforeEach(() => {
  for (const fn of Object.values(settings)) fn.mockClear()
  settings.get.mockImplementation(async () => settingsView())
  settings.save.mockImplementation(async () => settingsView())
  settings.testGoogleBooksKey.mockImplementation(async () => REJECTED)
  vi.stubGlobal('Musaeum', {
    settings,
    ai: { test: vi.fn() },
    theme: { get: vi.fn(), set: vi.fn() },
    files: { getPathForFile: vi.fn() },
    nas: { chooseLibraryRoot: vi.fn() }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the Google Books key’s Test button', () => {
  it('tests the key in the field, unsaved', async () => {
    await mount()
    act(() => {
      fireEvent.change(keyField(), { target: { value: '  pasted-key  ' } })
    })

    await click('Test key')

    expect(settings.testGoogleBooksKey).toHaveBeenCalledWith({ apiKey: 'pasted-key' })
    expect(settings.save).not.toHaveBeenCalled()
  })

  it('asks main for the key the app would use when the field is blank', async () => {
    await mount()
    await click('Test key')

    expect(settings.testGoogleBooksKey).toHaveBeenCalledWith({ apiKey: null })
  })

  it('shows the verdict in Google’s words, colored as a failure of the key', async () => {
    await mount()
    await click('Test key')

    const verdict = screen.getByText(REJECTED.message)
    expect(verdict.className).toContain('text-danger-400')
  })

  it('shows a refusal as a warning, not as a bad key', async () => {
    settings.testGoogleBooksKey.mockImplementation(async () => ({
      ...REJECTED,
      verdict: 'refused',
      message: 'Google refused the request (HTTP 403).',
      status: 403
    }))
    await mount()
    await click('Test key')

    expect(screen.getByText('Google refused the request (HTTP 403).').className).toContain(
      'text-warn-400'
    )
  })

  it('drops the verdict when the key it described is edited', async () => {
    await mount()
    await click('Test key')
    expect(screen.getByText(REJECTED.message)).toBeTruthy()

    act(() => {
      fireEvent.change(keyField(), { target: { value: 'another-key' } })
    })

    expect(screen.queryByText(REJECTED.message)).toBeNull()
  })
})

describe('a restart still waiting after a save', () => {
  const WAITING = /finishing its current work, and switches to the new interpreter or key/

  it('is said when the view reports it', async () => {
    settings.get.mockImplementation(async () => settingsView({ sidecarRestartPending: true }))
    await mount()

    expect(screen.getByText(WAITING)).toBeTruthy()
  })

  it('is not said when the restart has already run', async () => {
    await mount()

    expect(screen.queryByText(WAITING)).toBeNull()
  })

  it('follows the view a save answers with', async () => {
    await mount()
    settings.save.mockImplementation(async () =>
      settingsView({
        sidecarRestartPending: true,
        values: { ...settingsView().values, googleBooksApiKey: 'new-key' }
      })
    )
    act(() => {
      fireEvent.change(keyField(), { target: { value: 'new-key' } })
    })

    await click('Save changes')

    expect(settings.save).toHaveBeenCalledWith({ googleBooksApiKey: 'new-key' })
    expect(screen.getByText(WAITING)).toBeTruthy()
  })
})
