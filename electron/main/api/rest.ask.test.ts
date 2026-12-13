import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeBook } from '../../../test/helpers/book'
import { AI_CONFIG_KEYS } from '../services/ai'
import { ASK_BODY_MAX_BYTES } from '../services/api/ask'
import { resetBookSectionsCacheForTests } from '../services/book-sections'
import * as db from '../services/db'
import { setMainWindow } from '../services/events'
import * as nas from '../services/nas-manager'
import * as sidecar from '../services/sidecar'
import { ASK_HEARTBEAT_MS, createRestApiServer } from './rest'

/**
 * `POST /api/ai/ask` over a real socket, against a stub OpenAI-compatible
 * endpoint. No model is needed and the NAS is not involved: the relay reads one
 * book row and talks to the stub. Events the desktop window would receive are
 * captured on a stand-in window so "a phone's ask never paints into the Mac
 * reader" is a measurement and not a reading of the code.
 *
 * Three things this file exists to decide that no other file can:
 *
 * - **The order of the refusals** (400, then 404, then 503, then `busy`) is a
 *   property of the socket's handler, not of `runAsk`.
 * - **The gate and the hang-up** need a client that really goes away, so the
 *   bytes they hold and the slots they release are observable.
 * - **The health member** joins `ai.getStatus()` to `shape.ts`'s `healthAi` on
 *   the wire; `rest.test.ts` mocks its way around the machine's own config, and
 *   the two cases below decide the member against a stub endpoint instead.
 */

const { APP_VERSION } = vi.hoisted(() => ({ APP_VERSION: '9.9.9-test' }))

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>()
  // The health route reads `app.getVersion()` and the shared mock has no such
  // method (which is why `rest.test.ts` carries this same mock): without it the
  // two health cases below answer 500 from the handler's own catch.
  return { ...actual, app: { ...actual.app, getVersion: () => APP_VERSION } }
})

vi.mock('../services/sidecar', () => ({
  assertAvailable: vi.fn(),
  call: vi.fn(),
  onNotification: vi.fn(() => () => {})
}))

vi.mock('../services/nas-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/nas-manager')>()
  return { ...actual, isOnline: vi.fn(() => true) }
})

const TOKEN = 'a1b2c3d4'.repeat(8)
const SECTION =
  'It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness.'

/**
 * A section long enough for `passageWindow` to window it (`PASSAGE_CHAR_CAP` is
 * 6,000), with an identifiable head and an identifiable phrase deep inside it:
 * the case that decides "the offset's neighbourhood, not the section's head"
 * needs both, or a prefix would satisfy it.
 */
const HEAD_PHRASE = 'The first words of the section are these.'
const DEEP_PHRASE = 'the boatswain answered the whistle'
const SECTION_LONG = [
  HEAD_PHRASE,
  'filler sentence. '.repeat(600),
  DEEP_PHRASE,
  'more filler. '.repeat(1200)
].join(' ')
const DEEP_OFFSET = SECTION_LONG.indexOf(DEEP_PHRASE)

let api: Server
let base: string
let upstream: Server[] = []
let windowEvents: { channel: string; payload: unknown }[] = []

beforeEach(async () => {
  db.closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
  upstream = []
  windowEvents = []
  for (const key of ['MUSAEUM_AI_BASE_URL', 'MUSAEUM_AI_MODEL', 'MUSAEUM_AI_API_KEY']) {
    vi.stubEnv(key, '')
  }
  setMainWindow({
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, payload: unknown) => windowEvents.push({ channel, payload })
    }
  } as unknown as Parameters<typeof setMainWindow>[0])
  db.insertBook({ ...makeBook('b1', 'A Tale of Two Cities'), author: 'Charles Dickens' })

  api = createRestApiServer(
    { enabled: true, port: 0, bind: '127.0.0.1', token: TOKEN },
    { askHeartbeatMs: 40 }
  )
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
})

