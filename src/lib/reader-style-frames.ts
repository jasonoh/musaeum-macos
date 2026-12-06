/**
 * Cancels the animation frame the vendored paginator's `setStyles` queues, so a reader
 * closed straight after a style write does not run it against a torn-down view
 * (`docs/invariants/reader.md`, *the teardown order*).
 *
 * `paginator.js`'s `setStyles` ends in a `requestAnimationFrame` whose callback reads
 * `this.#view.document`. Two things take that away before the frame: `destroy()` sets
 * `#view` to null, and closing the reader unmounts the container, which detaches the
 * iframe and nulls its document. Either way the callback throws a `TypeError` from a
 * frame callback with nothing of ours on the stack (measured live: `reading
 * 'document'` after `close()`, `reading 'defaultView'` after an unmount). Deferring
 * the close cannot help with the second, and `vendor/foliate-js/` is never edited
 * (invariant 11), so the one thing left is to see to it that the callback never runs:
 * the callback only repaints the background of a view that is going away.
 *
 * **How.** `during(fn)` runs a style write with `requestAnimationFrame` swapped for a
 * recorder, for exactly the synchronous extent of `fn`, and `cancel()` cancels whatever
 * was recorded and has not yet run. The swap is the cost of not editing the vendor;
 * nothing else runs inside `fn`, and it is restored in a `finally`.
 *
 * **The promise on the next line.** `setStyles` also runs `fonts.ready.then(() =>
 * this.#view.expand())`. That settles after the layout the style write caused, which
 * measured live is after a reader has been closed (`reading 'expand'`, an unhandled
 * rejection), and a promise cannot be cancelled. So `cancel()` also arms, for
 * `GRACE_MS`, a listener that marks exactly that rejection handled: a `TypeError`
 * reading `expand`, `document` or `defaultView` off null. It is narrow on purpose —
 * a window, a type and a message — because it hides a console error, and it would be
 * wrong to hide any other.
 */
export interface FrameScope {
  requestAnimationFrame(callback: (time: number) => void): number
  cancelAnimationFrame(id: number): void
  addEventListener(type: 'unhandledrejection', listener: (event: Event) => void): void
  removeEventListener(type: 'unhandledrejection', listener: (event: Event) => void): void
  setTimeout(callback: () => void, ms: number): unknown
}

/** How long after a teardown the paginator's `fonts.ready` callback may still land. */
export const GRACE_MS = 2000

const TEARDOWN_READS = /Cannot read properties of null \(reading '(expand|document|defaultView)'\)/

/** The paginator's own callback reading a view that has been torn down since. */
export function isPaginatorTeardownRejection(reason: unknown): boolean {
  return reason instanceof TypeError && TEARDOWN_READS.test(reason.message)
}

export interface StyleFrames {
  /** Run a style write, recording the frames it requests. Returns what `fn` returns. */
  during<T>(fn: () => T): T
  /** Cancel every recorded frame that has not run yet, and arm the rejection guard. */
  cancel(): void
}

export function createStyleFrames(scope: FrameScope = window): StyleFrames {
  const pending = new Set<number>()
  let armed = false
  const guard = (event: Event): void => {
    if (isPaginatorTeardownRejection((event as PromiseRejectionEvent).reason)) {
      event.preventDefault()
    }
  }

  return {
    during(fn) {
      const original = scope.requestAnimationFrame
      scope.requestAnimationFrame = (callback) => {
        const id = original.call(scope, (time) => {
          pending.delete(id)
          callback(time)
        })
        pending.add(id)
        return id
      }
      try {
        return fn()
      } finally {
        scope.requestAnimationFrame = original
      }
    },
    cancel() {
      for (const id of pending) scope.cancelAnimationFrame(id)
      pending.clear()
      if (armed) return
      armed = true
      scope.addEventListener('unhandledrejection', guard)
      scope.setTimeout(() => {
        scope.removeEventListener('unhandledrejection', guard)
        armed = false
      }, GRACE_MS)
    }
  }
}
