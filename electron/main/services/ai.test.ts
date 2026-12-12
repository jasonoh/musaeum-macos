import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { rmSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EVENT_CHANNELS } from '@shared/api.types'
import type { AiChunkEvent, AiDoneEvent, AiErrorEvent } from '@shared/ai.types'
import {
  AI_CONFIG_KEYS,
  AI_ENV_KEYS,
  DEFAULT_AI_BASE_URL,
  PROBE_MODEL_CAP,
  ask,
  cancel,
  createSseParser,
  getStatus,
  isLoopback,
  parseModelIds,
  probe,
  readChunk,
  resolveBaseUrl,
  getModelFigures,
  readModelOverrides,
  resolveBookThreshold,
  resolveKey,
  resolveModel
} from './ai'
import * as catalog from './ai-catalog'
import { closeDb, setConfig } from './db'
import { setMainWindow } from './events'

/**
 * The AI client's suite.
 *
 * The streaming half runs against a **real** HTTP server and a real `fetch`
 * rather than a mocked one: chunk boundaries, the abort path, the idle deadline
 * and the errno a refused connection produces all come from the genuine stack,
 * and those are precisely the things this file is here to pin down. Events are
 * observed on the **real** event bus through a stand-in window, so a wrong
 * channel name is a failure here rather than a silent one in the app.
 */

interface Captured {
  channel: string
  payload: unknown
}

let captured: Captured[] = []
let servers: Server[] = []

beforeEach(() => {
  closeDb()
  const dir = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(dir, f), { force: true })
  }
  captured = []
  servers = []
  setMainWindow({
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, payload: unknown) => {
        captured.push({ channel, payload })
      }
    }
  } as unknown as Parameters<typeof setMainWindow>[0])
})

afterEach(async () => {
  setMainWindow(null)
  vi.unstubAllEnvs()
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((done) => {
          // undici pools connections, so a keep-alive socket would keep
          // `close()` from ever calling back
          server.closeAllConnections()
          server.close(() => done())
        })
    )
  )
})

// ---------------------------------------------------------------------------
// Stub endpoint
// ---------------------------------------------------------------------------

interface Stub {
  url: string
  /** The server itself, so a case can close it and probe a dead port. */
  server: Server
  /** Everything the client posted, for asserting on the request itself. */
  requests: { url: string; headers: IncomingMessage['headers']; body: unknown }[]
}

