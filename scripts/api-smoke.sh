#!/usr/bin/env bash
#
# api-smoke.sh — the REST contract, exercised against a live app.
#
# Slice 1b's second decider for the contract (D12): the unit half is the suite,
# and this is the half that talks to a running Mac. It reads the credential and
# the port out of **the app's own database** rather than taking them on faith,
# then asks every route the surface has and prints one PASS/FAIL line per
# check. Every line below is an observation of this run — a status, a header, a
# byte count, a value read back off a payload — and never an inference.
#
#   MUSAEUM_USER_DATA=/tmp/scratch/profile bash scripts/api-smoke.sh
#   bash scripts/api-smoke.sh --base http://100.64.0.1:8788 --token <token>
#
# Requires: curl, jq, sqlite3 and zip (the upload's fixture is built here, and
# `zip -0` is how it stores `mimetype` the way the EPUB spec requires). Exit
# status is non-zero if any check failed.
#
# **Four sections write — slice 1c's reading report, slice 2's upload, the
# shelf membership pair, and the reading queue's place move — and they are the
# only ones that do.** The reading
# report sends the fraction the book already holds (0.42 for a book that has
# none), so re-running it reports the same thing again rather than walking the
# book forward, and it never sends a position. The upload **adds a book**, and it
# adds one per run: the book it creates is named from the run's own clock, so two
# runs never collide and a second run cannot be mistaken for a re-run. The
# membership pair puts **the run's own upload** on the first shelf and takes it
# off again, so it restores the profile's shelf — and it is skipped, with a note
# rather than a failure, when the profile holds no shelf or the upload is already
# on one. Because of all of it, point this script at a **scratch profile** — with
# a library root you are willing to grow — rather than the profile you read on:
# the old contract held that a smoke run changed nothing, and that stopped being
# true when the first write shipped.
#
# What it cannot decide, and why the suite has to: **the bytes it receives are
# not hashed against the file on the share.** The wire deliberately does not
# carry a book's path (D10), so this script compares statuses, headers and byte
# counts. The *tail* of a resumed download is decided by the unit case in
# `electron/main/api/rest.test.ts`, which does hash `readFileSync(path).subarray(N)`
# — a server that ignored `Range` answers 206-shaped bytes and would pass every
# check this script can make. The reading report's rules are decided in
# `electron/main/services/api/reading.test.ts` for the same reason: this script
# can observe that the percent landed, not that the position was blanked by
# `saveProgress` rather than by a second writer.

set -uo pipefail

# Deliberately no default. This script reads a token out of a database and pulls book
# bytes; the app's own profile is the one place it must not wander into by accident.
PROFILE="${MUSAEUM_USER_DATA:-}"
BASE="${MUSAEUM_API_BASE:-}"
TOKEN="${MUSAEUM_API_TOKEN:-}"
PORT="${MUSAEUM_API_PORT:-}"
BIND=""
TIMEOUT=20
# Above this, the whole-file check is replaced by a one-byte range probe: this
# library's largest EPUB is 528 MiB, and a smoke run is not a download. The
# substitution is printed as a note rather than passed off as the same check.
WHOLE_FILE_CEILING=20971520

usage() {
  cat <<'USAGE'
Usage: scripts/api-smoke.sh [--profile DIR] [--base URL] [--token TOKEN]

  --profile DIR   the profile whose musaeum.db holds the token and port
                  (default: $MUSAEUM_USER_DATA, and no other — a run with neither a
                   profile nor both --base and --token stops here instead)
  --base URL      the server to talk to, e.g. http://100.64.0.1:8788
                  (default: from rest_api_bind, else this machine's tailnet address)
  --token TOKEN   the bearer token (default: read from the profile's database)
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --base) BASE="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Either an explicit profile, or enough to reach a server without one. Anything else
# stops here rather than falling back to the app's own profile, which is how a
# "smoke run" could become a real download against the real library.
if [ -z "$PROFILE" ] && { [ -z "$TOKEN" ] || [ -z "$BASE" ]; }; then
  echo "FAIL  no profile given, and not enough to reach a server without one." >&2
  echo "      Pass --profile DIR (or MUSAEUM_USER_DATA), or both --base URL and --token TOKEN." >&2
  exit 2
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BODY="$WORK/body"
HEADERS="$WORK/headers"
PASSED=0
FAILED=0

pass() {
  PASSED=$((PASSED + 1))
  printf 'PASS  %s\n' "$1"
}

fail() {
  FAILED=$((FAILED + 1))
  printf 'FAIL  %s%s\n' "$1" "${2:+ — $2}"
}

# check <label> <expected> <actual>
check() {
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected $2, got $3"; fi
}

note() { printf 'note  %s\n' "$1"; }

for tool in curl jq sqlite3 zip; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "FAIL  $tool is not installed — this script needs curl, jq, sqlite3 and zip" >&2
    exit 2
  }
done

DB="$PROFILE/musaeum.db"

config() {
  sqlite3 "file:$DB?mode=ro" "SELECT value FROM app_config WHERE key='$1'" 2>/dev/null | tr -d '\r'
}

if { [ -z "$TOKEN" ] || [ -z "$PORT" ] || [ -z "$BASE" ]; } && [ ! -f "$DB" ]; then
  echo "FAIL  no database at $DB — is the profile right? (--profile DIR, or MUSAEUM_USER_DATA)" >&2
  exit 2
fi

if [ -z "$TOKEN" ]; then
  TOKEN="$(config rest_api_token)"
  [ -n "$TOKEN" ] || {
    echo "FAIL  rest_api_token is not set in $DB — enable the API from Settings first" >&2
    exit 2
  }
fi

if [ -z "$PORT" ]; then
  PORT="$(config rest_api_port)"
  # The server's own default when the key is unset or unusable
  case "$PORT" in '' | *[!0-9]*) PORT=8788 ;; esac
fi

[ -n "$BIND" ] || BIND="$(config rest_api_bind)"

if [ -z "$BASE" ]; then
  HOST="$BIND"
  if [ -z "$HOST" ]; then
    # The tailnet is the only non-loopback address the server binds (D3), and a
    # Tailscale address is the one in 100.64.0.0/10
    HOST="$(ifconfig 2>/dev/null | awk '/inet 100\./ {print $2}' | head -1)"
  fi
  if [ -z "$HOST" ]; then
    echo "FAIL  no tailnet address found and no rest_api_bind set — pass --base, or set rest_api_bind" >&2
    exit 2
  fi
  BASE="http://$HOST:$PORT"
