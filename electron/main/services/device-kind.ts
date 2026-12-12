import type { DeviceKind } from '@shared/device.types'

/** The one folder on a Kobo that Musaeum sends into, scans and removes from. */
export const KOBO_BOOK_FOLDER = 'Musaeum'

/** The folder on the volume that sends land in, presence scans and removal is confined to. */
export function bookFolderFor(kind: DeviceKind): string {
  return kind === 'kobo' ? KOBO_BOOK_FOLDER : 'documents'
}

/** `KOBOeReader` → `Kobo` for a Kobo; every other volume keeps its own name. */
export function deviceDisplayName(kind: DeviceKind, volumeName: string): string {
  return kind === 'kobo' && volumeName === 'KOBOeReader' ? 'Kobo' : volumeName
}
