# Phone book rung, slice 3b — the book rung on the ask route — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `POST /api/ai/ask` accepts `rung: "book"`: the Mac rebuilds the phone's chosen chapters from the book's own file, gates the send with `admitBookSend`, reports `disclosure.book`, a `gate` event, `done: gated` or a streamed answer with `done.usage`, and the contract moves in the same slice.

**Architecture:**

- The parser in `services/api/ask.ts` learns the `book` member and `turns`.
- A new pure module, `services/api/ask-book.ts`, rebuilds the rows and the frozen book block from `readBookSections` output, and builds the book rung's payloads. It is kept out of `shape.ts` because that file's import list is pinned (AC16).
- `runAsk` gains a book branch: assemble, gate, disclose, then stream or stop. It uses `shared/ask/` only, never its own arithmetic.
- `services/ai.ts`'s `AskSink` learns `accepted` and `usage`, so the relay can price what it streamed.
- `api/rest.ts`'s `handleAsk` reads the book before taking a relay slot.
- Two load fixes carried from 3a: the sidecar gives `book_sections` its own lane, and `book-sections.ts` shares one in-flight read per file.

**Tech Stack:** Electron 45 main (TypeScript strict), vitest through `npm test` (Electron-as-Node), Python 3.12 sidecar (one lane line), pytest from `sidecar/.venv`.

**Spec:** `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md` (P3, P4, P6; AC3–AC8 for this slice). The parent spec is `docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` (D4 frozen block, D6 gate and cap, D7 budget, D8 disclosure, D9 one copy of the rules). Read before touching code:

- `docs/rest-api.md`, the whole `POST /api/ai/ask` section and the Errors table;
- `docs/invariants/nas-and-catalog.md`, offline mode;
- `docs/data-contracts.md`, the sidecar method table;
- `docs/superpowers/specs/2026-10-13-phone-ask-design.md` D3, the relay: the Mac assembles and holds nothing between requests.

## Global Constraints

- The money rules run from `shared/ask/` only: `admitBookSend`, `approveBudget`, `bookPromptUsd`, `chargeBookRequest` (`book-budget.ts`); `firstSendUsd`, `followUpUsd`, `canPrice`, `costsNothing`, `promptTokensOf` (`book-cost.ts`); `buildChapterRows`, `buildBookBlock` (`book-chapters.ts`). No new arithmetic in `electron/main`.
- `turns`: at most **200,000 characters** across every question and answer. Past that the request is a **400 `bad request`**.
- The passage and pointer rungs keep their **200,000-character** section-text cap (parent AC13, design AC7).
- The book-rung cap is parent D6: `bookCharCap(contextWindow)` = `contextWindow × 4.4` characters, from figures resolved on the Mac. It is already enforced in `ai.ask` when `request.book === true`. The relay must pass `book: true`.
- **Figures are read with `ai.getModelFiguresSync()`**: overrides plus the cached catalog. The ask route never fetches the catalog.
- **A gate other than `send` calls no model.** Neither does `mode: "preview"` on the book rung.
- The Mac holds nothing between requests. The budget comes from the phone and goes back to it.
- The contract is additive and `apiVersion` stays 1. An old phone never sends `rung: "book"`, so it never sees `gate`, `gated`, `disclosure.book` or `done.usage`. The existing goldens stay byte-identical.
- The same slice changes `docs/rest-api.md`, the goldens in `electron/main/services/api/shape.test.ts` and `scripts/api-smoke.sh`.
- Business logic lives in `electron/main/services/`; `rest.ts` only wires (invariant 8). After the 200 a failure is an `error` frame, never a 500 (invariant 12).
- Every new test is proven able to fail. Run a scripted single-point break that only that test catches. Restore by rewriting the saved original file, never by `git checkout`.
- Mac pre-push: `npm run typecheck`, `npm run lint`, `npx prettier --check` on touched files, and the full `npm test` (never `npx vitest`). Sidecar: `cd sidecar && .venv/bin/pytest -q`. Baselines from 3a: `npm test` 183 files and 3821 passed; sidecar 574 passed, 35 skipped.
- Prettier's `^<` count on a touched doc must not rise. Markdown prose is not hard-wrapped.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rulings (my calls, made while planning; Task 8 records the ones that amend the spec)