fi

AUTH=(-H "Authorization: Bearer $TOKEN")

# request <path> [extra curl args…] — prints the status code, leaving the headers
# in $HEADERS and the body in $BODY. curl prints 000 when nothing answered.
request() {
  local path="$1"
  shift
  curl -sS --max-time "$TIMEOUT" -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
    "${AUTH[@]}" ${1+"$@"} "$BASE$path" 2>/dev/null
}

# header <name> — the first response header with that name, case-insensitively.
# `tolower` in awk rather than IGNORECASE, which BSD awk does not have.
header() {
  tr -d '\r' <"$HEADERS" | awk -v name="$(printf '%s' "$1" | tr 'A-Z' 'a-z')" '
    {
      colon = index($0, ":")
      if (colon == 0) next
      if (tolower(substr($0, 1, colon - 1)) == name) {
        value = substr($0, colon + 1)
        sub(/^[ ]*/, "", value)
        print value
        exit
      }
    }'
}

body_size() { wc -c <"$BODY" | tr -d ' '; }

as_number() {
  case "${1:-}" in '' | *[!0-9]*) echo 0 ;; *) echo "$1" ;; esac
}

printf 'api smoke — %s (profile %s)\n' "$BASE" "$PROFILE"

# ---------------------------------------------------------------------------
# The credential, and the method a client probes with
# ---------------------------------------------------------------------------

printf '\n--- auth\n'

code=$(curl -sS --max-time "$TIMEOUT" -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
  "$BASE/api/health" 2>/dev/null)
check 'health without a credential answers 401' 401 "$code"
check 'the 401 carries WWW-Authenticate: Bearer' 'Bearer' "$(header www-authenticate)"

code=$(curl -sS --max-time "$TIMEOUT" -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
  -H 'Authorization: Bearer 0000000000000000000000000000000000000000000000000000000000000000' \
  "$BASE/api/health" 2>/dev/null)
check 'health with a wrong credential answers 401' 401 "$code"

printf '\n--- health (GET and HEAD)\n'

code=$(request /api/health)
check 'GET /api/health answers 200' 200 "$code"
check 'the payload carries apiVersion 1' 1 "$(jq -r '.apiVersion' "$BODY")"
check 'the payload counts the cache' 'number' "$(jq -r '.books | type' "$BODY")"
check 'the payload names the library state' 'one-of-two' \
  "$(jq -r 'if (.library == "online" or .library == "offline") then "one-of-two" else .library end' "$BODY")"
check 'the payload carries the ai member' 'boolean' "$(jq -r '.ai.available | type' "$BODY")"
# "Never the key" is checked as an allowlist, not as a list of forbidden names: a
# key leaked under any name is a sixth member, and a sixth member fails here.
check 'the ai member carries its five documented members and nothing else (never a key)' \
  'available,host,isLocal,model,reason' "$(jq -r '.ai | keys | join(",")' "$BODY")"
# Kept for the ask section below: a preview is answered 200 with a model set and
# 503 without one, and the two branches are different checks.
AI_AVAILABLE="$(jq -r '.ai.available' "$BODY")"

GET_LENGTH="$(header content-length)"
# The method policy: URLSession probes with HEAD, and 1a's GET-only switch
# answered 404 where the connect check belongs — which is what this slice fixed
HEAD_RESULT="$(curl -sS --head --max-time "$TIMEOUT" -D "$HEADERS" -o /dev/null \
  -w '%{http_code} %{size_download}' "${AUTH[@]}" "$BASE/api/health" 2>/dev/null)"
check 'HEAD /api/health answers 200' 200 "${HEAD_RESULT%% *}"
check 'the HEAD carries the same Content-Length as the GET' "$GET_LENGTH" "$(header content-length)"
check 'the HEAD downloads no body' 0 "${HEAD_RESULT##* }"

# ---------------------------------------------------------------------------
# The library: one page, a walk, a search, the counts
# ---------------------------------------------------------------------------

printf '\n--- library\n'

code=$(request '/api/library?limit=2&offset=0')
check 'GET /api/library answers 200' 200 "$code"
check 'the page carries books, total, limit and offset' 'ok' \
  "$(jq -r 'if (.books and (.total | type == "number") and (.limit | type == "number") and (.offset | type == "number")) then "ok" else "malformed" end' "$BODY")"
check 'the page carries exactly `limit` rows' 2 "$(jq '.books | length' "$BODY")"

TOTAL="$(as_number "$(jq -r '.total' "$BODY")")"

if [ "$TOTAL" -gt 0 ]; then
  # A walk to exhaustion, bounded so a smoke run stays a smoke run
  SEEN="$WORK/seen"
  : >"$SEEN"
  offset=0
  pages=0
  while [ "$offset" -lt "$TOTAL" ] && [ "$pages" -lt 5 ]; do
    request "/api/library?limit=2&offset=$offset" >/dev/null
    jq -r '.books[].id' "$BODY" >>"$SEEN"
    offset=$((offset + 2))
    pages=$((pages + 1))
  done
  WALKED="$(wc -l <"$SEEN" | tr -d ' ')"
  UNIQUE="$(sort -u "$SEEN" | wc -l | tr -d ' ')"
  check 'a page walk repeats no book id' "$WALKED" "$UNIQUE"

  FIRST_ID="$(head -1 "$SEEN")"
  request "/api/books/$FIRST_ID" >/dev/null
  FIRST_TITLE="$(jq -r '.title' "$BODY")"
else
  fail 'a page walk repeats no book id' 'the cache holds no books to walk'
  FIRST_ID=""
  FIRST_TITLE=""
fi

printf '\n--- library/facets\n'

code=$(request /api/library/facets)
check 'GET /api/library/facets answers 200' 200 "$code"
check 'the facets carry all five lists' 'ok' \
  "$(jq -r 'if (.authors and .series and .tags and .formats and .readStatus) then "ok" else "missing a list" end' "$BODY")"

printf '\n--- library?q= (the app own FTS path)\n'

