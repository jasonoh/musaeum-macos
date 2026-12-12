# Kobo as a second device kind — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Musaeum recognises a connected Kobo, sends it a readable file with no conversion into `Musaeum/`, shows which books are there, and removes them, while the Kindle path stays byte-for-byte unchanged.

**Architecture:**

- A new pure module, `services/device-kind.ts`, holds the per-kind facts: the book folder and the display name.
- `device-manager.ts` gains Kobo detection, a kind-aware scan root and removal guard, and the rule that background passes are Kindle-only.
- `transfer-queue.ts` splits its format choice by kind. On a Kobo it skips the identity receipt and the cover entry.
- `src/types/device.types.ts` gains `'kobo'`. The renderer needs nothing else.

**Tech Stack:** Electron 45 main process (TypeScript strict), vitest through `npm test` (Electron-as-Node).

**Spec:** `docs/superpowers/specs/2026-12-12-kobo-device-design.md` (K1–K6, AC1–AC9). Before touching code, read `docs/invariants/device-transfer.md` in full, including its _Testing this area_ section: the fake-`/Volumes` stand-in, the deleted-file incident, and fixture titles. Also read `docs/invariants/files-and-deletion.md` → _The `derived/` folder_.

## Global Constraints

- **Musaeum never deletes, moves or writes anything outside `Musaeum/` on a Kobo.** That covers `.kobo/`, `.kobo-images/`, `.adobe-digital-editions/` and `fonts/`. Nothing under `.kobo/` is read, and `.kobo/version` is never opened (it holds the serial). The only `.kobo` call allowed is the `stat` of the directory itself.
- **Detection:** a volume holding a `.kobo` **directory** (`stat(...).isDirectory()`) is a Kobo. It is checked **before** `looksLikeKindle`.
- **Names and ids:** the id is `kobo:${volumeName}`, and Kindle ids stay `kindle:${volumeName}`. The name is `Kobo` when the volume is `KOBOeReader`, otherwise the volume's own name.
- **Book folder:** `Musaeum` on a Kobo, `documents` on a Kindle. The destination filename stays `sanitizeTitle(book.title) + ext`.
- **Kobo format order:**
  1. the EPUB;
  2. else the MOBI;
  3. else, for a book with a PDF, the reflow: `derived/reflow.epub`, copied as `{title}.epub`, with `format` recorded as `epub`;
  4. else that PDF;
  5. else a failure.

  A Kobo send **never calls `convert_format`**, never adds a format to a book, and never writes `metadata.json`.

- **Failure sentences, verbatim:**
  - `This book is only in AZW3, which a Kobo can't read.` for a book whose only format is AZW3.
  - `This book's folder has no EPUB, MOBI or PDF — nothing a Kobo can read.` otherwise.
- **A Kobo send never calls `readEmbeddedIdentity`, `db.putBookDeviceIdentity` or `writeDeviceCover`.**
- **A Kobo connect runs no header pass, no cover pass and no backfill pass,** and opens no file on the device.
- **Removal on a Kobo** refuses any path that resolves outside `Musaeum/`. It deletes the file and its `._` sibling, and never a `.sdr`.
- **The Kindle suites pass unchanged.** Existing Kindle tests are not edited except to add `kind`-neutral setup a shared helper needs.
- **Fixtures:**
  - Titles that cannot exist on a real device, in the `The Fixture Codex` style.
  - The fake Kobo volume is named `KOBOeReader` and holds a `.kobo/` directory.
  - No test touches the real `/Volumes`; every new filesystem call goes through the stand-in.
