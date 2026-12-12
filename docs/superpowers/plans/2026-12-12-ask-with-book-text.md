# Ask with the book's own text — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Mac reader's Ask panel can send a chapter selection, up to the whole book, when the model's context window holds it, under a per-panel budget priced from OpenRouter's catalog or manual entry.

**Architecture:** Pure arithmetic and matching live in `shared/ask/` (importable by main and renderer, D9). The main process owns the catalog fetch, the figures resolver, the two new `app_config` keys, and the usage-reporting stream in `ai.ts`. The renderer walks the open book's sections for text, shows the chapter picker and the approval dialog, and keeps the book conversation and its budget in the reader store.

**Tech Stack:** Electron 45 main (TypeScript strict), React 19 + Zustand renderer, vitest through `npm test` (Electron-as-Node), the vendored foliate-js (never edited; types in `src/types/foliate-js.d.ts`).

**Spec:** `docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` (D1–D10, AC1–AC16). Also read `docs/superpowers/specs/2026-09-19-reader-ai-panel-design.md` (the ladder, D3, D5, D8) before Task 5.

## Global Constraints

- Two PRs: **slice 1 = Tasks 1–5** (main process + shared pure modules), **slice 2 = Tasks 6–11** (renderer). Each PR passes `npm run typecheck`, `npm run lint`, `npx prettier --check` on touched sources, and the full `npm test`.
- Business logic in `electron/main/services/`; IPC handlers are one-line wrappers through `handle()` (CLAUDE.md invariant 8). No `any`; shared interfaces in `src/types/`.
- Nothing in `electron/main/` imports `src/lib/ai-providers.ts` (AI-panel D3). No per-vendor code path anywhere; the catalog is one data source with one matcher.
- `MAX_MESSAGE_CHARS = 200_000` stays for every request that is not a book-rung request (AC13).
- Catalog: `https://openrouter.ai/api/v1/models`, unauthenticated, at most once per 24 h, never at launch, never for a loopback endpoint, never from Settings without a press of **Fetch prices**; cached at `join(app.getPath('userData'), 'ai-model-catalog.json')`.
- Defaults pinned by the spec: threshold **$0.10**; assumed output **1,000** tokens per answer; suggested budget = first send + **10** follow-ups rounded **up** to the next **$0.25**; gate `estimate × 1.1 + 4,096 ≤ contextWindow`; book-rung character cap `contextWindow × 4.4`.
- No-spoilers line, verbatim: `The reader is at ‹chapter label›. Don't reveal anything from later chapters unless they ask.`
- Every user-facing PR adds a `CHANGELOG.md` `[Unreleased]` bullet in the app's voice (slice 2 only; slice 1 has no visible change except Settings' figures row, which is slice 2).
- New tests are proven able to fail: for each, a scripted break of the line it guards (Python, parsing vitest `FAIL` lines), each test catching a break no other test catches; restore by rewriting the saved original.
- Markdown prose is not hard-wrapped; prettier's count on any touched doc must not rise.

## Review Focus

1. **A model id with a vendor prefix, a date suffix or dots** (`claude-sonnet-4-5-20250929` against catalog `anthropic/claude-sonnet-4.5`) must match exactly one entry or none — never the wrong sibling (`…-4.5-haiku`). Test in Task 1: `normalizeModelId` and `matchCatalogModel` with the sibling present.
2. **A book in Japanese or Chinese** must not be estimated at a quarter of its real tokens, or the gate and the budget both under-count. Test in Task 2: `estimateTokens('日本語の本')` = 5.
3. **The reader presses Stop mid-answer on a 180k-token send**: spend must rise by the estimated prompt cost, not by zero (spec D7). Test in Task 4 (`accepted: true` on a cancel after 2xx) and Task 8 (the reducer charges it).
4. **A TOC whose entries point into the middle of a section, or two entries into one section** must not produce empty or duplicated chapter text. Test in Task 6: two entries resolving to the same section index merge into the first row; a fragment href resolves to its section.
5. **The catalog file is corrupt or the network is down on first use**: the picker must fall back to manual entry, never throw into the panel. Test in Task 3: a cache file of `not json` yields `{ source: 'none' }` and a failed fetch with no cache yields the same.

---

## Slice 1 — main process and the shared pure modules

### Task 1: Model figures — types, catalog parsing and matching

**Files:**

- Create: `shared/ask/model-figures.ts`
- Create: `src/types/ai-figures.types.ts`
- Test: `shared/ask/model-figures.test.ts`

**Interfaces:**