if [ -n "$FIRST_TITLE" ]; then
  TERM="$(printf '%s' "$FIRST_TITLE" | awk '{print $1}')"
  code=$(request "/api/library?q=$(printf '%s' "$TERM" | jq -sRr @uri)&limit=100")
  check "GET /api/library?q=$TERM answers 200" 200 "$code"
  check 'the search finds the book it was asked for' 'yes' \
    "$(jq -r --arg id "$FIRST_ID" 'if any(.books[]; .id == $id) then "yes" else "no" end' "$BODY")"
fi

# ---------------------------------------------------------------------------
# One book, its cover and its bytes
# ---------------------------------------------------------------------------

printf '\n--- book detail\n'

if [ -n "$FIRST_ID" ]; then
  code=$(request "/api/books/$FIRST_ID")
  check 'GET /api/books/{id} answers 200' 200 "$code"
  check 'the detail is the book that was asked for' "$FIRST_ID" "$(jq -r '.id' "$BODY")"
  check 'the payload carries cover and reading objects' 'ok' \
    "$(jq -r 'if (.cover and .reading) then "ok" else "missing cover or reading" end' "$BODY")"
  check 'the payload carries authorNames as a list' 'array' "$(jq -r '.authorNames | type' "$BODY")"
  AUTHOR_NAME="$(jq -r '.authorNames[0] // empty' "$BODY")"
  check 'the payload does not carry the library path' 'no-nasPath' \
    "$(jq -r 'if has("nasPath") then "leaked-nasPath" else "no-nasPath" end' "$BODY")"
fi

code=$(request /api/books/not-a-book)
check 'an unknown book answers 404' 404 "$code"

printf '\n--- library?coAuthor= (one person, alone or with others)\n'

if [ -n "${AUTHOR_NAME:-}" ]; then
  code=$(request "/api/library?coAuthor=$(printf '%s' "$AUTHOR_NAME" | jq -sRr @uri)&limit=100")
  check 'GET /api/library?coAuthor={name} answers 200' 200 "$code"
  check 'every book it returns names that author' 'yes' \
    "$(jq -r --arg name "$AUTHOR_NAME" \
      'if (.books | length) > 0 and all(.books[]; .authorNames | index($name)) then "yes" else "no" end' "$BODY")"
fi

code=$(request '/api/library?coAuthor=')
check 'a blank coAuthor answers 400' 400 "$code"

# ---------------------------------------------------------------------------
# The first write: the phone's progress report (slice 1c)
# ---------------------------------------------------------------------------

printf '\n--- the reading report (the first of two writes)\n'

if [ -n "$FIRST_ID" ]; then
  # The fraction this book already holds, or the contract's own example for a
  # book nothing has reported yet. Reporting back what is already there is what
  # makes this section safe to re-run: it frees the write path, not the book.
  code=$(request "/api/books/$FIRST_ID")
  PERCENT="$(jq -r '.reading.percent // empty' "$BODY")"
  [ -n "$PERCENT" ] || PERCENT=0.42

  code=$(request "/api/books/$FIRST_ID/reading" -X PUT -H 'Content-Type: application/json' \
    --data "{\"percent\":$PERCENT}")
  check 'PUT /api/books/{id}/reading answers 200' 200 "$code"
  check 'the report was applied' 'true' "$(jq -r '.applied' "$BODY")"
  check 'the answer carries the book it wrote' "$FIRST_ID" "$(jq -r '.book.id' "$BODY")"

  # The read-back: a value observed on the *detail* route, not echoed back from
  # the write's own answer
  code=$(request "/api/books/$FIRST_ID")
  check "the write landed: reading.percent reads back as $PERCENT" "$PERCENT" \
    "$(jq -r '.reading.percent' "$BODY")"
  check 'the book payload still carries no position' 'no-position' \
    "$(jq -r 'if (.reading | has("position")) then "leaked-position" else "no-position" end' "$BODY")"

  # D6: a queued report older than this machine's own copy is refused, and the
  # row does not move. The first report above is what gives the row its clock.
  code=$(request "/api/books/$FIRST_ID/reading" -X PUT -H 'Content-Type: application/json' \
    --data '{"percent":0.01,"at":"2000-01-01T00:00:00.000Z"}')
  check 'a report dated in the past answers 200' 200 "$code"
  check 'a stale report comes back applied: false' 'false' "$(jq -r '.applied' "$BODY")"

  code=$(request "/api/books/$FIRST_ID")
  check 'the refusal wrote nothing — the percent is unchanged' "$PERCENT" \
    "$(jq -r '.reading.percent' "$BODY")"

  # The 400s and the 404, observed as statuses. The rules themselves are the
  # suite's (`services/api/reading.test.ts`); what this proves is that a live
  # server refuses them the same way.
  code=$(request "/api/books/$FIRST_ID/reading" -X PUT -H 'Content-Type: application/json' \
    --data '{"percent":1.5}')
  check 'a percent outside 0-1 answers 400' 400 "$code"

  code=$(request "/api/books/$FIRST_ID/reading" -X PUT -H 'Content-Type: application/json' \
    --data 'not json at all')
  check 'a body that is not JSON answers 400' 400 "$code"

  code=$(request "/api/books/not-a-book/reading" -X PUT -H 'Content-Type: application/json' \
    --data '{"percent":0.5}')
  check 'a report for an unknown book answers 404' 404 "$code"

  # The method policy: this path answers a PUT and nothing else, and the read
  # routes are untouched by its arrival
  code=$(request "/api/books/$FIRST_ID/reading")
  check 'a GET of the write route answers 404' 404 "$code"
else
  fail 'PUT /api/books/{id}/reading answers 200' 'the cache holds no book to report against'
fi

# ---------------------------------------------------------------------------
# The second write: a book arriving as bytes (slice 2)
# ---------------------------------------------------------------------------

printf '\n--- upload (the second write, and the one that creates a book)\n'

