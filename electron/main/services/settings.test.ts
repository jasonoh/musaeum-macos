import { existsSync, readFileSync, rmSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AI_CONFIG_KEYS, AI_ENV_KEYS, DEFAULT_AI_BASE_URL } from './ai'
import { closeDb, getConfig, getDb, setConfig } from './db'
import type { InterfaceMap } from './api/bind'
import {
  DEFAULT_OPDS_PORT,
  DEFAULT_REST_API_PORT,
  OPDS_CONFIG_KEYS,
  OPDS_STATES_AGREE,
  REST_API_CONFIG_KEYS,
  REST_API_STATES_AGREE,
  getOpdsView,
  getRestApiView,
  resolveOpdsConfig,
  getSettings,
  saveSettings,
  saveSettingsAndApply
} from './settings'
import * as sidecar from './sidecar'
import { LIBRARY_KIND_KEY } from './storage-kind'

// The real detection logic is kept (it's what these tests are about); only the
// relaunch is stubbed, so a save never spawns a Python process here
vi.mock('./sidecar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidecar')>()
  return {
    ...actual,
    restart: vi.fn(() => true),
    restartWhenIdle: vi.fn(() => 'restarted' as const),
    isRestartPending: vi.fn(() => false)
  }
})

/**
 * The socket's own module, stubbed — and no case in this file opens one.
 *
 * These cases decide the *decision* the row depends on: when a save has to move
 * the listener, and when it must leave it alone. A real `node:http` bind is what
 * `api/rest.test.ts` decides, over a real socket on an ephemeral port; the one
 * thing this suite must never do is activate the server for real, because that
 * is a listen on whatever address this machine resolves — here, its tailnet one.
 *
 * The stub is a *recorder* rather than a model of the socket: it appends what it
 * was asked to do and answers with the status the case set, so the assertions
 * are about the order of the calls and nothing else.
 */
const socket = vi.hoisted(() => ({
  order: [] as string[],
  status: {
    state: 'disabled',
    address: null,
    port: null,
    reason: null,
    at: null
  } as {
    state: 'disabled' | 'starting' | 'listening' | 'failed'
    address: string | null
    port: number | null
    reason: string | null
    at: string | null
  }
}))

vi.mock('../api/rest', () => ({
  getRestApiStatus: () => ({ ...socket.status }),
  startRestApiIfEnabled: async () => {
    socket.order.push('start')
    return { ...socket.status }
  },
  stopRestApi: async () => {
    socket.order.push('stop')
    return { ...socket.status }
  }
}))

/** The OPDS listener's module, stubbed as a recorder for the same reason as the socket above. */
const opdsSocket = vi.hoisted(() => ({
  order: [] as string[],
  status: {
    state: 'disabled',
    address: null,
    port: null,
    reason: null,
    at: null
  } as {
    state: 'disabled' | 'starting' | 'listening' | 'failed'
    address: string | null
    port: number | null
    reason: string | null
    at: string | null
  }
}))

vi.mock('../api/opds', () => ({
  getOpdsStatus: () => ({ ...opdsSocket.status }),
  startOpdsIfEnabled: async () => {
    opdsSocket.order.push('start')
    return { ...opdsSocket.status }
  },
  stopOpds: async () => {
    opdsSocket.order.push('stop')
    return { ...opdsSocket.status }
  }
}))

/** The venv interpreter the sidecar prefers — a real, valid Python path. */
const VENV_PYTHON = join(process.cwd(), 'sidecar', '.venv', 'bin', 'python')
const hasVenv = existsSync(VENV_PYTHON)

beforeEach(() => {
  closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
  vi.mocked(sidecar.restart).mockClear()
  vi.mocked(sidecar.restartWhenIdle).mockClear()
  vi.mocked(sidecar.isRestartPending).mockReturnValue(false)
  // Each case starts with nothing of ours on the wire
  socket.order.length = 0
  socket.status = { state: 'disabled', address: null, port: null, reason: null, at: null }
  opdsSocket.order.length = 0
  opdsSocket.status = { state: 'disabled', address: null, port: null, reason: null, at: null }
})

