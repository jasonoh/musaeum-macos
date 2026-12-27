# The Musaeum REST API — the client contract

**Version 1** (`apiVersion` in the health payload; a payload change bumps it). **Status:** the read surface, the one write, and the upload — slices 1b, 1c and 2 of the iOS companion workstream (`docs/superpowers/specs/2026-09-22-ios-companion-design.md`; `docs/superpowers/specs/2026-09-23-phone-upload-design.md` for `POST /api/books`). **The shelf surface** — `GET /api/shelves`, the `shelf` scope on the library and its facets, the `shelves` member on every book payload, and the membership writes — landed 2026-09-28 as slice 5 of the bookshelves workstream (`docs/superpowers/specs/2026-09-27-bookshelves-design.md`). The client lives in its own repository — `jasonoh/musaeum-ios`, locally `../musaeum-ios` — and is written against this document without restating it: it extracts its test fixtures from the `json payload=` blocks below by script (`scripts/vendor-contract-fixtures.sh` there), so a field this document does not name and the wire does not carry fails its suite. **The reflow surface** — the `reflow` member on every book payload and `GET /api/books/{id}/file?format=reflow` — landed 2026-10-09 as slice 4 of the PDF-reflow workstream (`docs/superpowers/specs/2026-10-07-pdf-reflow-reader-design.md`); it is additive and does not bump `apiVersion`, as `shelves` did not. **The ask surface** — `POST /api/ai/ask` and the `ai` member on the health payload — landed 2026-10-13–2026-10-14 as slices 1–2 of the phone-ask workstream (`docs/superpowers/specs/2026-10-13-phone-ask-design.md`); it is additive and does not bump `apiVersion` either. **The chapters route** — `GET /api/books/{id}/ask/chapters` — landed 2026-12-12 as slice 3a of the phone book rung (`docs/superpowers/specs/2026-12-12-phone-ask-book-design.md`); it is additive and does not bump `apiVersion` either. **The book rung on the ask route** — `rung: "book"` with its `book` and `turns` members, the `gate` event, the `gated` reason, `disclosure.book` and `usage` on `done` and `error` — landed 2026-12-12 as slice 3b of the phone book rung (`docs/superpowers/specs/2026-12-12-phone-ask-book-design.md`); it is additive and does not bump `apiVersion` either: a client that never sends `rung: "book"` never sees any of it.

This file, the golden payloads in `electron/main/services/api/shape.test.ts` and `scripts/api-smoke.sh` are the contract, and they are each other's decider: the goldens are parsed from the `json payload=…` blocks below and compared field for field with what the server builds, so a field added to one and not the other fails the suite (AC19). A contract change is a change to all three in one slice — a field the document does not name, or names and the wire does not carry, is the drift this pair exists to catch.

The server is the running Mac app: it is reachable only while the app is open, it binds the machine's tailnet address (or `rest_api_bind` if set), and its default port is **8788**.

## Authentication

Every route requires a bearer token, generated on first enable and stored in the app's own `app_config`:

```
Authorization: Bearer <token>
```

| Answer  | When                                                                                                                                                                                     |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **401** | No `Authorization` header, a credential that does not match, or a scheme the server does not read. The reply carries `WWW-Authenticate: Bearer` and the body `{"error":"unauthorized"}`. |

The check runs before routing, so an unauthenticated request reaches no route logic — it cannot even learn that a route exists. The token is compared in constant time and never appears in a log, a payload or the server's status record.

## Methods

**Every read route answers `GET`; five routes are writes.** The five JSON routes — `/api/health`, `/api/library`, `/api/library/facets`, `/api/shelves` and `/api/books/{id}` — also answer **`HEAD`**, which answers the same status and the same headers with an empty body (the usable part of a `HEAD` probe is `Content-Length` and the status). This is stated rather than implied because slice 1a's health route matched `GET` only, so `HEAD /api/health` answered **404** where a connect check belongs — and `URLSession` probes with `HEAD`. A client may use either method on those five routes.

The two byte routes are **GET-only**: `/api/books/{id}/cover` and `/api/books/{id}/file` answer 404 to a `HEAD`, deliberately (D15 — the length of a book arrives on the first response of a `GET` anyway, so a probe would cost a `stat` on the share to learn nothing new).

`PUT /api/books/{id}/reading` is the **first of the four writes**, and the exception on both counts: it is **PUT-only**, takes a JSON body, and answers 404 to a `GET`, a `HEAD` or any other method on that path.

`POST /api/books` is the **second write**, and the exception in the other direction: it is **POST-only**, takes the book's own bytes as its body, and answers 404 to a `GET`, a `HEAD` or any other method on that path. `HEAD` is deliberately **not** added to the allowlist here (S6) — a probe of a route that needs a body would learn nothing the status does not already say, and leaving it out keeps the rule above at one sentence.

`PUT` and `DELETE` on `/api/shelves/{id}/books/{bookId}` are the **third and fourth writes**, and the API's **first `DELETE`**: they take **no body**, and the path answers 404 to a `GET`, a `HEAD` and every other method. Each is **idempotent** — a book already on the shelf keeps the place it has, and removing one that was never on it is a success — because the shelf file's own rules are (D3 of the bookshelves design). The answer is **`{ "book": … }`** — the book as it stands after the write, in the detail shape — so a toggle and its confirmation are one round trip.

`PUT /api/shelves/{id}/books/{bookId}/position` is the **fifth write**, and the second that takes a JSON body: it sets one book's place in a reading queue (`{"to":"top"}` or `{"to":"bottom"}`). It is **PUT-only** — `GET`, `HEAD` and every other method on that path answer 404 — and **idempotent**: a book already at that end keeps the order it has, nothing is written, and the answer is still 200, so a retried move is safe. It answers **`{ "book": … }`** as well, for the same reason.

`POST /api/ai/ask` is **POST-only**, takes a JSON body and streams its answer; it answers 404 to every other method.

`GET /api/books/{id}/ask/chapters` is **GET-only**: a `HEAD` would read the whole book to learn a length, so it answers 404, as does every other method.

Every other method, and every path that is not one of the routes below, answers **404 with `{"error":"not found"}`** — uniformly, and without telling a client whether a _known_ path was behind the wrong method.

## Routes

Base URL: `http://<tailnet-address>:<port>`. Every response is JSON except the two byte routes, the upload's body and the ask route's event stream, and every response carries `cache-control: no-store`.

| Route                                           | Answers                                                                                 | Statuses                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------- |
| `GET /api/health`                               | the connect check: contract version, app version, book count, library state             | 200, 401, 500                          |
| `GET /api/library`                              | one page of the library, or of a search                                                 | 200, 400, 401, 500                     |
| `GET /api/library/facets`                       | the filter counts                                                                       | 200, 401, 500                          |
| `GET /api/shelves`                              | the shelves, alphabetically                                                             | 200, 401, 500                          |
| `PUT /api/shelves/{id}/books/{bookId}`          | the book, after adding it to the shelf                                                  | 200, 401, 404, 500, 503                |
| `DELETE /api/shelves/{id}/books/{bookId}`       | the book, after removing it                                                             | 200, 401, 404, 500, 503                |
| `PUT /api/shelves/{id}/books/{bookId}/position` | the book, after moving it to the top or bottom of a queue                               | 200, 400, 401, 404, 500, 503           |
| `GET /api/books/{id}`                           | one book                                                                                | 200, 401, 404, 500                     |
| `GET /api/books/{id}/cover?size=thumb\|full`    | `image/jpeg`                                                                            | 200, 206, 400, 401, 404, 416, 500, 503 |
| `GET /api/books/{id}/file?format=epub`          | the book's bytes                                                                        | 200, 206, 400, 401, 404, 416, 500, 503 |
| `PUT /api/books/{id}/reading`                   | the book, after writing the reported fraction                                           | 200, 400, 401, 404, 500                |
| `POST /api/books?format=epub&filename=…`        | the book it imported, and the collision it found                                        | 201, 400, 401, 404, 413, 500, 503      |
| `POST /api/ai/ask`                              | asked about the book being read, answered as an event stream                            | 200, 400, 401, 404, 500, 503           |
| `GET /api/books/{id}/ask/chapters`              | the book's chapters with their size, and the model's figures, for the phone's book rung | 200, 401, 404, 500, 503                |

### `GET /api/health`

The client's connect check. Answer it before anything else: `library` says whether the share is mounted, and `books` is the size of the cache.

<!-- x-release-please-start-version: release-please keeps this example's `version` equal to package.json's (docs/releasing.md) -->

```json payload=health
{
  "apiVersion": 1,
  "version": "0.20.3",
  "books": 7100,
  "library": "online",
  "ai": {
    "available": true,
    "reason": null,
    "isLocal": true,
    "host": "localhost:11434",
    "model": "llama3.2"
  }
}
```

<!-- x-release-please-end -->

