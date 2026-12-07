// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '@shared/device.types'
import { useDeviceStore } from '@/stores/device.store'
import { useDevice } from './useDevice'

/**
 * The renderer half of the cold-start presence fix, rendered. Presence is a
 * function of the device's files *and* the book set, and at cold start the
 * on-connect catalog sync can settle after the first device scan — so a scan
 * taken against an empty library answers "nothing on the Kindle" and, before the
 * fix, stayed that way. `useDevice` re-asks every connected device when main says
 * the library changed. The store is real; `window.Musaeum` is a stub whose device
 * answers move with the "library" a case loads.
 */

const VOYAGE: Device = {
  id: 'kindle:Voyage-cold',
  kind: 'kindle',
  name: 'Voyage',
  mountPath: '/Volumes/Voyage',
  freeBytes: null
}
const SCRIBE: Device = { ...VOYAGE, id: 'kindle:Scribe-cold', name: 'Scribe' }

/** What main's scan would match, per device, against the books loaded so far. */
let matched: Record<string, string[]>
let connected: Device[]
/** The one `libraryChanged` listener the hook registered. */
let libraryChanged: (() => void) | null
const releaseLibrary = vi.fn()
const getOnDeviceBookIds = vi.fn((deviceId: string) => Promise.resolve(matched[deviceId] ?? []))

/** Every other `on.*` the hook subscribes to: registered, never fired here. */
const quiet = () => () => undefined

function Probe(): React.JSX.Element {
  useDevice()
  return <p>mounted</p>
}

/** Mount, and let the boot `refresh()` finish its scans before the case moves. */
async function mount() {
  const view = render(<Probe />)
  await waitFor(() => expect(getOnDeviceBookIds).toHaveBeenCalledTimes(connected.length))
  return view
}

beforeEach(() => {
  matched = {}
  connected = [VOYAGE]
  libraryChanged = null
  releaseLibrary.mockClear()
  getOnDeviceBookIds.mockClear()
  useDeviceStore.setState({ devices: [], onDevice: {}, transfers: {} })
  vi.stubGlobal('Musaeum', {
    devices: {
      getConnectedDevices: () => Promise.resolve(connected),
      getOnDeviceBookIds
    },
    on: {
      deviceConnected: quiet,
      deviceChanged: quiet,
      deviceDisconnected: quiet,
      transferProgress: quiet,
      deviceContentsChanged: quiet,
      libraryChanged: (cb: () => void) => {
        libraryChanged = cb
        return releaseLibrary
      }
    }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('useDevice — presence follows the book set (cold start)', () => {
  it('re-reads a device’s presence when the library settles after the first scan', async () => {
    await mount()
    // The first scan ran against a library that had not loaded yet
    expect(useDeviceStore.getState().onDevice[VOYAGE.id]).toEqual([])

    matched = { [VOYAGE.id]: ['dune-cold', 'emma-cold'] }
    act(() => libraryChanged!())

    await waitFor(() =>
      expect(useDeviceStore.getState().onDevice[VOYAGE.id]).toEqual(['dune-cold', 'emma-cold'])
    )
    expect(getOnDeviceBookIds).toHaveBeenLastCalledWith(VOYAGE.id)
  })

  it('asks every device connected when the library changes, including one that arrived after mount', async () => {
    await mount()
    // Arrives after the hook subscribed: a listener that captured the device
    // list at mount would never ask it
    act(() => useDeviceStore.setState({ devices: [VOYAGE, SCRIBE] }))
    getOnDeviceBookIds.mockClear()

    matched = { [VOYAGE.id]: ['dune-cold'], [SCRIBE.id]: ['emma-cold'] }
    act(() => libraryChanged!())

    await waitFor(() =>
      expect(useDeviceStore.getState().onDevice).toEqual({
        [VOYAGE.id]: ['dune-cold'],
        [SCRIBE.id]: ['emma-cold']
      })
    )
    expect(getOnDeviceBookIds.mock.calls.map(([id]) => id).sort()).toEqual(
      [SCRIBE.id, VOYAGE.id].sort()
    )
  })

  it('lets go of the library listener on unmount', async () => {
    const { unmount } = await mount()
    expect(releaseLibrary).not.toHaveBeenCalled()

    unmount()
    expect(releaseLibrary).toHaveBeenCalledTimes(1)
  })
})