describe('getSettings', () => {
  it('reports an unset SMB URL as unset, with nothing compiled in (D5)', () => {
    const { values, resolved } = getSettings()
    expect(values.smbUrl).toBeNull()
    // Until slice 2 this resolved to the owner's own server as `source: 'default'`,
    // which put a stranger's hostname in the row of every user who never set one
    expect(resolved.smbUrl).toMatchObject({ value: null, source: 'none' })
  })

  it('reports a configured value as configured', () => {
    setConfig('smb_url', 'smb://elsewhere')
    const { values, resolved } = getSettings()
    expect(values.smbUrl).toBe('smb://elsewhere')
    expect(resolved.smbUrl).toMatchObject({ value: 'smb://elsewhere', source: 'configured' })
  })

  it.runIf(hasVenv)('falls back to the venv interpreter, marked auto', () => {
    const { values, resolved } = getSettings()
    expect(values.pythonPath).toBeNull()
    expect(resolved.pythonPath).toMatchObject({ value: VENV_PYTHON, source: 'auto' })
    expect(resolved.pythonPath.detail).toMatch(/^Python 3\./)
  })

  it('never echoes the API key back in the resolved view', () => {
    setConfig('google_books_api_key', 'AIzaSyEXAMPLEKEY123456')
    const { values, resolved } = getSettings()
    // The editable value is the user's own; the resolved one is masked
    expect(values.googleBooksApiKey).toBe('AIzaSyEXAMPLEKEY123456')
    expect(resolved.googleBooksApiKey.value).toBeNull()
    expect(resolved.googleBooksApiKey.source).toBe('configured')
    expect(resolved.googleBooksApiKey.detail).toBe('AIza••••3456')
    expect(resolved.googleBooksApiKey.detail).not.toContain('EXAMPLEKEY')
  })

  it('says the app will not mount a share on its own, and names no hostname (D5)', () => {
    // The note an unset field gets, now that nothing is in force behind it. What
    // it replaces described a machine the user does not own.
    const note = getSettings().resolved.smbUrl.detail
    expect(note).toMatch(/will not mount one for you/)
    expect(note).not.toMatch(/nas|smb:/i)
  })

  it('names the cloud client a synced library folder sits inside (D7)', () => {
    setConfig(
      'library_root',
      join(homedir(), 'Library/Mobile Documents/com~apple~CloudDocs/Musaeum')
    )
    const note = getSettings().syncRootNote
    expect(note).toContain('iCloud Drive')
    expect(note).toMatch(/remove a file’s contents/)
  })

  it('names the client for a conventional Dropbox path too', () => {
    setConfig('library_root', join(homedir(), 'Dropbox/Books'))
    expect(getSettings().syncRootNote).toContain('Dropbox')
  })

  it('says nothing about syncing for a library on the boot disk', () => {
    setConfig('library_root', join(homedir(), 'Documents/Musaeum'))
    expect(getSettings().syncRootNote).toBeNull()
  })

  it('says nothing about syncing when no folder is chosen at all', () => {
    expect(getSettings().syncRootNote).toBeNull()
  })

  it('reports the kind in the words the row shows, not the union member', () => {
    setConfig('library_root', join(homedir(), 'Documents/Musaeum'))
    setConfig(LIBRARY_KIND_KEY, 'local')
    const { value, source, detail } = getSettings().resolved.libraryKind
    expect(value).toBe('Local folder')
    expect(source).toBe('auto')
    expect(detail).toBe('Resolved from the folder when it was chosen')
  })
})

