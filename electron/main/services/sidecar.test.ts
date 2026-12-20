import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The sidecar bridge's restart, driven against a fake process: `spawn` hands
 * back an emitter whose stdin records each request, so a case can answer one
 * call at a time and see exactly when the old process is killed and the next
 * one spawned. No Python runs here — what a real interpreter does with the
 * config is `settings.test.ts`'s (the venv-gated cases) and the live check's.
 */

interface FakeProcess extends EventEmitter {
  stdin: { write: (line: string) => boolean }
  stdout: EventEmitter
  stderr: EventEmitter
  kill: ReturnType<typeof vi.fn>
  /** The ids of the requests written to this process, in order. */
  ids: string[]
}

const spawned: FakeProcess[] = []

function fakeProcess(): FakeProcess {
  const p = new EventEmitter() as FakeProcess
  p.ids = []
  p.stdin = {
    write: (line: string) => {
      p.ids.push((JSON.parse(line) as { id: string }).id)
      return true
    }
  }
  p.stdout = new EventEmitter()
  p.stderr = new EventEmitter()
  p.kill = vi.fn()
  return p
}

vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    const p = fakeProcess()
    spawned.push(p)
    return p
  })
}))
vi.mock('./db', () => ({ getConfig: vi.fn(() => null) }))
vi.mock('./python-env', () => ({
  resolvePython: vi.fn(() => ({ path: '/usr/bin/python3', source: 'auto' })),
  sidecarDir: vi.fn(() => '/tmp/sidecar')
}))

type Sidecar = typeof import('./sidecar')
let sidecar: Sidecar

/** Answer request `id` on process `p`, as Python would: one JSON line on stdout. */
function reply(p: FakeProcess, id: string, body: Record<string, unknown>): void {
  p.stdout.emit('data', Buffer.from(JSON.stringify({ id, ...body }) + '\n'))
}

beforeEach(async () => {
  spawned.length = 0
  // The bridge keeps its process and its pending calls at module level, so
  // each case gets a fresh copy
  vi.resetModules()
  sidecar = await import('./sidecar')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  sidecar.stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('restartWhenIdle (triage item 16)', () => {
  it('restarts at once when nothing is in flight', () => {
    sidecar.start()
    const [first] = spawned

    expect(sidecar.restartWhenIdle()).toBe('restarted')

    expect(first!.kill).toHaveBeenCalledTimes(1)
    expect(spawned).toHaveLength(2)
  })

  it('lets a call in flight finish, then restarts', async () => {
    sidecar.start()
    const [first] = spawned
    const answer = sidecar.call('hydrate_metadata', {})

    expect(sidecar.restartWhenIdle()).toBe('pending')
    expect(sidecar.isRestartPending()).toBe(true)
    // The point: the work in flight is not cancelled by the save
    expect(first!.kill).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(1)

    reply(first!, first!.ids[0]!, { result: { title: 'Dune' } })

    await expect(answer).resolves.toEqual({ title: 'Dune' })
    expect(first!.kill).toHaveBeenCalledTimes(1)
    expect(spawned).toHaveLength(2)
    expect(sidecar.isRestartPending()).toBe(false)
  })

  it('waits for the last call in flight, not the first', async () => {
    sidecar.start()
    const [first] = spawned
    const one = sidecar.call('extract_epub_metadata', {})
    const two = sidecar.call('convert_format', {})
    sidecar.restartWhenIdle()

    // An error settles a call as surely as a result does
    reply(first!, first!.ids[0]!, { error: { message: 'not a zip file' } })
    await expect(one).rejects.toThrow('not a zip file')
    expect(first!.kill).not.toHaveBeenCalled()

    reply(first!, first!.ids[1]!, { result: { ok: true } })
    await expect(two).resolves.toEqual({ ok: true })
    expect(first!.kill).toHaveBeenCalledTimes(1)
    expect(spawned).toHaveLength(2)
  })

  it('counts a call that timed out as settled', async () => {
    vi.useFakeTimers()
    sidecar.start()
    const [first] = spawned
    const answer = sidecar.call('reflow_pdf', {}, 1_000)
    sidecar.restartWhenIdle()

    const settled = expect(answer).rejects.toThrow(/timed out/)
    vi.advanceTimersByTime(1_000)
    await settled

    expect(first!.kill).toHaveBeenCalledTimes(1)
    expect(spawned).toHaveLength(2)
  })

  it('has nothing left to do when the waiting process exits on its own', async () => {
    vi.useFakeTimers()
    sidecar.start()
    const [first] = spawned
    const answer = sidecar.call('hydrate_metadata', {})
    sidecar.restartWhenIdle()

    first!.emit('exit', 1)
    await expect(answer).rejects.toThrow('Sidecar process exited')
    // The crash path respawns, and a fresh spawn reads the config as it stands
    vi.advanceTimersByTime(1_000)
    expect(spawned).toHaveLength(2)
    const second = spawned[1]!

    const next = sidecar.call('hydrate_metadata', {})
    reply(second, second.ids[0]!, { result: {} })
    await next

    // So the new process is not bounced for a change it already runs under
    expect(second.kill).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(2)
  })
})

describe('what the process is started with', () => {
  it('tells Python to write no bytecode, so nothing lands inside a signed bundle', async () => {
    const { spawn } = await import('child_process')
    vi.mocked(spawn).mockClear()
    sidecar.start()
    expect(vi.mocked(spawn).mock.calls[0]?.[2]?.env).toMatchObject({
      PYTHONDONTWRITEBYTECODE: '1'
    })
  })
})

describe('quitting (a start that lands after teardown)', () => {
  it('starts nothing after shutdown, and never reads the config', async () => {
    const { resolvePython } = await import('./python-env')
    sidecar.shutdown()
    vi.mocked(resolvePython).mockClear()

    // The first-run bootstrap settling after quit's teardown calls exactly this
    expect(sidecar.start()).toBe(false)
    expect(resolvePython).not.toHaveBeenCalled()
    expect(spawned).toHaveLength(0)
  })

  it('cancels a crash-restart that was already scheduled when it stops', () => {
    vi.useFakeTimers()
    sidecar.start()
    spawned[0]!.emit('exit', 1)
    sidecar.stop()

    vi.advanceTimersByTime(10_000)
    expect(spawned).toHaveLength(1)
  })
})
