"""The series number in a Goodreads series link's text ('The Expanse #1').

`_split_series_number` replaced `^(.*?)\\s*#([\\d.]+)\\s*$`, whose lazy name
and the whitespace after it could split a run of spaces any way (Sonar S8786).
These pin that it reads what the regex read.
"""

import time

from fetchers.goodreads import _split_series_number


def test_a_name_then_a_number():
    assert _split_series_number("The Expanse #1") == ("The Expanse", "1")
    assert _split_series_number("Discworld   #3.5  ") == ("Discworld", "3.5")


def test_the_last_hash_is_the_number():
    assert _split_series_number("#1 Fan #2") == ("#1 Fan", "2")


def test_no_number_after_the_hash_is_no_number():
    assert _split_series_number("The Expanse") is None
    assert _split_series_number("The Expanse #") is None
    assert _split_series_number("The Expanse # 1") is None
    assert _split_series_number("The Expanse #1 extra") is None


def test_a_name_may_not_span_a_line():
    assert _split_series_number("The\nExpanse #1") is None
    # Whitespace between the name and the hash may, as `\\s*` could
    assert _split_series_number("The Expanse\n#1") == ("The Expanse", "1")


def test_a_long_run_of_spaces_is_linear():
    # The old regex took over a second on this in CPython (measured 2026-12-11)
    text = "a" + " " * 30_000 + "#x"
    start = time.perf_counter()
    assert _split_series_number(text) is None
    assert time.perf_counter() - start < 0.25