- Produces (in `src/types/ai-figures.types.ts`, imported as `@shared/ai-figures.types`):
  - `interface ModelFigures { contextWindow: number | null; inputPerMTok: number | null; outputPerMTok: number | null; cachedInputPerMTok: number | null; source: FiguresSource; catalogFetchedAt: number | null; candidates: string[]; localHint: number | null }`
  - `type FiguresSource = 'manual' | 'local' | 'catalog' | 'none'`
  - `interface CatalogEntry { id: string; contextWindow: number | null; inputPerMTok: number | null; outputPerMTok: number | null; cachedInputPerMTok: number | null }`
  - `type ModelOverride = Partial<Pick<ModelFigures, 'contextWindow' | 'inputPerMTok' | 'outputPerMTok' | 'cachedInputPerMTok'>>`
- Produces (in `shared/ask/model-figures.ts`):
  - `parseCatalog(body: unknown): CatalogEntry[]` — reads `data[].id`, `context_length`, `pricing.prompt|completion|input_cache_read` (dollars per token, as strings) and converts to dollars per million tokens; skips malformed rows; never throws.
  - `normalizeModelId(id: string): string`
  - `matchCatalogModel(modelId: string, entries: CatalogEntry[], endpointIsOpenRouter: boolean): { entry: CatalogEntry | null; candidates: string[] }`
  - `resolveFigures(input: { modelId: string; isLocal: boolean; endpointIsOpenRouter: boolean; override: ModelOverride | null; catalog: { entries: CatalogEntry[]; fetchedAt: number } | null; localHint: number | null }): ModelFigures`

- [ ] **Step 1: Write the failing tests** in `shared/ask/model-figures.test.ts`:

```ts
it('parses per-token dollar strings into per-million figures', () => {
  const [e] = parseCatalog({
    data: [
      {
        id: 'openai/gpt-5',
        context_length: 400000,
        pricing: { prompt: '0.00000125', completion: '0.00001', input_cache_read: '0.000000125' }
      }
    ]
  })
  expect(e).toEqual({
    id: 'openai/gpt-5',
    contextWindow: 400000,
    inputPerMTok: 1.25,
    outputPerMTok: 10,
    cachedInputPerMTok: 0.125
  })
})
it('skips malformed rows and never throws', () => {
  expect(parseCatalog('nope')).toEqual([])
  expect(parseCatalog({ data: [{ id: 3 }, null, { id: 'x/y' }] })).toEqual([
    {
      id: 'x/y',
      contextWindow: null,
      inputPerMTok: null,
      outputPerMTok: null,
      cachedInputPerMTok: null
    }
  ])
})
it('normalizes prefix, case, dots and a trailing date', () => {
  expect(normalizeModelId('anthropic/Claude-Sonnet-4.5')).toBe('claude-sonnet-4-5')
  expect(normalizeModelId('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5')
  expect(normalizeModelId('gpt-4o-2024-08-06')).toBe('gpt-4o')
})
it('matches exactly one entry, ignoring a sibling with a longer name', () => {
  const entries = [cat('anthropic/claude-sonnet-4.5'), cat('anthropic/claude-sonnet-4.5-haiku')]
  expect(matchCatalogModel('claude-sonnet-4-5-20250929', entries, false).entry?.id).toBe(
    'anthropic/claude-sonnet-4.5'
  )
})
it('refuses to guess between several matches and lists them', () => {
  const r = matchCatalogModel('gpt-5', [cat('openai/gpt-5'), cat('azure/gpt-5')], false)
  expect(r).toEqual({ entry: null, candidates: ['openai/gpt-5', 'azure/gpt-5'] })
})
it('uses the id verbatim on OpenRouter', () => {
  expect(
    matchCatalogModel('openai/gpt-5', [cat('openai/gpt-5'), cat('azure/gpt-5')], true).entry?.id
  ).toBe('openai/gpt-5')
})
it('lets a manual override win over the catalog, field by field', () => {
  /* override.contextWindow=200000 over catalog 400000; input price still the catalog's; source 'manual' */
})
it('prices a local endpoint at zero and takes its window only from the override', () => {
  expect(resolveFigures({ ...local, override: null, localHint: 131072 })).toMatchObject({
    contextWindow: null,
    inputPerMTok: 0,
    outputPerMTok: 0,
    cachedInputPerMTok: 0,
    source: 'local',
    localHint: 131072
  })
})
it('falls to none when nothing matches', () => {
  /* source 'none', all null, candidates [] */
})
```

(`cat(id)` is a local helper building a `CatalogEntry` with fixed figures.)

- [ ] **Step 2:** Run `npm test -- shared/ask/model-figures.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the types and the four functions. Matching: compare `normalizeModelId` of both sides with `===` (never `startsWith`); exactly one hit → entry; otherwise `candidates` are the hits' original ids in catalog order. `resolveFigures` precedence per spec D2: override fields win individually; `source` is `'manual'` when any override field is set, else `'local'` / `'catalog'` / `'none'`.
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ask): model figures — catalog parsing, matching and resolution`.

