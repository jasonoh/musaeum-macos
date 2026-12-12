import { spawnSync } from 'child_process'
import { randomBytes } from 'node:crypto'
import { homedir, networkInterfaces } from 'node:os'
import { existsSync, statSync } from 'fs'
import type {
  AppSettings,
  EditableSettings,
  OpdsListenState,
  OpdsView,
  RestApiListenState,
  RestApiView,
  SettingsView
} from '@shared/settings.types'
import * as ai from './ai'
// The listener's own report and its symmetric lifecycle. Imported here rather
// than by the IPC handler, because the *decision* — "this save moved a key the
// socket captured at creation, so it has to be restarted" — is business logic
// and the handler is a thin wrapper (invariant 8). `api/rest.ts` imports
// `resolveRestApiConfig` from this file, so the two modules form a cycle; it is
// benign and worth stating: nothing at either module's top level reads the
// other, so only the calls inside these functions ever touch it.
import {
  getRestApiStatus,
  startRestApiIfEnabled,
  stopRestApi,
  type RestApiStatus
} from '../api/rest'
// The OPDS listener's twin of the above, with the same benign cycle
// (`api/opds.ts` imports `resolveOpdsConfig` from this file).
import { getOpdsStatus, startOpdsIfEnabled, stopOpds, type OpdsStatus } from '../api/opds'
import {
  TAILNET_CIDR,
  isAllowedBindAddress,
  resolveBindAddress,
  type InterfaceMap
} from './api/bind'
import { deleteConfig, getConfig, setConfig } from './db'
import { getLibraryRoot } from './nas-manager'
import { readLibraryKind, syncClientFor } from './storage-kind'
import { libraryKindDetail, smbUrlDetail, storageKindLabel, syncRootNote } from './storage-copy'
// The version rules live with the module that builds the venv, so validating
// a hand-picked interpreter and choosing one automatically can't disagree
import { MIN_PYTHON, meetsMinimum, parseVersion } from './python-env'
import * as sidecar from './sidecar'

/**
 * The Settings surface over `app_config`.
 *
 * Two things this file is careful about:
 *
 * 1. It never re-implements detection. What python resolves to is asked of
 *    `sidecar.ts`, which is what actually runs it — otherwise Settings could
 *    confidently report a path the app doesn't use.
 * 2. A bad path is rejected at save time rather than stored and discovered
 *    later as a dead sidecar. Clearing a field is always allowed: it means
 *    "go back to auto-detection".
 */

/**
 * What an SMB URL looks like, for the refusal's own sentence.
 *
 * **Nothing is compiled in.** Until slice 2 this file resolved an unset
 * `smb_url` to the owner's own server as `source: 'default'`, so every user who
 * had never set one — including one whose library is a folder — was shown a row
 * about a machine they do not own. `nas-manager`'s mount fallback carried the
 * same hostname and, worse, *acted* on it. Both are gone: an unset `smb_url`
 * now means no share is mounted, and the row says so (D5).
 */
const SMB_URL_EXAMPLE = 'smb://server/share'

/**
 * `app_config` keys for the API surface, defined here so the raw strings have
 * exactly one home — the reason `AI_CONFIG_KEYS` lives in `ai.ts`. `enabled`
 * already existed for this consumer; the other three are slice 1a's.
 */
export const REST_API_CONFIG_KEYS = {
  enabled: 'rest_api_enabled',
  port: 'rest_api_port',
  token: 'rest_api_token',
  bind: 'rest_api_bind'
} as const

/**
 * The port the API listens on unless the owner sets another. Chosen by
 * measurement on 2026-09-22: 8787 is the a local web UI on this machine and 9119
 * another listener, while 8788 was held by nothing (`lsof -nP -iTCP:8788`).
 */
export const DEFAULT_REST_API_PORT = 8788

/** The range `rest_api_port` may hold: unprivileged ports only. */
export const MIN_REST_API_PORT = 1024
export const MAX_REST_API_PORT = 65535

/** The OPDS catalog's four keys: the same shape as the phone API's, and wholly separate from them. */
export const OPDS_CONFIG_KEYS = {
  enabled: 'opds_enabled',
  port: 'opds_port',
  token: 'opds_token',
  bind: 'opds_bind'
} as const

/** The port the OPDS catalog listens on unless the owner sets another: one above the phone API's. */
export const DEFAULT_OPDS_PORT = 8789

