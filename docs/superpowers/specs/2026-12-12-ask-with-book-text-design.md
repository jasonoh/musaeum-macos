# Design: Ask with the book's own text (chapters up to the whole book, Mac first)

**Date:** 2026-12-12
**Status:** Built on the Mac and released in 0.17.0. The product calls below were settled with Jason on 2026-12-12, one at a time; anything marked _builder's call_ or _my call_ was not. **Slice 1 (the main process and the shared modules) merged as PR #185; slice 2 (the reader: the picker, the approval, the spend line and Settings → AI's figures row) merged as PR #187, and two sentences of D7, item 1 of D4 and AC4 were amended in place when it did (see the notes under D4, D7 and AC4). D2's _Matching_ was amended after release, in PR #188 (0.17.1). The phone is slice 3, designed in `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md` (approved by the owner, #190; slice 3a merged, PR #192; slice 3b built on `feat/phone-book-3b`, commits `19f1145..eabfe69` plus the record commit: `npm test` 185 files, 3931 passed, sidecar 576 passed, live smoke 105 passed, 0 failed; 3c is next).**
**Scope:** The reader's Ask panel on the Mac gains an explicit, user-chosen rung that sends the book's own text — a chapter selection up to the whole book — when the selected model's context window can hold it, under a per-conversation spending budget. The phone is a later slice with its own short design.
**Depends on:** `docs/superpowers/specs/2026-09-19-reader-ai-panel-design.md` (every decision there that this document does not name still holds), `docs/superpowers/specs/2026-10-13-phone-ask-design.md` (the shared `shared/ask/` home and `ai.ask`'s sink option).
**Amends:** the AI-panel spec's D5 thesis ("the pointer is an index, the referent is verbatim") gains one explicit, opt-in exception, and its _L2, closed 2026-12-09_ note gains a pointer here. The amendment is written into that spec in the same change that lands slice 1.

---

## Why

A model can only answer about a book it knows or a book it is shown. Today the panel shows it at most ~6,000 characters around the reader's page (the passage rung), and only when a recall probe says the model does not know the book. That is enough for a classic and useless for a book published after the model's training data was gathered: the reader asks about chapter 9 and the model has neither memory of it nor the text. The owner's own reason (2026-12-12): recent titles are likely not in the model's training data.

The 2026-12-09 closure of L2 (adjacent sections) rested on two findings: no measurement showed the windowed passage was too narrow, and **the ladder had no signal** that could trigger a wider payload automatically. This design does not answer the first and does not need to answer the second: the wider payload is never automatic. The reader asks for it, chooses what goes, and approves what it costs.

## Goals

- Ask about a book the model has never seen, with its actual text in context: any selection of chapters, up to the whole book.
- Never send a selection the model cannot hold: refuse it before sending, with the numbers.
- Never spend more than the reader approved: a per-conversation budget, measured from the provider's own token counts when it reports them.
- No dialog for trivial amounts: at or under a threshold (default **$0.10**), it just goes.
- Spoiler-safe by default.

## Non-goals

- The phone (a later slice; this design keeps its pure parts reusable — D9).
- Retrieval: embeddings, chunk search, or "send only the relevant passages" (the deferred library-wide content index is that idea's home).
- Vendor-specific upload or caching APIs (OpenAI files, Anthropic's Files API and `cache_control`, Gemini context caches). The client stays one OpenAI-compatible endpoint (AI-panel D3).
- Persisting conversations, budgets or spend (AI-panel D8 still holds: a conversation dies with the panel).
- Images, tables as structure, footnote linking: the book goes as text.

## Anti-goals (a failure even if it technically works)

- **Spending money the reader did not see coming.** An estimate that is off by a factor of ten in the cheap direction, a follow-up loop that resends the book without counting it, or a budget measured against estimates when real counts were available.
- **Silent truncation.** A selection that overflows the context window and is cut by the server (Ollama's default does exactly this) is worse than a refusal, because the answer looks authoritative.
- **Egress the disclosure line does not name.** Every byte of book text that leaves must be named, with its size, before it leaves.
- **A network request the reader did not cause.** The catalog is fetched only when the reader opens the chapter picker on a non-local endpoint, never at launch.

---

## What I read, and what it means for the design

| Fact                                                                                                                                                                                                                                                                                                                                                                 | Where                                                     | Consequence                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai.ask` refuses any request over `MAX_MESSAGE_CHARS = 200_000` characters (~50K tokens)                                                                                                                                                                                                                                                                             | `electron/main/services/ai.ts:67`, `:490`                 | A book cannot pass today. The book rung needs its own cap, derived from the context window (D6); the passage rung and the phone relay keep 200,000 |
| Every ask is single-turn: `buildAskMessages` takes one `question`; the transcript is display state                                                                                                                                                                                                                                                                   | `shared/ask/ask-context.ts:386`, `src/lib/ask-session.ts` | A book conversation must carry its earlier turns, or a follow-up ("and what happens to her after that?") has no referent (D4)                      |
| The request body is `{ model, messages, stream: true }`; the stream parser reads only `choices[0].delta.content`                                                                                                                                                                                                                                                     | `ai.ts:535`, `:727`                                       | Usage counts need `stream_options: { include_usage: true }` and a parser branch for the final `usage` chunk (D7)                                   |
| The client knows a URL, a model and a key, and no vendor; provider presets are renderer-only and are a URL and a label                                                                                                                                                                                                                                               | `ai.ts` header, `src/lib/ai-providers.ts` header          | The catalog is a _data source_, not a per-vendor branch: one fetch, one matcher, no vendor code paths (D2)                                         |
| `index.html`'s CSP is `connect-src 'self' ws: musaeum:`                                                                                                                                                                                                                                                                                                              | `ai.ts` header rule 1                                     | The catalog fetch lives in the main process, like the AI request itself                                                                            |
| In-book search walks every section by `createDocument()`, cancellable by breaking the `for await`                                                                                                                                                                                                                                                                    | `src/lib/reader-search.ts:215–240`                        | The book's text comes from the copy already open, section by section, by the same mechanism (D3)                                                   |
| The section text the passage rung uses is `textContent`, not `innerText` (layout is not guaranteed at `load`)                                                                                                                                                                                                                                                        | AI-panel spec, _Departures_ item 6                        | Same for every section here                                                                                                                        |
| `describeEgress()` renders the payload object `buildAskMessages()` built, so the disclosure cannot claim less than was sent                                                                                                                                                                                                                                          | `ask-context.ts` header rule 2                            | The selection becomes a payload member with its size; the disclosure follows by construction (D8)                                                  |
| OpenRouter's public `GET https://openrouter.ai/api/v1/models` lists 466 models with `context_length` and `pricing.prompt` / `pricing.completion` / `pricing.input_cache_read` in dollars per token (probed 2026-12-11: `anthropic/claude-sonnet-4.5` 1,000,000 · $0.000003 · $0.000015 · $0.0000003; `openai/gpt-5` 400,000 · $0.00000125 · $0.00001 · $0.000000125) | live probe                                                | The catalog carries everything the estimate needs, including the cached-input price follow-ups depend on (D2, D5)                                  |
| Ollama's `/api/show` reports a model's _maximum_ context, while its OpenAI-compatible endpoint runs with a server-side default that is usually far smaller and truncates silently                                                                                                                                                                                    | Ollama documentation and behavior                         | For a local endpoint the context window must be typed by the reader; a server's report is shown only as a hint (D2)                                |

---

## Approaches

Considered on 2026-12-12; the owner chose **A**.

- **A — a new rung inside the existing Ask panel (chosen).** A _Send chapters…_ control opens a chapter picker; once approved, the selection rides every request of the conversation as context. Reuses the streamed client, the disclosure line and the session. Cost: the D5 thesis gets an explicit exception.
- **B — a separate "Book chat" panel.** Leaves Ask untouched, but the reader's side slot already holds four tools (contents, search, Ask, notes), and two chats that differ only in payload size are confusing.
- **C — upload once through each provider's file or cache API.** Cheaper follow-ups, but per-vendor code paths, which AI-panel D3 excludes. Rejected.
- **D — retrieval: search the book, send the relevant passages.** Works on small local models and is cheap, but it is a different feature from the one asked for. Kept as a later option, not a substitute.

---

## Decisions

### D1 — The book rung is explicit, chosen and approved; never automatic

The ladder becomes `pointer → passage → book`. The first two keep their existing triggers (the recall probe and the composer's override). **`book` has no automatic trigger.** It is entered only through the panel's _Send chapters…_ control, and it is left only by closing the panel or pressing _Stop sending the book_, which returns the conversation to the probe-decided rung for its next question (the transcript stays on screen; the next request carries no book text and no earlier turns, as today).

While the book rung is active the recall probe does not run: it measures whether the model knows the book, and the book is in context.

### D2 — Where the context window and prices come from (owner, 2026-12-12: the OpenRouter catalog, manual entry as the fallback)

Resolution for the selected `(endpoint, model)`, first hit wins:

1. **Manual entry** for this model, if any (stored, D10). Always wins.
2. **Local endpoint** (`isLoopback(baseUrl)`): price is zero; the context window comes **only** from manual entry. If none is set, the picker shows the server's reported maximum when it can get one (Ollama's `POST {host}/api/show`, `model_info["*.context_length"]`) **as a hint, with the sentence that Ollama's own context setting must be raised to match**, and the send stays disabled until a value is typed. _My call_ — the silent-truncation anti-goal outranks convenience here.
3. **The OpenRouter catalog**, matched as below.
4. Otherwise: no figures; the picker shows the manual-entry fields inline and the send stays disabled until a context window and an input price are entered (output and cached-input prices are optional; missing output price → the estimate says so and uses the input price; missing cached price → follow-ups priced at the full input price).

**The catalog.** Fetched by the main process, unauthenticated, from `https://openrouter.ai/api/v1/models`; **at most once per 24 hours, and only when the picker opens on a non-local endpoint**. The last good response is cached in `userData` as `ai-model-catalog.json` with its fetch time (machine-local, never in the library). A failed fetch falls back to the cached copy, then to manual entry, and the picker says which it is using and how old it is ("prices from OpenRouter, fetched 3 days ago"). The request carries no book text and no key.

**Matching.** If the endpoint is OpenRouter itself, the model id is the catalog id. Otherwise normalize both sides — lowercase, strip a leading `vendor/`, `.` → `-` — and look for an **exact** match; only if there is none, also strip a trailing `-YYYYMMDD` or `-YYYY-MM-DD` date from both sides and look again. Each stage accepts **exactly one** match; several at the stage that found any → manual entry, with the candidates listed; none at either stage → manual entry. Never guess. The catalog's per-token dollars are what OpenRouter charges; for a direct vendor endpoint they are the vendor's list price in practice, and the picker says "OpenRouter's listed price" rather than claiming to know the vendor's.

**Amended 2026-12-12 (after 0.17.0), owner's call:** _Matching_ read as one stage, with the date stripped before comparing. An undated id such as `gpt-4o` then matched OpenRouter's undated `openai/gpt-4o` and every dated `openai/gpt-4o-YYYY-MM-DD` sibling at once, so it always fell back to manual entry. The exact stage finds the undated row — the same alias the reader is calling — and a dated id such as `claude-sonnet-4-20250514` still reaches an undated catalog row through the date-stripped stage. Several matches at a stage still mean manual entry; nothing is guessed.

### D3 — The chapter list, and where the text comes from

- **Rows** are the book's top-level TOC entries in reading order, each mapped to the spine sections from its own section up to (not including) the next entry's section. Spine sections before the first entry form a **Front matter** row; sections after the last entry belong to the last entry. A book with no usable TOC gets one row per spine section, labelled by the section's first heading or "Section N". _Builder's call:_ whether nested entries are offered as their own rows (top level only is enough for v1).
- **Each row shows** its label and an estimated token count. The counts come from a walk of every section's `createDocument()` → `body.textContent`, the in-book search's own mechanism, run when the picker opens, cancellable, with a progress line ("Measuring 14 of 40 chapters…"). The extracted text is held in memory for the life of the panel and reused for every request; nothing is written to disk.
- **The text that goes** is the selected rows' text in reading order, each preceded by a line `## ‹label›`, whitespace runs collapsed. No truncation, ever: a selection either fits (D6) or is refused.

**Default selection (owner, 2026-12-12): from the start through the chapter the reader is in.** "Whole book" and "None" are one click; any row can be toggled.

### D4 — The conversation carries its turns while the book rung is active

_My call_ (the AI-panel design is single-turn because each question carried its own small context; a conversation about a chapter selection needs its referents). While `book` is active, each request is:

1. `system` — the book rung's own instructions, plus the book block: title, author, the reader's position (chapter label and fraction), **the no-spoilers line (owner, 2026-12-12):** _"The reader is at ‹chapter label›. Don't reveal anything from later chapters unless they ask."_ — included whenever the selection extends past the reader's chapter, then the selected text.
2. The earlier turns of **this book-rung stretch** of the conversation, as alternating `user` / `assistant` messages (answers as they settled; a canceled or failed answer is omitted along with its question).
3. `user` — the new question, with the reader's highlight if any.

The book block is byte-identical across the conversation's requests (same order, same text, the position line frozen at the first send), so a provider's automatic prompt caching can hit on the repeated prefix. _Builder's call:_ whether the renderer resends the text over IPC each turn or the main process holds it for the conversation; either is acceptable because nothing persists.

**Amended 2026-12-12, when slice 2 landed:** item 1 read "the panel's existing instructions, plus the book block". The pointer rung's instructions tell the model to answer from what it knows of the book and not to judge what the reader has read; under shared text that contradicts the text itself and the no-spoilers line. The book rung has its own system prompt (`shared/ask/ask-context.ts`); the decision stands.

### D5 — The estimate

- **Tokens.** No vendor tokenizer. `estimateTokens(text)` = Latin-script characters ÷ 4 + CJK characters (Han, Hiragana, Katakana, Hangul) × 1, rounded up. _Builder's call:_ any refinement that stays vendor-free; the function is pure and tested against two real books of each kind.
- **First send** = (system + selection + question) tokens × input price + an assumed **1,000** output tokens × output price.
- **Each follow-up** = selection tokens × cached-input price (or input price when there is none) + (transcript + question) tokens × input price + 1,000 × output price. The transcript term is computed from the turns as they stand, so later follow-ups estimate slightly higher.
- **The suggested budget** = first send + 10 follow-ups, rounded **up** to the next $0.25.

The estimate is shown, never hidden: the picker's footer reads like _"~182k tokens · about $0.56 to send, then about $0.07 per follow-up (OpenRouter's listed price)"_.

### D6 — The context-window gate

A send is allowed only when `estimate(system + selection + transcript + question) × 1.1 + 4,096 ≤ context window`. The 1.1 covers the heuristic's error; the 4,096 reserves the answer. The gate runs before every request of the conversation, so a long conversation can stop fitting; when it does, the panel says so and offers to start a fresh book conversation (same selection, no earlier turns; the budget and the spend carry over, D7).

In `ai.ask`, a book-rung request is checked against `context window × 4.4` characters instead of `MAX_MESSAGE_CHARS`; every other request, including the phone relay, keeps 200,000. _Builder's call:_ how the request marks itself (an `AskRequest` option set by the panel is enough; the main process recomputes the cap from the resolved model figures rather than trusting a number from the renderer).

### D7 — Approval and the running budget (owner, 2026-12-12: a budget per conversation; ask only above $0.10)

**What "conversation" means here** (_my call_, the safe reading of the owner's "budget per conversation"): **the panel's lifetime**, the same unit AI-panel D8 uses. `spent` and `budget` live in the panel's session state and reset only when the panel closes. Leaving the book rung and re-entering it, changing the selection (allowed: it starts a new book-rung stretch with a new book block and no earlier turns, D4), and D6's fresh book conversation all keep `spent` and `budget`. **The threshold is checked once per panel session**: at most one no-dialog send per panel, and every later entry whose estimate would pass the remaining budget asks. Re-entering can never re-arm $0.10 of unasked spending.

- **Threshold.** If the estimate of the first send plus 10 follow-ups (D5's suggested budget _before_ its rounding up to $0.25) is **≤ the threshold** (default $0.10, setting D10), the first send goes without a dialog and the conversation's budget is the threshold. Otherwise a confirmation shows the first-send cost, the per-follow-up cost and an editable budget prefilled with the suggestion: _"About $0.56 to send these 6 chapters, then about $0.07 per follow-up. Allow up to $1.25 for this conversation?"_ Cancel sends nothing.
- **Spend.** After each answer, `spent += cost(usage)` where `usage` is the stream's final `usage` chunk: `(prompt_tokens − cached_tokens) × input + cached_tokens × cached-input + completion_tokens × output`, with `cached_tokens` read from `prompt_tokens_details.cached_tokens` when present. The request asks for it with `stream_options: { include_usage: true }`.
- **No usage reported** (the endpoint ignores the option): the estimate for that request is added instead, and the spend line says _"estimated"_ from then on.
- **A request that ends without a `usage` chunk** (_my call_). Stopped by the reader, failed partway or timed out **after the endpoint answered with HTTP 2xx**: charge the request's estimated prompt cost (its input tokens at the input price, or the cached-input price for the selection when there is one) plus the output tokens actually streamed (characters ÷ 4) at the output price, and mark the spend line _"estimated"_. A provider usually bills the prompt once it accepts it, so this errs high rather than hiding spend. **Failed before any 2xx** (connection refused, DNS, HTTP 4xx/5xx): charge nothing. `ai.ts` reports which case it was on the terminal event; _builder's call:_ the field's name and shape.
- **The endpoint rejects the option** (an HTTP 400 that names `stream_options`): retry that one request once without it and treat it as "no usage reported". _Builder's call:_ how the rejection is recognized, kept to that one case.
- **Before every follow-up**, if `spent + estimate(next follow-up) > budget`, the panel asks again with the same dialog, prefilled with the larger of the current budget plus the suggested increment (10 more follow-ups, rounded up to $0.25) and `spent` plus the send it quotes plus 10 follow-ups, rounded up to $0.25 — so one approval always covers the send it names and ten after it. Cancel leaves the conversation open and unsent.
- **A local endpoint never asks**: its price is zero.
- **The panel shows** _"$0.47 of $1.25"_ beside the disclosure line while the book rung is active (with _"estimated"_ when it is).

**Amended 2026-12-12, when slice 2 landed:** two sentences above are amended in place; the decisions stand. (1) _Threshold_ read "If the suggested budget (D5) is ≤ the threshold". The suggested budget rounds up to the next $0.25, so every non-zero cost came out at $0.25 or more and the $0.10 default could never be met: "ask only above $0.10" would have meant "always ask". The comparison is now with the unrounded estimate (`gateBookSend` in `shared/ask/book-budget.ts`). (2) _Before every follow-up_ read "prefilled with the current budget plus the suggested increment". After an overspend (a send charged from `usage` above its estimate), or on a new stretch whose first send is larger than the increment, that prefill could sit below the send it quotes, and allowing it would ask again for the same send. The prefill is now the larger of the two (`gateBookSend`'s last step).

### D8 — Disclosure

`PayloadMember` gains `book`. The disclosure line names the selection and its size: _"Sends: title, author, position, question, 6 chapters (~182k tokens) → api.openai.com"_. For the whole book it says _"the whole book (~412k tokens)"_. It renders from the assembled payload as today, so it cannot drift from what is sent.

### D9 — Shape for the phone slice later

The chapter mapping (D3, given a TOC and per-section text lengths), the estimate (D5), the gate (D6), the budget arithmetic (D7) and the catalog matcher (D2) are **pure functions in `shared/ask/`**, with no reader, store or DOM dependency, so a phone slice can call them from the Mac with the Mac extracting the text from the file. Nothing in this design adds to `docs/rest-api.md`.

### D10 — Settings and storage

Three `app_config` keys, documented in `docs/data-contracts.md`'s key list in the same change:

- `ai_book_threshold_usd` — the no-dialog threshold, a decimal string, default `0.10`; shown in Settings → AI.
- `ai_model_overrides` — JSON object keyed by model id: `{ contextWindow?, inputPerMTok?, outputPerMTok?, cachedInputPerMTok? }` (dollars per million tokens, the unit people read prices in). Edited from Settings → AI for the selected model, and inline in the picker when figures are missing. Invalid JSON degrades to "no overrides", logged, never thrown (the rule `theme_tokens` follows).
- No key for the catalog: it is a cache file (D2).

Settings → AI shows, for the selected model: _"Context 1,000,000 tokens · $3.00 in / $15.00 out / $0.30 cached per M — OpenRouter, fetched today"_, with **Edit** to override and **Reset** to drop an override. **Settings never fetches on its own** (_my call_): it shows the cached catalog's figures and their age, or _"No prices yet"_ with a **Fetch prices** button that runs the same once-per-24-hours fetch on demand. The press is the reader causing the request, so the anti-goal holds.

---

## Acceptance criteria

1. With a cloud endpoint and a catalog-matched model, opening _Send chapters…_ lists the book's chapters with token estimates and preselects the start through the reader's chapter.
2. The picker's footer shows the selection's tokens, first-send cost, per-follow-up cost and the price source; changing the selection updates all three.
3. A selection whose gated size exceeds the context window cannot be sent, and the picker says by how much.
4. With the first send plus 10 follow-ups ≤ the threshold (unrounded, D7), the first send goes without a dialog; above it, the dialog appears and Cancel sends nothing. _Amended 2026-12-12, when slice 2 landed:_ it read "With the suggested budget ≤ the threshold", the rounded wording D7's amendment retired.
5. A follow-up carries the book block byte-identical to the first request, plus the earlier turns of the stretch.
6. The spend line updates from the provider's `usage` after each answer; with an endpoint that reports none, it shows "estimated".
7. A follow-up whose estimate would pass the budget asks again before sending.
8. A local endpoint never shows a cost dialog, and refuses to send until a context window is typed.
9. The catalog is fetched at most once per 24 h, never at launch, never from Settings without a press of **Fetch prices**, never for a local endpoint; with the network off, a cached copy is used and its age shown; with no cache, manual entry is offered.
10. A model id that matches zero or several catalog entries is never priced by guess.
11. The disclosure line names the selection and its size before the first send.
12. When the selection extends past the reader's chapter, the system message carries the no-spoilers line; when it does not, it does not.
13. The passage rung and the phone relay still refuse requests over 200,000 characters.
14. _Stop sending the book_ returns the next question to the probe-decided rung with no book text and no earlier turns.
15. A send stopped after the endpoint accepted it adds its estimated prompt cost to the spend line, marked estimated; a send refused before any 2xx adds nothing.
16. Within one panel session, leaving and re-entering the book rung or changing the selection keeps the spend, and no second no-dialog send happens.

Unit tests decide 2, 3, 4, 5, 7, 10, 12, 13, 14, 15 and 16 as pure functions or service cases; 1, 6, 8, 9 and 11 are live checks on an isolated profile against a stub SSE server that can report or omit `usage` (the AI-panel spec's own instrument), plus one real-model run with the owner's OK.

## Slices

1. **Main process:** the catalog service (fetch, cache, match), the overrides and threshold keys, the figures resolver, `stream_options` and the `usage` parse in `ai.ts`, the book-rung cap, IPC through `handle()`. The AI-panel spec's amendment lands here.
2. **Renderer:** the pure functions in `shared/ask/` (D9), the section walk, the picker, the approval dialog, the spend line, the disclosure member, Settings → AI's figures row.
3. **Phone** — its own design: `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md`.

## Left to the builder

Named above where they arise: nested TOC rows (D3); IPC resend vs. main-held text (D4); tokenizer refinements that stay vendor-free (D5); how a book-rung request marks itself (D6); how a `stream_options` rejection is recognized (D7). Also: the picker's layout within the existing side-panel slot (it follows the panel's existing patterns and the theme tokens), and the exact sentences, which follow the app's voice.

## Known limits

- The estimate is a heuristic; a provider's tokenizer can differ by ±20% on English prose and more on code or unusual scripts. The gate's 1.1 factor and the budget's measured spend are what keep that safe.
- OpenRouter's listed price can differ from a vendor's direct price, and neither knows about a negotiated discount or a free tier.
- Provider caching is not guaranteed: a follow-up the provider does not cache costs the full input price. The measured spend shows it; the estimate assumed the cheaper case when a cached price exists.
- Only a loopback endpoint counts as local (D2). An Ollama or LM Studio on another machine, over the LAN or a tailnet, is treated as a cloud endpoint: it is not priced at zero, and if its model name happens to match a catalog row after normalizing, the catalog's context window is used even though the server may run a smaller one, so a long send could be cut short. Ollama-style names (`llama3.1:70b`) do not normalize to OpenRouter's (`meta-llama/llama-3.1-70b-instruct`), and a context window typed in the picker or Settings always wins. _Owner, 2026-12-12:_ local models on this hardware cannot hold a useful window, so the case is theoretical; if it becomes real, the fix is an explicit "runs on my own hardware" switch per endpoint, not address-based detection, which would mark a paid proxy on the LAN as free.
- A book whose text is mostly images (a comic, a scanned PDF the reflow refused) yields little or no text; the picker shows the counts, and a near-zero selection is the visible answer.