# **A fixture this script owns** (S9). The bytes are a real EPUB — a stored
# `mimetype` first, a `container.xml`, an OPF with a title — and the title is
# *this run's own name*, so hydration can only set the string the import already
# used and two runs cannot collide with each other. `zip -0` stores rather than
# deflates, which is what the EPUB spec requires of `mimetype`.
UPLOAD_NAME="Smoke Upload $(date +%Y%m%d-%H%M%S)"
FIXTURE="$WORK/fixture"
mkdir -p "$FIXTURE/book/META-INF" "$FIXTURE/book/OEBPS"
printf 'application/epub+zip' >"$FIXTURE/book/mimetype"
printf '%s' '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>' \
  >"$FIXTURE/book/META-INF/container.xml"
printf '%s' "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" version=\"3.0\" unique-identifier=\"bookid\"><metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>$UPLOAD_NAME</dc:title><dc:language>en</dc:language></metadata><manifest><item id=\"c1\" href=\"chapter1.xhtml\" media-type=\"application/xhtml+xml\"/></manifest><spine><itemref idref=\"c1\"/></spine></package>" \
  >"$FIXTURE/book/OEBPS/content.opf"
# A chapter, so the file is a book rather than a container with a title in it —
# and so its bytes are past the kilobyte the download section's range check asks
# for. The upload puts this book *into* the library, which means the range check
# can meet it on a re-run; it has to be a book either check can serve.
printf '%s' '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body>' \
  >"$FIXTURE/book/OEBPS/chapter1.xhtml"
i=0
while [ "$i" -lt 60 ]; do
  printf '<p>Line %s of the smoke fixture, which exists to be bytes rather than to be read.</p>\n' "$i" \
    >>"$FIXTURE/book/OEBPS/chapter1.xhtml"
  i=$((i + 1))
done
printf '%s' '</body></html>' >>"$FIXTURE/book/OEBPS/chapter1.xhtml"
(
  cd "$FIXTURE/book" || exit 1
  zip -X -0 -q "$FIXTURE/smoke.epub" mimetype
  zip -X -q -r "$FIXTURE/smoke.epub" META-INF OEBPS
)
UPLOAD_BYTES="$(wc -c <"$FIXTURE/smoke.epub" | tr -d ' ')"
UPLOAD_QUERY="format=epub&filename=$(printf '%s' "$UPLOAD_NAME.epub" | sed 's/ /%20/g')"

code=$(request "/api/books?$UPLOAD_QUERY" -X POST -H 'Content-Type: application/epub+zip' \
  --data-binary "@$FIXTURE/smoke.epub")
check 'POST /api/books answers 201' 201 "$code"
UPLOAD_ID="$(jq -r '.book.id // empty' "$BODY")"
check 'the answer names the book it created' 'an id' \
  "$([ -n "$UPLOAD_ID" ] && echo 'an id' || echo 'no id')"
check 'the title is the filename it was given' "$UPLOAD_NAME" "$(jq -r '.book.title' "$BODY")"
check 'the format is the parameter it was given' 'epub' "$(jq -r '.book.formats | join(",")' "$BODY")"
check 'the size is the number of bytes it sent' "$UPLOAD_BYTES" \
  "$(as_number "$(jq -r '.book.fileSizeBytes // 0' "$BODY")")"
check 'nothing in the library collided with it' 'null' "$(jq -r '.duplicate' "$BODY")"

# The read-back: the id the answer named, fetched on the route a client uses.
# This is the half of AC14 that makes the check an import rather than a status
# line, and it reads the *payload* rather than the write's own echo.
if [ -n "$UPLOAD_ID" ]; then
  code=$(request "/api/books/$UPLOAD_ID")
  check 'the uploaded book reads back off the detail route' 200 "$code"
  check 'the book that reads back is the one that was uploaded' "$UPLOAD_ID" "$(jq -r '.id' "$BODY")"
  check 'the read-back carries the same title' "$UPLOAD_NAME" "$(jq -r '.title' "$BODY")"
else
  fail 'the uploaded book reads back off the detail route' 'the answer carried no id'
fi

# The phone book rung's chapter list (slice 3a). The fixture is one document with
# no contents page, so it is exactly one `Section 1` row, and the document has
# text so its size is not zero. The route is GET-only, and an unknown book is
# the uniform 404.
if [ -n "$UPLOAD_ID" ]; then
  code=$(request "/api/books/$UPLOAD_ID/ask/chapters")
  check 'GET /api/books/{id}/ask/chapters answers 200' 200 "$code"
  check 'the fixture is one chapter row' 1 "$(jq -r '.chapters | length' "$BODY")"
  check 'the row is labelled for its document' 'Section 1' "$(jq -r '.chapters[0].label' "$BODY")"
  check 'the row has a size' yes \
    "$(jq -r 'if (.chapters[0].tokens | type) == "number" and .chapters[0].tokens > 0 then "yes" else "no" end' "$BODY")"
  check 'thresholdUsd is a number' number "$(jq -r '.thresholdUsd | type' "$BODY")"
  code=$(request "/api/books/$UPLOAD_ID/ask/chapters" -I)
  check 'HEAD of the chapters route answers 404 (GET-only)' 404 "$code"
else
  fail 'GET /api/books/{id}/ask/chapters answers 200' 'the upload carried no id'
fi
code=$(request '/api/books/no-such-book/ask/chapters')
check 'the chapters of an unknown book answer 404' 404 "$code"

# The refusals, observed as statuses. Their rules are the suite's
# (`electron/main/api/upload.test.ts`, `services/api/upload.test.ts`); what this
# proves is that a live server refuses them the same way.
code=$(request '/api/books?filename=No-Format.epub' -X POST \
  -H 'Content-Type: application/epub+zip' --data-binary "@$FIXTURE/smoke.epub")
check 'an upload with no format answers 400' 400 "$code"
check 'the refusal is the contract body' 'bad request' "$(jq -r '.error' "$BODY")"

code=$(request '/api/books?format=epub&filename=Empty.epub' -X POST \
  -H 'Content-Type: application/epub+zip' --data '')
check 'an empty body answers 400' 400 "$code"

# **The method policy** (S6): the collection answers POST and nothing else, and
# HEAD is deliberately not an exception for it.
code=$(request '/api/books?format=epub&filename=Method.epub')
check 'a GET of the collection answers 404' 404 "$code"
code=$(curl -sS --head --max-time "$TIMEOUT" -D "$HEADERS" -o /dev/null -w '%{http_code}' \
  "${AUTH[@]}" "$BASE/api/books" 2>/dev/null)
