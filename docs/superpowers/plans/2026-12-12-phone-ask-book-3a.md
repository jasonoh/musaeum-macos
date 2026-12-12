# Phone book rung, slice 3a — the text and the chapter list — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Mac can read a book's text in its main process (through the sidecar) and answers `GET /api/books/{id}/ask/chapters` with the phone picker's rows, tokens, figures, price source and threshold.

**Architecture:**

- A new sidecar RPC, `book_sections`, reuses the AZW3 writer's EPUB reader and XHTML parser to return each spine document's text and the flattened table of contents.
- A main-process service resolves the file the phone reads (the EPUB, else the produced reflow), keeps a small stat-keyed cache, and calls that RPC.
- A pure payload builder in `services/api/shape.ts` turns the result into chapter rows through the same `shared/ask/` functions the Mac picker uses.
- The route in `api/rest.ts` stays thin.
- `docs/rest-api.md`, the goldens and `scripts/api-smoke.sh` move in the same slice.

**Tech Stack:** Python 3.12 sidecar (lxml, zipfile), Electron 45 main (TypeScript strict), vitest through `npm test` (Electron-as-Node), pytest from `sidecar/.venv`.

**Spec:** `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md` (P1, P2, P6; AC1, AC2, AC8 for this slice). It depends on the parent spec, `docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` (D2, D3, D5, D9, D10). Invariant docs to read before touching code: `docs/invariants/files-and-deletion.md` (lookup by extension, the `derived/` folder), `docs/invariants/nas-and-catalog.md` (offline mode), `docs/rest-api.md` (the contract, top to bottom), `docs/data-contracts.md` (the sidecar method table).

## Global Constraints

- The chapters route is **GET-only**: `HEAD` and every other method answer the uniform 404 `{"error":"not found"}`. The Methods section's "five JSON routes answer HEAD" stays true.
- The route **never fetches the catalog**. It reads overrides plus the cached catalog only (`getModelFiguresSync()` in `services/ai.ts`), never `getModelFigures({ fetch: true })`.
- Answers:
  - Share offline: **503 `library offline`** with `Retry-After`, through the existing `sendUnavailable(res, 'offline')`, before any file work.
  - Unknown book: **404 `not found`**.
  - Known book with no readable text: **404 `no text`**. That covers no EPUB and no produced reflow, a DRM refusal, and an EPUB with no readable spine.
  - Any other failure (sidecar down, timeout): **500 `internal`**.
- **Which file:**
  - the book's EPUB through `resolveBookFile(bookId, 'epub')` (by extension, invariant 2);
  - else, when `reflowAvailable(book)`, `resolveReflowFile(bookId)`;
  - else none.
  - The route **never starts a reflow pass**.
- Section text equals the DOM's `body.textContent` of the parsed document: all text nodes under `<body>` concatenated in document order, comments and processing instructions excluded, with **no whitespace collapsing and no trimming**. This matches the Mac reader's `measureBook` (`src/lib/book-text.ts`).
- Row tokens are computed exactly as the Mac picker computes them: `estimateTokens(assembleBookText([row], new Set([row.key]), textOf))` (`src/components/reader/AskBookPicker.tsx:147`).
- `priceSource` is `describeFigureSource(figures, now)` in its **long** form (the picker footer's, not Settings' `short`).
- Additive contract: `apiVersion` stays 1. The same slice changes `docs/rest-api.md`, the goldens in `electron/main/services/api/shape.test.ts` and `scripts/api-smoke.sh`.
- Business logic lives in `electron/main/services/`; the route only wires (invariant 8). A failed read never throws out of a request (invariant 12).
- Every new test is proven able to fail. Run a scripted single-point break of the code it guards, and confirm that only this test fails. Restore by rewriting the saved original file, never by `git checkout`.
- Mac pre-push: `npm run typecheck`, `npm run lint`, `npx prettier --check` on the touched files, the full `npm test` (never `npx vitest`). Sidecar: `sidecar/.venv/bin/pytest -q` from `sidecar/`.
- Prettier's `^<` count on a touched doc must not rise. Markdown prose is not hard-wrapped.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rulings carried into this plan (my calls, made while planning)

