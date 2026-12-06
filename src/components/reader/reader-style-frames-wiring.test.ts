import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * The half of `src/lib/reader-style-frames.ts` a pure function cannot decide: that the
 * engine routes every `setStyles` through it and cancels before it closes the view.
 * A source walk, as the contrast guard's is: `ReaderEngine.tsx` imports the vendored
 * custom element and cannot be loaded under vitest. Rules and the reason:
 * `docs/invariants/reader.md`.
 */
const ENGINE = readFileSync(
  join(process.cwd(), 'src', 'components', 'reader', 'ReaderEngine.tsx'),
  'utf8'
)

describe('the reader guards the paginator’s style frame', () => {
  it('calls setStyles only inside styleFrames.during', () => {
    const calls = [...ENGINE.matchAll(/setStyles\?*\.?\(/g)].map((m) => m.index!)
    // The `typeof renderer.setStyles === 'function'` probes are not calls
    const writes = calls.filter(
      (at) => !/typeof [\w.?]*$/.test(ENGINE.slice(Math.max(0, at - 40), at))
    )
    expect(writes.length, 'ReaderEngine.tsx writes styles somewhere').toBeGreaterThan(0)
    for (const at of writes) {
      const before = ENGINE.slice(Math.max(0, at - 120), at)
      expect(before, `the setStyles call at offset ${at}`).toMatch(/styleFrames\.current\.during\(/)
    }
  })

  it('cancels the recorded frames in the teardown, before the view is closed', () => {
    const cleanup = ENGINE.slice(ENGINE.indexOf('return () => {\n      disposed = true'))
    // A statement, not a mention in a comment
    const cancel = cleanup.search(/^\s*frames\.cancel\(\)\s*$/m)
    const close = cleanup.search(/^\s*view\.close\(\)\s*$/m)
    expect(cancel, 'the teardown cancels the recorded frames').toBeGreaterThan(-1)
    expect(close, 'the teardown closes the view').toBeGreaterThan(-1)
    expect(close).toBeGreaterThan(cancel)
  })
})
