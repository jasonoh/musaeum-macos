/// <reference types="vite/client" />
import { useLayoutEffect } from 'react'
import { near, pitchDrift } from '@/lib/row-pitch'

/**
 * Each drift is reported once per session, not on every scroll that renders it
 * again. Compared within the tolerance, because the same grown row measures a
 * hundredth of a pixel differently from one window to the next.
 */
const reported: { view: string; expected: number; measured: number }[] = []

/** For tests: forget what has been reported. */
export function resetRowPitchReports(): void {
  reported.length = 0
}

/**
 * The top of each rendered row inside `node`'s `[data-pitch-rows]` element, in
 * order: the distinct tops of its children, so a grid row of several cards
 * counts once. Spacers (`aria-hidden`) are not rows, and neither is a child
 * with an animation of its own in flight: `useGridFlip` glides cards with a
 * transform, and the box it draws is not the box the layout gave it.
 */
export function readRowTops(node: HTMLElement): number[] {
  const rows = node.querySelector('[data-pitch-rows]')
  if (!rows) return []
  const tops: number[] = []
  for (const child of rows.children) {
    if (child.getAttribute('aria-hidden') === 'true') continue
    if (child.getAnimations?.().some((a) => a.playState === 'running')) continue
    const top = Math.round(child.getBoundingClientRect().top * 100) / 100
    if (!tops.includes(top)) tops.push(top)
  }
  return tops
}

/**
 * Dev-only: warn when the rows a virtualized view rendered are not `expected`
 * px apart (`docs/invariants/library-views.md`, invariant 7), measured through
 * `readRowTops`.
 *
 * It re-measures when the rendered window or the assumed height changes, which
 * is when a different set of rows (and so different data, like the em-dash
 * fallback that once grew a list row) reaches the DOM. Production builds
 * compile it away: `import.meta.env.DEV` is false there.
 *
 * `measuredWidth` is for a view whose row height depends on its width (the
 * grid): the width the render computed `expected` from. A side panel lands in
 * the DOM one commit before the metrics catch up with it, and in that commit
 * the rows are laid out at a width `expected` does not describe, so the check
 * waits for the next one (the same guard as `useGridFlip`'s).
 */
export function useRowPitchCheck(
  node: HTMLElement | null,
  view: 'grid' | 'list',
  expected: number,
  windowKey: string,
  measuredWidth?: number
): void {
  useLayoutEffect(() => {
    if (!import.meta.env.DEV || !node) return
    if (measuredWidth !== undefined && node.clientWidth !== measuredWidth) return
    for (const measured of pitchDrift(readRowTops(node), expected)) {
      const seen = reported.some(
        (r) => r.view === view && near(r.expected, expected) && near(r.measured, measured)
      )
      if (seen) continue
      reported.push({ view, expected, measured })
      console.warn(
        `[row-pitch] ${view} rows are ${measured}px apart, but the virtualizer assumes ` +
          `${expected.toFixed(2)}px. A style change grew or shrank a row: update the ` +
          `constant or the style (docs/invariants/library-views.md).`
      )
    }
  }, [node, view, expected, windowKey, measuredWidth])
}
