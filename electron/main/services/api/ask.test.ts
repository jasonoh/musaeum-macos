import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { rmSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildAskMessages } from '@ask/ask-context'
import { bookPromptUsd } from '@ask/book-budget'
import { firstSendUsd, followUpUsd, promptTokensOf, usageUsd } from '@ask/book-cost'
import { AI_CONFIG_KEYS, getModelFiguresSync, getStatus, type AskSink } from '../ai'
import type { BookSections } from '../book-sections'
import { closeDb, setConfig } from '../db'
import { prepareBookBlock } from './ask-book'
import {
  ASK_SECTION_TEXT_MAX_CHARS,
  frame,
  healthAi,
  ASK_TURNS_MAX_CHARS,
  parseAskRequest,
  runAsk,
  type AskEventName,
  type AskWireRequest
} from './ask'

/**
 * The relay's brain, end to end.
 *
 * `runAsk` is exercised against a **real** HTTP server and a real `fetch` — the
 * stub mirrors `ai.test.ts`'s own — because the three modes differ in what
 * reaches the model and when an event is emitted, and neither is observable
 * through a mocked client. Events are collected from the `emit` callback the
 * socket module will hand it, so a mode that reports the wrong order of events
 * is a failure here rather than a silent one on the phone.
 */

/**
 * `../ai` is the real module with two seams. `ask` records what reaches the
 * relay's sink, so a case can wait for a late terminal it then proves was not
 * forwarded. `cancel` can be held: in practice every hang-up reaches the sink
 * as `done('canceled')`, which hides `runAsk`'s `hungUp` guards, and holding it
 * lets the upstream finish on its own after the phone has gone — the race those
 * guards exist for. With `holdCancel` off both are pass-throughs.
 */
const relay = vi.hoisted(() => ({
  holdCancel: false,
  delivered: [] as string[],
  /** Every request that reached `ai.ask`, as it arrived. */
  requests: [] as { mode: string; messages: { role: string; content: string }[]; book?: boolean }[],
  /** When set, plays the endpoint's part on the sink instead of the real request. */
  script: null as null | ((sink: AskSink) => void)
}))

vi.mock('../ai', async (importOriginal) => {
  const real = await importOriginal<typeof import('../ai')>()
  return {
    ...real,
    cancel: (requestId: string) => (relay.holdCancel ? false : real.cancel(requestId)),
    ask: (
      request: Parameters<typeof real.ask>[0],
      options: Parameters<typeof real.ask>[1] = {}
    ) => {
      relay.requests.push(request)
      const sink = options.sink
      if (!sink) return real.ask(request, options)
      const script = relay.script
      if (script) {
        queueMicrotask(() => script(sink))
        return { requestId: request.requestId }
      }
      const recorded: AskSink = {
        chunk: (delta) => {
          relay.delivered.push('chunk')
          sink.chunk(delta)
        },
        done: (reason, end) => {
          relay.delivered.push(`done:${reason}`)
          sink.done(reason, end)
        },
        error: (message, end) => {
          relay.delivered.push('error')
          sink.error(message, end)
        }
      }
      return real.ask(request, { ...options, sink: recorded })
    }
  }
})

interface Seen {
  event: AskEventName
  data: Record<string, unknown>
}

let servers: Server[] = []
let seen: Seen[] = []

beforeEach(() => {
  closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
  // A developer's own `MUSAEUM_AI_*` must not make "no model set" untestable
  for (const key of ['MUSAEUM_AI_BASE_URL', 'MUSAEUM_AI_MODEL', 'MUSAEUM_AI_API_KEY']) {
    vi.stubEnv(key, '')
  }
  servers = []
  seen = []
  relay.holdCancel = false
  relay.delivered = []
  relay.requests = []
  relay.script = null
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections()
          server.close(() => done())
        })
    )
  )
})

interface Stub {
  url: string
  bodies: { messages: { role: string; content: string }[] }[]
}