### Task 2: Book cost — tokens, estimates, gate, budget arithmetic

**Files:**

- Create: `shared/ask/book-cost.ts`
- Test: `shared/ask/book-cost.test.ts`

**Interfaces:**

- Consumes: `ModelFigures` (Task 1).
- Produces:
  - `estimateTokens(text: string): number` — Latin and other characters ÷ 4, plus 1 per CJK character (Han `\p{Script=Han}`, Hiragana, Katakana, Hangul), rounded up.
  - `ASSUMED_OUTPUT_TOKENS = 1000`, `CONTEXT_SAFETY = 1.1`, `ANSWER_RESERVE = 4096`, `FOLLOW_UPS_IN_BUDGET = 10`, `BUDGET_STEP_USD = 0.25`, `BOOK_CHARS_PER_TOKEN_CAP = 4.4`, `DEFAULT_THRESHOLD_USD = 0.1`
  - `firstSendUsd(f: ModelFigures, promptTokens: number): number`
  - `followUpUsd(f: ModelFigures, selectionTokens: number, otherPromptTokens: number): number` — selection at cached price when non-null, else input price.
  - `suggestBudgetUsd(first: number, perFollowUp: number): number` — `ceil((first + 10 × perFollowUp) / 0.25) × 0.25`; a zero cost suggests `0`.
  - `fitsContext(f: ModelFigures, promptTokens: number): { fits: boolean; overBy: number }` — `overBy` in tokens, 0 when it fits; `fits: false` when `contextWindow` is null.
  - `bookCharCap(contextWindow: number): number` — `floor(contextWindow × 4.4)`.
  - `usageUsd(f: ModelFigures, usage: { promptTokens: number; completionTokens: number; cachedTokens: number }): number`
  - `canPrice(f: ModelFigures): boolean` — true when `contextWindow` and `inputPerMTok` are non-null.

- [ ] **Step 1: Write the failing tests:**

```ts
it('counts Latin text at four characters a token', () => expect(estimateTokens('abcdefgh')).toBe(2))
it('counts each CJK character as a token', () => expect(estimateTokens('日本語の本')).toBe(5))
it('rounds a remainder up', () => expect(estimateTokens('abcde')).toBe(2))
it('prices a first send with the assumed answer', () => {
  // 100,000 prompt tokens at $3/M + 1,000 at $15/M
  expect(firstSendUsd(sonnet, 100_000)).toBeCloseTo(0.315, 6)
})
it('prices a follow-up with the selection at the cached price', () => {
  // 100,000 cached at $0.30/M + 2,000 at $3/M + 1,000 at $15/M
  expect(followUpUsd(sonnet, 100_000, 2_000)).toBeCloseTo(0.051, 6)
})
it('prices the selection at full input price when no cached price is known', () => {
  expect(followUpUsd({ ...sonnet, cachedInputPerMTok: null }, 100_000, 0)).toBeCloseTo(0.315, 6)
})
it('suggests first send plus ten follow-ups, rounded up to a quarter', () =>
  expect(suggestBudgetUsd(0.56, 0.07)).toBe(1.5))
it('gates with the safety factor and the answer reserve', () => {
  // 87,185 × 1.1 + 4,096 = 99,999.5 ≤ 100,000; 87,186 → 100,000.6
  expect(fitsContext({ ...sonnet, contextWindow: 100_000 }, 87_185)).toEqual({
    fits: true,
    overBy: 0
  })
  expect(fitsContext({ ...sonnet, contextWindow: 100_000 }, 87_186)).toEqual({
    fits: false,
    overBy: 1
  })
})
it('never fits a model with no known window', () =>
  expect(fitsContext({ ...sonnet, contextWindow: null }, 1).fits).toBe(false))
it('derives the book character cap from the window', () =>
  expect(bookCharCap(1_000_000)).toBe(4_400_000))
it('prices reported usage with cached tokens split out', () => {
  // 90,000 uncached at $3/M + 10,000 cached at $0.30/M + 500 out at $15/M
  expect(
    usageUsd(sonnet, { promptTokens: 100_000, cachedTokens: 10_000, completionTokens: 500 })
  ).toBeCloseTo(0.2805, 6)
})
```

(`sonnet` is a `ModelFigures` fixture: 1,000,000 · $3 · $15 · $0.30, `source: 'catalog'`. The gate compares `promptTokens × 1.1 + 4096` to the window without rounding; `overBy` is `ceil` of the excess.)

- [ ] **Step 2:** Run `npm test -- shared/ask/book-cost.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the constants and functions. A missing output price prices output at the input price (spec D2 item 4).
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ask): book cost — token estimate, prices, the context gate and the budget`.

### Task 3: The catalog service, the figures resolver and their IPC

**Files:**

