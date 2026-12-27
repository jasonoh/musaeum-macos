# Design: bulk metadata edit and multi-author editing

**Date:** 2026-12-10
**Status:** Approved, not started. The owner answered all nine open questions on 2026-12-10 with the recommended option, (a) in each, so every _Recommended_ below is the decision and every "if Q… =" condition takes its (a) branch. Bulk edit (B1–B4) ships first, multi-author (M1–M2) after, independently.
**Scope:** The two metadata-editor gaps `tasks.md:38` and `tasks.md:40` deferred on 2026-12-08 until a spec exists. (1) A **bulk edit** modal on the selection panel: add and remove tags, set or clear a series, set the read status, across the selected books. (2) **Multi-author editing**: a list editor for a book's authors in `BookEditor`, and the sort key that makes a co-authored book sort under its first author's surname. Deliberately not: bulk title, author, description, identifiers or cover; an undo journal; a structured author column or join table; per-co-author facets, OPDS trees or REST filters; keeping co-authors at ingest. Each is under _Rejected and deferred_ with the condition that would revive it.
**Depends on:** the selection work (`docs/superpowers/specs/2026-08-14-multi-book-selection-design.md`, which named this feature as its one deferred action), per-field claims (`docs/superpowers/specs/2026-09-20-field-overrides-design.md`, `docs/superpowers/specs/2026-09-20-portable-decisions-design.md`), the editor rules in `docs/invariants/settings-and-editing.md`.
**Interacts with:** `services/library-edit.ts`, `services/bulk-hydrate.ts` (the job shape to mirror, and a writer to exclude), `services/field-overrides.ts`, `services/reading-state.ts`, `services/catalog.ts` (coalesced upserts), `SelectionPanel`, `BookEditor`, `sortableAuthor`.
**Invariants:** none bends. Each one the work passes near is walked in _Impact_. **No edit to `CLAUDE.md` is implied.** Edits to invariant docs _are_ implied (listed in _Impact_); this spec does not make them.

---

## What already exists, read off the tree

### The single-book write, which bulk edit must not simply loop over

`library:updateBook` is a thin handler (`electron/main/ipc/library.ts:43-45`, preload `electron/preload/index.ts:23`) over `libraryEdit.updateBook` (`electron/main/services/library-edit.ts:19-47`). Its order is load-bearing and, per book, is:

1. `nas.assertOnline()` (`:20`; the throw is `nas-manager.ts:114-125`).
2. `before = db.getBook(id)` (`:24`) — the row the diff is measured against.
3. `db.updateBook(id, updates)` (`:25`; `db.ts:767-794`). It derives `sortTitle` / `authorSort` when a patch moves `title` / `author` and names no key (`:773-778`, invariant 4 at the write primitive), JSON-encodes `tags` (`:785`), and bumps `last_modified`.
4. `readingState.noteStatusChange` (`:30`; `reading-state.ts:71-75`) — stamps `read_status_at` only when `readStatus` is in the patch _and differs from `before`_.
5. `fieldOverrides.markFromPatch` (`:33`; `field-overrides.ts:43-66`) — claims each `HydratedField` whose column the patch moved. `HYDRATED_KEY_FIELD` (`src/types/metadata.types.ts:121-138`) holds `tags`, `seriesName` / `seriesIndex` / `seriesTotal` and `author`, and holds **neither `readStatus` nor `rating`** — a status or rating change is never a claim.
6. `importer.writeMetadataJson` (`:39`), **then** `librarySync.upsertCatalog([book])` (`:40`), **then** `bookFiles.renameToTitle` (`:44`), then `broadcast('libraryChanged')` (`:46`). Invariant 1's order, and invariant 6's rename — which a patch with no `title` does not need, but which this function runs and which costs a directory listing over SMB.

The renderer's `libraryChanged` handler is `load()` (`src/hooks/useLibrary.ts:46`), a whole-library read (115 ms for 7000 books, `CLAUDE.md`'s Performance Targets). So a loop of N `updateBook` calls is N metadata.json writes, N directory listings, up to N catalog writes and N full library reloads. `catalog.ts:216-242` coalesces upserts that arrive while a write is queued, which bounds the catalog cost; nothing bounds the other three. This is the argument `bulk-hydrate.ts:12-23` already made for the re-fetch job, and it holds again.

### The job to mirror

`services/bulk-hydrate.ts` is the repo's one bulk job with progress: sequential, one at a time (`:87-88` throws when `running`), `nas.assertOnline()` at start (`:89`), cancellable (`:78-80`; the book in flight finishes), stops with `stopped: 'offline'` when the library drops mid-run (`:119-122`) rather than reporting N failures, per-book failures counted and carried as `lastError` (`:144-155`), progress broadcast after every book (`:158`), and one `writeFullCatalog()` plus one `libraryChanged` in `finally` (`:160-169`). Its report type is `BulkHydrateProgress` (`src/types/metadata.types.ts:193-211`); the renderer shows progress in `StatusBar`, and summarizes once at the end through a toast (`src/hooks/useLibrary.ts:70-78`, `describeBulkHydrate`, `src/lib/metadata-feedback.ts:113`). `book-delete.deleteBooks` is the other batched action (`docs/invariants/files-and-deletion.md`, _Bulk actions_): a failure never aborts the rest, and failed books stay selected.

### The selection panel and the editor's only-changed rule

`SelectionPanel` (`src/components/library/SelectionPanel.tsx:28-216`) is the 2+ selection's surface: _Refresh metadata_ (`:131-138`), _Add to Shelf…_ (`:141-149`), _Delete N books…_ (`:204-211`), and under them `actBlocked`, the main process's sentence for why actions are disabled (`:38`, `:212`). Every action is `disabled={!online}`. There is no edit action, by design: the selection design lists "Edit metadata" among the per-book actions that are _absent, not disabled_ for a multi-selection (`2026-08-14-multi-book-selection-design.md:92`; `docs/invariants/files-and-deletion.md`, _Bulk actions_).

`BookEditor` sends only what the person changed, **measured against the book as the panel opened, never the live row** (`editsSince`, `src/lib/book-form.ts:139-141`; the 2026-10-11 defect behind it is in `docs/invariants/settings-and-editing.md`, _Editing metadata by hand_). Tags are a comma-separated string split on save (`book-form.ts:24`, `:102-105`). Save is disabled offline and shows `saveBlocked` (`BookEditor.tsx:41`, `:301-303`, `:315`).

### Where the one-author-string limitation lives, layer by layer

`metadata.json` is **not** the limitation, and it is also not evidence of multi-author support. `docs/data-contracts.md:19-21` documents `"authors": [ … ]`, and `catalog.ts:289-294` types it as an array. But every writer and reader of the array treats it as holding one name:

