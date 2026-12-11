import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PythonEnvProgress } from '@shared/settings.types'

/**
 * Settings → Tools → Try again. The setup itself is `python-env.test.ts`'s and
 * the restart's timing is `sidecar.test.ts`'s; this file pins what the retry
 * adds between them: progress on the launch's event, a restart only after a
 * success, a ready that clears a failure the setup did not report on, and one
 * run for two clicks.
 */

type Result = { ok: true; python: string } | { ok: false; reason: string }

const env = vi.hoisted(() => ({
  ensurePythonEnv: vi.fn<(onProgress: (p: PythonEnvProgress) => void) => Promise<Result>>()
}))
const events = vi.hoisted(() => ({ broadcast: vi.fn() }))
const sidecar = vi.hoisted(() => ({ restartWhenIdle: vi.fn() }))

vi.mock('./python-env', () => env)
vi.mock('./events', () => events)
vi.mock('./sidecar', () => sidecar)

type Engine = typeof import('./metadata-engine')
let setUpPythonEnvAgain: Engine['setUpPythonEnvAgain']

const READY = { stage: 'ready', message: 'Metadata engine ready' }

beforeEach(async () => {
  // A fresh module per case, so a run one case leaves in flight cannot answer
  // for the next
  vi.resetModules()
  ;({ setUpPythonEnvAgain } = await import('./metadata-engine'))
  env.ensurePythonEnv.mockReset()
  events.broadcast.mockReset()
  sidecar.restartWhenIdle.mockReset()
})

describe('setUpPythonEnvAgain', () => {
  it('restarts the sidecar after a success, and says the engine is ready', async () => {
    env.ensurePythonEnv.mockResolvedValue({ ok: true, python: '/venv/bin/python' })

    await expect(setUpPythonEnvAgain()).resolves.toBe(true)

    expect(sidecar.restartWhenIdle).toHaveBeenCalledTimes(1)
    // Even with no progress from the setup: that path is silent, and the
    // renderer would otherwise keep the old failure
    expect(events.broadcast).toHaveBeenCalledWith('pythonEnvProgress', READY)
  })

  it('leaves the sidecar alone after a failure', async () => {
    env.ensurePythonEnv.mockResolvedValue({ ok: false, reason: 'no network' })

    await expect(setUpPythonEnvAgain()).resolves.toBe(false)

    expect(sidecar.restartWhenIdle).not.toHaveBeenCalled()
    expect(events.broadcast).not.toHaveBeenCalledWith('pythonEnvProgress', READY)
  })

  it('reports the setup’s progress on the launch’s own event', async () => {
    const installing: PythonEnvProgress = { stage: 'installing', message: 'Installing…' }
    env.ensurePythonEnv.mockImplementation(async (onProgress) => {
      onProgress(installing)
      return { ok: false, reason: 'pip failed' }
    })

    await setUpPythonEnvAgain()

    expect(events.broadcast).toHaveBeenCalledWith('pythonEnvProgress', installing)
  })

  it('runs once, and restarts once, for two clicks', async () => {
    let finish: (result: Result) => void = () => undefined
    env.ensurePythonEnv.mockImplementation(() => new Promise((resolve) => (finish = resolve)))

    const first = setUpPythonEnvAgain()
    const second = setUpPythonEnvAgain()
    finish({ ok: true, python: '/venv/bin/python' })

    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(env.ensurePythonEnv).toHaveBeenCalledTimes(1)
    expect(sidecar.restartWhenIdle).toHaveBeenCalledTimes(1)
  })

  it('runs again on a later click, once the first has settled', async () => {
    env.ensurePythonEnv.mockResolvedValue({ ok: false, reason: 'no network' })

    await setUpPythonEnvAgain()
    await setUpPythonEnvAgain()

    expect(env.ensurePythonEnv).toHaveBeenCalledTimes(2)
  })
})