const CONFIG_KEYS: Record<keyof EditableSettings, string> = {
  smbUrl: 'smb_url',
  restApiEnabled: REST_API_CONFIG_KEYS.enabled,
  restApiPort: REST_API_CONFIG_KEYS.port,
  restApiToken: REST_API_CONFIG_KEYS.token,
  restApiBind: REST_API_CONFIG_KEYS.bind,
  opdsEnabled: OPDS_CONFIG_KEYS.enabled,
  opdsPort: OPDS_CONFIG_KEYS.port,
  opdsToken: OPDS_CONFIG_KEYS.token,
  opdsBind: OPDS_CONFIG_KEYS.bind,
  // The ask panel's endpoint, model and key. Not in SIDECAR_KEYS below: they are
  // read per request, so changing one must not bounce the Python process out
  // from under a hydration that is in flight.
  aiBaseUrl: ai.AI_CONFIG_KEYS.baseUrl,
  aiModel: ai.AI_CONFIG_KEYS.model,
  aiApiKey: ai.AI_CONFIG_KEYS.apiKey,
  aiBookThresholdUsd: ai.AI_CONFIG_KEYS.bookThreshold,
  aiModelOverrides: ai.AI_CONFIG_KEYS.modelOverrides,
  pythonPath: 'python_path',
  googleBooksApiKey: 'google_books_api_key'
}

/** Changing either of these only takes effect on a fresh sidecar spawn. */
const SIDECAR_KEYS: (keyof EditableSettings)[] = ['pythonPath', 'googleBooksApiKey']

export function getSettings(): SettingsView {
  const values: AppSettings = {
    libraryRoot: getLibraryRoot(),
    // The kind in force. Not in `EditableSettings` — like `libraryRoot` it is
    // written by its own flow (the picker resolves it beside the root), so the
    // batched save must not accept it; the row reports it.
    libraryKind: readLibraryKind(),
    smbUrl: getConfig(CONFIG_KEYS.smbUrl),
    // The API surface's four. The token is the user's own generated credential,
    // so it rides in `values` exactly as the Google Books key does — what never
    // rides anywhere is a *masked* one, which is why the server reads
    // `resolveRestApiConfig()` below instead of this view.
    restApiEnabled: getConfig(CONFIG_KEYS.restApiEnabled),
    restApiPort: getConfig(CONFIG_KEYS.restApiPort),
    restApiToken: getConfig(CONFIG_KEYS.restApiToken),
    restApiBind: getConfig(CONFIG_KEYS.restApiBind),
    opdsEnabled: getConfig(CONFIG_KEYS.opdsEnabled),
    opdsPort: getConfig(CONFIG_KEYS.opdsPort),
    opdsToken: getConfig(CONFIG_KEYS.opdsToken),
    opdsBind: getConfig(CONFIG_KEYS.opdsBind),
    aiBaseUrl: getConfig(CONFIG_KEYS.aiBaseUrl),
    aiModel: getConfig(CONFIG_KEYS.aiModel),
    aiApiKey: getConfig(CONFIG_KEYS.aiApiKey),
    aiBookThresholdUsd: getConfig(CONFIG_KEYS.aiBookThresholdUsd),
    aiModelOverrides: getConfig(CONFIG_KEYS.aiModelOverrides),
    pythonPath: getConfig(CONFIG_KEYS.pythonPath),
    googleBooksApiKey: getConfig(CONFIG_KEYS.googleBooksApiKey)
  }

  const aiStatus = ai.getStatus()
  const aiKey = ai.resolveKey()
  const python = sidecar.resolvePython()
  const googleKey = sidecar.resolveGoogleBooksKey()

  return {
    values,
    // Where the phone's socket is, and where the phone should point — composed
    // here, in the main process, because the address it names is resolved from
    // this machine's own interfaces (D13's "the listen status is resolved into
    // `SettingsView` in the main process rather than held in a store").
    restApi: getRestApiView(),
    opds: getOpdsView(),
    // D7: the one line naming the cloud client that holds this folder, or null.
    // Composed here because the folder is a path only the main process holds —
    // the renderer has no `homedir` and no business having one.
    syncRootNote: syncRootDetail(),
    resolved: {
      // **No compiled-in default any more** (D5). `none` is the honest source
      // for an unset field now that nothing is in force, and the detail is the
      // sentence that tells a network user what will *not* happen — the
      // placeholder it replaces named someone else's server.
      smbUrl: {
        value: values.smbUrl,
        source: values.smbUrl ? 'configured' : 'none',
        detail: smbUrlDetail(Boolean(values.smbUrl))
      },
      // `auto`, not `configured`: the app resolved it from the folder rather
      // than the user typing it, and `none` until a health check has resolved
      // one — the stale case (a library that predates the key) the row exists
      // to make visible.
      libraryKind: {
        // The *name*, not the union member: the renderer may not import the
        // composer across the bridge, and a row rendering `local` verbatim would
        // be a second place this vocabulary lives.
        value: storageKindLabel(values.libraryKind),
        source: values.libraryKind ? 'auto' : 'none',
        detail: libraryKindDetail(values.libraryKind)
      },
      // The endpoint and the model already carry their own detail lines from the
      // one place that computes them, so Settings and the panel cannot disagree
      // about whether the payload stays on this machine.
      aiBaseUrl: aiStatus.endpoint,
      aiModel: aiStatus.model,
      // Never echoed back in `resolved`, the rule the Google Books key follows:
      // the configured value is the user's own and already rides in `values`, so
      // what is left to report is where the key in force came from.
      aiApiKey: {
        value: null,
        source: aiKey.value ? aiKey.source : 'none',
        detail: aiKey.value ? mask(aiKey.value) : 'Unset — a local model usually needs no key'
      },
      pythonPath: {
        value: python.path,
        source: python.source,
        detail:
          python.source === 'none'
            ? 'No interpreter found — metadata features are disabled'
            : describeVersion(python.path)
      },
      // Never echoed back in `resolved`: an env-provided key isn't the user's
      // to edit here, and the configured one already rides along in `values`
      googleBooksApiKey: {
        value: null,
        source: googleKey.source,
        detail: googleKey.key ? mask(googleKey.key) : 'Unset — Google Books runs unauthenticated'
      }
    },
    sidecarRestartPending: sidecar.isRestartPending()
  }
}