- **R1, the lane: `book_sections` gets its own single-thread sidecar lane, `TEXT_POOL`.**
  - Why: the shared pool's four threads carry hydration, conversion, covers and up to two reflow passes (`MAX_CONCURRENT_PASSES = 2`), each lasting minutes. Its queue is FIFO and unbounded, so a phone's first read can wait behind a bulk refresh past its 60 s timeout.
  - A read is short and CPU-light, so one thread is enough.
  - This reverses the design's _Left to the builder_ note ("the ordinary lane is enough"). That note predates the measured reflow cap.
  - Precedent: `tts_synthesize`'s lane.
- **R2, de-duplication: `readBookSections` keeps one in-flight promise per `path + mtimeMs + size`.**
  - A second caller for the same unchanged file awaits the first call.
  - The entry is removed when that call settles, whether it resolved or rejected.
  - A rejection reaches every waiter, so each answers 500. That is acceptable: the next request retries.
  - The real race this closes: the phone opens the picker (the chapters route) and previews at once.
- **R3, the frozen position: `book.at: { href: string | null, fraction: number | null }`.**
  - It is optional and defaults to both `null`.
  - The phone sends its stretch-first values and repeats them unchanged on every follow-up. 3c owns that.
  - The Mac builds the block's `positionLine` from `book.at`, never from the top-level `fraction`. `currentSection` comes from `at.href`: strip any `#fragment`, then look it up in the spine; no match is `null`.
  - Why: `buildBookBlock` reads the reader's place, and parent D4 requires the system message to stay byte-identical across a stretch (AC5). The design's P3 example omits this; without it every follow-up would re-price the cache miss.
- **R4, the gate event on every book-rung request.**
  - On the book rung, `gate` follows `disclosure` on every request, a `send` gate included.
  - It carries `budget`: the `BookBudget` after `approveBudget` (when `approvedBudgetUsd` is set) and `admitBookSend`.
  - In `mode: "ask"` the phone adopts `gate.budget` before charging `done.usage` on top. A preview's `gate.budget` is information only.
  - Why: `admitBookSend` arms the free send (budget = threshold, `freeSendUsed: true`). The phone holds the budget, so it has to learn that, or its next request re-arms unasked spending (parent AC16).
  - This amends P3, which emits `gate` only when the gate is not `send`.
- **R5, `error` carries `usage` on the book rung.**
  - `usage` is `null` when the provider never accepted the request; otherwise it is `chargeBookRequest`'s estimate, `{ costUsd, estimated: true }`.
  - The phone charges each stream exactly once: from `done.usage`, from `error.usage`, or from `disclosure.book.estimateUsd` when it stopped the stream itself (P4).
  - This amends P4, which is silent on a failure after the 200.
- **R6, preview:**
  - A book-rung preview with no question assembles with the Mac picker's placeholder question, so the phone's footer prices what the Mac's prices.
  - The placeholder moves from `ReaderAsk.tsx`'s private `QUESTION_PLACEHOLDER` to `shared/ask/book-chapters.ts` as `BOOK_QUESTION_PLACEHOLDER = 'the question you type'`. It is a pure move with one import changed in `src`.
  - A preview ends with `done: stop`, never `gated`: it is not a send.
- **R7, `disclosure.book`:**
  - `chapters` is `block.chapterCount`; `tokens` is `block.tokens`, the selection, as D8's line counts it.
  - `estimateUsd` is the gate's own quote for this send: `firstSendUsd(f, promptTokens)` on the stretch's first send, `followUpUsd(f, block.tokens, promptTokens − block.tokens)` after it; `0` when `costsNothing(f)`; `null` when `!canPrice(f)`.
  - "First of stretch" means `turns` is empty.
