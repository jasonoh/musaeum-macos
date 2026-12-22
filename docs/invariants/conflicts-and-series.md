# Conflict resolution & series

> Moved verbatim from `CLAUDE.md` (2026-09-15 doc split). `CLAUDE.md` carries
> the one-line index; this file carries the payload. Heading levels were
> promoted (`###` → `##`) and a handful of cross-references repointed —
> nothing else changed.

**Read before:** touching the conflict queue UI or series display.

---

## Conflict Resolution UI

- Surfaced as a review queue (badge count in sidebar → modal)
- Never blocks import flow
- Per-conflict: side-by-side candidate comparison, click to choose
- "Accept all from Source X" shortcut
- Any answer locks the field, including one that picks what the book already holds: the merge applies its best candidate before the review, so that is a common answer, and unlocked the next fetch asked again (2026-12-22)
- Resolutions logged (`metadata_conflicts.chosen_source`) and fed back into auto-resolution scoring on future hydrations

**The badge is a number the renderer was *told*, not something it reads.** `useUIStore.conflictCount` moves only on the `conflictQueueUpdated` event — or once, when `useLibrary` mounts and reads the queue — while the modal itself reads fresh on every open. So *every* path that changes the conflict set has to announce the new count, or the badge keeps a number the modal will contradict: reported 2026-09-20 as "4 next to *Needs Review*, and nothing to review", which only a full restart cleared. Two paths did not announce it, and both are now funneled through a single function so they cannot drift apart again — deleting a book (`book-delete.removeBook`) and any adoption (`library-sync.adopt`, because `replaceAllBooks` prunes the conflicts of a book the incoming catalog no longer has: it runs with the foreign keys off and deletes them in the same transaction). The announcement is unconditional rather than "only when that book had conflicts" — one rule with no branch is one a future path cannot half-follow.

Measured *after* the report, on the real library, which is how the mechanism was settled rather than guessed: 42 conflict rows, **all resolved**, zero unresolved and **zero orphans** — so the number on screen had never been the database's, and the delete had in fact cleaned up after itself.

**A book's deletion takes its field overrides with it too — by construction, since 2026-10-11.** They used to live in one JSON map in `app_config` (`field_overrides`), which nothing cascades, and the map was found holding an id no `books` row matched (six fields, from the book deleted in that same report); `fieldOverrides.forget(id)` rode this funnel to clean it up. The claims are now a column on the row (`books.owned_fields`, portable decisions slice 1), so they die with it and `forget` is gone. A conflict is the other dependent, and it is deleted inside `db.deleteBook` (the `books` FK would otherwise block the delete).

**A conflict that has been answered, or that nothing can answer, must be closable (2026-10-31).** Reported on *The Philosopher in the Valley*: a fresh import queued a cover conflict (Google's blank page vs. OpenLibrary's Spanish edition), the person then chose the right jacket in the cover picker, and the queue still asked for a cover. Measured on the real row: the book's `owned_fields` held `cover` (21:43:28), the on-disk cover was the file's own jacket, and conflict #103 was still unresolved — the picker's `settleChoice` wrote and locked the cover but never touched the queue, and the file's own jacket has no URL, so the queue could not have offered it anyway. Three rules now hold: (1) **any cover write by hand (`settleChoice`) dismisses that book's open cover conflicts** and announces the count; (2) **`importer.hydrate` judges the sidecar's reply against the locks as they stand when it lands**, not as they stood when it was asked for — the RPC can run for minutes — and reports `conflicts` as what survived the filter; (3) **`metadata:dismissConflict` ("None of these")** closes a conflict with `resolved = 1` and a *null* `chosen_source`, so it changes nothing on the book, locks nothing, and — because `getSourcePreferences` counts only chosen sources — teaches the merge nothing. Known and not fixed: a hydration that overlaps a hand-picked cover has already had the sidecar write `cover_full.jpg` by then (the filenames are fixed), so the row is protected but the file can be overwritten; and the cover scorer has no notion of a *blank* or *wrong-language* jacket.

A conflict's candidate list can never offer the same value twice: `sidecar/pipeline/conflict.py` normalizes the candidates and queues a review only when at least two of them differ, so two choices that look like the same wrong author are genuinely different strings — a *matching* problem (which book the fetch found), not a queue defect.

---

## Series Convention

```json
{
  "series_name": "The Expanse",
  "series_index": 1.0,
  "series_total": 9,
  "series_display": "The Expanse #1"
}
```

- `series_index` is float (supports 0.5, 1.5 for novellas)
- Display format: drop `.0` for whole numbers — use the shared `seriesDisplay()` helper in `src/types/book.types.ts`
- `series_total` from Goodreads where available

---
