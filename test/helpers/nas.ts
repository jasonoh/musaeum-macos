import type { NASState, NASStatus, NASStatusCopy } from '@shared/metadata.types'

/** A copy block with nothing to say — what a connected library carries. */
export const SILENT_COPY: NASStatusCopy = {
  message: null,
  label: 'Connected',
  recovery: null,
  deleteBlocked: null,
  saveBlocked: null,
  actBlocked: null
}

/**
 * A complete `NASStatus` in `state`, with `copy` overriding the silent default.
 * The words are the caller's: a render test asserts that a component shows the
 * sentence it was handed, not what main would have composed.
 */
export function nasStatus(state: NASState, copy: Partial<NASStatusCopy> = {}): NASStatus {
  return {
    state,
    kind: 'local',
    libraryRoot: '/Volumes/Books',
    nextRetryMs: null,
    lastCheckedAt: null,
    copy: { ...SILENT_COPY, ...copy }
  }
}
