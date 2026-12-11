"""Reading a Calibre library's metadata.db (the migration's and the PDF top-up's source).

The fixture is the slice of Calibre's schema `read_calibre_db` queries, with
Calibre's own table and column names. What it pins is how an author's name
crosses over: Calibre keeps a comma inside a name as `|`, and a migration that
copied that form wrote "Appelo| Jurgen" into 51 books (census, 2026-12-11).
"""

import sqlite3

from extractors.calibre_db import read_calibre_db

SCHEMA = """
CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, sort TEXT, author_sort TEXT,
                    path TEXT, series_index REAL, pubdate TEXT);
CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE books_authors_link (id INTEGER PRIMARY KEY, book INTEGER, author INTEGER);
CREATE TABLE series (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE books_series_link (id INTEGER PRIMARY KEY, book INTEGER, series INTEGER);
CREATE TABLE publishers (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE books_publishers_link (id INTEGER PRIMARY KEY, book INTEGER, publisher INTEGER);
CREATE TABLE comments (id INTEGER PRIMARY KEY, book INTEGER, text TEXT);
CREATE TABLE languages (id INTEGER PRIMARY KEY, lang_code TEXT);
CREATE TABLE books_languages_link (id INTEGER PRIMARY KEY, book INTEGER, lang_code INTEGER);
CREATE TABLE ratings (id INTEGER PRIMARY KEY, rating INTEGER);
CREATE TABLE books_ratings_link (id INTEGER PRIMARY KEY, book INTEGER, rating INTEGER);
CREATE TABLE identifiers (id INTEGER PRIMARY KEY, book INTEGER, type TEXT, val TEXT);
CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE books_tags_link (id INTEGER PRIMARY KEY, book INTEGER, tag INTEGER);
"""


def library(tmp_path, authors: list[str]) -> str:
    """A one-book Calibre library whose book has `authors`, stored as Calibre stores them."""
    tmp_path.mkdir(exist_ok=True)
    conn = sqlite3.connect(tmp_path / "metadata.db")
    conn.executescript(SCHEMA)
    conn.execute(
        "INSERT INTO books (id, title, sort, author_sort, path) VALUES (1, 'A Book', 'Book, A', '', 'x/A Book (1)')"
    )
    for i, name in enumerate(authors, start=1):
        conn.execute("INSERT INTO authors (id, name) VALUES (?, ?)", (i, name))
        conn.execute("INSERT INTO books_authors_link (book, author) VALUES (1, ?)", (i,))
    conn.commit()
    conn.close()
    return str(tmp_path)


def author_of(tmp_path, authors: list[str]) -> str:
    return read_calibre_db(library(tmp_path, authors))["books"][0]["author"]


def test_every_comma_inside_a_name_reads_back_as_a_comma(tmp_path):
    # Calibre's `Karp| Harvey` is the name "Karp, Harvey", one person; a name
    # can hold more than one
    assert author_of(tmp_path / "one", ["Karp| Harvey"]) == "Karp, Harvey"
    assert author_of(tmp_path / "two", ["Brooks| Jr.| Frederick P."]) == "Brooks, Jr., Frederick P."


def test_co_authors_join_with_an_ampersand(tmp_path):
    names = author_of(tmp_path, ["Gerard J. Tortora", "Bryan Derrickson"]).split(" & ")
    assert sorted(names) == ["Bryan Derrickson", "Gerard J. Tortora"]
