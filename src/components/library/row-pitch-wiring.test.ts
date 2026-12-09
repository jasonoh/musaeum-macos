import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * Source walk: both virtualized views run the dev-only row-pitch check against
 * the height their virtualizer actually uses, over the element that holds their
 * rows (`docs/invariants/library-views.md`, invariant 7). What the check does
 * with that is `useRowPitchCheck.test.tsx`'s; whether a real style drifts is
 * the running app's.
 */
const read = (file: string): string =>
  readFileSync(join(process.cwd(), 'src', 'components', 'library', file), 'utf8')

const GRID = read('GridView.tsx')
const LIST = read('ListView.tsx')

describe('the row-pitch check in the library views (invariant 7)', () => {
  it('checks the grid container against the computed row height, at the width it was computed for', () => {
    expect(GRID).toMatch(/<div\s+data-pitch-rows\s+className="grid"/)
    expect(GRID).toMatch(
      /useRowPitchCheck\(\s*node,\s*'grid',\s*rowHeight,[^)]*metrics\.width\s*\)/
    )
  })

  it('checks the list body against ROW_HEIGHT', () => {
    expect(LIST).toMatch(/<tbody data-pitch-rows>/)
    expect(LIST).toMatch(/useRowPitchCheck\(\s*node,\s*'list',\s*ROW_HEIGHT,/)
  })

  it('measures the grid before the glide starts its animations', () => {
    // Layout effects run in declaration order; after useGridFlip, a commit that
    // opens the panel would measure tiles already displaced by their transforms
    expect(GRID.indexOf('useRowPitchCheck(')).toBeGreaterThan(-1)
    expect(GRID.indexOf('useRowPitchCheck(')).toBeLessThan(GRID.indexOf('useGridFlip(node'))
  })
})
