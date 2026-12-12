import { describe, expect, it } from 'vitest'
import type { ModelFigures } from '@shared/ai-figures.types'
import { DEFAULT_THRESHOLD_USD, suggestBudgetUsd } from '@ask/book-cost'
import {
  appendProbeDelta,
  approveBudget,
  armFreeSend,
  chargeBookRequest,
  EMPTY_BOOK_BUDGET,
  gateBookSend,
  askStatusOf,
  citationFor,
  effectiveRung,
  EMPTY_ASK_SESSION,
  nextRequestId,
  probeVerdict,
  reduceAsk,
  TRUNCATED_NOTICE,
  TIMEOUT_NOTICE,
  verdictNotice,
  type AskSession
} from './ask-session'

/**
 * The panel's decisions, on fixed fixtures.
 *
 * These are the three things `ReaderAsk.tsx` must not be trusted to do by
 * inspection: route a stream that has been superseded, turn a verdict into a
 * payload width, and match a section name. The renderer has no DOM harness, so
 * this file is where the panel's behavior is actually decided.
 */

const SECTION = `Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing to do: once or twice she had peeped into the book her sister was reading, but it had no pictures or conversations in it.`

/** A session with one question in flight, which is the state most events arrive into. */
function asking(overrides: Partial<AskSession> = {}): AskSession {
  return {
    ...reduceAsk(EMPTY_ASK_SESSION, { type: 'open', requestId: 'q1', question: 'Who is Alice?' }),
    ...overrides
  }
}

describe('reduceAsk — the transcript', () => {
  it('opens a question with the answer still streaming', () => {
    const session = reduceAsk(EMPTY_ASK_SESSION, {
      type: 'open',
      requestId: 'q1',
      question: 'Who is Alice?'
    })
    expect(session.requestId).toBe('q1')
    expect(session.phase).toBe('asking')
    expect(session.turns).toEqual([
      { role: 'user', text: 'Who is Alice?' },
      { role: 'assistant', text: '', streaming: true }
    ])
  })

  it('accumulates deltas in the order they arrive', () => {
    let session = asking()
    for (const delta of ['She is ', 'a girl ', 'in the book.'])
      session = reduceAsk(session, { type: 'chunk', requestId: 'q1', delta })
    expect(session.turns[1]!.text).toBe('She is a girl in the book.')
  })

  it('ignores a chunk for another request — by identity, not by value', () => {
    const session = asking()
    expect(reduceAsk(session, { type: 'chunk', requestId: 'q0', delta: 'stale' })).toBe(session)
  })

  it('ignores an empty delta by identity', () => {
    const session = asking()
    expect(reduceAsk(session, { type: 'chunk', requestId: 'q1', delta: '' })).toBe(session)
  })

  it('settles the previous answer when a new question takes the stream over', () => {
    let session = reduceAsk(asking(), { type: 'chunk', requestId: 'q1', delta: 'partial' })
    session = reduceAsk(session, { type: 'open', requestId: 'q2', question: 'And the sister?' })
    expect(session.requestId).toBe('q2')
    expect(session.turns).toEqual([
      { role: 'user', text: 'Who is Alice?' },
      { role: 'assistant', text: 'partial' },
      { role: 'user', text: 'And the sister?' },
      { role: 'assistant', text: '', streaming: true }
    ])
  })

  it('lets a superseded stream’s terminal event land nowhere', () => {
    const session = reduceAsk(asking(), { type: 'open', requestId: 'q2', question: 'And?' })
    // The canceled question's own `done` — the ordinary case (D9)
    expect(reduceAsk(session, { type: 'settle', requestId: 'q1', reason: 'canceled' })).toBe(
      session
    )
    expect(reduceAsk(session, { type: 'fail', requestId: 'q1', message: 'ECONNREFUSED' })).toBe(
      session
    )
  })

  it('ends the turn on a normal stop', () => {
    let session = reduceAsk(asking(), { type: 'chunk', requestId: 'q1', delta: 'An answer.' })
    session = reduceAsk(session, { type: 'settle', requestId: 'q1', reason: 'stop' })
    expect(session.phase).toBe('idle')
    expect(session.notice).toBeNull()
    expect(session.turns[1]).toEqual({ role: 'assistant', text: 'An answer.' })
  })

  it('keeps a cut-off answer and says so', () => {
    let session = reduceAsk(asking(), { type: 'chunk', requestId: 'q1', delta: 'It was the' })
    session = reduceAsk(session, { type: 'settle', requestId: 'q1', reason: 'length' })
    expect(session.notice).toBe(TRUNCATED_NOTICE)
    expect(session.turns[1]!.text).toBe('It was the')
  })

  it('treats a timeout as an error, keeping what arrived', () => {
    let session = reduceAsk(asking(), { type: 'chunk', requestId: 'q1', delta: 'It was the' })
    session = reduceAsk(session, { type: 'settle', requestId: 'q1', reason: 'timeout' })
    expect(session.phase).toBe('error')
    expect(session.notice).toBe(TIMEOUT_NOTICE)
    expect(session.turns[1]).toEqual({ role: 'assistant', text: 'It was the' })
  })

  it('leaves no empty answer when a failure arrives before the first token', () => {
    const session = reduceAsk(asking(), {
      type: 'fail',
      requestId: 'q1',
      message: 'Nothing is listening at http://localhost:11434/v1'
    })
    expect(session.phase).toBe('error')
    expect(session.notice).toBe('Nothing is listening at http://localhost:11434/v1')
    expect(session.turns).toEqual([{ role: 'user', text: 'Who is Alice?' }])
  })

  it('ignores a chunk that arrives after the terminal event', () => {
    const session = reduceAsk(asking(), { type: 'settle', requestId: 'q1', reason: 'canceled' })
    expect(reduceAsk(session, { type: 'chunk', requestId: 'q1', delta: 'late' })).toBe(session)
  })

  it('never mutates the state it was given', () => {
    const session = asking()
    const before = JSON.stringify(session)
    reduceAsk(session, { type: 'chunk', requestId: 'q1', delta: 'x' })
    reduceAsk(session, { type: 'open', requestId: 'q2', question: 'y' })
    reduceAsk(session, { type: 'settle', requestId: 'q1', reason: 'stop' })
    expect(JSON.stringify(session)).toBe(before)
  })
})

