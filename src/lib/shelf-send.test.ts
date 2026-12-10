import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BookFilters } from '@shared/book.types'
import { useDeviceStore } from '@/stores/device.store'
import { useUIStore } from '@/stores/ui.store'
import {
  CONFIRM_ABOVE,
  describeShelfSend,
  loadShelfSend,
  needsConfirm,
  planShelfSend,
  startShelfSend,
  type ShelfSendPlan
} from './shelf-send'

const KINDLE = { id: 'k1', name: 'Kindle' }
const SHELF = { id: 's1', name: 'To Read' }

const plan = (sendable: number, alreadyOn: number): ShelfSendPlan => ({
  deviceId: KINDLE.id,
  deviceName: KINDLE.name,
  sendable: Array.from({ length: sendable }, (_, i) => `b${i}`),
  alreadyOn
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('planning a shelf send (AC29)', () => {
  it('sends only what the device does not hold, and counts the rest', () => {
    const p = planShelfSend(['a', 'b', 'c', 'd'], ['b', 'd', 'x'], KINDLE)
    expect(p).toEqual({ deviceId: 'k1', deviceName: 'Kindle', sendable: ['a', 'c'], alreadyOn: 2 })
  })

  it('asks first above 25 books to send, not at 25', () => {
    expect(CONFIRM_ABOVE).toBe(25)
    expect(needsConfirm(plan(25, 40))).toBe(false)
    expect(needsConfirm(plan(26, 0))).toBe(true)
  })

  it('says both counts, and says so when there is nothing to send', () => {
    expect(describeShelfSend(plan(14, 3))).toBe('Sending 14 to Kindle · 3 already on it')
    expect(describeShelfSend(plan(14, 0))).toBe('Sending 14 to Kindle')
    expect(describeShelfSend(plan(0, 5))).toBe('All 5 already on Kindle')
    expect(describeShelfSend(plan(0, 0))).toBe('Nothing on this shelf to send')
  })
})

describe('reading the shelf and queuing the send', () => {
  it('reads the whole shelf by its id and checks it against that device', async () => {
    const asked: BookFilters[] = []
    vi.stubGlobal('window', {
      Musaeum: {
        library: {
          getBooks: (filters: BookFilters) => {
            asked.push(filters)
            return Promise.resolve([{ id: 'a' }, { id: 'b' }, { id: 'c' }])
          }
        }
      }
    })
    useDeviceStore.setState({ onDevice: { k1: ['b'], k2: ['a', 'c'] } })
    const p = await loadShelfSend(SHELF, KINDLE)
    expect(asked).toEqual([{ shelfId: 's1' }])
    // The split itself is the first block's; here, only that it was this device's
    expect(p?.sendable).toEqual(['a', 'c'])
  })

  it('says once that the shelf could not be read, and sends nothing', async () => {
    vi.stubGlobal('window', {
      Musaeum: { library: { getBooks: () => Promise.reject(new Error('library offline')) } }
    })
    const notify = vi.fn(() => 1)
    useUIStore.setState({ notify })
    expect(await loadShelfSend(SHELF, KINDLE)).toBeNull()
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith({
      kind: 'error',
      message: 'Could not read To Read to send it: library offline'
    })
  })

  it('toasts the plan, then queues exactly its books on its device', () => {
    const notify = vi.fn(() => 1)
    const send = vi.fn(() => Promise.resolve())
    useUIStore.setState({ notify })
    useDeviceStore.setState({ sendBooksToDevice: send })
    startShelfSend(plan(2, 1))
    expect(notify).toHaveBeenCalledWith({
      kind: 'success',
      message: 'Sending 2 to Kindle · 1 already on it'
    })
    expect(send).toHaveBeenCalledWith(['b0', 'b1'], 'k1')
  })

  it('queues nothing when everything is already there', () => {
    const notify = vi.fn(() => 1)
    const send = vi.fn(() => Promise.resolve())
    useUIStore.setState({ notify })
    useDeviceStore.setState({ sendBooksToDevice: send })
    startShelfSend(plan(0, 4))
    expect(notify).toHaveBeenCalledWith({ kind: 'info', message: 'All 4 already on Kindle' })
    expect(send).not.toHaveBeenCalled()
  })
})