afterEach(async () => {
  vi.unstubAllEnvs()
  setMainWindow(null)
  api.closeAllConnections()
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await Promise.all(
    upstream.map(
      (s) => new Promise<void>((done) => (s.closeAllConnections(), s.close(() => done())))
    )
  )
})

async function stub(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: string[] = []
  const closed: boolean[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')))
    req.on('end', () => {
      requests.push(raw)
      // **The socket's own close, not the request stream's.** An
      // `IncomingMessage` here emits `'close'` the moment its body is consumed,
      // so a listener on it would report every request as abandoned and the
      // cancellation case below would pass without a cancel.
      res.on('close', () => closed.push(true))
      handler(req, res)
    })
  })
  upstream.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  db.setConfig(AI_CONFIG_KEYS.baseUrl, url)
  db.setConfig(AI_CONFIG_KEYS.model, 'test-model')
  return { requests, closed }
}

/**
 * End a test's hung asks the way a phone does, then wait until each upstream
 * request has been cancelled. The upstream's own close is the observable end of
 * a relay's ask (the gate is private to the server), so no test finishes with a
 * slot still being torn down. Callers have already seen each ask's 200 and
 * `up.requests` reach `n`, so the abort lands after the upstream body did.
 */
async function hangUp(up: { requests: string[]; closed: boolean[] }, ...ctrls: AbortController[]) {
  await vi.waitFor(() => expect(up.requests).toHaveLength(ctrls.length))
  for (const c of ctrls) c.abort()
  await vi.waitFor(() => expect(up.closed).toHaveLength(ctrls.length))
}

const sse = (text: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
const answering =
  (...deltas: string[]) =>
  (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const d of deltas) res.write(sse(d))
    res.end('data: [DONE]\n\n')
  }
/** An upstream that sends one token and then never finishes. */
const hanging = (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(sse('one'))
}

const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
const post = (body: unknown, headers: Record<string, string> = auth, signal?: AbortSignal) =>
  fetch(`${base}/api/ai/ask`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal
  })

const ASK = {
  bookId: 'b1',
  mode: 'ask',
  section: { label: 'Book the First', text: SECTION, offset: null },
  fraction: 0.1,
  question: 'What is the tone of this opening?'
}

/** The named events in a finished stream, comments skipped. */
function events(text: string): { event: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('event:'))
    .map((block) => {
      const [event, data] = block.split('\n')
      return {
        event: event!.replace('event: ', ''),
        data: JSON.parse(data!.replace('data: ', '')) as Record<string, unknown>
      }
    })
}

