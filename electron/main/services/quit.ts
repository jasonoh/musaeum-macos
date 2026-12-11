/**
 * Electron's async-shutdown handshake for `before-quit`, extracted so the
 * guard logic is unit-testable without a real Electron app.
 *
 * `before-quit` fires before `will-quit`, and `will-quit` fires before the
 * process actually exits — but a synchronous `before-quit` handler cannot
 * `await` anything: the quit proceeds regardless. To flush reading position
 * to the NAS before the database closes (`teardown` calls `sealDb`), the
 * first call to the returned handler must call `event.preventDefault()`,
 * run `flush`, and then call `quit()` again — which re-fires `before-quit`.
 *
 * The `flushed` guard is what stops that re-entry from looping: on the
 * second call it is already true, so the handler skips straight to
 * `teardown` without calling `preventDefault` or `quit` again, letting the
 * quit complete. Without the guard, `quit()` would re-invoke this same
 * handler, which would `preventDefault` again forever.
 *
 * Two things run before the flush is allowed to start: `quiesce`, which stops
 * whatever could begin new work inside the flush window (the inbox watcher,
 * the device poll, the NAS health checks), and a microtask hop, so a `flush`
 * that throws synchronously is a rejection like any other. Without the hop,
 * that throw escaped with `flushing` already true and `flushed` still false —
 * and every later ⌘Q took the early return, so the app could never quit.
 *
 * **The second quit() waits for a task.** Electron's `Browser::Quit()` is
 * `is_quitting_ = HandleBeforeQuit()`, and when the quit starts from a native
 * task — SIGTERM, SIGINT, SIGHUP, or anything else that does not begin in JS
 * — Node drains the microtask queue when the `before-quit` emit returns,
 * which is *inside* that assignment. A flush that settles at once (nothing
 * pending) used to run this chain to `quit()` right there: the inner call set
 * `is_quitting_` and closed the windows, then the outer call stored its own
 * answer over it (`false`, the first event having been prevented), so the
 * closed window raised `window-all-closed` instead of `will-quit` and the app
 * stayed running with no windows. Measured 2026-12-11 with `kill -TERM` on
 * the main process, on Electron 44.12.1 and 45.7.0 alike; a `setTimeout`
 * lands after the outer call has returned.
 */

export interface QuitFlushDeps {
  /** Bounded by its own timeout upstream — this module does not add one. */
  flush: () => Promise<void>
  /** Stop new work from starting during the flush: watchers, polls, timers. */
  quiesce: () => void
  /** Synchronous teardown: stop the sidecar, seal the database. */
  teardown: () => void
  quit: () => void
}

export interface PreventableEvent {
  preventDefault(): void
}

export function createBeforeQuitHandler(deps: QuitFlushDeps): (event: PreventableEvent) => void {
  let flushed = false
  let flushing = false
  return (event) => {
    if (!flushed) {
      event.preventDefault()
      // A second ⌘Q inside the flush window must not start a second flush (and
      // a second quit()): the first one's `finally` is the only way out.
      if (flushing) return
      flushing = true
      void Promise.resolve()
        .then(() => deps.quiesce())
        .catch((err) => console.error('[quit] quiesce failed:', err))
        .then(() => deps.flush())
        .catch((err) => console.error('[quit] flush failed:', err))
        .finally(() => {
          flushed = true
          // A task, not a microtask: see "The second quit() waits for a task" above
          setTimeout(() => deps.quit(), 0)
        })
      return
    }
    deps.teardown()
  }
}