describe('saveSettings', () => {
  it('writes a valid value', () => {
    saveSettings({ smbUrl: 'smb://nas.local' })
    expect(getConfig('smb_url')).toBe('smb://nas.local')
  })

  it('clears a key when the field is blank, restoring auto-detection', () => {
    setConfig('smb_url', 'smb://nas.local')
    saveSettings({ smbUrl: '' })
    // Deleted, not stored as '' — every reader treats missing as "nothing named"
    expect(getConfig('smb_url')).toBeNull()
    expect(getSettings().resolved.smbUrl.source).toBe('none')
  })

  it('leaves fields that were not submitted alone', () => {
    setConfig('smb_url', 'smb://nas.local')
    saveSettings({ googleBooksApiKey: 'key-1' })
    expect(getConfig('smb_url')).toBe('smb://nas.local')
  })

  it.each([
    ['smbUrl', 'nas', /Not an SMB URL/],
    ['smbUrl', 'http://nas', /Not an SMB URL/],
    ['pythonPath', '/nope/python', /No Python interpreter at/],
    ['pythonPath', tmpdir(), /Not a file/]
  ])('rejects %s = %s', (field, value, message) => {
    expect(() => saveSettings({ [field]: value })).toThrow(message)
  })

  it('rejects an executable that is not a Python interpreter', () => {
    // Electron's own binary exists and runs, but reports no Python version
    expect(() => saveSettings({ pythonPath: process.execPath })).toThrow(
      /Could not read a version|did not run/
    )
  })

  it('writes nothing when any field in the batch fails validation', () => {
    expect(() => saveSettings({ smbUrl: 'smb://good', pythonPath: '/nope/python' })).toThrow()
    expect(getConfig('smb_url')).toBeNull()
  })

  it.runIf(hasVenv)('accepts a real interpreter and restarts the sidecar', () => {
    saveSettings({ pythonPath: VENV_PYTHON })
    expect(getConfig('python_path')).toBe(VENV_PYTHON)
    expect(sidecar.restartWhenIdle).toHaveBeenCalledTimes(1)
  })

  it('restarts the sidecar when the API key changes', () => {
    saveSettings({ googleBooksApiKey: 'key-1' })
    expect(sidecar.restartWhenIdle).toHaveBeenCalledTimes(1)
  })

  it('does not restart the sidecar on a no-op re-save', () => {
    setConfig('google_books_api_key', 'key-1')
    saveSettings({ googleBooksApiKey: 'key-1' })
    expect(sidecar.restartWhenIdle).not.toHaveBeenCalled()
  })

  it('asks for the restart that waits for the calls in flight, never the one that cancels them', () => {
    saveSettings({ googleBooksApiKey: 'key-1' })
    expect(sidecar.restartWhenIdle).toHaveBeenCalledTimes(1)
    expect(sidecar.restart).not.toHaveBeenCalled()
  })

  it('reports a restart that is still waiting, so the dialog can say the change is not in force yet', () => {
    expect(getSettings().sidecarRestartPending).toBe(false)
    vi.mocked(sidecar.isRestartPending).mockReturnValue(true)
    expect(getSettings().sidecarRestartPending).toBe(true)
  })

  it('does not restart the sidecar for settings it never reads', () => {
    saveSettings({ smbUrl: 'smb://nas.local' })
    expect(sidecar.restartWhenIdle).not.toHaveBeenCalled()
  })
})

/**
 * The ask panel's three fields.
 *
 * They are the first settings in this app that are *not* a path and not a
 * sidecar input: read per question, never at spawn time, so the restart rule
 * that governs the interpreter and the Google Books key must not reach them.
 */
describe('the ask panel settings', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('defaults the endpoint to a local model, and says it is local', () => {
    const { values, resolved } = getSettings()
    expect(values.aiBaseUrl).toBeNull()
    expect(resolved.aiBaseUrl).toMatchObject({ value: DEFAULT_AI_BASE_URL, source: 'default' })
    expect(resolved.aiBaseUrl.detail).toContain('nothing leaves this machine')
  })

  it('reports an unset model as unavailable rather than inventing one', () => {
    const { values, resolved } = getSettings()
    expect(values.aiModel).toBeNull()
    expect(resolved.aiModel).toMatchObject({ value: null, source: 'none' })
    expect(resolved.aiModel.detail).toMatch(/Unset/)
  })

  it('says plainly when a remote endpoint is the one receiving the payload', () => {
    setConfig(AI_CONFIG_KEYS.baseUrl, 'https://api.example.com/v1')
    setConfig(AI_CONFIG_KEYS.model, 'gpt-x')
    const { resolved } = getSettings()
    expect(resolved.aiBaseUrl.source).toBe('configured')
    expect(resolved.aiBaseUrl.detail).toContain('api.example.com receives what you send')
  })

  it('never echoes the AI key back in the resolved view', () => {
    setConfig(AI_CONFIG_KEYS.apiKey, 'sk-EXAMPLEKEY123456')
    const { values, resolved } = getSettings()
    expect(values.aiApiKey).toBe('sk-EXAMPLEKEY123456')
    expect(resolved.aiApiKey.value).toBeNull()
    expect(resolved.aiApiKey.source).toBe('configured')
    expect(resolved.aiApiKey.detail).toBe('sk-E••••3456')
    expect(resolved.aiApiKey.detail).not.toContain('EXAMPLEKEY')
  })

  it('inherits the AI key from the environment, marked env', () => {
    vi.stubEnv(AI_ENV_KEYS.apiKey, 'sk-from-environment-1234')
    const { resolved } = getSettings()
    expect(resolved.aiApiKey.source).toBe('env')
    expect(resolved.aiApiKey.detail).toBe('sk-f••••1234')
  })

  it('rejects an endpoint that is not an http(s) URL, writing nothing', () => {
    expect(() => saveSettings({ aiBaseUrl: 'localhost:11434' })).toThrow(/Not an endpoint URL/)
    expect(getConfig(AI_CONFIG_KEYS.baseUrl)).toBeNull()
  })

  it('writes and clears the AI fields without restarting the sidecar', () => {
    saveSettings({ aiBaseUrl: 'http://127.0.0.1:1234/v1', aiModel: 'llama3.2' })
    expect(getConfig(AI_CONFIG_KEYS.baseUrl)).toBe('http://127.0.0.1:1234/v1')
    expect(getConfig(AI_CONFIG_KEYS.model)).toBe('llama3.2')
    // Read per request: changing the endpoint must never bounce a hydration
    expect(sidecar.restartWhenIdle).not.toHaveBeenCalled()

    saveSettings({ aiModel: '' })
    expect(getConfig(AI_CONFIG_KEYS.model)).toBeNull()
    expect(getSettings().resolved.aiModel.source).toBe('none')
  })

  it('keeps the trailing-slash-free endpoint it validated', () => {
    saveSettings({ aiBaseUrl: 'http://127.0.0.1:11434/v1/' })
    expect(getConfig(AI_CONFIG_KEYS.baseUrl)).toBe('http://127.0.0.1:11434/v1/')
    // Stored as typed; normalized on read, so the client never builds `/v1//chat`
    expect(getSettings().resolved.aiBaseUrl.value).toBe('http://127.0.0.1:11434/v1')
  })
})