describe('POST /api/ai/ask — refusals before the stream', () => {
  it('answers 401 with no credential, before any route logic', async () => {
    const res = await post(ASK, { 'content-type': 'application/json' })
    expect(res.status).toBe(401)
  })

  it.each([
    ['not JSON', '{nope'],
    ['an empty body', ''],
    ['an ask with no question', { bookId: 'b1', mode: 'ask' }],
    ['an unknown mode', { bookId: 'b1', mode: 'stream' }]
  ])('answers 400 for %s', async (_name, body) => {
    await stub(answering('x'))
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'bad request' })
  })

  it('answers a body that never finishes, and never asks the model', async () => {
    // A raw socket, because `fetch` cannot lie about `Content-Length`. The reading
    // route has this case of its own; this one decides that the ask route passes
    // the same bound (`deps.bodyTimeoutMs`) to `readJsonBody` rather than waiting
    // on a client that declared more than it sent.
    const up = await stub(answering('x'))
    const lying = createRestApiServer(
      { enabled: true, port: 0, bind: '127.0.0.1', token: TOKEN },
      { bodyTimeoutMs: 150 }
    )
    await new Promise<void>((resolve) => lying.listen(0, '127.0.0.1', resolve))
    const { port } = lying.address() as AddressInfo

    const socket = connect(port, '127.0.0.1')
    await new Promise<void>((resolve) => socket.on('connect', () => resolve()))
    socket.write(
      `POST /api/ai/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n` +
        'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"book'
    )
    const answer = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('no answer within 2s of a 150ms body timeout')),
        2_000
      )
      let text = ''
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString()
        if (text.includes('\r\n\r\n')) {
          clearTimeout(timer)
          resolve(text)
        }
      })
      socket.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    expect(answer).toContain('400 Bad Request')
    expect(up.requests).toEqual([])

    socket.destroy()
    lying.closeAllConnections()
    await new Promise<void>((resolve) => lying.close(() => resolve()))
  })

  it('holds the body to its cap: one byte past is a 400, and the upstream is never called', async () => {
    const up = await stub(answering('x'))
    const pad = 'x'.repeat(ASK_BODY_MAX_BYTES)
    const res = await post(JSON.stringify({ ...ASK, selection: pad }))
    expect(res.status).toBe(400)
    expect(up.requests).toHaveLength(0)
  })

  it('answers 404 for an unknown book', async () => {
    await stub(answering('x'))
    const res = await post({ ...ASK, bookId: 'nope' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not found' })
  })

  it('answers 404 for an unknown book even with no model set: the book is looked up first', async () => {
    // No `stub()` here, so no model is configured and the 503 the next case
    // settles is the answer a reordered handler would give. The body is a valid
    // ask otherwise, so only the order decides this.
    const res = await post({ ...ASK, bookId: 'nope' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not found' })
  })

  it('answers 503 ai unavailable, with a reason, in every mode when no model is set', async () => {
    for (const mode of ['preview', 'probe', 'ask']) {
      const res = await post({ ...ASK, mode })
      expect(res.status).toBe(503)
      const body = (await res.json()) as { error: string; reason: string }
      expect(body.error).toBe('ai unavailable')
      expect(body.reason).toMatch(/model/i)
      expect(res.headers.get('retry-after')).toBeNull()
    }
  })

  it.each(['GET', 'HEAD', 'PUT', 'DELETE'])('answers the uniform 404 to %s', async (method) => {
    const res = await fetch(`${base}/api/ai/ask`, { method, headers: auth })
    expect(res.status).toBe(404)
  })

  it('answers 400 for a bad body that names an unknown book: the body is parsed first', async () => {
    // The bad body here carries a `bookId`, and it names no row — so the parse
    // has to run before the lookup for this to be a 400 at all. The three cases
    // above either carry no `bookId` or name `b1`, the book this suite inserted,
    // so they still answer 400 with the lookup moved up.
    await stub(answering('x'))
    const res = await post({ bookId: 'nope', mode: 'stream' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'bad request' })
  })

  it('owns exactly its own pathname: a path that merely starts with it is 404 too', async () => {
    const up = await stub(answering('x'))

    // The wrong-method half, on both paths: a known path behind a method the
    // route does not answer is not distinguished from no path at all (D11).
    for (const method of ['GET', 'HEAD']) {
      for (const path of ['/api/ai/ask', '/api/ai/asked']) {
        const res = await fetch(`${base}${path}`, { method, headers: auth })
        expect(res.status).toBe(404)
      }
    }

    // **The half that decides `isAskRoute`'s exactness, and the reason it is a
    // `POST`.** A prefix match would route this into the relay and answer 200
    // (or 503, or 400) — the two loops above stay green under that mutation,
    // because the router's arm already requires `POST`. With the endpoint
    // stubbed and no book row for it, a prefix match answers 200 from the relay
    // for a path nothing asked for.
    const asked = await fetch(`${base}/api/ai/asked`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify(ASK)
    })
    expect(asked.status).toBe(404)
    expect(await asked.json()).toEqual({ error: 'not found' })
    expect(up.requests).toHaveLength(0)
  })
})

describe('POST /api/ai/ask — the stream', () => {
  it('previews without calling the model', async () => {
    const up = await stub(answering('never'))
    const res = await post({ ...ASK, mode: 'preview', question: null })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/)
    expect(res.headers.get('cache-control')).toBe('no-store')

    expect(events(await res.text()).map((e) => e.event)).toEqual(['disclosure', 'done'])
    expect(up.requests).toHaveLength(0)
  })

  it('streams an ask: disclosure, deltas in order, one done', async () => {
    await stub(answering('A grand', ' contrast.'))
    const res = await post(ASK)
    const seen = events(await res.text())

    expect(seen.map((e) => e.event)).toEqual(['disclosure', 'delta', 'delta', 'done'])
    expect(seen.filter((e) => e.event === 'delta').map((e) => e.data.text)).toEqual([
      'A grand',
      ' contrast.'
    ])
  })

  it('sends a window around the offset at the passage rung, never the section’s head', async () => {
    const up = await stub(answering('ok'))
    const res = await post({
      ...ASK,
      rung: 'passage',
      section: { label: 'Book the First', text: SECTION_LONG, offset: DEEP_OFFSET }
    })
    const seen = events(await res.text())
    expect(res.status).toBe(200)

    const sent = up.requests[0]!
    // The text at the offset travelled — AC6's second half, decided through the
    // route rather than through `runAsk`: `services/api/ask.test.ts` sends
    // `rung: 'passage'` with `offset: null`, so the head phrase alone satisfies
    // it there.
    expect(sent).toContain(DEEP_PHRASE)
    // ...and the head did not. Two measurements, neither ordering the other:
    // this line proves the section did not go out from its start, the one above
    // that the offset's neighbourhood did. The first of the two can fail with
    // this one passing; this one cannot fail while the first passes, because the
    // head phrase sits ~9,200 characters before the window's start and no window
    // of `PASSAGE_CHAR_CAP` carries both — so the mutation that could move this
    // line, dropping `section.offset`, reddens the first as well.
    expect(sent).not.toContain(HEAD_PHRASE)
    // The disclosure says which of the two went out (the windowed rule in the
    // prompt is the model's half of the same fact).
    expect(seen[0]!.data).toMatchObject({ rung: 'passage', windowed: true })
  })

  it('answers a probe with a verdict and never the raw reply', async () => {
    await stub(answering('RECALL: yes\n', `OPENING: ${SECTION.slice(0, 70)}\n`))
    const res = await post({ ...ASK, mode: 'probe', question: null })
    const text = await res.text()

    expect(events(text).map((e) => e.event)).toEqual(['disclosure', 'verdict', 'done'])
    expect(text).not.toContain('RECALL')
    expect(events(text)[1]!.data).toEqual({ value: 'strong' })
  })

  it('reports an upstream failure as an error event after a 200', async () => {
    db.setConfig(AI_CONFIG_KEYS.baseUrl, 'http://127.0.0.1:1/v1')
    db.setConfig(AI_CONFIG_KEYS.model, 'test-model')
    const res = await post(ASK)
    expect(res.status).toBe(200)
    expect(events(await res.text()).map((e) => e.event)).toEqual(['disclosure', 'error'])
  })

  it('never lets the key reach a response', async () => {
    await stub(answering('ok'))
    db.setConfig(AI_CONFIG_KEYS.apiKey, 'sk-secret')
    const body = await (await post(ASK)).text()
    expect(body).not.toContain('sk-secret')
    const health = await (await fetch(`${base}/api/health`, { headers: auth })).text()
    expect(health).not.toContain('sk-secret')
  })

  it("never paints into the Mac reader: the window sees none of a phone's events", async () => {
    await stub(answering('a', 'b'))
    await (await post(ASK)).text()
    expect(windowEvents).toEqual([])
  })

  it('writes a heartbeat comment while the model is silent', async () => {
    await stub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // silence
    })
    const controller = new AbortController()
    const res = await post(ASK, auth, controller.signal)
    const reader = res.body!.getReader()
    let text = ''
    await vi.waitFor(async () => {
      const { value } = await reader.read()
      text += new TextDecoder().decode(value)
      expect(text).toContain(': ping')
    })
    controller.abort()
  })
})