- Create: `electron/main/services/ai-catalog.ts`
- Modify: `electron/main/services/ai.ts` (add the two keys to `AI_CONFIG_KEYS`; add `getModelFigures`)
- Modify: `electron/main/ipc/ai.ts`, `electron/preload/index.ts` (or the preload file that builds `api.ai`), `src/types/api.types.ts` (`ai` block)
- Test: `electron/main/services/ai-catalog.test.ts`, additions to `electron/main/services/ai.test.ts`

**Interfaces:**

- Consumes: `parseCatalog`, `resolveFigures`, `CatalogEntry`, `ModelOverride`, `ModelFigures` (Task 1).
- Produces:
  - `ai-catalog.ts`: `CATALOG_URL = 'https://openrouter.ai/api/v1/models'`, overridable by the env var `MUSAEUM_AI_CATALOG_URL` (tests and live checks only; documented in the file header), `CATALOG_MAX_AGE_MS = 86_400_000`; `readCachedCatalog(): { entries: CatalogEntry[]; fetchedAt: number } | null`; `ensureCatalog(opts: { now?: number; fetchImpl?: typeof fetch }): Promise<{ entries: CatalogEntry[]; fetchedAt: number } | null>` — returns the cache when younger than 24 h, else fetches (15 s timeout), writes the file atomically (temp + rename) and returns it; on failure returns the stale cache or null. Never throws.
  - `ai.ts`: `AI_CONFIG_KEYS.bookThreshold = 'ai_book_threshold_usd'`, `AI_CONFIG_KEYS.modelOverrides = 'ai_model_overrides'`; `readModelOverrides(): Record<string, ModelOverride>` (invalid JSON → `{}`, logged); `resolveBookThreshold(): number` (invalid or blank → 0.10); `isOpenRouterEndpoint(baseUrl: string): boolean` (hostname `openrouter.ai`); `getModelFiguresSync(): ModelFigures` — overrides + `readCachedCatalog()` only, no network and no Ollama hint (Task 4's cap uses it); `getModelFigures(opts: { fetch: boolean }): Promise<ModelFigures>` — resolves the current endpoint and model, calls `ensureCatalog` only when `opts.fetch && !isLoopback(endpoint)`, otherwise `readCachedCatalog()`; for a loopback endpoint whose host serves Ollama, reads `POST {origin}/api/show` `{ model }` → the first `model_info` key ending in `.context_length` as `localHint` (failure → null, 3 s timeout).
  - IPC: `ai:getFigures` → `ai.getModelFigures({ fetch: false })`; `ai:fetchFigures` → `ai.getModelFigures({ fetch: true })`; `ai:getBookThreshold` → `ai.resolveBookThreshold()`.
  - Preload / `api.types.ts` `ai`: `getFigures(): Promise<ModelFigures>`, `fetchFigures(): Promise<ModelFigures>`, `getBookThreshold(): Promise<number>`.

- [ ] **Step 1: Write the failing tests** (`ai-catalog.test.ts`, with `userData` from the electron mock and an injected `fetchImpl`):
  - `serves a cache younger than a day without fetching` — write a cache with `fetchedAt = now − 1h`; `fetchImpl` must not be called.
  - `refetches a cache older than a day and rewrites it` — `fetchedAt = now − 25h`; fetch called once; file's `fetchedAt === now`.
  - `keeps the stale cache when the fetch fails` — fetch rejects; result is the old entries.
  - `answers null with no cache and a failed fetch` — no file; fetch rejects; `null`.
  - `treats a corrupt cache file as no cache` — file contents `not json`; fetch rejects; `null`.
  - In `ai.test.ts`: `never fetches the catalog for a loopback endpoint` (endpoint `http://localhost:11434/v1`, `fetch: true`, spy on `ensureCatalog` not called); `reads invalid overrides as none` (`ai_model_overrides = '{'` → `{}`); `defaults the threshold to ten cents` (blank and `'abc'` → `0.1`; `'0.25'` → `0.25`).
- [ ] **Step 2:** Run both files. Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces. `ensureCatalog` is the only network call; `getModelFigures({ fetch: false })` never calls it.
- [ ] **Step 4:** Run. Expected: PASS. Then `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(ai): the model catalog, the figures resolver and their IPC`.

### Task 4: Settings keys, usage reporting and the book cap in `ai.ts`

**Files:**

- Modify: `src/types/settings.types.ts` (`AppSettings` gains `aiBookThresholdUsd: string | null`, `aiModelOverrides: string | null`)
- Modify: `electron/main/services/settings.ts` (`CONFIG_KEYS`, `getSettings`, `validate`)
- Modify: `src/types/ai.types.ts`, `electron/main/services/ai.ts`
- Modify: `docs/data-contracts.md` (the `app_config` keys list gains both keys)
- Test: additions to `electron/main/services/settings.test.ts` and `electron/main/services/ai.test.ts`

**Interfaces:**

- Consumes: `bookCharCap` (Task 2), `getModelFigures` / `readModelOverrides` (Task 3).
- Produces:
  - `AskRequest` gains `book?: boolean`.
  - `AiDoneEvent` gains `usage?: AiUsage | null` and `accepted: boolean`; `AiErrorEvent` gains `accepted: boolean`. `interface AiUsage { promptTokens: number; completionTokens: number; cachedTokens: number }`. `accepted` is true once the endpoint answered 2xx.
  - `readChunk` gains an outcome `{ kind: 'usage'; usage: AiUsage }` for a chunk whose `usage` is an object (the final chunk often has empty `choices`).
  - Validation: `aiBookThresholdUsd` must parse as a finite number ≥ 0 (`Not an amount: …`); `aiModelOverrides` must parse as a JSON object whose values are objects of non-negative finite numbers (`Not a valid set of model figures: …`).

- [ ] **Step 1: Write the failing tests** in `ai.test.ts` (the existing stub-SSE helpers):
  - `asks for usage on a book request and reports it on done` — book request; the stub asserts the posted body has `stream_options: { include_usage: true }`; it streams one delta then `{"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":8,"prompt_tokens_details":{"cached_tokens":100}}}`; `aiDone` carries `usage: { promptTokens: 120, completionTokens: 8, cachedTokens: 100 }, accepted: true`.
  - `does not ask for usage on a passage request` — body has no `stream_options`.
  - `reports accepted on a cancel after the endpoint answered` — cancel after the first delta; `aiDone` `{ reason: 'canceled', accepted: true, usage: null }`.
  - `reports not accepted when the connection is refused` — `aiError.accepted === false`.
  - `retries once without stream_options when the endpoint rejects it` — stub answers 400 `{"error":{"message":"Unrecognized request argument supplied: stream_options"}}` to a body carrying it, and streams normally otherwise; exactly two requests; `aiDone.usage === null`.
  - `lets a book request past 200,000 characters up to the window's cap` — figures `contextWindow: 100_000` (stub `getModelFigures`); 300,000 characters → accepted; 440,001 → throws `This request is too large to send`.
  - `still refuses a non-book request over 200,000 characters` (AC13).
  - In `settings.test.ts`: `refuses a negative threshold`, `refuses overrides that are not an object of numbers`, `saves and reads both keys`.
- [ ] **Step 2:** Run both files. Expected: FAIL.
- [ ] **Step 3: Implement.** `ask()` is synchronous today: for a book request it reads the cap from the figures resolved without fetching (`getModelFiguresSync()`, Task 3) and throws when the window is unknown (`The model's context window is not known — set it in Settings.`). The retry recognizes only an HTTP 400 whose body mentions `stream_options`.
- [ ] **Step 4:** Run. Expected: PASS. Then `npm run typecheck && npm run lint`.
- [ ] **Step 5: Commit** `feat(ai): usage on book requests, accepted on terminal events, and the book cap`.

### Task 5: Slice 1's record and gate

**Files:**

- Modify: `docs/superpowers/specs/2026-09-19-reader-ai-panel-design.md` (D5 gains the exception; the L2 note gains a pointer to the new spec)
- Modify: `docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` (Status: slice 1 landed, with the commit)
- Modify: `tasks.md` (a `[~]` entry under _Specified, not scheduled_ → in progress, naming the spec and this plan)

- [ ] **Step 1:** Write the amendment: one paragraph under D5 stating the `book` rung is the one opt-in exception to "the pointer is an index", entered only by the reader, priced and approved, citing the new spec's D1/D7.
- [ ] **Step 2:** Run the mutation script over Tasks 1–4's new tests (one break per test, as in Global Constraints). Expected: every new test fails on its own break and no other test is the only catcher.
- [ ] **Step 3:** Run `npm run typecheck && npm run lint && npm test`. Expected: all pass. Run prettier's count on the three docs; none rises.
- [ ] **Step 4: Commit** `docs: amend the AI-panel spec for the book rung; record slice 1`, push, open slice 1's PR, check its SonarCloud issues (`https://sonarcloud.io/api/issues/search?componentKeys=jasonoh_musaeum-macos&pullRequest=N&issueStatuses=OPEN,CONFIRMED`).

---

## Slice 2 — the renderer

### Task 6: The chapter rows and the book text

**Files:**

- Create: `shared/ask/book-chapters.ts`
- Test: `shared/ask/book-chapters.test.ts`

**Interfaces:**

- Produces:
  - `interface ChapterRow { key: string; label: string; firstSection: number; lastSection: number }` (inclusive spine indices; `key` stable across renders, e.g. `s${firstSection}`)
  - `buildChapterRows(toc: { label: string; href: string; depth?: number }[], sectionCount: number, sectionIndexOf: (href: string) => number | null): ChapterRow[]` — top-level entries only (`depth` 0 or absent); entries resolving to null are skipped; an entry resolving to the same section as the previous kept entry is dropped (the first wins); sections before the first kept entry form `{ label: 'Front matter' }`; the last row runs to `sectionCount − 1`; with no usable entries, one row per section labelled `Section N` (1-based).
  - `defaultSelection(rows: ChapterRow[], currentSection: number | null): Set<string>` — rows whose `firstSection ≤ currentSection`; all rows when `currentSection` is null.
  - `readerChapter(rows: ChapterRow[], currentSection: number | null): ChapterRow | null`
  - `assembleBookText(rows: ChapterRow[], selected: Set<string>, sectionText: (index: number) => string): string` — reading order; each row as `## ‹label›\n\n` + its sections' texts joined with `\n\n`; whitespace runs collapsed to one space within paragraphs, blank-line separators kept.

- [ ] **Step 1: Write the failing tests:** front matter before the first entry; two entries into one section merge (first label kept, no duplicated text); a fragment href (`ch3.xhtml#p4`) resolves through `sectionIndexOf` to its section; nested entries are not rows; no TOC → `Section 1…N`; `defaultSelection` with the reader in row 3 selects rows 1–3; `assembleBookText` output for two rows equals an exact expected string (pin the separators).
- [ ] **Step 2:** Run `npm test -- shared/ask/book-chapters.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ask): chapter rows and the assembled book text`.

### Task 7: The book rung in the prompt and the disclosure

**Files:**

- Modify: `shared/ask/ask-context.ts`
- Test: `shared/ask/ask-context.test.ts`

**Interfaces:**

- Consumes: `estimateTokens` (Task 2).
- Produces:
  - `AskRung = 'pointer' | 'passage' | 'book'`; `PayloadMember` gains `'book'`; `MEMBER_LABELS.book` renders `6 chapters (~182k tokens)` or `the whole book (~412k tokens)`.
  - `AskContext` gains `book?: BookBlock | null` and `history?: { role: 'user' | 'assistant'; content: string }[]`.
  - `interface BookBlock { text: string; tokens: number; chapterCount: number; whole: boolean; readerChapterLabel: string | null; extendsPastReader: boolean; positionLine: string }` — `positionLine` is frozen by the caller at the stretch's first send (spec D4).
  - With `rung: 'book'`, `buildAskMessages` returns `[system, ...history, user]` where `system` = the panel's existing system text + `\n\n` + the book block: title, author, `positionLine`, the no-spoilers line when `extendsPastReader` (verbatim from Global Constraints, `‹chapter label›` = `readerChapterLabel`), then `text`. The system message depends only on the block and the pointer's title/author, never on the question or history.

- [ ] **Step 1: Write the failing tests:** `the book rung sends the system block byte-identical across two questions` (two contexts differing in question and history → `messages[0].content` equal); `history travels between system and the new question` (order and roles); `the spoilers line appears only when the selection extends past the reader` (both cases, exact string); `the disclosure names the selection and its size` (`describeEgress` contains `6 chapters (~182k tokens)`; whole book → `the whole book (~412k tokens)`); `the pointer and passage rungs are unchanged` (an existing snapshot-style assertion still passes; `history` ignored off the book rung).
- [ ] **Step 2:** Run `npm test -- shared/ask/ask-context.test.ts`. Expected: the new cases FAIL.
- [ ] **Step 3: Implement.** Token counts render as `~Nk` (thousands, rounded to the nearest integer).
- [ ] **Step 4:** Run. Expected: PASS (old and new).
- [ ] **Step 5: Commit** `feat(ask): the book rung in the prompt, with turns and the disclosure`.

### Task 8: The book conversation and its budget, as a reducer

**Files:**

- Modify: `src/lib/ask-session.ts`
- Test: `src/lib/ask-session.test.ts`

**Interfaces:**

- Consumes: `firstSendUsd`, `followUpUsd`, `suggestBudgetUsd`, `usageUsd`, `fitsContext` (Task 2); `ModelFigures`; `AiUsage`.
- Produces:
  - `interface BookBudget { spent: number; budget: number; estimated: boolean; freeSendUsed: boolean }` — lives for the panel's lifetime (spec D7 "conversation"); `EMPTY_BOOK_BUDGET = { spent: 0, budget: 0, estimated: false, freeSendUsed: false }`.
  - `type BookGate = { kind: 'send' } | { kind: 'approve'; firstUsd: number; perFollowUpUsd: number; suggestedBudget: number } | { kind: 'too-large'; overBy: number } | { kind: 'no-figures' }`
  - `gateBookSend(input: { figures: ModelFigures; budget: BookBudget; promptTokens: number; selectionTokens: number; isFirstOfStretch: boolean; thresholdUsd: number }): BookGate` — order: no figures → `no-figures`; gate fails → `too-large`; local (`inputPerMTok === 0`) → `send`; if `!freeSendUsed && suggested ≤ threshold && budget.budget === 0` → `send` (caller then sets `budget = threshold`, `freeSendUsed = true`); if `spent + next ≤ budget` → `send`; else `approve` with `suggestedBudget` = current budget + `suggestBudgetUsd(0, perFollowUp)` when a budget exists, else `suggestBudgetUsd(first, perFollowUp)`.
  - `chargeBookRequest(budget: BookBudget, input: { figures: ModelFigures; usage: AiUsage | null; accepted: boolean; estimatedPromptUsd: number; streamedChars: number }): BookBudget` — usage → `usageUsd`; no usage and accepted → `estimatedPromptUsd + ceil(streamedChars / 4) × output price`, `estimated: true`; not accepted → unchanged.

- [ ] **Step 1: Write the failing tests:** under-threshold first send goes and arms the free send once (`gateBookSend` twice from a fresh budget after the first is recorded as used → the second asks when its estimate exceeds the remaining threshold budget, AC16); over-threshold asks with the suggested budget (`0.56`, `0.07` → `1.5`); a follow-up past the budget asks again with budget + `suggestBudgetUsd(0, perFollowUp)`; local never asks; unknown window → `no-figures`; too large → `too-large` with `overBy`; `chargeBookRequest` with usage, with none but accepted (marks estimated, AC15), and not accepted (unchanged, AC15).
- [ ] **Step 2:** Run `npm test -- src/lib/ask-session.test.ts`. Expected: new cases FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ask): the book budget — gate and charge as pure functions`.

### Task 9: Walking the open book for its text

**Files:**

- Create: `src/lib/book-text.ts`
- Modify: `src/types/foliate-js.d.ts` (`FoliateBook.sections` entries gain `createDocument?(): Promise<Document>`; `FoliateBook` gains `resolveHref?(href: string): { index: number } | null`)
- Test: `src/lib/book-text.test.ts`

**Interfaces:**

- Produces:
  - `interface BookTextSource { book: FoliateBook }` (a `FoliateView` satisfies it)
  - `sectionIndexOf(source: BookTextSource, href: string): number | null`
  - `measureBook(source: BookTextSource, opts: { isStale: () => boolean; onProgress: (done: number, total: number) => void }): Promise<{ texts: string[] } | { stale: true }>` — for each spine index, `createDocument()` → `body?.textContent ?? ''`; a section that throws yields `''` (logged once); checks `isStale` between sections.

- [ ] **Step 1: Write the failing tests** with a fake book of three sections (one whose `createDocument` rejects): texts are `['a', '', 'c']`; `onProgress` called `(1,3)`, `(2,3)`, `(3,3)`; `isStale` turning true after the first section returns `{ stale: true }` and the third document is never created; `sectionIndexOf` delegates to `resolveHref` and answers null when it is absent.
- [ ] **Step 2:** Run `npm test -- src/lib/book-text.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(reader): measure the open book's sections for Ask`.