- **R8, `done.usage`:** `chargeBookRequest(EMPTY_BOOK_BUDGET, { figures, usage, accepted, estimatedPromptUsd: bookPromptUsd(f, promptTokens, block.tokens, isFirst), streamedChars })`, reported as `{ costUsd: spent, estimated }`. `reservedUsd` is `0`, because one book request is in flight at a time (P4).
- **R9, validation (every refusal is a 400 `bad request` unless noted):**
  - `book` is required when `rung` is `"book"`.
  - `book.chapters` is a non-empty array of at most 10,000 strings, each at most 32 characters.
  - `book.budget` is required, with all four members: `spent` and `budget` finite and ≥ 0, `estimated` and `freeSendUsed` booleans. There is no default; a missing budget would re-arm the free send.
  - `approvedBudgetUsd` is `null`, absent, or a finite number from 0 to 10,000.
  - `turns` is an array of `{ question: string, answer: string }` and is ignored off the book rung.
  - `rung: "book"` with `mode: "probe"` is refused.
  - A chapter key the rebuilt rows do not hold is refused after the read.
- **R10, the route's order on the book rung:**
  1. 400 for the body.
  2. 404 for an unknown book.
  3. 503 `ai unavailable`.
  4. **503 `library offline`** through `sendUnavailable`.
  5. `readBookSections`: `no-text` → 404 `no text`; a rejection → 500 through the router's catch.
  6. 400 for an unknown chapter key.
  7. 503 `busy` for the slot.
  8. 200 and the stream.

  The hang-up controller is attached **before** the read. A phone that hung up during a slow first read takes no slot and calls no model.

## Review Focus

1. **A follow-up sent after the reader turned pages** must carry a byte-identical system message. The top-level `fraction` and `section.label` change; `book.at` does not (R3). (Test in Task 5.)
2. **A book-rung request with no `book.budget`, or a negative `spent`,** must be a 400. It must never be treated as an empty budget, which would grant a second free send. (Test in Task 4.)
3. **The book's file changed between the picker and the ask** (a re-import, or a reflow re-run): the Mac re-reads it. A chapter key that no longer exists is a 400, never a send of other text under the old key. (Test in Task 6.)
4. **The phone hangs up while an uncached book is still being read:** no slot is taken, no model is called and nothing is written. (Test in Task 6.)
5. **`turns` at exactly 200,000 characters passes; at 200,001 it is a 400.** The passage rung's 200,000-character section cap is unchanged. (Test in Task 4.)

## Pre-flight (before Task 1, one check)

These tests pin what this slice touches. Run `npm test -- electron/main/services/api/shape.test.ts electron/main/api/rest.ask.test.ts electron/main/services/api/ask.test.ts` and confirm the baseline passes. Then confirm by reading:

- `shape.test.ts` `the read path does not touch the NAS (AC16)` pins `shape.ts`'s two import lines. New builders go in `ask-book.ts`; `shape.ts` gains only type literals (`'gated'` and `'book'`).
- `shape.test.ts:699` asserts the exact key set of `ask-disclosure`. On the other rungs `book` must be **absent**, not `null`.
- The `rest-api.md` cases (route names, refusal words, every golden byte-identical) will demand the doc rows Task 7 adds.
- `rest.ask.test.ts` and `ask.test.ts` mock `AskSink` with `sink.done(reason)`. Task 3 makes the second argument required, so typecheck will point at each call.

---

### Task 1: `book_sections` on its own sidecar lane (R1)

**Files:**

- Modify: `sidecar/main.py` (add `TEXT_POOL = ThreadPoolExecutor(max_workers=1)` and `TEXT_LANE = frozenset({"book_sections"})`; route them in `lane_for`; update the pools comment from "Three pools" to four, and the `book_sections` registration comment)
- Test: `sidecar/tests/test_tts_lane.py` (extend; its saturation pattern is the one to copy)
- Modify: `docs/data-contracts.md` (the `book_sections` row says it runs on its own lane)

**Interfaces:** Produces `main.TEXT_POOL` and `main.TEXT_LANE`.

- [ ] **Step 1: Write the failing tests.**
  - `test_book_sections_runs_on_its_own_lane`: `main.lane_for({"method": "book_sections"}) is main.TEXT_POOL`.
  - `test_book_sections_answers_while_the_shared_pool_is_saturated`: fill `POOL` with four blocking tasks, as `test_synthesis_is_answered_while_the_shared_pool_is_saturated` does, then dispatch a `book_sections` request for a built EPUB and assert its reply arrives within 5 s. Release the blockers in `finally`.