async function startStub(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<Stub> {
  const bodies: Stub['bodies'] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')))
    req.on('end', () => {
      try {
        bodies.push(JSON.parse(raw))
      } catch {
        /* not JSON — nothing to record */
      }
      handler(req, res)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, bodies }
}

const sse = (text: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`

/** A stub that answers with the given deltas and ends. */
function answering(...deltas: string[]) {
  return (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const delta of deltas) res.write(sse(delta))
    res.end('data: [DONE]\n\n')
  }
}

function configure(stub: Stub): void {
  setConfig(AI_CONFIG_KEYS.baseUrl, stub.url)
  setConfig(AI_CONFIG_KEYS.model, 'test-model')
}

const SECTION =
  'It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness, it was the epoch of belief.'

function request(overrides: Partial<AskWireRequest> = {}): AskWireRequest {
  return {
    bookId: 'b1',
    mode: 'ask',
    rung: 'pointer',
    section: { label: 'Book the First', text: SECTION, offset: null, truncated: false },
    fraction: 0.1,
    selection: null,
    question: 'What is the tone of this opening?',
    book: null,
    turns: [],
    ...overrides
  }
}

function run(
  req: AskWireRequest,
  signal?: AbortSignal,
  idleTimeoutMs?: number,
  bookSections?: BookSections
) {
  return runAsk({
    request: req,
    book: { title: 'A Tale of Two Cities', author: 'Charles Dickens' },
    status: getStatus(),
    emit: (event, data) => seen.push({ event, data: data as Record<string, unknown> }),
    signal,
    idleTimeoutMs,
    bookSections
  })
}

const names = () => seen.map((s) => s.event)

describe('parseAskRequest', () => {
  it('accepts the smallest request and fills the defaults', () => {
    const parsed = parseAskRequest({ bookId: 'b1', mode: 'preview' })
    expect(parsed).toEqual({
      ok: true,
      request: {
        bookId: 'b1',
        mode: 'preview',
        rung: 'pointer',
        section: { label: null, text: null, offset: null, truncated: false },
        fraction: null,
        selection: null,
        question: null,
        book: null,
        turns: []
      }
    })
  })

  it('carries every member of a full ask', () => {
    const parsed = parseAskRequest({
      bookId: 'b1',
      mode: 'ask',
      rung: 'passage',
      section: { label: 'Chapter 4', text: 'Body text.', offset: 5, truncated: false },
      fraction: 0.42,
      selection: 'a highlighted sentence',
      question: 'What does this mean?'
    })
    expect(parsed.ok && parsed.request).toMatchObject({
      mode: 'ask',
      rung: 'passage',
      section: { label: 'Chapter 4', text: 'Body text.', offset: 5 },
      fraction: 0.42,
      selection: 'a highlighted sentence',
      question: 'What does this mean?'
    })
  })

  it('ignores members it does not know, at both levels', () => {
    const parsed = parseAskRequest({
      bookId: 'b1',
      mode: 'probe',
      futureMember: { a: 1 },
      section: { label: 'x', futureToo: true }
    })
    expect(parsed.ok).toBe(true)
  })

  it('needs a question for an ask, and only for an ask', () => {
    expect(parseAskRequest({ bookId: 'b1', mode: 'ask' }).ok).toBe(false)
    expect(parseAskRequest({ bookId: 'b1', mode: 'ask', question: '   ' }).ok).toBe(false)
    expect(parseAskRequest({ bookId: 'b1', mode: 'probe' }).ok).toBe(true)
    expect(parseAskRequest({ bookId: 'b1', mode: 'preview' }).ok).toBe(true)
  })

  it('holds the section text to its cap: at the cap passes, one past is refused', () => {
    const at = 'x'.repeat(ASK_SECTION_TEXT_MAX_CHARS)
    expect(parseAskRequest({ bookId: 'b1', mode: 'probe', section: { text: at } }).ok).toBe(true)
    expect(parseAskRequest({ bookId: 'b1', mode: 'probe', section: { text: at + 'x' } }).ok).toBe(
      false
    )
  })

  it.each([
    ['not an object', 'text'],
    // An array is an object, so the array row has to carry the members of a
    // *valid* request: a bare `[]` is refused one guard later by the empty book
    // id, and would leave the `!Array.isArray` clause unwitnessed (a mutant that
    // drops it stays green).
    ['an array', Object.assign([], { bookId: 'b1', mode: 'preview' })],
    ['null', null],
    ['no book id', { mode: 'ask', question: 'q' }],
    ['a blank book id', { bookId: '  ', mode: 'preview' }],
    ['an over-long book id', { bookId: 'x'.repeat(201), mode: 'preview' }],
    ['an unknown mode', { bookId: 'b1', mode: 'stream' }],
    ['an unknown rung', { bookId: 'b1', mode: 'preview', rung: 'chapter' }],
    ['a non-object section', { bookId: 'b1', mode: 'preview', section: 'text' }],
    ['a non-string label', { bookId: 'b1', mode: 'preview', section: { label: 4 } }],
    ['a negative offset', { bookId: 'b1', mode: 'preview', section: { offset: -1 } }],
    ['a NaN offset', { bookId: 'b1', mode: 'preview', section: { offset: Number.NaN } }],
    ['a string offset', { bookId: 'b1', mode: 'preview', section: { offset: '5' } }],
    ['a non-boolean truncated', { bookId: 'b1', mode: 'preview', section: { truncated: 'yes' } }],
    ['a fraction above 1', { bookId: 'b1', mode: 'preview', fraction: 1.1 }],
    ['a negative fraction', { bookId: 'b1', mode: 'preview', fraction: -0.1 }],
    ['a non-string selection', { bookId: 'b1', mode: 'preview', selection: 7 }],
    ['an over-long question', { bookId: 'b1', mode: 'ask', question: 'q'.repeat(10_001) }]
  ])('refuses %s', (_name, body) => {
    expect(parseAskRequest(body)).toEqual({ ok: false })
  })
})

describe('the book rung request', () => {
  const budget = { spent: 0.5, budget: 2, estimated: false, freeSendUsed: true }
  const book = { chapters: ['c1', 'c2'], budget, approvedBudgetUsd: null }
  const base = { bookId: 'b1', mode: 'ask', rung: 'book', question: 'q', book }
  const withBook = (over: object) => ({ ...base, book: { ...book, ...over } })

  it('parses a full book body, with the position defaulting to nothing', () => {
    const parsed = parseAskRequest({
      ...base,
      turns: [{ question: 'a', answer: 'b' }]
    })
    expect(parsed.ok && parsed.request).toMatchObject({
      rung: 'book',
      book: {
        chapters: ['c1', 'c2'],
        budget,
        approvedBudgetUsd: null,
        at: { href: null, fraction: null }
      },
      turns: [{ question: 'a', answer: 'b' }]
    })
  })

  it('carries a given position and a given approved budget', () => {
    const parsed = parseAskRequest(
      withBook({ at: { href: 'ch1.xhtml#a', fraction: 0.25 }, approvedBudgetUsd: 10_000 })
    )
    expect(parsed.ok && parsed.request.book).toMatchObject({
      at: { href: 'ch1.xhtml#a', fraction: 0.25 },
      approvedBudgetUsd: 10_000
    })
  })

  it('answers book: null and turns: [] off the book rung', () => {
    const parsed = parseAskRequest({ bookId: 'b1', mode: 'preview', rung: 'passage', book })
    expect(parsed.ok && parsed.request).toMatchObject({ book: null, turns: [] })
  })

  it('parses a book preview with no question', () => {
    const parsed = parseAskRequest({ bookId: 'b1', mode: 'preview', rung: 'book', book })
    expect(parsed.ok && parsed.request.question).toBeNull()
  })

  it('ignores turns on the passage rung, even malformed ones', () => {
    const parsed = parseAskRequest({
      bookId: 'b1',
      mode: 'ask',
      rung: 'passage',
      question: 'q',
      turns: 'nonsense'
    })
    expect(parsed.ok && parsed.request.turns).toEqual([])
  })

  it('holds the passage rung to its section-text cap still', () => {
    const body = (n: number) => ({
      bookId: 'b1',
      mode: 'probe',
      rung: 'passage',
      section: { text: 'x'.repeat(n) }
    })
    expect(parseAskRequest(body(200_000)).ok).toBe(true)
    expect(parseAskRequest(body(200_001)).ok).toBe(false)
  })

  it('holds turns to their cap across questions and answers: at passes, one past is refused', () => {
    const turns = (n: number) => [
      { question: 'q'.repeat(n / 2), answer: 'a'.repeat(n / 4) },
      { question: 'q'.repeat(n / 8), answer: 'a'.repeat(n / 8) }
    ]
    expect(ASK_TURNS_MAX_CHARS).toBe(200_000)
    expect(parseAskRequest({ ...base, turns: turns(ASK_TURNS_MAX_CHARS) }).ok).toBe(true)
    const over = turns(ASK_TURNS_MAX_CHARS)
    over[1]!.answer += 'x'
    expect(parseAskRequest({ ...base, turns: over })).toEqual({ ok: false })
  })

  it('counts answers toward the turns cap, not just questions', () => {
    const turns = [{ question: 'q', answer: 'a'.repeat(ASK_TURNS_MAX_CHARS) }]
    expect(parseAskRequest({ ...base, turns })).toEqual({ ok: false })
  })

  it.each([
    ['no book', { ...base, book: undefined }],
    ['a null book', { ...base, book: null }],
    ['a non-object book', { ...base, book: 'x' }],
    ['no budget', withBook({ budget: undefined })],
    ['a null budget', withBook({ budget: null })],
    ['a negative spent', withBook({ budget: { ...budget, spent: -0.01 } })],
    ['a negative budget', withBook({ budget: { ...budget, budget: -1 } })],
    ['an infinite budget', withBook({ budget: { ...budget, budget: Infinity } })],
    ['a NaN spent', withBook({ budget: { ...budget, spent: Number.NaN } })],
    ['a string estimated', withBook({ budget: { ...budget, estimated: 'no' } })],
    ['no estimated', withBook({ budget: { ...budget, estimated: undefined } })],
    ['no freeSendUsed', withBook({ budget: { ...budget, freeSendUsed: undefined } })],
    ['no spent', withBook({ budget: { ...budget, spent: undefined } })],
    ['no budget amount', withBook({ budget: { ...budget, budget: undefined } })],
    ['no chapters', withBook({ chapters: undefined })],
    ['empty chapters', withBook({ chapters: [] })],
    ['a non-array chapters', withBook({ chapters: 'c1' })],
    ['a non-string chapter', withBook({ chapters: ['c1', 4] })],
    // An array has a `length`, so only the type test refuses it, not the length cap.
    ['a short array as a chapter key', withBook({ chapters: ['c1', ['k']] })],
    ['a 33-character key', withBook({ chapters: ['k'.repeat(33)] })],
    ['10,001 chapters', withBook({ chapters: Array.from({ length: 10_001 }, () => 'k') })],
    ['a negative approved budget', withBook({ approvedBudgetUsd: -1 })],
    ['a string approved budget', withBook({ approvedBudgetUsd: '1' })],
    ['an approved budget past 10,000', withBook({ approvedBudgetUsd: 10_001 })],
    ['a non-object at', withBook({ at: 'x' })],
    ['a numeric href', withBook({ at: { href: 3, fraction: null } })],
    ['an over-long href', withBook({ at: { href: 'h'.repeat(2_001), fraction: null } })],
    ['a fraction above 1', withBook({ at: { href: null, fraction: 1.5 } })],
    ['a negative at fraction', withBook({ at: { href: null, fraction: -0.1 } })],
    ['a non-number at fraction', withBook({ at: { href: null, fraction: '0.5' } })],
    ['probe mode', { ...base, mode: 'probe' }],
    ['non-array turns', { ...base, turns: 'x' }],
    ['a turn missing its answer', { ...base, turns: [{ question: 'q' }] }],
    ['a turn missing its question', { ...base, turns: [{ answer: 'a' }] }],
    ['a non-object turn', { ...base, turns: ['x'] }],
    ['a null turn', { ...base, turns: [null] }],
    ['a non-string answer', { ...base, turns: [{ question: 'q', answer: 2 }] }]
  ])('refuses %s', (_name, body) => {
    expect(parseAskRequest(body)).toEqual({ ok: false })
  })

  it('accepts a zero budget, a zero spent and approvedBudgetUsd 0 or absent', () => {
    expect(
      parseAskRequest(
        withBook({ budget: { ...budget, spent: 0, budget: 0 }, approvedBudgetUsd: 0 })
      ).ok
    ).toBe(true)
    expect(parseAskRequest(withBook({ approvedBudgetUsd: undefined })).ok).toBe(true)
  })
})

describe('frame', () => {
  it('writes an event line, a one-line data line and a blank line', () => {
    expect(frame('delta', { text: 'a\nb' })).toBe('event: delta\ndata: {"text":"a\\nb"}\n\n')
  })
})

describe('healthAi', () => {
  it('reads availability, host and locality off the status, and never a key', () => {
    setConfig(AI_CONFIG_KEYS.baseUrl, 'http://localhost:11434/v1')
    setConfig(AI_CONFIG_KEYS.model, 'llama3.2')
    setConfig(AI_CONFIG_KEYS.apiKey, 'sk-secret-key-9999')
    const ai = healthAi(getStatus())
    expect(ai).toEqual({
      available: true,
      reason: null,
      isLocal: true,
      host: 'localhost:11434',
      model: 'llama3.2'
    })
    expect(JSON.stringify(ai)).not.toContain('secret')
  })

  it('says why it is off when no model is set', () => {
    const ai = healthAi(getStatus())
    expect(ai.available).toBe(false)
    expect(ai.reason).toMatch(/model/i)
    expect(ai.model).toBeNull()
  })
})

describe('runAsk — preview', () => {
  it('discloses a probe when there is no question, and calls no model', async () => {
    const stub = await startStub(answering('never'))
    configure(stub)

    await run(request({ mode: 'preview', question: null }))

    expect(names()).toEqual(['disclosure', 'done'])
    expect(stub.bodies).toHaveLength(0)
    expect(seen[0]!.data.text).toMatch(/^Sends: title, author, section/)
    expect(seen[0]!.data.text).not.toMatch(/question/)
    expect(seen[1]!.data).toEqual({ reason: 'stop' })
  })

  it('discloses an ask when there is one, naming the highlight and the question', async () => {
    const stub = await startStub(answering('never'))
    configure(stub)

    await run(request({ mode: 'preview', selection: 'the age of wisdom' }))

    expect(seen[0]!.data.members).toEqual(
      expect.arrayContaining(['title', 'author', 'section', 'position', 'question', 'highlight'])
    )
    expect(seen[0]!.data.endpoint).toEqual({
      host: stub.url.replace(/^http:\/\//, '').replace(/\/v1$/, ''),
      isLocal: true
    })
    expect(stub.bodies).toHaveLength(0)
  })
})

describe('runAsk — ask', () => {
  it('streams the deltas in order and ends with one done', async () => {
    const stub = await startStub(answering('A grand', ' contrast.'))
    configure(stub)

    await run(request())

    expect(names()).toEqual(['disclosure', 'delta', 'delta', 'done'])
    expect(seen.filter((s) => s.event === 'delta').map((s) => s.data.text)).toEqual([
      'A grand',
      ' contrast.'
    ])
    expect(seen.at(-1)!.data).toEqual({ reason: 'stop' })
  })

  it('sends none of the section text at the pointer rung (L0)', async () => {
    const stub = await startStub(answering('ok'))
    configure(stub)

    await run(request({ rung: 'pointer' }))

    const sent = JSON.stringify(stub.bodies[0])
    expect(sent).not.toContain('best of times')
    expect(sent).toContain('A Tale of Two Cities')
  })

  it('sends the passage at the passage rung, and says so', async () => {
    const stub = await startStub(answering('ok'))
    configure(stub)

    await run(request({ rung: 'passage' }))

    expect(JSON.stringify(stub.bodies[0])).toContain('best of times')
    expect(seen[0]!.data.members).toContain('passage')
    expect(seen[0]!.data.rung).toBe('passage')
  })

  it('reports an unreachable endpoint as disclosure then error, and no done', async () => {
    setConfig(AI_CONFIG_KEYS.baseUrl, 'http://127.0.0.1:1/v1')
    setConfig(AI_CONFIG_KEYS.model, 'test-model')

    await run(request())

    expect(names()).toEqual(['disclosure', 'error'])
    expect(String(seen[1]!.data.message)).toMatch(/listening|reach|running/i)
  })
})

describe('runAsk — probe', () => {
  it('scores a verbatim opening strong and never sends the raw reply', async () => {
    const stub = await startStub(answering('RECALL: yes\n', `OPENING: ${SECTION.slice(0, 80)}\n`))
    configure(stub)

    await run(request({ mode: 'probe', question: null }))

    expect(names()).toEqual(['disclosure', 'verdict', 'done'])
    expect(seen[1]!.data).toEqual({ value: 'strong' })
    expect(JSON.stringify(seen)).not.toContain('RECALL')
  })

  it('scores an explicit refusal weak', async () => {
    const stub = await startStub(answering('RECALL: no\nOPENING:\n'))
    configure(stub)

    await run(request({ mode: 'probe', question: null }))

    expect(seen.find((s) => s.event === 'verdict')!.data).toEqual({ value: 'weak' })
  })

  it('scores a reply that does not follow the contract unknown', async () => {
    const stub = await startStub(answering('Certainly! Here is a lovely summary of the book.'))
    configure(stub)

    await run(request({ mode: 'probe', question: null }))

    expect(seen.find((s) => s.event === 'verdict')!.data).toEqual({ value: 'unknown' })
  })

  it('scores a fluent invention weak: the claim is not on the page', async () => {
    const stub = await startStub(
      answering(
        'RECALL: yes\nOPENING: Call me Ishmael some years ago never mind how long precisely\n'
      )
    )
    configure(stub)

    await run(request({ mode: 'probe', question: null }))

    expect(seen.find((s) => s.event === 'verdict')!.data).toEqual({ value: 'weak' })
  })

  it('is pointer-only by construction: no section text goes to the model', async () => {
    const stub = await startStub(answering('RECALL: no\nOPENING:\n'))
    configure(stub)

    await run(
      request({ mode: 'probe', rung: 'passage', selection: 'the age of wisdom', question: null })
    )

    const sent = JSON.stringify(stub.bodies[0])
    expect(sent).not.toContain('best of times')
    expect(sent).not.toContain('age of wisdom')
  })

  it('is unknown, with no section text to check against', async () => {
    const stub = await startStub(answering(`RECALL: yes\nOPENING: ${SECTION.slice(0, 60)}\n`))
    configure(stub)

    await run(
      request({
        mode: 'probe',
        question: null,
        section: { label: 'x', text: null, offset: null, truncated: false }
      })
    )

    expect(seen.find((s) => s.event === 'verdict')!.data).toEqual({ value: 'unknown' })
  })
})

describe('runAsk — hanging up', () => {
  it('aborts the upstream request and emits nothing after the signal fires', async () => {
    let upstreamClosed = false
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse('one'))
      res.on('close', () => (upstreamClosed = true))
    })
    configure(stub)
    const controller = new AbortController()

    const finished = run(request(), controller.signal)
    await vi.waitFor(() => expect(names()).toContain('delta'))
    const before = seen.length
    controller.abort()
    await finished

    await vi.waitFor(() => expect(upstreamClosed).toBe(true))
    expect(seen).toHaveLength(before)
    expect(names()).not.toContain('done')
    expect(names()).not.toContain('error')
  })

  it('does nothing at all when the signal is already aborted', async () => {
    const stub = await startStub(answering('never'))
    configure(stub)
    const controller = new AbortController()
    controller.abort()

    await run(request(), controller.signal)

    expect(seen).toEqual([])
    expect(stub.bodies).toHaveLength(0)
  })
})

describe('runAsk — a terminal that arrives after the hang-up', () => {
  /** Streams one delta, hangs up with the cancel held, and hands back the open upstream. */
  async function hangUpMidStream(): Promise<{ upstream: ServerResponse; before: number }> {
    let upstream: ServerResponse | undefined
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse('one'))
      upstream = res
    })
    configure(stub)
    relay.holdCancel = true
    const controller = new AbortController()

    const finished = run(request(), controller.signal)
    await vi.waitFor(() => expect(names()).toContain('delta'))
    controller.abort()
    await finished
    return { upstream: upstream!, before: seen.length }
  }

  it('forwards no delta the model sends after the phone hung up', async () => {
    const { upstream, before } = await hangUpMidStream()
    upstream.write(sse('late'))
    upstream.end('data: [DONE]\n\n')

    await vi.waitFor(() => expect(relay.delivered).toContain('done:stop'))
    expect(relay.delivered.filter((d) => d === 'chunk')).toHaveLength(2)
    expect(seen.slice(before).map((s) => s.event)).not.toContain('delta')
  })

  it('forwards no done when the stream ends after the phone hung up', async () => {
    const { upstream, before } = await hangUpMidStream()
    upstream.end('data: [DONE]\n\n')

    await vi.waitFor(() => expect(relay.delivered).toContain('done:stop'))
    expect(seen.slice(before).map((s) => s.event)).not.toContain('done')
  })

  it('forwards no error when the upstream fails after the phone hung up', async () => {
    const { upstream, before } = await hangUpMidStream()
    upstream.destroy()

    await vi.waitFor(() => expect(relay.delivered).toContain('error'))
    expect(seen.slice(before).map((s) => s.event)).not.toContain('error')
  })
})

describe('runAsk — the idle deadline', () => {
  it('ends a stalled stream with a timeout at the deadline it is given', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse('one'))
    })
    configure(stub)

    // The service's own default is two minutes; a run still open at 2 s did not
    // receive the 80 ms it was given.
    let timer: NodeJS.Timeout | undefined
    const outcome = await Promise.race([
      run(request(), undefined, 80).then(() => 'settled'),
      new Promise<string>((resolve) => (timer = setTimeout(() => resolve('still open'), 2000)))
    ])
    clearTimeout(timer)

    expect(outcome).toBe('settled')
    expect(names()).toEqual(['disclosure', 'delta', 'done'])
    expect(seen.at(-1)!.data).toEqual({ reason: 'timeout' })
  })
})

// ---------------------------------------------------------------------------
// The book rung (phone book 3b, R3–R8)
// ---------------------------------------------------------------------------

describe('the book rung', () => {
  const chapter = (n: number) => `Chapter ${n} words. `.repeat(1000)
  const SECTIONS: BookSections = {
    sections: [
      { href: 'OEBPS/c1.xhtml', text: chapter(1) },
      { href: 'OEBPS/c2.xhtml', text: chapter(2) },
      { href: 'OEBPS/c3.xhtml', text: chapter(3) }
    ],
    toc: [
      { label: 'One', href: 'OEBPS/c1.xhtml', depth: 0 },
      { label: 'Two', href: 'OEBPS/c2.xhtml', depth: 0 },
      { label: 'Three', href: 'OEBPS/c3.xhtml', depth: 0 }
    ]
  }
  const EMPTY = { spent: 0, budget: 0, estimated: false, freeSendUsed: false }
  /** Already approved, well above any send here: the gate says `send` without `approvedBudgetUsd`. */
  const APPROVED = { spent: 0, budget: 5, estimated: false, freeSendUsed: true }
  const PRICED = {
    contextWindow: 128_000,
    inputPerMTok: 2.5,
    outputPerMTok: 10,
    cachedInputPerMTok: 1.25
  }

  function figures(override: Record<string, number>): void {
    setConfig(AI_CONFIG_KEYS.modelOverrides, JSON.stringify({ 'test-model': override }))
  }

  function bookRequest(
    over: Partial<AskWireRequest> = {},
    bookOver: Partial<NonNullable<AskWireRequest['book']>> = {}
  ): AskWireRequest {
    return request({
      rung: 'book',
      question: 'Who is Sydney Carton?',
      book: {
        chapters: ['s0', 's1'],
        budget: EMPTY,
        approvedBudgetUsd: null,
        at: { href: 'OEBPS/c2.xhtml', fraction: 0.3 },
        ...bookOver
      },
      ...over
    })
  }

  const runBook = (req: AskWireRequest) => run(req, undefined, undefined, SECTIONS)
  const event = (name: AskEventName) => seen.find((s) => s.event === name)!.data
  const disclosureBook = () => event('disclosure').book as { tokens: number; estimateUsd: number }

  beforeEach(async () => {
    configure(await startStub(answering('never')))
    figures(PRICED)
  })

  it('AC3: an approve gate discloses, gates and stops without calling the model', async () => {
    await runBook(bookRequest())

    expect(names()).toEqual(['disclosure', 'gate', 'done'])
    const gate = event('gate')
    expect(gate.kind).toBe('approve')
    expect(gate.minimumBudget).toBeGreaterThan(0)
    expect(gate.budget).toEqual(EMPTY)
    expect(event('done').reason).toBe('gated')
    expect(relay.requests).toHaveLength(0)
  })

  it('AC3: a too-large gate discloses, gates and stops without calling the model', async () => {
    figures({ ...PRICED, contextWindow: 8_000 })

    await runBook(bookRequest())

    expect(names()).toEqual(['disclosure', 'gate', 'done'])
    expect(event('gate').kind).toBe('too-large')
    expect(event('gate').budget).toEqual(EMPTY)
    expect(event('done').reason).toBe('gated')
    expect(relay.requests).toHaveLength(0)
  })

  it('AC3: a no-figures gate discloses, gates and stops without calling the model', async () => {
    figures({ inputPerMTok: 2.5, outputPerMTok: 10, cachedInputPerMTok: 1.25 })

    await runBook(bookRequest())

    expect(names()).toEqual(['disclosure', 'gate', 'done'])
    expect(event('gate').kind).toBe('no-figures')
    expect(event('gate').budget).toEqual(EMPTY)
    expect(event('done').reason).toBe('gated')
    expect(relay.requests).toHaveLength(0)
  })

  it('AC4: approving the gate’s minimum streams the answer as a book request', async () => {
    await runBook(bookRequest())
    const minimum = event('gate').minimumBudget as number
    const stub = await startStub(answering('A grand', ' contrast.'))
    configure(stub)
    seen = []
    relay.requests = []

    await runBook(bookRequest({}, { approvedBudgetUsd: minimum }))

    expect(names()).toEqual(['disclosure', 'gate', 'delta', 'delta', 'done'])
    const gate = event('gate') as { kind: string; budget: { budget: number } }
    expect(gate.kind).toBe('send')
    expect(gate.budget.budget).toBe(minimum)
    expect(relay.requests).toHaveLength(1)
    expect(relay.requests[0]!.book).toBe(true)
    expect(seen.filter((s) => s.event === 'delta').map((s) => s.data.text)).toEqual([
      'A grand',
      ' contrast.'
    ])
    expect(stub.bodies).toHaveLength(1)
  })

  it('AC4: approving less than the minimum is gated again', async () => {
    await runBook(bookRequest())
    const minimum = event('gate').minimumBudget as number
    seen = []

    await runBook(bookRequest({}, { approvedBudgetUsd: minimum - 0.01 }))

    expect(names()).toEqual(['disclosure', 'gate', 'done'])
    expect(event('gate').kind).toBe('approve')
    expect(event('done').reason).toBe('gated')
  })

  it('R4: a cheap first send goes without asking and hands back the armed free send', async () => {
    figures({
      contextWindow: 128_000,
      inputPerMTok: 0.1,
      outputPerMTok: 0.1,
      cachedInputPerMTok: 0.05
    })
    relay.script = (sink) => sink.done('stop', { accepted: true, usage: null })

    await runBook(bookRequest())

    expect(names()).toEqual(['disclosure', 'gate', 'done'])
    expect(event('gate')).toEqual({
      kind: 'send',
      budget: { spent: 0, budget: 0.1, estimated: false, freeSendUsed: true }
    })
    expect(relay.requests).toHaveLength(1)
  })

  it('AC5: a follow-up repeats the system message byte for byte and carries the turn', async () => {
    const stub = await startStub(answering('ok'))
    configure(stub)

    await runBook(bookRequest({ fraction: 0.3 }, { budget: APPROVED }))
    await runBook(
      bookRequest(
        {
          fraction: 0.6,
          section: { label: 'Book the Second', text: SECTION, offset: null, truncated: false },
          turns: [{ question: 'Who?', answer: 'Him.' }]
        },
        { budget: APPROVED }
      )
    )

    expect(stub.bodies).toHaveLength(2)
    const [first, second] = stub.bodies as [Stub['bodies'][0], Stub['bodies'][0]]
    expect(first.messages[0]!.content).toContain('The reader is about 30% through the book')
    expect(second.messages[0]!.content).toBe(first.messages[0]!.content)
    expect(second.messages[1]).toEqual({ role: 'user', content: 'Who?' })
    expect(second.messages[2]).toEqual({ role: 'assistant', content: 'Him.' })
  })

  it('AC6: done.usage is the provider’s cost when the endpoint reported usage', async () => {
    const usage = { promptTokens: 5_000, completionTokens: 200, cachedTokens: 1_000 }
    relay.script = (sink) => {
      sink.chunk('Hello')
      sink.done('stop', { accepted: true, usage })
    }

    await runBook(bookRequest({}, { budget: APPROVED }))

    expect(event('done')).toEqual({
      reason: 'stop',
      usage: { costUsd: usageUsd(getModelFiguresSync(), usage), estimated: false }
    })
  })

  it('AC6: done.usage is the estimate, marked estimated, when no usage came', async () => {
    relay.script = (sink) => {
      for (let i = 0; i < 4; i++) sink.chunk('x'.repeat(100))
      sink.done('stop', { accepted: true, usage: null })
    }

    await runBook(bookRequest({}, { budget: APPROVED }))

    const f = getModelFiguresSync()
    const prompt = promptTokensOf(relay.requests[0]!.messages as never)
    const promptUsd = bookPromptUsd(f, prompt, disclosureBook().tokens, true)
    expect(event('done')).toEqual({
      reason: 'stop',
      usage: { costUsd: promptUsd + (100 * 10) / 1e6, estimated: true }
    })
  })

  it('R8: a done the provider never accepted reports a zero, exact charge', async () => {
    relay.script = (sink) => sink.done('stop', { accepted: false, usage: null })

    await runBook(bookRequest({}, { budget: APPROVED }))

    expect(event('done')).toEqual({ reason: 'stop', usage: { costUsd: 0, estimated: false } })
  })

  it('R5: an error the provider never accepted carries no usage', async () => {
    relay.script = (sink) => sink.error('boom', { accepted: false })

    await runBook(bookRequest({}, { budget: APPROVED }))

    expect(names()).toEqual(['disclosure', 'gate', 'error'])
    expect(event('error')).toEqual({ message: 'boom', usage: null })
  })

  it('R5: an error after the provider accepted carries the estimate', async () => {
    relay.script = (sink) => {
      sink.chunk('x'.repeat(40))
      sink.error('cut off', { accepted: true })
    }

    await runBook(bookRequest({}, { budget: APPROVED }))

    const f = getModelFiguresSync()
    const prompt = promptTokensOf(relay.requests[0]!.messages as never)
    const promptUsd = bookPromptUsd(f, prompt, disclosureBook().tokens, true)
    expect(event('error')).toEqual({
      message: 'cut off',
      usage: { costUsd: promptUsd + (10 * 10) / 1e6, estimated: true }
    })
  })

  it('R7: disclosure.book quotes a first send', async () => {
    relay.script = (sink) => sink.done('stop', { accepted: true, usage: null })
    const req = bookRequest({}, { budget: APPROVED })

    await runBook(req)

    const prepared = prepareBookBlock(SECTIONS, req.book!)
    if (!prepared.ok) throw new Error('fixture keys must resolve')
    const prompt = promptTokensOf(relay.requests[0]!.messages as never)
    const disclosure = event('disclosure')
    expect(disclosure.book).toEqual({
      chapters: 2,
      tokens: prepared.block.tokens,
      estimateUsd: firstSendUsd(getModelFiguresSync(), prompt)
    })
    expect(disclosure.text).toContain('2 chapters (~')
    expect(disclosure.rung).toBe('book')
  })

  it('R7: disclosure.book quotes a follow-up', async () => {
    relay.script = (sink) => sink.done('stop', { accepted: true, usage: null })
    const req = bookRequest({ turns: [{ question: 'Who?', answer: 'Him.' }] }, { budget: APPROVED })

    await runBook(req)

    const prepared = prepareBookBlock(SECTIONS, req.book!)
    if (!prepared.ok) throw new Error('fixture keys must resolve')
    const tokens = prepared.block.tokens
    const prompt = promptTokensOf(relay.requests[0]!.messages as never)
    expect(event('disclosure').book).toEqual({
      chapters: 2,
      tokens,
      estimateUsd: followUpUsd(getModelFiguresSync(), tokens, prompt - tokens)
    })
  })

  it('R6: a preview with no question prices the placeholder question and calls no model', async () => {
    const req = bookRequest({ mode: 'preview', question: null })

    await runBook(req)

    expect(names()).toEqual(['disclosure', 'gate', 'done'])
    expect(event('done').reason).toBe('stop')
    expect(relay.requests).toHaveLength(0)
    const prepared = prepareBookBlock(SECTIONS, req.book!)
    if (!prepared.ok) throw new Error('fixture keys must resolve')
    const { messages } = buildAskMessages({
      mode: 'ask',
      rung: 'book',
      title: 'A Tale of Two Cities',
      author: 'Charles Dickens',
      sectionLabel: req.section.label,
      fraction: req.fraction,
      question: 'the question you type',
      selection: null,
      book: prepared.block,
      history: []
    })
    expect(disclosureBook().estimateUsd).toBe(
      firstSendUsd(getModelFiguresSync(), promptTokensOf(messages))
    )
  })

  it('leaves the passage rung’s disclosure key set unchanged (no book key)', async () => {
    await run(request({ mode: 'preview', rung: 'passage' }))

    expect(Object.keys(event('disclosure')).sort()).toEqual([
      'endpoint',
      'members',
      'model',
      'rung',
      'text',
      'truncated',
      'windowed'
    ])
  })
})
