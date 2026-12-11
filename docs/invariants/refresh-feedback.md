# Metadata refresh feedback

> Moved verbatim from `CLAUDE.md` (2026-09-15 doc split). `CLAUDE.md` carries
> the one-line index; this file carries the payload. Heading levels were
> promoted (`###` → `##`) and a handful of cross-references repointed —
> nothing else changed.

**Read before:** changing what a re-fetch reports, or the toast surface.

---

## Metadata refresh feedback

Pressing **Re-fetch metadata** (the detail panel's ↻ button, or the context menu) reports three things it used to leave to inference: that a fetch is running, what it changed, and why it failed. The button's own state covers the first (`ui.store.refreshingBooks`, subscribed as a boolean per book, so only the book being refreshed re-renders — plus a spinner chip on its card, which is the only sign left when the panel has moved on to another book), and the other two arrive as a **toast** when the fetch settles.

- **`importer.hydrate` returns what it did** (`HydrateOutcome` in `src/types/metadata.types.ts`) rather than only logging it: `{ok: true, changed, conflicts}` or `{ok: false, error}`. Still never throws — a failed hydration is non-fatal by design — so import and the bulk job ignore the value, while the re-fetch reports it.
- **Only a real change counts as a change.** `applyHydration` diffs against the row before writing and reports the user-facing field each changed column belongs to (`HYDRATED_KEY_FIELD` → `HydratedField`). Two exclusions carry that: `sort_title`/`author_sort` are derived companions and are *not* in the map (a backfilled sort key is not a title change, and reporting it would put "Title" on every refresh of a book that arrived without one); and the cover hangs on the sidecar's byte comparison, not the row's path — the paths are fixed names (`cover_full.jpg`), so `select_cover` hashes what it is about to write against what is there and returns `changed`. Without that, the most visible change a refresh can make would be the one thing never reported.
- **"Nothing changed" is the answer most worth giving**, and it is a different toast from success (`No new metadata found` / "already has the latest details"). A refresh that finds nothing new used to look identical to one that did nothing at all.
- **A conflict queues a review offer**, not a claim of success: the toast carries a *Review* action that opens the conflict queue.
- **The single-book path is the one awaited hydration.** Import and the bulk job keep the non-blocking contract; this one is a user action with a person waiting, and the panel that launched it can be gone by the time the answer arrives — which is why the report goes to the store rather than to component state. Everything funnels through `lib/metadata-refresh.ts`, so the button and the context menu cannot drift.
- **Failures keep their own words.** Pre-flight rejections (offline, no metadata engine, no EPUB/MOBI/AZW3 to read) and in-flight sidecar errors are passed through as the toast's detail line rather than flattened into "failed".

`components/shared/Toasts.tsx` is the surface: bottom-center (never over the detail panel's action row, which is where these are triggered), at `z-[60]` — above the modals, because a completion report must not be hidden behind a panel opened while the job ran. The store owns dismissal (`notify`/`dismissToast`, 3 on screen, errors last longest, an identical message refreshing the toast instead of stacking a twin). It also replaces the two `alert()` calls that used to interrupt with an OS dialog.

The **bulk** job reports itself once at the end, through the same surface: the status-bar counter simply disappears when the run ends, which is the least informative moment of a job that may have been canceled or cut short by the share dropping. `BulkHydrateProgress` therefore carries `updated` (books that actually changed), `stopped: 'canceled' | 'offline'`, and `lastError` — and `failed` is now a real number: `hydrate` returning its failure is what let the loop stop counting a dead fetch as a finished one.

The **bulk metadata edit** (tags, series, read status across a selection; `services/bulk-edit.ts`) reports the same way and for the same reason: `StatusBar` shows _Editing metadata n/N…_ with a Cancel while it runs, and `lib/bulk-edit-feedback.ts` (`describeBulkEdit`) words the end once as a toast — edited, already matched, skipped, failed (with the last error), stopped offline, or canceled (with how many were not reached). The counts ride in the toast because an edit can move books out of a filtered view, so the screen cannot show what happened. The books that failed (`BulkEditProgress.failedIds`) are **added** to the selection as the retry set; nothing already selected is removed, and the usual prune on load still applies.

## An import whose file could not be read

An import never fails for want of metadata: when the sidecar's extraction call **rejects** (a broken EPUB or PDF, text saved under an `.epub` name, or the 30 s timeout), the file is still imported under its filename title, and hydration still runs on that title. What it no longer does is say nothing. The importer sets `metadataUnreadable: true` on the job at that moment, so every later `ImportProgress` event and the `ImportResult` carry it — on every outcome after the extraction: a new book, a gate answered `skip` or `add_format`, a refusal by policy (`duplicate: 'reject'`), and a failure later in the import (2026-12-09, triage item 47).

**It means the file, and only the file.** It is absent when the file was read but carries no metadata of its own (a normal file, not a broken one), when the format has no extractor (MOBI, AZW3), and when the sidecar was not available to ask — that last case is the app's state, not the file's, and stays silent. The import card is where it is shown: `ImportOverlay`'s gold note, _Couldn't read this file's metadata — titled from its filename_, beside the duplicate note and never on a failed or skipped card. It is not a toast, because the toast surface above is the re-fetch's and the bulk job's. A finished card that carries either note stays up 15 s instead of 5 s (`NOTED_CARD_LINGER_MS` in `hooks/useLibrary.ts`), so a drop of several files does not clear a note before it is read.

---