| Layer                  | What it does                                                                                                                                                                                                                                                                            | Where                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| SQLite                 | one `author TEXT` and one `author_sort TEXT`; both are FTS columns (with `tags`), and `author` is indexed                                                                                                                                                                               | `electron/main/schema/migrations/001_initial.sql:5-6`, `:32`, `:35`, `:41-54` |
| `Book`                 | `author: string \| null`, `authorSort: string \| null`                                                                                                                                                                                                                                  | `src/types/book.types.ts:173-174`                                             |
| `metadata.json` writer | emits `authors: book.author ? [{ name: book.author, sort: book.authorSort }] : []` — at most one element, whose `name` holds the whole string                                                                                                                                           | `importer.ts:724`                                                             |
| `metadata.json` reader | `json.authors?.[0]` only, for the name and the sort                                                                                                                                                                                                                                     | `catalog.ts:361-362`                                                          |
| Ingest                 | takes `authors[0]` for the row, the sort key and the duplicate gate                                                                                                                                                                                                                     | `importer.ts:205`, `:299`; hydration `:617-621`                               |
| The sidecar            | the merge keeps the winning source's whole `authors` list (`pipeline/conflict.py:130-135`; Google Books returns one entry per name, `fetchers/google_books.py:156`), but conflict detection compares `[0]` (`conflict.py:44`, `:112`) and the main process then drops all but the first | as cited                                                                      |
| The editor             | one text input, one string (`BookEditor.tsx:190-202`; `book-form.ts:14-15`, `:63-64`, `:85`, `:93`)                                                                                                                                                                                     | as cited                                                                      |

So **a co-author is already representable by hand — type "A & B" — and the representation is a joined string.** Three things read that string back as names, all through one heuristic, `splitAuthors` (`book.types.ts:536-547`: splits on `&`, `;` and the word _and_, never on a single comma): the detail panel's per-name links (`BookDetail.tsx:34-43`), the `coAuthor` filter (`db.ts:102-108`, `:360-362`; `book.types.ts:377-384`; set from `library.store.ts:334`), and the SQL function behind it. Everything else treats the string as one opaque value. **The real defects are narrower than "the schema keeps one string":**

1. **A co-authored string has no sort key worth the name.** `sortableAuthor` returns a string containing `,`, `&` or the word _and_ between spaces as it is (`book.types.ts:554-556`), so "Neil Gaiman & Terry Pratchett" sorts under _N_, not _G_. It also does not guard `;`: "A; B" falls through to the surname-inversion branch. (Read off the function, not run — see _Not verified_.)
2. **The editor offers no structure.** A person who wants two authors has to know the separator the splitter honors.
3. **Ingest truncates.** A fetch that returns two authors writes one (`importer.ts:617-621`). This is a separate behavior, and changing it changes which sidebar entry a book is filed under; see Q8.

### Every consumer of `author`, so the blast radius is on the page

