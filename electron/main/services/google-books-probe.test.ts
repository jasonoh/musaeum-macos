import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GOOGLE_BOOKS_VOLUMES_URL, probeGoogleBooksKey } from './google-books-probe'
import * as sidecar from './sidecar'

/**
 * The Google Books key Test, against a stubbed `fetch`. The bodies are the
 * shapes Google answered with on 2026-12-09 (an invalid key, no key at all);
 * the live request itself is the PR's live check, not a case here — a suite
 * must not depend on Google's quota.
 */

vi.mock('./sidecar', () => ({
  resolveGoogleBooksKey: vi.fn(() => ({ key: null, source: 'none' }))
}))

const INVALID_KEY_BODY = JSON.stringify({
  error: {
    code: 400,
    message: 'API key not valid. Please pass a valid API key.',
    status: 'INVALID_ARGUMENT',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'API_KEY_INVALID',
        domain: 'googleapis.com'
      }
    ]
  }
})

const QUOTA_BODY = JSON.stringify({
  error: {
    code: 429,
    message:
      "Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service 'books.googleapis.com'."
  }
})

const fetchMock = vi.fn<typeof fetch>()

function answer(status: number, body = '{"totalItems":1}'): void {
  fetchMock.mockResolvedValue(new Response(body, { status }))
}

/** The one request the probe made: its URL and headers. */
function sent(): { url: string; headers: Record<string, string> } {
  const [url, init] = fetchMock.mock.calls[0]!
  return { url: String(url), headers: (init?.headers ?? {}) as Record<string, string> }
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.mocked(sidecar.resolveGoogleBooksKey).mockReturnValue({ key: null, source: 'none' })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('probeGoogleBooksKey', () => {
  it('sends the form’s key in a header, never in the URL', async () => {
    answer(200)
    await probeGoogleBooksKey({ apiKey: '  form-key  ' })

    const { url, headers } = sent()
    expect(url.startsWith(GOOGLE_BOOKS_VOLUMES_URL)).toBe(true)
    expect(url).not.toContain('form-key')
    expect(url).not.toMatch(/[?&]key=/)
    expect(headers['x-goog-api-key']).toBe('form-key')
  })

  it('answers ok when Google answers', async () => {
    answer(200)
    const result = await probeGoogleBooksKey({ apiKey: 'form-key' })

    expect(result).toMatchObject({ verdict: 'ok', keySource: 'form', status: 200 })
    expect(result.message).toMatch(/accepted the key/)
  })

  it('tests the key the app would use when the form’s is blank', async () => {
    vi.mocked(sidecar.resolveGoogleBooksKey).mockReturnValue({ key: 'env-key', source: 'env' })
    answer(200)

    const result = await probeGoogleBooksKey({ apiKey: '' })

    expect(sent().headers['x-goog-api-key']).toBe('env-key')
    expect(result.keySource).toBe('env')
  })

  it('reads Google’s invalid-key answer as a rejected key, in Google’s words', async () => {
    answer(400, INVALID_KEY_BODY)
    const result = await probeGoogleBooksKey({ apiKey: 'not-a-key' })

    expect(result.verdict).toBe('rejected')
    expect(result.message).toBe(
      'Google rejected the key: API key not valid. Please pass a valid API key.'
    )
  })

  it('does not blame the key for a 400 that does not name it', async () => {
    answer(400, JSON.stringify({ error: { message: 'Invalid value' } }))
    const result = await probeGoogleBooksKey({ apiKey: 'form-key' })

    expect(result.verdict).toBe('refused')
  })

  it('says a key of one’s own avoids the shared quota when no key hit a 429', async () => {
    answer(429, QUOTA_BODY)
    const result = await probeGoogleBooksKey({ apiKey: null })

    expect(result).toMatchObject({ verdict: 'refused', keySource: 'none', status: 429 })
    expect(result.message).toMatch(/shared quota is used up/)
    expect(result.message).toMatch(/key of your own/)
  })

  it('carries Google’s own sentence and the status on any other refusal', async () => {
    answer(
      403,
      JSON.stringify({ error: { message: 'Books API has not been used in project 1 before' } })
    )
    const result = await probeGoogleBooksKey({ apiKey: 'form-key' })

    expect(result).toMatchObject({ verdict: 'refused', status: 403 })
    expect(result.message).toBe(
      'Google refused the request (HTTP 403): Books API has not been used in project 1 before.'
    )
  })

  it('survives a body that is not JSON', async () => {
    answer(502, '<html>Bad Gateway</html>')
    const result = await probeGoogleBooksKey({ apiKey: 'form-key' })

    expect(result).toMatchObject({ verdict: 'refused', status: 502 })
  })

  it('names what went wrong when Google cannot be reached', async () => {
    fetchMock.mockRejectedValue(
      new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) })
    )
    const result = await probeGoogleBooksKey({ apiKey: 'form-key' })

    expect(result).toMatchObject({ verdict: 'unreachable', status: null })
    expect(result.message).toBe('Could not reach Google Books (ENOTFOUND).')
  })

  it('gives up after its timeout and says so', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
        })
    )
    const result = await probeGoogleBooksKey({ apiKey: 'form-key' }, { timeoutMs: 20 })

    expect(result.verdict).toBe('timeout')
  })
})
