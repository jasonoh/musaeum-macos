"""A book's spine text and flattened TOC, for the phone's book rung.

Read-only: it opens the EPUB, writes nothing, and answers a refusal (DRM, no
readable spine, not a zip) as `{"error"}` rather than raising, so one unreadable
book is a line the caller reports, not a failed frame.
"""

import zipfile
from xml.etree.ElementTree import ParseError

from lxml import etree

from conversion.azw3.epub import TocEntry, read_epub
from conversion.azw3.markup import parse_xhtml


def _section_text(data: bytes, path: str) -> str:
    try:
        root = parse_xhtml(data, [], path)
    except (etree.LxmlError, ValueError):
        return ""  # an unreadable document (0 bytes, say) is an empty section; the rest of the book counts
    body = root if root.tag == "body" else root.find("body")
    if body is None:
        return ""
    return "".join(body.itertext())


def _flatten(entries: list[TocEntry], depth: int, out: list[dict]) -> None:
    for entry in entries:
        out.append({"label": entry.title, "href": entry.href, "depth": depth})
        _flatten(entry.children, depth + 1, out)


def book_sections(path: str) -> dict:
    try:
        epub = read_epub(path)
        sections = [{"href": p, "text": _section_text(epub.files[p], p)} for p in epub.spine]
    except (ValueError, KeyError, ParseError, zipfile.BadZipFile) as e:  # OSError stays raised: transient I/O
        return {"error": str(e)}
    toc: list[dict] = []
    _flatten(epub.toc, 0, toc)
    return {"sections": sections, "toc": toc}
