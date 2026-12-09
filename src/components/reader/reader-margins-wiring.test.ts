import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * The side margins (triage item 45), as far as a source walk can decide them:
 * `ReaderEngine.tsx` imports the vendored custom element and cannot be loaded
 * under vitest, so the wiring is read rather than run. That the attribute moves
 * the text's edge is the live measurement in `docs/invariants/reader.md`.
 */
const read = (...parts: string[]): string => readFileSync(join(process.cwd(), ...parts), 'utf8')
const ENGINE = read('src', 'components', 'reader', 'ReaderEngine.tsx')
const POPOVER = read('src', 'components', 'reader', 'ReaderPrefsPopover.tsx')

describe('the reader’s side margins', () => {
  it('writes foliate’s gap from the pref both when a book opens and when the pref changes', () => {
    const writes = [
      ...ENGINE.matchAll(
        /^\s*renderer\?\.setAttribute\('gap', `\$\{(prefsRef\.current|prefs)\.sideMargin\}%`\)/gm
      )
    ].map((m) => m[1])
    // The open reads the ref (the effect keys on the book); the restyle reads props
    expect(writes.sort()).toEqual(['prefs', 'prefsRef.current'])
  })

  it('offers a Margins slider bound to the side-margin pref and its range', () => {
    const slider = /<Slider\s+label="Margins"([\s\S]*?)\/>/.exec(POPOVER)?.[1] ?? ''
    expect(slider, 'no Margins slider in the popover').not.toBe('')
    expect(slider).toContain('{...PREF_RANGES.sideMargin}')
    expect(slider).toContain('value={prefs.sideMargin}')
    expect(slider).toMatch(/onChange=\{\(sideMargin\) => setPrefs\(\{ sideMargin \}\)\}/)
  })
})
