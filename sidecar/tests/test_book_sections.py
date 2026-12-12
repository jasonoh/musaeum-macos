import zipfile

from extractors.book_sections import book_sections
from tests.azw3_kf8 import build_epub, xhtml
from tests.test_azw3_epub import ADOBE_ENCRYPTION, replace_member


def test_sections_are_the_spine_in_order_with_body_text(tmp_path):
    path = build_epub(
        tmp_path / "b.epub",
        chapters=[
            ("c1.xhtml", xhtml("<h1>One</h1><p>first  para</p>\n<p>second</p>")),
            ("c2.xhtml", xhtml("<p>two</p>\n")),
        ],
    )
    out = book_sections(str(path))
    assert [s["href"] for s in out["sections"]] == ["OEBPS/c1.xhtml", "OEBPS/c2.xhtml"]
    assert out["sections"][0]["text"] == "Onefirst  para\nsecond"  # textContent: no collapsing, no trim
    assert out["sections"][1]["text"] == "two\n"  # the trailing newline survives: no trim


def test_the_toc_is_flattened_depth_first_and_keeps_fragments(tmp_path):
    path = build_epub(
        tmp_path / "b.epub",
        chapters=[("c1.xhtml", xhtml("<p>a</p>")), ("c2.xhtml", xhtml("<p>b</p>"))],
        toc=[("One", "c1.xhtml", [("Inner", "c1.xhtml#x", [])]), ("Two", "c2.xhtml", [])],
    )
    assert book_sections(str(path))["toc"] == [
        {"label": "One", "href": "OEBPS/c1.xhtml", "depth": 0},
        {"label": "Inner", "href": "OEBPS/c1.xhtml#x", "depth": 1},
        {"label": "Two", "href": "OEBPS/c2.xhtml", "depth": 0},
    ]


def test_comments_and_head_text_are_not_section_text(tmp_path):
    path = build_epub(
        tmp_path / "b.epub",
        chapters=[("c1.xhtml", xhtml("<p>kept<!-- dropped -->tail</p>", title="not body"))],
    )
    assert book_sections(str(path))["sections"][0]["text"] == "kepttail"


def test_a_legacy_encoding_decodes_by_its_declaration(tmp_path):
    body = (
        '<?xml version="1.0" encoding="windows-1252"?><html xmlns="http://www.w3.org/1999/xhtml">'
        "<head><title>t</title></head><body><p>café “q”</p></body></html>"
    )
    path = build_epub(tmp_path / "b.epub", chapters=[("c1.xhtml", "<p/>")])
    replace_member(path, "OEBPS/c1.xhtml", body.encode("windows-1252"))
    with zipfile.ZipFile(path) as z:
        assert z.read("OEBPS/c1.xhtml") == body.encode("windows-1252")
    assert book_sections(str(path))["sections"][0]["text"] == "café “q”"


def test_a_malformed_chapter_still_yields_its_text(tmp_path):
    path = build_epub(
        tmp_path / "b.epub",
        chapters=[("c1.xhtml", "<html><body><p>open<p>shut</body></html>")],
    )
    assert book_sections(str(path))["sections"][0]["text"] == "openshut"


def test_an_empty_spine_document_is_an_empty_section_not_a_failure(tmp_path):
    path = build_epub(
        tmp_path / "b.epub",
        chapters=[("c1.xhtml", xhtml("<p>one</p>")), ("c2.xhtml", "<p/>"), ("c3.xhtml", xhtml("<p>three</p>"))],
    )
    replace_member(path, "OEBPS/c2.xhtml", b"")
    out = book_sections(str(path))
    assert [s["text"] for s in out["sections"]] == ["one", "", "three"]


def test_a_drm_book_is_a_refusal_not_a_raise(tmp_path):
    path = build_epub(tmp_path / "b.epub", chapters=[("c1.xhtml", xhtml("<p>one</p>"))])
    replace_member(path, "META-INF/encryption.xml", ADOBE_ENCRYPTION.encode())
    assert set(book_sections(str(path))) == {"error"}


def test_the_rpc_is_registered():
    import main

    assert "book_sections" in main.METHODS