- [ ] **Step 2: Run them and expect failure.** Run `cd sidecar && .venv/bin/pytest -q tests/test_tts_lane.py`. Expected: FAIL with `AttributeError: TEXT_POOL`.
- [ ] **Step 3: Implement** the pool, the lane set and the `lane_for` branch.
- [ ] **Step 4: Run the full sidecar suite.** Expected: 576 passed and 35 skipped.
- [ ] **Step 5: Prove each test can fail.**
  - Bind `TEXT_POOL = POOL` (the lane exists, but shares the threads): only the saturation test fails.
  - Leave `TEXT_POOL` its own executor, but drop `book_sections` from `TEXT_LANE`: the lane test fails (and the saturation test with it; that is the one accepted double, because the routing is what both pin).
  - Restore by rewriting the saved file.
- [ ] **Step 6: Commit.** Run `git add sidecar/main.py sidecar/tests/test_tts_lane.py docs/data-contracts.md`, then `git commit -m "fix(sidecar): book_sections reads on its own lane so a reflow cannot time it out"`.

---

### Task 2: One in-flight read per file (R2)

**Files:**

- Modify: `electron/main/services/book-sections.ts`
- Test: `electron/main/services/book-sections.test.ts`

**Interfaces:** `readBookSections(bookId)` keeps its signature. Add `const inFlight = new Map<string, Promise<BookSections | { error: string }>>()`, keyed `` `${path}\0${mtimeMs}\0${size}` ``. `resetBookSectionsCacheForTests` clears it as well.

- [ ] **Step 1: Write the failing tests.**
  - `two concurrent reads of an uncached book ask the sidecar once`: hold the mocked `call` on a deferred, start two `readBookSections('b1')`, resolve the deferred, and assert both are `{ ok: true }` and `call` was made once.
  - `a rejected read reaches both waiters and is not remembered`: both promises reject, and a third read calls again (`call` twice).
  - `a read after the file changed does not join the earlier read`: start a read, rewrite the file and `utimes` it forward, start a second read, and assert `call` was made twice.
- [ ] **Step 2: Run the tests and expect failure.** Run `npm test -- electron/main/services/book-sections.test.ts`. Expected: the first case sees `call` twice.
- [ ] **Step 3: Implement.** After the cache miss, join or create the in-flight promise. Delete the entry in a `finally` on that promise. Cache and refusal handling stay as they are.
- [ ] **Step 4: Run `npm test`.**
- [ ] **Step 5: Prove each test can fail.**
  - Skip the join: case 1 fails.
  - Drop the `finally` delete: case 2 fails.
  - Key the map by path alone: case 3 fails.
- [ ] **Step 6: Commit.** Run `git commit -m "fix(api): concurrent reads of one book share a single sidecar call"`.

---

### Task 3: The relay's sink learns `accepted` and `usage`

**Files:**

- Modify: `electron/main/services/ai.ts` (`AskSink`, `done()`, `fail()`, and the comment above `done()` that says the sink "keeps its two-argument shape")
- Test: `electron/main/services/ai.test.ts` (the file that already drives `ask` with a stub fetch; find it with `grep -ln "sink" electron/main/services/ai*.test.ts`)
- Modify: the existing sink mocks in `electron/main/services/api/ask.test.ts` and `electron/main/api/rest.ask.test.ts`, so they pass the new argument

**Interfaces:**

```ts
export interface AskEnd {
  accepted: boolean
  usage: AiUsage | null
}
export interface AskSink {
  chunk(delta: string): void
  done(reason: AskDoneReason, end: AskEnd): void
  error(message: string, end: Pick<AskEnd, 'accepted'>): void
}
```

`usage` stays `null` unless `request.book === true`; the rule at `ai.ts:623` is unchanged.

- [ ] **Step 1: Write the failing tests.**
  - `a sink sees usage on a book request`: the stub stream ends with a usage chunk; with `{ book: true }`, `sink.done` receives `('stop', { accepted: true, usage: { promptTokens, completionTokens, cachedTokens } })`.
  - `a sink sees null usage off a book request`: the same stream without `book`; `usage` is `null`.
  - `a sink's error says whether the provider accepted`: the stub answers 401, and `sink.error` receives `{ accepted: false }`.
