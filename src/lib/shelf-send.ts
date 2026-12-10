import type { Device } from '@shared/device.types'
import type { ShelfSummary } from '@shared/shelf.types'
import { useDeviceStore } from '@/stores/device.store'
import { useUIStore } from '@/stores/ui.store'

/**
 * *Send to ‹device›* on a shelf's context menu (bookshelves slice 4, AC29).
 *
 * The send itself is the existing `device.store.sendBooksToDevice`, which skips
 * what the device already holds and enqueues the rest into the main process's
 * serial queue. What this module adds is the shelf's side of it: reading the
 * shelf's books (any shelf, open or not — the menu is on every row), counting
 * what is already on the device, the toast that says both counts, and the
 * question asked before a large send, because the queue has no bulk cancel.
 */

/** More books than this to send, and the menu asks first. The spec's number. */
export const CONFIRM_ABOVE = 25

export interface ShelfSendPlan {
  deviceId: string
  deviceName: string
  /** The shelf's books not on the device, in the order the shelf read answered. */
  sendable: string[]
  /** The shelf's books the device already holds. */
  alreadyOn: number
}

/** Split a shelf's books into what to send and what is already on the device. */
export function planShelfSend(
  bookIds: readonly string[],
  onDevice: readonly string[],
  device: Pick<Device, 'id' | 'name'>
): ShelfSendPlan {
  const present = new Set(onDevice)
  const sendable = bookIds.filter((id) => !present.has(id))
  return {
    deviceId: device.id,
    deviceName: device.name,
    sendable,
    alreadyOn: bookIds.length - sendable.length
  }
}

/** Whether the plan is big enough to ask before it is queued. */
export function needsConfirm(plan: ShelfSendPlan): boolean {
  return plan.sendable.length > CONFIRM_ABOVE
}

/** The confirmation's question. */
export function confirmQuestion(plan: ShelfSendPlan): string {
  return `Send ${plan.sendable.length} books to ${plan.deviceName}?`
}

/** The toast: what is going, and what was skipped because it is already there. */
export function describeShelfSend(plan: ShelfSendPlan): string {
  const { sendable, alreadyOn, deviceName } = plan
  if (sendable.length === 0) {
    return alreadyOn > 0
      ? `All ${alreadyOn} already on ${deviceName}`
      : 'Nothing on this shelf to send'
  }
  return alreadyOn > 0
    ? `Sending ${sendable.length} to ${deviceName} · ${alreadyOn} already on it`
    : `Sending ${sendable.length} to ${deviceName}`
}

/**
 * Read the shelf's books and plan the send. Null when the read fails, which is
 * reported here, once, so the menu item's click never ends in silence.
 */
export async function loadShelfSend(
  shelf: Pick<ShelfSummary, 'id' | 'name'>,
  device: Pick<Device, 'id' | 'name'>
): Promise<ShelfSendPlan | null> {
  try {
    const books = await window.Musaeum.library.getBooks({ shelfId: shelf.id })
    const onDevice = useDeviceStore.getState().onDevice[device.id] ?? []
    return planShelfSend(
      books.map((b) => b.id),
      onDevice,
      device
    )
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    useUIStore.getState().notify({
      kind: 'error',
      message: `Could not read ${shelf.name} to send it: ${reason}`
    })
    return null
  }
}

/** Say what is going, then queue it. Nothing to send is said and not queued. */
export function startShelfSend(plan: ShelfSendPlan): void {
  useUIStore.getState().notify({
    kind: plan.sendable.length > 0 ? 'success' : 'info',
    message: describeShelfSend(plan)
  })
  if (plan.sendable.length === 0) return
  void useDeviceStore.getState().sendBooksToDevice(plan.sendable, plan.deviceId)
}