describe('POST /api/ai/ask — the heartbeat interval', () => {
  it('is the 15 seconds the contract states', () => {
    // The case above runs at the 40 ms seam; this one pins the number a phone's
    // idle timer is set against, to the sentence a client author reads
    const doc = readFileSync(join(process.cwd(), 'docs', 'rest-api.md'), 'utf8')
    const stated = /`: ping`, every (\d+) seconds/.exec(doc)?.[1]
    expect(ASK_HEARTBEAT_MS).toBe(15_000)
    expect(Number(stated) * 1000).toBe(ASK_HEARTBEAT_MS)
  })

  it('is what a server built with no seam beats at', async () => {
    // Only `setInterval` is faked: the sockets and every other timer stay real, so
    // the stream is a real one and only the beat's clock is under the test's hand
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const plain = createRestApiServer({ enabled: true, port: 0, bind: '127.0.0.1', token: TOKEN })
    try {
      await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve))
      const { port } = plain.address() as AddressInfo
      await stub((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        // silence
      })
      const controller = new AbortController()
      const res = await fetch(`http://127.0.0.1:${port}/api/ai/ask`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify(ASK),
        signal: controller.signal
      })
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      let text = ''
      // One read in flight at a time, carried across drains: a read that lost the
      // race to the quiet timer still takes the next chunk, so dropping it would
      // drop the very ping this case is waiting for
      let pending: ReturnType<typeof reader.read> | null = null
      const drain = async (ms: number): Promise<void> => {
        const quiet = new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))
        for (;;) {
          pending ??= reader.read()
          const chunk = await Promise.race([pending, quiet])
          if (chunk === null) return
          pending = null
          if (chunk.done) return
          text += new TextDecoder().decode(chunk.value)
        }
      }

      await drain(150) // the disclosure, and the model's silence
      vi.advanceTimersByTime(ASK_HEARTBEAT_MS - 1)
      await drain(150)
      expect(text).not.toContain(': ping')
      vi.advanceTimersByTime(1)
      await drain(150)
      expect(text).toContain(': ping')
      controller.abort()
    } finally {
      vi.useRealTimers()
      plain.closeAllConnections()
      await new Promise<void>((resolve) => plain.close(() => resolve()))
    }
  })
})