- Every new test is proven able to fail. Run a scripted single-point break that only that test catches. Restore by rewriting the saved original file, never by `git checkout`.
- Pre-push: `npm run typecheck`, `npm run lint`, `npx prettier --check` on touched files, and the full `npm test` (never `npx vitest`). The baseline is 183 files and 3821 passed.
- Prettier's `^<` count on a touched doc must not rise. Markdown prose is not hard-wrapped.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A `/Volumes/KOBOeReader` that is a bare directory, or one where `.kobo` is a file:** it is not a device. A left-behind mount point must not appear as a Kobo with the boot disk's space. (Test in Task 1.)
2. **A file outside `Musaeum/` whose stem matches a library book** (for example `The Fixture Codex.epub` at the volume's root): it never reads as present, and no removal deletes it. (Tests in Tasks 1 and 2.)
3. **A Kindle and a Kobo connected at once:**
   - both are listed;
   - each is scanned in its own folder;
   - the Kindle's header pass still runs, and the Kobo opens nothing;
   - unplugging the Kobo leaves the Kindle connected.

   (Test in Task 1.)

4. **A book holding only AZW3 and PDF, sent to a Kobo:** it takes the reflow or PDF branch. It does not get the AZW3 sentence. (Test in Task 3.)
5. **A MOBI sent to a Kobo leaves `book_device_identity` untouched,** so it cannot upgrade a Kindle `'backfill'` receipt or credit a Kindle file. (Test in Task 3.)

## File Structure

| File                                                                                | Responsibility                                                            |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `src/types/device.types.ts`                                                         | `DeviceKind` gains `'kobo'`                                               |
| `electron/main/services/device-kind.ts` (new)                                       | pure per-kind facts: `bookFolderFor`, `deviceDisplayName`                 |
| `electron/main/services/device-kind.test.ts` (new)                                  | its cases                                                                 |
| `electron/main/services/device-manager.ts`                                          | detection, kind-aware scan and removal, Kindle-only passes                |
| `electron/main/services/device-manager.test.ts`                                     | Kobo stand-in helpers and cases                                           |
| `electron/main/services/transfer-queue.ts`                                          | the per-kind format choice and destination; Kindle-only receipt and cover |
| `electron/main/services/transfer-queue.test.ts`                                     | Kobo send cases                                                           |
| `docs/invariants/device-transfer.md`, `tasks.md`, `CHANGELOG.md`, the spec's Status | the record                                                                |

---

### Task 1: Detect a Kobo and scan its `Musaeum/` folder

**Files:**

- Create: `electron/main/services/device-kind.ts`, `electron/main/services/device-kind.test.ts`
- Modify: `src/types/device.types.ts`; `electron/main/services/device-manager.ts` (`scan`, `scanDocuments`, `refreshDeviceContents`, `scheduleKeyPass`)
- Test: `electron/main/services/device-manager.test.ts`

**Interfaces:**

- Produces, in `device-kind.ts`:

```ts
export const KOBO_BOOK_FOLDER = 'Musaeum'
/** The folder on the volume that sends land in, presence scans and removal is confined to. */
export function bookFolderFor(kind: DeviceKind): string // 'kobo' → 'Musaeum'; otherwise 'documents'
/** `KOBOeReader` → `Kobo` for a Kobo; every other volume keeps its own name. */
export function deviceDisplayName(kind: DeviceKind, volumeName: string): string
```

- Produces, in `device-manager.ts`:
  - `scanDocuments(mountPath: string, kind: DeviceKind = 'kindle'): Promise<Map<string, string[]>>` walks `join(mountPath, bookFolderFor(kind))`. The default keeps every Kindle caller as it is.
  - `looksLikeKobo(mountPath: string): Promise<boolean>`, private.

- [ ] **Step 1: Write the failing tests.**
  - `device-kind.test.ts`:
    - `bookFolderFor('kobo')` is `'Musaeum'`, and `'documents'` for `'kindle'` and `'boox'`.
    - `deviceDisplayName('kobo', 'KOBOeReader')` is `'Kobo'`.
    - `deviceDisplayName('kobo', 'Ada’s Kobo')` is `'Ada’s Kobo'`.
    - `deviceDisplayName('kindle', 'KOBOeReader')` is `'KOBOeReader'`.
  - `device-manager.test.ts`: add `putOnKobo(relPath, contents?)`, which writes under `<volumes>/KOBOeReader/Musaeum/`, and `plugKobo(volume = 'KOBOeReader')`, which creates `<volumes>/<volume>/.kobo/` and mounts it. Then add `describe('a Kobo')` with these cases:
    - `is announced as kind kobo, named Kobo, with its own free space`: `getConnectedDevices()` equals `[{ id: 'kobo:KOBOeReader', kind: 'kobo', name: 'Kobo', mountPath: '/Volumes/KOBOeReader', freeBytes: 13_000_000_000 }]` (AC1).
    - `a renamed Kobo keeps its volume name`: a volume `Ada’s Kobo` with `.kobo/` gets `name: 'Ada’s Kobo'`.
    - `a bare KOBOeReader directory, or one whose .kobo is a file, is not a device` (Review Focus 1).
    - `a volume carrying both .kobo/ and the Kindle signature is a Kobo` (AC1).
    - `presence reads Musaeum/ only` (AC4, Review Focus 2):
      - library book `The Fixture Codex`;
      - `putOnKobo('The Fixture Codex.epub')`: `getOnDeviceBookIds('kobo:KOBOeReader')` holds it;
      - a second library book `The Fixture Almanac` with its file at the volume root and another under `.kobo/`: never present.
    - `a Kobo connect opens no file and runs no background pass` (AC5): put a real MOBI fixture (`test/helpers/mobi.ts`) under `Musaeum/`, poll, and assert `opens === 0` and that `system/thumbnails` was never created on the volume.
    - `nothing under .kobo/ is read` (AC7): put `.kobo/version` and `.kobo/KoboReader.sqlite` files, poll, and assert that no `readdir`, `open` or `readFile` reached a path under `/Volumes/KOBOeReader/.kobo/`. Spy on the stand-in's shims; the only `.kobo` call allowed is the `stat` of `.kobo` itself.
    - `a Kindle and a Kobo together` (Review Focus 3):
      - both are listed;
      - the Kindle's `documents/` file and the Kobo's `Musaeum/` file each credit their own book;
      - the Kindle's header pass ran (`opens > 0`, with a MOBI on the Kindle);
      - after `rmSync` of the Kobo volume and a poll, `deviceDisconnected` is broadcast with `'kobo:KOBOeReader'` and the Kindle is still listed.
- [ ] **Step 2: Run the tests and expect failure.** Run `npm test -- electron/main/services/device-kind.test.ts electron/main/services/device-manager.test.ts`. Expected: `device-kind` fails because the module is not found, and the Kobo cases fail because no device is listed.
- [ ] **Step 3: Implement.**
  - **`device-kind.ts`** as specified.
  - **The scan loop in `scan()`:**
    1. A known device is found as `devices.get(`kobo:${name}`) ?? devices.get(`kindle:${name}`)`.
    2. Its re-scan calls `scanDocuments(mountPath, device.kind)`.
    3. For an unknown volume: `if (await looksLikeKobo(mountPath))`, build a Kobo `Device` with `deviceDisplayName`; `else if (await looksLikeKindle(...))`, keep the Kindle branch as it is.
    4. The connect path calls `scanDocuments(mountPath, kind)`.
  - **`refreshDeviceContents`** passes `device.kind`.
  - **`scheduleKeyPass`** returns at once unless `getDevice(deviceId)?.kind === 'kindle'`.
- [ ] **Step 4: Run `npm run typecheck && npm test`.** Expected: the baseline plus the new cases, and no existing case edited.
- [ ] **Step 5: Prove each new test can fail.** One scripted break per case:
  - check `.kobo` with `access` instead of `isDirectory()`;
  - check Kindle first;
  - return the volume name unmapped;
  - scan `documents` for a Kobo;
  - scan the volume root for a Kobo;
  - drop the `scheduleKeyPass` guard;
  - in `looksLikeKobo`, read `.kobo/version`;
  - build the id as `kindle:` for a Kobo.

  Narrow any break that trips two cases.

- [ ] **Step 6: Commit.** Run `git add` on the five files by name, then `git commit -m "feat(device): recognise a Kobo and read which books are in its Musaeum folder"`.

---

### Task 2: Removal is confined to `Musaeum/` on a Kobo

**Files:**

- Modify: `electron/main/services/device-manager.ts` (`removeFilesAt`, `removeFilesWithStem`, `removeBookFromDevice`, `removeBooksFromDevice`)
- Test: `electron/main/services/device-manager.test.ts`

**Interfaces:**

- Consumes Task 1's `bookFolderFor` and the kind-aware `scanDocuments`.
- Produces:
  - `removeFilesAt(mountPath: string, paths: string[], kind: DeviceKind = 'kindle'): Promise<number>` guards with `relative(resolve(join(mountPath, bookFolderFor(kind))), resolve(path))`, and deletes the `.sdr` only when `kind === 'kindle'`.
  - `removeFilesWithStem(mountPath, stem, kind = 'kindle')`, which passes `kind` through.
  - The two book-level functions pass `device.kind` to both the scan and `removeFilesAt`.

- [ ] **Step 1: Write the failing tests** in `describe('a Kobo')`:
  - `removing a book deletes its Musaeum/ file and its ._ sibling, and nothing else` (AC6):
    - put `Musaeum/The Fixture Codex.epub` and `Musaeum/._The Fixture Codex.epub`, plus `The Fixture Codex.epub` at the root, `.kobo/KoboReader.sqlite`, `.kobo-images/1/2/x - N3_FULL.parsed` and a folder `Musaeum/The Fixture Codex.sdr/`;
    - `removeBookFromDevice` answers `{ removed: 1 }`;
    - the first two are gone. The root file, the `.kobo` and `.kobo-images` files, and the `.sdr` folder are all still there. Ask the volume itself through a Kobo `existsOnDevice` variant, not `exists`.
  - `bulk removal on a Kobo stays inside Musaeum/`: the same layout, run through `removeBooksFromDevice`, gives the same survivors (Review Focus 2).
  - `a path outside Musaeum/ is refused even when handed in directly`: `removeFilesAt('/Volumes/KOBOeReader', ['/Volumes/KOBOeReader/.kobo/KoboReader.sqlite'], 'kobo')` returns `0` and the file survives.
- [ ] **Step 2: Run the tests and expect failure.** Run `npm test -- electron/main/services/device-manager.test.ts`. Expected: the direct-path case deletes the file, because today's guard pins `documents/`, and the Kobo removal finds nothing.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run `npm test`.**
- [ ] **Step 5: Prove each test can fail.**
  - Guard against the volume root instead of the book folder: the direct-path case fails.
  - Delete the `.sdr` for every kind: the first case fails on the `.sdr` survivor.
  - Pass no `kind` from `removeBooksFromDevice`: the bulk case fails.
- [ ] **Step 6: Commit.** Run `git commit -m "feat(device): removal from a Kobo deletes only inside its Musaeum folder"`.

---

### Task 3: A Kobo send: the right file, no conversion, no Kindle side effects

**Files:**

- Modify: `electron/main/services/transfer-queue.ts` (`runTransfer`; a new `chooseKoboSource`; a new `reflowedEpub`, which `reflowedAzw3` then calls)
- Test: `electron/main/services/transfer-queue.test.ts`

**Interfaces:**

- Consumes `bookFolderFor` from `device-kind.ts`. That module is imported directly and is not part of the `./device-manager` mock.
- Produces, all private:

```ts
/** The reflow's EPUB for a PDF-only book, or null when it refuses, the engine is down or the pass throws (logs one line). */
async function reflowedEpub(bookId: string): Promise<string | null>
/** The Kobo's choice (K3): the file to copy and the format to record, or throws the spec's sentence. */
async function chooseKoboSource(
  book: Book,
  bookDir: string,
  job: TransferJob
): Promise<{ sourceFile: string; format: BookFormat }>
```

- The existing Kindle choice moves unchanged into `chooseKindleSource(book, bookDir, job)` with the same return shape. `reflowedAzw3` becomes `reflowedEpub`, then the conversion, with identical logs and identical behaviour.
- `runTransfer`:
  1. Picks the chooser by `device.kind`.
  2. Copies into `join(device.mountPath, bookFolderFor(device.kind))`.
  3. Runs the identity read, the receipt and `writeDeviceCover` only when `device.kind === 'kindle'`.
- `emit(job, { status: 'converting' })` is used on a Kobo only while `reflow.ensure` runs, with `format: 'epub'`.

- [ ] **Step 1: Write the failing tests** in `describe('a Kobo send')`. Point `getDevice` at `{ id: 'kobo:KOBOeReader', kind: 'kobo', name: 'Kobo', mountPath: <tmp mount> }` and spy on `db.putBookDeviceIdentity` and on `writeDeviceCover`:
  - `an EPUB book copies the EPUB into Musaeum/ and converts nothing` (AC2): the file is at `<mount>/Musaeum/The Fixture Codex.epub` with the source's size. `logDeviceTransfer` is called with format `'epub'`. `sidecar.call`, `writeDeviceCover` and `putBookDeviceIdentity` are never called. `<mount>/documents` does not exist.
  - `EPUB beats MOBI; a MOBI-only book sends the MOBI` (AC3), as two cases.
  - `a PDF-only book sends its reflow as {title}.epub without touching formats` (AC3): `reflow.ensure` resolves `PRODUCED`, and `derived/reflow.epub` exists. The file arrives as `Musaeum/The Fixture Codex.epub` with the reflow's bytes. The format recorded is `'epub'`. `db.updateBook`, `importer.writeMetadataJson` and `sidecar.call` are never called.
  - `a PDF the reflow refuses goes as the PDF` (AC3): the default `REFUSED` gives `Musaeum/The Fixture Codex.pdf` and format `'pdf'`.
  - `an AZW3 + PDF book takes the PDF branch` (Review Focus 4): no AZW3 sentence, and a PDF or reflow arrives.
  - `an AZW3-only book fails with the Kobo sentence and copies nothing`: the job error is exactly `This book is only in AZW3, which a Kobo can't read.` and `Musaeum/` holds nothing.
  - `a folder with nothing readable fails with the Kobo sentence`: exactly `This book's folder has no EPUB, MOBI or PDF — nothing a Kobo can read.`
  - `a MOBI sent to a Kobo records no identity` (Review Focus 5): a real MOBI fixture with an EXTH 113. `putBookDeviceIdentity` is never called, and the `book_device_identity` row seeded beforehand as `'backfill'` is unchanged.
- [ ] **Step 2: Run the tests and expect failure.** Run `npm test -- electron/main/services/transfer-queue.test.ts`. Expected: the Kobo sends land in `documents/` as converted AZW3.
- [ ] **Step 3: Implement** as specified. Every existing Kindle case in the file must pass unedited.
- [ ] **Step 4: Run `npm run typecheck && npm test`.**
- [ ] **Step 5: Prove each test can fail.** One break per case:
  - copy into `documents`;
  - prefer MOBI over EPUB;
  - drop MOBI from the Kobo list;
  - convert the reflow to AZW3 on a Kobo;
  - record `'pdf'` for the reflow;
  - check AZW3 before PDF;
  - change one word of each sentence;
  - run the identity block for every kind;
  - run `writeDeviceCover` for every kind.
- [ ] **Step 6: Commit.** Run `git commit -m "feat(device): send a Kobo its EPUB, MOBI or reflow with no conversion"`.

---

### Task 4: The record, and the live check on the owner's Kobo

**Files:**

- `docs/invariants/device-transfer.md`: retitle it _Kindle and Kobo transfer_ and add a `## Kobo` section after the Kindle one, stating K1–K5 and the anti-goal as rules, with their reasons, and pointing at the spec. The Kindle text is unchanged.
- `CHANGELOG.md`: one `[Unreleased]` bullet: _Kobo e-readers are recognised: send books to one, see which are on it, and remove them._
- `tasks.md`: the _Kobo — not detected as a device_ entry becomes `[x]`, with the spec, the plan, the PR and the live result.
- The spec's Status line.

- [ ] **Step 1: Run the live check, agent half** (AC9). Before starting, ask the owner to **eject the Kindle**: a dev instance would otherwise run the Kindle's header pass against it.
  1. Make a scratch local library and an isolated profile (`MUSAEUM_USER_DATA`). Let the app create its DB, quit, then add `app_config` rows pointing the library at the scratch folder. Leave `GOOGLE_BOOKS_API_KEY` unset.
  2. Copy three books the owner names from the real library into the scratch library, by import: an EPUB with a cover, a PDF-only book that reflows, and a MOBI-only book.
  3. Launch from a Python subprocess with `start_new_session=True` and `npm run dev -- -- --inspect=9230`.
  4. Over the inspector, confirm that `getConnectedDevices()` shows `Kobo`. Send the three books, and confirm that `/Volumes/KOBOeReader/Musaeum/` holds three files and that all three read present.
  5. Confirm by listing that nothing else on the volume changed: compare a `find` of the volume, excluding `.kobo/`, `.Spotlight-V100` and `.fseventsd`, taken before and after.
  6. Stop the app via `app.quit` over 9230.
- [ ] **Step 2: Run the live check, owner half.** The owner ejects in Finder and confirms on the Kobo that all three import and open, and that the EPUB shows its cover. On replug, all three read _On Kobo_ (agent: relaunch and check). The owner removes one and ejects, then confirms the Kobo no longer lists it and nothing else changed.
  - If MOBI does not open, the plan's fallback (spec K3) is to drop MOBI from the Kobo list in a follow-up commit. That means one line, its test flipped to the AZW3-style refusal, and a sentence that names MOBI.
- [ ] **Step 3: Write the record.**
  - Fill in the docs above with the live results: what imported, whether the cover showed, and the MOBI verdict.
  - Confirm that Prettier's `^<` count has not risen on `tasks.md` (baseline 10) or on the invariant doc.
- [ ] **Step 4: Commit.** Run `git add` on the four files by name, then `git commit -m "docs(device): record Kobo support and its live check"`.
