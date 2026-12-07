# Design: on-device presence by EXTH 113 — finding a retitled book after an unplug (kindle transfer, v1)

**Date:** 2026-12-06
**Status:** Draft for owner review. Nothing here is built. The owner's decision already taken: fix the retitle-plus-unplug gap by matching on EXTH 113, not by persisting the send filename. What this spec asks the owner to approve is *where the library-side 113 comes from* and *one migration* (see Open questions).
**Scope:** the device-presence match rule gains one arm, keyed on the EXTH 113 a device file carries. The library-side value is a **receipt recorded at send time**, read from the very bytes that went onto the device. It deliberately does **not** scan the share, change `metadata.json`, change `catalog.json`, touch the sidecar, or add a renderer surface.
**Depends on:** `docs/superpowers/specs/2026-09-17-device-presence-design.md` (the identity cache, `device_file_identity`) and `docs/superpowers/specs/2026-09-26-device-covers-design.md` (which already reads EXTH 113 off every device file).
**Interacts with:** `electron/main/services/device-manager.ts` (`pathsCarryingBook`, the one match rule that presence, `deviceFileOwners` and removal all share), `electron/main/services/transfer-queue.ts` (the send's success point), `electron/main/services/db.ts` + a new migration.
**Supersedes:** the `tasks.md` item at line 27 ("Device-presence match misses a book renamed after import"), whose tail says "across an unplug the fix is still to persist the send filename or match on EXTH 113", and the *Known gap* sentence in `docs/invariants/device-transfer.md` (line 19).

---

## 1. The problem, and what is true today

A book retitled after it was sent, then seen again after an unplug or a restart, reads as absent, and the UI offers "Send to Kindle". A byte-identical duplicate of "The Nerd Reich" (same EXTH 113, same md5) reached a real Kindle exactly that way.

What is true today, read off the tree (not from the brief):

- **The device copy's name and embedded title are both frozen at send time.** `transfer-queue.ts:151` names the destination `sanitizeTitle(book.title) + ext`, and the bytes' own title is whatever the converter wrote. A later retitle rewrites the library's files, not the device's copy, so the filename rule (`pathsCarryingBook`, `device-manager.ts:571-573`) and the content rule (`filesCarryingBook`, `:500-508`) both read the old title.
- **The only bridge is in-memory.** `sentFiles` (`device-manager.ts:417`, `noteSentFile` `:420`, `pathsWeSent` `:436`) is a `Map<deviceId, Map<bookId, filenames>>`, deleted when the device leaves (`:849`) and never persisted. Across an unplug or a restart the book reads as absent.
- **`device_history` is persisted but cannot bridge it.** Columns are `book_id, device_id, device_name, sent_at, format_sent, error` (`schema/migrations/005_device_history_outlives_book.sql`; `db.logDeviceTransfer`, `db.ts:1327`): no filename, no identity. It is not a presence source today (`docs/invariants/device-transfer.md:18`).
- **The device side of a 113 match is already paid for.** `runKeyPass` (`device-manager.ts:202`) reads every MOBI-family file's header through `readEmbeddedIdentity` on a bounded pool of 8, caches the result in `device_file_identity` (`uuid` column, migration 004) by `path + size + mtime`, and holds it in `deviceIdentities`. `mobi-header.ts` parses EXTH 113 into `uuid` (`EXTH_UUID = 113`, `:45`; `:83`). A connect with a warm cache reads nothing new from the device.
- **The library side is not stored anywhere.** `Book` carries no 113. Our writer sets it to `str(uuidlib.uuid4())` per conversion (`sidecar/conversion/azw3/writer.py:274`, emitted at `:282`), so it is a property of a *file*, not of a book (the covers spec measured *Red Rising*'s `.azw3` vs `.mobi`: `5f8e82e4…` vs `1b3e27dc…`).
- **What a send copies** (`transfer-queue.ts:75-160`): the cached `.azw3` or `.mobi` in the book folder by `KINDLE_FORMAT_PREFERENCE = ['azw3','mobi']` (`:22`, `:88-95`); else an epub converted into the folder and recorded in `formats`; else, for a PDF-only book, `derived/reflow.azw3` from `reflowedAzw3` (`:208`), re-converted when `reflow.epub` is newer (`:222`); else the PDF itself, which has no EXTH.

**Facts in the brief that I re-checked and found true:** the `sentFiles` location and lifetime; `EXTH_UUID = 113` and its doc comment ("the identity the device's cover cache is named after, not a book key"); `writer.py:274` random `uuid4()`; the send picking a cached azw3/mobi; the PDF-only reflow path and its regeneration; the covers pass reading 113/501. **One refinement, not a contradiction:** the brief says `device-covers.ts` caches the identity; it is `device-manager.ts`'s `runKeyPass` that reads and caches it (into `device_file_identity` via `db.putDeviceFileIdentities`), and `device-covers.ts` consumes it through `deviceFileOwners`. **Not re-checked:** that the checkout's HEAD is `c388737` (no git access in this session).

**Measured elsewhere (read from the invariant doc, not re-run):** 1,555 book files on the owner's Kindle; the filename rule recognises 86, the embedded title 1,343; a cold header pass is 73 s; a warm one answered presence in 3.9 s (`docs/invariants/device-transfer.md:20-24`).

## 2. The approach

**Recommended: a send-time receipt of the 113, in SQLite, matched against the identity cache the device pass already fills.** Concretely:

1. **Record.** After a send's size check passes and `noteSentFile` is called (`transfer-queue.ts:160`), read EXTH 113 from the **copied file on the device** (`readEmbeddedIdentity(join(documentsDir, deviceName))`), normalize it, and insert `(book_id, uuid, 'sent', now)` into a new table `book_device_identity`. One extra open on the device, per send. A null or empty 113 (PDF, a file with no EXTH, an unreadable header) records nothing and says nothing. A failure never fails the send (invariant 12).
2. **Match.** `pathsCarryingBook` gains a fourth arm, added to the same union the other three feed (not a priority, not a replacement): a device file in the current scan is carrying the book when its cached `uuid` (normalized) equals a receipt for this book **and** the guards in §3 hold. Because the arm lives inside `pathsCarryingBook`, presence, `deviceFileOwners` (the cover pass) and `targetsForBook` (single and bulk removal) inherit it and cannot disagree — the property the file's own doc comment (`device-manager.ts:552-562`) exists to protect.
3. **Keep `sentFiles`.** It still covers the window before the identity pass has read a just-sent file, and any send whose header is unreadable (a PDF).

The library side is read **once, at send, from the file we are already holding**; nothing is read from the share on a connect.

### Where the library-side 113 comes from — the options, and the condition that would reverse each

| Option | What it is | Boundary it crosses | Verdict |
| --- | --- | --- | --- |
| **(a) Receipt at send, SQLite only** — recommended | Record the 113 of the exact file sent, keyed by book, in a new table. | One **migration** (010). Not `metadata.json`, not the sidecar, not the renderer. | **Chosen.** Immune to a replaced NAS file (the receipt is the sent file's identity, not the current one). Zero connect-time reads. Forward-only: it knows nothing about sends made before it ships. |
| **(a′) Same receipt, also in `metadata.json`** | Add a `sent_to_device`-style field to the canonical record. | `metadata.json`'s shape (an iOS-visible contract, `docs/data-contracts.md:12-70`), `catalog.json`, `importer.writeMetadataJson`, `library-sync` adoption/reconcile. | Rejected. A receipt is a fact about *this Mac's* USB sends, not about the book; it would ride to the phone and to other Macs where it means nothing, and the PDF-reflow send is explicitly never written to `metadata.json` (`device-transfer.md:13`). **Reversed if** the owner wants a second Mac to recognise books the first one sent without re-reading the device. |
| **(b) Lazy NAS read for device files that did not match by name** | For each unmatched device file, read candidate library files' 113 off the share. | None, but adds a NAS-read path to every connect. | Rejected as the main path. The candidate key is the problem: the old title is gone from the library, the author is the only stable narrowing key, and a device Calibre filled has ~212 of 1,555 files matching nothing (the permanent "unmatched" set the 2026-09-17 census found), so every connect would re-try them. At the measured ~47 ms per open (73 s ÷ 1,555 files — a derived figure, a mount's per-file latency, not a share measurement) a modest 5 candidates per orphan is ~50 s per connect, and it is **NAS-gated**, so offline mode loses it. It also reads the *current* NAS file, so it fails exactly the replaced-file case (§3). **Reversed if** a one-shot, user-triggered reconcile is wanted — see slice 2. |
| **(c) Deterministic 113 per book (`uuid5(book_id)`) in the writer** | Future conversions carry a computable identity, so no receipt is needed. | **`sidecar/`** (`writer.py:274`, pytest), and it changes the device-side cover-cache identity for re-converted files. | Not now. It does nothing for a single file already on a device (they carry random uuids), nothing for imported azw3/mobi (their maker's 113), and an azw3 and a mobi of one book would need to be told apart or collide on `thumbnail_<113>_<501>`. Whether the Kindle treats a same-113, different-bytes file as the same book (annotations, last-read) is **not measured**. **Reversed if** a second machine must recognise sends without any local state, or if receipts prove stale in practice (many re-conversions between send and retitle). |

**Receipts live in SQLite only, and the loss mode is acceptable.** SQLite is a disposable cache, and a receipt lost with it costs exactly the behaviour today (a wrong negative: a re-send). But the worry does not bite the way it looks: `replaceAllBooks` (`db.ts:886`) deletes and reinserts `books` and prunes only `metadata_conflicts` and `shelf_books`; it leaves `device_history` alone on purpose (`:829-831`, migration 005), and the new table follows `device_history`, not `books`. Only deleting the database file loses receipts. `device_history` and `device_file_identity` are the precedents for machine-local data that is neither `metadata.json` nor `catalog.json`.

**Why a new table and not a column on `device_history`.** A history row is one *attempt* (with an `error`); a receipt is one *fact about a file*, wanted by `uuid` and by `book_id`, and slice 2 would add receipts that are not sends. The cost is one table instead of one `ALTER`.

### The table (migration `010_book_device_identity.sql`)

```sql
CREATE TABLE book_device_identity (
  book_id     TEXT NOT NULL,
  uuid        TEXT NOT NULL,   -- EXTH 113, normalized: NUL padding and whitespace trimmed, lowercased
  source      TEXT NOT NULL,   -- 'sent' today; 'seen' is reserved for slice 2
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (book_id, uuid)
);
CREATE INDEX idx_book_device_identity_uuid ON book_device_identity(uuid);
```

No foreign key to `books` (ids are v4 uuids, never reused; the row must survive `replaceAllBooks` with foreign keys off). `deleteBook` removes the book's rows in its existing transaction (`db.ts:833`). `replaceAllBooks` is **not** changed to prune them: orphans are inert, because the claimant count in §3 counts live books only.

## 3. Match semantics

**The arm.** Book B is credited with device file `p` when all of:

1. `p` is in the **current scan** (`present` set, as the content arm already requires, `device-manager.ts:521-529`). A receipt never credits a file the device no longer holds.
2. `p`'s cached identity has a non-empty normalized `uuid` `u`, and `(B, u)` is a receipt.
3. **`u` has exactly one claimant among live library books.** Claimants are books in `db.getBooks()` that hold a receipt for `u`. Two or more: the arm credits none of them.
4. **`u` is a real identity on this device.** The device files carrying `u` must not disagree about their own title: if two or more of them carry different non-null `titleKey`s, `u` is a placeholder some tool wrote into many books, and the arm declines. Files with a null title are neutral. Byte-identical duplicates (the Nerd Reich case) share one `u` and one title and pass.

**Normalization.** EXTH values arrive NUL-padded to a four-byte boundary (3,788 of 36,259 records on the measured device; `device-transfer.md:37`), and `readExthRecords` (`mobi-header.ts:182-188`) does not strip them. Both the receipt and the device value are compared through one function (trim NUL and whitespace, lowercase). Comparing raw would miss exactly the padded ones.

**Precedence.** There is none, and that is deliberate. The existing three arms are a union ("a file is carrying the book if *any* of them says so", `device-manager.ts:555-556`); the identity arm joins the union. It never *removes* a credit another arm gave, so the existing behaviour and its tests are unchanged. The ambiguity guards in 3 and 4 are local to this arm: when it declines, the other arms still speak.

**Wrong positive vs wrong negative.** A wrong positive is worse here, on three counts the repo has already paid for: the badge claims a book that is not there (the invariant doc's reason for the title-uniqueness guard, `device-transfer.md:20`), the send button reads "On {device}" and offers no send, and **removal runs through the same rule** (`targetsForBook` *is* `pathsCarryingBook`, `device-manager.ts:738`) so a wrong positive *deletes a file* off a device. A wrong negative costs one re-send. Every guard above therefore resolves doubt toward "absent".

**The cases the brief asked for:**

| Case | Behaviour | Why |
| --- | --- | --- |
| **Two books share one 113** (a file imported twice; Calibre duplicates) | If both hold a receipt for it: **neither** is credited by this arm (guard 3). If only one was ever sent: that one is credited, the other is not. | Guard 3 counts receipts, so an unsent duplicate does not poison the sent one, and a sent pair cannot both claim one file. Removing the sent book deletes the file the device holds, which is that book's own. |
| **One book, two byte-identical files on the device** (the Nerd Reich shape) | Present; removal takes both. | Both carry the book's own 113. |
| **A 113 is missing** (no EXTH, KFX, PDF, unreadable header) | No receipt written; a file with no `uuid` never matches. The arm contributes nothing. | An empty value must be unrepresentable on both sides, or `'' === ''` credits every uuid-less file to every book with a blank receipt. |
| **The library file was replaced after the send** (re-import, `addFormatToExisting` overwrite, re-conversion) | **Still found**, because the receipt is the sent file's identity and the device copy has not changed. A device file carrying the *new* file's 113 with no receipt is not credited by this arm. | This is the case option (b) cannot handle and the reason the receipt is read from what was sent, not from the current NAS file. If the book is re-sent, a second receipt is added and either file is credited. |
| **PDF sent as PDF** | No receipt (no EXTH). After a restart plus a retitle it reads absent. | Unchanged from today and stated as a limit: nothing in a PDF's bytes names it. The filename arm and the in-session `sentFiles` still apply. |
| **PDF-only book sent as its reflow** | A receipt is written from the copied `reflow.azw3`'s 113. A later reflow regeneration re-converts to a *new* 113, which the old device copy does not carry — and the receipt is the old one, so it still matches. | The re-conversion changes the NAS file, not the receipt. |
| **`.kfx`** | No identity; unchanged, filename rule only. | `isMobiFamily` is false, nothing reads it. |
| **A sent book whose copy was deleted on the device** | Reads absent. | Guard 1. |
| **Receipt rows for a book that was deleted from the library** | Inert. | Claimants are counted over live books only, and `deleteBook` removes them. |

## 4. Cost bounds

Per **send**: one additional open and header read on the device copy (a USB volume; the send already spends seconds streaming the file and, since the covers slice, opens the *source* once more through `writeDeviceCover`). No share read is added.

Per **connect** (with a library of 7,000 books and a device of a few hundred to ~1,500 files):

| Work | Added by this design |
| --- | --- |
| Reads from the NAS share | **0** |
| Reads from the device | **0** — the arm consumes `deviceIdentities`, which `runKeyPass` already fills (a cold pass is 73 s *today*, unchanged; a warm one reads nothing but `stat`s) |
| SQLite | one `SELECT book_id, uuid FROM book_device_identity` per presence computation, beside the existing `db.getBooks()` (115 ms for 7,000 rows, `CLAUDE.md`'s measurement). Rows are bounded by sends made: **estimated** a few hundred to low thousands, i.e. a few milliseconds, **not measured** |
| CPU | building a `uuid → paths` index from the identity map (O(device files)) and a `uuid → claimant count` map (O(receipts)); per book, a lookup per receipt (O(books)). Nothing nested over 7,000 × 1,500 |

The existing guard that the 5 s poll stays readdir-only (`device-transfer.md:22`) is untouched: the arm runs only in `getOnDeviceBookIds` / `deviceFileOwners` / removal, never in `scanDocuments`.

## 5. Acceptance criteria

Each names a case and a mutation that must turn it red. The fixtures follow `docs/invariants/device-transfer.md` → *Testing this area*: real MOBI bytes from `test/helpers/mobi.ts` (never a mocked parser), a throwaway directory standing in for the volume, titles that cannot exist on a real device, and any file-existence claim about a removal asked of the *volume* explicitly. "Restart" in a test is the disconnect path that clears `sentFiles` (`device-manager.ts:849`) with the database kept.

**Slice 1 — receipt + arm**

1. **A retitled book is found after a restart.** Send book A (device copy carries uuid `u1`, name and embedded title "Old Title"), assert the receipt exists, retitle A to "New Title", restart, rescan, run the identity pass. `getOnDeviceBookIds` includes A. *Mutation:* delete the identity arm from `pathsCarryingBook`; or hold receipts in `sentFiles` instead of SQLite. Both fail the case.
2. **The same case also reaches the cover pass and removal.** After AC1, `deviceFileOwners` lists the file with `bookId = A`, and `removeBookFromDevice(A)` removes it (volume asked explicitly). *Mutation:* implement the arm inside `getOnDeviceBookIds` rather than `pathsCarryingBook`. Presence stays green; this case fails.
3. **Two books, one 113: neither is credited.** Books A and B both hold a receipt for `u1`; the device holds one retitled file carrying `u1`, matched by no other arm. Neither A nor B is present, and `removeBookFromDevice` for each throws "is not on" and the file still exists on the volume. *Mutation:* drop the claimant-count guard.
4. **One sent, one not, same 113: the sent one is credited.** B has no receipt. A is present, B is absent. *Mutation:* count claimants from the device's side (every book with the same NAS file) instead of receipts, which makes A absent.
5. **A placeholder 113 is not an identity.** Two device files carry `u1` but different embedded titles; A holds a receipt for `u1`. A is not credited by this arm. *Mutation:* drop guard 4. A variant with two files sharing `u1` *and* a title (byte-identical duplicates) credits A and removal takes both (count 2). *Mutation:* take only the first matching path.
6. **A book whose NAS file was replaced after the send is still found.** Send A (`u1`), then replace the library `.azw3` so it carries `u2`, retitle, restart: A is present from the device file carrying `u1`. A second device file carrying `u2` with no receipt is **not** credited. *Mutation:* make the arm read the book's *current* library file's 113 instead of the receipt.
7. **PDFs and uuid-less files write and match nothing.** Sending a PDF (and a book whose copy has no EXTH) leaves `book_device_identity` with no row for it and the send still lands `done`. A device file with `uuid = null` is not credited to a book that has a receipt of any value. *Mutation:* map a null `uuid` to `''` on either side, or accept an empty string in `putBookDeviceIdentity`.
8. **A PDF-only book sent as its reflow is recorded from the copied file.** The receipt equals the copied `reflow.azw3`'s 113; regenerating the reflow (new 113 on the library file) and retitling leaves the old device copy present. *Mutation:* record the 113 of the file *after* a re-conversion, or skip recording on the reflow branch.
9. **No NAS read on a connect where every device file matched by name.** With every device file credited by the filename or content arms, a connect and a presence computation make zero file operations under the library root and no `readEmbeddedIdentity` call on any path outside the mount; the header pass's opens on the mount equal the file count, as today. *Mutation:* add a lazy library-file read for any book without a name match, which turns this red.
10. **NUL-padded device values still match.** A device 113 stored with trailing NUL padding equals a receipt written from the unpadded value. *Mutation:* compare raw strings.
11. **A receipt never credits a file the device no longer holds.** Remove the file from the volume and rescan; A is absent. *Mutation:* credit from receipts without the `present` check.
12. **Recording can fail without failing the send.** If the destination's header cannot be read (the file is not MOBI-family, or the read throws), the job ends `done`, a `device_history` row is logged, no receipt is written, and nothing throws. *Mutation:* let the read's rejection propagate into `runTransfer`'s catch.
13. **The migration and the table's lifetime.** A fresh database has the table; a database at 009 gains it; `deleteBook` removes that book's rows; `replaceAllBooks` keeps every row. *Mutation:* prune receipts in `replaceAllBooks`.
14. **Nothing existing moves.** `device-manager.test.ts` and `transfer-queue.test.ts` pass with their current assertions untouched (the send receipt `noteSentFile` still fires with the same arguments, `transfer-queue.test.ts:179`). *Mutation:* let the new arm replace `pathsWeSent` and the existing send-receipt case turns red.

**Slice 2 — outline only (not ready to build; see §7).** (a) a book in `device_history` for this device, absent now, whose current library azw3/mobi carries the 113 of an otherwise-unowned device file, is credited after the one-shot reconcile; *mutation:* run it for every library book, not the history-narrowed set (a read count above the candidate set fails it). (b) a book whose library file was replaced since the old send is not credited. (c) a book that was deliberately removed from the device does not trigger a read on every later connect.

## 6. Impact

**Moves:** `getOnDeviceBookIds`, `deviceFileOwners` and `targetsForBook` answer *more* for a book with a receipt whose device copy carries a title the library no longer has; nothing else about their answers changes. The cover pass may now attribute (and find already-present) the entry for such a file. A new table; one extra header read per send.

**Must not move:** the 5 s poll stays readdir-only; the header pass's cost and pool; the cover pass's reads off the share; the send's format choice, destination name, `device_history` logging and `noteSentFile`; `metadata.json`, `catalog.json`, the sidecar, the preload surface, every renderer file (the renderer receives the same `string[]` of ids). The books' `formats` and `file_size_bytes` are untouched, including for the derived reflow azw3.

**Docs this implies changing, which I have not touched** (the invariant docs are outside this role): `docs/invariants/device-transfer.md` — line 18 (the "three ways" description grows a fourth), line 19's **Known gap** (closed for sends made after this ships; not for PDFs), and the Testing note about the identity fixtures; `docs/data-contracts.md` — the SQLite schema block gains `book_device_identity`; `tasks.md:27`. **No `CLAUDE.md` change is implied** and no invariant in its list bends (§8).

## 7. Slices, file budget, and the split

**Slice 1 (this spec's ACs 1-14), 10 files:**

| # | File | Change |
| --- | --- | --- |
| 1 | `electron/main/schema/migrations/010_book_device_identity.sql` | new table + index |
| 2 | `electron/main/services/db.ts` | import the migration; `putBookDeviceIdentity`, `getBookDeviceIdentities`; `deleteBook` prunes |
| 3 | `electron/main/services/db.test.ts` | AC 13, 7 (empty rejected) |
| 4 | `electron/main/services/device-manager.ts` | the arm, the normalizer, the claimant and placeholder guards, the `uuid → paths` index in `deviceLibrary` |
| 5 | `electron/main/services/device-manager.test.ts` | ACs 1-6, 9-11, 14 |
| 6 | `electron/main/services/transfer-queue.ts` | read the copied file's 113, record it |
| 7 | `electron/main/services/transfer-queue.test.ts` | ACs 7, 8, 12 |
| 8 | `docs/data-contracts.md` | schema block |
| 9 | `docs/invariants/device-transfer.md` | the three edits above (an owner/orchestrator edit, not the implementer's) |
| 10 | `tasks.md` | line 27 |

Seven code files plus three doc files, so at the bound with nothing spare. **If it overruns, the three doc files move to a doc-only change** (they are the only ones that are not the behaviour), and the match logic and its guards stay in `device-manager.ts` — if that file grows too much for the diff, the arm and its normalizer are extracted to a new `electron/main/services/device-identity-match.ts` (one added file, no change to the call sites in the list above).

**Boundaries crossed:** `electron/main` and `electron/main/schema/migrations` (the migration is the `contracts-engineer`'s territory per `CLAUDE.md`). **Not crossed:** `src/`, `sidecar/`, `metadata.json`. Route: `contracts-engineer` for the migration, `main-engineer` for the rest; `test-author` for ACs where the campaign wants attribution (`scripts/attribute-mutations.py`, per the invariant doc's testing note).

**Slice 2 — backfill for sends made before slice 1 ships. Needs its own spec and the owner's go.** Slice 1 is forward-only: **it does not rescue "The Nerd Reich" already on the device**, which was sent before any receipt existed. The narrowing key that makes option (b) tractable is `device_history`: a book with a successful row for this `device_id` (`device.id` is `kindle:${volume name}`, `device-manager.ts:792`, not a serial) that matches no device file now is a candidate; reading *its* library azw3/mobi 113 (one open each) and comparing with the device's otherwise-unowned uuids is a bounded, user-sized read, not a 7,000-file scan. The open design points are a negative cache (so a book deliberately removed from the device is not re-read on every connect, which needs a place to store "checked, no match" that slice 1's table does not have), the staleness limit (a library file replaced since the old send yields no match, which is a wrong negative only), and whether it runs on connect, behind the header pass like the cover pass, or on demand. The `source = 'seen'` value in slice 1's table is reserved for it; nothing else about it is built or specified here.

**Slice 3 (option (c), the deterministic writer 113) is not proposed.** It crosses into `sidecar/` and needs a device measurement first (above).

## 8. Invariants, and why each holds

| CLAUDE.md invariant | Why it holds |
| --- | --- |
| **1. `metadata.json` canonical; `catalog.json` derived** | Nothing is written to either. A receipt is machine-local provenance of what *this Mac* put on a USB device, the same class as `device_history` and `device_file_identity`; nothing is derived from it that another store needs, and no path writes the catalog. Option (a′) would have touched this invariant and is rejected for that reason. |
| **2. Every file lookup resolves by extension** | Slice 1 reads **no library file**. The send already resolves its source by extension (`findFormatFile`); the one new read is of the *destination* on the device, by the path the send just wrote. |
| **3. Nothing reads `formats[0]`** | Not touched. |
| **4. Sort keys derived at every write path** | No book write path is added; `book_device_identity` is not a `books` column. |
| **5. Reading state survives the round trip** | Not touched; the table is not a book field and `replaceAllBooks` leaves it be. |
| **6. A settled title renames its files** | Unchanged. This design exists *because* that rename cannot reach a device copy; it adds a way to find the copy and renames nothing. |
| **7. Row height is computed** | No renderer change. |
| **8. Business logic in `services/`** | The arm, the guards and the recording all live in services (`device-manager.ts`, `db.ts`, `transfer-queue.ts`). No IPC handler or preload change. |
| **9. The renderer never gets `file://`** | No path crosses to the renderer; it receives the same `string[]` of book ids. |
| **10, 11** | Not touched. |
| **12. Failures stay non-fatal** | Recording is best-effort and cannot fail a send (AC 12); the arm reads only in-memory identities and one local table, so there is no new NAS dependency and offline mode is unaffected; a failed or missing identity read leaves today's behaviour. |

Two repo rules beyond the numbered list also bear on this: the invariant doc's "the app's second path that deletes files on a mounted device" warning (removal shares this rule, so AC 3 asserts the file survives, and every fixture uses a throwaway volume), and its "one match rule, three arms" structure (AC 2 pins that the new arm is in the one function).

## 9. Known weak spots — expected, not only observed

- **Slice 1 will not fix the incident that prompted it.** Anything sent before the receipt table exists is still a wrong negative after a retitle and an unplug. This is the biggest gap between what the owner asked for and what slice 1 delivers; slice 2 exists for it, or one remove-and-resend.
- **A device filled by the first Mac and read by a second one knows nothing.** Receipts are per machine and per database. Option (c) or (a′) is the answer if that ever matters.
- **A 113 is only as unique as its maker.** Guard 4 (title agreement among files sharing one) catches the placeholder case I can imagine; a maker that writes a *per-series* or *per-author* 113 with identical titles is not catchable and would produce a wrong positive for a book that has a receipt for it. I have no measurement of how common any non-unique 113 is in the real library; **the 3 AC cases cover the shapes I could construct, not the ones the real device holds**, and the rate of "claimants ≥ 2" on the owner's data is the number to read before trusting guard 3's quiet degradation.
- **Guard 3 can silence a real match.** If a user sends a book, imports its file again as a second record and sends that too, both hold receipts for one 113 and neither is credited by this arm. That is the intended direction (a re-send), but it will read as a regression to someone who watched the badge work yesterday.
- **The destination read is a device read in the send's success path.** If the volume stalls there, the job's `done` is delayed. It sits after the verified copy and `noteSentFile`, but before `writeDeviceCover` and `emit(done)`, so a stall would hold the "Sending…" state. The mitigation is ordering it after `emit(done)`; I did not decide that because `refreshDeviceContents` follows `done` and the order of the two matters to the scan (see Open question 5).
- **`normalize` has to be used in exactly two places and nothing checks that.** AC 10 pins the padded case; a future third reader of `device_file_identity.uuid` that compares raw reintroduces it. The covers pass today names an entry from the raw value (`device-covers.ts:72`), which is a separate, existing question and is not changed here.
- **Device id is the volume name.** `kindle:${name}`; two Kindles both called "Kindle" share an id. Receipts are keyed by book and 113, not by device, so this design is immune, but slice 2's `device_history` narrowing is not.

## 10. Measurement ledger

**Executed:** none. This session had no shell; no test, script or query was run.

**Read-only** (read in the worktree at `/private/tmp/claude-501/s/192733821682/scratchpad/wt`): `CLAUDE.md`; `docs/invariants/device-transfer.md`; `docs/invariants/files-and-deletion.md` and `docs/invariants/nas-and-catalog.md` (searched for the `derived/`, extension-lookup and derived-catalog rules, not read end to end); `docs/data-contracts.md` (the `metadata.json` block, `device_history` DDL); `electron/main/services/device-manager.ts` (lines 20-340, 340-780); `electron/main/services/transfer-queue.ts` (55-265); `electron/main/services/mobi-header.ts` (160-193, exports); `electron/main/services/device-covers.ts` (signatures); `electron/main/services/db.ts` (822-900, 1250-1340); `electron/main/schema/migrations/004`, `005` (and the directory listing, 001-009); `sidecar/conversion/azw3/writer.py` (grep of 274, 282, 307, 310); `tasks.md:27`; the device-covers spec's header, for register. The 73 s / 1,555 / 86 / 1,343 / 3.9 s / 212 figures are the invariant doc's and the existing specs', not mine; the ~47 ms per open is my division of two of them.

**Not verified:** that the checkout is at `c388737`; that `test/helpers/mobi.ts` can emit the padded and the placeholder fixtures AC 5 and 10 need (named in the invariant doc, not opened); that `db.ts`'s migration list is explicit (it imports `migration005` by name, `db.ts:21`) so adding `010` is an import plus an array entry, and whether a test counts migrations; the SQLite row-count and time estimates in §4; whether the Kindle treats a re-sent same-113 file as the same book (relevant only to option (c)); how often non-unique 113s occur in the real library; `sourceFile` vs destination 113 being equal on an SMB-to-FAT copy (size is verified, bytes are not hashed, `transfer-queue.ts` "destination size is verified").