describe('POST /api/ai/ask — concurrency and hanging up', () => {
  it('turns the third concurrent ask away with 503 busy and Retry-After: 1', async () => {
    const up = await stub(hanging)
    const c1 = new AbortController()
    const c2 = new AbortController()
    const first = await post(ASK, auth, c1.signal)
    const second = await post(ASK, auth, c2.signal)
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)

    const third = await post(ASK)
    expect(third.status).toBe(503)
    expect(await third.json()).toEqual({ error: 'busy' })
    expect(third.headers.get('retry-after')).toBe('1')

    await hangUp(up, c1, c2)
  })

  it('aborts the upstream request when the phone hangs up, and frees the slot', async () => {
    const up = await stub(hanging)
    const c1 = new AbortController()
    const c2 = new AbortController()
    expect((await post(ASK, auth, c1.signal)).status).toBe(200)
    expect((await post(ASK, auth, c2.signal)).status).toBe(200)

    await hangUp(up, c1, c2)

    // The slots came back: two more asks are admitted
    const c3 = new AbortController()
    const again = await post(ASK, auth, c3.signal)
    expect(again.status).toBe(200)
    c3.abort()
  })

  it("a phone ask beside the desktop's own question keeps each stream to itself", async () => {
    await stub(answering('x'))
    const { ask } = await import('../services/ai')
    ask({ requestId: 'desktop-1', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] })
    const seen = events(await (await post(ASK)).text())
    await vi.waitFor(() =>
      expect(
        windowEvents.some((e) => (e.payload as { requestId?: string }).requestId === 'desktop-1')
      ).toBe(true)
    )

    expect(seen.map((e) => e.event)).toEqual(['disclosure', 'delta', 'done'])
    expect(
      windowEvents.every((e) => (e.payload as { requestId?: string }).requestId === 'desktop-1')
    ).toBe(true)
  })
})