/**
 * The phone API, as the Settings row saves it and reads it (slice 2, AC27–28).
 *
 * The dialog's entry point is `saveSettingsAndApply` and its read path is
 * `getRestApiView`; both are decided here over the stubbed socket above, so the
 * cases are about the *row's* contract — what a save writes, when the listener
 * has to move, and what the row is handed — rather than about `node:http`.
 * Which address a phone can actually reach, and whether a bind is refused, is
 * `api/rest.test.ts`'s and slice 2's probe's business.
 */
describe('the phone API settings', () => {
  const PORT = '8798'
  const BIND = '127.0.0.1'

  /** The socket up and holding the values the four keys resolve to. */
  const listening = (): void => {
    setConfig(REST_API_CONFIG_KEYS.enabled, 'true')
    setConfig(REST_API_CONFIG_KEYS.port, PORT)
    setConfig(REST_API_CONFIG_KEYS.bind, BIND)
    socket.status = {
      state: 'listening',
      address: BIND,
      port: Number(PORT),
      reason: null,
      at: null
    }
  }

  it('writes the four keys and answers with the view the dialog should show (AC28)', async () => {
    // The key *set* is what decides "exactly the four keys and nothing else": four
    // reads by name cannot notice a fifth key being written alongside them.
    const keySet = () =>
      new Set(
        (getDb().prepare('SELECT key FROM app_config').all() as { key: string }[]).map(
          (row) => row.key
        )
      )
    const keysBefore = keySet()

    const view = await saveSettingsAndApply({
      restApiEnabled: 'true',
      restApiPort: PORT,
      restApiBind: BIND
    })

    expect(getConfig(REST_API_CONFIG_KEYS.enabled)).toBe('true')
    expect(getConfig(REST_API_CONFIG_KEYS.port)).toBe(PORT)
    expect(getConfig(REST_API_CONFIG_KEYS.bind)).toBe(BIND)
    // Generated on enable and never typed (D13): 32 random bytes, hex
    expect(getConfig(REST_API_CONFIG_KEYS.token)).toMatch(/^[0-9a-f]{64}$/)
    // The reply is composed *after* the write, so the dialog cannot re-render
    // from a value older than its own save
    expect(view.values.restApiEnabled).toBe('true')
    expect(view.values.restApiPort).toBe(PORT)
    expect(view.values.restApiToken).toBe(getConfig(REST_API_CONFIG_KEYS.token))

    const expected = new Set([
      ...keysBefore,
      REST_API_CONFIG_KEYS.enabled,
      REST_API_CONFIG_KEYS.port,
      REST_API_CONFIG_KEYS.bind,
      REST_API_CONFIG_KEYS.token
    ])
    expect([...keySet()].sort()).toEqual([...expected].sort())
  })

  it('starts the socket from off, and stops it again', async () => {
    // Enabling generates the token, and the token is one of the values the
    // socket captures — so the first enable takes the same path as any other
    // move: stop (a settled no-op while nothing of ours is on the wire), start.
    await saveSettingsAndApply({ restApiEnabled: 'true' })
    expect(socket.order).toEqual(['stop', 'start'])
    await saveSettingsAndApply({ restApiEnabled: 'false' })
    expect(socket.order).toEqual(['stop', 'start', 'stop'])
    // The credential survives disabling, so re-enabling hands the same one back
    expect(getConfig(REST_API_CONFIG_KEYS.token)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('keeps the token a later save finds, and generates one only on enable', async () => {
    await saveSettingsAndApply({ restApiEnabled: 'true' })
    const token = getConfig(REST_API_CONFIG_KEYS.token)

    await saveSettingsAndApply({ restApiEnabled: 'true' })
    expect(getConfig(REST_API_CONFIG_KEYS.token)).toBe(token)

    // A save that does not touch the flag never touches the credential — which
    // is why the row's switch sends no `restApiToken` at all: a blank one would
    // clear the token the phone is configured with.
    await saveSettingsAndApply({ restApiPort: '8799' })
    expect(getConfig(REST_API_CONFIG_KEYS.token)).toBe(token)
  })

  it('restarts a listening socket when a key it captured at creation moves', async () => {
    // The server captures the token, the port and the bind by closure when it is
    // created, so a save that changes one leaves a live socket serving the old
    // values — the pre-merge review's finding, and this slice's own work.
    listening()
    await saveSettingsAndApply({ restApiPort: '8799' })
    expect(socket.order).toEqual(['stop', 'start'])
  })

  it('leaves a listening socket alone for a save that moved nothing it captured', async () => {
    // The `sidecarAffected` rule one layer over: a re-save — of an unrelated
    // field, or of nothing at all — must not bounce the listener out from under
    // a download in flight.
    listening()
    await saveSettingsAndApply({ smbUrl: 'smb://nas.local' })
    expect(socket.order).toEqual([])
  })

  it('retries a listen that failed, because a save is the retry the owner has', async () => {
    listening()
    socket.status = {
      state: 'failed',
      address: BIND,
      port: Number(PORT),
      reason: `port ${PORT} is already in use on ${BIND} (EADDRINUSE)`,
      at: null
    }
    await saveSettingsAndApply({ smbUrl: 'smb://nas.local' })
    expect(socket.order).toEqual(['stop', 'start'])
  })

  it('rejects a bad port or bind without writing, and without moving the listener', async () => {
    listening()
    await expect(saveSettingsAndApply({ restApiPort: 'eighty' })).rejects.toThrow(/Not a port/)
    await expect(saveSettingsAndApply({ restApiBind: '0.0.0.0' })).rejects.toThrow(
      /Not a bind address/
    )
    expect(getConfig(REST_API_CONFIG_KEYS.port)).toBe(PORT)
    expect(getConfig(REST_API_CONFIG_KEYS.bind)).toBe(BIND)
    expect(socket.order).toEqual([])
  })

  it('deletes the port and the bind when they are cleared, so both go back to auto', async () => {
    setConfig(REST_API_CONFIG_KEYS.port, PORT)
    setConfig(REST_API_CONFIG_KEYS.bind, BIND)

    await saveSettingsAndApply({ restApiPort: '', restApiBind: '' })

    expect(getConfig(REST_API_CONFIG_KEYS.port)).toBeNull()
    expect(getConfig(REST_API_CONFIG_KEYS.bind)).toBeNull()
    // Nothing is left naming an address, so the resolver is free to choose the
    // tailnet one again. Asserted as "not an override" rather than by naming the
    // address: this machine's interfaces are not a fixture (`api/bind.test.ts`
    // decides the resolver over stub maps), and a case that read them would only
    // pass on a machine that is on a tailnet.
    expect(getRestApiView().addressSource).not.toBe('override')
  })

  it('builds the phone’s URL from the address in force, bracketing an IPv6 literal', () => {
    setConfig(REST_API_CONFIG_KEYS.bind, '::1')
    expect(getRestApiView().url).toBe(`http://[::1]:${DEFAULT_REST_API_PORT}`)

    setConfig(REST_API_CONFIG_KEYS.bind, BIND)
    setConfig(REST_API_CONFIG_KEYS.port, PORT)
    const view = getRestApiView()
    expect(view.url).toBe(`http://${BIND}:${PORT}`)
    expect(view.addressSource).toBe('override')
  })

  it('carries the resolver’s refusal where the URL would have been', () => {
    // A hand-edited row: validation never stores this, which is exactly why the
    // read path has to answer for it — the rule `theme_tokens` follows.
    setConfig(REST_API_CONFIG_KEYS.bind, '0.0.0.0')
    const view = getRestApiView()
    expect(view.url).toBeNull()
    expect(view.address).toBeNull()
    expect(view.addressReason).toMatch(/neither loopback nor a tailnet address/)
  })

  it('hands the row the socket’s own report, unchanged (AC27)', () => {
    socket.status = {
      state: 'failed',
      address: BIND,
      port: Number(PORT),
      reason: `port ${PORT} is already in use on ${BIND} (EADDRINUSE)`,
      at: '2026-09-22T12:00:00.000Z'
    }
    expect(getRestApiView().status).toEqual(socket.status)
  })

  it('keeps the row’s state union and the socket’s the same set of members (AC27)', () => {
    // The decider is `npm run typecheck`: `REST_API_STATES_AGREE` is typed so a
    // member added or removed on either side fails to compile. This case is here
    // so the claim has a name in the suite, and so the two source texts have to
    // agree as well as the types — the renderer cannot import the socket's union
    // across the bridge, so it is restated, and a restatement is what drifts.
    expect(REST_API_STATES_AGREE).toBe(true)

    const says = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8')
    const members = (source: string, name: string): string =>
      (source.match(new RegExp(`${name}\\s*=\\s*([^\\n]+)`))?.[1] ?? '').replace(/[\s']/g, '')

    expect(members(says('src/types/settings.types.ts'), 'RestApiListenState')).toBe(
      members(says('electron/main/api/rest.ts'), 'RestApiState')
    )
  })
})

/**
 * The OPDS catalog's settings: the phone API's four keys over again, under
 * their own names, with the same rules and the same listener sync — and wholly
 * independent of them (AC2.14). The `api/opds` module is a recorder here as
 * `api/rest` is above; no case opens a socket.
 */
describe('the OPDS settings', () => {
  const PORT = '8798'
  const BIND = '127.0.0.1'

  const listening = (): void => {
    setConfig(OPDS_CONFIG_KEYS.enabled, 'true')
    setConfig(OPDS_CONFIG_KEYS.port, PORT)
    setConfig(OPDS_CONFIG_KEYS.bind, BIND)
    opdsSocket.status = {
      state: 'listening',
      address: BIND,
      port: Number(PORT),
      reason: null,
      at: null
    }
  }

  it('accepts the flag only as true or false', async () => {
    await expect(saveSettingsAndApply({ opdsEnabled: 'yes' })).rejects.toThrow(/Not a flag/)
    await saveSettingsAndApply({ opdsEnabled: 'false' })
    expect(getConfig(OPDS_CONFIG_KEYS.enabled)).toBe('false')
  })

  it('validates the port as an integer in range', async () => {
    for (const bad of ['eighty', '80', '70000']) {
      await expect(saveSettingsAndApply({ opdsPort: bad })).rejects.toThrow(/Not a port/)
    }
    await saveSettingsAndApply({ opdsPort: '8789' })
    expect(getConfig(OPDS_CONFIG_KEYS.port)).toBe('8789')
  })

  describe('a port shared with the phone API', () => {
    const CLASH = /Port \d+ is set for both the phone API and the OPDS catalog/

    it('refuses an OPDS port equal to the stored phone API port, and writes nothing', () => {
      setConfig(REST_API_CONFIG_KEYS.port, '8799')
      // The enable rides in the same save: a refused save leaves no token behind either
      expect(() => saveSettings({ opdsPort: '8799', opdsEnabled: 'true' })).toThrow(CLASH)
      expect(getConfig(OPDS_CONFIG_KEYS.port)).toBeNull()
      expect(getConfig(OPDS_CONFIG_KEYS.enabled)).toBeNull()
      expect(getConfig(OPDS_CONFIG_KEYS.token)).toBeNull()
    })

    it('refuses a phone API port equal to the OPDS default when OPDS is blank', () => {
      expect(() => saveSettings({ restApiPort: String(DEFAULT_OPDS_PORT) })).toThrow(CLASH)
      expect(getConfig(REST_API_CONFIG_KEYS.port)).toBeNull()
    })

    it('refuses blanking the OPDS port onto a phone API port that holds its default', () => {
      setConfig(REST_API_CONFIG_KEYS.port, String(DEFAULT_OPDS_PORT))
      setConfig(OPDS_CONFIG_KEYS.port, '8790')
      expect(() => saveSettings({ opdsPort: '' })).toThrow(CLASH)
      expect(getConfig(OPDS_CONFIG_KEYS.port)).toBe('8790')
    })

    it('refuses both set to one port in one save', () => {
      expect(() => saveSettings({ restApiPort: '8800', opdsPort: '8800' })).toThrow(CLASH)
    })

    it('accepts a swap made in one save', () => {
      setConfig(REST_API_CONFIG_KEYS.port, '8800')
      setConfig(OPDS_CONFIG_KEYS.port, '8801')
      saveSettings({ restApiPort: '8801', opdsPort: '8800' })
      expect(getConfig(REST_API_CONFIG_KEYS.port)).toBe('8801')
      expect(getConfig(OPDS_CONFIG_KEYS.port)).toBe('8800')
    })

    it('leaves a save that touches neither port alone, even over a clash already stored', () => {
      setConfig(REST_API_CONFIG_KEYS.port, '8800')
      setConfig(OPDS_CONFIG_KEYS.port, '8800')
      saveSettings({ opdsEnabled: 'false' })
      expect(getConfig(OPDS_CONFIG_KEYS.enabled)).toBe('false')
    })
  })

  it('refuses a bind that is not loopback or tailnet, naming OPDS and the tailnet CIDR', async () => {
    await expect(saveSettingsAndApply({ opdsBind: '0.0.0.0' })).rejects.toThrow(
      /Not a bind address.*OPDS.*100\.64\.0\.0\/10/
    )
    await expect(saveSettingsAndApply({ opdsBind: '192.168.1.10' })).rejects.toThrow(
      /Not a bind address/
    )
    await saveSettingsAndApply({ opdsBind: '127.0.0.1' })
    await saveSettingsAndApply({ opdsBind: '100.64.0.9' })
    expect(getConfig(OPDS_CONFIG_KEYS.bind)).toBe('100.64.0.9')
  })

  it('words the missing-address reason for the OPDS key, not the phone API’s', () => {
    const none: InterfaceMap = { lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] }
    const view = getOpdsView(none)
    expect(view.url).toBeNull()
    expect(view.addressReason).toContain('opds_bind')
    expect(view.addressReason).not.toContain('rest_api')

    setConfig(OPDS_CONFIG_KEYS.bind, '0.0.0.0')
    const refused = getOpdsView(none)
    expect(refused.addressReason).toContain('opds_bind')
    expect(refused.addressReason).not.toContain('rest_api')
  })

  it('rejects a bad token without echoing it, and a blank deletes the key', () => {
    let message = ''
    try {
      saveSettings({ opdsToken: 'has space in it!!' })
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toMatch(/Not a token/)
    expect(message).not.toContain('has space')
    expect(() => saveSettings({ opdsToken: 'short' })).toThrow(/Not a token/)

    setConfig(OPDS_CONFIG_KEYS.token, 'a'.repeat(32))
    saveSettings({ opdsToken: null })
    expect(getConfig(OPDS_CONFIG_KEYS.token)).toBeNull()
  })

  it('generates a token on enable, keeps it on re-enable, and leaves none behind on a rejected save', async () => {
    await expect(saveSettingsAndApply({ opdsEnabled: 'true', opdsPort: 'eighty' })).rejects.toThrow(
      /Not a port/
    )
    expect(getConfig(OPDS_CONFIG_KEYS.token)).toBeNull()

    await saveSettingsAndApply({ opdsEnabled: 'true' })
    const token = getConfig(OPDS_CONFIG_KEYS.token)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    await saveSettingsAndApply({ opdsEnabled: 'true' })
    expect(getConfig(OPDS_CONFIG_KEYS.token)).toBe(token)
    await saveSettingsAndApply({ opdsEnabled: 'false' })
    expect(getConfig(OPDS_CONFIG_KEYS.token)).toBe(token)
    expect(getSettings().values.opdsToken).toBe(token)
  })

  it('resolves a hand-edited bad port to the default', () => {
    setConfig(OPDS_CONFIG_KEYS.port, 'banana')
    expect(resolveOpdsConfig().port).toBe(DEFAULT_OPDS_PORT)
    expect(DEFAULT_OPDS_PORT).toBe(8789)
    setConfig(OPDS_CONFIG_KEYS.port, '9000')
    expect(resolveOpdsConfig().port).toBe(9000)
  })

  it('builds the URL from an injected tailnet interface', () => {
    const tailnet = {
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      utun9: [{ address: '100.64.0.1', family: 'IPv4', internal: false }]
    } as unknown as InterfaceMap
    expect(getOpdsView(tailnet).url).toBe('http://100.64.0.1:8789/opds')
    expect(new URL(getOpdsView(tailnet).url ?? '').pathname).toBe('/opds')
    expect(getOpdsView(tailnet).addressSource).toBe('tailnet')
  })

  it('stops then starts the listener when first enabled and when the port moves', async () => {
    await saveSettingsAndApply({ opdsEnabled: 'true' })
    expect(opdsSocket.order).toEqual(['stop', 'start'])
    opdsSocket.order.length = 0
    listening()
    await saveSettingsAndApply({ opdsPort: '8799' })
    expect(opdsSocket.order).toEqual(['stop', 'start'])
  })

  it('stops the listener when disabled', async () => {
    listening()
    await saveSettingsAndApply({ opdsEnabled: 'false' })
    expect(opdsSocket.order).toEqual(['stop'])
  })

  it('leaves a listening socket alone for an unrelated re-save', async () => {
    listening()
    await saveSettingsAndApply({ smbUrl: 'smb://nas.local' })
    expect(opdsSocket.order).toEqual([])
  })

  it('retries a failed listen on any save', async () => {
    listening()
    opdsSocket.status = { ...opdsSocket.status, state: 'failed', reason: 'in use' }
    await saveSettingsAndApply({ smbUrl: 'smb://nas.local' })
    expect(opdsSocket.order).toEqual(['stop', 'start'])
  })

  it('hands the row the socket’s own report and keeps the union in agreement', () => {
    opdsSocket.status = { state: 'failed', address: BIND, port: 1, reason: 'x', at: null }
    expect(getOpdsView().status).toEqual(opdsSocket.status)
    expect(OPDS_STATES_AGREE).toBe(true)
  })

  it('is independent of the phone API in both directions (AC2.14)', async () => {
    // The flag may be seeded by the schema, so compare before and after
    const restFlag = getConfig(REST_API_CONFIG_KEYS.enabled)
    await saveSettingsAndApply({ opdsEnabled: 'true' })
    expect(getConfig(REST_API_CONFIG_KEYS.enabled)).toBe(restFlag)
    expect(getConfig(REST_API_CONFIG_KEYS.token)).toBeNull()
    expect(socket.status.state).toBe('disabled')

    const opdsToken = getConfig(OPDS_CONFIG_KEYS.token)
    await saveSettingsAndApply({ restApiEnabled: 'true' })
    expect(getConfig(OPDS_CONFIG_KEYS.token)).toBe(opdsToken)
    expect(getConfig(OPDS_CONFIG_KEYS.enabled)).toBe('true')
    expect(getConfig(REST_API_CONFIG_KEYS.token)).not.toBe(opdsToken)
    expect(getConfig(REST_API_CONFIG_KEYS.token)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('the book-text settings', () => {
  it('refuses a negative or non-numeric threshold', () => {
    expect(() => saveSettings({ aiBookThresholdUsd: '-1' })).toThrow(/^Not an amount: /)
    expect(() => saveSettings({ aiBookThresholdUsd: 'lots' })).toThrow(/^Not an amount: /)
  })

  it('refuses overrides that are not an object of numbers', () => {
    const bad = [
      '[1]',
      'nope',
      '{"m": 5}',
      '{"m": {"contextWindow": "big"}}',
      '{"m": {"contextWindow": -1}}',
      '{"m": {"mystery": 1}}'
    ]
    for (const value of bad) {
      expect(() => saveSettings({ aiModelOverrides: value })).toThrow(
        /^Not a valid set of model figures: /
      )
    }
  })

  it('saves and reads both keys, and blank clears them', () => {
    saveSettings({
      aiBookThresholdUsd: '0.25',
      aiModelOverrides: '{"m":{"contextWindow":1000,"inputPerMTok":0}}'
    })
    const { values } = getSettings()
    expect(values.aiBookThresholdUsd).toBe('0.25')
    expect(values.aiModelOverrides).toBe('{"m":{"contextWindow":1000,"inputPerMTok":0}}')
    saveSettings({ aiBookThresholdUsd: '', aiModelOverrides: '' })
    expect(getConfig('ai_book_threshold_usd')).toBeNull()
    expect(getConfig('ai_model_overrides')).toBeNull()
  })
})