check 'a HEAD of the collection answers 404' 404 "$code"

# **The 413 is not exercised here, deliberately.** It needs a body past 1 GiB,
# and a gigabyte is not a smoke test. The breach and the refusal it produces are
# decided on a socket with a small cap through the module's own seam in
# `electron/main/api/upload.test.ts`; a smoke run can add nothing to that.
note 'the 1 GiB cap is not exercised here — see the mid-flight 413 case in electron/main/api/upload.test.ts'

# ---------------------------------------------------------------------------
# The shelves (bookshelves slice 5): the scope, and the membership toggle
# ---------------------------------------------------------------------------

printf '\n--- shelves (bookshelves slice 5)\n'

code=$(request /api/shelves)
check 'GET /api/shelves answers 200' 200 "$code"
check 'the payload carries a shelves array' 'array' "$(jq -r '.shelves | type' "$BODY")"

SHELF_ID="$(jq -r '.shelves[0].id // empty' "$BODY")"
# Read the count HERE, while $BODY still holds the shelf list: every request
# below overwrites it, and a count read after them was measured answering 0
# for a shelf holding two books (the live run of 2026-09-28).
SHELF_COUNT="$(as_number "$(jq -r '.shelves[0].count // 0' "$BODY")")"

code=$(request '/api/library?shelf=no-such-shelf')
check 'scoping by an unknown shelf answers 404' 404 "$code"

code=$(request '/api/library?sort=shelf_added')
check 'sort=shelf_added without a shelf answers 400' 400 "$code"

code=$(request '/api/library?shelf=')
check 'a present-but-empty shelf answers 400' 400 "$code"

HEAD_RESULT="$(curl -sS --head --max-time "$TIMEOUT" -D "$HEADERS" -o /dev/null \
  -w '%{http_code} %{size_download}' "${AUTH[@]}" "$BASE/api/shelves" 2>/dev/null)"
check 'HEAD /api/shelves answers 200' 200 "${HEAD_RESULT%% *}"
check 'the HEAD downloads no body' 0 "${HEAD_RESULT##* }"

if [ -z "$SHELF_ID" ]; then
  note 'the profile holds no shelf — the scoped read and the membership pair were not exercised'
else
  code=$(request "/api/library?shelf=$SHELF_ID&limit=5")
  check 'GET /api/library?shelf={id} answers 200' 200 "$code"
  check 'the scoped total equals the count /api/shelves reports' "$SHELF_COUNT" \
    "$(as_number "$(jq -r '.total' "$BODY")")"
  check 'every book on the page declares the shelf it was scoped to' 'yes' \
    "$(jq -r --arg id "$SHELF_ID" 'if all(.books[]; (.shelves | index($id)) != null) then "yes" else "no" end' "$BODY")"

  DEFAULT_ORDER="$(jq -c '[.books[].id]' "$BODY")"
  request "/api/library?shelf=$SHELF_ID&limit=5&sort=shelf_added&dir=desc" >/dev/null
  check 'the default order inside a shelf is Date Added to Shelf, descending' \
    "$DEFAULT_ORDER" "$(jq -c '[.books[].id]' "$BODY")"

  code=$(request "/api/library/facets?shelf=$SHELF_ID")
  check 'GET /api/library/facets?shelf={id} answers 200' 200 "$code"

  if [ -z "${UPLOAD_ID:-}" ]; then
    note 'the run imported no book — the membership pair was not exercised'
  else
    request "/api/books/$UPLOAD_ID" >/dev/null
    if [ "$(jq -r --arg id "$SHELF_ID" '.shelves | index($id) != null' "$BODY")" = true ]; then
      note "the run's own upload is already on the first shelf — the membership pair was not exercised"
    else
      code=$(request "/api/shelves/$SHELF_ID/books/$UPLOAD_ID" -X PUT)
      check 'PUT /api/shelves/{id}/books/{bookId} answers 200' 200 "$code"
      check 'the answer carries the book with the shelf now on it' 'yes' \
        "$(jq -r --arg id "$SHELF_ID" --arg bid "$UPLOAD_ID" 'if .book.id == $bid and ((.book.shelves | index($id)) != null) then "yes" else "no" end' "$BODY")"

      code=$(request "/api/shelves/$SHELF_ID/books/$UPLOAD_ID" -X PUT)
      check 'a second PUT answers 200 — the write is idempotent' 200 "$code"

      code=$(request "/api/books/$UPLOAD_ID")
      check 'the membership reads back on the detail route' 'yes' \
        "$(jq -r --arg id "$SHELF_ID" 'if (.shelves | index($id)) != null then "yes" else "no" end' "$BODY")"

      code=$(request "/api/shelves/$SHELF_ID/books/$UPLOAD_ID" -X DELETE)
      check 'DELETE /api/shelves/{id}/books/{bookId} answers 200' 200 "$code"
      check 'the answer carries the book with the shelf off it' 'yes' \
        "$(jq -r --arg id "$SHELF_ID" --arg bid "$UPLOAD_ID" 'if .book.id == $bid and ((.book.shelves | index($id)) == null) then "yes" else "no" end' "$BODY")"

      code=$(request "/api/shelves/$SHELF_ID/books/$UPLOAD_ID" -X DELETE)
      check 'a DELETE of a non-member answers 200 — also idempotent' 200 "$code"
    fi

    code=$(request "/api/shelves/not-a-shelf/books/$UPLOAD_ID" -X PUT)
    check 'a membership write for an unknown shelf answers 404' 404 "$code"

    code=$(request "/api/shelves/$SHELF_ID/books/not-a-book" -X PUT)
    check 'a membership write for an unknown book answers 404' 404 "$code"

    code=$(request "/api/shelves/$SHELF_ID/books/not-a-book")
    check 'a GET of the membership path answers 404' 404 "$code"
  fi
fi

note 'the offline 503 on a shelf write is not exercised here — it needs the share taken down; its rules are decided over a socket in electron/main/api/rest.test.ts'

# ---------------------------------------------------------------------------
# The reading queue (reading queue slice 3): a queue's order, one book's place
# ---------------------------------------------------------------------------

printf '\n--- reading queue (reading queue slice 3)\n'