| Field        | Meaning                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion` | The contract version this server speaks. A client refuses a payload it does not know.                                                                                                                                                                                                                                                                                                     |
| `version`    | The Mac app's own version, as `app.getVersion()` reads it.                                                                                                                                                                                                                                                                                                                                |
| `books`      | Every book in the cache, counted through the same query the library route reports as `total`.                                                                                                                                                                                                                                                                                             |
| `library`    | `online` or `offline` — whether the library share is mounted. `offline` does not mean the JSON routes are unusable: /api/library still answers from the cache.                                                                                                                                                                                                                            |
| `ai`         | Whether the Mac can relay `POST /api/ai/ask`. `available` is false (with a `reason` in the Mac's own words) when no model is set; `host` is the endpoint's `host[:port]` and `isLocal` says whether it is loopback, so a client can say _remote — `<host>` receives this_ before the first send. Never the key. Additive: a client that predates the member sees no Ask and nothing else. |

**`ai`'s three optional members, stated because the payload block above only shows the working case.** `model` names the model that would be asked, or `null` when none is set. `reason` is a sentence in the Mac's own words saying what to fix when `available` is false, and `null` whenever it is true. `host` is `''` when no endpoint resolved. A client must treat all three as optional — `available: false` is an ordinary state with an explanation, not an error, and a Swift client that types `model` as a non-optional `String` fails to decode the whole payload on the no-model case.

### `GET /api/library`

One page of the library, or of a search when `q` is present.

| Parameter                                            | Default                       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit`                                              | `100`                         | Rows per page. Capped at **500**; a larger value is clamped and the response's `limit` says what was actually served.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `offset`                                             | `0`                           | Rows to skip.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sort`                                               | `title`                       | `title`, `author`, `series`, `date_added`, `rating`, `read_status` — and **only with a `shelf`**, `shelf_added` (the order by when the book joined that shelf) and `shelf_position` (the book's place in a queue's own order, **ascending whatever `dir` says** — a queue has one order and a reversed queue is not offered). Without a `shelf` each of those two is a 400. **With `q` and no `sort` the order is relevance** — the app's own full-text `rank` — not title order, because a search whose default were title order would disagree with the Mac's own results. |
| `dir`                                                | the field's natural direction | `asc` or `desc`. Absent, `date_added` and `rating` are newest/highest first and everything else ascending — the same rule the app's own sort control uses.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `q`                                                  | —                             | A search term, matched through the app's own full-text path (title, author, series, tags, description), so a phone search and a Mac search agree. Terms are ANDed and prefix-matched.                                                                                                                                                                                                                                                                                                                                                                                        |
| `shelf`                                              | —                             | Scopes the page to one shelf (bookshelves D10). With `shelf` and no `sort` (and no `q`) the order is the shelf's **own default**: `shelf_position` ascending for a **queue** — its order is its content — and `shelf_added` descending (**Date Added to Shelf**) for a manual shelf. An unknown shelf answers **404**; a present-but-empty `shelf`, or a `sort=shelf_added` / `sort=shelf_position` with no shelf, answers **400**.                                                                                                                                          |
| `authors`, `series`, `tags`, `formats`, `readStatus` | —                             | Filters. Comma-separated or repeated (`?tags=a&tags=b` reads the same as `?tags=a,b`); `formats` takes `epub`, `mobi`, `azw3`, `pdf`, and `readStatus` takes `unread`, `reading`, `read`. Multiple values within one parameter are ORed; different parameters are ANDed.                                                                                                                                                                                                                                                                                                     |
| `coAuthor`                                           | —                             | **One person's name**, matched against each name in a book's author string, so `Terry Pratchett` finds "Neil Gaiman & Terry Pratchett" as well as the books written alone. The value is one member of a book's `authorNames`, sent back as it came. It is a single value and is **not** split on commas ("Pratchett, Terry" is one name). Not the same as `authors`, which matches the whole author string exactly. Present and empty is a **400**.                                                                                                                          |
| `minRating`                                          | —                             | A whole number; a book matches when its rating is at least this.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

```json payload=library
{
  "books": [
    {
      "id": "6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
      "title": "Leviathan Wakes",
      "author": "James S. A. Corey",
      "authorNames": ["James S. A. Corey"],
      "publisher": "Orbit",
      "publishedDate": "2011-06-15",
      "language": "en",
      "description": "Humanity has colonized the solar system — and the protomolecule is loose.",
      "isbn10": "0316123266",
      "isbn13": "9780316123265",
      "goodreadsId": "8855321",
      "openlibraryId": "OL25167455W",
      "seriesName": "The Expanse",
      "seriesIndex": 1,
      "seriesTotal": 9,
      "tags": ["space opera", "science fiction"],
      "rating": 5,
      "dateAdded": "2026-08-13T18:04:21.000Z",
      "lastModified": "2026-09-21T09:12:00.000Z",
      "formats": ["epub", "mobi"],
      "fileSizeBytes": 4731892,
      "cover": {
        "thumb": true,
        "full": true,
        "version": "2026-09-21T09:12:00.000Z"
      },
      "reading": {
        "status": "reading",
        "percent": 0.42,
        "updatedAt": "2026-09-21T09:12:00.000Z"
      },
      "shelves": ["b2c3d4e5-6f70-4182-93a4-b5c6d7e8f901"],
      "reflow": {
        "available": false
      }
    }
  ],
  "total": 1,
  "limit": 100,
  "offset": 0
}
```

| Field             | Meaning                                                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `books`           | This page's books, in the order the app's own library view would show them for the same `sort`/`dir` — the `sort` runs server-side, on the same stored sort keys the Mac sorts by. |
| `total`           | Every row the same query matches, **independent of the page taken**: a page of 100 from 7,100 books reports `total: 7100`. Divide by `limit` for the page count.                   |
| `limit`, `offset` | The window actually served, echoed — a clamped `limit` is visible here.                                                                                                            |

**Walking the library:** request pages with `limit` and a rising `offset` until `offset + books.length >= total`. The order is stable across pages, including under a sort whose keys tie, because every ordered query ends with the book id as a tiebreak — so each book appears on exactly one page and none is skipped. A `400` (below) is the only malformed-parameter answer: a bad `limit`, `offset`, `minRating`, `sort`, `dir`, `formats`, `readStatus`, `coAuthor` or `shelf` — or a `sort=shelf_added` with no `shelf` to order by — is refused rather than defaulted, because a client that asked for `sort=athor` and silently received title order could never learn it had a typo.

### `GET /api/library/facets`

The filter sidebar's counts, computed over the whole library in one pass.

```json payload=facets
{
  "authors": [
    {
      "value": "James S. A. Corey",
      "count": 9
    }
  ],
  "series": [
    {
      "value": "The Expanse",
      "count": 9
    }
  ],
  "tags": [
    {
      "value": "space opera",
      "count": 412
    }
  ],
  "formats": [
    {
      "value": "epub",
      "count": 5324
    }
  ],
  "readStatus": [
    {
      "value": "reading",
      "count": 1
    }
  ]
}
```

Each array holds `{ value, count }` pairs, ordered by count descending. These counts are **not** narrowed by the list route's filters: they answer "what is in the library", not "what is in the current page", so a client can show what it may filter _to_. A value is `null`-free — an authorless book is simply absent from `authors`. **`?shelf={id}` scopes the counts to one shelf** — through the same builder the list route scopes its page with (bookshelves D10); an unknown shelf is a **404**.

### `GET /api/shelves`

Every shelf, alphabetically (case-insensitively), each with the count of books the library holds for it and the shelf file's own clock. **Names are here and nowhere else** — a book payload carries shelf ids, so a rename changes this response and no book.

```json payload=shelves
{
  "shelves": [
    {
      "id": "b2c3d4e5-6f70-4182-93a4-b5c6d7e8f901",
      "name": "To Read",
      "kind": "manual",
      "count": 3,
      "updatedAt": "2026-09-21T09:12:00.000Z"
    },
    {
      "id": "c3d4e5f6-7081-4293-a4b5-c6d7e8f90123",
      "name": "Up Next",
      "kind": "queue",
      "count": 7,
      "updatedAt": "2026-11-18T14:36:03.570Z"
    }
  ]
}
```