/** A real server on an ephemeral port, so tests can run in parallel. */
async function startStub(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<Stub> {
  const requests: Stub['requests'] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
    req.on('end', () => {
      requests.push({ url: req.url ?? '', headers: req.headers, body: parse(body) })
      handler(req, res)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/v1`, server, requests }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** One OpenAI-compatible delta, as JSON — the payload inside an SSE event. */
function payload(text: string): string {
  return JSON.stringify({ choices: [{ delta: { content: text } }] })
}

/** The same delta as SSE, which is what the endpoint actually writes. */
function chunk(text: string): string {
  return `data: ${payload(text)}\n\n`
}

function configure(stub: Stub, model = 'test-model'): void {
  setConfig(AI_CONFIG_KEYS.baseUrl, stub.url)
  setConfig(AI_CONFIG_KEYS.model, model)
}

function eventsFor(requestId: string, channel: string): unknown[] {
  return captured
    .filter((c) => c.channel === channel && sameRequest(c.payload, requestId))
    .map((c) => c.payload)
}

function sameRequest(payload: unknown, requestId: string): boolean {
  return (payload as { requestId?: string }).requestId === requestId
}

async function waitForTerminal(requestId: string): Promise<{ channel: string; payload: unknown }> {
  await vi.waitFor(
    () => {
      const terminal = captured.find(
        (c) =>
          (c.channel === EVENT_CHANNELS.aiDone || c.channel === EVENT_CHANNELS.aiError) &&
          sameRequest(c.payload, requestId)
      )
      expect(terminal).toBeDefined()
    },
    { timeout: 5_000, interval: 10 }
  )
  return captured.find(
    (c) =>
      (c.channel === EVENT_CHANNELS.aiDone || c.channel === EVENT_CHANNELS.aiError) &&
      sameRequest(c.payload, requestId)
  ) as { channel: string; payload: unknown }
}

function askOnce(requestId: string, text = 'who is this?'): void {
  ask({ requestId, mode: 'ask', messages: [{ role: 'user', content: text }] })
}

// ---------------------------------------------------------------------------
// The parser and the chunk reader (both pure)
// ---------------------------------------------------------------------------

describe('createSseParser', () => {
  it('returns nothing until an event is complete', () => {
    const parser = createSseParser()
    expect(parser.push('data: {"a"')).toEqual([])
    expect(parser.push(':1}')).toEqual([])
    expect(parser.push('\n\n')).toEqual([{ event: 'message', data: '{"a":1}' }])
  })

  it('splits several events out of one chunk', () => {
    const parser = createSseParser()
    const events = parser.push('data: one\n\ndata: two\n\ndata: three\n\n')
    expect(events.map((e) => e.data)).toEqual(['one', 'two', 'three'])
  })

  it('handles CRLF, comments and keep-alives', () => {
    const parser = createSseParser()
    // A heartbeat is a comment line, not an event
    expect(parser.push(': ping\r\n\r\n')).toEqual([])
    expect(parser.push('data: hello\r\n\r\n')).toEqual([{ event: 'message', data: 'hello' }])
  })

  it('keeps a CRLF split across chunks together', () => {
    const parser = createSseParser()
    expect(parser.push('data: x\r')).toEqual([])
    expect(parser.push('\n\r\n')).toEqual([{ event: 'message', data: 'x' }])
  })

  it('joins multi-line data and carries an event name', () => {
    const parser = createSseParser()
    expect(parser.push('event: done\ndata: a\ndata: b\n\n')).toEqual([
      { event: 'done', data: 'a\nb' }
    ])
  })

  it('flushes an event that arrived without its final blank line', () => {
    const parser = createSseParser()
    expect(parser.push('data: tail')).toEqual([])
    expect(parser.flush()).toEqual([{ event: 'message', data: 'tail' }])
  })
})

describe('readChunk', () => {
  it('reads a delta', () => {
    expect(readChunk(payload('hello'))).toEqual({ kind: 'delta', text: 'hello' })
  })

  it('treats [DONE] as the end of the stream', () => {
    expect(readChunk('[DONE]')).toEqual({ kind: 'done', reason: 'stop' })
  })

  it('reports a truncated answer', () => {
    const data = JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })
    expect(readChunk(data)).toEqual({ kind: 'done', reason: 'length' })
  })

  it('prefers content over a finish reason in the same chunk', () => {
    // The reason arrives again on its own; a dropped token would not
    const data = JSON.stringify({
      choices: [{ delta: { content: 'x' }, finish_reason: 'length' }]
    })
    expect(readChunk(data)).toEqual({ kind: 'delta', text: 'x' })
  })

  it('surfaces an error object', () => {
    const data = JSON.stringify({ error: { message: "model 'nope' not found" } })
    expect(readChunk(data)).toEqual({ kind: 'error', message: "model 'nope' not found" })
  })

  it('ignores what it cannot read rather than killing the answer', () => {
    expect(readChunk('{"choices": [')).toEqual({ kind: 'ignore' })
    expect(readChunk('')).toEqual({ kind: 'ignore' })
    expect(readChunk(JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] }))).toEqual({
      kind: 'ignore'
    })
  })
})

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

describe('resolution', () => {
  it('defaults the endpoint to a local model and reports where it came from', () => {
    const endpoint = resolveBaseUrl()
    expect(endpoint.value).toBe(DEFAULT_AI_BASE_URL)
    expect(endpoint.source).toBe('default')
    expect(endpoint.unusable).toBeNull()
  })

  it('takes a configured endpoint over the environment', () => {
    vi.stubEnv(AI_ENV_KEYS.baseUrl, 'http://127.0.0.1:9999/v1')
    setConfig(AI_CONFIG_KEYS.baseUrl, 'http://127.0.0.1:8080/v1/')
    expect(resolveBaseUrl()).toMatchObject({
      value: 'http://127.0.0.1:8080/v1',
      source: 'configured'
    })
  })

  it('drops every trailing slash, not just the last', () => {
    setConfig(AI_CONFIG_KEYS.baseUrl, 'http://127.0.0.1:8080/v1///')
    expect(resolveBaseUrl().value).toBe('http://127.0.0.1:8080/v1')
  })

  it('falls back to the environment, then to a blank', () => {
    vi.stubEnv(AI_ENV_KEYS.model, 'from-env')
    expect(resolveModel()).toEqual({ value: 'from-env', source: 'env' })
    vi.unstubAllEnvs()
    expect(resolveModel()).toEqual({ value: null, source: 'none' })
    expect(resolveKey().source).toBe('none')
  })

  it('degrades an unusable stored endpoint back to the default, and says so', () => {
    // The rule `theme_tokens` already follows: re-validated on every read,
    // never thrown from a read path
    setConfig(AI_CONFIG_KEYS.baseUrl, 'file:///etc/passwd')
    const endpoint = resolveBaseUrl()
    expect(endpoint.value).toBe(DEFAULT_AI_BASE_URL)
    expect(endpoint.source).toBe('default')
    expect(endpoint.unusable).toBe('file:///etc/passwd')
    expect(getStatus().endpoint.detail).toContain('is not an http(s) URL')
  })

  it.each([
    ['http://localhost:11434/v1', true],
    ['http://127.0.0.1:1234/v1', true],
    ['http://127.0.0.53:1234/v1', true],
    ['http://[::1]:8080/v1', true],
    ['http://192.168.1.5:1234/v1', false],
    ['http://nashost.local:1234/v1', false],
    ['https://api.example.com/v1', false],
    ['not a url', false]
  ])('isLoopback(%s) is %s', (url, expected) => {
    expect(isLoopback(url)).toBe(expected)
  })
})

describe('getStatus', () => {
  it('is unavailable, with a reason, until a model is set', () => {
    const status = getStatus()
    expect(status.configured).toBe(false)
    expect(status.reason).toMatch(/No model set/)
    expect(status.endpoint.value).toBe(DEFAULT_AI_BASE_URL)
    expect(status.endpoint.detail).toContain('nothing leaves this machine')
    expect(status.isLocal).toBe(true)
    expect(status.hasKey).toBe(false)
  })

  it('is configured once a model is set, and names a remote host', () => {
    setConfig(AI_CONFIG_KEYS.model, 'llama3.2')
    setConfig(AI_CONFIG_KEYS.baseUrl, 'https://api.example.com/v1')
    setConfig(AI_CONFIG_KEYS.apiKey, 'secret-value-1234')
    const status = getStatus()
    expect(status.configured).toBe(true)
    expect(status.reason).toBeNull()
    expect(status.isLocal).toBe(false)
    expect(status.endpoint.detail).toContain('api.example.com receives what you send')
    expect(status.hasKey).toBe(true)
    // The key itself is never in the status the renderer can read
    expect(JSON.stringify(status)).not.toContain('secret-value-1234')
  })
})

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

describe('ask', () => {
  it('streams deltas in order, posts what it should, and ends exactly once', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hello'))
      res.write(chunk(' world'))
      res.end('data: [DONE]\n\n')
    })
    configure(stub)

    askOnce('req-1')
    const terminal = await waitForTerminal('req-1')

    expect(terminal.channel).toBe(EVENT_CHANNELS.aiDone)
    expect((terminal.payload as AiDoneEvent).reason).toBe('stop')
    expect(eventsFor('req-1', EVENT_CHANNELS.aiError)).toHaveLength(0)
    expect(
      eventsFor('req-1', EVENT_CHANNELS.aiChunk).map((p) => (p as AiChunkEvent).delta)
    ).toEqual(['Hello', ' world'])

    // The request the endpoint actually saw
    expect(stub.requests).toHaveLength(1)
    expect(stub.requests[0]!.url).toBe('/v1/chat/completions')
    expect(stub.requests[0]!.body).toMatchObject({ model: 'test-model', stream: true })
    expect(stub.requests[0]!.headers.authorization).toBeUndefined()
  })

  it('sends the key as a bearer token when one is set', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    setConfig(AI_CONFIG_KEYS.apiKey, 'sk-test-key-1234')

    askOnce('req-key')
    await waitForTerminal('req-key')
    expect(stub.requests[0]!.headers.authorization).toBe('Bearer sk-test-key-1234')
  })

  it('releases its slot when it settles, so a late cancel is a no-op', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    })
    configure(stub)

    askOnce('req-released')
    await waitForTerminal('req-released')
    await vi.waitFor(() => expect(cancel('req-released')).toBe(false))
    expect(cancel('req-never-started')).toBe(false)
  })

  it('cancels mid-stream as an outcome, not an error', async () => {
    let closed = false
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('one'))
      res.on('close', () => (closed = true))
    })
    configure(stub)

    askOnce('req-cancel')
    await vi.waitFor(() => expect(eventsFor('req-cancel', EVENT_CHANNELS.aiChunk)).toHaveLength(1))

    // The socket must still be open here, or a stream that had already ended by itself satisfies this case — which is what swapping `res.on('close')` for the request's own (it fires the moment the body is consumed) makes of it, invisibly.
    expect(closed).toBe(false)
    expect(cancel('req-cancel')).toBe(true)
    const terminal = await waitForTerminal('req-cancel')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiDone)
    expect((terminal.payload as AiDoneEvent).reason).toBe('canceled')
    expect(eventsFor('req-cancel', EVENT_CHANNELS.aiError)).toHaveLength(0)
    await vi.waitFor(() => expect(closed).toBe(true))
  })

  it('ends an idle stream instead of hanging on it', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('half an answer'))
      // …and then nothing, ever
    })
    configure(stub)

    ask(
      { requestId: 'req-idle', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      {
        idleTimeoutMs: 80
      }
    )
    const terminal = await waitForTerminal('req-idle')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiDone)
    expect((terminal.payload as AiDoneEvent).reason).toBe('timeout')
    expect(eventsFor('req-idle', EVENT_CHANNELS.aiChunk)).toHaveLength(1)
  })

  it('diagnoses a refused connection as one', async () => {
    const stub = await startStub((_req, res) => res.end())
    // A port nothing is listening on: bind one, then let it go
    const { url } = stub
    await new Promise<void>((done) => servers.pop()?.close(() => done()))

    setConfig(AI_CONFIG_KEYS.baseUrl, url)
    setConfig(AI_CONFIG_KEYS.model, 'test-model')
    askOnce('req-refused')

    const terminal = await waitForTerminal('req-refused')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiError)
    expect((terminal.payload as AiErrorEvent).message).toMatch(/Nothing is listening at/)
    expect((terminal.payload as AiErrorEvent).message).toMatch(/model server running\?/)
  })

  it('reports a rejected key as a rejected key', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }))
    })
    configure(stub)
    askOnce('req-401')

    const terminal = await waitForTerminal('req-401')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiError)
    expect((terminal.payload as AiErrorEvent).message).toMatch(/rejected the key/)
  })

  it('passes on the endpoint’s own explanation of a bad request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: "model 'test-model' not found" } }))
    })
    configure(stub)
    askOnce('req-400')

    const terminal = await waitForTerminal('req-400')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiError)
    expect((terminal.payload as AiErrorEvent).message).toBe(
      `${stub.url} answered HTTP 400 (model test-model): model 'test-model' not found`
    )
  })

  it('refuses to ask without a model, without calling anything', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    })
    setConfig(AI_CONFIG_KEYS.baseUrl, stub.url)
    askOnce('req-no-model')

    const terminal = await waitForTerminal('req-no-model')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiError)
    expect((terminal.payload as AiErrorEvent).message).toMatch(/No model is set/)
    expect(stub.requests).toHaveLength(0)
  })

  it('rejects a duplicate id, an empty request and an oversized one', async () => {
    // Pointed at a port nothing is listening on, so the first ask cannot leave
    // the machine while the "already in flight" check is what is under test
    const stub = await startStub((_req, res) => res.end())
    setConfig(AI_CONFIG_KEYS.baseUrl, stub.url)
    setConfig(AI_CONFIG_KEYS.model, 'test-model')

    askOnce('req-dup')
    expect(() => askOnce('req-dup')).toThrow(/already in flight/)
    cancel('req-dup')

    expect(() => ask({ requestId: 'req-empty', mode: 'ask', messages: [] })).toThrow(
      /at least one message/
    )
    expect(() => ask({ requestId: '', mode: 'ask', messages: [] })).toThrow(/request id/)
    expect(() =>
      ask({
        requestId: 'req-big',
        mode: 'ask',
        messages: [{ role: 'user', content: 'x'.repeat(200_001) }]
      })
    ).toThrow(/too large to send/)
  })
})

describe('ask with a sink', () => {
  function recorder() {
    const seen: string[] = []
    return {
      seen,
      sink: {
        chunk: (delta: string) => seen.push(`chunk:${delta}`),
        done: (reason: string) => seen.push(`done:${reason}`),
        error: (message: string) => seen.push(`error:${message}`)
      }
    }
  }

  it('delivers the stream to the sink and broadcasts nothing to the window', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hello'))
      res.write(chunk(' world'))
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    const { seen, sink } = recorder()

    ask(
      { requestId: 'relay-1', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      { sink }
    )
    await vi.waitFor(() => expect(seen).toContain('done:stop'))

    expect(seen).toEqual(['chunk:Hello', 'chunk: world', 'done:stop'])
    expect(captured).toEqual([])
  })

  it('delivers a failure to the sink, not to the window', async () => {
    setConfig(AI_CONFIG_KEYS.baseUrl, 'http://127.0.0.1:1/v1')
    setConfig(AI_CONFIG_KEYS.model, 'test-model')
    const { seen, sink } = recorder()

    ask(
      { requestId: 'relay-2', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      { sink }
    )
    await vi.waitFor(() => expect(seen.some((line) => line.startsWith('error:'))).toBe(true))

    expect(seen).toHaveLength(1)
    expect(captured).toEqual([])
  })

  it('cancels a sink request as done:canceled, and releases the slot', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('one'))
    })
    configure(stub)
    const { seen, sink } = recorder()

    ask(
      { requestId: 'relay-3', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      { sink }
    )
    await vi.waitFor(() => expect(seen).toContain('chunk:one'))

    expect(cancel('relay-3')).toBe(true)
    await vi.waitFor(() => expect(seen).toContain('done:canceled'))
    await vi.waitFor(() => expect(cancel('relay-3')).toBe(false))
    expect(captured).toEqual([])
  })

  it('a sink that throws does not break the stream or leak the request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('a'))
      res.write(chunk('b'))
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const seen: string[] = []

    ask(
      { requestId: 'relay-4', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      {
        sink: {
          chunk: () => {
            throw new Error('the socket is gone')
          },
          done: (reason) => seen.push(`done:${reason}`),
          error: (message) => seen.push(`error:${message}`)
        }
      }
    )
    await vi.waitFor(() => expect(seen).toEqual(['done:stop']))
    await vi.waitFor(() => expect(cancel('relay-4')).toBe(false))
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('a sink that throws from done does not break the stream or leak the request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('a'))
      res.write(chunk('b'))
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const seen: string[] = []

    ask(
      { requestId: 'relay-6', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      {
        sink: {
          chunk: (delta) => seen.push(`chunk:${delta}`),
          // The stream's last call is the reason, and it is made after `run`'s
          // try — so this is the throw that has no catch of its own to land in.
          done: (reason) => {
            seen.push(`done:${reason}`)
            throw new Error('the relay dropped the stream')
          },
          error: (message) => seen.push(`error:${message}`)
        }
      }
    )
    // Both deltas and the reason reached the sink, so the throw was the
    // terminal call and not an earlier one
    await vi.waitFor(() => expect(seen).toEqual(['chunk:a', 'chunk:b', 'done:stop']))
    await vi.waitFor(() => expect(cancel('relay-6')).toBe(false))

    expect(captured).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the relay dropped the stream'))
    warn.mockRestore()
  })

  it('a sink that throws from error does not break the failure or leak the request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'the model is unavailable' } }))
    })
    configure(stub)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const seen: string[] = []

    ask(
      { requestId: 'relay-7', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      {
        sink: {
          chunk: () => undefined,
          done: () => undefined,
          // The failure is handed over after `run`'s try, so a throw here has
          // no catch of its own either.
          error: (message) => {
            seen.push(message)
            throw new Error('the relay dropped the failure')
          }
        }
      }
    )
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    await vi.waitFor(() => expect(cancel('relay-7')).toBe(false))

    expect(seen[0]).toMatch(/HTTP 500/)
    expect(captured).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the relay dropped the failure'))
    warn.mockRestore()
  })

  it('a request without a sink still broadcasts, with a sink request beside it', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('x'))
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    const { seen, sink } = recorder()

    askOnce('desktop-1')
    ask(
      { requestId: 'relay-5', mode: 'ask', messages: [{ role: 'user', content: 'hi' }] },
      { sink }
    )
    await waitForTerminal('desktop-1')
    await vi.waitFor(() => expect(seen).toContain('done:stop'))

    // The desktop request's events are in the window's stream; the relay's are not
    expect(eventsFor('desktop-1', EVENT_CHANNELS.aiChunk)).toHaveLength(1)
    expect(captured.some((c) => sameRequest(c.payload, 'relay-5'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The probe — Settings' Test button
// ---------------------------------------------------------------------------

/**
 * The verdict ladder, against a real server, one rung per case.
 *
 * The three rungs that are *not* about the key are the ones worth having: a
 * 403 is measured to arrive from a network block with no key involved
 * (`api.groq.com/openai/v1/models`, 2026-09-20), and a 404 on `/models` is a
 * documented, shipped shape (`gemini`). Both would read as "your key is bad"
 * under a naive 401/403/404 mapping, and telling someone to regenerate a key
 * that works is the failure this ladder exists to prevent.
 */
describe('probe', () => {
  /** A model list in the shape every OpenAI-compatible row answers with. */
  const LIST = JSON.stringify({
    object: 'list',
    data: [{ id: 'gpt-a' }, { id: 'gpt-b' }]
  })

  async function probeStub(status: number, body: string, type = 'application/json'): Promise<Stub> {
    return startStub((_req, res) => {
      res.writeHead(status, { 'content-type': type })
      res.end(body)
    })
  }

  it('accepts a key and reports the models the endpoint lists', async () => {
    const stub = await probeStub(200, LIST)
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: 'sk-good' })

    expect(result.verdict).toBe('ok')
    expect(result.models).toEqual(['gpt-a', 'gpt-b'])
    expect(result.modelCount).toBe(2)
    expect(result.modelOffered).toBeNull()
    expect(result.message).toContain('accepted the key')
  })

  it('asks for the model list and nothing else, and carries the key as a bearer', async () => {
    const stub = await probeStub(200, LIST)
    await probe({ baseUrl: stub.url, model: 'gpt-a', apiKey: 'sk-good' })

    expect(stub.requests).toHaveLength(1)
    expect(stub.requests[0]!.url).toBe('/v1/models')
    expect(stub.requests[0]!.body).toBeNull()
    expect(stub.requests[0]!.headers.authorization).toBe('Bearer sk-good')
  })

  it('sends no authorization header when no key is set, and says which that is', async () => {
    // No app_config key and no env key: the 401 is the endpoint asking for a
    // key, not rejecting one, and the two sentences go to different places
    const stub = await probeStub(401, '{"error":{"message":"Missing bearer authentication"}}')
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: null })

    expect(stub.requests[0]!.headers.authorization).toBeUndefined()
    expect(result.hasKey).toBe(false)
    expect(result.verdict).toBe('rejected')
    expect(result.message).toMatch(/wants a key .*none is set/)
    expect(result.message).not.toMatch(/rejected the key/)
  })

  it('reads a 401 with a key as the key being rejected, in the endpoint own words', async () => {
    const stub = await probeStub(401, '{"error":{"message":"Incorrect API key provided"}}')
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: 'sk-bad' })

    expect(result.verdict).toBe('rejected')
    expect(result.hasKey).toBe(true)
    expect(result.message).toContain('rejected the key')
    expect(result.message).toContain('Incorrect API key provided')
    // The endpoint's own sentence ends in a full stop and so does the line —
    // measured live against api.openai.com, which shipped `…/api-keys..`
    expect(result.message).not.toMatch(/\.\./)
  })

  it('claims no key was accepted when none was sent', async () => {
    // OpenRouter lists its models to anyone (measured live 2026-09-20, 446 of
    // them unkeyed), so a 200 is not evidence about a key that was never sent
    const stub = await probeStub(200, LIST)
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: null })

    expect(result.hasKey).toBe(false)
    expect(result.message).toContain('answered (no key was sent)')
    expect(result.message).not.toContain('accepted the key')
  })

  it('closes a sentence the endpoint left open, without doubling a full stop', async () => {
    const open = await probeStub(403, '{"error":{"message":"Access denied"}}')
    const noStop = await probe({ baseUrl: open.url, model: null, apiKey: null })
    expect(noStop.message).toMatch(/Access denied\.$/)

    const stopped = await probeStub(403, '{"error":{"message":"Access denied."}}')
    const withStop = await probe({ baseUrl: stopped.url, model: null, apiKey: null })
    expect(withStop.message).toMatch(/Access denied\.$/)
    expect(withStop.message).not.toMatch(/\.\./)
  })

  it('reads a 403 as refused, never as a rejected key', async () => {
    // The measured shape: a network block, with no key involved at all
    const stub = await probeStub(
      403,
      '{"error":{"message":"Access denied. Please check your network settings."}}'
    )
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: 'sk-fine' })

    expect(result.verdict).toBe('refused')
    expect(result.message).toContain('refused the request (HTTP 403)')
    expect(result.message).toContain('Access denied')
    expect(result.message).not.toMatch(/rejected the key/)
  })

  it('reads a 404 on /models as no model list, and says the key was not checked', async () => {
    // Gemini's documented OpenAI-compatible /models answers 404 (measured
    // 2026-09-20), so this rung is a shipped row's normal state
    const stub = await probeStub(404, '{"error":{"message":"Requested entity was not found."}}')
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: 'sk-fine' })

    expect(result.verdict).toBe('no-model-list')
    expect(result.url).toBe(`${stub.url}/models`)
    expect(result.message).toMatch(/the key was not checked/)
  })

  it('treats a 405 and a 501 the same way as a 404', async () => {
    for (const status of [405, 501]) {
      const stub = await probeStub(status, '')
      const result = await probe({ baseUrl: stub.url, model: null, apiKey: null })
      expect(result.verdict).toBe('no-model-list')
    }
  })

  it('describes a connection nothing is listening on', async () => {
    // A port that is genuinely closed. Port 9 is not usable here: Node refuses
    // it as a bad port, so the failure arrives as "fetch failed" with no errno
    // at all — which is a real finding about the diagnosis, and not the case
    // this criterion is about.
    const stub = await startStub((_req, res) => res.end())
    await new Promise<void>((done) => {
      stub.server.closeAllConnections()
      stub.server.close(() => done())
    })

    const result = await probe({ baseUrl: stub.url, model: null, apiKey: null })

    expect(result.verdict).toBe('unreachable')
    expect(result.message).toMatch(/Nothing is listening/)
    expect(result.message).not.toContain('ECONNREFUSED')
  })

  it('reports a timeout rather than hanging, and names the deadline it waited', async () => {
    const stub = await startStub((_req, res) => {
      // Answers nothing, ever — the idle endpoint a probe must give up on
      res.writeHead(200, { 'content-type': 'application/json' })
      void res
    })
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: null }, { timeoutMs: 120 })

    expect(result.verdict).toBe('timeout')
    expect(result.message).toMatch(/did not answer within/)
  })

  it('distinguishes an empty list from an unreadable one', async () => {
    const empty = await probeStub(200, '{"object":"list","data":[]}')
    const emptyResult = await probe({ baseUrl: empty.url, model: null, apiKey: null })
    expect(emptyResult.verdict).toBe('ok')
    expect(emptyResult.message).toMatch(/lists no models yet/)

    const nonsense = await probeStub(200, '<html>not json</html>', 'text/html')
    const nonsenseResult = await probe({ baseUrl: nonsense.url, model: null, apiKey: null })
    expect(nonsenseResult.verdict).toBe('ok')
    expect(nonsenseResult.message).toMatch(/didn't parse/)
  })

  it('sorts, dedupes and caps the list, and reports the total it capped', async () => {
    const many = Array.from({ length: PROBE_MODEL_CAP + 50 }, (_v, i) => ({
      // Reversed order and a duplicate, so sorting and deduping both have work
      id: `model-${String(PROBE_MODEL_CAP + 49 - i).padStart(3, '0')}`
    }))
    many.push({ id: 'model-000' })
    const stub = await probeStub(200, JSON.stringify({ data: many }))
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: null })

    expect(result.models).toHaveLength(PROBE_MODEL_CAP)
    expect(result.modelCount).toBe(PROBE_MODEL_CAP + 50)
    expect(result.models[0]).toBe('model-000')
    expect(result.models).toEqual([...result.models].sort((a, b) => a.localeCompare(b)))
    expect(new Set(result.models).size).toBe(PROBE_MODEL_CAP)
  })

  it('answers whether the model asked about is one the endpoint offers', async () => {
    const stub = await probeStub(200, LIST)

    const offered = await probe({ baseUrl: stub.url, model: 'gpt-b', apiKey: null })
    expect(offered.modelOffered).toBe(true)
    expect(offered.message).toContain('gpt-b is one of the 2')

    const missing = await probe({ baseUrl: stub.url, model: 'gpt-zzz', apiKey: null })
    expect(missing.modelOffered).toBe(false)
    expect(missing.message).toMatch(/doesn't list gpt-zzz/)
  })

  it('reports a base URL that is not a URL instead of fetching it', async () => {
    const result = await probe({ baseUrl: 'api.openai.com', model: null, apiKey: null })

    expect(result.verdict).toBe('unreachable')
    expect(result.message).toMatch(/Not an endpoint URL/)
  })

  it('uses the key in the environment when the form carries none', async () => {
    // An env key is invisible to the renderer, so a Test that reported "none is
    // set" while the reader posted with it would answer a different question
    vi.stubEnv(AI_ENV_KEYS.apiKey, 'sk-from-env')
    const stub = await probeStub(401, '{"error":{"message":"nope"}}')
    const result = await probe({ baseUrl: stub.url, model: null, apiKey: null })

    expect(stub.requests[0]!.headers.authorization).toBe('Bearer sk-from-env')
    expect(result.hasKey).toBe(true)
    expect(result.message).toContain('rejected the key')
  })

  it('reads the model list out of every shape an OpenAI-compatible server sends', () => {
    expect(parseModelIds('{"data":[{"id":"a"}]}')).toEqual(['a'])
    expect(parseModelIds('["a","b"]')).toEqual(['a', 'b'])
    expect(parseModelIds('{"models":[{"name":"a"}]}')).toEqual(['a'])
    expect(parseModelIds('{"data":[{"id":"a"},{"nope":1},null]}')).toEqual(['a'])
    // Not a list at all — a different answer from an empty list
    expect(parseModelIds('<html>x</html>')).toBeNull()
    expect(parseModelIds('{"data":{}}')).toBeNull()
  })
})

describe('model figures', () => {
  it('never fetches the catalog for a loopback endpoint', async () => {
    setConfig(AI_CONFIG_KEYS.baseUrl, 'http://localhost:1/v1')
    setConfig(AI_CONFIG_KEYS.model, 'llama3')
    const spy = vi.spyOn(catalog, 'ensureCatalogOutcome')
    const figures = await getModelFigures({ fetch: true })
    expect(spy).not.toHaveBeenCalled()
    expect(figures.source).toBe('local')
    expect(figures.localHint).toBeNull()
    spy.mockRestore()
  })

  it("reads Ollama's reported window as a hint", async () => {
    const stub = await startStub((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ model_info: { 'general.x': 1, 'llama.context_length': 131072 } }))
    })
    setConfig(AI_CONFIG_KEYS.baseUrl, stub.url)
    setConfig(AI_CONFIG_KEYS.model, 'llama3')
    const figures = await getModelFigures({ fetch: false })
    expect(figures.localHint).toBe(131072)
    expect(figures.contextWindow).toBeNull()
  })

  it('answers no figures, without the network, when no model is set', async () => {
    const spy = vi.spyOn(catalog, 'ensureCatalogOutcome')
    const figures = await getModelFigures({ fetch: true })
    expect(spy).not.toHaveBeenCalled()
    expect(figures.source).toBe('none')
    expect(figures.candidates).toEqual([])
    spy.mockRestore()
  })

  describe('overridden and catalogFailed', () => {
    const STALE = {
      fetchedAt: 5,
      entries: [
        {
          id: 'openai/gpt-5',
          contextWindow: 400000,
          inputPerMTok: 1.25,
          outputPerMTok: 10,
          cachedInputPerMTok: null
        }
      ]
    }
    beforeEach(() => {
      setConfig(AI_CONFIG_KEYS.baseUrl, 'https://openrouter.ai/api/v1')
      setConfig(AI_CONFIG_KEYS.model, 'openai/gpt-5')
    })

    it('lists exactly the fields a manual override set, in order', async () => {
      setConfig(
        AI_CONFIG_KEYS.modelOverrides,
        JSON.stringify({ 'openai/gpt-5': { outputPerMTok: 7, contextWindow: 9000 } })
      )
      const figures = await getModelFigures({ fetch: false })
      expect(figures.overridden).toEqual(['contextWindow', 'outputPerMTok'])
      expect(figures.source).toBe('manual')
    })

    it('reports a failed fetch with a stale cache and without one', async () => {
      const spy = vi.spyOn(catalog, 'ensureCatalogOutcome')
      spy.mockResolvedValueOnce({ catalog: STALE, failed: true })
      const stale = await getModelFigures({ fetch: true })
      expect(stale.catalogFailed).toBe(true)
      expect(stale.contextWindow).toBe(400000)
      spy.mockResolvedValueOnce({ catalog: null, failed: true })
      expect((await getModelFigures({ fetch: true })).catalogFailed).toBe(true)
      spy.mockRestore()
    })

    it('does not report a failure for a fresh fetch or when no fetch was asked', async () => {
      const spy = vi.spyOn(catalog, 'ensureCatalogOutcome')
      spy.mockResolvedValueOnce({ catalog: STALE, failed: false })
      const fresh = await getModelFigures({ fetch: true })
      expect(fresh.catalogFailed).toBe(false)
      expect(fresh.overridden).toEqual([])
      expect((await getModelFigures({ fetch: false })).catalogFailed).toBe(false)
      expect(spy).toHaveBeenCalledTimes(1)
      spy.mockRestore()
    })
  })

  it('reads invalid overrides as none', () => {
    setConfig(AI_CONFIG_KEYS.modelOverrides, '{')
    expect(readModelOverrides()).toEqual({})
  })

  it('defaults the threshold to ten cents', () => {
    expect(resolveBookThreshold()).toBe(0.1)
    setConfig(AI_CONFIG_KEYS.bookThreshold, 'abc')
    expect(resolveBookThreshold()).toBe(0.1)
    setConfig(AI_CONFIG_KEYS.bookThreshold, '0.25')
    expect(resolveBookThreshold()).toBe(0.25)
  })
})

// ---------------------------------------------------------------------------
// Book requests: usage, accepted, the cap (D6, D7, D10)
// ---------------------------------------------------------------------------

describe('book requests', () => {
  // A book request needs a known window; the streaming cases all use `test-model`.
  beforeEach(() => {
    setConfig(
      AI_CONFIG_KEYS.modelOverrides,
      JSON.stringify({ 'test-model': { contextWindow: 100_000 } })
    )
  })

  const usageChunk = `data: ${JSON.stringify({
    choices: [],
    usage: {
      prompt_tokens: 120,
      completion_tokens: 8,
      prompt_tokens_details: { cached_tokens: 100 }
    }
  })}\n\n`

  function askBook(requestId: string, text = 'what is this book about?'): void {
    ask({ requestId, mode: 'ask', book: true, messages: [{ role: 'user', content: text }] })
  }

  it('asks for usage on a book request and reports it on done', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hi'))
      res.write(usageChunk)
      res.end('data: [DONE]\n\n')
    })
    configure(stub)

    askBook('book-usage')
    const terminal = await waitForTerminal('book-usage')

    expect(stub.requests[0]!.body).toMatchObject({ stream_options: { include_usage: true } })
    expect(terminal.payload).toMatchObject({
      reason: 'stop',
      accepted: true,
      usage: { promptTokens: 120, completionTokens: 8, cachedTokens: 100 }
    })
  })

  function sinkRecorder() {
    const done = vi.fn()
    const error = vi.fn()
    return { done, error, sink: { chunk: vi.fn(), done, error } }
  }

  it('a sink sees usage on a book request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hi'))
      res.write(usageChunk)
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    const { done, sink } = sinkRecorder()
    ask(
      {
        requestId: 'sink-usage',
        mode: 'ask',
        book: true,
        messages: [{ role: 'user', content: 'q' }]
      },
      { sink }
    )
    await vi.waitFor(() => expect(done).toHaveBeenCalled())
    expect(done).toHaveBeenCalledWith('stop', {
      accepted: true,
      usage: { promptTokens: 120, completionTokens: 8, cachedTokens: 100 }
    })
  })

  it('a sink sees null usage off a book request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hi'))
      res.write(usageChunk)
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    const { done, sink } = sinkRecorder()
    ask(
      { requestId: 'sink-nousage', mode: 'ask', messages: [{ role: 'user', content: 'q' }] },
      { sink }
    )
    await vi.waitFor(() => expect(done).toHaveBeenCalled())
    expect(done).toHaveBeenCalledWith('stop', { accepted: true, usage: null })
  })

  it("a sink's error says whether the provider accepted", async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }))
    })
    configure(stub)
    const { error, sink } = sinkRecorder()
    ask(
      { requestId: 'sink-401', mode: 'ask', messages: [{ role: 'user', content: 'q' }] },
      { sink }
    )
    await vi.waitFor(() => expect(error).toHaveBeenCalled())
    expect(error).toHaveBeenCalledWith(expect.any(String), { accepted: false })
  })

  it('reads a usage chunk with no cached-token detail as zero cached', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`
      )
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    askBook('book-nocache')
    expect((await waitForTerminal('book-nocache')).payload).toMatchObject({
      usage: { promptTokens: 5, completionTokens: 2, cachedTokens: 0 }
    })
  })

  it('keeps reading past a length finish on a book request to get the usage', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hi'))
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`
      )
      res.write(usageChunk)
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    askBook('book-length')
    expect((await waitForTerminal('book-length')).payload).toMatchObject({
      reason: 'length',
      accepted: true,
      usage: { promptTokens: 120, completionTokens: 8, cachedTokens: 100 }
    })
  })

  it('still times out while waiting for usage after a length finish', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`
      )
    })
    configure(stub)
    ask(
      {
        requestId: 'book-len-idle',
        mode: 'ask',
        book: true,
        messages: [{ role: 'user', content: 'q' }]
      },
      { idleTimeoutMs: 80 }
    )
    const terminal = await waitForTerminal('book-len-idle')
    expect(terminal.payload).toMatchObject({ reason: 'timeout', usage: null })
  })

  it('stops at a length finish on a non-book request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`
      )
    })
    configure(stub)
    askOnce('passage-length')
    expect((await waitForTerminal('passage-length')).payload).toMatchObject({ reason: 'length' })
  })

  it('treats a non-numeric usage chunk as no usage', () => {
    expect(readChunk(JSON.stringify({ choices: [], usage: { prompt_tokens: 'x' } }))).toEqual({
      kind: 'ignore'
    })
  })

  it('does not ask for usage on a passage request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    askOnce('passage')
    const terminal = await waitForTerminal('passage')
    expect(stub.requests[0]!.body).not.toHaveProperty('stream_options')
    expect(terminal.payload).toMatchObject({ accepted: true, usage: null })
  })

  it('reads usage from a chunk that also carries the finish reason', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hi'))
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 5 }
        })}\n\n`
      )
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    askBook('book-usage-with-choice')
    expect((await waitForTerminal('book-usage-with-choice')).payload).toMatchObject({
      reason: 'stop',
      usage: { promptTokens: 50, completionTokens: 5, cachedTokens: 0 }
    })
  })

  it('delivers the text of a delta chunk that also carries usage', () => {
    const outcome = readChunk(
      JSON.stringify({
        choices: [{ delta: { content: 'Hi' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 }
      })
    )
    expect(outcome).toMatchObject({
      kind: 'delta',
      text: 'Hi',
      usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 }
    })
  })

  it('ignores a usage chunk the provider sent unasked on a passage request', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Hi'))
      res.write(usageChunk)
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    askOnce('passage-unasked-usage')
    expect((await waitForTerminal('passage-unasked-usage')).payload).toMatchObject({
      reason: 'stop',
      usage: null
    })
  })

  it('reports accepted on a cancel after the endpoint answered', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('one'))
    })
    configure(stub)
    askBook('book-cancel')
    await vi.waitFor(() => expect(eventsFor('book-cancel', EVENT_CHANNELS.aiChunk)).toHaveLength(1))
    cancel('book-cancel')
    const terminal = await waitForTerminal('book-cancel')
    expect(terminal.payload).toMatchObject({ reason: 'canceled', accepted: true, usage: null })
  })

  it('reports not accepted when the connection is refused', async () => {
    const stub = await startStub((_req, res) => res.end())
    const { url } = stub
    await new Promise<void>((done) => servers.pop()?.close(() => done()))
    setConfig(AI_CONFIG_KEYS.baseUrl, url)
    setConfig(AI_CONFIG_KEYS.model, 'test-model')
    askBook('book-refused')
    const terminal = await waitForTerminal('book-refused')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiError)
    expect((terminal.payload as AiErrorEvent).accepted).toBe(false)
  })

  it('reports not accepted on a non-2xx answer', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"boom"}}')
    })
    configure(stub)
    askBook('book-500')
    const terminal = await waitForTerminal('book-500')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiError)
    expect((terminal.payload as AiErrorEvent).accepted).toBe(false)
  })

  it('retries once without stream_options when the endpoint rejects it', async () => {
    const stub = await startStub((req, res) => {
      const body = JSON.stringify(stub.requests[stub.requests.length - 1]!.body)
      if (body.includes('stream_options')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end('{"error":{"message":"Unrecognized request argument supplied: stream_options"}}')
        return
      }
      void req
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('ok'))
      res.end('data: [DONE]\n\n')
    })
    configure(stub)
    askBook('book-retry')
    const terminal = await waitForTerminal('book-retry')
    expect(stub.requests).toHaveLength(2)
    expect(stub.requests[1]!.body).not.toHaveProperty('stream_options')
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiDone)
    expect(terminal.payload).toMatchObject({ accepted: true, usage: null })
  })

  it('does not retry a 400 that is not about stream_options', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"bad model"}}')
    })
    configure(stub)
    askBook('book-400')
    const terminal = await waitForTerminal('book-400')
    expect(stub.requests).toHaveLength(1)
    expect(terminal.channel).toBe(EVENT_CHANNELS.aiError)
  })

  it('lets a book request past 200,000 characters up to the window cap', () => {
    setConfig(AI_CONFIG_KEYS.model, 'capped-model')
    setConfig(
      AI_CONFIG_KEYS.modelOverrides,
      JSON.stringify({ 'capped-model': { contextWindow: 100_000 } })
    )
    const send = (n: number): unknown =>
      ask({
        requestId: `cap-${n}`,
        mode: 'ask',
        book: true,
        messages: [{ role: 'user', content: 'x'.repeat(n) }]
      })
    expect(() => send(300_000)).not.toThrow()
    cancel('cap-300000')
    expect(() => send(440_001)).toThrow('This request is too large to send')
  })

  it('refuses a book request when the window is unknown', () => {
    setConfig(AI_CONFIG_KEYS.model, 'mystery-model')
    expect(() =>
      ask({
        requestId: 'nowin',
        mode: 'ask',
        book: true,
        messages: [{ role: 'user', content: 'x' }]
      })
    ).toThrow("The model's context window is not known — set it in Settings.")
  })

  it('still refuses a non-book request over 200,000 characters', () => {
    setConfig(AI_CONFIG_KEYS.model, 'capped-model')
    setConfig(
      AI_CONFIG_KEYS.modelOverrides,
      JSON.stringify({ 'capped-model': { contextWindow: 100_000 } })
    )
    expect(() =>
      ask({
        requestId: 'big',
        mode: 'ask',
        messages: [{ role: 'user', content: 'x'.repeat(200_001) }]
      })
    ).toThrow('This request is too large to send')
  })
})