- [ ] **Step 2: Run the tests and expect failure.** Run `npm test -- <that file>`.
- [ ] **Step 3: Implement.** Pass `{ accepted, usage }` and `{ accepted }` through `deliver`. Update the two mocks.
- [ ] **Step 4: Run `npm run typecheck && npm test`.** Expected: the same counts plus 3.
- [ ] **Step 5: Prove each test can fail.**
  - Pass `usage: null` always.
  - Drop the `book` guard so usage reaches every request.
  - Hard-code `accepted: true` in `fail`.
- [ ] **Step 6: Commit.** Run `git commit -m "feat(ai): the relay's sink hears whether a request was accepted and what it used"`.

---

### Task 4: The request: `rung: "book"`, `book` and `turns` (R3, R6, R9)

**Files:**

- Modify: `electron/main/services/api/ask.ts` (`parseAskRequest`, `AskWireRequest`; drop the `WireRung` exclusion)
- Modify: `shared/ask/book-chapters.ts` (export `BOOK_QUESTION_PLACEHOLDER`, R6)
- Modify: `src/components/reader/ReaderAsk.tsx` (import the constant and delete the local one; there is no behavior change)
- Test: `electron/main/services/api/ask.test.ts`

**Interfaces:**

```ts
export const ASK_TURNS_MAX_CHARS = 200_000
export interface AskWireBook {
  chapters: string[]
  budget: BookBudget
  approvedBudgetUsd: number | null
  at: { href: string | null; fraction: number | null }
}
export interface AskWireRequest {
  /* existing members, with */ rung: AskRung
  book: AskWireBook | null // non-null exactly when rung === 'book'
  turns: { question: string; answer: string }[] // [] off the book rung
}
```

- [ ] **Step 1: Write the failing tests** in a new `describe('the book rung request')`:
  - A full book body parses, with `at` defaulting to `{ href: null, fraction: null }`.
  - `rung: "book"` without `book` is refused.
  - Each of these is refused (Review Focus 2):
    - no `budget`;
    - `budget.spent: -0.01`;
    - `budget.estimated: "no"`;
    - `freeSendUsed` missing.
  - `chapters: []` is refused, and so is a 33-character key.
  - `approvedBudgetUsd: -1` is refused, and so is `"1"`.
  - `mode: "probe"` with `rung: "book"` is refused.
  - `mode: "preview"` with `rung: "book"` and no question parses.
  - `turns` whose questions and answers total 200,000 characters parse; 200,001 is refused (Review Focus 5).
  - On the passage rung, `turns` is ignored and parses as `[]`, and section text of 200,001 characters is still refused (AC7).
  - A turn missing `answer` is refused.
- [ ] **Step 2: Run the tests and expect failure.** Run `npm test -- electron/main/services/api/ask.test.ts`.
- [ ] **Step 3: Implement** the validation to R9's numbers. A pointer or passage request answers `book: null, turns: []`. Make the placeholder move.
- [ ] **Step 4: Run `npm run typecheck && npm test`.**
- [ ] **Step 5: Prove each case can fail.** Script one break per check, for example:
  - drop the `spent >= 0` test;
  - use `<` instead of `<=` on the turns cap;
  - accept `probe` on the book rung;
  - default a missing budget to `EMPTY_BOOK_BUDGET`.
- [ ] **Step 6: Commit.** Run `git add` on the four files by name, then `git commit -m "feat(api): the ask route parses the book rung's chapters, budget and turns"`.

---

### Task 5: The book branch of `runAsk`, and its payloads (R3–R8)

**Files:**

- Create: `electron/main/services/api/ask-book.ts`
- Test: `electron/main/services/api/ask-book.test.ts`
- Modify: `electron/main/services/api/ask.ts` (`runAsk`, `AskEventName` gains `'gate'`)
- Modify: `electron/main/services/api/shape.ts` (type literals only: `AskDoneData.reason` gains `'gated'` and `AskDisclosureData.rung` gains `'book'`; **no import changes**)
- Test: `electron/main/services/api/ask.test.ts`

**Interfaces:**

