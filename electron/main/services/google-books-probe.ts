import type {
  GoogleBooksProbeRequest,
  GoogleBooksProbeResult,
  GoogleBooksProbeVerdict
} from '@shared/settings.types'
import { resolveGoogleBooksKey } from './sidecar'

/**
 * Test a Google Books key from the value in the Settings form, before it is
 * saved (triage item 16; the owner's call, 2026-12-09: in the main process,
 * after `ai.probe`).
 *
 * `validate` accepts any key on purpose ("only a live request could tell"), so
 * until this existed a wrong key showed up only as worse metadata. This is
 * that live request: one `GET` of the volumes endpoint the sidecar's fetcher
 * uses (`sidecar/fetchers/google_books.py`'s `API_URL` — the one place that URL
 * is repeated), for one fixed ISBN, asking for nothing but `totalItems`.
 *
 * The key goes in the `x-goog-api-key` header, never the query string, so it
 * is not part of any URL this app builds or logs. Measured 2026-12-09: Google
 * answers a header-borne key exactly as a `key=` one.
 *
 * The verdict ladder, measured against the live API on 2026-12-09:
 *
 * - **400 naming `API_KEY_INVALID` is about the key** → `rejected`, with
 *   Google's own sentence ("API key not valid. Please pass a valid API key.").
 * - **Any other refusal is not** → `refused`, with Google's sentence and the
 *   status: a 403 is an API not enabled for the key's project or a key
 *   restricted away from Books, and a 429 is a quota. With **no key** a 429 is
 *   the normal answer — the shared unauthenticated quota is used up most days
 *   (measured: "Quota exceeded for quota metric 'Queries' and limit 'Queries per
 *   day'") — and the sentence says that a key of one's own is the way round it.
 * - **No answer** → `unreachable` or `timeout`, which say nothing about the key.
 *
 * Never throws: every failure is a verdict, which is what the Settings row
 * renders.
 */

export const GOOGLE_BOOKS_VOLUMES_URL = 'https://www.googleapis.com/books/v1/volumes'
/** Dune — any ISBN Google holds would do; this one is fixed so the probe is one known request. */
const PROBE_QUERY = '?q=isbn:9780441013593&maxResults=1&fields=totalItems'
const PROBE_TIMEOUT_MS = 15_000

export interface GoogleBooksProbeOptions {
  /** Overridden in tests; the default is `PROBE_TIMEOUT_MS`. */
  timeoutMs?: number
}

export async function probeGoogleBooksKey(
  request: GoogleBooksProbeRequest,
  options: GoogleBooksProbeOptions = {}
): Promise<GoogleBooksProbeResult> {
  const started = Date.now()
  // The form's key, or the one the sidecar would actually use — a key set in
  // the environment is invisible to the renderer, and a Test that ignored it
  // would answer a different question than the one the app runs under
  const fromForm = request.apiKey?.trim() || null
  const resolved = resolveGoogleBooksKey()
  const key = fromForm ?? resolved.key
  const keySource = fromForm ? 'form' : resolved.source

  const result = (
    verdict: GoogleBooksProbeVerdict,
    message: string,
    status: number | null = null
  ): GoogleBooksProbeResult => ({
    verdict,
    message,
    keySource,
    status,
    elapsedMs: Date.now() - started
  })

  const headers: Record<string, string> = { accept: 'application/json' }
  if (key) headers['x-goog-api-key'] = key

  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  let response: Response
  try {
    response = await fetch(GOOGLE_BOOKS_VOLUMES_URL + PROBE_QUERY, {
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (err) {
    if (isTimeout(err)) {
      return result(
        'timeout',
        `Google Books did not answer within ${Math.round(timeoutMs / 1000)} s.`
      )
    }
    // undici's own message is "fetch failed"; the cause carries what happened
    const cause = (err as { cause?: { code?: unknown; message?: unknown } })?.cause
    const detail =
      (typeof cause?.code === 'string' && cause.code) ||
      (typeof cause?.message === 'string' && cause.message) ||
      (err instanceof Error ? err.message : String(err))
    return result('unreachable', `Could not reach Google Books (${detail}).`)
  }

  if (response.ok) {
    return result(
      'ok',
      key
        ? 'Google Books accepted the key.'
        : 'Google Books answered without a key — on the shared quota, which runs out most days.',
      response.status
    )
  }

  const error = readError(await response.text().catch(() => ''))
  if (response.status === 400 && error.reasons.includes('API_KEY_INVALID')) {
    return result('rejected', `Google rejected the key${sentence(error.message)}`, response.status)
  }
  if (response.status === 429 && !key) {
    return result(
      'refused',
      `Google refused the request without a key: the shared quota is used up (HTTP 429). A key of your own avoids this.`,
      response.status
    )
  }
  return result(
    'refused',
    `Google refused the request (HTTP ${response.status})${sentence(error.message)}`,
    response.status
  )
}

/** Google's error body: its sentence, and the machine reasons in `details`. */
function readError(body: string): { message: string | null; reasons: string[] } {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: unknown; details?: { reason?: unknown }[] }
    }
    const message = typeof parsed.error?.message === 'string' ? parsed.error.message : null
    const reasons = (parsed.error?.details ?? [])
      .map((d) => d?.reason)
      .filter((r): r is string => typeof r === 'string')
    return { message, reasons }
  } catch {
    return { message: null, reasons: [] }
  }
}

/** `: <Google's sentence>` ending in a full stop, or just a full stop. */
function sentence(detail: string | null): string {
  if (!detail) return '.'
  return /[.!?]$/.test(detail) ? `: ${detail}` : `: ${detail}.`
}

/** `AbortSignal.timeout` rejects with a `TimeoutError`; undici's own paths carry a code. */
function isTimeout(err: unknown): boolean {
  const name = (err as { name?: unknown })?.name
  if (name === 'TimeoutError' || name === 'AbortError') return true
  const code =
    (err as { code?: unknown; cause?: { code?: unknown } })?.cause?.code ??
    (err as { code?: unknown })?.code
  return code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT'
}
