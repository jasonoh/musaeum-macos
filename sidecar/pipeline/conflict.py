"""Metadata merging + conflict detection.

Sources agree → auto-resolve. Sources disagree on high-stakes fields
(title, author, series) → pick the best candidate for the merged record AND
queue a conflict for review. Low-stakes fields (publisher, dates, description)
auto-resolve by source priority to keep the review queue quiet.

User resolution history (source_preferences) biases candidate scoring: a
source the user has repeatedly chosen for a field wins ties.
"""

import json
import re

from pipeline.authors import author_keys, join_authors

SOURCE_PRIORITY = {
    "google_books": 4,
    "openlibrary": 3,
    "goodreads": 3,
    "calibre": 2,
    "embedded": 1,
}

# Fields where disagreement queues a review conflict
REVIEWED_FIELDS = ("title", "author", "series")

# The fields the merge owns — a field no source supplies is blanked by the main
# process (portable-decisions D6/D7), so the vocabulary is stated here once, in
# the same names the locks use (`HydratedField` in the TS types).
MERGE_FIELDS = (
    "title",
    "author",
    "series",
    "publisher",
    "published_date",
    "language",
    "description",
    "identifiers",
    "tags",
)

# One supply test per field, matching the value each merge branch reads.
_SUPPLY = {
    "title": lambda d: d.get("title"),
    "author": lambda d: _authors(d),
    "series": lambda d: d.get("series"),
    "publisher": lambda d: d.get("publisher"),
    "published_date": lambda d: d.get("published_date"),
    "language": lambda d: d.get("language"),
    "description": lambda d: d.get("description"),
    "identifiers": lambda d: d.get("identifiers"),
    "tags": lambda d: d.get("tags"),
}


def _authors(data: dict) -> str:
    """Every author one source names, as the one string a book stores."""
    return join_authors(a.get("name") for a in data.get("authors") or [])


def unsupplied_fields(sources: dict) -> list:
    """The merge-owned fields no source had a value for.

    Computed over the raw sources and **ignoring the lock** (D3 as written): a
    locked field is still absent when nothing supplies it, so it is blanked all
    the same — the lock only keeps the merge from proposing a candidate.
    """
    return [
        field
        for field in MERGE_FIELDS
        if not any(data and _SUPPLY[field](data) for data in sources.values())
    ]


def _norm(value: str) -> str:
    return re.sub(r"[^\w\s]", "", (value or "").lower()).strip()


def _score(source: str, field: str, preferences: dict) -> float:
    base = SOURCE_PRIORITY.get(source, 0)
    learned = preferences.get(field, {}).get(source, 0)
    return base + min(learned, 5) * 0.5


def _merge_author(cands: list, current, preferences: dict) -> tuple:
    """(the `(source, value)` to write or None, the conflict to queue or None).

    **A co-authored book is never overwritten.** Sources often list only the
    first author, so when every name they give is already on the book there is
    nothing to say; any other name is a person's to judge, and the book keeps
    its list meanwhile. A book with one author or none takes the best source at
    once, like a title, and a difference from the book is queued too.
    """
    ours = author_keys(current)
    theirs = [author_keys(value) for _, value in cands]
    if len(ours) > 1:
        applied = None
        disagree = any(not keys <= ours for keys in theirs)
    else:
        applied = max(cands, key=lambda c: _score(c[0], "author", preferences))
        disagree = len({*theirs, *([ours] if ours else [])}) > 1
    if not disagree:
        return applied, None

    choices = [{"source": n, "value": v} for n, v in cands]
    if ours and ours not in theirs:
        choices.insert(0, {"source": "library", "value": current})
    return applied, {"field": "author", "candidates": choices}