| Field       | Meaning                                                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`        | The shelf's id — opaque, and what the scoped library route and both membership writes take.                                                                                                      |
| `name`      | As the Mac's sidebar shows it.                                                                                                                                                                   |
| `kind`      | `manual` or `queue` — the two kinds this build creates and edits. A queue's order is the order the place route below sets; a shelf of a kind this build does not know is not on the wire at all. |
| `count`     | Books on the shelf **that the library holds** (D6 of the design) — a member whose file is missing everywhere is counted nowhere.                                                                 |
| `updatedAt` | The shelf file's `updated_at`: the last write that changed the shelf (a no-op write does not move it).                                                                                           |

Answers **200 from the cache while the library is offline**, like every other JSON read.

### `PUT` and `DELETE /api/shelves/{id}/books/{bookId}`

**The membership toggle** (bookshelves D10). `PUT` puts the book on the shelf; `DELETE` takes it off. Neither takes a body, and both answer **`{ "book": … }`** — the book as it stands after the write, the same payload `GET /api/books/{id}` answers, `shelves` member included — so a client that has just toggled a checkbox holds its refreshed row.

```json payload=membership
{
  "book": {
    "id": "6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
    "title": "Leviathan Wakes",
    "author": "James S. A. Corey",
    "authorNames": ["James S. A. Corey"],
    "publisher": "Orbit",
    "publishedDate": "2011-06-15",
    "language": "en",
    "description": "Humanity has colonized the solar system — and the protomolecule is loose.",
    "isbn10": "0316123266",
    "isbn13": "9780316123265",
    "goodreadsId": "8855321",
    "openlibraryId": "OL25167455W",
    "seriesName": "The Expanse",
    "seriesIndex": 1,
    "seriesTotal": 9,
    "tags": ["space opera", "science fiction"],
    "rating": 5,
    "dateAdded": "2026-08-13T18:04:21.000Z",
    "lastModified": "2026-09-21T09:12:00.000Z",
    "formats": ["epub", "mobi"],
    "fileSizeBytes": 4731892,
    "cover": {
      "thumb": true,
      "full": true,
      "version": "2026-09-21T09:12:00.000Z"
    },
    "reading": {
      "status": "reading",
      "percent": 0.42,
      "updatedAt": "2026-09-21T09:12:00.000Z"
    },
    "shelves": ["b2c3d4e5-6f70-4182-93a4-b5c6d7e8f901"],
    "reflow": {
      "available": false
    }
  }
}
```

Both are **idempotent**: putting a book on a shelf it is already on keeps its original place (an existing member's `added_at` is never re-stamped), removing one that is not on the shelf succeeds, and neither writes anything to the share. That, and the two ids in the path, is what makes a queued or replayed toggle safe.

| Answer  | When                                                                                                                                                                                                                                                                              |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **200** | The membership stands as asked, and the body is the book, wrapped as `{ "book": … }`.                                                                                                                                                                                             |
| **404** | An unknown shelf, an unknown book, or any method but `PUT` and `DELETE` on the path. Uniform and reason-free (D11).                                                                                                                                                               |
| **500** | A handler failed — **or the shelf file cannot be read**: a `shelves.json` that does not parse (or carries an unknown `version`) refuses every shelf write rather than being overwritten, and the reason is in the Mac's log (bookshelves D3). The file is left exactly as it was. |
| **503** | The share is not mounted: `{\"error\":\"library offline\"}` with `Retry-After: 5`, **refused before anything is written** — the shelf service's own `assertOnline` (D3).                                                                                                          |

The write goes through `electron/main/services/shelves.ts` — the same single writer the Mac's own sidebar, menus and drag targets use — so a phone's toggle lands in `shelves.json` atomically, updates the Mac's sidebar through `shelves:changed`, and is repaired by the next adoption if a crash falls between the file and the cache.

### `PUT /api/shelves/{id}/books/{bookId}/position`

One book's place in a **reading queue** (reading queue D6). A queue is a shelf of `kind: "queue"` whose `books` array order _is_ its order — index 0 is the top, the book to read next — so this route sets that order rather than any per-book field.

The body is **exactly one member**, and there is no third place:

```json
{ "to": "top" }
```

`to` is `"top"` or `"bottom"`. The wire carries no `before`/`after`: an anchor id would be a second, unversioned way to address the same order, and the phone's two menu items are _top_ and _end_. A body with any other member, any other value, or no body at all is a **400**.

The answer is **`{ "book": … }`** — the same detail payload the membership routes answer, field for field (the `payload=membership` golden above), read back **after** the write, so a client that has just moved a book holds its refreshed row. **It is idempotent**: a book already at the top, moved to the top again, applies the order it found, writes nothing to the share (so `updatedAt` does not move), and answers **200** — which is what makes a retried or replayed move safe.

**The order of refusals is fixed, and it is deliberately not the reading route's.** A reading report is refused for a bad body before its book is looked up; this route is the other way round, because each step needs the one before it:

| #   | Check                                                  | Answer                                                                                                               |
| --- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 1   | The share is not mounted                               | **503** `{"error":"library offline"}` with `Retry-After: 5`, **refused before the body is read**                     |
| 2   | An unknown shelf, or an unknown book                   | **404** — the uniform, reason-free refusal                                                                           |
| 3   | A shelf that is not a queue                            | **400** — a well-formed request to a real resource that cannot honour it, which the 404's uniformity should not hide |
| 4   | A body that is not `{"to":"top"}` or `{"to":"bottom"}` | **400**                                                                                                              |
| 5   | A book that is not on that queue                       | **404** — the same uniform refusal as step 2                                                                         |

A `shelves.json` that cannot be read answers **500** with the reason in the Mac's log, and the file is never overwritten — the same rule every shelf write lives under. The write goes through `services/shelves.ts`, so the Mac's sidebar and any open queue follow through `shelves:changed` without a reload.

**`apiVersion` stays `1`.** Everything here is additive: a `kind` value, a sort, and a route. A client learns whether a Mac has it from the route's own `404` — the reading of a 404 the phone already uses for a pre-shelves Mac — which is why the phone's **capability probe is `GET /api/shelves` itself** (`kind: "queue"` means queues exist) and the move menu is absent, rather than failing, against a Mac that answers 404 here.

### `GET /api/books/{id}`

One book, in the same shape as a member of `books` above (the `payload=book` golden). `404` for an id the cache does not hold (`{"error":"not found"}`).

```json payload=book
{
  "id": "6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
  "title": "Leviathan Wakes",
  "author": "James S. A. Corey",
  "authorNames": ["James S. A. Corey"],
  "publisher": "Orbit",
  "publishedDate": "2011-06-15",
  "language": "en",
  "description": "Humanity has colonized the solar system — and the protomolecule is loose.",
  "isbn10": "0316123266",
  "isbn13": "9780316123265",
  "goodreadsId": "8855321",
  "openlibraryId": "OL25167455W",
  "seriesName": "The Expanse",
  "seriesIndex": 1,
  "seriesTotal": 9,
  "tags": ["space opera", "science fiction"],
  "rating": 5,
  "dateAdded": "2026-08-13T18:04:21.000Z",
  "lastModified": "2026-09-21T09:12:00.000Z",
  "formats": ["epub", "mobi"],
  "fileSizeBytes": 4731892,
  "cover": {
    "thumb": true,
    "full": true,
    "version": "2026-09-21T09:12:00.000Z"
  },
  "reading": {
    "status": "reading",
    "percent": 0.42,
    "updatedAt": "2026-09-21T09:12:00.000Z"
  },
  "shelves": ["b2c3d4e5-6f70-4182-93a4-b5c6d7e8f901"],
  "reflow": {
    "available": false
  }
}
```

Every field is always present; a value the row does not hold is `null` (never absent, never `0`), so a client's decoding is unconditional. Six members deserve their own sentence:

- **`authorNames`** is `author` split into the people it names, in order, and `[]` when there is no author. `author` stays the string to display; each member of `authorNames` is a value `GET /api/library?coAuthor=` accepts. The Mac does the splitting so that a client never needs its own copy of the rule. A Mac older than this member omits it, and that same Mac **ignores** `coAuthor` and answers the whole library, so a client offers the author filter only when `authorNames` is present.
- **`formats`** is in preference order — `epub`, `azw3`, `mobi`, `pdf` — so `formats[0]` is the file the reader would open. The stored order is whatever the writing source left and is deliberately not on the wire.
- **`cover`** reports whether each size exists, plus the row's `lastModified` as a **version**. The client appends it to its own cache key (`…/cover?size=full&v=<version>`, an extra query parameter the route ignores): covers are fixed filenames, so without a version a replaced cover is answered from a cache — measured in the app on 2026-09-21, the same URL kept painting the old image after the file on disk had changed.
- **`reading`** is the phone's whole view of where the book is: `status` (`unread`/`reading`/`read`), `percent` (a fraction, `0.42` = 42%), and `updatedAt` (when this machine last recorded state — `null` if it never has, which is _not_ the same as 0%). A `percent` of `null` means the book has never been opened. The Mac's own position (an EPUB CFI) is **not** on the wire: it is a coordinate no other engine can use, which is why the fraction is the member that travels.
- **`shelves`** is the shelves this book is on, as **ids only** — the names come from `GET /api/shelves`, so a rename changes the shelf list and no book payload. It is always present and is `[]` when the book is on none.
- **`reflow`** says whether the book can be read as a reflowed EPUB: `available` is true exactly when the book holds a PDF and **no EPUB** (the one rule both clients share — an EPUB is the only format both engines render). It is a statement about the book's formats, **not** about whether the file already exists: the first request for it may take minutes, and see `GET /api/books/{id}/file?format=reflow` for how that is answered. A book with `reflow.available` is read by asking for `format=reflow` instead of `formats[0]`, and `reflow` is **never** a member of `formats` — that array still means the files the book holds.

### `GET /api/books/{id}/cover?size=thumb|full`

The cover image's bytes, with `content-type: image/jpeg`.

| Answer  | When                                                                                                                                                                  |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **200** | The bytes, the whole file.                                                                                                                                            |
| **400** | A `size` that is neither `thumb` nor `full`, or a row whose cover path or book folder escapes the library root.                                                       |
| **404** | An unknown book, a book with no cover of that size (`cover.thumb`/`cover.full` in the book payload is how a client knows before asking), or a row whose file is gone. |
| **503** | The share is not mounted.                                                                                                                                             |
| **206** | A satisfiable `Range` — covers go through the same byte writer as files, so a partial cover is served rather than refused. See _Resumable downloads_.                 |
| **416** | A `Range` this cover cannot satisfy, including any `Range` against a 0-byte file.                                                                                     |     |

`size` defaults to `full`. The route is **stricter than the app's own `musaeum://cover` handler on one point, deliberately**: the handler resolves anything that is not `thumb` to the full cover, because the renderer only ever asks for its two fixed strings, while this typed route refuses a third value with a 400 rather than silently serving a different image. The 400/404 split is the handler's own and is preserved by both consumers.

### `GET /api/books/{id}/file?format=epub`

The book's bytes. `format` is required and is one of `epub`, `mobi`, `azw3`, `pdf`, `reflow` (see below); the file served is the book's file **of that extension** — a book renamed after import still serves, because nothing resolves by canonical filename.

The media type follows the format:

| Format   | `Content-Type`                   |
| -------- | -------------------------------- |
| `epub`   | `application/epub+zip`           |
| `mobi`   | `application/x-mobipocket-ebook` |
| `azw3`   | `application/vnd.amazon.ebook`   |
| `pdf`    | `application/pdf`                |
| `reflow` | `application/epub+zip`           |

| Answer  | When                                                                                                                                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **200** | The whole file, with `Content-Length` and `Accept-Ranges: bytes`.                                                                                                                                      |
| **206** | A `Range` request that can be satisfied — see _Resumable downloads_.                                                                                                                                   |
| **400** | No `format` parameter.                                                                                                                                                                                 |
| **404** | An unknown book, a format the server does not serve, a format this book does not hold, or a book whose stored folder escapes the library root. All of these are one answer, uniformly and reason-free. |
| **416** | A `Range` this file cannot satisfy.                                                                                                                                                                    |
| **503** | The share is not mounted, or the byte-transfer budget is spent.                                                                                                                                        |

#### `format=reflow`

The book's PDF laid out as an EPUB (`{book}/derived/reflow.epub`, produced by the Mac on first request and cached beside the book). Only a book whose payload says `reflow.available` answers it; every other book — one with an EPUB, an unknown id, a traversing folder — is the same uniform `404` as an unknown format. Answers:

| Answer  | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **200** | The artifact is ready (found in the cache, or produced within this request's grace of 2 s). Same headers and `Range` rules as any file, plus `ETag` (`"<size>-<mtimeMs>"`).                                                                                                                                                                                                                                                                                                                                                                  |
| **202** | A pass is running for this book. `{"phase": "<phase>", "completed": N, "total": M}` with `Retry-After: 2`. `completed`/`total` are pages (0/0 before the first frame). Poll the same URL; **starting is idempotent**, so two clients or two polls run one pass. For example `{"phase": "layout", "completed": 12, "total": 24}`. `phase` is an opaque display string — a client must not switch on it; use `completed`/`total` for a bar (a brief `fallback` or `start` phase can appear between a refused attempt and its automatic retry). |
| **422** | The pipeline refused this book: `{"error": "cannot reflow", "reason": "<one sentence>"}` — no text layer, or a layout it is not confident in. Only a pipeline _refusal_ (the pass ran and declined the book) is remembered for 60 s, so a poll does not re-run a doomed pass. A pass that could not run at all (converter unavailable, no PDF file, a timeout) is **not** a 422: it answers **500** `internal` with no message, is logged on the Mac, and is not remembered, so the next request tries again.                                |
| **404** | Not eligible (see above), or the PDF is gone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **503** | The share is not mounted (`Retry-After: 5`), or the byte budget is spent (`Retry-After: 1`) — a 202 holds no byte slot.                                                                                                                                                                                                                                                                                                                                                                                                                      |

A pass can take minutes (a 535-page book measured 176 s); the client keeps polling. Hanging up does not cancel it. The Mac lays out at most two books at once, so a 202 can also carry `phase: "queued"`, with `0`/`0`, while this book waits for another book's pass to finish; the polling is the same.

### `GET /api/books/{id}/ask/chapters`

The book's chapters and what each would cost to send, with the Mac's model and figures, so the phone's book rung can offer a picker and price a selection before it asks. **JSON, GET-only.** It answers from what the Mac already holds: **it never fetches the model catalog** — `figures` and `priceSource` are the cached ones, and the route reports the Mac's cached figures; they refresh when the Mac's own Ask panel or Settings → AI fetches the catalog.

It reads the book's **EPUB**, else the PDF's **produced reflow** (`derived/reflow.epub`). **It never starts a reflow:** a PDF-only book whose reflow has not been made answers `404 no text` rather than waiting minutes on a layout pass, and nothing is written to the book's folder.

```json payload=ask-chapters
{
  "chapters": [
    {
      "key": "s0",
      "label": "Front matter",
      "href": "OEBPS/cover.xhtml",
      "tokens": 15
    },
    {
      "key": "s1",
      "label": "Loomings",
      "href": "OEBPS/ch01.xhtml",
      "tokens": 19
    },
    {
      "key": "s2",
      "label": "The Carpet-Bag",
      "href": "OEBPS/ch02.xhtml",
      "tokens": 17
    }
  ],
  "model": "openai/gpt-4o",
  "figures": {
    "contextWindow": 128000,
    "inputPerMTok": 2.5,
    "outputPerMTok": 10,
    "cachedInputPerMTok": 1.25
  },
  "priceSource": "OpenRouter's listed price, fetched today",
  "isLocal": false,
  "thresholdUsd": 0.5
}
```

| Member              | Type           | Meaning                                                                                                                                                                                                           |
| ------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chapters`          | array          | One row per top-level contents entry, in reading order and non-overlapping; sections before the first entry are one `Front matter` row, and a book with no usable contents gets one `Section N` row per document. |
| `chapters[].key`    | string         | Stable for a book: `s` and the index of the row's first document.                                                                                                                                                 |
| `chapters[].label`  | string         | The contents entry's own label.                                                                                                                                                                                   |
| `chapters[].href`   | string         | The row's first document, as a path inside the EPUB, with no `#fragment`.                                                                                                                                         |
| `chapters[].tokens` | number         | An **estimate** of the row's size in tokens, over the text a selection would send (heading included). It can differ a few percent from the Mac reader's own count for the same selection.                         |
| `model`             | string or null | The configured model, or `null` when there is none.                                                                                                                                                               |
| `figures`           | object or null | `contextWindow` (tokens) and `inputPerMTok`, `outputPerMTok`, `cachedInputPerMTok` (dollars per million tokens), each a number or `null`. `null` as a whole when there is no model or no figures for it.          |
| `priceSource`       | string or null | One sentence saying where the figures came from; `null` exactly when `figures` is. A local endpoint's `contextWindow` is `null` unless one was typed in Settings.                                                 |
| `isLocal`           | boolean        | Whether the model's endpoint is on the Mac itself (loopback), so nothing leaves the machine.                                                                                                                      |
| `thresholdUsd`      | number         | The Mac's confirm-above cost, in dollars, for sending a book.                                                                                                                                                     |

| Answer  | When                                                                                                                                                                   |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **200** | The payload above — with `model`, `figures` and `priceSource` all `null` when no model is configured.                                                                  |
| **401** | No credential, or the wrong one.                                                                                                                                       |
| **404** | An unknown book (`{"error": "not found"}`); or a book with no text to list (`{"error": "no text"}`): a PDF with no produced reflow, or a file the sidecar cannot read. |
| **500** | The sidecar failed to read the file.                                                                                                                                   |
| **503** | The share is not mounted. Carries `Retry-After: 5`.                                                                                                                    |

### `PUT /api/books/{id}/reading`

**The reading write** — the first of the two this API has (D4). A progress report — where the phone is in a book — with a JSON body:

```json
{ "percent": 0.42, "at": "2026-09-22T09:12:00.000Z" }
```

| Member    | Required | Meaning                                                                                                                                                                                           |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `percent` | yes      | A **fraction**, `0.42` = 42%, between `0` and `1` inclusive. Not a percentage: `60` is refused rather than read as `0.6`.                                                                         |
| `at`      | no       | When the phone read that far, ISO 8601. Send it for a report that was **queued** (the server refuses one older than its own copy); omit it for a live read, when the server's clock is the truth. |

The body is read by its own field list: an unknown member is ignored, and a `position` sent anyway is **discarded, not stored** — the Mac's CFI is a coordinate no other engine can use, and the fraction is the member that travels (D5).

```json payload=reading
{
  "applied": true,
  "book": {
    "id": "6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
    "title": "Leviathan Wakes",
    "author": "James S. A. Corey",
    "authorNames": ["James S. A. Corey"],
    "publisher": "Orbit",
    "publishedDate": "2011-06-15",
    "language": "en",
    "description": "Humanity has colonized the solar system — and the protomolecule is loose.",
    "isbn10": "0316123266",
    "isbn13": "9780316123265",
    "goodreadsId": "8855321",
    "openlibraryId": "OL25167455W",
    "seriesName": "The Expanse",
    "seriesIndex": 1,
    "seriesTotal": 9,
    "tags": ["space opera", "science fiction"],
    "rating": 5,
    "dateAdded": "2026-08-13T18:04:21.000Z",
    "lastModified": "2026-09-21T09:12:00.000Z",
    "formats": ["epub", "mobi"],
    "fileSizeBytes": 4731892,
    "cover": {
      "thumb": true,
      "full": true,
      "version": "2026-09-21T09:12:00.000Z"
    },
    "reading": {
      "status": "reading",
      "percent": 0.42,
      "updatedAt": "2026-09-21T09:12:00.000Z"
    },
    "shelves": ["b2c3d4e5-6f70-4182-93a4-b5c6d7e8f901"],
    "reflow": {
      "available": false
    }
  }
}
```

| Field     | Meaning                                                                                                                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `applied` | `true` when the report was written, `false` when it was **refused as stale** (below). A refusal is a `200`, not an error: nothing failed, the report was simply not the newest news about that book.                            |
| `book`    | The book **as it stands now**, in the same shape `GET /api/books/{id}` answers: the write and the read that follows it are one round trip, so a client that has just reported its position has the state it should resume from. |

| Answer  | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **200** | The report was applied — or refused as older than this machine's own clock, which answers `{"applied": false, "book": …}` with the row untouched.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **400** | A body this route cannot make sense of: not JSON, larger than 4 KB, **a body that never finished arriving** (the server waits ~10 s and then answers, rather than waiting on a client that declared more than it sent), not a JSON object, no `percent`, a `percent` that is not a number in `0`–`1`, or an `at` that is not a timestamp. Refused rather than clamped or ignored — a `percent` of `1.2` is a typo, and answering it with a write it did not ask for is worse than saying so. **An explicit `"at": null` is refused**: a client that means "no `at`" omits the member. |
| **404** | An unknown book id, uniformly and reason-free like every other 404 here (D11). The body is validated **before** the book is looked up, so a malformed report answers 400 even for an id that does not exist — the same order the cover route validates `size` in.                                                                                                                                                                                                                                                                                                                     |
| **500** | A handler failed. The server keeps serving.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**What a write does, and what it deliberately does not.** The report goes through the same writer the Mac's own reader uses (`services/reading-state.ts`), so every rule is the reader's own and none is re-derived here:

- `reading_percent` takes the fraction and `reading_updated_at` moves to the **report's own `at`** when it carries one, and to the server's clock when it does not (D16, below).
- **`reading_position` is set to null**, deliberately (D5). The Mac's reader tries a stored position first and falls back to the fraction only when there is none, so blanking the CFI is what makes the newer fraction win: the book resumes at ~42% on the Mac instead of at the stale CFI. The Mac's own next page turn writes a fresh CFI there.
- `read_status` advances by the same rule as any Mac-side write — `unread` → `reading`, `≥ 98%` → `read` — and **never demotes**: a book already marked `read` stays `read` when reported at 5%.
- With the library share unmounted, the report still lands in SQLite and is parked for the next flush (`library: "offline"` in the health payload). Reading is never interrupted by a dropped share, and no error surfaces to the client: the answer is still `200`.
- **A report is a session boundary, so report sessions, not page turns.** Every report takes the tier that also writes `metadata.json` and rewrites `catalog.json` — a several-megabyte read-modify-write over the share — because D5's report is a phone that read a whole way and then stopped. A client that reported every page turn would pay that per turn, on the same threadpool the byte routes' cap of 2 is defending. Send on stop, and at most after a long pause.
- **A page turn is not a metadata edit.** The write pushes only the reading fields, so a title or tag changed on another machine survives the phone's report **in `catalog.json`**, which is merged field-by-field and has a case proving it. The `metadata.json` half is **not** the same claim and is not promised here: `saveProgress` writes the full record from this machine's local row, so an edit that arrived from elsewhere and has not yet been adopted is written back over. That is pre-existing behavior on the Mac's own close — a phone report does not introduce it — and it is recorded in `tasks.md` rather than claimed as safe.

**Whose clock the row keeps (D16, added 2026-09-22 by the pre-merge review).** A report that is applied stamps `reading_updated_at` with **its own `at`**, not with the moment the request arrived — one clock domain orders one device's reports, which is what D6 asks for. Without it a client that queued three reports while the Mac slept could apply only the first: the row would be stamped at the flush, and the second report (`at = T2`, still older than `Date.now()`) would look like a regression and be refused, leaving the **oldest** position on disk. Reports without `at` are stamped with the server's clock, because that is the honest answer when the client offered none.

**Ordering (D6).** A report is applied when `at` is absent, or when it is **not older** than the book's own `reading_updated_at` (an equal timestamp applies, and so does an unparseable stored clock). A report that is older is refused with `{"applied": false}` and **nothing is written** — the row is byte-identical afterwards. This is what stops a phone that queued progress for a week from dragging a book backwards over everything the Mac read in the meantime. The residual, stated plainly: a phone whose clock is wrong can be refused by its own past, and a client that queues reports must send `at` with each one.

### `POST /api/books?format=epub&filename=The%20Expanse.epub`

**The second write, and the only route that creates a book** (D1 of the phone-upload design). A file arrives as the request body, the server imports it exactly as if it had been dropped on the Mac's window, and the answer is the row it created — with the collision it answered by policy, if it found one.

The body is **the book's own bytes** — not JSON, and not `multipart/form-data`. The client already holds the file, and the shortest path for bytes it already holds is the body itself. `Content-Type` is not read. The bytes are written whole to a scratch file inside the app's own support directory, and **the bytes are not inspected**: nothing here verifies that a body really is an EPUB — `format` is a query parameter the route trusts, and its only effect on the bytes is to force the stored extension — so a client that sends something else gets a row for a book that will not open, exactly as it would by dropping that file on the Mac's window. What _is_ guaranteed is that **nothing is imported until the body has arrived in full**: the scratch file is handed to the importer, which **copies** it into the book's folder, and the route deletes its own copy afterwards — so a body that dies mid-flight leaves nothing behind and no half-book is ever imported.

| Parameter  | Required | Meaning                                                                                                                                                                                                                                                                                                                 |
| ---------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`   | yes      | `epub`, `mobi`, `azw3` or `pdf` — the extension the file is stored under, the same vocabulary `GET /api/books/{id}/file` serves. Anything else is a **400**: this route has no book to look up yet, so there is no 404 to answer with.                                                                                  |
| `filename` | yes      | The name the file is known by on the phone, extension included. It becomes **the book's title when the import finds no metadata of its own** — a body's name cannot be recovered from its bytes, which is why the parameter is required rather than optional. A name with no usable stem (`..`, `/`, `.epub`) is a 400. |

**The body's two bounds (D4).** A cap of **1 GiB** and a **stall clock of 30 s**. The cap is a census rather than a round number: the largest EPUB on this library's share measured 554,110,279 bytes (528 MiB), so the bound is roughly twice the worst case ever measured. Past it the answer is the refusal below, never a truncated import — half a book on the share is a row claiming a size and a format for bytes that are not there. The stall clock is **reset by every chunk**, so it bounds a client that declared more than it sent (or a link that died) without bounding a legitimately slow one: a 320 MiB body streamed over this machine's tailnet address never left a gap longer than 99.7 ms between chunks, so 30 s is a ~300× margin. A 0-byte body, or one that stops arriving, is a **400** — the client's own mistake, refused in the vocabulary `readJsonBody` already answers a dead body with.

**The duplicate policy, and why the answer is a 201 either way (D3).** The import runs the same pre-copy check a drop on the window runs: a title/author or ISBN match against a book already in the library is **answered by policy, not queued for a human**. A phone uploading a book the Mac already holds is the ordinary case, and a conflict dialog on the Mac would be the wrong place to resolve it. The import proceeds, and the answer names what it matched:

| `duplicate` | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `null`      | Nothing in the library matched. The ordinary case.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| an object   | The book it collided with — `existingBookId`, `existingTitle`, `existingAuthor`, and `matchType` (`isbn` or `title_author`). **`existingAuthor` is `null` when the matched book holds no author** (the wire really sends `null`, not a placeholder), so a client that uses it must treat it as optional; `existingBookId`, `existingTitle` and `matchType` are always present. A client may ignore the whole object; one that wants to say "you already have this" has it in one round trip. |

```json payload=import
{
  "book": {
    "id": "6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
    "title": "Leviathan Wakes",
    "author": "James S. A. Corey",
    "authorNames": ["James S. A. Corey"],
    "publisher": "Orbit",
    "publishedDate": "2011-06-15",
    "language": "en",
    "description": "Humanity has colonized the solar system — and the protomolecule is loose.",
    "isbn10": "0316123266",
    "isbn13": "9780316123265",
    "goodreadsId": "8855321",
    "openlibraryId": "OL25167455W",
    "seriesName": "The Expanse",
    "seriesIndex": 1,
    "seriesTotal": 9,
    "tags": ["space opera", "science fiction"],
    "rating": 5,
    "dateAdded": "2026-08-13T18:04:21.000Z",
    "lastModified": "2026-09-21T09:12:00.000Z",
    "formats": ["epub", "mobi"],
    "fileSizeBytes": 4731892,
    "cover": {
      "thumb": true,
      "full": true,
      "version": "2026-09-21T09:12:00.000Z"
    },
    "reading": {
      "status": "reading",
      "percent": 0.42,
      "updatedAt": "2026-09-21T09:12:00.000Z"
    },
    "shelves": ["b2c3d4e5-6f70-4182-93a4-b5c6d7e8f901"],
    "reflow": {
      "available": false
    }
  },
  "duplicate": {
    "existingBookId": "a1b2c3d4-0000-4000-8000-000000000001",
    "existingTitle": "Leviathan Wakes",
    "existingAuthor": "James S. A. Corey",
    "matchType": "isbn"
  }
}
```

| Field       | Meaning                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `book`      | The book **as it stood immediately after the import**: the row the import created, read back before hydration has finished (S7). The phone gets its id now, and a later metadata pass that improves the title, series or cover is improving _the same book_ — which is what lets an upload and its confirmation be one round trip. The field list is `GET /api/books/{id}`'s own. |
| `duplicate` | The collision above, or `null`.                                                                                                                                                                                                                                                                                                                                                   |

**What the 201 promises, and what it does not.** By the time it is sent, the bytes are copied whole into the library, `metadata.json` is written beside them, and the row is in SQLite — so a client that reads back the id it was given will find the book there. **Hydration is not part of that promise**: the metadata pass continues after the answer, exactly as it does for a drop on the window, and a pass that fails leaves the book with the title it was given here (invariant 12: a failed hydration is non-fatal). **The answer is 201 rather than 200** because something was created, and the id in the body is the thing a client stores.

| Answer  | When                                                                                                                                                                                                                                                                                                                                                              |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **201** | The book was imported. The payload above, whether or not a duplicate was found.                                                                                                                                                                                                                                                                                   |
| **400** | No `format`, a `format` this API does not store, no `filename`, a `filename` with no usable stem, an empty body, or a body that stopped arriving before it finished. Refused **before a byte is kept** — a malformed request cannot leave a scratch file behind.                                                                                                  |
| **401** | No credential, or the wrong one. Carries `WWW-Authenticate: Bearer`.                                                                                                                                                                                                                                                                                              |
| **404** | Any method other than `POST` on this path — `GET`, `HEAD`, `PUT`, `DELETE` and everything else, uniformly and without saying the route exists (D11). This route is **POST-only and does not answer `HEAD`**, because it takes a body: a probe that learns nothing is not worth the exception the four JSON routes make.                                           |
| **413** | A body past the 1 GiB cap. **The refusal is answered at the breach, while the client is still sending** — so a client must _read the response_ rather than assume a reset. The server keeps letting the refused bytes flow (it drops them without writing, and does not close the connection early), which is what gives the refusal its best chance of arriving. |
| **500** | A handler failed, or the imported row could not be read back. The server keeps serving. The bytes that landed stay landed: a retry after a 500 uploads a second copy.                                                                                                                                                                                             |
| **503** | The share is not mounted (`Retry-After: 5`), or both byte-transfer slots are held (`Retry-After: 1`, `{"error":"busy"}`). **An upload is a transfer and shares the cap of 2**, so a client pipelining covers can refuse its own upload for as long as the pipeline is busy — pipeline covers two at a time and treat 503 as retryable.                            |

**An upload is the app's own import path, not a second one.** `importer.addFiles` is the single entry point the folder watcher and the file picker already share, called with the thrown-away scratch file and an explicit duplicate policy — so there is no second copy path, no second duplicate rule and no second metadata shape to keep in step. The consequence for a client is the one above: a book that arrives this way is a book the Mac imported, indistinguishable afterwards from one dropped on the window.

### `POST /api/ai/ask`

Ask the Mac's configured model about the book being read. **Streaming** — the answer is an event stream, not JSON: `content-type: text/event-stream; charset=utf-8`. **That is the whole header, parameter and all** — a client that compares it for equality against the bare `text/event-stream` fails on every response, which is why this repo's own smoke check strips the parameter (`sed 's/;.*//'`) before comparing it. Match the start, or accept the parameter. The Mac assembles the prompt, runs the recall check and calls the model; the phone sends the reader's position and, when the ladder calls for it, the section's text (`docs/superpowers/specs/2026-10-13-phone-ask-design.md`). Nothing is stored between requests: the phone keeps the verdict, the rung and the transcript.

```json request=ask
{
  "bookId": "6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
  "mode": "ask",
  "rung": "pointer",
  "section": {
    "label": "Chapter 4",
    "text": "It was the best of times, it was the worst of times…",
    "offset": 8302,
    "truncated": false
  },
  "fraction": 0.42,
  "selection": "it was the age of wisdom",
  "question": "What does the repetition do here?"
}
```

The example above is a pointer or passage request. The **book-rung** request below is the first send of a stretch (`turns` is empty); it is the same route, and the same table, whose `book` rows the example above leaves out.

```json request=ask-book
{
  "bookId": "6f1a1f2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
  "mode": "ask",
  "rung": "book",
  "section": {
    "label": "Chapter 4",
    "text": null,
    "offset": null,
    "truncated": false
  },
  "fraction": 0.42,
  "selection": null,
  "question": "How does the narrator's view of Ahab change by this point?",
  "book": {
    "chapters": ["s1", "s2"],
    "budget": { "spent": 0, "budget": 0, "estimated": false, "freeSendUsed": false },
    "approvedBudgetUsd": null,
    "at": { "href": "OEBPS/ch02.xhtml#c4", "fraction": 0.42 }
  },
  "turns": []
}
```

| Member                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bookId`                   | The book. The Mac reads its title and author itself; nothing else about the book is read or sent. At most **200 characters** after trimming; a longer one is a 400, and so is a missing or blank one.                                                                                                                                                                                                                                                                                                                             |
| `mode`                     | `preview` assembles exactly what an `ask` (with a `question`) or a `probe` (without one) would send and answers the `disclosure` event and `done` — **no call to the model**. `probe` asks the model to place the book and quote the section's opening, scores the claim against `section.text`, and answers a `verdict`. `ask` streams the answer. **On the book rung `probe` is a 400**, and a `preview` with no `question` prices the Mac picker's own placeholder question, so the phone's footer prices what the Mac's does. |
| `rung`                     | `pointer` (title, author, section label, position, and the selection), `passage` (that, plus the section's text around `offset`) or `book` (that pointer, plus the chapters the reader chose, whole — see **The book rung** below). Ignored for `probe`, which is pointer-only by construction. Default `pointer`.                                                                                                                                                                                                                |
| `section.label`            | The book's own table-of-contents label for the section — never a chapter number. At most **500 characters**; a longer one is a 400.                                                                                                                                                                                                                                                                                                                                                                                               |
| `section.text`             | The section **from its start**, never a window: the probe scores the model's claimed opening against the section's first 120 content tokens. At most **200,000 characters**; a longer one is a 400. Needed for `probe` and for `ask` at the `passage` rung.                                                                                                                                                                                                                                                                       |
| `section.offset`           | Where the reader is within `text`; `null` when unknown or when it lies past a cut `text`.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `section.truncated`        | `text` was cut at the cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fraction`                 | The reader's position in the book, 0–1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `selection`                | The reader's highlight, verbatim — the referent of a question. At most 50,000 characters; the Mac cuts it further at its own cap and says so in `disclosure`.                                                                                                                                                                                                                                                                                                                                                                     |
| `question`                 | Required for `ask` (non-blank, at most 10,000 characters).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `book.chapters`            | The chosen chapter `key`s from `GET /api/books/{id}/ask/chapters` — a non-empty array of at most **10,000** strings, each at most **32 characters**. A key the Mac's rebuilt chapter list does not hold is a 400, answered after the Mac has read the book.                                                                                                                                                                                                                                                                       |
| `book.budget.spent`        | Dollars the stretch has been charged so far. A finite number, 0 or more.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `book.budget.budget`       | The dollar budget the reader has approved (or the armed free-send threshold). A finite number, 0 or more.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `book.budget.estimated`    | `true` when any charge in `spent` was an estimate rather than a reported figure. A boolean.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `book.budget.freeSendUsed` | `true` once the one free send has been taken or a budget approved. A boolean.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `book.approvedBudgetUsd`   | A budget the reader approved at this send, in dollars: `null`, absent, or a finite number from 0 to 10,000. When set, the Mac applies it to `book.budget` (and that consumes the free send) before it gates.                                                                                                                                                                                                                                                                                                                      |
| `book.at.href`             | The spine document the reader was in, as the chapters route's `href` names it (a `#fragment` is stripped before the lookup; no match means the reader's chapter is unknown). `null` or absent when unknown. At most **2,000 characters**.                                                                                                                                                                                                                                                                                         |
| `book.at.fraction`         | The reader's position in the book, a finite number from 0 to 1, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `turns`                    | **The stretch's earlier exchanges**, oldest first — an array of `{ "question": string, "answer": string }`; absent or `null` is `[]`, and an empty `turns` marks the **first send of the stretch** (the Mac prices it as one). **At most 200,000 characters in total** — the sum of every question's and every answer's length, inclusive — and a request past it is a 400. **Off the book rung `turns` is ignored, unvalidated.**                                                                                                |

**The `book` member is required when `rung` is `book` and ignored otherwise** — and so is `turns`. **`book.budget` is required, with all four members and no default**: a missing budget would re-arm the free send. It is the phone's running budget; the Mac holds nothing between requests, so it prices and gates against exactly this. **`book.at` is the reader's place frozen at the first send of the stretch**: the phone sends the same `href` and `fraction` unchanged on every follow-up, because the Mac builds the block's "reader is at …" line from `book.at` — never from the top-level `fraction`, which follows the reader — and the system message must stay byte-identical across a stretch for the provider's cache to hold. An absent, `null` or `{}` `book.at` means both members are `null`. `book.at.href` is the spine document as the chapters route's `href` names it; a `#fragment` is stripped before the lookup, and no match means the reader's chapter is unknown. On the book rung `section.text` is not sent: the chapters carry the text.

**"Characters" in this table means UTF-16 code units** — the length JavaScript reports for a string, which is what the Mac measures every cap and every offset in. A client that counts grapheme clusters or Unicode scalars will disagree with the Mac on any text containing an emoji or a character outside the Basic Multilingual Plane (Swift: `string.utf16.count`). Cut text at a scalar boundary, never between the halves of a surrogate pair.

Members the Mac does not know are ignored, and so are events the phone does not know. That is how this route grows without a version bump.

**The stream.** Each event is an `event:` line and a one-line JSON `data:` line, in this order, then a blank line. The body of a request is at most **1,048,576 bytes**; a larger one is a 400. **The body has a clock too, and it is a total one:** the same **~10 s** `PUT /api/books/{id}/reading` waits for a report, and deliberately _not_ the upload's 30 s stall clock, which starts over on every chunk. `readJsonBody` sets this timer once, when the route runs, and never resets it — bytes arriving buy no more time — so a phone that sends the full 200,000-character section text — up to 800,000 bytes of UTF-8 before its JSON escaping, which is what the 1,048,576-byte cap beside it is sized for — is answered **400 `bad request`** at the ten-second mark, on a link that cannot move that much that fast (the cap itself is ~100 KiB/s over the same ten seconds). That is the same refusal a malformed body gets, and nothing in it tells the two apart. Send the body in one burst, or send a shorter section: on a slow tailnet this clock trips before the model is ever asked.

| Event        | Sent               | Meaning                                                                                                                                  |
| ------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `disclosure` | first, always      | What leaves the Mac for the model, and where. `text` is the Mac's own disclosure line — show it verbatim.                                |
| `gate`       | book rung only     | Right after `disclosure`, on every book-rung request: whether the send may go, and the budget after admission.                           |
| `verdict`    | `probe` only       | `strong`, `weak` or `unknown`. The model's raw reply is **never** sent.                                                                  |
| `delta`      | `ask` only         | The next piece of the answer, in order.                                                                                                  |
| `done`       | last, exactly once | `stop`, `length` (the model cut itself off), `timeout` (no token for 120 s) or, on the book rung, `gated` — never `canceled`; see below. |
| `error`      | instead of `done`  | The stream began and then failed; `message` is a sentence ("Nothing is listening at …", "the endpoint rejected the key").                |

```json payload=ask-disclosure
{
  "text": "Sends: title, author, section “Chapter 4”, position (42%), your question → http://localhost:11434/v1 · llama3.2",
  "members": ["title", "author", "section", "position", "question"],
  "rung": "pointer",
  "windowed": false,
  "truncated": [],
  "endpoint": { "host": "localhost:11434", "isLocal": true },
  "model": "llama3.2"
}
```

| Field       | Meaning                                                                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`      | The Mac's own disclosure line, verbatim — `describeEgress()`'s string, from `shared/ask/ask-context.ts`. Show it; do not compose it.                                                        |
| `members`   | What left the Mac for the model, in the order the disclosure line names it, in the request's own vocabulary — `title`, `author`, `section`, `position`, `question`, `highlight`, `passage`. |
| `rung`      | `pointer` or `passage` — the rung the request went out at, after `mode` and the defaults decided it.                                                                                        |
| `windowed`  | `true` when the passage sent is a **window** around the reader's position rather than the head of the section; `false` at the pointer rung and for a section short enough to go whole.      |
| `truncated` | The members the **Mac** cut at its own cap: `highlight` or `passage`, and nothing else. `[]` when nothing was cut.                                                                          |
| `endpoint`  | `{ host, isLocal }` — the same two values the health payload's `ai` member carries, so a client can say _remote — `<host>` receives this_ before it sends.                                  |
| `model`     | The model that would be asked, or `null` when none resolved.                                                                                                                                |

**Two vocabularies this document names nowhere else.** `members` is over the request's own member names: the pointer the Mac assembled (`title`, `author`, `section`, `position`), what a question added (`question`, `highlight`) and what the passage rung added (`passage`) — so `highlight` and `passage` are the two that mean something other than a field of the request body, which calls them `selection` and `section.text`. `truncated` is over two of those same names, `highlight` and `passage`, and nothing else: they are the two whose text the Mac cuts at `PASSAGE_CHAR_CAP`. **It is not the request's `section.truncated`** — that boolean is the phone saying _it_ cut the section text it sent, while this array is the Mac saying it cut a member it was about to send. Same word, opposite direction: a client that decodes one into the other reports the wrong cut.

**The window's own numbers**, since a client comparing what it sent with what the Mac sent on will look for them: `PASSAGE_CHAR_CAP = 6000` is the cap on any one block of book text, and `PASSAGE_LEAD_CHARS = 1000` is how much of the section is kept behind the reader's position when a window is cut. Both live in `shared/ask/ask-context.ts`, the file that builds this payload and renders `text`, and the golden above is their output in the plain case: a section at or under the cap goes whole (`windowed: false`, `truncated: []`), a longer one is windowed around `section.offset` — or around the highlight, when there is no offset — and a member that had to be cut is named in `truncated`.

```json payload=ask-verdict
{ "value": "weak" }
```

```json payload=ask-delta
{ "text": "That passage is" }
```

```json payload=ask-done
{ "reason": "stop" }
```

```json payload=ask-error
{
  "message": "Nothing is listening at http://localhost:11434/v1 — is your local model server running?"
}
```

**The book rung** (`rung: "book"`). The phone sends the chapters the reader chose — keys from `GET /api/books/{id}/ask/chapters` — and the Mac reads the book itself, sends those chapters whole in the system message, and gates the send against the phone's budget. The order on the book rung is **`disclosure`, then `gate`, then either `delta`… and `done`, or `done` alone**, and a streamed ask can end in an `error` in place of its `done`: `done` alone is `gated` (the gate was not `send`, so no model was called) or `stop` (a `preview`, which is never a send). **A gate other than `send` calls no model, and neither does a `preview`.** A `gate` and a `done` that is `gated` exist on the book rung only; the other rungs' streams are unchanged.

```json payload=ask-gate
{
  "kind": "approve",
  "budget": { "spent": 0, "budget": 0, "estimated": false, "freeSendUsed": false },
  "firstUsd": 0.31,
  "perFollowUpUsd": 0.04,
  "suggestedBudget": 0.5,
  "minimumBudget": 0.31
}
```

| Field             | Meaning                                                                                                                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`            | `send` (the Mac goes on to call the model), `approve` (the estimate is over the reader's threshold and no budget covers it: ask the reader), `too-large` (the selection does not fit the model's context window) or `no-figures` (the model's window or price is unknown). |
| `budget`          | The phone's `book.budget` **after** the Mac applied `approvedBudgetUsd` and admitted the send — always present. See the adoption rule below.                                                                                                                               |
| `firstUsd`        | `approve` only. What this send is quoted at, in dollars.                                                                                                                                                                                                                   |
| `perFollowUpUsd`  | `approve` only. What each follow-up on the same chapters is quoted at.                                                                                                                                                                                                     |
| `suggestedBudget` | `approve` only. A budget to offer the reader, rounded up to a quarter dollar.                                                                                                                                                                                              |
| `minimumBudget`   | `approve` only. The least budget that would clear this send: a smaller one would ask again for the same send.                                                                                                                                                              |
| `overBy`          | `too-large` only. How many tokens the request is over the model's context window, once room for an answer is counted. `no-figures` carries no `overBy`: it is the other way a request cannot be priced.                                                                    |

A `send` gate and a `no-figures` gate carry `kind` and `budget` and nothing else.

**`gate.budget` is the phone's to adopt — from `ask` mode only.** The Mac holds nothing between requests, and admitting a send can change the budget: the first priced send that goes without asking — its estimate is within the threshold while no budget is set — **arms the free send** (`budget` becomes the threshold and `freeSendUsed` becomes `true`). A phone that kept its own copy would re-arm unasked spending on its next request. So in `mode: "ask"` the phone replaces its budget with `gate.budget`, and only then charges the stream's cost on top (below). **In a `preview` the `gate.budget` is information only**: a preview is not a send, so the phone does not adopt it.

```json payload=ask-disclosure-book
{
  "text": "Sends: title, author, section “Chapter 4”, position (42%), your question, 2 chapters (~18k tokens) → https://openrouter.ai/api/v1 · openai/gpt-4o",
  "members": ["title", "author", "section", "position", "question", "book"],
  "rung": "book",
  "windowed": false,
  "truncated": [],
  "endpoint": { "host": "openrouter.ai", "isLocal": false },
  "model": "openai/gpt-4o",
  "book": { "chapters": 2, "tokens": 18400, "estimateUsd": 0.0473 }
}
```

`rung` is `book` and `members` gains `book`, in the request's own vocabulary. **`disclosure.book`** is on the book rung only:

| Field         | Meaning                                                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chapters`    | How many chapters the Mac is sending.                                                                                                                                                                                                                                    |
| `tokens`      | The selection's size in tokens, as the Mac's own picker counts it.                                                                                                                                                                                                       |
| `estimateUsd` | The gate's own quote for **this** send, in dollars: the stretch's first send when `turns` is empty, a follow-up otherwise. `0` when the model costs nothing (a local one); `null` when the model cannot be priced. The phone charges it when it stops the stream itself. |

```json payload=ask-done-book
{ "reason": "stop", "usage": { "costUsd": 0.0473, "estimated": false } }
```

**`done.usage`** is on the book rung only. A **streamed** `done` always carries it: `costUsd` is what the request cost, `estimated` is `true` when the provider reported no usage and the Mac priced the prompt and the streamed characters itself (about four characters a token). A request the provider never accepted reports `{ "costUsd": 0, "estimated": false }`. A `done` that is `gated`, and the `done` that ends a `preview`, carry **no `usage` member**: nothing was sent. **`error.usage`** on the book rung is `null` when the provider never accepted the request, and otherwise the same shape with `estimated: true`. The `error` event on the other rungs carries `message` alone.

**The phone charges each stream exactly once**, onto the budget it adopted from `gate.budget`, using the first of these that applies: `done.usage`; `error.usage` (an `error` whose `usage` is `null` charges nothing); otherwise, when the stream ended with neither — the phone stopped it, or the connection dropped — `disclosure.book.estimateUsd`. Never two of them for one stream, and nothing for a `gated` or `stop` that carries no `usage`. The phone has one book request in flight at a time, so the Mac reserves nothing against another.

**The book rung's size cap.** The chapters' text is sent whole, so the cap is the model's, not the passage rung's: **the model's context window × 4.4 characters**, from the figures the Mac resolves (an override, else its cached catalog — this route never fetches the catalog). It is checked as the call begins; a request past it is an **`error` event** (`usage: null`) after the 200, not a status. A model whose window is unknown never reaches this check: it ends `gate: no-figures` and `done: gated`. The passage and pointer rungs keep their own **200,000-character** section-text cap, unchanged.

**Heartbeat.** While the Mac waits on a silent model it writes a comment line, `: ping`, every 15 seconds, so a local model's cold first token does not trip the client's idle timer. A client ignores comment lines.

**Cancellation is a disconnect.** Closing the connection aborts the upstream request; nothing more is sent. A new question cancels the previous one the same way. **`canceled` is settled by the service and never travels:** it is one of `AskDoneReason`'s four values — what the desktop panel settles at when its reader closes it — and this route drops it, because a client that hung up is not reading. A `done` whose `reason` is `canceled` cannot arrive, so do not plan for one.

**Refusals come before the stream.** `400 bad request` (a body this route cannot make sense of: one past its cap, one that did not finish arriving inside the ten-second clock above, a section text past its cap, or an `ask` with no question), `401`, `404` for an unknown book, **`503 ai unavailable`** (the Mac has no model; the body carries a `reason`), and `503 busy` + `Retry-After: 1` when two asks are already in flight. **The book rung adds**: `400 bad request` for a `rung: "book"` with no `book`, a `book.chapters` that is empty, over 10,000 entries, or holds a key over 32 characters, a `book.budget` that is missing or lacks any of its four members, a negative or non-finite `spent`/`budget`, an `approvedBudgetUsd` outside 0–10,000, a `book.at` outside its bounds, a malformed `turns` or `turns` past 200,000 characters, `mode: "probe"`, and a chapter key the book does not hold (answered after the read); `503 library offline` + `Retry-After: 5` when the library share is not mounted (the Mac reads the book from it); and `404 no text` when the book has no text to send (a PDF whose reflow has not been produced — the route never starts one). The order is: body (400), unknown book (404), `ai unavailable` (503), library offline (503), the read (`404 no text`, or a 500 if the read itself fails), the chapter keys (400), `busy` (503), then the 200. **A phone that hangs up during a slow first read takes no slot and calls no model.** After the first byte a failure is an `error` event, because no status is left to change. The route is **POST-only**: a `GET` or `HEAD` of its path answers the uniform 404.

## Resumable downloads

`GET /api/books/{id}/file` accepts **one** range, and the reason is a measurement rather than a preference: on 2026-09-22 the largest EPUB on this library's share measured **554,110,279 bytes (528 MiB)** and reads whole in **25.64 s** (~20.6 MiB/s, almost no CPU). Without ranges a dropped transfer restarts from zero — and the books that most need resuming are the ones worst to restart.

| Request                  | Answer                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| no `Range`               | **200**, the whole file.                                                                                                                       |
| `Range: bytes=1000-`     | **206**, the file's **tail from offset 1000** to its last byte, with `Content-Range: bytes 1000-<total-1>/<total>` and `Accept-Ranges: bytes`. |
| `Range: bytes=1000-1999` | **206**, those bytes, `Content-Range: bytes 1000-1999/<total>`. A closed end past the file's length is clamped to the last byte.               |
| `Range: bytes=<total>-`  | **416**, with `Content-Range: bytes */<total>` so the client learns the real length, and `Accept-Ranges: bytes`.                               |

**The accepted grammar is exactly `bytes=N-` and `bytes=N-M`.** A suffix range (`bytes=-500`), a multi-range (`bytes=0-1,5-6`), another unit and a non-numeric bound all answer **416** rather than being ignored. HTTP permits a server to ignore a `Range` it does not understand and answer the whole entity; this route deliberately does not, because "the whole entity" here can be half a gigabyte over a tailnet, and answering it in full to a client that asked for its tail is the exact failure this route exists to prevent — the client would take minutes to discover it had restarted. **A client resumes by sending `Range: bytes=<bytes-it-already-has>-`**, keeping the partial file, and treating a 416 as "the file changed; start again". **A 0-byte file** — what a half-failed write leaves — is `200` with `Content-Length: 0` when no `Range` is asked for, and **416** with `Content-Range: bytes */0` when one is: `bytes=<total>-` is unsatisfiable at every offset, and an empty 200 to a client that asked for a tail would read as a finished download.

## Concurrent byte transfers are capped at 2

Both byte routes share a budget of **two transfers in flight**, covers included, and the overflow answers **503** with `{"error":"busy"}` and `Retry-After: 1` (seconds) rather than queueing.

Why: the process's file I/O shares a four-slot threadpool with the app's own cover loads, catalog writes and metadata hydration reads, and a transfer is a _long-held_ slot rather than a burst — the largest book takes 25.6 s. A phone that fanned out 60 cover fetches would take the pool away from the app it is reading from, which is the exposure `tasks.md` records for a stalled SMB mount. Two is chosen to leave the app slots to work with.

**A transfer that goes quiet for 60 s is dropped** (2026-12-22). The clock restarts on any progress, so a slow download is never cut off; one that stops moving, such as a phone asleep mid-download, has its connection closed and its slot returned. The client sees a body that ends early and **resumes with a `Range` request**. If it is the share that stopped answering rather than the client, the connection is still closed at 60 s, but the read underneath cannot be canceled, so that slot returns only when the kernel gives up on the I/O (minutes, on a dropped SMB mount). Two is therefore still the most requests this server will have stuck on the share at once.

The client's consequence, stated so a grid does not feel mysterious: a `cover_full.jpg` is ~79 KB and reads in **0.05 s** when the share is healthy, so a cover grid is **latency-bound**, not bandwidth-bound — fetching a 60-cover page two at a time is ~30 sequential round trips (~1.5 s per screen), while a fan-out of 60 gets 58 immediate 503s. **Pipeline the covers two at a time and treat 503 as retryable**, honoring `Retry-After`. The library, facets, detail and health routes are **not** behind this budget: they answer from SQLite and never wait for a transfer.

## Failure semantics

The server is never a dependency of the app, and the client should expect all of these as ordinary answers rather than as errors to surface loudly.

| Situation                                                 | Answer                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The share is not mounted (`library: "offline"`)           | `/api/library`, `/api/library/facets`, `/api/shelves` and `/api/books/{id}` still answer **200** from the cache. Both byte routes answer **503** with `Retry-After: 5`, and so does `POST /api/books` — which refuses **before it accepts a byte** of the body. The app re-checks the share on its own reconnect backoff, whose first step is 5 s. |
| No library configured                                     | The same 503 on the byte routes and on the upload; the cache routes answer 200 with whatever they hold.                                                                                                                                                                                                                                            |
| A shelf-scoped read for an unknown shelf                  | **404** — the uniform refusal, answered from the cache whether the share is mounted or not.                                                                                                                                                                                                                                                        |
| A position move on a shelf that is not a queue            | **400** `bad request` — the request is well formed and the shelf exists, but a manual shelf has no order to set (reading queue D6).                                                                                                                                                                                                                |
| A position move for a book that is not on the queue       | **404** — the uniform refusal. The route checks membership before it writes, because the shelf service deliberately ignores a book the shelf does not hold.                                                                                                                                                                                        |
| A shelf write while the share is not mounted              | **503** `library offline` with `Retry-After: 5` — refused before anything is written, like every shelf mutation (D3's `assertOnline`).                                                                                                                                                                                                             |
| `shelves.json` cannot be read                             | The shelf writes answer **500** with the reason in the Mac's log; the file is never overwritten and the cache keeps the last good view (D3).                                                                                                                                                                                                       |
| A reflow pass is running or has been refused              | 202 while running, 422 with the reason for 60 s after a pipeline refusal (a pass that could not run, or timed out, is 500 and not remembered; see format=reflow)                                                                                                                                                                                   |
| A book's bytes are gone, a cover is gone                  | **404** — the same answer as an unknown book, so a client cannot map what this machine holds.                                                                                                                                                                                                                                                      |
| Too many transfers in flight                              | **503** with `Retry-After: 1` and `{"error":"busy"}`. An upload contends for the same budget and is answered the same way — it takes a slot while its body is read.                                                                                                                                                                                |
| The share drops mid-transfer                              | The read fails: the connection is closed after the status has already been sent, and the client resumes with a `Range` request. If the read _stalls_ instead — a mount that stops answering without failing — the connection is closed after 60 s without progress, and new transfers still start while fewer than two are stuck.                  |
| An upload's body past the cap, or one that stops arriving | **413** (`content too large`) for a body past 1 GiB — answered **at the breach, while the client is still sending**, so a client must read the response rather than assume a reset. **400** for a body that stops arriving for 30 s, or is empty. Nothing is kept, and no import is attempted.                                                     |
| A handler fails                                           | **500** with `{"error":"internal"}`. The server keeps serving.                                                                                                                                                                                                                                                                                     |

## Errors

Every refusal is JSON with one member:

```json payload=error
{
  "error": "not found"
}
```

| Status | `error`                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `bad request`           | The request this route received cannot be made sense of: a malformed `limit`/`offset`/`minRating`, an unknown `sort`/`dir`, an unknown `formats`/`readStatus` value, an empty `shelf`, a `sort=shelf_added` or `sort=shelf_position` with no `shelf` to order by, no `format`, a `size` that is neither `thumb` nor `full`, or a progress report whose body this route cannot read; or, on the place route, a body that is not `{"to":"top"}` or `{"to":"bottom"}`, or a shelf that is not a queue; or, on the upload, no `format`, a `format` this API does not store, no `filename`, a `filename` with no usable stem, an empty body, or a body that stopped arriving |
| 401    | `unauthorized`          | No credential, or the wrong one. Carries `WWW-Authenticate: Bearer`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 404    | `not found`             | An unknown path, a known path behind a method it does not answer (including any method but `POST` on `/api/books`, any method but `PUT` or `DELETE` on `/api/shelves/{id}/books/{bookId}`, and any method but `PUT` on `…/books/{bookId}/position`), an unknown shelf, an unknown book (including an unknown book id on the reading route), a book that is not on the queue a place move names, an unknown format, a format the book does not hold, a cover the book does not have, or a file that is gone.                                                                                                                                                             |
| 404    | `no text`               | `GET /api/books/{id}/ask/chapters`, and `POST /api/ai/ask` on the book rung: the book exists but has no text to list — a PDF whose reflow has not been produced (the route never starts one), or a file the sidecar cannot read. The one 404 that carries a reason; every other is the uniform `not found`.                                                                                                                                                                                                                                                                                                                                                             |
| 413    | `content too large`     | An upload's body past the 1 GiB it may carry. Answered **at the breach, while the client is still sending**, and the client must read the response rather than assume a reset — see `POST /api/books`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 416    | `range not satisfiable` | A `Range` this file cannot satisfy — including a malformed one. Carries `Content-Range: bytes */<length>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 422    | `cannot reflow`         | The PDF could not be laid out as an EPUB (`format=reflow`). The only refusal with a second member, `reason` — one sentence saying why. Only a pipeline refusal is remembered for 60 s; a pass that could not run is a 500, not this.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 500    | `internal`              | A handler failed — including a shelf write against a `shelves.json` that cannot be read, which is refused rather than overwritten, with the reason in the Mac's log. The server keeps serving.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 503    | `busy`                  | Too many byte transfers in flight. Carries `Retry-After: 1`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 503    | `ai unavailable`        | `POST /api/ai/ask` only: the Mac has no model configured. The only refusal besides 422 with a second member, `reason` — the Mac's own sentence. Carries no `Retry-After`: only the owner at the Mac can fix it.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 503    | `library offline`       | The library share is not mounted, so there are no bytes to serve. Carries `Retry-After: 5`. `POST /api/ai/ask` on the book rung answers it too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Not in this version

`PUT /api/books/{id}/reading` **is** in this version (above), and **corrected 2026-09-23: it is no longer the only write.** This paragraph used to read that the progress report was _the one write this API grows_ and that nothing else writes. `POST /api/books` — a phone sending a book back to the library (`docs/superpowers/specs/2026-09-23-phone-upload-design.md`) — is a second one, and it is a **create** rather than an edit: there is no row to lock and no override to mark, which is why it did not have to disturb anything else in the contract. Everything the old sentence named is still absent by decision: metadata edits, read-status marks, deletions and device sends, and a v1 client needs none of them. **Shelf create, rename and delete are still not on the wire, and are not planned** — the phone browses shelves and toggles membership (bookshelves D10/D11), and the one shelf write beyond membership is a book's **place in a queue** (`PUT …/books/{bookId}/position`, above), which sets that order rather than the shelf's existence; smart shelves do not exist yet, and the file format's `kind` is where a later build would put them.

## What is deliberately not on the wire

The payloads above are an explicit field list, not a projection of the database row. Three things a row holds are omitted on purpose, and a client must not expect them later:

- **`nasPath`** — the library's internal layout. The client asks for a book's file by id and format, never by path.
- **`sortTitle` / `authorSort`** — the derived sort keys. Sorting happens server-side, on the same keys the app sorts by, so a second copy on the wire could only disagree with it.
- **The Mac's reading position (an EPUB CFI)** — a coordinate no other engine can consume. `reading.percent` is the member that travels; a book the phone has moved and the Mac opens for the first time resumes at the fraction it reports. The report's **body** carries no position either: `PUT /api/books/{id}/reading` takes a fraction, and a `position` member sent anyway is ignored.

## Checking a live server with `scripts/api-smoke.sh`

The script is the contract's executable half: it runs against a **live app on an isolated profile**, reads the token and the port from that profile's own database, and prints one `PASS`/`FAIL` line per route. **It will not read the real profile by accident:** with no `--profile`/`MUSAEUM_USER_DATA` and no `--token`/`MUSAEUM_API_TOKEN` it stops and says which one to pass, rather than defaulting to the app's own database.

It exercises the read surface, and **every write the API has**: since slice 1c it reports a fraction to one book and reads it back; since slice 2 it **uploads a book** — a synthetic EPUB the script builds itself — and reads it back off the detail route by the id the `201` named; since slice 5 it scopes a library page and the facets by a shelf the profile already holds, checks the shelf 404s and 400s, and — when a shelf exists — borrows the book it just uploaded to **add and remove shelf membership**, reading the book back off the detail route and restoring the shelf before the run ends; and since the reading queue's wire it moves a book **inside a queue** — `{"to":"top"}` read back off the queue's first page, `{"to":"bottom"}` off its last, the membership removed afterwards so the queue's order and membership end exactly as they began, and a **404** for a move on the book that has just left it. A profile with **no queue** skips that pair and checks the **400** on a manual shelf instead, which is the same route's other refusal. Two of those changes last (the upload, which **adds a book** named from the run's own clock so no run collides with another, and the report it writes); the membership and place pairs are transient and put back what they took. It is why the script belongs on a scratch profile and refuses to guess at one. **It still never sends a `position` in a reading report**, and it also checks that a report dated in the past is refused. **Since slice 2 of the phone-ask workstream it also exercises `POST /api/ai/ask`** — with a `preview`, which the Mac assembles and discloses and answers without calling a model at all — so both of the streaming route's branches are reachable on this machine: the `503 ai unavailable` with its `reason` on a profile with no model, and the event stream itself on one with an endpoint. **Since slice 3b of the phone book rung it also previews the book rung** — on the run's own upload, with its one chapter `s0` and an empty budget, when a model is set — checking the stream opens `disclosure` (at `rung: "book"`, one chapter) then `gate` and ends in `done`, and that a book-rung body with no `budget` is a 400.

```bash
# an app already running on an isolated profile (see .claude/skills/verify/SKILL.md)
MUSAEUM_USER_DATA="$SCRATCH/profile" bash scripts/api-smoke.sh

# against a specific server instead of reading the profile's config
bash scripts/api-smoke.sh --base http://100.64.0.1:8788 --token "$(sqlite3 ... )"
```

It needs `curl`, `jq` and `sqlite3`, exits non-zero if any route fails, and takes `--profile`, `--base` and `--token` (environment equivalents: `MUSAEUM_USER_DATA`, `MUSAEUM_API_BASE`, `MUSAEUM_API_TOKEN`). It checks, per route: the unauthenticated 401 with `WWW-Authenticate`, the authenticated 200 and payload shape, a page walk that repeats no book id, a search that returns the same ids as the unfiltered walk's subset, the facets payload, a book detail, a cover that is an image, a file whose `Content-Length` matches the bytes received, a `Range` request that answers 206 with a `Content-Range` and the right number of bytes, a 404 for an unknown book, a 400 for a bad `size`, a `HEAD /api/health` that answers 200 with no body, a `PUT …/reading` whose percent reads back off the detail route, a stale report that comes back `applied: false`, the shelf list and a `HEAD` on it, a library page and its facets scoped to a shelf (the scoped total against that shelf's own `count`), the 404s for an unknown shelf and an unknown path, the 400s for a present-but-empty `shelf` and for `sort=shelf_added` without one, and — when a shelf exists — the membership `PUT`/`DELETE` pair, each read back off the detail route, and — when the profile holds a queue — the place move's two ends and its `404` for a book that has left the queue, and the phone-ask slice's own checks besides: the `ai` member of the health payload (a boolean, and exactly its five documented members — so never a key, under any name), a `preview` of the ask route — the `503 ai unavailable` and its `reason` with no model set, or the 200 stream's opening `disclosure` and closing `done` with one — an unknown `mode` answered 400, and a `GET` of the ask path answered 404.