describe('askStatusOf — two streams, one status', () => {
  it('reports the question while it streams, probe or not', () => {
    expect(askStatusOf(asking(), true)).toBe('streaming')
    expect(askStatusOf(asking(), false)).toBe('streaming')
  })

  it('reports an error over both', () => {
    const failed = reduceAsk(asking(), { type: 'fail', requestId: 'q1', message: 'nope' })
    expect(askStatusOf(failed, true)).toBe('error')
  })

  it('reports the probe only while nothing else is happening', () => {
    expect(askStatusOf(EMPTY_ASK_SESSION, true)).toBe('probing')
    expect(askStatusOf(EMPTY_ASK_SESSION, false)).toBe('idle')
  })
})

describe('effectiveRung — the override widens, never narrows (D6)', () => {
  it('sends the passage for a weak verdict with the switch off', () => {
    expect(effectiveRung('weak', false)).toBe('passage')
  })

  it('sends the passage when the reader asks for it', () => {
    expect(effectiveRung('strong', true)).toBe('passage')
    expect(effectiveRung('unknown', true)).toBe('passage')
    expect(effectiveRung(null, true)).toBe('passage')
  })

  it('stays at the pointer otherwise', () => {
    expect(effectiveRung('strong', false)).toBe('pointer')
    expect(effectiveRung('unknown', false)).toBe('pointer')
    expect(effectiveRung(null, false)).toBe('pointer')
  })
})

describe('verdictNotice', () => {
  it('says nothing when the bet paid off', () => {
    expect(verdictNotice('strong', true)).toBeNull()
    expect(verdictNotice(null, false)).toBeNull()
  })

  it('names the passage only when there is one', () => {
    expect(verdictNotice('weak', true)).toContain('passage too')
    expect(verdictNotice('weak', false)).toContain('without it')
    expect(verdictNotice('weak', false)).not.toContain('passage too')
  })

  it('marks a reconstructed answer as unverified', () => {
    expect(verdictNotice('unknown', false)).toContain('Unverified')
  })
})