/** The sync-root line for the root in force, or null (D7). */
function syncRootDetail(): string | null {
  const root = getLibraryRoot()
  if (!root) return null
  const client = syncClientFor(root, homedir())
  return client ? syncRootNote(client) : null
}

/**
 * Apply the fields present in `updates`. Absent fields are left alone; a field
 * present but blank is cleared back to auto-detection. Validates everything
 * before writing anything, so a rejected save changes nothing.
 *
 * Synchronous on purpose, and the Settings dialog's entry point is
 * `saveSettingsAndApply` below — this is the write, that one is the write plus
 * the listener it implies. A caller that only means to change a stored value
 * (a case, a migration path) wants this one.
 */
export function saveSettings(updates: Partial<EditableSettings>): void {
  const entries = Object.entries(updates) as [keyof EditableSettings, string | null][]
  const normalized = entries.map(([field, raw]) => [field, (raw ?? '').trim()] as const)

  for (const [field, value] of normalized) {
    if (value) validate(field, value)
  }
  assertDistinctPorts(new Map(normalized))

  // Compared against the stored values so a no-op re-save doesn't bounce the
  // sidecar out from under a hydration that's in flight
  let sidecarAffected = false
  for (const [field, value] of normalized) {
    const key = CONFIG_KEYS[field]
    const before = getConfig(key) ?? ''
    if (value === before) continue
    if (value) setConfig(key, value)
    else deleteConfig(key)
    if (SIDECAR_KEYS.includes(field)) sidecarAffected = true
  }

  // Enabling the API generates its credential **when there is none**, and only
  // then: a second enable — or a re-save while it is already on — must never
  // replace the token the phone has been configured with, and disabling does not
  // delete it, so re-enabling hands the same URL and credential back. A token
  // the user cleared is a token they asked to be gone, so the next enable makes
  // a fresh one.
  //
  // Written after the loop rather than in `validate`, deliberately: validation
  // runs before any write, and a save that is about to be rejected must leave no
  // token behind.
  const enabling = normalized.some(
    ([field, value]) => field === 'restApiEnabled' && value === 'true'
  )
  if (enabling && !getConfig(REST_API_CONFIG_KEYS.token)) {
    setConfig(REST_API_CONFIG_KEYS.token, generateApiToken())
  }
  // The OPDS catalog's twin of the above, for its own token and nothing else.
  const enablingOpds = normalized.some(
    ([field, value]) => field === 'opdsEnabled' && value === 'true'
  )
  if (enablingOpds && !getConfig(OPDS_CONFIG_KEYS.token)) {
    setConfig(OPDS_CONFIG_KEYS.token, generateApiToken())
  }

  // The interpreter and the API key are both read at spawn time — and the
  // restart waits for the calls in flight rather than cancelling them
  if (sidecarAffected) sidecar.restartWhenIdle()
}