### Task 10: The picker, the approval, the spend line — wired into the panel

**Files:**

- Create: `src/components/reader/AskBookPicker.tsx`
- Modify: `src/components/reader/ReaderAsk.tsx`, `src/components/reader/ReaderView.tsx` (pass `viewRef` to `ReaderAsk`), `src/stores/reader.store.ts`
- Test: `src/stores/reader.store.test.ts` (or the store's existing test file) for the store actions; the UI is checked live in Task 11.

**Interfaces:**

- Consumes: Tasks 3, 6–9 (`api.ai.getFigures` / `fetchFigures` / `getBookThreshold`, `buildChapterRows`, `defaultSelection`, `readerChapter`, `assembleBookText`, `BookBlock`, `gateBookSend`, `chargeBookRequest`, `measureBook`, `sectionIndexOf`).
- Produces (store): `askBook: { rows: ChapterRow[]; selected: string[]; block: BookBlock | null; turns: { role: 'user' | 'assistant'; content: string }[] } | null`, `askBookBudget: BookBudget`, actions `openBookPicker()`, `setBookSelection(keys: string[])`, `startBookStretch(block: BookBlock)`, `stopBookStretch()`, `recordBookTurn(question: string, answer: string)`, `chargeBook(budget: BookBudget)`. `closeAsk` resets `askBook` and `askBookBudget` (the panel's lifetime, D7). `stopBookStretch` keeps `askBookBudget`.

- [ ] **Step 1: Write the failing store tests:** `closeAsk resets the book conversation and its budget`; `stopBookStretch keeps the budget and clears the turns and block`; `a canceled or failed answer is not recorded as a turn` (spec D4); `setBookSelection mid-stretch starts a new stretch` (turns cleared, block null until the next send, budget kept).
- [ ] **Step 2:** Run the store test. Expected: FAIL.
- [ ] **Step 3: Implement the store actions**, then the UI:
  - `ReaderAsk` gains a **Send chapters…** control (hidden when the panel has no model) and, during a stretch, a **Stop sending the book** control and the spend line `$0.47 of $1.25` (plus ` · estimated` when `estimated`) beside the disclosure.
  - `AskBookPicker` opens in the panel's own slot: calls `api.ai.fetchFigures()` (a non-local endpoint) or `getFigures()` (local), runs `measureBook` with a progress line `Measuring 14 of 40 chapters…`, lists rows with `~Nk` tokens, defaults via `defaultSelection`, offers **Whole book** / **None**, shows the footer `~182k tokens · about $0.56 to send, then about $0.07 per follow-up (OpenRouter's listed price)` or the price source it used, and shows inline manual-entry fields (context window, input, output, cached per M) saved through `settings.save({ aiModelOverrides })` when figures are missing. For a local endpoint with no window: the hint sentence `Ollama reports a maximum of ‹N› tokens; raise Ollama's own context setting to match, then enter it here.`
  - On send: build the `BookBlock`, run `gateBookSend`; `approve` → a confirm dialog with the exact copy `About $‹first› to send these ‹n› chapters, then about $‹per› per follow-up. Allow up to $‹budget› for this conversation?` and an editable budget; `too-large` → `This selection is ‹overBy› tokens over what ‹model› can hold.`; then `api.ai.ask({ …, book: true })`, and on `aiDone`/`aiError` call `chargeBookRequest` with the event's `usage` and `accepted`.
  - Before every follow-up, if `gateBookSend` answers `too-large` because the conversation has grown (spec D6), the panel says `This conversation no longer fits ‹model›'s context.` and offers **Start fresh with the same chapters** (`startBookStretch` with the same block and no turns; the budget carries over).
  - Dialogs dismiss through `ModalBackdrop` / `DismissLayer` (`docs/invariants/selection-and-keyboard.md`, last section). Colors only through theme tokens.
- [ ] **Step 4:** Run the store test and `npm run typecheck && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(reader): send chapters from the Ask panel, with a budget`.

### Task 11: Settings figures row, the live check, the record and the gate

**Files:**

- Modify: `src/components/settings/SettingsModal.tsx` (the AI section) and `src/components/settings/ai-section.test.ts`
- Modify: `CHANGELOG.md`, `tasks.md`, the spec's Status line
- Test: `ai-section.test.ts`

- [ ] **Step 1: Write the failing test** for the pure part of the row: a formatter `describeFigures(f: ModelFigures, now: number): string` exported from the AI section's module → `Context 1,000,000 tokens · $3.00 in / $15.00 out / $0.30 cached per M — OpenRouter, fetched today`; `— your figures` for `manual`; `No prices yet` for `none`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Implement** the formatter and the row: figures on open via `getFigures()` (no fetch), a **Fetch prices** button calling `fetchFigures()`, **Edit** / **Reset** for the selected model's override, and the threshold field bound to `aiBookThresholdUsd`.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Live check** on an isolated profile, under the project's live-check rules (seeded profile, `GOOGLE_BOOKS_API_KEY` unset, launched by a Python subprocess in its own session, stopped only by `app.quit` over `--inspect=9230` or `kill -TERM -<pgid>`; never click a book menu's **Open EPUB**, use **Read**). A stub server serves an OpenAI-style `/chat/completions` (switchable: with and without a final `usage` chunk) and an OpenRouter-style `/models`. Bind it to the Mac's **LAN address**, not loopback, so the app treats the endpoint as remote and runs the catalog path; launch with `MUSAEUM_AI_CATALOG_URL` pointing at the stub's `/models`. Record AC1, AC6, AC8 (with the endpoint switched to a loopback stub), AC9 (catalog request count from the stub's log, before and after a relaunch) and AC11 over CDP.
- [ ] **Step 6:** Mutation script over Tasks 6–11's new tests; `npm run typecheck && npm run lint && npm test`; prettier counts on touched docs.
- [ ] **Step 7:** `CHANGELOG.md` `[Unreleased]` → `### Added` bullet: **You can send a book's own text to Ask.** …(chapters up to the whole book, the cost shown first and a budget you approve, no dialog under the threshold, spoiler-safe by default). `tasks.md` entry → built; spec Status → slice 2 landed.
- [ ] **Step 8: Commit** `feat(settings): the model's figures and the book threshold; record slice 2`, push, open slice 2's PR, check its SonarCloud issues.