code=$(request /api/shelves)
QUEUE_ID="$(jq -r '[.shelves[] | select(.kind == "queue")][0].id // empty' "$BODY")"
# Read the kinds HERE, while $BODY holds the list, for the reason SHELF_COUNT is
# read there: the next request overwrites it.
note "the profile's shelf kinds: $(jq -r '[.shelves[].kind] | unique | join(",")' "$BODY" | sed 's/^$/none/')"

code=$(request '/api/library?sort=shelf_position')
check 'sort=shelf_position without a shelf answers 400' 400 "$code"

if [ -z "$QUEUE_ID" ]; then
  note 'the profile holds no reading queue — the place pair was not exercised'
  # The same route's other refusal, on a profile that has a manual shelf: any
  # book the library holds gets the shelf's 400 at step 3, before membership is
  # ever asked about — which is why the run's upload serves as the subject here.
  if [ -n "${SHELF_ID:-}" ] && [ -n "${UPLOAD_ID:-}" ]; then
    code=$(request "/api/shelves/$SHELF_ID/books/$UPLOAD_ID/position" -X PUT \
      -H 'Content-Type: application/json' --data '{"to":"top"}')
    check 'a place move on a shelf that is not a queue answers 400' 400 "$code"
  fi
elif [ -z "${UPLOAD_ID:-}" ]; then
  note 'the run imported no book — the place pair was not exercised'
else
  code=$(request "/api/shelves/$QUEUE_ID/books/$UPLOAD_ID" -X PUT)
  check 'the upload joins the queue on PUT' 200 "$code"

  code=$(request "/api/shelves/$QUEUE_ID/books/$UPLOAD_ID/position" -X PUT \
    -H 'Content-Type: application/json' --data '{"to":"top"}')
  check 'PUT …/position {to:"top"} answers 200' 200 "$code"
  check 'the answer carries the book, with the queue on it' 'yes' \
    "$(jq -r --arg id "$QUEUE_ID" --arg bid "$UPLOAD_ID" \
      'if .book.id == $bid and ((.book.shelves | index($id)) != null) then "yes" else "no" end' "$BODY")"

  request "/api/library?shelf=$QUEUE_ID&limit=1" >/dev/null
  check 'the queue opens on its own order — the moved book is first, with no sort asked' "$UPLOAD_ID" \
    "$(jq -r '.books[0].id // "none"' "$BODY")"
  QUEUE_TOTAL="$(as_number "$(jq -r '.total // 0' "$BODY")")"

  code=$(request "/api/shelves/$QUEUE_ID/books/$UPLOAD_ID/position" -X PUT \
    -H 'Content-Type: application/json' --data '{"to":"bottom"}')
  check 'PUT …/position {to:"bottom"} answers 200' 200 "$code"

  if [ "$QUEUE_TOTAL" -ge 2 ]; then
    # The page that discriminates: Date Added to Shelf would put this book first,
    # because it joined a moment ago — only the queue's own order puts it last.
    request "/api/library?shelf=$QUEUE_ID&limit=1&offset=$((QUEUE_TOTAL - 1))" >/dev/null
    check 'the book is last when the queue is read in its own order' "$UPLOAD_ID" \
      "$(jq -r '.books[0].id // "none"' "$BODY")"
  else
    note 'the queue held one book — the last-page check cannot tell queue order from Date Added to Shelf, so it was not asserted'
  fi

  # Put the queue back: the membership goes, and with it every trace of the run
  code=$(request "/api/shelves/$QUEUE_ID/books/$UPLOAD_ID" -X DELETE)
  check 'the upload leaves the queue again' 200 "$code"

  code=$(request "/api/shelves/$QUEUE_ID/books/$UPLOAD_ID/position" -X PUT \
    -H 'Content-Type: application/json' --data '{"to":"top"}')
  check 'a place move for a book that has left the queue answers 404' 404 "$code"
fi

printf '\n--- cover bytes\n'

request '/api/library?limit=100' >/dev/null
# Kept aside: the checks below overwrite $BODY with the images they ask for, and
# the candidate lists have to come from the page rather than from a JPEG
cp "$BODY" "$WORK/library.json"
LIBRARY_PAGE="$WORK/library.json"
# The first book that *serves* a cover, not the first that claims one: a row can
# claim a thumbnail and still be refused — a path that climbs out of the library
# root, a file since deleted — and that refusal is the contract working, not a
# failure of this run. A run in which no claimed cover serves one does fail.
COVER_ID=""
for candidate in $(jq -r '.books[] | select(.cover.thumb) | .id' "$LIBRARY_PAGE" | head -10); do
  code=$(request "/api/books/$candidate/cover?size=thumb")
  if [ "$code" = 200 ]; then
    COVER_ID="$candidate"
    break
  fi
done

if [ -n "$COVER_ID" ]; then
  code=$(request "/api/books/$COVER_ID/cover?size=thumb")
  check 'GET /api/books/{id}/cover answers 200' 200 "$code"
  check 'the cover is an image' 'image/jpeg' "$(header content-type)"
  check 'the cover has bytes' 'yes' "$([ "$(body_size)" -gt 0 ] && echo yes || echo no)"

  FULL_ID=""
  for candidate in $(jq -r '.books[] | select(.cover.full) | .id' "$LIBRARY_PAGE" | head -10); do
    code=$(request "/api/books/$candidate/cover?size=full")
    if [ "$code" = 200 ]; then
      FULL_ID="$candidate"
      break
    fi
  done
  if [ -n "$FULL_ID" ]; then
    pass 'the full size answers 200 for a book that holds one'
  else
    note 'no book in the first 100 served a full cover — the full-size branch was not exercised'
  fi

  code=$(request "/api/books/$COVER_ID/cover?size=banana")
  check 'a size that is neither thumb nor full answers 400' 400 "$code"
else
  fail 'GET /api/books/{id}/cover answers 200' 'no book in the first 100 served a cover it claimed'
fi

code=$(request '/api/books/not-a-book/cover?size=thumb')
check 'a cover for an unknown book answers 404' 404 "$code"

printf '\n--- file bytes, and a resumed download\n'

