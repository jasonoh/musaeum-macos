"""Author names inside the one string a book stores.

`split_authors` and `join_authors` mirror `splitAuthors` / `joinAuthors` in
`src/types/book.types.ts`; the two must read a string the same way.
"""

import re

AUTHOR_JOINER = " & "


def split_authors(author) -> list:
    """ "A & B", "A and B", "A; B" and "A, B, C" as names. A single comma is one
    inverted name ("Pratchett, Terry"), never two."""
    names = []
    for part in re.split(r"&|;|\band\b", author or "", flags=re.IGNORECASE):
        commas = part.split(",")
        for piece in commas if len(commas) > 2 else [part]:
            name = " ".join(piece.split())
            if name:
                names.append(name)
    return names


def join_authors(names) -> str:
    """Names as the one string a book stores, each name once."""
    unique = {}
    for name in names:
        if name and name.strip():
            unique.setdefault(author_key(name), " ".join(name.split()))
    return AUTHOR_JOINER.join(unique.values())


def author_key(name: str) -> tuple:
    """One name, for comparison only: case, punctuation and word order dropped,
    so "Pratchett, Terry" is "Terry Pratchett"; spaced initials are joined, so
    "J. R. R. Tolkien" is "J.R.R. Tolkien"."""
    words = []
    initials = ""
    for word in re.sub(r"[^\w\s]", " ", name.replace("'", "").replace("’", "").lower()).split():
        if len(word) == 1:
            initials += word
            continue
        if initials:
            words.append(initials)
            initials = ""
        words.append(word)
    if initials:
        words.append(initials)
    return tuple(sorted(words))


def author_keys(author) -> frozenset:
    """Everyone named in a book's author string, as comparison keys."""
    return frozenset(author_key(n) for n in split_authors(author))
