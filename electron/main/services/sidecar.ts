import { ChildProcessWithoutNullStreams, spawn } from 'child_process'
import { StringDecoder } from 'string_decoder'
import { getConfig } from './db'
import { resolvePython, sidecarDir } from './python-env'

// Interpreter resolution lives in ./python-env, which also owns the managed
// venv a packaged build creates on first launch. It is re-exported here
// because this is the module that actually spawns the thing — Settings asks
// `sidecar.resolvePython()` rather than re-deriving detection of its own.
export { resolvePython } from './python-env'
export type { ToolResolution } from './python-env'

/**
 * JSON-RPC over stdio bridge to the Python sidecar.
 * Requests are newline-delimited JSON; responses carry the request id.
 * Messages from Python without an id are notifications (e.g. migration progress).
 */

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const DEFAULT_TIMEOUT_MS = 120_000

let proc: ChildProcessWithoutNullStreams | null = null
let nextId = 1
let restartCount = 0
/** A Settings change is waiting for the calls in flight to settle (`restartWhenIdle`). */
let restartRequested = false
/** The crash path's delayed respawn, kept so `stop()` can cancel it. */
let restartTimer: NodeJS.Timeout | null = null
/**
 * Set once by `shutdown()` and never cleared: the app is quitting and the
 * database is about to be sealed, so nothing may spawn a sidecar again.
 */
let shutDown = false
const pending = new Map<string, PendingCall>()
const notificationHandlers = new Map<string, Set<(params: unknown) => void>>()

/** Subscribe to sidecar notifications for a method. Returns an unsubscribe fn. */
export function onNotification(method: string, handler: (params: unknown) => void): () => void {
  let handlers = notificationHandlers.get(method)
  if (!handlers) {
    handlers = new Set()
    notificationHandlers.set(method, handlers)
  }
  handlers.add(handler)
  return () => {
    handlers.delete(handler)
  }
}

/**
 * The Google Books key handed to the sidecar. `app_config` wins over the
 * environment so a key set in Settings survives a double-clicked .app, while
 * `infisical run -- npm run dev` still works with nothing configured.
 */
export function resolveGoogleBooksKey(): {
  key: string | null
  source: 'configured' | 'env' | 'none'
} {
  const configured = getConfig('google_books_api_key')
  if (configured) return { key: configured, source: 'configured' }
  const fromEnv = process.env.GOOGLE_BOOKS_API_KEY
  if (fromEnv) return { key: fromEnv, source: 'env' }
  return { key: null, source: 'none' }
}

export function isAvailable(): boolean {
  return proc !== null
}

/** What a user is told when metadata features have no interpreter to run on. */
const UNAVAILABLE =
  'Python sidecar is unavailable — install Python 3.11+ to enable metadata features'

/**
 * Throws unless the sidecar is running, starting it if it isn't.
 *
 * `importer.hydrate` deliberately swallows its own failures: a book keeps its
 * embedded metadata and an import is never blocked by a dead sidecar. That is
 * the right trade on the import path and the wrong one for an explicit
 * "Refresh metadata", which is fire-and-forget and so resolved *successfully*
 * having done nothing at all — no cover, no error, no way to tell. This is the
 * pre-flight that lets those handlers fail at the IPC boundary instead, where
 * the renderer already surfaces the message.
 */
export function assertAvailable(): void {
  if (!proc && !start()) throw new Error(UNAVAILABLE)
}

export function start(): boolean {
  if (proc) return true
  // Checked before `resolvePython()`, which reads `app_config`: a start that
  // arrives after quit's teardown (the first-run bootstrap settling late, say)
  // would otherwise throw `database sealed for quit` as an unhandled rejection
  if (shutDown) return false
  const { path: python } = resolvePython()
  if (!python) {
    console.error('[sidecar] no python interpreter found')
    return false
  }

  const { key } = resolveGoogleBooksKey()
  const p = spawn(python, ['main.py'], {
    cwd: sidecarDir(),
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      // A packaged sidecar runs from inside the app bundle. `__pycache__`
      // written there is a file the signature does not know, and the app then
      // fails `codesign --verify`
      PYTHONDONTWRITEBYTECODE: '1',
      ...(key ? { GOOGLE_BOOKS_API_KEY: key } : {})
    }
  })
  proc = p

  let buffer = ''
  // A pipe splits a reply at any byte, a multi-byte character's middle
  // included; the decoder holds the partial one until the rest arrives
  const stdout = new StringDecoder('utf8')
  const stderr = new StringDecoder('utf8')
  p.stdout.on('data', (chunk: Buffer) => {
    buffer += stdout.write(chunk)
    let idx: number
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) handleMessage(line)
    }
  })
  p.stderr.on('data', (chunk: Buffer) => {
    console.error('[sidecar]', stderr.write(chunk).trimEnd())
  })
  p.on('exit', (code) => {
    console.error(`[sidecar] exited with code ${code}`)
    handleGone(p, 'Sidecar process exited')
  })
  // Unhandled, either `error` below would take the whole app down
  p.on('error', (err) => {
    console.error('[sidecar] process error:', err.message)
    // No pid: it never started, and no `exit` follows. With one, only a signal
    // to it failed, and the process is still serving
    if (p.pid === undefined) handleGone(p, `Could not start the Python sidecar: ${err.message}`)
  })
  // A write to a process that just died; its `exit` settles the calls
  p.stdin.on('error', (err) => {
    console.error('[sidecar] write failed:', err.message)
  })

  return true
}

