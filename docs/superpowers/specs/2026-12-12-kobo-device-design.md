# Kobo as a second device kind — design

**Status:** Approved by the owner 2026-12-12. Plan: `docs/superpowers/plans/2026-12-12-kobo-device.md` (4 tasks, done). **Built and live-checked 2026-12-12** on branch `feat/kobo-device` (commits 596585f..b13bf81): gates clean, `npm test` 3845 passed; on the owner's Kobo an EPUB, MOBI and PDF landed byte-identical and opened, nothing under `.kobo/` changed, and removal took only the file and its `._` sibling. The reflow-EPUB branch has not yet been seen on the device. Rules now live in `docs/invariants/device-transfer.md` → _Kobo_. The owner chose the approach (a second device kind in the existing pipeline) and the scope of presence (files only, no database). Every other decision below is _my call_ unless it is marked as the owner's.
**Scope:** Musaeum recognises a connected Kobo, sends books to it, shows which books are on it, and removes them from it. This closes `tasks.md`'s _Kobo — not detected as a device_ entry.
**Depends on:** `docs/invariants/device-transfer.md` (every rule there that this document does not name still holds for a Kindle and is unchanged), `docs/invariants/files-and-deletion.md` (lookup by extension, the `derived/` folder).

---

## Intent

The owner is preparing his daughter's first e-reader, a Kobo (firmware 4.42, mounts as `/Volumes/KOBOeReader`). He wants to fill it from his library the way he fills his Kindle: plug it in, press _Send to Kobo_, and see which books are already on it.

**Her sources (the owner's words):** books from Musaeum and borrowed library books; buying from the Kobo store is unlikely. Library loans (OverDrive is built into the Kobo) live inside the device's hidden `.kobo/` folder, not as files on the volume, so they never collide with what Musaeum sends. **The one thing that matters about loans is that Musaeum never touches them.**

## Goals

- A connected Kobo appears in the sidebar beside the Kindle, with its free space.
- _Send to Kobo_ copies a readable file, with the progress, verified copy, failure sentences and `device_history` row a Kindle send has today.
- The on-device badge, the device view and single and bulk removal work for books Musaeum sent.
- The Kindle path is unchanged in behaviour, byte for byte.

## Non-goals

- **Reading or writing `KoboReader.sqlite`.** No reading-progress sync and no registering books in the device's library. Presence of books that arrived some other way is a later slice if it is ever wanted.
- **KEPUB conversion.** The Kobo reads EPUB natively. KEPUB renders better (chapter page counts, reading stats), but it is a conversion, and the owner's brief says no conversion.
- **Writing Musaeum's metadata into the sent copy** (title, author, series, cover). Sends copy the file as it is, as Kindle sends do today. Raised with the owner as a separate follow-up (series order for children's books); not in this design.
- **A general "EPUB device" profile** (Boox, PocketBook…). The owner chose a second kind; a profile table waits for a third device.

## Anti-goals

- Musaeum deletes, moves or writes anything outside its own folder on the Kobo. That covers `.kobo/` (the database, loans, store books), `.kobo-images/`, `.adobe-digital-editions/` and `fonts/`. This is the device-transfer doc's deleted-file incident, applied to a device that holds DRM loans.
- A Kindle-only pass (MOBI header reads, cover thumbnails, identity backfill) running against a Kobo, where it would cost a connect for nothing or write Kindle files onto it.
- A send that copies something the Kobo cannot open and reports success.

## Approaches

1. **A second device kind inside the existing pipeline (chosen by the owner).** `DeviceKind` gains `'kobo'`. Detection, transfer, presence and removal stay one code path, branching on the kind only where a Kindle fact is hard-coded: the destination folder, the format choice, conversion, and the Kindle-only background passes. Everything already proven on the Kindle carries over on day one.
2. **A general EPUB-reader profile:** a small table of signature, folder and formats. It is the same work as (1) expressed as data. Declined for now: one non-Kindle device does not justify the abstraction, and `'boox'` already sits unused in `DeviceKind`.
3. **Work through the Kobo's database:** register sends in it and read progress back. Rejected: writing it risks the device's library and her loans, and v1 does not need to read it.

## Decisions

### K1 — Detection

A volume under `/Volumes` is a Kobo when it holds a **`.kobo` directory**, checked with `fs.stat(...).isDirectory()`. The name alone does not qualify. The check runs **before** `looksLikeKindle`, because a Kobo holds neither `documents/` nor `system/`, and a volume should only ever be claimed by one kind.

