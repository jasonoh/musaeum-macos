# Ask with the book's own text, on the phone — design

**Status:** Approved by the owner 2026-12-12 (#190). **The direction was my call, not the owner's:** asked what he would use this for on the phone, the owner said to pick a direction for now. Every decision below is therefore _my call_ unless it repeats a decision of the parent spec, and each carries the condition that would reverse it. Slice 3a is merged to `main` (PR #192, 2026-12-12; commits 525c26c + c1d3bc4 the sidecar RPC and its fix, a5d6442 the figures-text move, 11e7e4d the book-sections service, 87f9bdf the chapters route and contract, 3112559 the final review's fix — a corrupt EPUB is `no text`, not a 500 — and 3efc708 the escaped book id Sonar asked for): sidecar pytest 574 passed, 35 skipped; `npm test` 183 files, 3821 passed; typecheck and lint clean; live smoke on an isolated profile (2026-12-12) `scripts/api-smoke.sh` passed 95, failed 0, including the four new chapters-route checks. Next: 3b, then 3c (3b is built, see below). **Carried into 3b:** `book_sections` runs on the sidecar's shared 4-thread pool, so a chapters request can time out behind a long reflow, and two concurrent reads of an uncached book both call the sidecar; 3b adds a second reader of the same book (the ask path), so it decides the lane and the de-duplication. Note (2026-12-12): the build added three rulings: the payload builder lives in its own module `electron/main/services/api/chapters.ts` rather than `shape.ts`, because `shape.ts`'s import list is pinned by its AC16 test; a spine document that cannot be parsed counts as an empty section rather than failing the whole book (matching the Mac reader's `measureBook`); and a known book with no readable text gets a new refusal word `no text` (404). Slice 3b is merged to `main` (PR #199, 2026-12-12; commits `19f1145..eabfe69` the code and contract, 315a6e2 the record, f337d76 the final review's fixes — the ask route's tests now wait for their upstream request before hanging up, which also fixed a hang-up test that was flaky on `main`): sidecar pytest 576 passed, 35 skipped (baseline 574); `npm test` 185 files, 3931 passed (baseline 184 / 3845); typecheck and lint clean; live smoke on an isolated profile (REST on 127.0.0.1:18788) `scripts/api-smoke.sh` passed 105, failed 0, including the eight new book-rung checks, and a live break renaming the `gate` event failed exactly the gate check. Build rulings: R1 reverses _Left to the builder_'s lane sentence (`book_sections` has its own single-thread sidecar lane, `TEXT_POOL`, because the shared pool can queue a phone's first read behind a bulk job past its timeout) and R2 settles the de-duplication (`readBookSections` keeps one in-flight promise per path, mtime and size); the send quote now lives once in `shared/ask/book-budget.ts` (`bookSendQuoteUsd`), used by both the gate and the relay; the contract's passage `request=ask` example stays byte-identical and the book body is a separate `request=ask-book` example, so the phone's vendored fixture is unchanged. P3 and P4 are amended below. Next: 3c (the phone, in `musaeum-ios`); no CHANGELOG bullet in 3b, because nothing is visible until 3c ships and its PR carries the feature's bullet.
**Scope:** Slice 3 of `docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` (the parent spec): the phone's Ask sheet gains the same user-chosen book rung the Mac reader has: a chapter selection up to the whole book, priced, approved and spent against a budget.
**Depends on:** the parent spec (every decision there that this document does not name still holds, in particular D3's chapter rows, D5's estimate, D6's gate, D7's budget and D8's disclosure), `docs/superpowers/specs/2026-10-13-phone-ask-design.md` (the relay: the Mac assembles the prompt, the phone never sends one, the key never leaves the Mac), `docs/rest-api.md` (the contract this design adds to).

---

## Intent

The Mac reader can send a chapter selection to the model; the phone can send only the section it is on. The phone should be able to do what the Mac does, under the same money rules, with the same figures and the same key, without the phone holding prices, a key or the arithmetic.

## Goals

- From the phone's Ask sheet, pick chapters from the book's table of contents, see their size and cost, approve a budget, and ask, with follow-ups that carry the same book text and the earlier turns.
- One copy of the money rules: the estimate, the gate and the budget arithmetic run on the Mac from `shared/ask/`, the code the Mac reader already runs (parent D9).
- The contract grows additively: `apiVersion` stays 1, as it did for the ask route itself.

## Non-goals

- A phone-direct model backend (the relay design's `AskBackend` seam still allows one later).
- Pricing, figure overrides or the threshold edited from the phone. They are Mac settings (parent D10); the phone shows them.
- Sharing one spend between the Mac reader and the phone. Each Ask session has its own budget, as each Mac panel session does (parent AC16).

## Anti-goals

- Book text crossing the tailnet. A whole book is ~1.7M characters; the ask route's body is capped at 1 MiB and must arrive inside ~10 s (`docs/rest-api.md`), and a follow-up would send it again every turn.
- A second implementation of the estimate, gate or budget in Swift. Two copies of money rules drift, and the drift is a wrong price.
- A send the owner did not approve: the gate decides on the Mac before the model is called, every time.

## Approaches

1. **The Mac reads the text (chosen).** The phone names chapters; the Mac extracts their text from the same file the phone is reading and assembles the request. Nothing large crosses the wire, the follow-up's book block is byte-identical by construction (the same extractor over the same file), and the money rules stay in `shared/ask/`. Costs: the main process cannot read a book's text today (the Mac reader takes it from foliate, in the renderer), so the sidecar's existing EPUB reader gains one RPC.
2. **The phone sends the text.** Readium extracts it, a new upload route with a larger cap takes it once, and the Mac caches it under a content hash that follow-ups name. Rejected: a new byte route with its own budgets, an upload of up to a whole book before the first question, a cache with an eviction rule, and the chapter mapping and estimate duplicated in Swift to show the picker before anything is sent.
3. **Phone-direct, no relay.** Rejected by the relay design's own decisions: the key would have to live on the phone, and a localhost model would not work.

Reversal condition for 1: if the sidecar's extractor turns out unable to read books the phone reads (measured in slice 3a against the real library), approach 2 is the fallback, and it comes back here first.

## Decisions

### P1 — The Mac extracts the text in the sidecar

A new sidecar RPC, `book_sections`, reads an EPUB with the AZW3 writer's existing reader (`sidecar/conversion/azw3/epub.py`, `read_epub`, which already parses the spine, the nav or NCX table of contents and DRM refusal), and returns:

```json
{
  "sections": [{ "href": "OEBPS/ch01.xhtml", "text": "…" }],
  "toc": [{ "label": "Chapter 1", "href": "OEBPS/ch01.xhtml#start", "depth": 0 }]
}
```

`sections` is the spine in reading order, each document's text content (markup stripped, whitespace collapsed the way a DOM's `textContent` would leave it once trimmed); `toc` is the table of contents flattened depth-first into the parent's `TocEntry` shape (`shared/ask/book-chapters.ts`). A DRM-refused or unreadable book is a JSON-RPC `error`.

**Which file:** the one the phone reads. An EPUB if the book has one, otherwise `{book}/derived/reflow.epub` when the reflow is available, exactly the choice `GET /api/books/{id}/file` already serves. A book with neither has no book rung on the phone (P2 says how that is answered). A reflow that has not been produced yet is read as absent: the phone can only be asking about a reflowed book it already opened, so the file exists by then.

**Cache:** the main process keeps the last few results in memory, keyed by the file's path and its `mtime` and size, so a follow-up costs a `stat`, not a re-read. _Builder's call:_ how many (a handful; a conversation is about one book).

The text is not foliate's, so a selection can estimate a few percent differently on the phone than the same selection on the Mac. That is the estimate's existing ±20% tolerance, not a new risk (parent _Known limits_), and recorded below.

> **Amended 2026-12-12 (slice 3a):** a refusal is answered as a result `{ "error": … }` rather than a JSON-RPC error (the `tts_synthesize` convention), and section text is the raw `body.textContent` (no collapsing or trimming), matching the Mac reader's `measureBook`; a spine document that cannot be parsed is an empty section.

### P2 — The chapter list is a read route

`GET /api/books/{id}/ask/chapters` answers what the phone's picker needs, all computed on the Mac:

```json
{
  "chapters": [
    { "key": "s0", "label": "Front matter", "href": "OEBPS/cover.xhtml", "tokens": 812 }
  ],
  "model": "gpt-4o",
  "figures": {
    "contextWindow": 128000,
    "inputPerMTok": 2.5,
    "outputPerMTok": 10,
    "cachedInputPerMTok": 1.25
  },
  "priceSource": "OpenRouter, fetched today",
  "isLocal": false,
  "thresholdUsd": 0.1
}
```

`chapters` is `buildChapterRows` over P1's `toc` and section count, with each row's tokens from `estimateTokens` over its sections' text and `href` its first section's. The phone preselects the start of the book through the chapter that holds its current Readium locator, by matching the locator's `href` against the rows' first-section hrefs (parent D3's default, AC1). `figures` is the resolved figures (catalog, then overrides) or `null` when the model cannot be priced; `priceSource` is the Mac's own sentence. A book with no EPUB and no reflow is a **404 `{"error":"no text"}`**; the share offline is a **503**, as the byte routes answer. The route reads; it never fetches the catalog (the parent's anti-goal: the catalog is fetched only when the reader causes it, and this route reports the cached figures, like Settings).

### P3 — The book rung on the ask route

`POST /api/ai/ask` accepts `rung: "book"` with two new members:

```json
{
  "rung": "book",
  "book": {
    "chapters": ["s0", "s1", "s2"],
    "budget": { "spent": 0.04, "budget": 0.25, "estimated": false, "freeSendUsed": true },
    "approvedBudgetUsd": null
  },
  "turns": [{ "question": "…", "answer": "…" }]
}
```

The Mac rebuilds the rows, assembles the book text through the same `buildBookBlock` the Mac reader uses, and runs `admitBookSend` with the phone's `budget` (with `approveBudget` first when `approvedBudgetUsd` is set: the phone's way of saying the owner approved this amount in the dialog). The phone holds the budget, as it already holds the transcript and the verdict; the Mac holds nothing between requests (the relay's rule). `turns` are the earlier turns of this book stretch, which a follow-up must carry (parent AC5); at most **200,000 characters** across all turns, beyond which the request is a 400 and the phone offers to start a fresh stretch.

When the gate says anything but send, the Mac answers `disclosure`, then a new **`gate`** event (the `BookGate` value: `approve` with its first-send, per-follow-up, suggested and minimum budgets, `too-large` with `overBy`, or `no-figures`), then `done` with the new reason **`gated`**, and the model is not called. `mode: "preview"` with the book rung answers the same `disclosure` and `gate` with no model call, which is how the picker's footer and the approval dialog get their numbers before a send. An old phone never sends `rung: "book"`, so it never sees `gate` or `gated`.

The book-rung cap is the parent's D6 (`context window × 4.4` characters, recomputed on the Mac from resolved figures), never the 200,000 the passage rung keeps (parent AC13 still holds for the relay's other rungs).

> **Amended 2026-12-12 (slice 3b):** the body gains an optional `book.at: { href: string | null, fraction: number | null }` (default both `null`), the phone's stretch-first position repeated unchanged on every follow-up; the Mac builds the block's position line from `book.at`, never from the top-level `fraction`, so the system message stays byte-identical across a stretch (parent AC5). The `gate` event follows `disclosure` on every book-rung request, a `send` gate included, and carries `budget` (the `BookBudget` after `approveBudget` and `admitBookSend`): in `mode: "ask"` the phone adopts `gate.budget` before charging `done.usage` on top, because the free send is armed by the gate; a preview's `gate.budget` is information only. A book-rung preview with no question assembles with the Mac picker's placeholder and ends `done: stop`, never `gated`, because it is not a send. The route's order is 400 for the body, 404 unknown book, 503 `ai unavailable`, 503 `library offline`, the text read (`no text` is 404), 400 for an unknown chapter key, 503 `busy`, then the 200; the hang-up is attached before the read, so a phone that left during a slow first read takes no slot and calls no model.

### P4 — What a send costs, reported once

`disclosure` gains a **`book`** member on the book rung, `{ "chapters": 6, "tokens": 182000, "estimateUsd": 0.47 }`, and its `text` is the parent D8 line (_"Sends: title, author, position, question, 6 chapters (~182k tokens) → api.openai.com"_). `done` gains **`usage`** on the book rung, `{ "costUsd": 0.43, "estimated": false }`, from the provider's `usage` when it reported one and from the estimate otherwise.

The phone charges each stream exactly once: `done.usage` when it arrives; the `disclosure`'s `estimateUsd`, marked estimated, when the phone stops a stream after the 200 (the endpoint may already have billed it, parent AC15); nothing for a refusal before the 200. One book request is in flight at a time (`AskSession.isAnswering` already tracks a streaming turn; 3c makes the sheet refuse a second send while it is true), so the phone needs no in-flight reservation.

> **Amended 2026-12-12 (slice 3b):** on the book rung an `error` frame carries `usage`: `null` when the provider never accepted the request, otherwise the estimate `{ costUsd, estimated: true }`. The phone charges each stream exactly once, the first of: `done.usage`; `error.usage` (null charges nothing); otherwise, when the phone stopped the stream or the connection dropped and no terminal event arrived, `disclosure.book.estimateUsd`.

### P5 — The phone's Ask sheet

The sheet gains **Send chapters…**, which opens a chapter list (rows with tokens, the default selection, a footer with the selection's tokens, first-send and per-follow-up cost and `priceSource`, refreshed by a preview when the selection changes), the approval dialog the `gate` event drives (Cancel sends nothing; the budget field is prefilled with the suggested budget and refuses less than the minimum), a spend line under the transcript (_"$0.43 of $1.00 · estimated"_ when any charge was estimated), and **Stop sending the book**, which returns the next question to the probe-decided rung with no book text and no turns (parent AC14). A local endpoint shows no cost and no dialog, and a model with no context window cannot send (parent AC8): the Mac's `gate` says `no-figures`, and the phone says to set the figures on the Mac. The layout follows the sheet's existing patterns; the sentences follow the Mac's.

### P6 — The contract moves in one slice

`docs/rest-api.md`, the goldens in `electron/main/services/api/shape.test.ts` and `scripts/api-smoke.sh` gain the chapters route, the request members, the `gate` event, the `gated` reason and the two payload members, in the Mac slice that adds them (CLAUDE.md, _iOS Companion_). Additive: no `apiVersion` bump.

## Acceptance criteria

1. `book_sections` returns the spine's text and the flattened table of contents for an EPUB, and an `error` for a DRM-refused one.
2. The chapters route lists rows with tokens matching `buildChapterRows` and `estimateTokens` over P1's output; a book with no EPUB and no reflow is a 404; the share offline is a 503; the route never fetches the catalog.
3. A book-rung ask whose gate says `approve`, `too-large` or `no-figures` answers `disclosure`, `gate`, `done: gated`, and the model is never called.
4. The same ask with `approvedBudgetUsd` at or above the gate's minimum streams the answer; below it, it is gated again.
5. A follow-up's book block is byte-identical to the first request's for the same file and chapters, and the request carries the earlier turns.
6. `done.usage` reports the provider's cost when the endpoint sent `usage`, and the estimate marked `estimated` when it did not.
7. `turns` over 200,000 characters is a 400; the passage and pointer rungs still refuse over 200,000 characters of section text.
8. `rest-api.md`, the goldens and the smoke script agree on every new member, event and reason.
9. On the phone: the picker preselects through the current chapter; Cancel sends nothing; a stopped stream charges the estimate marked estimated; Stop sending the book returns to the probe-decided rung.

Unit tests decide 1–8 (pytest for 1, vitest for 2–8); 9 is a live check on the phone against an isolated Mac profile and a stub SSE endpoint, the relay design's own instrument.

## Slices

- **3a — Mac, the text and the list:** `book_sections` (sidecar), its bridge and the cache (main), the chapters route, and its contract rows. Crosses `sidecar/` ⇄ `electron/main`, about 8 files with tests and docs.
- **3b — Mac, the book rung:** the request members, the gate and `gated`, `disclosure.book`, `done.usage`, and their contract rows. `electron/main` only.
- **3c — Phone:** the picker, the dialog, the spend line, Stop sending the book, in `musaeum-ios`, with the fixtures re-vendored from the updated `rest-api.md`.

Each lands alone; 3c needs 3a and 3b on the Mac it talks to.

## Left to the builder

The cache size (P1); the RPC's lane (the sidecar's ordinary lane is enough: one read per book per conversation; slice 3b's R1 reversed this: `book_sections` runs on its own one-thread lane, see Status); whitespace normalization details in P1, provided a fixed file always yields the same text; the phone's layout and copy within the sheet's existing patterns.

## Known limits

- The phone's estimate for a selection can differ by a few percent from the Mac reader's for the same selection, because the text comes from a different extractor (P1). Both sit inside the estimate's stated tolerance.
- The Mac must be open and the share mounted; the phone shows the route's 503 as the existing relay does.
- A book whose only formats are MOBI/AZW3 has no book rung on the phone (the phone cannot read it either).
- The phone's budget lives in the Ask sheet; closing the sheet ends the stretch, as closing the Mac panel does.
