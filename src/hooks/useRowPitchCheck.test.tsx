// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetRowPitchReports, useRowPitchCheck } from './useRowPitchCheck'

/**
 * The dev-only row-pitch check (`docs/invariants/library-views.md`, invariant
 * 7). jsdom lays nothing out, so each row's top is stubbed on the element: what
 * this file decides is which elements count as rows, when the check runs, and
 * what it says; `row-pitch.test.ts` decides the arithmetic, and the live app is
 * where a real style's geometry is measured.
 */

interface Row {
  top: number
  spacer?: boolean
  animating?: boolean
}

interface ProbeProps {
  rows: Row[]
  expected: number
  windowKey?: string
  measuredWidth?: number
}

function Probe({ rows, expected, windowKey = 'w', measuredWidth }: ProbeProps): React.JSX.Element {
  const [node, setNode] = useState<HTMLDivElement | null>(null)
  useRowPitchCheck(node, 'list', expected, windowKey, measuredWidth)
  return (
    <div ref={setNode}>
      <div data-pitch-rows>
        {rows.map((row, i) => (
          <div
            key={i}
            aria-hidden={row.spacer ? true : undefined}
            ref={(el) => {
              if (!el) return
              el.getBoundingClientRect = () => ({ top: row.top }) as DOMRect
              el.getAnimations = () =>
                row.animating ? [{ playState: 'running' } as Animation] : []
            }}
          />
        ))}
      </div>
    </div>
  )
}

const rows = (...tops: number[]): Row[] => tops.map((top) => ({ top }))

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  resetRowPitchReports()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('useRowPitchCheck', () => {
  it('warns once, naming the view and both pitches, when a row drifts', () => {
    const { rerender } = render(<Probe rows={rows(0, 37, 75)} expected={37} />)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('list rows are 38px apart')
    expect(String(warn.mock.calls[0]![0])).toContain('assumes 37.00px')
    // A scroll that renders another window with the same drift, rounded a
    // hundredth differently, says nothing new
    act(() => {
      rerender(<Probe rows={rows(370, 407, 445.01)} expected={37} windowKey="w2" />)
    })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('does not count a spacer as a row', () => {
    render(<Probe rows={[{ top: 0, spacer: true }, { top: 400 }, { top: 437 }]} expected={37} />)
    expect(warn).not.toHaveBeenCalled()
  })

  it('counts a grid row of several cards once', () => {
    render(<Probe rows={rows(0, 0, 0, 100, 100)} expected={100} />)
    expect(warn).not.toHaveBeenCalled()
  })

  it('skips a card that a glide is drawing somewhere other than its place', () => {
    render(
      <Probe
        rows={[{ top: 0 }, { top: 37 }, { top: 52, animating: true }, { top: 74 }]}
        expected={37}
      />
    )
    expect(warn).not.toHaveBeenCalled()
  })

  it('waits while the rows are laid out at a width the assumed height does not describe', () => {
    // The side panel lands one commit before the metrics catch up with it
    const { rerender } = render(<Probe rows={rows(0, 37, 75)} expected={37} measuredWidth={1160} />)
    expect(warn).not.toHaveBeenCalled()
    act(() => {
      rerender(<Probe rows={rows(0, 37, 75)} expected={37} measuredWidth={800} />)
    })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('does nothing outside a dev build', () => {
    vi.stubEnv('DEV', false)
    render(<Probe rows={rows(0, 37, 75)} expected={37} />)
    expect(warn).not.toHaveBeenCalled()
  })
})