```ts
// ask-book.ts — pure; imports shared/ask modules, shape.ts types and the BookSections type
export function rowsAndTexts(s: BookSections): {
  rows: ChapterRow[]
  texts: string[]
  sectionIndexOf(href: string): number | null
}
export function prepareBookBlock(
  s: BookSections,
  book: AskWireBook
): { ok: true; block: BookBlock } | { ok: false } // ok:false = a key the rows do not hold
export interface BookGateData {
  /* BookGate's members, flattened */ kind: BookGate['kind']
  budget: BookBudget
  firstUsd?: number
  perFollowUpUsd?: number
  suggestedBudget?: number
  minimumBudget?: number
  overBy?: number
}
export function askGatePayload(gate: BookGate, budget: BookBudget): BookGateData
export function askBookDisclosurePayload(
  base: AskDisclosureData,
  book: { chapters: number; tokens: number; estimateUsd: number | null }
): AskDisclosureData & { book: { chapters: number; tokens: number; estimateUsd: number | null } }
export interface BookUsage {
  costUsd: number
  estimated: boolean
}
export function askBookDonePayload(
  reason: AskDoneData['reason'],
  usage: BookUsage | null
): AskDoneData & { usage?: BookUsage } // `usage` absent when null (a gated or previewed request)
export function askBookErrorPayload(
  message: string,
  usage: BookUsage | null
): AskErrorData & { usage: BookUsage | null }
```

`chaptersPayload` in `chapters.ts` switches to `rowsAndTexts`, so the picker and the send cannot disagree on a row. Its existing tests must still pass unchanged.

`RunAskInput` gains `bookSections?: BookSections`, required when `request.rung === 'book'`; `runAsk` throws without it, which is a caller bug. The branch, in order:

1. `prepareBookBlock`, which `rest.ts` has already validated.
2. `buildAskMessages({ mode: 'ask', rung: 'book', question: question ?? BOOK_QUESTION_PLACEHOLDER, book: block, history })`. `history` is the turns as alternating user and assistant `ChatMessage`s.
3. `promptTokensOf`, then the figures from `ai.getModelFiguresSync()` and the threshold from `ai.resolveBookThreshold()`.
4. `approveBudget` when the request approved an amount, then `admitBookSend` with `reservedUsd: 0`.
5. Emit `disclosure` (R7), then `gate` (R4).
6. A preview emits `done: stop`. A gate other than `send` emits `done: gated`.
7. Otherwise call `ai.ask({ …, book: true })` with a sink that counts streamed characters, then emit `done` with R8's usage, or `error` with R5's.

- [ ] **Step 1: Write the failing tests.**
  - `ask-book.test.ts`:
    - `prepareBookBlock` rejects an unknown key.
    - It builds the same `text` as `assembleBookText` over the rows.
    - `at.href` with a `#fragment` resolves its section.
    - An `at.href` not in the spine gives `positionLine` "The reader is about N% through the book." with no chapter.
    - `askBookDonePayload('gated', null)` has no `usage` key.
  - `ask.test.ts`, under `describe('the book rung')`, with `../ai` mocked as the file already does and fixed figures (window 128,000, $2.50 / $10 / $1.25):
    - AC3: with an empty budget and a selection priced over the $0.10 threshold, the events are exactly `disclosure`, `gate` (`kind: 'approve'`, `minimumBudget > 0`, `budget` unchanged) and `done` (`reason: 'gated'`), and `ai.ask` is never called. The same holds for `too-large` (a window of 8,000) and for `no-figures` (`contextWindow: null`).
    - AC4: the same request with `approvedBudgetUsd` equal to the previous `minimumBudget` streams. Its `gate.budget.budget` equals the approved amount, `ai.ask` receives `book: true`, and the deltas arrive. With `minimumBudget − 0.01` it is gated again.
    - R4: a cheap first send under the threshold gets `gate.kind: 'send'` and `gate.budget` = `{ budget: 0.1, freeSendUsed: true }`.
    - AC5 and Review Focus 1: two requests with the same chapters and the same `book.at`, where the second has a different top-level `fraction` and `section.label` and carries one turn, produce byte-identical system messages (`messages[0].content`). The second carries the turn as `messages[1]`/`messages[2]`.
    - AC6: a sink `done('stop', { accepted: true, usage })` emits `done.usage = { costUsd: usageUsd(f, usage), estimated: false }`. `usage: null` with 400 streamed characters emits `{ costUsd: bookPromptUsd(...) + 100 × 10 / 1e6, estimated: true }`.
    - R5: `error(msg, { accepted: false })` emits `usage: null`; with `accepted: true` it emits an estimated cost.
    - R7: `disclosure.book` is `{ chapters, tokens: block.tokens, estimateUsd: firstSendUsd(f, promptTokens) }` on a first send and `followUpUsd(...)` with one turn. `disclosure.text` contains `N chapters (~` and `disclosure.rung === 'book'`.
    - R6: a preview with no question emits `disclosure`, `gate` and `done: stop`, never calls the model, and its `estimateUsd` matches a prompt assembled with `BOOK_QUESTION_PLACEHOLDER`.
    - The passage rung's `disclosure` key set is unchanged (no `book` key).
