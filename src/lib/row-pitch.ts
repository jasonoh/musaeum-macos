/**
 * The arithmetic behind the dev-only row-pitch check (`useRowPitchCheck`).
 *
 * Both library views compute their row height from constants rather than
 * measuring the DOM (`docs/invariants/library-views.md`, CLAUDE.md invariant 7),
 * so a style change that grows a row without updating its constant shows up as
 * scroll jank, not as a build error. This compares what the browser actually
 * laid out against what the virtualizer assumed.
 */

/**
 * How far a measured pitch may sit from the assumed one before it counts as
 * drift. Chromium lays out in 1/64 px, and the grid's row height is fractional
 * (`cardWidth * 1.5`), so an exact comparison would fire on rounding; the
 * smallest real drift is a 1px border or line, well past half a pixel.
 */
export const PITCH_TOLERANCE = 0.5

/** Whether two measurements are the same within `PITCH_TOLERANCE`. */
export function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= PITCH_TOLERANCE
}

/**
 * The distinct pitches between consecutive row tops that differ from
 * `expected` by more than `PITCH_TOLERANCE`, rounded to 0.01 px, in the order
 * they first appear. Two pitches within the tolerance of each other are one
 * drift (a grown grid row measures 328.44 and 328.43 px on alternate rows).
 * Empty when every pitch agrees, or when fewer than two rows are given (one
 * row has no pitch to measure).
 */
export function pitchDrift(tops: readonly number[], expected: number): number[] {
  const drift: number[] = []
  for (let i = 1; i < tops.length; i++) {
    const pitch = Math.round((tops[i]! - tops[i - 1]!) * 100) / 100
    if (Math.abs(pitch - expected) > PITCH_TOLERANCE && !drift.some((d) => near(d, pitch)))
      drift.push(pitch)
  }
  return drift
}
