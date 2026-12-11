/**
 * Which bulk job, if any, holds the library's write lane.
 *
 * `bulk-hydrate` and `bulk-edit` must not overlap: `applyHydration` replaces
 * `tags` with the fetched list unless claimed and reads its `before` earlier
 * than it writes, so an edit landing in that window is overwritten by a fetch
 * that began before the claim existed. Each service imports this module
 * rather than the other, so neither depends on its sibling.
 */
export type BulkJobKind = 'edit' | 'hydrate'

const NAME: Record<BulkJobKind, string> = { edit: 'A bulk edit', hydrate: 'A metadata refresh' }

let active: BulkJobKind | null = null

/** Throws the sentence the caller shows when any bulk job — its own kind included — is running. */
export function assertBulkJobIdle(kind: BulkJobKind): void {
  if (active === null) return
  if (active === kind) throw new Error(`${NAME[kind]} is already running`)
  throw new Error(`${NAME[active]} is running; wait for it to finish`)
}

export function markBulkJob(kind: BulkJobKind): void {
  active = kind
}

/** Releases the lane only if `kind` holds it, so a stale `finally` cannot free another job's. */
export function clearBulkJob(kind: BulkJobKind): void {
  if (active === kind) active = null
}

export function resetBulkJobGateForTests(): void {
  active = null
}
