"""A fetch must not drop a book's co-authors.

The rule (owner, 2026-12-21): a co-authored book keeps its own list when every
fetched name is already on it; any other disagreement goes to the review queue
with the book's list among the choices. Before this, the merge read only each
source's first author and wrote it over "A & B" without a word.
"""

import pytest

import pipeline.hydration as hydration
from pipeline.authors import author_key, split_authors
from pipeline.conflict import merge_metadata

OMENS = "Neil Gaiman & Terry Pratchett"


def _by(*names) -> dict:
    return {"authors": [{"name": n, "sort": None} for n in names]}


def _values(conflict) -> dict:
    return {c["source"]: c["value"] for c in conflict["candidates"]}


@pytest.mark.parametrize(
    "fetched",
    [
        ("Neil Gaiman",),
        ("Terry Pratchett",),
        ("Terry Pratchett", "Neil Gaiman"),
        ("Pratchett, Terry",),
    ],
)
def test_names_already_on_the_book_leave_its_authors_alone(fetched):
    merged, conflicts, missing = merge_metadata(
        {"google_books": _by(*fetched)}, {}, current_author=OMENS
    )

    # Nothing proposed, so the row keeps its string and its own sort key
    assert "authors" not in merged and "author" not in merged
    assert conflicts == []
    assert "author" not in missing


def test_a_name_the_co_authored_book_lacks_is_queued_and_not_applied():
    merged, conflicts, _ = merge_metadata(
        {"google_books": _by("Neil Gaiman", "Someone Else"), "openlibrary": _by("Neil Gaiman")},
        {},
        current_author=OMENS,
    )

    assert "authors" not in merged and "author" not in merged
    (conflict,) = conflicts
    assert conflict["field"] == "author"
    assert _values(conflict) == {
        "library": OMENS,
        "google_books": "Neil Gaiman & Someone Else",
        "openlibrary": "Neil Gaiman",
    }


def test_the_book_is_not_offered_twice_when_its_own_file_says_the_same():
    _, (conflict,), _ = merge_metadata(
        {"embedded": _by("Neil Gaiman", "Terry Pratchett"), "google_books": _by("Someone Else")},
        {},
        current_author=OMENS,
    )

    assert _values(conflict) == {"embedded": OMENS, "google_books": "Someone Else"}


def test_a_single_author_book_takes_the_winner_and_queues_the_difference():
    merged, (conflict,), _ = merge_metadata(
        {"google_books": _by("Neil Gaiman", "Terry Pratchett")}, {}, current_author="Neil Gaiman"
    )

    assert merged["authors"] == [{"name": OMENS, "sort": None}]
    assert _values(conflict) == {"library": "Neil Gaiman", "google_books": OMENS}


def test_a_single_author_book_still_takes_the_winners_spelling():
    merged, conflicts, _ = merge_metadata(
        {"google_books": _by("Frank Herbert")}, {}, current_author="frank herbert"
    )

    assert merged["author"] == "Frank Herbert"
    assert conflicts == []


def test_a_book_with_no_author_takes_every_name_once():
    merged, conflicts, _ = merge_metadata(
        {"google_books": _by("Neil Gaiman", "Terry Pratchett", "Neil Gaiman")}, {}
    )

    assert merged["authors"] == [{"name": OMENS, "sort": None}]
    assert conflicts == []


def test_a_locked_author_is_not_proposed_against_the_book():
    merged, conflicts, _ = merge_metadata(
        {"google_books": _by("Someone Else")}, {}, ["author"], current_author=OMENS
    )

    assert "authors" not in merged
    assert conflicts == []


def test_split_authors_reads_a_string_as_the_app_does():
    # The cases of `splitAuthors` in src/types/book.types.test.ts
    assert split_authors("Brad Feld and Jason Mendelson") == ["Brad Feld", "Jason Mendelson"]
    assert split_authors("A One; B Two") == ["A One", "B Two"]
    assert split_authors("Alexander Anderson") == ["Alexander Anderson"]
    assert split_authors("Pratchett, Terry") == ["Pratchett, Terry"]
    assert split_authors("A One, B Two, C Three") == ["A One", "B Two", "C Three"]
    assert split_authors("  A  &  B ;C and   D  ") == ["A", "B", "C", "D"]
    assert split_authors(None) == []


def test_initials_are_one_name_however_they_are_spaced():
    assert author_key("J.R.R. Tolkien") == author_key("J. R. R. Tolkien")
    assert author_key("Neil Gaiman") != author_key("Neil Gaiman Jr.")


def test_the_hydration_hands_the_book_to_the_merge_and_searches_one_name(tmp_path, monkeypatch):
    asked = []

    def google(isbn, title, author):
        asked.append(author)
        return {"title": "Good Omens", **_by("Neil Gaiman")}

    monkeypatch.setattr(hydration, "fetch_google_books", google)
    monkeypatch.setattr(hydration, "fetch_openlibrary", lambda *a: None)
    monkeypatch.setattr(hydration, "gather_candidates", lambda *a, **k: [])
    monkeypatch.setattr(
        hydration, "select_cover", lambda *a, **k: {"cover": None, "review": False, "candidates": []}
    )

    result = hydration.hydrate_metadata(
        book_id="b",
        file_path=str(tmp_path / "absent.azw3"),
        book_dir=str(tmp_path),
        known={"title": "Good Omens", "author": OMENS},
        source_preferences={},
    )

    assert asked == ["Neil Gaiman"]
    assert "authors" not in result["metadata"]
    assert result["conflicts"] == []