describe('appendProbeDelta — the reply accumulates, never renders', () => {
  it('accumulates in order', () => {
    let probe = appendProbeDelta({ requestId: 'p1', reply: '' }, 'p1', 'RECALL: yes\n')
    probe = appendProbeDelta(probe, 'p1', 'OPENING: Alice was beginning')
    expect(probe?.reply).toBe('RECALL: yes\nOPENING: Alice was beginning')
  })

  it('returns the same object for another request, or an empty delta', () => {
    const probe = { requestId: 'p1', reply: 'RECALL: ' }
    expect(appendProbeDelta(probe, 'p2', 'x')).toBe(probe)
    expect(appendProbeDelta(probe, 'p1', '')).toBe(probe)
    expect(appendProbeDelta(null, 'p1', 'x')).toBeNull()
  })
})

describe('probeVerdict — the reply scored against the section in hand', () => {
  it('scores a verbatim opening strong', () => {
    const reply = `RECALL: yes\nOPENING: Alice was beginning to get very tired of sitting by her sister`
    expect(probeVerdict(reply, SECTION)).toBe('strong')
  })

  it('scores a refusal weak', () => {
    expect(probeVerdict('RECALL: no\nOPENING:', SECTION)).toBe('weak')
  })

  it('scores an invention weak when it claims recall', () => {
    const reply = `RECALL: yes\nOPENING: The morning sun rose over the quiet town of Ashford`
    expect(probeVerdict(reply, SECTION)).toBe('weak')
  })

  it('scores a reply that ignores the contract unknown', () => {
    expect(probeVerdict('I am not sure what you mean.', SECTION)).toBe('unknown')
  })

  it('cannot verify a claim without section text', () => {
    const reply = `RECALL: yes\nOPENING: Alice was beginning to get very tired`
    expect(probeVerdict(reply, null)).toBe('unknown')
  })
})

describe('citationFor — the only jump offered (D7)', () => {
  const TOC = [
    { label: 'Cover', href: 'cover.xhtml' },
    { label: 'Chapter 4', href: 'ch4.xhtml' },
    { label: 'Down the Rabbit Hole', href: 'ch1.xhtml' },
    { label: 'Chapter 40', href: 'ch40.xhtml' },
    { label: 'I', href: 'part1.xhtml' }
  ]

  it('matches the section the answer names', () => {
    expect(citationFor('That is discussed in Down the Rabbit Hole.', TOC)).toEqual({
      label: 'Down the Rabbit Hole',
      href: 'ch1.xhtml'
    })
  })

  it('matches case-insensitively', () => {
    expect(citationFor('you will find it in chapter 4', TOC)?.href).toBe('ch4.xhtml')
  })

  it('will not match a label inside a longer word', () => {
    // 'Chapter 4' is a prefix of 'Chapter 40' — and the answer only name-checks the latter
    expect(citationFor('cf. Chapter 40 for the aftermath', TOC)?.href).toBe('ch40.xhtml')
    expect(citationFor('cf. Chapter 404 for the aftermath', TOC)).toBeNull()
  })

  it('prefers the most specific label when the answer names two', () => {
    expect(citationFor('it comes up in Chapter 4, after Down the Rabbit Hole', TOC)).toEqual({
      label: 'Down the Rabbit Hole',
      href: 'ch1.xhtml'
    })
  })

  it('leaves a one-character label alone', () => {
    expect(citationFor('I think so.', TOC)).toBeNull()
  })

  it('returns null when nothing matches, or nothing is asked of it', () => {
    expect(citationFor('This book has no such section.', TOC)).toBeNull()
    expect(citationFor('', TOC)).toBeNull()
    expect(citationFor(null, TOC)).toBeNull()
    expect(citationFor('anything', [])).toBeNull()
  })

  it('reads through a label’s own line breaks', () => {
    const toc = [{ label: 'The  Fall', href: 'fall.xhtml' }]
    expect(citationFor('see the fall for more', toc)?.href).toBe('fall.xhtml')
  })
})