request '/api/library?limit=100' >/dev/null
# The whole-file check needs a book whose size is *known* and inside the ceiling.
# `fileSizeBytes` is null for a book nothing has measured, and a null sorted as 0
# won this pick — so "the smallest book on the page" could be the 528 MiB one,
# downloaded whole by a script whose own header says a smoke run is not a download.
FILE_ID="$(jq -r --argjson ceiling "$WHOLE_FILE_CEILING" \
  '[.books[] | select((.formats | length) > 0) | select((.fileSizeBytes // 0) > 0)
    | select((.fileSizeBytes // 0) <= $ceiling)]
   | sort_by(.fileSizeBytes) | .[0].id // empty' "$BODY")"
WHOLE_FILE=1
if [ -z "$FILE_ID" ]; then
  # Nothing on this page with a known small size: probe with a one-byte range instead
  FILE_ID="$(jq -r '[.books[] | select((.formats | length) > 0)] | .[0].id // empty' "$BODY")"
  WHOLE_FILE=0
fi
FILE_FORMAT="$(jq -r --arg id "$FILE_ID" '.books[] | select(.id == $id) | .formats[0]' "$BODY")"
FILE_SIZE="$(as_number "$(jq -r --arg id "$FILE_ID" '.books[] | select(.id == $id) | (.fileSizeBytes // 0)' "$BODY")")"

if [ -n "$FILE_ID" ] && [ -n "$FILE_FORMAT" ]; then
  if [ "$WHOLE_FILE" = 1 ]; then
    code=$(request "/api/books/$FILE_ID/file?format=$FILE_FORMAT")
    check "GET /api/books/{id}/file?format=$FILE_FORMAT answers 200" 200 "$code"
    LENGTH="$(header content-length)"
    check 'the Content-Length matches the bytes served' "$LENGTH" "$(body_size)"
  else
    # The length without the download: a one-byte range reports the total
    code=$(request "/api/books/$FILE_ID/file?format=$FILE_FORMAT" -H 'Range: bytes=0-0')
    check 'a one-byte range answers 206' 206 "$code"
    LENGTH="$(header content-range)"
    LENGTH="${LENGTH##*/}"
    note "no book on this page carries a known size inside the ${WHOLE_FILE_CEILING}-byte ceiling: the whole-file check was replaced by that range probe"
  fi

  check 'the file route advertises ranges' 'bytes' "$(header accept-ranges)"
  check 'the file route names the format own media type' 'ok' \
    "$(header content-type | grep -q '^application/' && echo ok || echo "$(header content-type)")"

  # Clamped to the file, so the check asks for what exists. A library whose
  # smallest book is under a kilobyte — which this slice's own upload fixture can
  # be once the upload has *put* a book in the library — answers a shorter
  # Content-Range rather than a 416, and a check with 1023 hard-coded would fail
  # a healthy server.
  RANGE_END=$((LENGTH > 1024 ? 1023 : LENGTH - 1))
  RANGE_BYTES=$((RANGE_END + 1))
  if [ "$LENGTH" -le 1024 ]; then
    note "the smallest book on this page is $LENGTH bytes — the range check was clamped to it"
  fi

  code=$(request "/api/books/$FILE_ID/file?format=$FILE_FORMAT" -H "Range: bytes=0-$RANGE_END")
  check 'a resumed range answers 206' 206 "$code"
  check 'the 206 carries Content-Range' "bytes 0-$RANGE_END/$LENGTH" "$(header content-range)"
  check "the 206 serves $RANGE_BYTES bytes" "$RANGE_BYTES" "$(body_size)"

  code=$(request "/api/books/$FILE_ID/file?format=$FILE_FORMAT" -H "Range: bytes=$LENGTH-")
  check 'a range past the end answers 416' 416 "$code"
  check 'the 416 carries the length it could satisfy' "bytes */$LENGTH" "$(header content-range)"

  code=$(request "/api/books/$FILE_ID/file?format=sh")
  check 'an unknown format answers 404' 404 "$code"

  MISSING="$(printf 'epub\nmobi\nazw3\npdf\n' | grep -v -x "$FILE_FORMAT" | head -1)"
  code=$(request "/api/books/$FILE_ID/file?format=$MISSING")
  check "a format the book does not have ($MISSING) answers 404" 404 "$code"
else
  fail 'GET /api/books/{id}/file answers 200' 'no book in the first 100 declares a format'
fi

# ---------------------------------------------------------------------------
# The reflow (PDF-only books, slice 4): the member, the 404 for an ineligible
# book, and — when the profile holds an eligible one — the pass, polled to its end.
# ---------------------------------------------------------------------------

printf '\n--- the reflow (PDF-only books)\n'

if [ -n "$FIRST_ID" ]; then
  request "/api/books/$FIRST_ID" >/dev/null
  check 'book detail carries reflow.available as a boolean' 'boolean' "$(jq -r '.reflow.available | type' "$BODY")"
fi

# An EPUB-holding book must be the uniform 404, not a probe oracle
EPUB_ID="$(jq -r '[.books[] | select(.formats | index("epub"))][0].id // empty' "$LIBRARY_PAGE")"
if [ -n "$EPUB_ID" ]; then
  code=$(request "/api/books/$EPUB_ID/file?format=reflow")
  check 'format=reflow on a book with an EPUB answers 404' 404 "$code"
fi

REFLOW_ID="$(jq -r '[.books[] | select(.reflow.available)][0].id // empty' "$LIBRARY_PAGE")"
if [ -z "$REFLOW_ID" ]; then
  note 'no reflow-eligible book in the first 100; the pass is not exercised'
else
  # A bounded poll. Two answers mean "ask again after Retry-After": a 202 (a pass
  # is running) and a 503 busy (the byte budget is spent, rest-api.md). A 503
  # library offline is not one of them: it ends the poll and fails below. Each
  # wait is capped at 10 s and at the time left, so a large Retry-After cannot
  # carry the poll past its 600 s ceiling, and an answer still pending at the
  # deadline is a failure, not a pass.
  deadline=$((SECONDS + 600))
  started=$SECONDS
  status=000
  pending=0
  phase_checked=0
  sequence=""
  while [ "$SECONDS" -lt "$deadline" ]; do
    status=$(request "/api/books/$REFLOW_ID/file?format=reflow")
    sequence="$sequence $status"
    pending=0
    if [ "$status" = 202 ]; then
      pending=1
      # Once, on the first 202: the poll can run for many iterations
      if [ "$phase_checked" = 0 ]; then
        check 'a 202 body names a phase' 'string' "$(jq -r '.phase | type' "$BODY")"
        phase_checked=1
      fi
    elif [ "$status" = 503 ] && [ "$(jq -r '.error? // empty' "$BODY" 2>/dev/null)" = busy ]; then
      pending=1
      sequence="$sequence(busy)"
    fi
    [ "$pending" = 1 ] || break
    left=$((deadline - SECONDS))
    [ "$left" -gt 0 ] || break
    wait_s="$(as_number "$(header retry-after)")"
    [ "$wait_s" -gt 0 ] || wait_s=2
    [ "$wait_s" -le 10 ] || wait_s=10
    [ "$wait_s" -le "$left" ] || wait_s=$left
    sleep "$wait_s"
  done
  note "reflow poll: statuses$sequence, $((SECONDS - started)) s"
  if [ "$pending" = 1 ]; then
    fail 'the reflow answers within 600 s' "still $status at the deadline"
  elif [ "$status" = 422 ]; then
    # A legitimate answer for some PDFs, not a failure of the route
    check 'a refused book says why' 'string' "$(jq -r '.reason | type' "$BODY")"
    note "$REFLOW_ID was refused by the pipeline ($(jq -r '.reason' "$BODY")) — pick another book to see the 200"
  else
    check 'the reflow answers 200 once the pass is done' 200 "$status"
    check 'its type is an EPUB' 'application/epub+zip' "$(header content-type)"
    check 'it carries an ETag' 1 "$(header etag | grep -c '^"')"
    check 'its first bytes are a zip' 'PK' "$(head -c 2 "$BODY")"
  fi
fi

printf '\n--- ask (preview: assembles and discloses, calls no model)\n'

# The library section's FIRST_ID is captured *before* the upload, so it is empty
# on a profile whose library held no books when this run started — and the
# brief's guard would then skip every check below in silence. The upload above
# always creates a book, so fall back to the one this run just imported: a
# preview reads the book's title and author itself, so either id serves.
ASK_BOOK_ID="${FIRST_ID:-${UPLOAD_ID:-}}"
if [ -n "$ASK_BOOK_ID" ]; then
  ASK_PREVIEW="{\"bookId\":\"$ASK_BOOK_ID\",\"mode\":\"preview\",\"question\":\"What is this about?\"}"
  code=$(request /api/ai/ask -X POST -H 'Content-Type: application/json' --data "$ASK_PREVIEW")
  if [ "$AI_AVAILABLE" = "true" ]; then
    check 'a preview answers 200' 200 "$code"
    check 'its type is an event stream' 'text/event-stream' \
      "$(header content-type | sed 's/;.*//')"
    check 'the stream opens with a disclosure' 'event: disclosure' "$(grep -m1 '^event:' "$BODY")"
    check 'the stream ends with a done' 'event: done' "$(grep '^event:' "$BODY" | tail -1)"
    check 'the disclosure line names what is sent' 1 "$(grep -c 'Sends:' "$BODY")"
  else
    check 'with no model set, a preview answers 503' 503 "$code"
    check 'the refusal is the contract body' 'ai unavailable' "$(jq -r '.error' "$BODY")"
    check 'the refusal says why' 'string' "$(jq -r '.reason | type' "$BODY")"
    note 'the Mac has no model set — the streaming checks were skipped; set one in Settings to run them'
  fi
fi

# The book rung (phone book slice 3b). Needs a model set (the stream is the same
# route) and this run's own upload, whose one chapter is the key `s0`. A preview
# assembles, discloses and gates but calls no model, so nothing is spent.
if [ "$AI_AVAILABLE" = "true" ] && [ -n "${UPLOAD_ID:-}" ]; then
  BOOK_PREVIEW="{\"bookId\":\"$UPLOAD_ID\",\"mode\":\"preview\",\"rung\":\"book\",\"book\":{\"chapters\":[\"s0\"],\"budget\":{\"spent\":0,\"budget\":0,\"estimated\":false,\"freeSendUsed\":false}}}"
  code=$(request /api/ai/ask -X POST -H 'Content-Type: application/json' --data "$BOOK_PREVIEW")
  check 'a book-rung preview answers 200' 200 "$code"
  check 'its first event is a disclosure' 'event: disclosure' "$(grep -m1 '^event:' "$BODY")"
  check 'the disclosure is at the book rung' book \
    "$(grep -m1 -A1 '^event: disclosure' "$BODY" | sed -n 's/^data: //p' | jq -r '.rung')"
  check 'the disclosure counts the one chapter' 1 \
    "$(grep -m1 -A1 '^event: disclosure' "$BODY" | sed -n 's/^data: //p' | jq -r '.book.chapters')"
  check 'its second event is the gate' 'event: gate' "$(grep '^event:' "$BODY" | sed -n 2p)"
  check 'its last event is a done' 'event: done' "$(grep '^event:' "$BODY" | tail -1)"

  code=$(request /api/ai/ask -X POST -H 'Content-Type: application/json' \
    --data "{\"bookId\":\"$UPLOAD_ID\",\"mode\":\"preview\",\"rung\":\"book\",\"book\":{\"chapters\":[\"s0\"]}}")
  check 'a book-rung request with no budget answers 400' 400 "$code"
  check 'the refusal is the contract body' 'bad request' "$(jq -r '.error' "$BODY")"
fi

code=$(request /api/ai/ask -X POST -H 'Content-Type: application/json' --data '{"bookId":"x","mode":"stream"}')
check 'an unknown mode answers 400' 400 "$code"
check 'the refusal is the contract body' 'bad request' "$(jq -r '.error' "$BODY")"

code=$(request /api/ai/ask)
check 'a GET of the ask route answers 404' 404 "$code"

printf '\n--- the shape of a refusal\n'

code=$(request '/api/library?sort=athor')
check 'a malformed sort answers 400' 400 "$code"
check 'the refusal is the contract body' 'bad request' "$(jq -r '.error' "$BODY")"

code=$(request /api/nothing-here)
check 'an unmatched path answers 404' 404 "$code"
check 'the 404 is the contract body' 'not found' "$(jq -r '.error' "$BODY")"

printf '\npassed %s, failed %s\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