def merge_metadata(
    sources: dict, preferences: dict, locked_fields=(), current_author=None
) -> tuple:
    """sources: {source_name: normalized metadata dict}.

    `locked_fields` are the fields the user has set themselves: they are not
    candidates at all, so nothing is merged for them and no conflict is queued
    (the main process also drops them from the reply before writing — see the
    field-overrides design, D3/D6).

    `current_author` is the book's author string as it stands, which the author
    rule compares every source against (see `_merge_author`).

    Returns (merged: dict, conflicts: list of {field, candidates},
    missing_fields: list of merge-owned field names no source supplied).
    """
    merged = {}
    conflicts = []
    locked = set(locked_fields or ())

    def candidates_for(field, value_fn):
        # One place decides what may be proposed: a locked field has no
        # candidates, which is what keeps it out of the merge and out of the
        # review queue without a second rule per field below.
        if field in locked:
            return []
        out = []
        for name, data in sources.items():
            if not data:
                continue
            value = value_fn(data)
            if value:
                out.append((name, value))
        return out

    # --- title / author: reviewed fields ---
    field = "title"
    cands = candidates_for(field, lambda d: d.get("title"))
    if cands:
        distinct = {}
        for name, value in cands:
            distinct.setdefault(_norm(value), []).append((name, value))
        best_source, best_value = max(cands, key=lambda c: _score(c[0], field, preferences))
        merged[field] = best_value
        if len(distinct) > 1:
            conflicts.append(
                {
                    "field": field,
                    "candidates": [{"source": n, "value": v} for n, v in cands],
                }
            )

    author_cands = candidates_for("author", _authors)
    if author_cands:
        applied, author_conflict = _merge_author(author_cands, current_author, preferences)
        if applied:
            source, value = applied
            merged["author"] = value
            # The source's own sort key speaks for one name only
            names = sources[source]["authors"]
            sort = names[0].get("sort") if len(names) == 1 else None
            merged["authors"] = [{"name": value, "sort": sort}]
        if author_conflict:
            conflicts.append(author_conflict)

    # --- series: goodreads is authoritative; conflict when others disagree ---
    series_cands = candidates_for("series", lambda d: d.get("series"))
    if series_cands:
        best = max(series_cands, key=lambda c: _score(c[0], "series", preferences))
        merged["series"] = best[1]
        names = {_norm(s.get("name", "")) for _, s in series_cands}
        if len(names) > 1:
            conflicts.append(
                {
                    "field": "series",
                    "candidates": [
                        {"source": n, "value": json.dumps(s)} for n, s in series_cands
                    ],
                }
            )

    # --- quiet fields: highest-priority source wins, no review ---
    for field in ("publisher", "published_date", "language"):
        cands = candidates_for(field, lambda d, f=field: d.get(f))
        if cands:
            merged[field] = max(cands, key=lambda c: _score(c[0], field, preferences))[1]

    # Description: longest wins — length is the best cheap proxy for quality
    desc_cands = candidates_for("description", lambda d: d.get("description"))
    if desc_cands:
        merged["description"] = max(desc_cands, key=lambda c: len(c[1]))[1]

    # Identifiers and tags: union across sources (higher priority overrides)
    identifiers = {}
    tags = []
    for name, data in sorted(sources.items(), key=lambda kv: _score(kv[0], "identifiers", preferences)):
        if not data:
            continue
        # The union is the one place these two fields are built without going
        # through `candidates_for`, so the lock is honored here too
        if "identifiers" not in locked:
            identifiers.update({k: v for k, v in (data.get("identifiers") or {}).items() if v})
        if "tags" not in locked:
            for t in data.get("tags") or []:
                if t not in tags:
                    tags.append(t)
    if identifiers:
        merged["identifiers"] = identifiers
    if tags:
        merged["tags"] = tags[:12]

    # Provenance for metadata.json
    fetched = {}
    for name, data in sources.items():
        if data and data.get("fetched_at"):
            fetched[name] = {
                "fetched_at": data["fetched_at"],
                "match_confidence": data.get("match_confidence", 1.0),
            }
    if fetched:
        merged["metadata_sources"] = fetched

    return merged, conflicts, unsupplied_fields(sources)