- **Name:** `Kobo` when the volume carries the factory name `KOBOeReader`; otherwise the volume's own name. This mirrors the Kindle, whose factory volume name is already _Kindle_. Every sentence that names the device then reads _Send to Kobo_ and _On Kobo_ without a renderer change.
- **Free space:** read as for the Kindle (`freeBytes`, mount-point guarded, re-read every poll).
- **Id:** `kobo:${volumeName}`. The kind is decided before the known-device lookup in `scan()`, which today builds `kindle:${name}` before it detects anything. Kindle ids stay exactly as they are, because the backfill reads `device_history` by exact device id.
- **Never read:** the serial in `.kobo/version` is never read, logged or stored.

### K2 — Where a send lands

Sends land in **`Musaeum/`** at the top of the volume, which is created on the first send. The file is named `sanitizeTitle(book.title) + ext`, as on the Kindle, so the filename rule and the send receipt (`noteSentFile`) work unchanged. The Kobo scans the whole volume (apart from dot-folders) when it imports, so the folder does not affect what she sees; it bounds what Musaeum may scan and delete (K4).

The Kobo shows each book under the title and author inside the file, not under its filename. That follows from the non-goal above.

### K3 — What is sent: no conversion

The Kobo's format order is decided per book, finding each file by extension (invariant 2):