/**
 * A fresh credential: 32 random bytes, hex. Generated over a user-chosen
 * password because a token that is only ever used here cannot be a credential
 * reused from somewhere else (the OPDS spec's D8, adopted as written). Shared
 * by the phone API and the OPDS catalog, each of which keeps its own.
 */
function generateApiToken(): string {
  return randomBytes(32).toString('hex')
}

/**
 * The phone API and the OPDS catalog each need a port of their own.
 *
 * Checked on the ports as they will stand *after* this save — a field the save
 * leaves out keeps its stored value, and a blank one is its default — because a
 * clash is a pair, not a value: either field can be the one that makes it. Only a
 * save that touches a port is refused, so a clash already in the store (written
 * before this check, or by hand) never blocks an unrelated save; it still shows
 * as the later starter's `EADDRINUSE`, as it did before. Refused whatever the two
 * binds are: a clash that only the binds keep apart would surface the day the
 * owner blanks one of them, far from the save that set it up.
 */
function assertDistinctPorts(updates: Map<keyof EditableSettings, string>): void {
  if (!updates.has('restApiPort') && !updates.has('opdsPort')) return
  const after = (field: 'restApiPort' | 'opdsPort'): string | null =>
    updates.has(field) ? updates.get(field) || null : getConfig(CONFIG_KEYS[field])
  const rest = resolveRestApiPort(after('restApiPort'))
  const opds = resolveOpdsPort(after('opdsPort'))
  if (rest === opds) {
    throw new Error(
      `Port ${rest} is set for both the phone API and the OPDS catalog — each needs its own port`
    )
  }
}

function validate(field: keyof EditableSettings, value: string): void {
  switch (field) {
    case 'smbUrl':
      if (!/^smb:\/\/\S+$/.test(value)) {
        throw new Error(`Not an SMB URL: ${value} — expected something like ${SMB_URL_EXAMPLE}`)
      }
      return
    case 'aiBaseUrl':
      if (!ai.isHttpUrl(value)) {
        throw new Error(
          `Not an endpoint URL: ${value} — expected something like ${ai.DEFAULT_AI_BASE_URL}`
        )
      }
      return
    case 'aiModel':
      // Presence is the whole requirement here. Whether the model actually
      // exists is the endpoint's answer to give, and a wrong name fails the
      // request with the server's own sentence rather than being rejected blind.
      return
    case 'aiApiKey':
      // Only a live request can tell a good key from a bad one — the same
      // reasoning the Google Books key already documents.
      return
    case 'aiBookThresholdUsd': {
      const amount = Number(value)
      // Positive range test so NaN fails; `Number('')` cannot reach here (blank clears)
      if (!(Number.isFinite(amount) && amount >= 0)) {
        throw new Error(`Not an amount: ${value} — expected dollars, 0 or more`)
      }
      return
    }
    case 'aiModelOverrides':
      assertModelOverrides(value)
      return
    case 'pythonPath':
      assertExecutable(value, 'Python interpreter')
      assertPythonVersion(value)
      return
    case 'googleBooksApiKey':
      // Only a live request could tell a good key from a bad one, and a
      // rejected key already degrades to unauthenticated fetches
      return
    case 'restApiEnabled':
    case 'opdsEnabled':
      // `'true'`/`'false'` rather than a boolean because `app_config` is a
      // string table — and strict rather than case-insensitive so the one value
      // the server reads (`=== 'true'`) is the one value that can be stored.
      if (value !== 'true' && value !== 'false') {
        throw new Error(`Not a flag: ${value} — expected 'true' or 'false'`)
      }
      return
    case 'restApiPort':
    case 'opdsPort': {
      const port = /^\d+$/.test(value) ? Number(value) : NaN
      // Written as a positive range test on purpose: `port < MIN || port > MAX`
      // is false for NaN, so `'eighty'` would sail through a negative test
      if (!(port >= MIN_REST_API_PORT && port <= MAX_REST_API_PORT)) {
        throw new Error(
          `Not a port: ${value} — expected an integer from ${MIN_REST_API_PORT} to ${MAX_REST_API_PORT}`
        )
      }
      return
    }
    case 'restApiToken':
    case 'opdsToken':
      // Never typed by hand (it is generated on enable), so this only has to
      // stop a value an HTTP header cannot carry — and it never echoes the
      // value back, only its length: a rejected credential is still a secret.
      if (!/^[!-~]{16,}$/.test(value)) {
        throw new Error(
          `Not a token: ${value.length} characters — a token is at least 16 printable characters with no spaces`
        )
      }
      return
    case 'opdsBind':
      if (!isAllowedBindAddress(value)) {
        throw new Error(
          `Not a bind address: ${value} — OPDS binds loopback or a tailnet address (${TAILNET_CIDR})`
        )
      }
      return
    case 'restApiBind':
      // The same rule the server binds by, from the same function, so a value
      // that saves is a value that starts — and the refusal lands here, where
      // the user can read it, rather than at the next launch.
      if (!isAllowedBindAddress(value)) {
        throw new Error(
          `Not a bind address: ${value} — the API binds loopback or a tailnet address (${TAILNET_CIDR})`
        )
      }
      return
  }
}

