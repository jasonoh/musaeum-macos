import { describe, expect, it } from 'vitest'
import { pitchDrift } from './row-pitch'

/**
 * The arithmetic of the dev-only row-pitch check (`useRowPitchCheck`,
 * `docs/invariants/library-views.md`, invariant 7): which measured distances
 * between row tops count as drift from the height the virtualizer assumed.
 */
describe('pitchDrift', () => {
  it('takes a fractional pitch within half a pixel as agreement', () => {
    // The grid's row height is `cardWidth * 1.5 + …`, and Chromium lays out in
    // 1/64 px, so an exact comparison would report rounding as drift
    expect(pitchDrift([0, 300.4, 600.6], 300.5)).toEqual([])
  })

  it('reports a grown row once, however many rows show it and however each was rounded', () => {
    // Measured in the live grid with 6px added to each card: 328.44, then 328.43
    expect(pitchDrift([0, 328.44, 656.87, 985.31], 322.43)).toEqual([328.44])
  })

  it('reports a shrunk row as drift too', () => {
    expect(pitchDrift([0, 37, 73], 37)).toEqual([36])
  })

  it('rounds what it reports to a hundredth of a pixel', () => {
    expect(pitchDrift([0, 37.333333], 36)).toEqual([37.33])
  })
})