- [ ] **Step 2: Run the tests and expect failure.**
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run `npm run typecheck && npm test`.**
- [ ] **Step 5: Prove each case can fail.** Script one break per case, for example:
  - read `positionLine` from the top-level `fraction`;
  - skip `approveBudget`;
  - emit `gate` only when not `send`;
  - pass `book: false`;
  - charge `usage` when none came;
  - use `firstSendUsd` on a follow-up;
  - add `book: null` on the passage rung.

  Narrow any break that trips two cases.

- [ ] **Step 6: Commit.** Run `git commit -m "feat(api): the relay gates, discloses and charges the book rung"`.

---

### Task 6: The route reads the book before the slot (R10)

**Files:**

- Modify: `electron/main/api/rest.ts` (`handleAsk`)
- Test: `electron/main/api/rest.ask.test.ts` (mock `../services/sidecar` and `nas-manager.isOnline` the way `rest.chapters.test.ts` does)

**Interfaces:** Consumes `readBookSections` (as amended by Task 2), `prepareBookBlock` (Task 5) and `sendUnavailable` (already in `rest.ts`). `handleAsk` passes `bookSections` to `runAsk` on the book rung.

- [ ] **Step 1: Write the failing tests.**
  - `a book-rung ask on an EPUB book streams disclosure, gate, done`.
  - `offline answers 503 library offline, and the sidecar is never asked`.
  - `a book with no text answers 404 no text`.
  - `a sidecar rejection answers 500 internal before any stream`.
  - `an unknown chapter key answers 400 and takes no slot`. Hold `MAX_RELAY_ASKS` slots open with two hung asks, then send the bad key and expect a 400, not a 503 `busy`.
  - `a chapter key from before the file changed answers 400` (Review Focus 3): rewrite the EPUB with one chapter fewer and `utimes` it forward. The old last key is refused.
  - `a phone that hangs up during the read takes no slot and calls no model` (Review Focus 4): hold the sidecar `call` on a deferred, destroy the client socket, resolve the deferred, and assert that `ai.ask` was never called and that a following ask still gets a slot.
  - `the passage rung never reads the book`: `call` is never made.
- [ ] **Step 2: Run the tests and expect failure.** Run `npm test -- electron/main/api/rest.ask.test.ts`.
- [ ] **Step 3: Implement** R10's order. Move the `hangup` controller and `res.on('close')` above the read. After the read, `if (hangup.signal.aborted) return` before `acquire()`.
- [ ] **Step 4: Run `npm test`.**
- [ ] **Step 5: Prove each case can fail.**
  - Read before the offline check.
  - Map `no-text` to `notFound`.
  - Acquire the slot before the chapter check.
  - Attach the hang-up after the read.
  - Read on the passage rung.
- [ ] **Step 6: Commit.** Run `git commit -m "feat(api): the ask route reads the book, offline-first, before it takes a relay slot"`.

---

### Task 7: The contract (P6, AC8)

**Files:** `docs/rest-api.md`, `electron/main/services/api/shape.test.ts`, `scripts/api-smoke.sh`