/** `p` exited or never started: fail what waited on it and schedule a respawn. */
function handleGone(p: ChildProcessWithoutNullStreams, message: string): void {
  // A process we already replaced (stop/restart) must not tear down its
  // successor — stop() clears `proc` and the pending map synchronously,
  // and this event arrives after the new process is running
  if (proc !== p) return
  proc = null
  // Whatever spawns next reads the config as it stands, so a restart that
  // was waiting for this process to go idle has nothing left to do
  restartRequested = false
  failPending(message)
  // Restart with a cap so a crash-looping sidecar doesn't spin forever
  if (restartCount < 3) {
    restartCount++
    restartTimer = setTimeout(() => {
      restartTimer = null
      start()
    }, 1_000 * restartCount)
  }
}

function failPending(message: string): void {
  for (const [id, call] of pending) {
    clearTimeout(call.timer)
    call.reject(new Error(message))
    pending.delete(id)
  }
}

export function stop(): void {
  restartCount = 99 // suppress auto-restart during shutdown
  restartRequested = false
  // A crash-restart already scheduled would bring a stopped sidecar back
  if (restartTimer) clearTimeout(restartTimer)
  restartTimer = null
  const p = proc
  proc = null
  p?.kill()
  failPending('Sidecar process stopped')
}

/**
 * Stop for good, as the app quits: unlike `stop()`, no later `start()` (or
 * `restart()`, or `assertAvailable()`) spawns again. Quit's teardown calls
 * this just before it seals the database.
 */
export function shutdown(): void {
  shutDown = true
  stop()
}

/**
 * Relaunch under the current config — the interpreter and the Google Books key
 * are both read at spawn time, so a Settings change only takes effect here.
 */
export function restart(): boolean {
  stop()
  restartCount = 0
  return start()
}

/**
 * Relaunch under the current config **once no call is in flight**, rather than
 * out from under one. `restart()` rejects every pending call
 * (`failPending`), so a Settings save used to cancel whatever the sidecar was
 * doing at that moment — an import's hydration (silently: the book kept its
 * embedded metadata and nothing retried), a Re-fetch, a Kindle send's
 * conversion, a PDF reflow, the voice reader (triage item 16).
 *
 * Idle — or not running at all — it restarts now and answers `'restarted'`.
 * Busy, it answers `'pending'` and the restart runs the moment the last call
 * settles, by reply, error or timeout (`settle`). Until then the running
 * process keeps serving every call, new ones included, under the config it
 * was spawned with, which still works: the old key, the old interpreter. The
 * bulk job awaits one book at a time, so its restart lands between two books.
 *
 * The one limit, accepted: a stream of calls that always overlaps keeps the
 * restart waiting. That is safe, only slower to take effect.
 */
export function restartWhenIdle(): 'restarted' | 'pending' {
  if (pending.size === 0) {
    restart()
    return 'restarted'
  }
  restartRequested = true
  return 'pending'
}

/** True while a Settings change waits for the sidecar to go idle. */
export function isRestartPending(): boolean {
  return restartRequested
}

/** A call is over, one way or another: run a restart that was waiting for it. */
function settle(): void {
  if (restartRequested && pending.size === 0) restart()
}

function handleMessage(line: string): void {
  let msg: {
    id?: string
    method?: string
    params?: unknown
    result?: unknown
    error?: { message?: string } | string | null
  }
  try {
    msg = JSON.parse(line)
  } catch {
    console.error('[sidecar] unparseable message:', line.slice(0, 200))
    return
  }

  if (!msg.id && msg.method) {
    const handlers = notificationHandlers.get(msg.method)
    if (handlers) {
      // Iterate a copy so handlers can unsubscribe safely mid-dispatch
      for (const handler of [...handlers]) handler(msg.params)
    }
    return
  }

  const call = msg.id ? pending.get(msg.id) : undefined
  if (!call) return
  pending.delete(msg.id!)
  clearTimeout(call.timer)
  if (msg.error) {
    const text = typeof msg.error === 'string' ? msg.error : (msg.error.message ?? 'Sidecar error')
    call.reject(new Error(text))
  } else {
    call.resolve(msg.result)
  }
  settle()
}

export function call<T = unknown>(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<T> {
  if (!proc && !start()) {
    return Promise.reject(new Error(UNAVAILABLE))
  }
  const id = `req-${nextId++}`
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Sidecar call ${method} timed out after ${timeoutMs}ms`))
      settle()
    }, timeoutMs)
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
    proc!.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
}
