import { describe, expect, it } from 'vitest'
import {
  createStyleFrames,
  GRACE_MS,
  isPaginatorTeardownRejection,
  type FrameScope
} from './reader-style-frames'

/** A scope whose frames the test runs by hand, in the order they were requested. */
function fakeScope() {
  let next = 1
  const queue = new Map<number, (time: number) => void>()
  const listeners = new Set<(event: Event) => void>()
  const timers: (() => void)[] = []
  const scope: FrameScope = {
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
    setTimeout: (callback) => timers.push(callback),
    requestAnimationFrame(callback) {
      const id = next++
      queue.set(id, callback)
      return id
    },
    cancelAnimationFrame(id) {
      queue.delete(id)
    }
  }
  return {
    scope,
    listeners,
    /** Fire the timers armed so far, as if the grace window had passed. */
    elapse() {
      for (const timer of timers.splice(0)) timer()
    },
    queued: () => queue.size,
    step() {
      const run = [...queue.entries()]
      queue.clear()
      for (const [, callback] of run) callback(0)
    }
  }
}

describe('createStyleFrames', () => {
  it('cancels a frame requested inside during(), so it never runs', () => {
    const f = fakeScope()
    const frames = createStyleFrames(f.scope)
    const ran: string[] = []

    frames.during(() => f.scope.requestAnimationFrame(() => ran.push('vendor')))
    frames.cancel()
    f.step()

    expect(ran).toEqual([])
  })

  it('leaves a frame requested outside during() alone', () => {
    const f = fakeScope()
    const frames = createStyleFrames(f.scope)
    const ran: string[] = []

    frames.during(() => f.scope.requestAnimationFrame(() => ran.push('inside')))
    f.scope.requestAnimationFrame(() => ran.push('outside'))
    frames.cancel()
    f.step()

    expect(ran).toEqual(['outside'])
  })

  it('does not cancel a frame that already ran, and forgets it', () => {
    const f = fakeScope()
    const frames = createStyleFrames(f.scope)
    const ran: string[] = []
    const cancelled: number[] = []
    const cancelAnimationFrame = f.scope.cancelAnimationFrame
    f.scope.cancelAnimationFrame = (id) => {
      cancelled.push(id)
      cancelAnimationFrame(id)
    }

    frames.during(() => f.scope.requestAnimationFrame(() => ran.push('vendor')))
    f.step()
    frames.cancel()

    expect(ran).toEqual(['vendor'])
    expect(cancelled).toEqual([])
  })

  it('cancels every frame of several writes', () => {
    const f = fakeScope()
    const frames = createStyleFrames(f.scope)

    frames.during(() => f.scope.requestAnimationFrame(() => undefined))
    frames.during(() => f.scope.requestAnimationFrame(() => undefined))
    expect(f.queued()).toBe(2)
    frames.cancel()

    expect(f.queued()).toBe(0)
  })

  it('restores requestAnimationFrame afterwards, and when the write throws', () => {
    const f = fakeScope()
    const original = f.scope.requestAnimationFrame
    const frames = createStyleFrames(f.scope)

    frames.during(() => undefined)
    expect(f.scope.requestAnimationFrame).toBe(original)

    expect(() =>
      frames.during(() => {
        throw new Error('setStyles failed')
      })
    ).toThrow('setStyles failed')
    expect(f.scope.requestAnimationFrame).toBe(original)
  })

  it('returns what the write returns', () => {
    const frames = createStyleFrames(fakeScope().scope)

    expect(frames.during(() => 42)).toBe(42)
  })
})

describe('the rejection guard', () => {
  const nullRead = (prop: string) =>
    new TypeError(`Cannot read properties of null (reading '${prop}')`)
  const rejection = (reason: unknown) => {
    let prevented = false
    const event = { reason, preventDefault: () => (prevented = true) } as unknown as Event
    return { event, prevented: () => prevented }
  }

  it.each(['expand', 'document', 'defaultView'])(
    'marks the paginator’s null read of %s handled once a view has been torn down',
    (prop) => {
      const f = fakeScope()
      createStyleFrames(f.scope).cancel()
      const r = rejection(nullRead(prop))

      for (const listener of f.listeners) listener(r.event)

      expect(r.prevented()).toBe(true)
    }
  )

  it('leaves any other rejection alone', () => {
    const f = fakeScope()
    createStyleFrames(f.scope).cancel()
    const others = [
      rejection(new TypeError("Cannot read properties of undefined (reading 'expand')")),
      rejection(new TypeError("Cannot read properties of null (reading 'foo')")),
      rejection(new Error("Cannot read properties of null (reading 'expand')")),
      rejection('plain string')
    ]

    for (const r of others) for (const listener of f.listeners) listener(r.event)

    expect(others.map((r) => r.prevented())).toEqual([false, false, false, false])
  })

  it('is not armed before a teardown, and disarms after the grace window', () => {
    const f = fakeScope()
    const frames = createStyleFrames(f.scope)
    expect(f.listeners.size).toBe(0)

    frames.cancel()
    expect(f.listeners.size).toBe(1)
    f.elapse()
    expect(f.listeners.size).toBe(0)
  })

  it('arms one listener however many teardowns land in the window, and re-arms after it', () => {
    const f = fakeScope()
    const frames = createStyleFrames(f.scope)

    frames.cancel()
    frames.cancel()
    expect(f.listeners.size).toBe(1)
    f.elapse()
    frames.cancel()
    expect(f.listeners.size).toBe(1)
  })

  it('names the grace window and the matcher', () => {
    expect(GRACE_MS).toBeGreaterThan(0)
    expect(isPaginatorTeardownRejection(nullRead('expand'))).toBe(true)
    expect(isPaginatorTeardownRejection(undefined)).toBe(false)
  })
})