| Consumer                 | Treatment today                                                                                                                                                                                                                                                      | Where                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Sort                     | `COALESCE(author_sort, author) COLLATE NOCASE`                                                                                                                                                                                                                       | `db.ts:302`                                                                                                                |
| Search                   | FTS column `author`                                                                                                                                                                                                                                                  | `001_initial.sql:35`                                                                                                       |
| Sidebar facet and counts | exact stored string, `GROUP BY author`                                                                                                                                                                                                                               | `db.ts:351-353`, `:935-937`                                                                                                |
| `coAuthor` filter        | `splitAuthors` inside a registered SQL function                                                                                                                                                                                                                      | `db.ts:104-108`, `:360-362`                                                                                                |
| Duplicate gate           | `norm(author)` string equality                                                                                                                                                                                                                                       | `db.ts:887-901`                                                                                                            |
| REST payload             | `author: string \| null`; `?authors=` is the exact-string filter                                                                                                                                                                                                     | `services/api/shape.ts:203`, `:252`; `services/api/query.ts:87-88`                                                         |
| OPDS                     | one `<author><name>` per entry; the authors tree names the exact string, so "a co-author string is one entry" (a stated O2 limit)                                                                                                                                    | `services/opds/feed.ts:292`; `services/opds/browse.ts:250`; `docs/invariants/settings-and-editing.md`, _Known limits (O2)_ |
| Kindle presence          | a word-order-insensitive token bag (`device-manager.ts:560-570`) compared to a device file's author (`:609-611`); the converter writes one EXTH 100 record per name in the EPUB's own OPF, not the library row (`sidecar/conversion/azw3/writer.py:282`, `:312-313`) | as cited                                                                                                                   |
| Ask (the reader's model) | `book.author` string                                                                                                                                                                                                                                                 | `services/api/ask.ts:200`                                                                                                  |
| Conflict queue           | the `author` field of a conflict is `[0]` of each candidate                                                                                                                                                                                                          | `services/conflicts.ts:16`; `sidecar/pipeline/conflict.py:44`                                                              |

The REST and OPDS rows are the reason this spec's recommended design changes **no wire shape** (D11): the iOS client is built against `docs/rest-api.md`, and an OPDS client (the Palma) against the feeds.

### Not true today, and inside this feature rather than free

- No service call writes more than one book's edit. There is no batched write primitive; `db.updateBook` is per id.
- There is no modal on the selection panel, no `ui.store` request for one, and no progress channel for it.
- `BookFilters.tags` matches _any_ of the selected tags (`db.ts:379-384`), so a bulk-added tag is findable immediately through the existing sidebar — no filter work is needed.

---

## Decisions

### Bulk edit

#### D1 — The modal's fields: add tags, remove tags, set or clear a series, set the read status

**Decision:** four independent sections, each off until touched. _Add tags_ (a tag-entry field), _Remove tags_ (the union of the selection's tags, each shown with how many of the selected books carry it), _Series_ (a name field with a _Clear series_ toggle; no index field), _Read status_ (unread / reading / read). An untouched section sends nothing, and with nothing touched Apply is disabled. This is the backlog's three actions plus _remove tags_, without which add-only is a ratchet.
**Why:** it is exactly the backlog's list (`tasks.md:38`). The "only changed fields" rule of `BookEditor` becomes "only touched sections", the same discipline one level up: the modal produces a list of **operations**, never a form of values, because a value form would write the same tag list over books whose lists differ — the clobber `editsSince` exists to prevent.
**Rejected:** _Replace all tags_ (a destructive default applied to N books where add + remove already expresses every intent; revival in _Rejected and deferred_). A _rating_ section: cheap, but off the backlog's list and not claim-bearing, so it would need its own justification — Q5. Title, author, description, publisher, language, identifiers, sort keys, cover: see D2 and the deferred list.

#### D2 — Bulk never writes a field that names or identifies a single book

**Decision:** the per-book patch a bulk edit produces may contain only `tags`, `seriesName`, `seriesIndex`, `seriesTotal` and `readStatus`. The patch builder asserts it.
**Why:** a title in a bulk patch would put invariant 6 (a settled title renames its files) on a new path, and "set the same title on 40 books" is never a request; author is deferred for the reason in D10; identifiers are per-edition facts. Keeping the key set closed is what makes the _Impact_ section's claim about invariant 6 a property of the code instead of a habit — and any later field added to the set has to re-read that claim.
**Rejected:** a general "set field X to Y" operation. It would need a per-field allow-list to be safe, which is this decision with more steps.

#### D3 — The service takes operations and computes each book's patch from the row at write time

**Decision:** `library:bulkEdit(ids, ops)` where `ops` is `{ addTags?: string[]; removeTags?: string[]; series?: { name: string } | { clear: true }; readStatus?: ReadStatus }`. A pure function `bulkPatch(book, ops): Partial<Book>` — one file in `src/types/`, importable by the main process and the renderer alike (the `splitAuthors` / `sortableAuthor` precedent) — builds the patch from the **current** row, read inside the loop. The renderer never sends computed patches.
**Why:** this is the `editsSince` lesson. A patch computed in the renderer from the loaded `books` would be measured against a snapshot, and a fetch landing between opening the modal and applying would be written over (tags are _replaced_ by hydration, `importer.ts:637`). Computing from the row at the moment of the write makes the snapshot problem not exist. The same function gives the modal its preview count — "adds _Sci-Fi_ to 41 of 44; 3 already have it" — from the loaded books, which is a hint, never the write.
**Series rule (Q2):** a patch that moves `seriesName` to a **different** name also sets `seriesIndex` and `seriesTotal` to `null`; a patch to the name a book already has is no patch. Clearing sets all three `null`, matching the editor's "a book with no series name has no index or total" (`book-form.ts:94-97`). **Tag rules:** names are trimmed, empties dropped, duplicates in the request collapsed case-insensitively; _add_ skips a tag the book already has under any casing and keeps the existing spelling and order; _remove_ matches case-insensitively; a tag list is never reordered.
**Rejected:** per-book patches from the renderer (above); one SQL `UPDATE … json_each` over all ids (it would skip `noteStatusChange`, `markFromPatch` and `metadata.json`, which are the whole point of the per-book path).

#### D4 — One batched job, built beside `bulk-hydrate.ts`; not a loop of `updateBook`

**Decision:** `electron/main/services/bulk-edit.ts`, a job after `bulk-hydrate.ts`: validates synchronously (`nas.assertOnline()`; refuses when a bulk edit **or a bulk hydrate** is running), then runs in the background; sequential; cancellable (the book in flight finishes); progress as a `bulkEditProgress` event; `bulkEdit` / `cancelBulkEdit` IPC handlers that are one-line wrappers through `handle()` (invariant 8). Per book, in this order:

1. `before = db.getBook(id)`; skip with `skipped` when the row is gone or has no `nasPath`.
2. `patch = bulkPatch(before, ops)`; **a patch with no key whose value differs from `before` is `unchanged`** — nothing written, no claim, `last_modified` not moved.
3. `db.updateBook(id, patch)`; `noteStatusChange(id, patch, before)`; `markFromPatch(id, patch, before)`. (The same three calls, in the same order, as `library-edit.ts:25-33`.)
4. `importer.writeMetadataJson(bookDir, db.getBook(id))`. **Only after it resolves** is the book added to the batch the catalog will take (invariant 1).
5. No `renameToTitle` (D2: no title in the patch) and no per-book broadcast.

Books written are upserted into the catalog through `librarySync.upsertCatalog(books)` in chunks (`CHUNK`, a tunable fixed by measurement — see AC7 and _Not verified_) and once more at the end, **not** `writeFullCatalog()`. One `libraryChanged` in `finally`, after the last chunk is queued.
**Why:** the per-book costs this removes are listed under _What already exists_. `upsertCatalog` over `writeFullCatalog` is deliberate and departs from `bulk-hydrate`: `writeFullCatalog` replaces the catalog with this machine's whole cache (`library-sync.ts:111-124`), which on a machine whose cache is behind the other Mac's would overwrite the other machine's newer entries for books this job never touched. `upsertCatalog` merges only the books the job wrote (`catalog.ts:132-136`, `:216-242`), which is what an edit of those books deserves. Flushing in chunks bounds what a crash or quit can leave as `metadata.json`-ahead-of-catalog — the catalog is derived and adoption reconciles it, but a smaller gap is cheaper than a larger one. Mutual exclusion with `bulk-hydrate` matters because `applyHydration` replaces `tags` with the fetched list unless claimed (`importer.ts:637`) and reads its `before` earlier than it writes: an edit landing in that window would be overwritten by a fetch that began before the claim existed.
**Rejected:** looping `library.updateBook` from the renderer (the cost list; also fifty concurrent IPC round trips with no cancellation); extending `library-edit.ts` to take an array (it is one transaction-shaped function whose order is documented as load-bearing — a second caller shape would make the order two things).

#### D5 — Claims: a bulk edit is the user's decision, on exactly the books it changed

**Decision:** claims are recorded through the same `markFromPatch(id, patch, before)` with the _real_ `before`, so only books whose value moved acquire a claim, and a book that already had the tag acquires none. `readStatus` takes no claim (it is not a `HydratedField`) and stamps the status clock through `noteStatusChange`, which is what makes an adoption order the decision (invariant 5).
**Why:** it is the only behavior consistent with the editor: an edit outranks a fetch (`docs/invariants/settings-and-editing.md`, _Editing metadata by hand_). The alternative that sounds gentler — add a tag without claiming `tags` — means the next re-fetch _replaces_ the tag list with the fetched one and silently deletes the user's tag across N books, which is the original complaint (`tasks.md`, editor mis-lock) at N times the scale. The cost of the claim is the same cost the editor charges: a claimed `tags` field no longer receives fetched genre tags. That is a real consequence of a bulk add and the modal says it (D12). It is Q1 because it is the one default with a lasting cost.
**Reading state (invariant 5):** a bulk status change writes `read_status` and `read_status_at` and leaves the position, the percent and `reading_updated_at` alone, exactly as the detail panel's status select does (`BookDetail.tsx:214`).
**Rejected:** `before = null` (the cover picker's choice, `2026-09-21-cover-choice-design.md` D4, where the gesture _is_ the decision). Here a book that already had the tag was not decided about, and a claim on it would be a lock the user never made.

#### D6 — Partial failure: what is reported, and what is left written

**Decision:** a per-book failure never aborts the job. A book is **either wholly written or unchanged**: when step 4 (`writeMetadataJson`) rejects, the job restores the row's patched columns, `owned_fields` and `read_status_at` to their `before` values, counts the book `failed`, keeps `lastError`, adds its id to `failedIds`, and goes on. Books written before the failure stay written; books not yet reached stay untouched. The final report carries `completed / total / changed / unchanged / skipped / failed / failedIds / stopped? / lastError?`, and the toast says which of those happened in words.
**Why:** SQLite is a disposable cache and `metadata.json` is canonical (invariant 1). A row left ahead of its file is a visible edit that the next adoption quietly reverts — "saved, then gone", the failure mode `docs/invariants/nas-and-catalog.md` is built to prevent. The single-book path has the same window (`library-edit.ts:25` writes SQLite before `:39` writes the file) and leaves it open, because there one failure is one error the user sees. At N books the user cannot see which one, so the job closes it. It is Q3 because the compensation is code the single path does not have.
**Rejected:** a SQLite transaction around the whole job (better-sqlite3 transactions are synchronous and cannot span the `await` of an SMB write; a `SAVEPOINT` held across awaits would also capture unrelated writers — a reading-position save — on the one connection); stopping at the first failure (one unreadable share path would strand 300 books that would have written).
**Consequence:** `failedIds` is what the renderer keeps selected, as `deleteBooks` does, so the report doubles as the retry.

#### D7 — Offline mid-batch stops the job; it does not report N failures

**Decision:** before each book the job checks `nas.isOnline()`; when the library has dropped it stops with `stopped: 'offline'` (`bulk-hydrate.ts:119-122`'s rule), leaves every unreached book untouched, and says how many were written and how many were not. Starting while offline is refused synchronously through `nas.assertOnline()`; the modal's Apply is disabled and prints the **main process's** sentence, `status.copy.actBlocked` (the selection panel's existing notice, `SelectionPanel.tsx:38`, `:212`), not a literal — so a library folder that has moved says where to choose it rather than "reconnect".
**Why:** every remaining write would fail the same way; one sentence is better than 200 failures. This is the storage-copy composer's rule, unchanged (`docs/invariants/nas-and-catalog.md`).
**Rejected:** continuing and skipping (the share may return mid-job, and a half-applied bulk edit with a silent gap in it is the worst state to hand back); queuing the unreached books for later (a persisted job is a feature this app has nowhere to keep).

#### D8 — Scale: hundreds to 7000 books

**Decision:** sequential, one `getBook` and one SQLite write and one `metadata.json` write per book, a coalesced catalog write per chunk, **one** library reload per job, a progress event per book (the cost of an event is one small IPC message; `bulk-hydrate` does the same). `StatusBar` shows `completed / total` and a Cancel, as it does for the re-fetch; the toast summarizes at the end. No cap on the selection; none is needed.
**Why:** the per-book fixed cost is now a single small file write over SMB — no directory listing, no full reload, no whole-catalog rewrite per book. The sidecar is not involved at all, so the thread-pool fan-out that forced `bulk-hydrate` to be sequential does not apply; sequential is kept because it makes cancel, offline-stop and failure reporting simple and because the SMB share is the bottleneck, not the CPU. 7000 ids is 7000 × 36 characters ≈ 250 KB over one IPC message (arithmetic, not a measurement).
**What is not claimed:** a wall-clock figure. AC19 makes the measurement a deliverable of the slice, against the isolated profile and the synthetic 7000-book library the repo already uses; until it exists the spec asserts a _shape_, not a number.

#### D9 — No undo

**Decision:** no undo, no journal. The modal's inline preview ("adds _Sci-Fi_ to 41 of 44 books; 3 already have it", "removes _wip_ from 12", "moves 5 books out of _Old Series_") and the result toast are the safety. Q4.
**Why:** an undo needs the before-values of N books persisted somewhere that survives a restart and reconciles across two Macs, which is a new store with its own adoption rules — larger than the feature. The operations are also each their own inverse: add ↔ remove for tags; a series and a status are one edit away. Only _Clear series_ loses information (the old name and index), and the preview names how many books lose which series.
**Rejected:** a one-level in-memory undo (it vanishes at quit and says nothing about the other Mac; a feature that sometimes works is worse than one that never claims to).

### Multi-author

#### D10 — Representation: the string stays canonical; the list is a view over it

**Decision:** `books.author` stays the one stored value, and a co-authored book's value is its names joined with `" & "`. Nothing is added to SQLite, `Book`, `metadata.json` or the wire. `joinAuthors(names)` is added beside `splitAuthors` in `book.types.ts`, and the editor edits the list those two functions convert between. Q6.
**Why:** what a person wants from multi-author editing is (a) to enter two names without learning a separator, (b) for the book to sort by its first author's surname, and (c) for each name to be a link — and (c) already exists. (a) and (b) need an editor and a sort derivation, both pure code over the string. A structured column would touch the schema, `Book` (and therefore every `Book` fixture in the suites), `replaceAllBooks`, the catalog adoption path, and the REST payload, to fix a problem the census in _Not verified_ has not shown is real: that a stored name contains a separator. `metadata.json` is already per-name in shape, so nothing here makes a later move to a structured column harder — it is the step that finds out whether it is needed.
**The one limit this accepts, stated:** a name that contains `&`, `;` or the word _and_ cannot be told from two names. The editor refuses to save such a name as one author (it would be re-split on the next read) and says so in a sentence — validation by the same predicate the splitter uses, so the two cannot disagree.
**Rejected:** a JSON `authors` column beside a derived `author` (the correct model and the expensive one; it is the sort-key pattern — a derived companion — at four write paths plus a migration; revival below); a `book_authors` join table (cleanest for per-person facets, and a rebuild path to maintain for a cache that `metadata.json` rebuilds); multiple `authors[]` elements in `metadata.json` (D13).

#### D11 — Sort, search, naming, dedupe, Kindle, REST and OPDS, one line each

**Decision:**

- **Sort:** `sortableAuthor` is extended to split with `splitAuthors` and sort each name, joined with `" & "`: "Neil Gaiman & Terry Pratchett" → "Gaiman, Neil & Pratchett, Terry" — Calibre's own convention, and the key that makes the book sort under _G_, with the second author breaking ties. It is the _same function_ every write path already calls (`db.ts:777`, the SQL function at `db.ts:99-101`, `catalog.ts:41-45`, import, `metadataJsonToBook`), so invariant 4 needs no new call site. A single-name string, an already-inverted single name ("Pratchett, Terry") and "Martin Luther King, Jr." are unchanged. `;` is treated as a separator by the same split.
- **Search:** unchanged — the FTS column is the joined string, so either name finds the book.
- **File naming:** unchanged — files are named from the title, never the author.
- **Dedupe:** unchanged — `norm(author)` equality (`db.ts:887`). A co-authored book and the same book with one author do not match each other; unchanged behavior, noted.
- **Kindle:** unchanged and unaffected — the converter reads the EPUB's own OPF (`writer.py:282`), not the row. A row author edit never reaches a copy already on a device. The presence match compares a token bag (`device-manager.ts:560`) of the row's whole string to the file's author (`:609-611`), where the file may carry only the last name (`writer.py:313`); that mismatch exists for every co-authored row today and is not made worse.
- **REST and OPDS:** unchanged — `author` stays the joined string; `?authors=` stays the exact-string filter; the OPDS authors tree keeps listing the exact string. **`apiVersion` is untouched and no golden moves** (AC24). The additive route — an `authors: string[]` member on the book payload — is not taken: it would be a heuristic split promoted to a contract, and a client would learn it as authoritative.
  **Why:** each is a consumer the table above shows treating the string opaquely; changing the string's _contents_ conventions (D10) and one function's output is the whole change.

#### D12 — The editor: a list of names, a joined string underneath

**Decision:** in `BookEditor`, _Author_ becomes a list field — one input per name, add / remove / reorder (drag or ↑↓), Enter adds a name, a pasted `A & B` splits into two. `FormState.author` stays a string (the joined form); the list is the field's own local view of it, so `editsSince`, `changedFields` and `toBookFields` need no new comparison and the opened-snapshot rule is untouched. The _Author sort_ input keeps its placeholder, now `sortableAuthor(joined)`.
**One consequence is handled explicitly:** `customOnly(stored, derived)` (`book-form.ts:55-57`) treats a stored key that merely equals the derived form as "not a user choice" and shows it blank. After D11, an existing co-authored row's stored key is the _old_ derivation ("Neil Gaiman & Terry Pratchett") and would read as a **custom** key — shown, and left alone, so the book would never re-sort when its authors were edited. `customOnly` therefore also accepts the **legacy derivation** (the old `sortableAuthor` output, kept as a private function) as "not custom". AC22 pins it.
**Bulk modal copy:** it says, once, in a sentence, what a claim costs: "Books you add tags to stop receiving fetched tags; release the lock in a book's editor."
**Rejected:** a chip editor with free-text commit on blur only (it makes ⌘↵-to-save lose a half-typed name — the editor's ⌘↵ handler saves "the current form values", `BookEditor.tsx:115-127`); editing the joined string as now with a hint (the status quo, and the thing being fixed).

#### D13 — `metadata.json` does not change; the array stays one element

**Decision:** `writeMetadataJson` keeps writing `authors: [{ name: <joined string>, sort }]`; the reader keeps `[0]`. `docs/data-contracts.md` gains one sentence: the array has only ever held one element, and a co-author string is one element's `name` — so the array is not evidence of multi-author support.
**Why:** a multi-element array is read by an older Mac as `[0]` only, and that Mac's next whole-record write then **drops every co-author** from `metadata.json` and the catalog. It is the same mixed-version hazard the portable-decisions work documented for `owned_fields` (`docs/invariants/settings-and-editing.md`, _Two residuals_) — a data-loss window for a benefit (an exact name list in the file) that D10 does not need. Revival: when a structured column is adopted, both Macs upgrade first.

---

## Open questions for the owner — answered 2026-12-10

**All nine answered (a), the recommended option (the owner, 2026-12-10).** The options and reasons stay below as the record of what was weighed.

1. **Does a bulk edit lock the fields it changes, as the editor does?** _Options:_ (a) **Recommended: yes — `tags` and `series` are claimed on exactly the books that changed (D5).** (b) No claim on a tag add. (c) Claim, but only for series. _Why (a):_ hydration _replaces_ the tag list with the fetched one (`importer.ts:637`); without the claim the next re-fetch deletes the tag from every book you just edited. The cost is that those books stop receiving fetched tags until released — the editor's existing trade. One caveat to know either way: a claim does not stop a refresh from blanking a field no source supplies, so a refresh of a book whose sources return no tags still clears its tags, claim or not (`importer.ts:572`, `:651-665`; `settings-and-editing.md`).
2. **Setting a series name: what happens to each book's index and total?** _Options:_ (a) **Recommended: a name change clears index and total; the same name changes nothing (D3).** (b) Keep whatever index the book had. (c) Number the books 1..N in the order shown. _Why (a):_ an index belongs to a series; carrying "#3" from the old series into the new one is a wrong fact, while a cleared index is a blank the person can fill from the editor. (c) is a feature, not a default: it guesses the order.
3. **If a book's `metadata.json` write fails mid-job, is that book restored or left?** _Options:_ (a) **Recommended: restored — wholly written or unchanged (D6).** (b) Left as the single-book editor leaves it, SQLite ahead of the file, and reported. _Why (a):_ with (b) a book shows as edited and reverts at the next adoption, and at N books nobody knows which. The cost is a small restore routine the single path does not have.
4. **Undo?** _Options:_ (a) **Recommended: none; an inline preview before Apply and a plain-words report after (D9).** (b) A persisted undo journal. _Why (a):_ (b) is a new store that must reconcile across two Macs; the operations are nearly their own inverses. Revival: the first time a bulk edit is applied to the wrong selection and cannot be walked back by hand.
5. **Is anything beyond tags, series and status in the first modal — rating, language, publisher?** _Options:_ (a) **Recommended: no; the backlog's three plus remove-tags.** (b) Add _rating_ now (claim-free, one control). (c) Add language and publisher. _Why (a):_ the closed key set (D2) is easier to defend small, and each added field grows the modal, the preview and the test matrix; rating can join later without redesign.
6. **How are several authors represented?** _Options:_ (a) **Recommended: the joined string stays canonical; a list editor and a multi-name sort key sit over it; no schema, type or wire change (D10–D13).** (b) A JSON `authors` column beside a derived `author`. (c) A `book_authors` join table. _Why (a):_ it delivers the editor and the correct sort, and it is the cheapest way to find out whether a real name contains a separator before paying for (b). Revival of (b): the census finds such names, or a client needs the list on the wire, or per-co-author facets are wanted.
7. **Existing co-authored rows keep their old sort keys until they are next written. Backfill?** _Options:_ (a) **Recommended: no backfill in this work; the keys heal when a book is next edited or re-fetched, and a census says how many there are.** (b) A migration recomputing `author_sort` for rows whose key is the old derivation. _Why (a):_ a SQLite-only recompute is undone by the next catalog adoption, which keeps a present stale key (`catalog.ts:41` fills only a _missing_ one), so (b) needs a catalog rewrite and a `metadata.json` sweep to stick — a bulk job of its own, with its own measurement, deserving its own slice if the census says it matters.
8. **Should import and re-fetch keep every co-author, rather than the first?** _Options:_ (a) **Recommended: no; ingest keeps the first author, as today.** (b) Yes, join all names. _Why (a):_ (b) moves books between sidebar, REST and OPDS author entries — a co-authored book would leave "Terry Pratchett" for "Neil Gaiman & Terry Pratchett" — and it does so across the whole library on the next re-fetch. That wants per-co-author facets first (revival, below), and it is the owner's call about how the library is browsed. **Superseded 2026-12-21:** the owner chose to keep co-authors, because (a) also made a re-fetch delete co-authors a book already had. The rule is in `docs/invariants/metadata-hydration.md`, _Conflict policy_.
9. **Order and independence.** _Options:_ (a) **Recommended: ship independently, bulk edit first, multi-author second.** (b) Together. (c) Multi-author first. _Why (a):_ the two share no code (bulk edit writes no author; D2); bulk edit is the larger and the more asked-for, and it needs no schema, sort or wire change; multi-author is a small slice that can land any time. Nothing in either blocks the other.

---

## Acceptance criteria

Each names a case, the mutation that fails it, and the decider. A criterion whose mutation does not fail it is worthless; the author of the slice proves each mutation fails before merging (the repo's mutation campaigns, as in the cover-choice design).

**Bulk edit — pure function and form** (decider: vitest, no DOM)

- **AC1 — only touched sections are sent.** A form with only _Add tags_ filled builds `{ addTags: […] }` and no other key; nothing touched builds nothing and Apply is disabled. _Mutation:_ always include every section → the ops equality fails.
- **AC2 — a patch is computed from the row at write time.** Build the ops, then change the book's `tags` in the database, then run the job: the result is the _new_ list plus the added tag. _Mutation:_ apply a patch precomputed from the first read → the in-between tag is lost.
- **AC3 — an unchanged book is untouched.** A book that already has the tag (any casing): no SQLite write, `last_modified` equal to before, `owned_fields` has no `tags` entry, `unchanged` incremented. _Mutation:_ remove the "no differing key" test → `last_modified` moves and a claim appears.
- **AC4 — tag rules.** Trimming, empties, request-level and book-level case-insensitive dedupe, existing spelling and order preserved, remove case-insensitive. _Mutation:_ exact-case `Set` → "Sci-Fi" and "sci-fi" both kept.
- **AC5 — series rule.** A changed name nulls index and total; the same name is a no-op; _Clear_ nulls all three. _Mutation:_ drop the nulling → the stale index survives.
- **AC6 — the key set is closed.** For any ops, `Object.keys(bulkPatch(book, ops))` is a subset of `{tags, seriesName, seriesIndex, seriesTotal, readStatus}`; the job never calls `renameToTitle`. _Mutation:_ let a `title` into the patch → the property test and the spy fail.

**Bulk edit — the job** (decider: vitest over the real `db` with `nas`, `importer.writeMetadataJson` and `librarySync` faked, as `bulk-hydrate.test.ts` does)

- **AC7 — invariant 1 and batching.** For every written book `writeMetadataJson` resolves before that book enters an `upsertCatalog` call, and a book whose write rejected is in none; for N = 250 books `upsertCatalog` is called ⌈N / CHUNK⌉ + 1 times at most, never N. _Mutation:_ upsert before the file write, or per book → order and count assertions fail.
- **AC8 — claims and clocks.** A changed book gets `owned_fields.tags` (or `.series`); a read-status change gets no claim and a moved `read_status_at`, and `metadata.json` carries it; `readingState` is equal before and after. _Mutation:_ `markFromPatch(…, null)` → an unchanged book gains a claim; skip `noteStatusChange` → the clock is stale and a following `applyCatalog` over an older catalog record reverts the status.
- **AC9 — a failed book is unchanged** (if Q3 = restored). `writeMetadataJson` rejects for book _k_: its row's patched columns, `owned_fields` and `read_status_at` equal `before`; the others are written; `failed = 1` and `failedIds = [k]`; the job continued. _Mutation:_ remove the restore → row _k_ keeps the patch.
- **AC10 — offline mid-batch.** The library goes offline after book _k_: the loop stops, `stopped = 'offline'`, books after _k_ are untouched in SQLite, no failures are counted for them. Starting offline throws `assertOnline`'s sentence. _Mutation:_ delete the per-book `isOnline` check → N − _k_ failures are counted.
- **AC11 — one job at a time.** Starting while a bulk edit or a bulk hydrate runs throws; a bulk hydrate refuses to start while an edit runs. _Mutation:_ drop either check → the second start succeeds.
- **AC12 — cancel.** Cancel stops before the next book; the book in flight completes and is counted; `stopped = 'canceled'`. _Mutation:_ ignore the flag → every book is written.
- **AC13 — one reload.** `broadcast('libraryChanged')` is called exactly once per job, after the final catalog call is queued. _Mutation:_ broadcast per book → N calls.
- **AC14 — progress is honest.** `completed` is monotonic, ends equal to `total` unless stopped, and exactly one event has `running: false`. _Mutation:_ emit the final event twice, or before `finally` → the single-final assertion fails.

**Bulk edit — renderer** (decider: vitest / testing-library; a driven frame for the modal)

- **AC15 — the gate.** Apply is disabled with no touched section and when `!online`, and the sentence printed under it is `status.copy.actBlocked`, never a literal. _Mutation:_ enable offline, or hard-code "Reconnect…" → the test, which feeds a _missing-folder_ copy string, fails.
- **AC16 — the report.** `describeBulkEdit` words each of: all changed; some unchanged; some failed (naming a count and the last error); stopped offline; canceled. _Mutation:_ drop the `failed` clause → the failure case reads as success.
- **AC17 — the selection after.** `failedIds` stay selected; the successes are not forced out of the selection (the existing prune on `libraryChanged` may still drop books that left the current filter, as it does after any change). _Mutation:_ clear the selection on completion → the retry set is lost.

**Bulk edit — measurement**

- **AC18 — nothing outside the job moves.** `library:updateBook`, `BookEditor`, `bulk-hydrate` and `SelectionPanel`'s existing buttons behave as before; their suites pass unchanged. _Mutation:_ none needed — this is the regression gate.
- **AC19 — scale.** On an isolated profile, wall-clock for N = 100 and N = 1000 against the synthetic 7000-book library on a local-disk library and on an SMB share, the memory high-water mark, and the number of catalog writes, recorded in the slice's PR; `CHUNK` is chosen from it. _Decider:_ the recorded measurement, not a test.

**Multi-author**

- **AC20 — the sort key.** `sortableAuthor` yields "Gaiman, Neil & Pratchett, Terry" for "Neil Gaiman & Terry Pratchett", splits "A; B", and leaves single names, "Pratchett, Terry" and "Martin Luther King, Jr." exactly as today (every existing `book.types` case still passes). _Mutation:_ revert the multi-name branch → the co-author case sorts under _N_.
- **AC21 — a name that cannot round-trip is refused.** Saving "Barnes & Noble" as one author is blocked with a sentence; `splitAuthors(joinAuthors(names))` equals `names` for every accepted list. _Mutation:_ remove the predicate → the joined string re-splits into two names.
- **AC22 — no phantom edit, and the legacy key is not custom.** Opening a co-authored book and saving without a change sends nothing (`editsSince` is empty); a row whose stored key is the **old** derivation opens with the key blank (placeholder shown), and editing its authors re-derives it; a genuinely custom key is still shown and left alone. _Mutation:_ compare only to the new derivation → the legacy key opens as "custom" and survives the edit.
- **AC23 — the claim.** Changing the author list claims `author`; reordering alone changes the string and is an edit; opening without a change claims nothing. _Mutation:_ compare lists by reference → a phantom claim.
- **AC24 — no wire change.** The REST `bookPayload` and OPDS feed goldens are byte-identical for a co-authored fixture, and `docs/rest-api.md` is untouched; `scripts/api-smoke.sh` passes. _Mutation:_ add an `authors` member to `bookPayload` → the golden fails.
- **AC25 — `metadata.json` is unchanged.** A co-authored book is written as one `authors` element and read back to the same string. _Mutation:_ emit one element per name → the pinned shape fails.

---

## Impact

**What moves.** A new **Edit tags / series / status…** action on `SelectionPanel` for two or more selected books; a new `bulkEditProgress` event and two IPC channels; one new pure function and its types in `src/types/`. In the editor: _Author_ becomes a list; `sortableAuthor` returns a different key for a string holding more than one name; `customOnly` also recognizes the legacy key.

**What must not move.**

- `library:updateBook` and everything the single editor does, including its renames (invariant 6 is not on the bulk path — D2).
- **Invariant 1:** `metadata.json` is written before the catalog, per book; the catalog is only ever upserted with books whose file write resolved, and is never written from a path that skipped it.
- **Invariant 4:** every sort key is still derived through `sortableAuthor` / `sortableTitle` at every write path; the multi-author work changes the function, not the call sites.
- **Invariant 5:** position and status clock survive; a bulk status change moves the status clock only (`noteStatusChange`) and never the position's.
- **Invariant 8:** the handlers are one-line `handle()` wrappers; the job, the patch and the restore are services.
- **Invariant 12:** a failed book is a counted value, never a thrown error across IPC; a failure keeps the rest of the job running.
- **Invariants 2, 3, 7, 9, 10, 11:** untouched. The 360-px panel width is unchanged (the modal is a dialog, not a panel); no `file://`; no foliate-js.
- **The wire:** `docs/rest-api.md`, the REST goldens, the OPDS feeds and `apiVersion` are unchanged (D11). _Amended 2026-12-26: the REST book payload has since gained `authorNames`, for the phone's author filter; `author` is still the one string._
- **The schema:** no migration. **`catalog.json` and `metadata.json` shapes:** unchanged.

**What this spec implies for the docs — flagged, not made.** `docs/invariants/files-and-deletion.md` (_Bulk actions_ says "Three, and deliberately not symmetric" and says per-book actions including edit are absent from the multi-selection; both become four / amended); `docs/invariants/settings-and-editing.md` (_Editing metadata by hand_: a bulk edit is a decision too, and the author list); `docs/invariants/library-views.md` (the sort-key rule for a multi-name author); `docs/data-contracts.md` (the preload surface; the `authors` array's one-element sentence, D13); `tasks.md` (lines 38 and 40). **`CLAUDE.md` needs nothing.** These are the slices' own doc edits; this spec does not make them.

---

## Slices

Each is one PR, under the ~10-file bound, with its owner. Bulk edit first (Q9).

| #   | Slice                                                                                                                                                                                                                            | Owner                                             | Files (≈) | If it overruns                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | --------- | -------------------------------------------------------------------- |
| B1  | The contract: `src/types/bulk-edit.types.ts` (ops, progress, `bulkPatch`), `src/types/api.types.ts` (the `bulkEdit` / `cancelBulkEdit` methods and the event), its test, and the `docs/data-contracts.md` preload line. AC1–AC6. | `contracts-engineer`                              | 4         | the doc line moves to B2                                             |
| B2  | The job: `services/bulk-edit.ts`, `ipc/library.ts`, `electron/preload/index.ts`, the event's registration, `services/bulk-edit.test.ts`, and the mutual-exclusion check added to `bulk-hydrate.ts`. AC7–AC14, AC18, AC19.        | `main-engineer` (tests by `test-author` if split) | 6–7       | the `bulk-hydrate.ts` exclusion and its test move to a B2b follow-up |
| B3  | The modal: `components/library/BulkEditDialog.tsx`, `lib/bulk-edit-form.ts`, `SelectionPanel.tsx`, `ui.store.ts` (the request), `App.tsx` (mount), and tests. AC15, AC17.                                                        | `renderer-engineer`                               | 7–8       | `StatusBar` progress and the toast move to B4                        |
| B4  | The report: `useLibrary.ts` (the event), `StatusBar.tsx` (progress, Cancel), `lib/bulk-edit-feedback.ts`, tests. AC16.                                                                                                           | `renderer-engineer`                               | 4–5       | none expected                                                        |
| M1  | The sort key: `src/types/book.types.ts` (`sortableAuthor`, `joinAuthors`, the legacy function) and its tests; the `docs/data-contracts.md` sentence. AC20, AC21 (predicate), AC25.                                               | `contracts-engineer`                              | 3         | none expected                                                        |
| M2  | The editor: `lib/book-form.ts` (`customOnly`), `BookEditor.tsx`, an `AuthorsField` beside it, tests. AC21 (UI), AC22, AC23, AC24.                                                                                                | `renderer-engineer`                               | 5         | `AuthorsField` is its own file from the start; nothing else to shed  |

**The file budget against `CLAUDE.md`'s ~10:** no slice exceeds eight, and none crosses a layer boundary it was not given: B1 and M1 are `src/types/` (the contracts engineer's), B2 is `electron/main` plus the preload, B3, B4 and M2 are `src/`. B2 is the one that spans `electron/main` ⇄ `electron/preload`, which is one layer by `docs/architecture.md`'s process model. **B3 absorbs the overrun** if the dialog grows; its `StatusBar` and toast half is already B4.

**Independence.** M1/M2 and B1–B4 share no files except `docs/data-contracts.md` (different lines) and can land in either order or in parallel. B3 depends on B1 and B2; B4 on B2; M2 on M1.

---

## Rejected and deferred, with the condition that would revive them

| What                                                             | Why not now                                                                                                                                                               | Revives when                                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| A loop of `library.updateBook`                                   | N metadata.json writes, N directory listings, N full reloads (D4)                                                                                                         | never — it is the thing D4 replaces                                                                                            |
| Replace-all tags                                                 | destructive default across N books; add + remove expresses it                                                                                                             | someone reaches for it twice; then as a third, explicit operation                                                              |
| Bulk rating / language / publisher                               | off the backlog's list; each is a new row in the modal, preview and tests (Q5)                                                                                            | the owner names one; rating first                                                                                              |
| Bulk title                                                       | invariant 6 would be on the path (D2); "same title on N books" is not a request                                                                                           | never as a title; a _find-and-replace on titles_ would be its own design                                                       |
| Bulk author, or "rename author X to Y"                           | a bulk author set is a footgun without structure; the real request is a rename across an author's books                                                                   | after multi-author lands and a census shows the same author spelled several ways; then as a _rename_ operation, not a set      |
| Undo journal                                                     | a new cross-machine store (D9)                                                                                                                                            | the first mis-applied bulk edit that cannot be walked back by hand                                                             |
| A JSON `authors` column / join table                             | schema, `Book`, adoption and wire changes for an unmeasured problem (D10)                                                                                                 | the census finds real names containing a separator, or a client needs the list on the wire, or per-co-author facets are wanted |
| Multiple `authors[]` elements in `metadata.json`                 | an older Mac reads `[0]` and drops the rest at its next write (D13)                                                                                                       | both Macs run the version that reads the array, as the 007 upgrade required                                                    |
| Per-co-author sidebar facet, OPDS authors tree, REST `?authors=` | the facets are exact-string by a stated rule (O2); splitting is its own measurement (SQL cannot expand a string into rows; the facet would be built in JS over every row) | the owner wants to browse by each co-author; it is also the precondition for Q8 (b)                                            |
| Ingest keeps every co-author                                     | moves books between author entries library-wide (Q8)                                                                                                                      | per-co-author facets exist                                                                                                     |
| A backfill of existing co-authored sort keys                     | undone by catalog adoption unless the catalog and `metadata.json` are swept too (Q7)                                                                                      | the census says it matters; as its own job                                                                                     |
| A separate confirmation dialog before Apply                      | the preview is inline and each operation is its own inverse (Q4/D9)                                                                                                       | an operation ever loses information beyond _Clear series_                                                                      |

---

## Known weak spots (expected, not only observed)

1. **A claim does not protect against the absence rule.** A book whose sources supply no tags is _blanked_ by a refresh even when `tags` is claimed (`importer.ts:572`, `:651-665`; the same behavior as the single editor, `settings-and-editing.md`). A bulk add of 400 tags is therefore as durable as the sources' silence. This is existing behavior, and the modal's sentence (D12) says the claim stops _replacement_, not removal.
2. **The stale-claim residual.** A Mac that adopted before another Mac released a field, then performs any whole-record write — which a bulk edit's `writeMetadataJson` is — re-imposes its stale claim map (`settings-and-editing.md`, _Two residuals_). A bulk edit makes N such writes, so the residual is N times as likely to surface on the machine that had a stale session. Not new, but widened.
3. **A quit or a crash mid-job.** Each book is wholly written or unchanged (D6), but the _job_ is not atomic: some books will have the edit and some will not, with the catalog trailing by at most a chunk. The report is the only record; there is no resume.
4. **The restore routine (D6) is the least-trodden code here.** It rewrites `owned_fields` and `read_status_at` through writers that bump `last_modified` (`db.ts:819-827`, `:843`), so a restored book's `last_modified` is later than its original. Harmless to the values; visible to an adoption ordering by `last_modified`. The mutation in AC9 pins values, not the timestamp.
5. **A hydration landing for a book mid-job** (an import's, a single re-fetch) is not excluded — only the bulk refresh is (D4). The single-book editor has the same window; the claim closes it for fetches that start after the edit.
6. **The splitter is a heuristic.** A name containing `&`, `;` or _and_ is refused by the editor (D10) but may already exist in the library; for such a book the detail panel shows two links today and still will. The census names how many.
7. **`sortableAuthor` is shared by a registered SQL function** (`db.ts:99-101`). A change to it changes what a future migration computes; 002's backfill already ran, so no existing migration is re-run, but a later one that calls the function inherits the new behavior.
8. **A selection in a filtered view loses books that stop matching.** Marking 40 unread books _read_ with the _unread_ facet on removes them from the view, and `useLibrary`'s prune drops them from the selection (`docs/invariants/selection-and-keyboard.md`); the toast must carry the counts because the screen will not.

---

## Risks

- **R1 — the modal is the largest new UI in the selection family** (`2026-08-14-multi-book-selection-design.md:23`). It is the likeliest slice to overrun; B3/B4 are split for that reason.
- **R2 — `markFromPatch` is called with a real `before`, and its comment says that is a property of the caller** (`field-overrides.ts:36-41`). The job is a new caller; AC3/AC8 are what keep it honest.
- **R3 — two writers of the same books.** The job and a per-book hydration can overlap (weak spot 5); the mutual exclusion covers the bulk refresh only.
- **R4 — scope creep into author.** The pull toward "while we are here, rename an author" is strong. D2 makes the key set closed and puts the rename behind a census.

---

## Not verified — measure first

**Executed:** nothing. This spec was written from reading; no command, test or app was run.

**Read-only (read off the tree, with the cited lines):** every statement under _What already exists_ and every file:line; that `HYDRATED_KEY_FIELD` holds neither `readStatus` nor `rating`; that `catalog.ts:216-242` coalesces upserts; that `bulk-hydrate.ts` stops with `offline` and counts failures as described; the shape of `bookPayload`, `feed.ts` and `browse.ts`.

**Not verified, and what would settle each:**

- **That `sortableAuthor("A; B")` misbehaves, and that "Neil Gaiman & Terry Pratchett" sorts under _N_.** Read off `book.types.ts:550-572`; settled by calling the function. (Also, the SQL function `musaeum_author_has`'s agreement with the renderer's splitter is by construction, not by test I ran.)
- **The census.** On the owner's library (read-only, `sqlite3` against the WAL database, which is safe while the app runs): how many `author` values contain `&`, `;`, the word _and_ between spaces, or two or more commas; of those, how many are single names containing a separator (the case D10 refuses); how many have an `author_sort` equal to `author` (the stale-key population for Q7); how many `owned_fields` already hold `tags`. This is the measurement that would confirm or reverse D10. **Taken 2026-12-11 (read-only, 6,321 books):** 599 `author` values hold a separator (`&` 579, `;` 19, two or more commas 1, the word _and_ 0), and `splitAuthors` reads 597 of them as several names. **Single names containing a separator: 3 names, 16 books** (Black & Decker 13, McKinsey & Company Inc. 2, Better Homes & Gardens 1), so **D10 stands**: 0.25% of the library does not pay for a structured column. The splitter's other misreads are messy data rather than names (credentials such as _Ph.D._ and _M.D._ read as co-authors; one dated name with three commas). `author_sort` equals `author` on 446 rows, 49 of them co-authored (Q7's stale-key population). `owned_fields` holds `tags` on 18 books (146 own some field). Two findings beyond the question: **51 books carried Calibre's `|` in place of a comma** ("Appelo| Jurgen"), because the Calibre reader copied Calibre's storage form; the reader is fixed (it now reads `|` back as `,`) and the 51 existing rows are a separate, owner-approved repair; and **one author is spelled two ways** ("Goscinny & Underzo" 27, "Goscinny & Uderzo" 2), the first case of the deferred _rename an author_ trigger.
- **Per-book cost and the right `CHUNK`.** The cost of one `writeMetadataJson` over SMB, and of a catalog upsert as the catalog grows, at N = 100, 1000 and 7000 (AC19). No figure is claimed in this spec.
- **That a bulk job does not starve the reader's position saves or the REST server.** Both write through the same connection and the catalog queue; unmeasured.
- **That the renderer holds up** with a 7000-book selection: the panel's `selected.map(…)` and the modal's preview computation over the loaded books; and the IPC payload size (the ≈250 KB above is arithmetic).
- **Whether the converter's one-name-per-record EXTH output matches the presence rule** for a co-authored row (`writer.py:282`, `:312-313` against `device-manager.ts:609-611`): read, not run on a device. Stated as unchanged by this spec either way.
- **That the event and handler registration needs only the files listed** (for instance whether `test/invariants.test.ts` pins the IPC channel list); the file counts are estimates from reading, and B2 is the one most likely to be off by one or two.
- **That the Palma's OPDS client and the iOS client are unaffected** — they are unaffected by construction (no wire byte changes, AC24), and not by a run against either.