- **R1, `figures`:**
  - `null` when no model is set, or when the resolved figures' `source` is `'none'`.
  - Otherwise the four numbers `contextWindow`, `inputPerMTok`, `outputPerMTok`, `cachedInputPerMTok`, any of which may be `null`. A local endpoint with no typed window has `contextWindow: null`, which is how the phone learns it cannot send (parent AC8).
  - `model` is the resolved model id or `null`.
  - With no model set the route still answers 200; the phone already hides Ask when `health.ai.available` is false.
- **R2, `priceSource`:** `null` exactly when `figures` is `null`.
- **R3, refusals:** a refusal in the sidecar (DRM, no readable spine) is answered as `{ "error": "<sentence>" }` rather than raised, the convention `tts_synthesize` already follows. The main process maps it to `404 no text` and logs the sentence. A raised error or a timeout stays a rejection, which becomes 500.
- **R4, the XHTML parser:** `conversion/azw3/markup.py`'s private `_parse` is renamed to the public `parse_xhtml` (one caller, in the same file) so the new module can use it.
- **R5, the price-source sentence:** `describeFigureSource` moves from `src/lib/figures-text.ts` to `shared/ask/figures-text.ts`, so the main process can compose it. This is a pure move with the same test count.
- **R6, the cache:** 4 entries, keyed by `path`, `mtimeMs` and `size` from one `fs.stat`. A stat that disagrees with the entry replaces it. The oldest entry is evicted first.

## Review Focus

1. **A book holding both a PDF and an EPUB** must be read from the EPUB. `reflowAvailable` is false for it, so the reflow branch must not be reached. (Test in Task 3.)
2. **A PDF-only book whose reflow has never been produced** must answer `404 no text` immediately, and must neither start a pass nor call `reflow.ensure`. (Test in Task 4.)
3. **The file changing on disk between two requests** (a re-import, a reflow re-run after a converter bump) must re-read. A cache keyed by path alone would serve stale text and stale counts. (Test in Task 3.)
4. **A TOC entry with a `#fragment`, or one pointing at a spine document that could not be read,** must still resolve or be skipped. The fragment is stripped before the spine lookup; an unresolvable entry is skipped by `buildChapterRows`. The route must never 500 on either. (Test in Task 4.)
5. **A chapter in a legacy encoding** (an XML declaration with `windows-1252`, or a `<meta charset>` over non-UTF-8 bytes) must decode through `markup_text`, as the AZW3 writer does, never by assuming UTF-8. (Test in Task 1.)

---

### Task 1: The `book_sections` sidecar RPC

**Files:**

- Create: `sidecar/extractors/book_sections.py`
- Modify: `sidecar/conversion/azw3/markup.py` (rename `_parse` → `parse_xhtml`, R4)
- Modify: `sidecar/main.py` (method table)
- Modify: `docs/data-contracts.md` (sidecar method table, after `reflow_pdf`'s row; a one-line detail entry like `tts_synthesize`'s)
- Test: `sidecar/tests/test_book_sections.py`

**Interfaces:**

- Produces, Python: `book_sections(path: str) -> dict`. On success it returns `{"sections": [{"href": str, "text": str}], "toc": [{"label": str, "href": str, "depth": int}]}`; on a refusal, `{"error": str}`.
- `href` values are zip paths as `read_epub` gives them. Section hrefs carry no fragment; TOC hrefs keep any `#fragment`.
- `toc` is depth-first, with `depth` 0 for top-level entries.
- Produces, RPC: method `book_sections`, params `{ "path": str }`.

- [ ] **Step 1: Write the failing tests** in `sidecar/tests/test_book_sections.py`, building books with `tests.azw3_kf8.build_epub` and `xhtml`:

```python
def test_sections_are_the_spine_in_order_with_body_text(tmp_path):
    path = build_epub(tmp_path / "b.epub",
        chapters=[("c1.xhtml", xhtml("<h1>One</h1><p>first  para</p>\n<p>second</p>")),
                  ("c2.xhtml", xhtml("<p>two</p>"))])
    out = book_sections(str(path))
    assert [s["href"] for s in out["sections"]] == ["OEBPS/c1.xhtml", "OEBPS/c2.xhtml"]
    assert out["sections"][0]["text"] == "Onefirst  para\nsecond"   # textContent: no collapsing, no trim
    assert out["sections"][1]["text"] == "two"

def test_the_toc_is_flattened_depth_first_and_keeps_fragments(tmp_path):
    path = build_epub(tmp_path / "b.epub",
        chapters=[("c1.xhtml", xhtml("<p>a</p>")), ("c2.xhtml", xhtml("<p>b</p>"))],
        toc=[("One", "c1.xhtml", [("Inner", "c1.xhtml#x", [])]), ("Two", "c2.xhtml", [])])
    assert book_sections(str(path))["toc"] == [
        {"label": "One", "href": "OEBPS/c1.xhtml", "depth": 0},
        {"label": "Inner", "href": "OEBPS/c1.xhtml#x", "depth": 1},
        {"label": "Two", "href": "OEBPS/c2.xhtml", "depth": 0}]

def test_comments_and_head_text_are_not_section_text(tmp_path):
    path = build_epub(tmp_path / "b.epub",
        chapters=[("c1.xhtml", xhtml("<p>kept<!-- dropped --></p>", title="not body"))])
    assert book_sections(str(path))["sections"][0]["text"] == "kept"

def test_a_legacy_encoding_decodes_by_its_declaration(tmp_path):
    body = '<?xml version="1.0" encoding="windows-1252"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body><p>caf\xe9 \x93q\x94</p></body></html>'
    path = build_epub(tmp_path / "b.epub", chapters=[("c1.xhtml", body)])
    assert book_sections(str(path))["sections"][0]["text"] == "café “q”"

def test_a_malformed_chapter_still_yields_its_text(tmp_path):
    path = build_epub(tmp_path / "b.epub", chapters=[("c1.xhtml", "<html><body><p>open<p>shut</body></html>")])
    assert book_sections(str(path))["sections"][0]["text"] == "openshut"

def test_a_drm_book_is_a_refusal_not_a_raise(tmp_path):
    # an encryption.xml naming a non-font algorithm, as test_azw3_epub.py builds one
    ...
    assert set(book_sections(str(path))) == {"error"}

def test_the_rpc_is_registered():
    import main
    assert "book_sections" in main.METHODS
```