const OVERRIDE_FIELDS = ['contextWindow', 'inputPerMTok', 'outputPerMTok', 'cachedInputPerMTok']

/** The text is stored verbatim and read back by `readModelOverrides`, so a shape it would mis-read is refused here. */
function assertModelOverrides(value: string): void {
  const refuse = (why: string): never => {
    throw new Error(`Not a valid set of model figures: ${why}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return refuse('not JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return refuse('expected an object keyed by model id')
  }
  for (const [model, figures] of Object.entries(parsed)) {
    if (typeof figures !== 'object' || figures === null || Array.isArray(figures)) {
      return refuse(`${model} needs an object of figures`)
    }
    for (const [field, number] of Object.entries(figures)) {
      if (!OVERRIDE_FIELDS.includes(field)) return refuse(`${model} has an unknown field ${field}`)
      if (typeof number !== 'number' || !Number.isFinite(number) || number < 0) {
        return refuse(`${model}.${field} must be a number, 0 or more`)
      }
    }
  }
}

function assertExecutable(path: string, label: string): void {
  if (!existsSync(path)) throw new Error(`No ${label} at ${path}`)
  if (!statSync(path).isFile()) throw new Error(`Not a file: ${path} — pick the ${label} itself`)
}

function assertPythonVersion(path: string): void {
  const res = spawnSync(path, ['--version'], { encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`${path} did not run — is it a Python interpreter?`)
  const version = parseVersion(`${res.stdout}${res.stderr}`)
  if (!version) throw new Error(`Could not read a version from ${path}`)
  if (!meetsMinimum(version)) {
    throw new Error(
      `Python ${version[0]}.${version[1]} is too old — the sidecar needs ${MIN_PYTHON[0]}.${MIN_PYTHON[1]} or newer`
    )
  }
}

/** Enough of a key to recognize, not enough to use. */
function mask(key: string): string {
  return key.length <= 8 ? '••••' : `${key.slice(0, 4)}••••${key.slice(-4)}`
}

export function describeVersion(path: string | null): string | undefined {
  if (!path) return undefined
  const res = spawnSync(path, ['--version'], { encoding: 'utf8' })
  if (res.status !== 0) return undefined
  return `${res.stdout}${res.stderr}`.trim().split('\n')[0]
}

// ---------------------------------------------------------------------------
// The API surface, resolved for the server
// ---------------------------------------------------------------------------

/** What `api/rest.ts` runs with: the four keys, resolved. */
export interface ResolvedRestApiConfig {
  /** `rest_api_enabled === 'true'` — absent or anything else means nothing listens. */
  enabled: boolean
  /** The port to bind, or the default when the key is unset or unusable. */
  port: number
  /** An address named in `rest_api_bind`, or `''` to resolve one from the interfaces. */
  bind: string
  /**
   * The credential in force, or null when there is none — in which case the
   * server refuses to start rather than serving without one.
   */
  token: string | null
}

/**
 * The values the API server runs with.
 *
 * **The real token, not a masked view.** `getSettings()` deliberately masks a
 * secret in `resolved` (the Google Books key's rule, because that view is the
 * UI's), so routing the server through it would have it compare against
 * `••••` — which is the whole reason this resolver exists rather than a second
 * read of `CONFIG_KEYS` inside `api/rest.ts`.
 *
 * Storage is not trusted on the read path: the port is re-checked against its
 * range and falls back to the default when a hand-edited row holds nonsense —
 * the same shape `theme_tokens` is re-validated on every read with, and the
 * only one of these four whose stored form can make `listen()` throw.
 */
export function resolveRestApiConfig(): ResolvedRestApiConfig {
  return {
    enabled: getConfig(REST_API_CONFIG_KEYS.enabled) === 'true',
    port: resolveRestApiPort(getConfig(REST_API_CONFIG_KEYS.port)),
    bind: getConfig(REST_API_CONFIG_KEYS.bind)?.trim() ?? '',
    token: getConfig(REST_API_CONFIG_KEYS.token)?.trim() || null
  }
}

function resolveRestApiPort(stored: string | null): number {
  const port = stored ? Number(stored) : NaN
  return Number.isInteger(port) && port >= MIN_REST_API_PORT && port <= MAX_REST_API_PORT
    ? port
    : DEFAULT_REST_API_PORT
}

// ---------------------------------------------------------------------------
// The API surface, as the Settings row reads it (slice 2, AC27–28)
// ---------------------------------------------------------------------------

/**
 * Compile-time proof that the row's state union and the socket's own are still
 * the same set of members.
 *
 * The renderer cannot import `api/rest.ts`, so the union is restated in
 * `src/types/settings.types.ts` — and a restatement is a thing that drifts.
 * This assigns in both directions, so a member added or removed on either side
 * fails `npm run typecheck` rather than reaching a row that quietly renders
 * `undefined` for a state nobody thought about.
 */
type SameMembers<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
export const REST_API_STATES_AGREE: SameMembers<RestApiListenState, RestApiStatus['state']> = true

/**
 * The row's live half: the socket's own report, and the URL to type into the
 * phone.
 *
 * **Nothing here decides a state** — AC27 renders `api/rest.ts`'s record rather
 * than a second opinion about it, which is why the report is copied across
 * whole. What *is* decided here is the URL, and it is decided here because the
 * address it names comes from this machine's interfaces: the resolver that the
 * server itself binds by (`resolveBindAddress`) and the same `rest_api_port`
 * the server would use, so the URL a row shows and the address a phone reaches
 * cannot disagree. A refusal is carried, not swallowed: `addressReason` is the
 * resolver's own sentence, and the row shows it where the URL would have been.
 */
export function getRestApiView(): RestApiView {
  const config = resolveRestApiConfig()
  const decision = resolveBindAddress(networkInterfaces(), config.bind)
  return {
    status: getRestApiStatus(),
    address: decision.address,
    addressSource: decision.source,
    addressReason: decision.reason,
    port: config.port,
    // The bind was refused: there is no URL to type, and the reason says which
    // rule refused it — never a loopback URL standing in for one.
    url: decision.address ? restApiUrl(decision.address, config.port) : null
  }
}

/** `http://host:port`. An IPv6 literal is bracketed — `http://[::1]:8788`. */
function restApiUrl(address: string, port: number): string {
  return `http://${address.includes(':') ? `[${address}]` : address}:${port}`
}

/**
 * The save the Settings dialog performs: the fields, then the listener that has
 * to agree with them, then the view to show.
 *
 * **Why the write and the listener are one call.** `api/rest.ts` captures the
 * token, the port and the bind **by closure when the server is created**, so a
 * save that *changes* one of them leaves a running socket comparing the old
 * credential until the next start (the pre-merge review's finding, slice 2's
 * own work). `saveSettings`'s own precedent is `sidecarAffected` →
 * `sidecar.restart()`; this is that rule for the listen-time keys, and it has
 * to be awaited rather than fired and forgotten — a switch that writes the flag
 * and returns before the socket has moved would leave the row reporting a state
 * that is already stale, which is the failure AC27 names.
 *
 * The write stays synchronous and inside `saveSettings`, so a validation
 * failure still throws before anything is written, and so the app's existing
 * settings cases (AC30) keep deciding the write path exactly as they did.
 */
export async function saveSettingsAndApply(
  updates: Partial<EditableSettings>
): Promise<SettingsView> {
  const before = resolveRestApiConfig()
  const opdsBefore = resolveOpdsConfig()
  saveSettings(updates)
  await syncRestApiListener(before)
  await syncOpdsListener(opdsBefore)
  return getSettings()
}

/**
 * Make the listener agree with the config just written.
 *
 * Four outcomes, and only the third is subtle:
 *
 * 1. The flag is off → `stopRestApi()`, which is a settled no-op when nothing
 *    was started (disabling twice is not an error).
 * 2. It is on and the socket is missing or failed → stop, then start: a save is
 *    the retry the owner has, and a `failed` row that never retries would make
 *    the reason it shows unanswerable from the UI.
 * 3. It is on, the socket is listening, and no listen-time key moved → *nothing*.
 *    The `sidecarAffected` rule one layer over: a re-save of an unrelated field
 *    (or a no-op Save) must not bounce the listener out from under a download
 *    in flight.
 * 4. It is on and port, bind or token moved → stop, then start, because the
 *    running socket is serving the values it captured.
 *
 * Never fatal (invariant 12): neither `stopRestApi()` nor
 * `startRestApiIfEnabled()` throws — a bind this machine refuses is recorded in
 * the status the row renders, with the reason.
 */
async function syncRestApiListener(before: ResolvedRestApiConfig): Promise<void> {
  const after = resolveRestApiConfig()
  if (!after.enabled) {
    await stopRestApi()
    return
  }

  const moved =
    before.port !== after.port || before.bind !== after.bind || before.token !== after.token
  if (!moved && getRestApiStatus().state === 'listening') return

  await stopRestApi()
  await startRestApiIfEnabled()
}

// ---------------------------------------------------------------------------
// The OPDS catalog: resolved for the server, read by the row, kept in sync
// ---------------------------------------------------------------------------

/** What `api/opds.ts` runs with: the four keys, resolved. */
export interface ResolvedOpdsConfig {
  /** `opds_enabled === 'true'` — absent or anything else means nothing listens. */
  enabled: boolean
  /** The port to bind, or the default when the key is unset or unusable. */
  port: number
  /** An address named in `opds_bind`, or `''` to resolve one from the interfaces. */
  bind: string
  /** The credential in force, or null when there is none (the server then refuses to start). */
  token: string | null
}

/** The values the OPDS server runs with: the real token, and a port re-checked against its range, as `resolveRestApiConfig` does. */
export function resolveOpdsConfig(): ResolvedOpdsConfig {
  return {
    enabled: getConfig(OPDS_CONFIG_KEYS.enabled) === 'true',
    port: resolveOpdsPort(getConfig(OPDS_CONFIG_KEYS.port)),
    bind: getConfig(OPDS_CONFIG_KEYS.bind)?.trim() ?? '',
    token: getConfig(OPDS_CONFIG_KEYS.token)?.trim() || null
  }
}

function resolveOpdsPort(stored: string | null): number {
  const port = stored ? Number(stored) : NaN
  return Number.isInteger(port) && port >= MIN_REST_API_PORT && port <= MAX_REST_API_PORT
    ? port
    : DEFAULT_OPDS_PORT
}

/** Compile-time proof that the row's OPDS state union and the socket's are the same set of members. */
export const OPDS_STATES_AGREE: SameMembers<OpdsListenState, OpdsStatus['state']> = true

/**
 * The OPDS row's live half. `interfaces` is the seam a test injects a tailnet
 * through; production reads this machine's own.
 */
export function getOpdsView(
  interfaces: InterfaceMap = networkInterfaces() as InterfaceMap
): OpdsView {
  const config = resolveOpdsConfig()
  const decision = resolveBindAddress(interfaces, config.bind)
  return {
    status: getOpdsStatus(),
    address: decision.address,
    addressSource: decision.source,
    // The resolver words its refusals for the REST key; this row names its own
    // (the server does the same rewrite for its status reason).
    addressReason: decision.reason?.replaceAll('rest_api_bind', 'opds_bind') ?? null,
    port: config.port,
    // The catalog answers only under `/opds` (an authenticated `GET /` is the
    // uniform 404) and OPDS clients do not add the path themselves.
    url: decision.address ? `${restApiUrl(decision.address, config.port)}/opds` : null
  }
}

/** The OPDS twin of `syncRestApiListener`: the same four outcomes over the OPDS keys. */
async function syncOpdsListener(before: ResolvedOpdsConfig): Promise<void> {
  const after = resolveOpdsConfig()
  if (!after.enabled) {
    await stopOpds()
    return
  }

  const moved =
    before.port !== after.port || before.bind !== after.bind || before.token !== after.token
  if (!moved && getOpdsStatus().state === 'listening') return

  await stopOpds()
  await startOpdsIfEnabled()
}
