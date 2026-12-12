import { mkdtempSync, rmSync } from 'fs'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReflowResult } from '@shared/book.types'
import { makeBook } from '../../../test/helpers/book'
import { closeDb, insertBook } from './db'
import * as events from './events'
import * as nas from './nas-manager'
import {
  REFLOW_TIMEOUT_MS,
  REFUSAL_TTL_MS,
  RETRY_VERDICTS,
  ensure,
  recentRefusal,
  resetForTests,
  wireStatus
} from './reflow'
import * as sidecar from './sidecar'

/**
 * The sidecar and the event bus are mocked as whole modules: `vi.mock` replaces
 * each, so every export `reflow.ts` reaches for has to be named here.
 * `assertAvailable` is the one that would otherwise *start* a live Python
 * process against `sidecar/.venv` — `getAppPath()` is the repo root under vitest
 * — which is the same reason `bulk-hydrate.test.ts` mocks it.
 */
vi.mock('./sidecar', () => ({
  assertAvailable: vi.fn(),
  call: vi.fn(),
  onNotification: vi.fn(() => () => {})
}))
vi.mock('./events', () => ({ broadcast: vi.fn() }))

let root: string

beforeEach(async () => {
  closeDb()
  resetForTests()
  vi.mocked(sidecar.call).mockReset()
  vi.mocked(sidecar.onNotification).mockClear()
  vi.mocked(sidecar.assertAvailable).mockReset()
  vi.mocked(events.broadcast).mockClear()

  const userData = app.getPath('userData')
  for (const f of ['musaeum.db', 'musaeum.db-wal', 'musaeum.db-shm']) {
    rmSync(join(userData, f), { force: true })
  }
  root = mkdtempSync(join(tmpdir(), 'musaeum-reflow-'))
  await nas.setLibraryRoot(root)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

/** The mocked `call` is generic (`call<T>` → `Promise<T>`); one shape serves every case. */
function answerWith(value: Record<string, unknown> | Error): void {
  if (value instanceof Error) vi.mocked(sidecar.call).mockRejectedValue(value as never)
  else vi.mocked(sidecar.call).mockResolvedValue(value as never)
}

/** A PDF-only book, seeded the way the importer leaves one. */
async function seedPdf(id: string, name = 'Some Old Title.pdf'): Promise<string> {
  insertBook({ ...makeBook(id), formats: ['pdf'] })
  const dir = join(root, 'books', id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(join(dir, name), '%PDF-1.4\n')
  return dir
}

const PRODUCED = {
  status: 'produced',
  reason: '',
  verdict: 'ok',
  epub: 'derived/reflow.epub',
  stamp_file: 'derived/reflow.json',
  pages: 12,
  bytes: 4096,
  seconds: 3.5
}

describe('ensure', () => {
  it('resolves the source by extension and hands the pass its own folder', async () => {
    const dir = await seedPdf('b1')
    answerWith(PRODUCED)

    await ensure('b1')

    const [method, params] = vi.mocked(sidecar.call).mock.calls[0] as unknown as [
      string,
      Record<string, string>
    ]
    expect(method).toBe('reflow_pdf')
    // Invariant 2: the folder is found by extension, so a book renamed after
    // import still reflows — and `book_dir` is *that file's* folder.
    expect(params.pdf_path).toBe(join(dir, 'Some Old Title.pdf'))
    expect(params.book_dir).toBe(dir)
    expect(params.book_id).toBe('b1')
  })

  /**
   * The measured gotcha this rule exists for: the sidecar's default is 120 s and
   * a 535-page pass is 176 s, so the default would report a working pass as a
   * failure while its artifact landed anyway.
   */
  it('gives the pass longer than the sidecar default', async () => {
    await seedPdf('b2')
    answerWith(PRODUCED)
    await ensure('b2')
    const timeout = vi.mocked(sidecar.call).mock.calls[0]![2] as number
    expect(timeout).toBe(REFLOW_TIMEOUT_MS)
    expect(timeout).toBeGreaterThan(120_000)
  })

  it('speaks the app’s spelling, not the pipeline’s', async () => {
    await seedPdf('b3')
    answerWith(PRODUCED)
    const result: ReflowResult = await ensure('b3')
    expect(result).toEqual({
      status: 'produced',
      reason: '',
      verdict: 'ok',
      epub: 'derived/reflow.epub',
      stampFile: 'derived/reflow.json',
      pages: 12,
      bytes: 4096,
      seconds: 3.5
    })
  })

  it('answers an unknown status as a fallback rather than trusting it', async () => {
    await seedPdf('b4')
    answerWith({ status: 'exploded' })
    const result = await ensure('b4')
    expect(result.status).toBe('fallback')
    expect(result.pages).toBe(0)
    expect(result.epub).toBe('')
  })

  it('joins a pass already in flight instead of asking twice (AC6)', async () => {
    await seedPdf('b5')
    let release: (value: Record<string, unknown>) => void = () => {}
    vi.mocked(sidecar.call).mockImplementation(
      () => new Promise((resolve) => (release = resolve)) as never
    )

    const both = Promise.all([ensure('b5'), ensure('b5')])
    // The first pass reaches `call` only after an fs read, so releasing before
    // that would fire the no-op above and hang the pair.
    await vi.waitFor(() => expect(vi.mocked(sidecar.call)).toHaveBeenCalled())
    release(PRODUCED)
    const [one, two] = await both

    expect(vi.mocked(sidecar.call)).toHaveBeenCalledTimes(1)
    expect(one).toBe(two)
  })

  it('forgets the pass when it settles, so the next open asks again', async () => {
    await seedPdf('b6')
    answerWith(PRODUCED)
    await ensure('b6')
    await ensure('b6')
    // Twice asked, deliberately: the *cache* is the sidecar's (slice 2's stamp),
    // and it is what answers `cached` — this module holds nothing across calls.
    expect(vi.mocked(sidecar.call)).toHaveBeenCalledTimes(2)
  })

  it('rejects when the metadata engine is unavailable', async () => {
    await seedPdf('b7')
    vi.mocked(sidecar.assertAvailable).mockImplementation(() => {
      throw new Error('Python sidecar is unavailable')
    })
    await expect(ensure('b7')).rejects.toThrow('Python sidecar is unavailable')
    expect(vi.mocked(sidecar.call)).not.toHaveBeenCalled()
  })

  it('rejects when the book holds no PDF', async () => {
    insertBook({ ...makeBook('b8'), formats: ['epub'] })
    await fs.mkdir(join(root, 'books', 'b8'), { recursive: true })
    await fs.writeFile(join(root, 'books', 'b8', 'Book.epub'), 'x')
    await expect(ensure('b8')).rejects.toThrow('no PDF')
  })
})

describe('the retry (R4)', () => {
  it('asks again once when the helper failed pages on a later run', async () => {
    await seedPdf('b9')
    vi.mocked(sidecar.call)
      .mockResolvedValueOnce({
        status: 'fallback',
        verdict: 'unstable_layout',
        reason: '3 of 5 text pages could not be laid out'
      } as never)
      .mockResolvedValueOnce(PRODUCED as never)

    const result = await ensure('b9')

    expect(vi.mocked(sidecar.call)).toHaveBeenCalledTimes(2)
    expect(result.status).toBe('produced')
    // A bar that restarts has to have said why.
    expect(vi.mocked(events.broadcast)).toHaveBeenCalledWith(
      'reflowProgress',
      expect.objectContaining({ phase: 'retrying', bookId: 'b9' })
    )
  })

  it('never retries a verdict that is a fact about the book', async () => {
    expect(RETRY_VERDICTS.has('no_text_layer')).toBe(false)
    expect(RETRY_VERDICTS.has('unreadable')).toBe(false)
    expect(RETRY_VERDICTS.has('write_failed')).toBe(false)
    expect(RETRY_VERDICTS.has('no_layout')).toBe(false)

    await seedPdf('b10')
    answerWith({
      status: 'fallback',
      verdict: 'no_text_layer',
      reason: 'no page carries a text layer'
    })
    const result = await ensure('b10')
    expect(vi.mocked(sidecar.call)).toHaveBeenCalledTimes(1)
    expect(result.reason).toBe('no page carries a text layer')
  })
})

describe('the frames', () => {
  it('re-broadcasts a reflow_progress frame in the app’s spelling', async () => {
    await seedPdf('b11')
    answerWith(PRODUCED)
    await ensure('b11')

    const handler = vi.mocked(sidecar.onNotification).mock.calls[0]![1] as (params: unknown) => void
    vi.mocked(events.broadcast).mockClear()
    handler({ book_id: 'b11', phase: 'layout', completed: 3, total: 9 })

    expect(vi.mocked(events.broadcast)).toHaveBeenCalledWith('reflowProgress', {
      bookId: 'b11',
      phase: 'layout',
      completed: 3,
      total: 9
    })
  })

  it('carries the pipeline’s sentence on a fallback frame', async () => {
    await seedPdf('b12')
    answerWith(PRODUCED)
    await ensure('b12')

    const handler = vi.mocked(sidecar.onNotification).mock.calls[0]![1] as (params: unknown) => void
    vi.mocked(events.broadcast).mockClear()
    handler({ book_id: 'b12', phase: 'fallback', reason: 'no page carries a text layer' })

    expect(vi.mocked(events.broadcast)).toHaveBeenCalledWith(
      'reflowProgress',
      expect.objectContaining({ reason: 'no page carries a text layer' })
    )
  })

  it('drops a frame that names no book', async () => {
    await seedPdf('b13')
    answerWith(PRODUCED)
    await ensure('b13')

    const handler = vi.mocked(sidecar.onNotification).mock.calls[0]![1] as (params: unknown) => void
    vi.mocked(events.broadcast).mockClear()
    handler({ phase: 'layout' })
    handler({ book_id: 'b13' })
    handler(undefined)

    expect(vi.mocked(events.broadcast)).not.toHaveBeenCalled()
  })

  it('subscribes once, however many books are asked for', async () => {
    await seedPdf('b14')
    await seedPdf('b15')
    answerWith(PRODUCED)
    await ensure('b14')
    await ensure('b15')
    expect(vi.mocked(sidecar.onNotification)).toHaveBeenCalledTimes(1)
  })
})

describe('the service’s view of a pass (D8)', () => {
  it('wireStatus is null when idle, the latest frame while a pass runs, null after', async () => {
    await seedPdf('b16')
    let release: (value: Record<string, unknown>) => void = () => {}
    vi.mocked(sidecar.call).mockImplementation(
      () => new Promise((resolve) => (release = resolve)) as never
    )

    expect(wireStatus('b16')).toBeNull()
    const pending = ensure('b16')
    expect(wireStatus('b16')).toEqual({ phase: 'start', completed: 0, total: 0 })

    // `ensure` subscribed synchronously, so the handler is there before the call is.
    const handler = vi.mocked(sidecar.onNotification).mock.calls[0]![1] as (params: unknown) => void
    handler({ book_id: 'b16', phase: 'layout', completed: 12, total: 24 })
    expect(wireStatus('b16')).toEqual({ phase: 'layout', completed: 12, total: 24 })
    // Another book's frame is not this book's status.
    handler({ book_id: 'other', phase: 'layout', completed: 1, total: 2 })
    expect(wireStatus('b16')).toEqual({ phase: 'layout', completed: 12, total: 24 })

    await vi.waitFor(() => expect(vi.mocked(sidecar.call)).toHaveBeenCalled())
    release(PRODUCED)
    await pending
    expect(wireStatus('b16')).toBeNull()
  })

  it('a refusal is remembered for 60 s and a success clears it', async () => {
    await seedPdf('b17')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      answerWith({
        status: 'fallback',
        reason: 'no page carries a text layer',
        verdict: 'no_text_layer'
      })
      await ensure('b17')
      expect(recentRefusal('b17')).toBe('no page carries a text layer')
      vi.advanceTimersByTime(REFUSAL_TTL_MS + 1)
      expect(recentRefusal('b17')).toBeNull()

      // A fresh refusal, then a pass that succeeds: the success forgets it.
      await ensure('b17')
      expect(recentRefusal('b17')).toBe('no page carries a text layer')
      answerWith(PRODUCED)
      await ensure('b17')
      expect(recentRefusal('b17')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a pass that rejects before it runs records no refusal', async () => {
    insertBook({ ...makeBook('b18'), formats: ['epub'] })
    await expect(ensure('b18')).rejects.toThrow()
    expect(recentRefusal('b18')).toBeNull()
    expect(wireStatus('b18')).toBeNull()
  })
})

describe('the cap across books', () => {
  /** Every `call` gets its own promise, settled by the test, in call order. */
  function deferCalls(): Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> {
    const pending: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = []
    vi.mocked(sidecar.call).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject })
        }) as never
    )
    return pending
  }

  /** Let every queued stat, realpath and promise hop settle. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  }

  /**
   * Start each book only once the one before it has reached the cap: the
   * lookups before it are async, so books started together arrive in any order.
   */
  async function startInOrder<T>(
    ids: string[],
    run: (id: string) => Promise<T>
  ): Promise<Array<Promise<T>>> {
    const runs: Array<Promise<T>> = []
    for (const id of ids) {
      runs.push(run(id))
      await settle()
    }
    return runs
  }

  function bookIdsCalled(): string[] {
    return vi
      .mocked(sidecar.call)
      .mock.calls.map((c) => (c[1] as Record<string, string>).book_id ?? '')
  }

  it('holds a third book until a running pass settles, and says so', async () => {
    for (const id of ['c1', 'c2', 'c3']) await seedPdf(id)
    const pending = deferCalls()

    const runs = await startInOrder(['c1', 'c2', 'c3'], ensure)
    await settle()
    expect(bookIdsCalled()).toEqual(['c1', 'c2'])
    expect(wireStatus('c3')?.phase).toBe('queued')
    expect(events.broadcast).toHaveBeenCalledWith('reflowProgress', {
      bookId: 'c3',
      phase: 'queued',
      completed: 0,
      total: 0
    })

    pending[0]!.resolve(PRODUCED)
    await settle()
    expect(bookIdsCalled()).toEqual(['c1', 'c2', 'c3'])
    expect(wireStatus('c3')?.phase).toBe('start')

    pending[1]!.resolve(PRODUCED)
    pending[2]!.resolve(PRODUCED)
    await Promise.all(runs)
  })

  it('frees the slot when a pass rejects', async () => {
    for (const id of ['d1', 'd2', 'd3']) await seedPdf(id)
    const pending = deferCalls()

    const runs = await startInOrder(['d1', 'd2', 'd3'], (id) => ensure(id).catch(() => null))
    await settle()
    pending[0]!.reject(new Error('sidecar exited'))
    await settle()
    expect(bookIdsCalled()).toEqual(['d1', 'd2', 'd3'])

    pending[1]!.resolve(PRODUCED)
    pending[2]!.resolve(PRODUCED)
    await Promise.all(runs)
  })

  it('keeps the slot across the retry, so a later book does not cut in', async () => {
    for (const id of ['e1', 'e2', 'e3']) await seedPdf(id)
    const pending = deferCalls()

    const runs = await startInOrder(['e1', 'e2', 'e3'], ensure)
    await settle()
    pending[0]!.resolve({ status: 'fallback', verdict: 'unstable_layout', reason: 'pages failed' })
    await settle()
    expect(bookIdsCalled()).toEqual(['e1', 'e2', 'e1'])

    pending[2]!.resolve(PRODUCED)
    await settle()
    expect(bookIdsCalled()).toEqual(['e1', 'e2', 'e1', 'e3'])

    pending[1]!.resolve(PRODUCED)
    pending[3]!.resolve(PRODUCED)
    await Promise.all(runs)
  })

  it('lets a book whose artifact is newer than its PDF skip the queue', async () => {
    for (const id of ['f1', 'f2']) await seedPdf(id)
    const dir = await seedPdf('f3')
    await fs.mkdir(join(dir, 'derived'))
    await fs.writeFile(join(dir, 'derived', 'reflow.epub'), 'PK')
    const old = new Date(Date.now() - 60_000)
    await fs.utimes(join(dir, 'Some Old Title.pdf'), old, old)
    const pending = deferCalls()

    const runs = await startInOrder(['f1', 'f2', 'f3'], ensure)
    await settle()
    expect(bookIdsCalled()).toEqual(['f1', 'f2', 'f3'])

    for (const p of pending) p.resolve(PRODUCED)
    await Promise.all(runs)
  })

  it('queues a book whose artifact is older than its PDF', async () => {
    for (const id of ['g1', 'g2']) await seedPdf(id)
    const dir = await seedPdf('g3')
    await fs.mkdir(join(dir, 'derived'))
    const epub = join(dir, 'derived', 'reflow.epub')
    await fs.writeFile(epub, 'PK')
    const old = new Date(Date.now() - 60_000)
    await fs.utimes(epub, old, old)
    const pending = deferCalls()

    const runs = await startInOrder(['g1', 'g2', 'g3'], ensure)
    await settle()
    expect(bookIdsCalled()).toEqual(['g1', 'g2'])

    pending[0]!.resolve(PRODUCED)
    pending[1]!.resolve(PRODUCED)
    await settle()
    pending[2]!.resolve(PRODUCED)
    await Promise.all(runs)
  })
})
