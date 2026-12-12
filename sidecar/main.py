"""Musaeum Python sidecar — JSON-RPC over stdio.

Requests arrive as newline-delimited JSON on stdin:
    {"id": "req-1", "method": "hydrate_metadata", "params": {...}}
Responses are written to stdout with the matching id. Messages without an id
are notifications (main process → renderer progress relays).

Long-running methods execute on a thread pool so concurrent requests from the
Electron main process don't serialize behind each other.
"""

import json
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor

from conversion.converter import convert_format
from extractors.book_sections import book_sections
from extractors.calibre_db import read_calibre_db
from extractors.epub_metadata import extract_epub_metadata
from extractors.pdf_metadata import extract_pdf_metadata
from pipeline.cover import fetch_cover, previews_for, set_cover_from_file, write_choice
from pipeline.hydration import cover_candidates, hydrate_metadata, search_candidates
from pipeline.migrate import migrate_library
from pipeline.topup import topup_pdfs
from reflow.produce import reflow_pdf
from tts.engine import synthesize_rpc
from tts.models import cancel_download, download_models, model_status

_stdout_lock = threading.Lock()


def send(message: dict) -> None:
    with _stdout_lock:
        sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def notify(method: str, params: dict) -> None:
    send({"method": method, "params": params})


METHODS = {
    "extract_epub_metadata": lambda p: extract_epub_metadata(p["file_path"]),
    "extract_pdf_metadata": lambda p: extract_pdf_metadata(p["file_path"]),
    "read_calibre_db": lambda p: read_calibre_db(p["calibre_path"]),
    "hydrate_metadata": lambda p: hydrate_metadata(
        book_id=p["book_id"],
        file_path=p["file_path"],
        book_dir=p["book_dir"],
        known=p.get("known") or {},
        source_preferences=p.get("source_preferences") or {},
        locked_fields=p.get("locked_fields") or [],
    ),
    "fetch_cover": lambda p: fetch_cover(
        book_dir=p["book_dir"], url=p.get("url"), source=p.get("source", "google_books")
    ),
    "cover_previews": lambda p: previews_for(p.get("urls") or []),
    # The cover picker's two calls. `known` travels for the same reason the
    # hydration sends it: the gather has to score the candidates a fetch of
    # *this row* would score, and a file that is silent about its own identifiers
    # (which is how a fetched ISBN first arrives) would otherwise be searched by
    # title and author alone and offer a different set of jackets (D1).
    "cover_candidates": lambda p: cover_candidates(
        file_path=p["file_path"],
        book_dir=p["book_dir"],
        known=p.get("known") or {},
    ),
    "set_cover": lambda p: write_choice(
        file_path=p["file_path"],
        book_dir=p["book_dir"],
        source=p["source"],
        url=p.get("url"),
    ),
    # The wider search (D1): the jackets under the book's *other* identifiers.
    # Asked only from the picker, never by a fetch — Google's jackets outrank
    # OpenLibrary's by construction, so a fetch that asked this question would
    # flip the applied cover for every book whose stored ISBN misses Google, on
    # its next run, library-wide and unreviewed. `file_path` travels so the
    # picker's calls send one triple; the search itself reads no file (D4).
    "search_covers": lambda p: search_candidates(
        file_path=p["file_path"],
        book_dir=p["book_dir"],
        known=p.get("known") or {},
    ),
    # The picker's own image (D6): a file chosen in a *main-process* dialog, so
    # the renderer never names a path and this method has no `source` parameter.
    # An upload is a write rather than a scored candidate — the gather cannot
    # produce one, which is why `SOURCE_PRIORITY` gains no key for it — and it
    # needs neither identifiers nor an embedded jacket, so a book with no EPUB
    # (a PDF-only row) can still be dressed. The guard's refusal arrives as the
    # `error` field: it is the sentence the dialog prints, and nothing is written
    # when it fires.
    "set_cover_from_file": lambda p: set_cover_from_file(
        book_dir=p["book_dir"],
        image_path=p["image_path"],
    ),
    "convert_format": lambda p: convert_format(
        input_path=p["input_path"],
        output_path=p["output_path"],
    ),
    "migrate_library": lambda p: migrate_library(
        job_id=p["job_id"],
        calibre_path=p["calibre_path"],
        target_root=p["target_root"],
        hydrate=p.get("hydrate", False),
        notify=notify,
    ),
    "topup_pdfs": lambda p: topup_pdfs(
        job_id=p["job_id"],
        calibre_path=p["calibre_path"],
        target_root=p["target_root"],
        library_index=p.get("library_index") or [],
        notify=notify,
    ),
    # The reflow pipeline (spec D7/D9). Long, loud about its progress and quiet
    # about its failures: a book that cannot be laid out returns one line of
    # reason, never an error, and nothing is written outside `{book}/derived/`.
    # `book_id` is echoed back in every progress frame so the caller can tell two
    # books' passes apart on one notification channel.
    "reflow_pdf": lambda p: reflow_pdf(
        book_dir=p["book_dir"],
        pdf_path=p["pdf_path"],
        book_id=p.get("book_id", ""),
        force=bool(p.get("force")),
        notify=notify,
    ),
    # The voice reader (spec D3/D4). `tts_synthesize` runs on its own single-thread lane
    # (see `lane_for`) so a bulk refresh that fills the shared pool cannot stall the
    # voice. `tts_model_status` and `tts_cancel_download` are quick and run on a small
    # control lane so they never queue behind a saturated shared pool; the download itself
    # is long and stays on the shared pool.
    # A refusal — no model, no pronunciation data — answers `{ "error": ... }` rather than
    # raising, because it is a normal outcome the reader shows in one line.
    "tts_synthesize": lambda p: synthesize_rpc(p),
    "tts_model_status": lambda p: model_status(p["model_dir"]),
    "tts_download_model": lambda p: download_models(
        p["model_dir"], job_id=p["job_id"], notify=notify
    ),
    "tts_cancel_download": lambda p: cancel_download(p["job_id"]),
    # The phone's book rung: a book's spine text and flattened TOC. It reads only and
    # writes nothing, and it runs on its own single-thread lane (`TEXT_POOL`) so a phone's
    # chapter read cannot queue behind a minutes-long reflow or hydration on the shared pool;
    # a refusal (DRM, no spine) answers `{ "error": ... }` rather than raising.
    "book_sections": lambda p: book_sections(p["path"]),
}

