#!/usr/bin/env bash
# Does the sidecar a packaged Musaeum ships actually run on a machine that has
# never seen the dev venv?
#
#   scripts/check-bundled-sidecar.sh <path/to/Musaeum.app> [python3.12]
#
# The dev tree and CI's pytest run the sidecar from the repo, against a venv
# that also holds requirements-dev.txt. A packaged app runs it from
# Contents/Resources/sidecar (electron-builder.yml's extraResources filter),
# against a venv built on first launch from that copy's requirements.txt alone
# (services/python-env.ts). So two failures can only show in the bundle: a
# module the filter leaves out, and a package the code imports that only the
# dev requirements happen to provide. Until this script (tasks.md, packaging
# follow-ups, 2026-12-11) both were checked by hand, launching with launchd's
# minimal PATH.
#
# What it does, as the app does it:
#   1. the bundle's layout: main.py and requirements.txt present, nothing
#      dev-only shipped (.venv, tests/, requirements-dev.txt, __pycache__)
#   2. a fresh venv from the given interpreter, `pip install -r` the bundle's
#      requirements.txt with python-env.ts's own flags
#   3. every module in the bundle imported, under launchd's minimal PATH, with
#      only the bundle's sidecar directory on sys.path (python -I: no repo, no
#      user site, no PYTHONPATH)
#   4. main.py started the way services/sidecar.ts starts it (cwd = the
#      bundle's sidecar directory) and asked one real JSON-RPC question:
#      extract_epub_metadata on a small EPUB written here
set -euo pipefail

APP=${1:?usage: check-bundled-sidecar.sh <Musaeum.app> [python]}
BASE_PYTHON=${2:-python3}
SIDECAR="$APP/Contents/Resources/sidecar"
MINIMAL_PATH=/usr/bin:/bin:/usr/sbin:/sbin

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

echo "== 1. bundle layout: $SIDECAR"
[ -f "$SIDECAR/main.py" ] || fail "no main.py in the bundle"
[ -f "$SIDECAR/requirements.txt" ] || fail "no requirements.txt in the bundle"
for devonly in .venv tests requirements-dev.txt; do
  [ ! -e "$SIDECAR/$devonly" ] || fail "the bundle ships $devonly"
done
if [ -n "$(find "$SIDECAR" -name __pycache__ -print -quit)" ]; then
  fail "the bundle ships __pycache__"
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
VENV_PYTHON="$WORK/venv/bin/python"

echo "== 2. a fresh venv from $BASE_PYTHON and the bundle's requirements.txt"
"$BASE_PYTHON" -m venv "$WORK/venv"
"$VENV_PYTHON" -m pip install --disable-pip-version-check --no-input --quiet \
  -r "$SIDECAR/requirements.txt"

# Everything below runs as a double-clicked app's child does: launchd's PATH,
# a HOME of its own, and nothing inherited from this shell. Every Python here
# runs with -B: importing from the bundle must not write __pycache__ into it,
# or the next run's step 1 fails on the check's own leftovers (it did, once)
run_clean() {
  env -i PATH="$MINIMAL_PATH" HOME="$WORK" "$@"
}

echo "== 3. every bundled module imports"
run_clean "$VENV_PYTHON" -I -B - "$SIDECAR" <<'PY'
import importlib
import sys
import traceback
from pathlib import Path

root = Path(sys.argv[1])
sys.path.insert(0, str(root))
failed = []
count = 0
for path in sorted(root.rglob("*.py")):
    parts = path.relative_to(root).with_suffix("").parts
    if parts[-1] == "__init__":
        parts = parts[:-1]
    if not parts:
        continue
    name = ".".join(parts)
    count += 1
    try:
        importlib.import_module(name)
    except BaseException:  # noqa: BLE001 — report every module, not the first
        failed.append(name)
        print(f"--- {name}", file=sys.stderr)
        traceback.print_exc()
if failed:
    print(f"FAIL: {len(failed)} of {count} modules do not import: {', '.join(failed)}", file=sys.stderr)
    sys.exit(1)
print(f"ok: {count} modules import")
PY

echo "== 4. main.py answers a request"
run_clean "$VENV_PYTHON" -I -B - "$VENV_PYTHON" "$SIDECAR" "$WORK" "$MINIMAL_PATH" <<'PY'
import json
import subprocess
import sys
import zipfile
from pathlib import Path

python, sidecar, work, minimal_path = sys.argv[1:5]
epub = Path(work) / "check.epub"
with zipfile.ZipFile(epub, "w") as z:
    z.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
    z.writestr(
        "META-INF/container.xml",
        '<?xml version="1.0"?><container version="1.0" '
        'xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
        '<rootfile full-path="content.opf" media-type="application/oebps-package+xml"/>'
        "</rootfiles></container>",
    )
    z.writestr(
        "content.opf",
        '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        "<dc:title>Bundle Check</dc:title><dc:creator>Musaeum CI</dc:creator>"
        "</metadata></package>",
    )

# As services/sidecar.ts spawns it: `python main.py` from the sidecar directory
# (plus -B, as above)
proc = subprocess.run(
    [python, "-B", "main.py"],
    cwd=sidecar,
    env={"PATH": minimal_path, "HOME": work, "PYTHONUNBUFFERED": "1"},
    input=json.dumps({"id": "check-1", "method": "extract_epub_metadata", "params": {"file_path": str(epub)}}) + "\n",
    capture_output=True,
    text=True,
    timeout=120,
)
replies = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
reply = next((r for r in replies if r.get("id") == "check-1"), None)
if reply is None or reply.get("error") or (reply.get("result") or {}).get("title") != "Bundle Check":
    print(proc.stderr[-4000:], file=sys.stderr)
    print(f"FAIL: main.py answered {reply!r} (exit {proc.returncode})", file=sys.stderr)
    sys.exit(1)
print(f"ok: main.py read the EPUB's title ({reply['result']['title']!r})")
PY

echo "== the bundled sidecar runs from a clean venv"