`build_epub` writes each chapter as UTF-8 text. For the encoding case, write the bytes directly: either extend the helper with an optional `raw: dict[str, bytes]`, or copy the zip and replace the member (builder's call). Whatever you do, the stored bytes must be windows-1252. Copy the DRM fixture's construction from `sidecar/tests/test_azw3_epub.py`.

- [ ] **Step 2: Run them; expect failure**

Run: `cd sidecar && .venv/bin/pytest -q tests/test_book_sections.py`
Expected: FAIL with `ModuleNotFoundError: No module named 'extractors.book_sections'`.

- [ ] **Step 3: Implement**
- In `markup.py`, rename `_parse` to `parse_xhtml` and update its one caller (`markup.py:184`).
- In `book_sections.py`, call `read_epub(path)`. For each spine path, `parse_xhtml(epub.files[p], warnings, p)` gives a root; find `body`, strip comments and processing instructions (`etree.strip_elements(body, etree.Comment, etree.ProcessingInstruction, with_tail=False)`), and join `body.itertext()`. A document with no `body` yields `""`.
- Flatten `epub.toc` (`TocEntry.title/href/children`) depth-first.
- Catch `ValueError`, which `read_epub` raises for DRM and for no readable spine, plus `zipfile.BadZipFile`, and return `{"error": str(e)}`.
- Register `"book_sections": lambda p: book_sections(p["path"])` in `main.py` on the shared pool, with a comment saying it reads only and writes nothing.

- [ ] **Step 4: Run the new tests and the whole sidecar suite**

Run: `cd sidecar && .venv/bin/pytest -q`
Expected: all pass. The baseline is 574 passed plus whatever the new file adds; any skip count matches the baseline's.

- [ ] **Step 5: Prove each new test can fail.** Script one break per test and confirm only that test fails. The breaks:
  - drop the comment strip;
  - `.strip()` the text;
  - read `root` instead of `body`;
  - give every TOC entry `depth=0`;
  - decode with `utf-8` instead of `markup_text`;
  - raise instead of returning `{"error"}`;
  - drop the registration.

  Restore each break by rewriting the saved original file.

- [ ] **Step 6: Document and commit.** Add a `docs/data-contracts.md` row: ``| `book_sections` | A book's spine text and flattened TOC, for the phone's book rung (read-only) |``. Add a detail line with params `{ path }` and result `{ sections: [{ href, text }], toc: [{ label, href, depth }] }` or `{ error }`.

```bash
git add sidecar/extractors/book_sections.py sidecar/conversion/azw3/markup.py sidecar/main.py sidecar/tests/test_book_sections.py docs/data-contracts.md
git commit -m "feat(sidecar): book_sections reads a book's spine text and TOC for the phone's book rung"
```

---

### Task 2: Move the price-source sentence to `shared/ask/`

**Files:**

- Move: `src/lib/figures-text.ts` → `shared/ask/figures-text.ts`
- Move: `src/lib/figures-text.test.ts` → `shared/ask/figures-text.test.ts`
- Modify: `src/lib/ask-book.ts`, `src/components/reader/AskBookPicker.tsx`, `src/components/settings/AiFiguresRow.tsx` (import from `@ask/figures-text`)

**Interfaces:**

- Produces: `describeFigureSource(f: ModelFigures, now: number, opts?: { short?: boolean }): string` and `isLocalFigures(f: ModelFigures): boolean`, importable as `@ask/figures-text` from main and renderer.

- [ ] **Step 1: Record the baseline.** Run `npm test > <workspace>/t2-before.log 2>&1` and note the file and test counts.
- [ ] **Step 2: `git mv` both files.** Fix the moved file's own imports so they resolve from `shared/ask/`: `@shared/ai-figures.types` stays; `@ask/book-cost` becomes `./book-cost`, as the sibling modules import each other. Update the three importers. Check that the test file's include glob covers `shared/ask/*.test.ts`; the existing `shared/ask/model-figures.test.ts` shows it does.
- [ ] **Step 3: Verify.** `npm run typecheck && npm run lint && npm test`.
      Expected: the same file count and the same test count as Step 1. A pure move adds nothing.
- [ ] **Step 4: Commit.** `git commit -m "refactor(ask): move describeFigureSource to shared/ask so the main process can say it"`. No break proof is needed: no test is new.

---

### Task 3: The main-process book-text service

**Files:**

- Create: `electron/main/services/book-sections.ts`
- Test: `electron/main/services/book-sections.test.ts`

**Interfaces:**

- Consumes: `resolveBookFile`, `resolveReflowFile` (`services/book-bytes.ts`); `getBook` (`services/db`); `reflowAvailable` (`@shared/book.types`); `sidecar.call` (`services/sidecar`). From Task 1: the `book_sections` RPC.
- Produces:

```ts
export interface BookSections {
  sections: { href: string; text: string }[]
  toc: { label: string; href: string; depth: number }[]
}
export type BookSectionsResult =
  { ok: true; value: BookSections } | { ok: false; reason: 'unknown-book' | 'no-text' }
/** Rejects only on a sidecar failure (down, timeout, a raised error); every refusal resolves. */
export function readBookSections(bookId: string): Promise<BookSectionsResult>
export function resetBookSectionsCacheForTests(): void
export const BOOK_SECTIONS_TIMEOUT_MS = 60_000
export const BOOK_SECTIONS_CACHE_SIZE = 4
```

- [ ] **Step 1: Write the failing tests.** Follow `electron/main/api/rest.reflow.test.ts`'s setup: mock `../services/sidecar` and `nas-manager.isOnline`, use a temp library root through `nas.setLibraryRoot`, and real `db.insertBook(makeBook(...))`. Cases:
  - `an unknown book is unknown-book, and the sidecar is never asked`
  - `a book with an EPUB is read from the EPUB` (`call` receives `('book_sections', { path: <realpath of books/b1/Book.epub> }, BOOK_SECTIONS_TIMEOUT_MS)`)
  - `a book with both a PDF and an EPUB is read from the EPUB` (Review Focus 1)
  - `a PDF-only book with a produced reflow is read from derived/reflow.epub`
  - `a PDF-only book with no produced reflow is no-text, and the sidecar is never asked` (Review Focus 2)
  - `a sidecar refusal ({ error }) is no-text, and the sentence is logged` (`console.warn` spied)
  - `a sidecar rejection rejects` (so the route answers 500)
  - `a second read of an unchanged file is served from the cache` (`call` once)
  - `a file whose mtime or size changed is read again` (Review Focus 3: rewrite the file with different bytes and `utimes` it forward; `call` twice)
  - `the cache holds four books and evicts the oldest` (read five, then re-read the first: `call` six times)

- [ ] **Step 2: Run; expect failure.** `npm test -- electron/main/services/book-sections.test.ts` (the repo's script passes the path through). Expected: the module is not found.

- [ ] **Step 3: Implement `readBookSections`.**
  1. `getBook(bookId)`; when it returns nothing, answer `unknown-book`.
  2. Choose the path:
     - if `formats` includes `epub` → `resolveBookFile(id, 'epub')`;
     - else if `reflowAvailable(book)` → `resolveReflowFile(id)`;
     - else `null`.
  3. A `null` path is `no-text`.
  4. `fs.stat` the path, then do the cache lookup under R6.
  5. Call `sidecar.call<BookSections | { error: string }>('book_sections', { path }, BOOK_SECTIONS_TIMEOUT_MS)`.
  6. An `{ error }` answer logs `[book-sections] <id>: <sentence>` (through `forLog` from `services/api/log-safe`) and answers `no-text`.
  7. Cache successes only.

- [ ] **Step 4: Run.** The new file passes, then the full `npm test`.
- [ ] **Step 5: Prove each case can fail.** One break per case, each caught only by its own case:
  - skip the unknown check;
  - prefer the reflow over the EPUB;
  - drop the `formats` check;
  - skip the reflow branch;
  - reach for the reflow without checking `reflowAvailable`;
  - return `{ ok: true }` on `{ error }`;
  - swallow the rejection;
  - disable the cache;
  - key the cache on the path only;
  - make the cache size infinite.

  Where one break trips two cases, narrow the break, as #188's undated case was narrowed.

- [ ] **Step 6: Commit.** `git commit -m "feat(api): read a book's text in the main process for the phone's book rung"`

---

### Task 4: The chapters route, its payload, and the contract

**Files:**

- Modify: `electron/main/services/api/shape.ts`: `chaptersPayload`, `ChaptersPayload`, and a new `API_ERRORS.noText = 'no text'`
- Modify: `electron/main/services/api/routes.ts`: `matchBookChaptersPath`
- Modify: `electron/main/api/rest.ts`: the route, plus the route list in its header comment
- Test: `electron/main/services/api/shape.test.ts`: the golden `ask-chapters`, plus payload cases
- Test: `electron/main/services/api/routes.test.ts`: matcher cases
- Create test: `electron/main/api/rest.chapters.test.ts`, the route over the real `book-sections` service with the sidecar mocked, as `rest.reflow.test.ts` does
- Modify: `docs/rest-api.md`, `scripts/api-smoke.sh`

**Interfaces:**

- Consumes:
  - Task 3: `readBookSections(id)`.
  - Task 2: `describeFigureSource`.
  - `services/ai.ts`: `resolveModel()`, `resolveBaseUrl()`, `isLoopback()`, `getModelFiguresSync()`, `resolveBookThreshold()`.
  - `shared/ask/book-chapters.ts`: `buildChapterRows`, `assembleBookText`.
  - `@ask/book-cost`: `estimateTokens`.
- Produces:

```ts
export interface ChapterWireRow {
  key: string
  label: string
  href: string
  tokens: number
}
export interface ChaptersPayload {
  chapters: ChapterWireRow[]
  model: string | null
  figures: {
    contextWindow: number | null
    inputPerMTok: number | null
    outputPerMTok: number | null
    cachedInputPerMTok: number | null
  } | null
  priceSource: string | null
  isLocal: boolean
  thresholdUsd: number
}
export function chaptersPayload(input: {
  sections: BookSections
  model: string | null
  figures: ModelFigures | null // null when no model is set
  isLocal: boolean
  thresholdUsd: number
  now: number
}): ChaptersPayload
/** `/api/books/{id}/ask/chapters` → the decoded id, else null. */
export function matchBookChaptersPath(pathname: string): string | null
```

A row's `href` is its first section's `href`. `sectionIndexOf` for `buildChapterRows` strips a `#fragment` and returns the spine index of the remaining path, or `null` when the spine does not hold it.

- [ ] **Step 1: Write the failing tests.**
  - `routes.test.ts`:
    - `matchBookChaptersPath` decodes the id;
    - it answers null for `/api/books/x/ask`, `/api/books/x/ask/chapters/y`, `/api/books//ask/chapters` and a malformed escape;
    - `matchBookPath` still answers null for the chapters path, since it has extra segments.
  - `shape.test.ts`, payload cases:
    - Rows come from the TOC, with `Front matter` before the first entry.
    - A TOC entry with a `#fragment` resolves to its document.
    - An entry naming a document not in the spine is skipped (Review Focus 4).
    - A book with no TOC gets one `Section N` row per document.
    - `tokens` equals `estimateTokens` over the row's assembled text.
    - `figures` and `priceSource` are both `null` with no model, and both `null` for `source: 'none'` (R1, R2).
    - A local endpoint's figures carry `contextWindow: null` when none was typed.
    - `priceSource` is the long form (`OpenRouter's listed price, fetched today`).
  - `shape.test.ts`, golden: add `'ask-chapters'` to `PAYLOADS`, built from a fixed `sections` and `figures` input and a fixed `now`. Extend the route-name case so the document contains `/api/books/{id}/ask/chapters`.
  - `rest.chapters.test.ts`:
    - `GET` answers 200 with the payload for an EPUB book.
    - `HEAD` answers 404 `not found`, and so does `POST`.
    - Offline answers 503 `library offline` with `Retry-After`, and the sidecar is never asked.
    - An unknown book answers 404 `not found`.
    - A PDF-only book with no produced reflow answers 404 `no text`, `reflow.ensure` is never called, and no `derived/` folder appears.
    - A sidecar `{ error }` answers 404 `no text`.
    - A sidecar rejection answers 500 `internal`.
    - The route never fetches the catalog: spy `ai-catalog.ensureCatalogOutcome`, and stub global `fetch` to fail if called.
    - No model set answers 200 with `model: null, figures: null, priceSource: null`.

- [ ] **Step 2: Run; expect failure.** The three test files fail on missing exports and missing doc text.

- [ ] **Step 3: Implement.**
  - `chaptersPayload` and the matcher, as specified.
  - In `rest.ts`, before the `matchBookPath` block, match the chapters path:
    1. A method other than `GET` falls through to the uniform 404.
    2. `!nas.isOnline()` → `sendUnavailable(res, 'offline')`.
    3. `await readBookSections(id)`:
       - `unknown-book` → 404 `notFound`;
       - `no-text` → 404 `noText`;
       - otherwise `sendJson(res, 200, chaptersPayload({...}))`, with `figures` set to `model ? getModelFiguresSync() : null`, `isLocal` to `isLoopback(resolveBaseUrl().value)`, `thresholdUsd` to `resolveBookThreshold()` and `now` to `Date.now()`.
    4. A rejection reaches the router's existing `catch` → 500.

- [ ] **Step 4: Update the contract** in `docs/rest-api.md`:
  - **Status paragraph:** one sentence saying the chapters route landed as slice 3a of the phone book rung (`docs/superpowers/specs/2026-12-12-phone-ask-book-design.md`) and is additive.
  - **Methods:** one sentence: `GET /api/books/{id}/ask/chapters` is GET-only; a `HEAD` would read the whole book to learn a length.
  - **Routes table:** a row `GET /api/books/{id}/ask/chapters | the book's chapters with their size, and the model's figures, for the phone's book rung | 200, 401, 404, 500, 503`.
  - **New `### GET /api/books/{id}/ask/chapters` section:**
    - What the route answers, and that it never fetches the catalog.
    - Which file it reads (the EPUB, else the produced reflow), and that it never starts a reflow.
    - The `json payload=ask-chapters` golden, byte-identical to the test's.
    - A field table: `chapters` (and `key`, `label`, `href`, `tokens`), `model`, `figures`, `priceSource`, `isLocal`, `thresholdUsd`.
    - Its answers, including `404 no text`.
    - That `tokens` is an estimate and can differ a few percent from the Mac reader's own count for the same selection (design _Known limits_).
  - **Refusal table:** add `no text`, so the "names every refusal word" case passes.
- [ ] **Step 5: Update `scripts/api-smoke.sh`.** Inside the existing `if [ -n "$UPLOAD_ID" ]` area, after the upload's read-back, check:
  - `GET /api/books/$UPLOAD_ID/ask/chapters` answers 200;
  - the fixture (one chapter, no TOC) yields exactly one row labelled `Section 1` with `tokens` > 0;
  - `thresholdUsd` is a number;
  - `HEAD` of that path answers 404;
  - `GET /api/books/no-such-book/ask/chapters` answers 404.

  Use the script's existing `request` and `check` helpers.

- [ ] **Step 6: Run** the full `npm test`, typecheck, lint, and `prettier --check` on every touched file. Then run the smoke script against an isolated profile, following the script's own header for how to launch it (isolated profile, `GOOGLE_BOOKS_API_KEY` unset). Expected: every line PASS, including the new ones.
- [ ] **Step 7: Prove each new test can fail.** One scripted break per case, each caught only by its own case. Examples:
  - answer `HEAD`;
  - read before the offline check;
  - map `no-text` to `notFound`;
  - call `getModelFigures({ fetch: true })`;
  - use the short `priceSource`;
  - skip the fragment strip;
  - give `figures` a value when `source` is `'none'`;
  - drop `noText` from the doc's refusal table (the doc case);
  - change one golden value in the doc (the golden case).
- [ ] **Step 8: Commit.** `git commit -m "feat(api): GET /api/books/{id}/ask/chapters lists a book's chapters and the model's figures for the phone"`

---

### Task 5: Record the slice

**Files:** `tasks.md` (the Ask-with-book-text entry), `docs/superpowers/specs/2026-12-12-phone-ask-book-design.md` (Status), `docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md` (Status line's phone sentence).

- [ ] **Step 1:** In `tasks.md` and both Status lines, record that 3a is built: the branch, the commit range, the sidecar and vitest counts from the final runs, and the smoke result. Mark 3b and 3c as next. Any ruling the build added goes in the design's Status as a dated note, not as a silent edit. Confirm Prettier's `^<` count on `tasks.md` has not risen (the baseline is 10).
- [ ] **Step 2:** Commit with `git commit -m "docs(ask): record phone slice 3a"`.

No CHANGELOG bullet: nothing in 3a is visible to a person until 3c ships. 3c's PR carries the feature's bullet.