# Four pools. The shared one is the four threads hydration, conversion, covers and the
# reflow have always used; speech gets one of its own, because a sentence queued behind
# a Google Books call is a voice that stutters. A model status or a download cancel is
# quick and must never queue behind a Google Books call or a reflow, so those two get a
# small control lane; the download itself is long and stays on the shared pool. A phone's
# book read is short and CPU-light, so it gets a single thread of its own: the shared
# queue is FIFO and unbounded, and a read behind a bulk refresh would outlast its timeout.
# CPU contention remains and is measured live (spec AC21), not assumed away here.
POOL = ThreadPoolExecutor(max_workers=4)
TTS_POOL = ThreadPoolExecutor(max_workers=1)
CONTROL_POOL = ThreadPoolExecutor(max_workers=2)
TEXT_POOL = ThreadPoolExecutor(max_workers=1)
TTS_LANE = frozenset({"tts_synthesize"})
CONTROL_LANE = frozenset({"tts_model_status", "tts_cancel_download"})
TEXT_LANE = frozenset({"book_sections"})


def lane_for(request: object) -> ThreadPoolExecutor:
    method = request.get("method") if isinstance(request, dict) else None
    if method in TTS_LANE:
        return TTS_POOL
    if method in CONTROL_LANE:
        return CONTROL_POOL
    if method in TEXT_LANE:
        return TEXT_POOL
    return POOL


def dispatch(request: object) -> None:
    lane_for(request).submit(handle_request, request)


def handle_request(request: object) -> None:
    if not isinstance(request, dict):
        # No id to answer to, and an exception here would vanish inside the
        # pool's unread future: the caller's timeout is its only reply, so say
        # so where a human will look.
        print(f"dropped request, not a JSON-RPC object: {str(request)[:200]}", file=sys.stderr)
        return
    req_id = request.get("id")
    method = request.get("method")
    try:
        fn = METHODS.get(method)
        if fn is None:
            raise ValueError(f"Unknown method: {method}")
        result = fn(request.get("params") or {})
        send({"id": req_id, "result": result, "error": None})
    except Exception as exc:  # noqa: BLE001 — errors cross the RPC boundary
        traceback.print_exc(file=sys.stderr)
        send({"id": req_id, "result": None, "error": {"message": str(exc)}})


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            print(f"unparseable request: {line[:200]}", file=sys.stderr)
            continue
        dispatch(request)
    # stdin closed: let in-flight work finish while the interpreter is still whole. A worker
    # still importing (joblib/loky registers an atexit hook) once shutdown has begun fails
    # with "can't register atexit after shutdown".
    POOL.shutdown(wait=True)
    TTS_POOL.shutdown(wait=True)
    CONTROL_POOL.shutdown(wait=True)
    TEXT_POOL.shutdown(wait=True)


if __name__ == "__main__":
    main()
