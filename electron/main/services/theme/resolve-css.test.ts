import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The resolver's timeout path and its window identity (`tasks.md` → Theming,
 * "Debt left by slice 6"; triage item 44b). Until this file the timeout had no
 * decider: no fixture makes Chromium's read hang, so neither the suite nor the
 * probe (`scripts/theme-resolver-probe.ts`) reached it.
 *
 * The window is a fake, because `npm test` runs Electron-as-Node, where there is
 * no `BrowserWindow`. What it stands in for is only the surface `resolve-css.ts`
 * calls: `loadURL`, `isDestroyed`, `destroy`, and `webContents`'
 * `executeJavaScript`, `stop` and `setWindowOpenHandler`. A read that hangs is an
 * `executeJavaScript` that never settles; the 3 s are driven by fake timers. What
 * a real theme resolves to stays the probe's.
 */

const windows = vi.hoisted(() => ({
  made: [] as FakeWindow[],
  read: null as (() => Promise<unknown>) | null
}))

interface FakeWindow {
  loadURL: ReturnType<typeof vi.fn>
  isDestroyed: () => boolean
  destroy: ReturnType<typeof vi.fn>
  webContents: {
    executeJavaScript: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
    setWindowOpenHandler: ReturnType<typeof vi.fn>
  }
}

vi.mock('electron', () => {
  class BrowserWindow {
    loadURL = vi.fn(async () => undefined)
    destroy = vi.fn()
    isDestroyed = (): boolean => false
    webContents = {
      // Each read asks the case what the page answers; by default it never does
      executeJavaScript: vi.fn(() => (windows.read ? windows.read() : new Promise(() => {}))),
      stop: vi.fn(),
      setWindowOpenHandler: vi.fn()
    }
    constructor() {
      windows.made.push(this as unknown as FakeWindow)
    }
  }
  const session = {
    fromPartition: () => ({ webRequest: { onBeforeRequest: vi.fn() } })
  }
  return { BrowserWindow, session }
})

let dir: string
let path: string
/** The module is re-imported per case: the window it creates is module state. */
let resolver: typeof import('./resolve-css')

beforeEach(async () => {
  windows.made.length = 0
  windows.read = null
  vi.resetModules()
  resolver = await import('./resolve-css')
  dir = mkdtempSync(join(tmpdir(), 'musaeum-resolver-'))
  mkdirSync(join(dir, 'Hanging'))
  path = join(dir, 'Hanging', 'theme.css')
  writeFileSync(path, 'body.theme-dark { --background-primary: #101010; }')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

/** Start a resolve and note when it settles, so a case can ask "not yet?". */
function start(): {
  settled: () => boolean
  result: ReturnType<typeof resolver.resolveObsidianFile>
} {
  let done = false
  const result = resolver.resolveObsidianFile(path)
  void result.then(() => (done = true))
  return { settled: () => done, result }
}

/**
 * Let the file read and the window's creation finish, without moving the clock.
 * Not `vi.waitFor`: under fake timers it advances them itself, which would spend
 * the very seconds a case is counting. `setImmediate` is left real.
 */
async function untilTheReadIsAsked(): Promise<void> {
  for (let turn = 0; turn < 200; turn++) {
    if (windows.made[0]?.webContents.executeJavaScript.mock.calls.length) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('the resolver never asked the page for its read')
}

describe('a read that never answers (READ_TIMEOUT_MS)', () => {
  it('gives up at three seconds, not before, with a reason naming the file', async () => {
    const run = start()
    await untilTheReadIsAsked()

    await vi.advanceTimersByTimeAsync(2999)
    expect(run.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(await run.result).toEqual({ ok: false, reason: `${path} timed out after 3s` })
  })

  it('resets the window to its own document and never destroys it (D1)', async () => {
    const run = start()
    await untilTheReadIsAsked()
    await vi.advanceTimersByTimeAsync(3000)
    await run.result

    const win = windows.made[0]!
    expect(win.webContents.stop).toHaveBeenCalledTimes(1)
    // Created with the resolver document, and reloaded with the same one: not
    // about:blank, whose page would carry none of the CSP layer
    expect(win.loadURL).toHaveBeenCalledTimes(2)
    expect(win.loadURL.mock.calls[1]![0]).toBe(win.loadURL.mock.calls[0]![0])
    expect(win.destroy).not.toHaveBeenCalled()
  })

  it('reads the next file in the same window', async () => {
    const first = start()
    await untilTheReadIsAsked()
    await vi.advanceTimersByTimeAsync(3000)
    await first.result

    // The page answers this time, with nothing a palette can be made of
    windows.read = async () => ({})
    const second = await resolver.resolveObsidianFile(path)

    expect(windows.made).toHaveLength(1)
    expect(windows.made[0]!.webContents.executeJavaScript).toHaveBeenCalledTimes(2)
    expect(second.ok).toBe(false)
    expect(second.ok ? '' : second.reason).not.toMatch(/timed out/)
  })

  it('keeps the timeout as the reason when the reset itself fails', async () => {
    const run = start()
    await untilTheReadIsAsked()
    windows.made[0]!.loadURL.mockRejectedValueOnce(new Error('ERR_ABORTED'))
    await vi.advanceTimersByTimeAsync(3000)

    expect(await run.result).toEqual({ ok: false, reason: `${path} timed out after 3s` })
  })

  it('leaves no timer behind when the page answers in time', async () => {
    windows.read = async () => ({})
    await resolver.resolveObsidianFile(path)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('isResolverWindow', () => {
  it('is true for the resolver’s own window and false for any other', async () => {
    windows.read = async () => ({})
    await resolver.resolveObsidianFile(path)
    const [win] = windows.made
    const { BrowserWindow } = await import('electron')
    const other = new BrowserWindow()

    expect(resolver.isResolverWindow(win as never)).toBe(true)
    expect(resolver.isResolverWindow(other)).toBe(false)
  })
})