describe('GET /api/health — the ai member', () => {
  it('is available when a model is set, with the endpoint as host[:port]', async () => {
    await stub(answering('x'))
    const body = (await (await fetch(`${base}/api/health`, { headers: auth })).json()) as {
      ai: Record<string, unknown>
    }
    expect(body.ai).toMatchObject({
      available: true,
      reason: null,
      isLocal: true,
      model: 'test-model'
    })
    expect(String(body.ai.host)).toMatch(/^127\.0\.0\.1:\d+$/)
  })

  it('says why it is off when no model is set', async () => {
    const body = (await (await fetch(`${base}/api/health`, { headers: auth })).json()) as {
      ai: { available: boolean; reason: string; model: null }
    }
    expect(body.ai.available).toBe(false)
    expect(body.ai.reason).toMatch(/model/i)
    expect(body.ai.model).toBeNull()
  })
})

describe('POST /api/ai/ask — the book rung reads the book before it takes a slot (R10)', () => {
  const SECTIONS = {
    sections: [
      { href: 'OEBPS/c1.xhtml', text: 'Call me Ishmael. Some years ago.' },
      { href: 'OEBPS/c2.xhtml', text: 'The carpet-bag.' }
    ],
    toc: [
      { label: 'Loomings', href: 'OEBPS/c1.xhtml', depth: 0 },
      { label: 'The Carpet-Bag', href: 'OEBPS/c2.xhtml', depth: 0 }
    ]
  }
  const BOOK_ASK = {
    bookId: 'e1',
    mode: 'ask',
    rung: 'book',
    question: 'Who tells this story?',
    book: {
      chapters: ['s0'],
      budget: { spent: 0, budget: 0, estimated: false, freeSendUsed: false },
      approvedBudgetUsd: null,
      at: { href: null, fraction: null }
    }
  }
  let root: string
  const epub = () => join(root, 'books', 'e1', 'Book.epub')

  beforeEach(async () => {
    resetBookSectionsCacheForTests()
    vi.mocked(sidecar.call)
      .mockReset()
      .mockResolvedValue(SECTIONS as never)
    // A free, windowed model, so the gate says `send` and the stream reaches the stub.
    db.setConfig(
      AI_CONFIG_KEYS.modelOverrides,
      JSON.stringify({
        'test-model': { contextWindow: 200_000, inputPerMTok: 0, outputPerMTok: 0 }
      })
    )
    root = mkdtempSync(join(tmpdir(), 'musaeum-rest-ask-book-'))
    await nas.setLibraryRoot(root)
    vi.mocked(nas.isOnline).mockReturnValue(true)
    mkdirSync(join(root, 'books', 'e1'), { recursive: true })
    writeFileSync(epub(), 'epub bytes')
    db.insertBook({
      ...makeBook('e1', 'Moby-Dick'),
      nasPath: 'books/e1',
      formats: ['epub']
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    db.deleteConfig(AI_CONFIG_KEYS.modelOverrides)
    db.deleteBook('e1')
    rmSync(root, { recursive: true, force: true })
  })

  it('a book-rung ask on an EPUB book streams disclosure, gate, done', async () => {
    await stub(answering('Ishmael.'))
    const res = await post(BOOK_ASK)
    expect(res.status).toBe(200)
    const seen = events(await res.text())
    expect(seen.map((e) => e.event)).toEqual(['disclosure', 'gate', 'delta', 'done'])
    expect(vi.mocked(sidecar.call)).toHaveBeenCalledTimes(1)
  })

  it('offline answers 503 library offline, and the sidecar is never asked', async () => {
    await stub(answering('x'))
    vi.mocked(nas.isOnline).mockReturnValue(false)
    const res = await post(BOOK_ASK)
    expect(res.status).toBe(503)
    expect(vi.mocked(sidecar.call)).not.toHaveBeenCalled()
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('library offline')
  })

  it('a book with no text answers 404 no text', async () => {
    await stub(answering('x'))
    db.deleteBook('e1')
    db.insertBook({ ...makeBook('e1', 'Moby-Dick'), nasPath: 'books/e1', formats: ['azw3'] })
    const res = await post(BOOK_ASK)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'no text' })
  })

  it('a sidecar rejection answers 500 internal before any stream', async () => {
    const up = await stub(answering('x'))
    vi.mocked(sidecar.call).mockRejectedValue(new Error('sidecar down'))
    const res = await post(BOOK_ASK)
    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).not.toMatch(/event-stream/)
    expect(await res.json()).toEqual({ error: 'internal' })
    expect(up.requests).toHaveLength(0)
  })

  it('an unknown chapter key answers 400 and takes no slot', async () => {
    const up = await stub(hanging)
    const c1 = new AbortController()
    const c2 = new AbortController()
    expect((await post(ASK, auth, c1.signal)).status).toBe(200)
    expect((await post(ASK, auth, c2.signal)).status).toBe(200)

    const res = await post({ ...BOOK_ASK, book: { ...BOOK_ASK.book, chapters: ['s99'] } })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'bad request' })

    await hangUp(up, c1, c2)
  })

  it('a chapter key from before the file changed answers 400', async () => {
    await stub(answering('x'))
    const keyed = { ...BOOK_ASK, book: { ...BOOK_ASK.book, chapters: ['s1'] } }
    const first = await post(keyed)
    expect(first.status).toBe(200)
    await first.text()

    vi.mocked(sidecar.call).mockResolvedValue({
      sections: SECTIONS.sections.slice(0, 1),
      toc: SECTIONS.toc.slice(0, 1)
    } as never)
    writeFileSync(epub(), 'epub bytes, one chapter fewer')
    const later = new Date(Date.now() + 60_000)
    utimesSync(epub(), later, later)

    const res = await post(keyed)
    expect(res.status).toBe(400)
  })

  it('a phone that hangs up during the read takes no slot and calls no model', async () => {
    const up = await stub(answering('x'))
    const aiService = await import('../services/ai')
    const askSpy = vi.spyOn(aiService, 'ask')
    let release!: (v: unknown) => void
    vi.mocked(sidecar.call).mockReturnValue(new Promise((r) => (release = r)) as never)

    const abort = new AbortController()
    const pending = post(BOOK_ASK, auth, abort.signal).catch(() => null)
    await vi.waitFor(() => expect(vi.mocked(sidecar.call)).toHaveBeenCalled())
    abort.abort()
    await pending
    // Let the server see the socket close before the read settles.
    await new Promise((r) => setTimeout(r, 50))
    release(SECTIONS)
    await new Promise((r) => setTimeout(r, 50))
    expect(up.requests).toHaveLength(0)
    expect(askSpy).not.toHaveBeenCalled()

    // Both slots are free: two hung asks are still admitted.
    vi.mocked(sidecar.call).mockResolvedValue(SECTIONS as never)
    const hung = await stub(hanging)
    const c1 = new AbortController()
    const c2 = new AbortController()
    expect((await post(ASK, auth, c1.signal)).status).toBe(200)
    expect((await post(ASK, auth, c2.signal)).status).toBe(200)
    await hangUp(hung, c1, c2)
  })

  it('the passage rung never reads the book', async () => {
    await stub(answering('x'))
    const res = await post({ ...ASK, bookId: 'e1', rung: 'passage' })
    expect(res.status).toBe(200)
    await res.text()
    expect(vi.mocked(sidecar.call)).not.toHaveBeenCalled()
  })
})