1. **EPUB**, if the book has one.
2. **MOBI**, if the book has one. The Kobo opens unprotected MOBI. _Settled in the live check (AC9, 2026-12-12): MOBI opens on the owner's Kobo, so it stays in the list._
3. **A PDF-only book: its reflow.** Run `reflow.ensure` (the reader's own pass, as the Kindle path already does) and copy `derived/reflow.epub` as `{title}.epub`. There is no AZW3 step. The derived-folder rules hold: nothing is added to `formats` or written to `metadata.json`.
4. **The PDF itself**, only as the fallback when the reflow refuses the book, the engine is down or the pass fails. Each case logs one line and never fails the send (invariant 12), as on the Kindle. The Kobo reads PDF natively.
5. **Otherwise, the send fails** with a sentence. An AZW3-only book (29 in the owner's library) gets: _"This book is only in AZW3, which a Kobo can't read."_ A folder with no readable file keeps the Kindle sentence's shape, naming the Kobo.

**A Kobo send never calls `convert_format`,** and never adds a format to a book.

`device_history.format` records what was copied: `epub` (a reflow included), `mobi` or `pdf`.

### K4 — Presence and removal: Musaeum's folder only

- **Scan:** the Kobo's scan root is `Musaeum/`, in place of the Kindle's `documents/`. The walk is the same `scanDocuments` (depth 2, dot entries skipped), parameterised by root. The 5 s poll stays readdir-only.
- **Matching:** presence uses the filename rule (gated by `titleIsUnique`, as today) and this connection's send receipts. The content arm and the identity arm need MOBI headers and stay Kindle-only. A Kobo therefore runs **no header pass, no cover pass and no backfill pass**: `scheduleKeyPass` returns for a non-Kindle device.
- **Removal:** `removeFilesAt` refuses any path that resolves outside the device's scan root. That is `Musaeum/` on a Kobo, and the guard is the same `relative()` check that today pins `documents/`. A removed file takes its `._` AppleDouble sibling with it. A Kobo has no `.sdr` folders; the `.sdr` delete is harmless (`force: true`) but is skipped for a Kobo, so the code does not claim a Kindle fact about it.
- **Not attempted:** removal does not touch `.kobo-images/` or the database. The Kobo drops a book whose file is gone at its next import.

**Known limits (accepted):**

- Receipts are cleared at disconnect (today's rule). After a replug, a book retitled after its send, or one whose title the library holds twice, reads as absent. The fix is a later EPUB identity arm (the OPF's `dc:identifier`); it is not in v1.
- Books copied onto the Kobo outside `Musaeum/`, and loans, are invisible to presence. That is what the anti-goal requires.

### K5 — Covers

**A Kobo send writes no cover.** The Kobo renders its own covers (into `.kobo-images/`) from the EPUB's cover image when it imports a book; that is how its store items there were made. `writeDeviceCover` is called only for a Kindle. A book whose EPUB declares no cover image shows the Kobo's generic cover. That is accepted for v1 and checked in AC9.

### K6 — Where the kind is decided

There is one place per Kindle fact, each keyed on `device.kind`:

| Fact                                                                                  | File                                    | Kindle                                       | Kobo                      |
| ------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------- | ------------------------- |
| detection and name                                                                    | `device-manager.ts`                     | `looksLikeKindle`                            | `.kobo/` directory (K1)   |
| scan root                                                                             | `device-manager.ts`                     | `documents/`                                 | `Musaeum/` (K2, K4)       |
| background passes                                                                     | `device-manager.ts` (`scheduleKeyPass`) | header → covers → backfill                   | none                      |
| format choice and conversion                                                          | `transfer-queue.ts`                     | azw3 → mobi → convert; PDF via reflow → azw3 | K3, no conversion         |
| cover on send                                                                         | `transfer-queue.ts`                     | `writeDeviceCover`                           | none                      |
| `.sdr` on removal                                                                     | `device-manager.ts`                     | deleted                                      | skipped                   |
| identity receipt after the copy (`readEmbeddedIdentity` → `db.putBookDeviceIdentity`) | `transfer-queue.ts`                     | written                                      | **not read, not written** |

**The receipt row is load-bearing for the Kindle.** `book_device_identity` has no device column, so a receipt written by a Kobo MOBI send would be read by the Kindle's presence and removal arms, and would upgrade an undoable `'backfill'` receipt to `'sent'`. A Kobo send therefore skips the identity read and the receipt entirely _(my call, from the builder check)_. Only the scan, `removeFilesAt` and `removeFilesWithStem` take the scan root as a parameter. `pruneKeyCache` and the cover pass keep `documents/`, because neither runs for a Kobo.

`DeviceKind` in `src/types/device.types.ts` gains `'kobo'`; the renderer needs no other change. `docs/invariants/device-transfer.md` gains a _Kobo_ section stating K1–K5 and the anti-goal. Its existing text stays the Kindle's.

## Acceptance criteria

1. A volume with a `.kobo/` directory is recognised as `kind: 'kobo'`, named `Kobo` when the volume is `KOBOeReader` and by its own name otherwise. A volume with neither `.kobo/` nor the Kindle signature is not a device. A volume carrying both signatures is a Kobo.
2. A Kobo send of an EPUB book copies the EPUB to `Musaeum/{sanitized title}.epub`, verifies the size and records `device_history` with format `epub`. `convert_format`, `writeDeviceCover` and `db.putBookDeviceIdentity` are never called.
3. A book with EPUB and MOBI sends the EPUB. A MOBI-only book sends the MOBI. A PDF-only book with a produced or producible reflow sends `reflow.epub` as `{title}.epub` without changing `formats`. A PDF the reflow refuses sends the PDF. A book holding only AZW3 and PDF takes the PDF branch. An AZW3-only book fails with K3's sentence and copies nothing.
4. Presence reads `Musaeum/` only. A file Musaeum sent is _on device_ within one poll. A file placed elsewhere on the volume (at the root, or under `.kobo/`) never is.
5. A Kobo connect runs no header pass, no cover pass and no backfill pass, and opens no file on the device.
6. Removal deletes only paths inside `Musaeum/`: a path that resolves outside it is refused. Neither single nor bulk removal touches `.kobo/`, `.kobo-images/` or anything outside `Musaeum/`.
7. Nothing under `.kobo/` is read. `.kobo/version` is never opened.
8. The existing Kindle suites pass unchanged. A Kindle send, connect and removal behave as before.
9. **Live, on the owner's Kobo** (an isolated profile, books from the real library):
   - Send three books: an EPUB with a cover, a PDF-only book that reflows, and a MOBI-only book.
   - Eject in Finder. On the Kobo, all three import and open, and the EPUB shows its cover.
   - Replug: all three read _On Kobo_.
   - Remove one, eject: the Kobo no longer lists it, and her other content is untouched.

Unit tests decide 1–8 (vitest, with the fake `/Volumes` stand-in of `device-manager.test.ts`, which already rehomes every call production code can make). Item 9 is the owner's device. Fixture titles must not exist on a real device (`The Fixture Codex` style), per the device-transfer doc's testing rules.

## Slices

One slice: `src/types/device.types.ts`, `device-manager.ts`, `transfer-queue.ts`, their tests, and the invariant doc. It is all `electron/main` plus one type line, about 6 files.

A CHANGELOG `[Unreleased]` bullet: _Kobo e-readers are recognised: send books to one, see which are on it, and remove them._

## Left to the builder

- How the kind-specific facts are expressed: a small per-kind record or inline branches. K6's table is the list either way.
- The exact sentence for a folder with no readable file.
- **Known limit carried:** two records with one title (a PDF and an EPUB of one book) both send `{title}.epub` and overwrite each other on the Kobo. This is the device-transfer doc's existing open item.
- Whether `scanDocuments` is renamed (for example `scanDeviceBooks`) when it gains its root parameter.
