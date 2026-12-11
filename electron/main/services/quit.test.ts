import { describe, expect, it, vi } from 'vitest'
import { createBeforeQuitHandler } from './quit'

/**
 * Enough microtask turns for the handler's chain to settle, and then one task:
 * `quit()` is deliberately scheduled as a task, not run in the chain.
 */
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function makeEvent() {
  return { preventDefault: vi.fn() }
}

describe('createBeforeQuitHandler', () => {
  it('prevents the first quit and does not tear down yet', () => {
    const teardown = vi.fn()
    const quit = vi.fn()
    const handler = createBeforeQuitHandler({
      quiesce: vi.fn(),
      flush: () => new Promise(() => undefined), // never resolves in this test
      teardown,
      quit
    })
    const event = makeEvent()

    handler(event)

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(teardown).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })

  it('quits (and only then) once flush settles, without tearing down itself', async () => {
    const teardown = vi.fn()
    const quit = vi.fn()
    const handler = createBeforeQuitHandler({
      quiesce: vi.fn(),
      flush: () => Promise.resolve(),
      teardown,
      quit
    })

    handler(makeEvent())
    await settle()

    expect(quit).toHaveBeenCalledTimes(1)
    expect(teardown).not.toHaveBeenCalled()
  })

  it('a second quit inside the flush window prevents default and starts no second flush', async () => {
    const flush = vi.fn(() => new Promise<void>(() => undefined))
    const quit = vi.fn()
    const teardown = vi.fn()
    const handler = createBeforeQuitHandler({ flush, quiesce: vi.fn(), teardown, quit })

    handler(makeEvent())
    const second = makeEvent()
    handler(second)
    await settle()

    expect(flush).toHaveBeenCalledTimes(1)
    expect(second.preventDefault).toHaveBeenCalledTimes(1)
    expect(teardown).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })

  it('runs teardown without preventing default on the second (re-entrant) call', async () => {
    const teardown = vi.fn()
    const quit = vi.fn()
    const handler = createBeforeQuitHandler({
      quiesce: vi.fn(),
      flush: () => Promise.resolve(),
      teardown,
      quit
    })

    handler(makeEvent())
    await settle()
    expect(quit).toHaveBeenCalledTimes(1)

    // Electron re-fires before-quit because quit() was called from inside
    // the first handler invocation — simulate that second, real dispatch.
    const secondEvent = makeEvent()
    handler(secondEvent)

    expect(secondEvent.preventDefault).not.toHaveBeenCalled()
    expect(teardown).toHaveBeenCalledTimes(1)
    // Must not call quit() again — that is exactly what would loop forever.
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('never loops: quit() is called at most once no matter how many times the handler re-enters', async () => {
    const teardown = vi.fn()
    let quitCalls = 0
    const handler = createBeforeQuitHandler({
      quiesce: vi.fn(),
      flush: () => Promise.resolve(),
      teardown,
      // A pathological quit() that (unrealistically) re-invokes the handler
      // synchronously, the way a bug in the guard would manifest as a loop.
      quit: () => {
        quitCalls += 1
        if (quitCalls < 5) handler(makeEvent())
      }
    })

    handler(makeEvent())
    await settle()

    // The guard flips to true before quit() is invoked, so even a
    // self-re-entrant quit() only ever reaches the teardown branch.
    expect(quitCalls).toBe(1)
    expect(teardown).toHaveBeenCalledTimes(1)
  })

  it('proceeds to quit even when flush rejects, logging rather than throwing', async () => {
    const teardown = vi.fn()
    const quit = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const handler = createBeforeQuitHandler({
        quiesce: vi.fn(),
        flush: () => Promise.reject(new Error('NAS write failed')),
        teardown,
        quit
      })

      handler(makeEvent())
      await settle()

      expect(quit).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('stops new work before the flush starts, and only once', async () => {
    const order: string[] = []
    const handler = createBeforeQuitHandler({
      quiesce: () => order.push('quiesce'),
      flush: async () => {
        order.push('flush')
      },
      teardown: () => order.push('teardown'),
      quit: () => order.push('quit')
    })

    handler(makeEvent())
    handler(makeEvent()) // a second ⌘Q inside the window
    await settle()

    expect(order).toEqual(['quiesce', 'flush', 'quit'])
  })

  /**
   * `flushing` is already true when `flush` is called. A synchronous throw
   * that escaped the handler left it true with `flushed` still false, so
   * every later ⌘Q took the early return and the app could never quit.
   */
  it('still quits when flush throws synchronously', async () => {
    const quit = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const handler = createBeforeQuitHandler({
        quiesce: vi.fn(),
        flush: () => {
          throw new Error('sync boom')
        },
        teardown: vi.fn(),
        quit
      })

      expect(() => handler(makeEvent())).not.toThrow()
      await settle()

      expect(quit).toHaveBeenCalledTimes(1)
    } finally {
      errorSpy.mockRestore()
    }
  })

  /**
   * Electron's `Browser::Quit()`, modelled: `is_quitting_ = HandleBeforeQuit()`.
   * Started from a native task (SIGTERM), Node drains microtasks when the
   * `before-quit` emit returns — before the assignment lands. Called from JS
   * (the handshake's own `quit()`), nothing drains and the assignment is
   * immediate. Measured live 2026-12-11: a `quit()` inside that drain is
   * overwritten, and the app stays up with no windows.
   */
  it('finishes a quit that Electron started from a native task (SIGTERM)', async () => {
    let isQuitting = false
    const teardown = vi.fn()
    const handler = createBeforeQuitHandler({
      quiesce: vi.fn(),
      flush: () => Promise.resolve(),
      teardown,
      quit: () => {
        if (isQuitting) return
        const event = makeEvent()
        handler(event)
        isQuitting = event.preventDefault.mock.calls.length === 0
      }
    })

    const signalled = makeEvent()
    handler(signalled)
    for (let i = 0; i < 20; i++) await Promise.resolve() // the drain inside Quit()
    isQuitting = signalled.preventDefault.mock.calls.length === 0
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(isQuitting).toBe(true)
    expect(teardown).toHaveBeenCalledTimes(1)
  })
})