- [ ] **Step 1: Add the goldens.** In `shape.test.ts`, add three entries to `PAYLOADS` from fixed inputs:
  - `'ask-gate'`: an `approve` gate with `budget`;
  - `'ask-disclosure-book'`;
  - `'ask-done-book'`: `reason: 'stop'` with `usage`.

  Add a case asserting that the `ask-done` golden (the old one) still has exactly `['reason']`. Run it: the doc-golden cases fail because the doc lacks the blocks.

- [ ] **Step 2: Update `docs/rest-api.md`'s `POST /api/ai/ask` section.**
  - **Status paragraph:** one sentence saying the book rung landed as slice 3b and is additive.
  - **Request table:** `rung: "book"`, `book.chapters`, `book.budget`, `book.approvedBudgetUsd`, `book.at` (R3, with the sentence that the phone freezes it at the stretch's first send), and `turns` with the 200,000-character cap.
  - **The stream:**
    - On the book rung the order is `disclosure`, `gate`, then either `delta`… and `done`, or `done` alone (`gated`, or `stop` for a preview).
    - The `gate` event's kinds and fields, and its `budget` (R4: adopt it from `ask` mode only).
    - `disclosure.book` (R7).
    - `done.usage` (R8) and `error.usage` (R5).
    - The phone's charge-once rule.
  - **The three `json payload=` golden blocks**, byte-identical to the test's.
  - **Answers:** the book rung's `503 library offline`, `404 no text`, and the 400s from R9.
  - **The book-rung cap:** D6's `contextWindow × 4.4`, beside the passage rung's 200,000.
- [ ] **Step 3: Update `scripts/api-smoke.sh`.** In the ask block, only when `AI_AVAILABLE` and `UPLOAD_ID` are both set: preview `rung: "book"` with the upload's one chapter key (`s0`) and an empty budget. Check:
  - 200;
  - the first event is `disclosure` with `"rung":"book"`;
  - the second is `gate`;
  - the last is `done`;
  - the disclosure has `.book.chapters == 1`.

  Also send a book-rung body with no `budget` and check that it answers 400 `bad request`.

- [ ] **Step 4: Run the full gate.** Run `npm test`, typecheck, lint and `prettier --check` on every touched file, then check that the `^<` count on `rest-api.md` has not risen. Then do the live smoke on an isolated profile:
  1. Launch with `MUSAEUM_USER_DATA` set to a scratch dir. Let the app create its DB, quit, and add `app_config` rows enabling REST on `127.0.0.1:18788` plus a model and endpoint, so `AI_AVAILABLE` is true. The preview never calls the model.
  2. Leave `GOOGLE_BOOKS_API_KEY` unset.
  3. Relaunch from a Python subprocess with `start_new_session=True` and `npm run dev -- -- --inspect=9230`.
  4. Run the smoke script, and stop the app via `app.quit` over the 9230 inspector.

  Expected: every line PASS, including the new ones.

- [ ] **Step 5: Prove each new check can fail.**
  - Change one golden value in the doc: the golden case fails.
  - Rename `gate` to `gates` in the payload builder: the golden and the smoke `gate` check fail.
- [ ] **Step 6: Commit.** Run `git commit -m "docs(api): the book rung's request, gate event, gated reason and usage in the contract"`.

---

### Task 8: Record the slice

**Files:**

- `tasks.md`, the Ask-with-book-text entry;
- `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md`: Status, plus a dated `> **Amended 2026-12-12 (slice 3b):**` block after P3 and after P4;
- the parent spec's Status line.

- [ ] **Step 1: Record the slice.** In `tasks.md` and both Status lines, record that 3b is built, with the branch, the commit range, the final counts and the smoke result; 3c is next.
  - The P3 amendment carries R3 (`book.at`), R4 (`gate` on every book-rung request, with `budget`), R6 (a preview ends `stop`) and R10 (the order).
  - The P4 amendment carries R5 (`error.usage`).
  - The Status line notes that R1 reverses _Left to the builder_'s lane sentence and that R2 settles the de-duplication.
  - Confirm that Prettier's `^<` count on each doc has not risen.
- [ ] **Step 2: Commit.** Run `git commit -m "docs(ask): record phone slice 3b"`.

No CHANGELOG bullet: nothing in 3b is visible until 3c ships, and 3c's PR carries the feature's bullet.