describe('nextRequestId', () => {
  it('is unique, and short enough for the service to accept', () => {
    const ids = new Set(Array.from({ length: 50 }, () => nextRequestId()))
    expect(ids.size).toBe(50)
    for (const id of ids) expect(id.length).toBeLessThan(64)
  })
})

describe('the book budget', () => {
  const figures = (over: Partial<ModelFigures> = {}): ModelFigures => ({
    contextWindow: 1_000_000,
    inputPerMTok: 5,
    outputPerMTok: 10,
    cachedInputPerMTok: 0.1,
    source: 'catalog',
    catalogFetchedAt: null,
    candidates: [],
    localHint: null,
    overridden: [],
    catalogFailed: false,
    ...over
  })
  const gate = (over: Partial<Parameters<typeof gateBookSend>[0]> = {}) =>
    gateBookSend({
      figures: figures(),
      budget: EMPTY_BOOK_BUDGET,
      promptTokens: 110_000,
      selectionTokens: 100_000,
      isFirstOfStretch: true,
      thresholdUsd: 0.1,
      ...over
    })

  it('asks over the threshold, suggesting 1.5 for first 0.56 / follow-up 0.07', () => {
    // 110k prompt tokens at $5 + 1000 out at $10 = 0.56; follow-up 100k cached at 0.1 + 10k at 5 + out = 0.07
    expect(gate()).toEqual({
      kind: 'approve',
      firstUsd: expect.closeTo(0.56, 9),
      perFollowUpUsd: expect.closeTo(0.07, 9),
      suggestedBudget: 1.5
    })
  })

  it('sends a cheap first send free, and never a second free one (AC16)', () => {
    const cheap = {
      figures: figures({ outputPerMTok: 1 }),
      promptTokens: 1000,
      selectionTokens: 900,
      thresholdUsd: DEFAULT_THRESHOLD_USD
    }
    expect(gate(cheap)).toEqual({ kind: 'send' })
    const armed = armFreeSend(EMPTY_BOOK_BUDGET, DEFAULT_THRESHOLD_USD)
    expect(armed).toEqual({ spent: 0, budget: 0.1, estimated: false, freeSendUsed: true })
    // A second stretch's first send costing more than threshold - spent asks.
    expect(gate({ ...cheap, budget: { ...armed, spent: 0.098 } }).kind).toBe('approve')
    // A used free send with no budget never re-arms.
    expect(gate({ ...cheap, budget: { ...EMPTY_BOOK_BUDGET, freeSendUsed: true } }).kind).toBe(
      'approve'
    )
  })

  it('compares the unrounded estimate to the threshold: exactly $0.10 sends, just over asks', () => {
    // Free output and a fully-cached selection: first = P / 1e6, follow-up = 0, so the estimate is P / 1e6.
    const free = figures({ inputPerMTok: 1, outputPerMTok: 0, cachedInputPerMTok: 0 })
    const at = (p: number) =>
      gate({
        figures: free,
        promptTokens: p,
        selectionTokens: p,
        thresholdUsd: DEFAULT_THRESHOLD_USD
      })
    expect(at(100_000)).toEqual({ kind: 'send' })
    expect(at(100_001).kind).toBe('approve')
  })

  it('asks again past the budget with budget plus the follow-up increment', () => {
    const budget = { spent: 1.45, budget: 1.5, estimated: false, freeSendUsed: true }
    const g = gate({ budget, isFirstOfStretch: false })
    const per = 0.07
    expect(g).toMatchObject({ kind: 'approve', suggestedBudget: 1.5 + suggestBudgetUsd(0, per) })
    // Where the budget is not on a $0.25 step, the increment is what wins: 1.51 + 0.75, not
    // spent-plus-send rounded (1.45 + 0.07 + 0.70 → 2.25). The case above cannot tell them apart.
    expect(gate({ budget: { ...budget, budget: 1.51 }, isFirstOfStretch: false })).toMatchObject({
      kind: 'approve',
      suggestedBudget: expect.closeTo(2.26, 9)
    })
    expect(gate({ budget: { ...budget, spent: 1.0 }, isFirstOfStretch: false })).toEqual({
      kind: 'send'
    })
  })

  it('suggests a budget that covers the send it quotes, in one dialog', () => {
    // 800k-token selection: first ~4.015, follow-up ~0.095, after the free send (budget 0.1, spent 0.05).
    const budget = { spent: 0.05, budget: 0.1, estimated: false, freeSendUsed: true }
    const g = gate({ budget, promptTokens: 801_000, selectionTokens: 800_000 })
    expect(g).toMatchObject({ kind: 'approve', suggestedBudget: 5.25 })
    if (g.kind === 'approve') expect(g.suggestedBudget).toBeGreaterThanOrEqual(0.05 + g.firstUsd)
  })

  it('suggests past an overspend, never below spent plus the send', () => {
    const budget = { spent: 3, budget: 1, estimated: false, freeSendUsed: true }
    const g = gate({ budget, isFirstOfStretch: false })
    expect(g).toMatchObject({ kind: 'approve', suggestedBudget: 4 })
  })

  it('clamps a selection larger than the prompt, so it cannot price negative', () => {
    // Unclamped, the "other" tokens go negative and the follow-up prices below zero.
    expect(gate({ promptTokens: 110_000, selectionTokens: 200_000 }).kind).toBe('approve')
  })

  it('does not treat free input with a priced output as local', () => {
    const budget = { spent: 9, budget: 1, estimated: false, freeSendUsed: true }
    expect(gate({ figures: figures({ inputPerMTok: 0, outputPerMTok: 10 }), budget }).kind).toBe(
      'approve'
    )
  })

  it('never asks for a local model, even past the budget', () => {
    const budget = { spent: 9, budget: 1, estimated: false, freeSendUsed: true }
    expect(gate({ figures: figures({ inputPerMTok: 0, outputPerMTok: 0 }), budget })).toEqual({
      kind: 'send'
    })
  })

  it('reports no figures when the window is unknown', () => {
    expect(gate({ figures: figures({ contextWindow: null }) })).toEqual({ kind: 'no-figures' })
  })

  it('reports too-large with how far over', () => {
    const g = gate({ figures: figures({ contextWindow: 100_000 }) })
    expect(g.kind).toBe('too-large')
    expect(g).toMatchObject({ overBy: Math.ceil(110_000 * 1.1 + 4096 - 100_000) })
  })

  it('approveBudget consumes the free send', () => {
    expect(approveBudget(EMPTY_BOOK_BUDGET, 1.5)).toEqual({
      spent: 0,
      budget: 1.5,
      estimated: false,
      freeSendUsed: true
    })
  })

  describe('chargeBookRequest (AC15)', () => {
    const base = { spent: 0.2, budget: 1, estimated: false, freeSendUsed: true }
    it('charges reported usage exactly', () => {
      const out = chargeBookRequest(base, {
        figures: figures(),
        usage: { promptTokens: 100_000, completionTokens: 500, cachedTokens: 0 },
        accepted: true,
        estimatedPromptUsd: 9,
        streamedChars: 9999
      })
      expect(out.spent).toBeCloseTo(0.2 + 0.505, 9)
      expect(out.estimated).toBe(false)
    })
    it('estimates when accepted with no usage, and marks it', () => {
      const out = chargeBookRequest(base, {
        figures: figures(),
        usage: null,
        accepted: true,
        estimatedPromptUsd: 0.5,
        streamedChars: 401
      })
      // 101 tokens at $10/MTok
      expect(out.spent).toBeCloseTo(0.2 + 0.5 + 0.00101, 9)
      expect(out.estimated).toBe(true)
    })
    it('charges nothing when the request was not accepted', () => {
      expect(
        chargeBookRequest(base, {
          figures: figures(),
          usage: null,
          accepted: false,
          estimatedPromptUsd: 0.5,
          streamedChars: 400
        })
      ).toEqual(base)
    })
  })
})
