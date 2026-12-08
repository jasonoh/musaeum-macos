// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearDragPayload, dragPayload, setDragPayload } from '@/lib/book-drag'
import { useBookDrag } from './useBookDrag'

/**
 * The payload's lifecycle (AC27, Review Focus 1), rendered. The clear is on the
 * **window**, because the source element cannot be trusted to be alive at the
 * end of a drag (both views are virtualized). The slot is the real module, so a
 * hook that cleared a slot of its own would leave this one full and fail here.
 *
 * That App mounts the hook exactly once is `src/App.test.tsx`'s; the slot's own
 * behavior is `src/lib/book-drag.test.ts`; the live half is the CDP probe.
 */

function Probe(): React.JSX.Element {
  useBookDrag()
  return <p>dragging</p>
}

const ids = ['drag-hook-book-a', 'drag-hook-book-b']

beforeEach(() => {
  clearDragPayload()
})

afterEach(() => {
  cleanup()
  clearDragPayload()
})

describe('useBookDrag clears the payload on the window', () => {
  it.each(['drop', 'dragend'])('forgets the payload when the window sees %s', (type) => {
    render(<Probe />)
    setDragPayload(ids)

    window.dispatchEvent(new Event(type))
    expect(dragPayload()).toBeNull()
  })

  it('lets go of both listeners on unmount', () => {
    const { unmount } = render(<Probe />)
    unmount()

    setDragPayload(ids)
    window.dispatchEvent(new Event('drop'))
    window.dispatchEvent(new Event('dragend'))
    expect(dragPayload()).toEqual(ids)
  })
})
