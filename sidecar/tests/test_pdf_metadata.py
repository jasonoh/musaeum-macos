import io

import pytest
from PIL import Image
from pypdf import PdfWriter

from extractors.pdf_metadata import extract_pdf_metadata, render_pdf_cover


@pytest.fixture
def pdf_with_metadata(tmp_path):
    path = tmp_path / "sample.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.add_metadata({"/Title": "Practical SQL", "/Author": "Anthony DeBarros"})
    with open(path, "wb") as fh:
        writer.write(fh)
    return str(path)


@pytest.fixture
def pdf_without_metadata(tmp_path):
    path = tmp_path / "1982_scan_final_v2.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    with open(path, "wb") as fh:
        writer.write(fh)
    return str(path)


def test_extracts_embedded_title_and_author(pdf_with_metadata):
    result = extract_pdf_metadata(pdf_with_metadata)
    assert result["title"] == "Practical SQL"
    assert result["authors"] == [{"name": "Anthony DeBarros", "sort": None}]
    assert result["identifiers"] == {}


def test_missing_metadata_returns_none_title(pdf_without_metadata):
    result = extract_pdf_metadata(pdf_without_metadata)
    assert result["title"] is None
    assert result["authors"] == []


def test_corrupt_file_raises(tmp_path):
    bad = tmp_path / "not_a.pdf"
    bad.write_bytes(b"this is not a pdf")
    with pytest.raises(Exception):
        extract_pdf_metadata(str(bad))


def test_render_cover_returns_decodable_jpeg(pdf_with_metadata):
    data = render_pdf_cover(pdf_with_metadata)
    assert data is not None
    img = Image.open(io.BytesIO(data))
    assert img.format == "JPEG"
    assert img.width >= 400


def test_render_cover_returns_none_for_corrupt_file(tmp_path):
    bad = tmp_path / "not_a.pdf"
    bad.write_bytes(b"junk")
    assert render_pdf_cover(str(bad)) is None


def test_render_cover_logs_failure_for_corrupt_file(tmp_path, capsys):
    bad = tmp_path / "not_a.pdf"
    bad.write_bytes(b"junk")
    result = render_pdf_cover(str(bad))
    assert result is None
    err = capsys.readouterr().err
    assert "pdf_metadata" in err
    assert str(bad) in err


# --- the two shapes of PDF the Phase 1.5 backlog asked about: one with no pages,
# and one that is encrypted. Built here with pypdf's RC4 unless a case says AES,
# which pypdf reads only through the `cryptography` package.


@pytest.fixture
def zero_page_pdf(tmp_path):
    path = tmp_path / "empty.pdf"
    writer = PdfWriter()
    writer.add_metadata({"/Title": "An Empty Document", "/Author": "Nobody"})
    with open(path, "wb") as fh:
        writer.write(fh)
    return str(path)


def _encrypted_pdf(path, user_password, algorithm="RC4-128"):
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.add_metadata({"/Title": "A Locked Book", "/Author": "Someone"})
    writer.encrypt(user_password=user_password, owner_password="owner", algorithm=algorithm)
    with open(path, "wb") as fh:
        writer.write(fh)
    return str(path)


def test_a_zero_page_pdf_still_gives_its_embedded_title(zero_page_pdf):
    # The document information dictionary is not on a page, so a file with none
    # still names itself; only its cover is missing.
    result = extract_pdf_metadata(zero_page_pdf)
    assert result["title"] == "An Empty Document"
    assert result["authors"] == [{"name": "Nobody", "sort": None}]


def test_a_pdf_that_needs_a_password_raises_rather_than_reading_as_empty(tmp_path):
    # The raise is the signal: the importer turns it into the "metadata could not
    # be read" notice, where an empty dict would import silently under the filename.
    locked = _encrypted_pdf(tmp_path / "locked.pdf", user_password="secret")
    with pytest.raises(Exception, match="not been decrypted"):
        extract_pdf_metadata(locked)


def test_a_pdf_locked_only_against_editing_reads_and_renders(tmp_path):
    # An empty user password opens the file for anyone; only its permissions are
    # restricted. Its metadata and its first page are as readable as a plain PDF's.
    restricted = _encrypted_pdf(tmp_path / "restricted.pdf", user_password="")
    result = extract_pdf_metadata(restricted)
    assert result["title"] == "A Locked Book"
    assert result["authors"] == [{"name": "Someone", "sort": None}]
    data = render_pdf_cover(restricted)
    assert data is not None
    assert Image.open(io.BytesIO(data)).format == "JPEG"


def test_an_aes_pdf_locked_only_against_editing_reads_its_metadata(tmp_path):
    # AES-256 is what Acrobat writes today. pypdf decrypts it only through the
    # `cryptography` package, which nothing imports by name; without the pin in
    # requirements.txt this raised DependencyError, and the book imported under
    # its filename with the unreadable-metadata notice.
    restricted = _encrypted_pdf(tmp_path / "restricted-aes.pdf", user_password="", algorithm="AES-256")
    result = extract_pdf_metadata(restricted)
    assert result["title"] == "A Locked Book"
    assert result["authors"] == [{"name": "Someone", "sort": None}]
