# Musaeum — Architecture

> Moved verbatim from `CLAUDE.md` (2026-09-15 doc split). `CLAUDE.md` carries
> the one-line index; this file carries the payload. Heading levels were
> promoted (`###` → `##`) and a handful of cross-references repointed —
> nothing else changed.

**Read before:** changing process structure, the directory layout, path aliases, or anything that moves across the main/renderer/sidecar boundary.

---

## Stack

| Layer             | Technology                       |
| ----------------- | -------------------------------- |
| Shell             | Electron 45                      |
| UI                | React + TypeScript               |
| Styling           | Tailwind CSS                     |
| State             | Zustand                          |
| Main Process      | Node.js (Electron)               |
| Local Database    | SQLite via better-sqlite3        |
| Metadata/Convert  | Python 3.11+ sidecar             |
| Format Conversion | In-house AZW3 writer (sidecar)   |
| IPC               | Electron contextBridge + ipcMain |

---

## Process Model

```
Electron Main Process (Node.js)
├── IPC handlers (all file, DB, device, NAS operations)
├── SMB mount manager + health check (30s interval)
├── File watcher (chokidar) on /imports/
├── USB device detection (Kindle, Kobo)
├── SQLite cache manager (better-sqlite3)
├── Transfer queue manager
├── REST API listener (tailnet; the phone) and OPDS listener (tailnet; the Boox) — both off by default
└── Python sidecar process manager

Electron Renderer Process (React)
├── Library views (Grid, List, Detail)
├── Search + filter sidebar
├── Metadata conflict resolution UI
├── Device panel
└── Migration wizard

Python Sidecar (spawned by main process)
├── EPUB internal metadata extractor
├── Calibre metadata.db reader (migration only)
├── Metadata fetchers (Google Books, OpenLibrary)
├── Cover image scorer + downloader
├── Goodreads series scraper
├── Calibre migration orchestrator
└── AZW3 conversion (in-house writer)
```

**The second listener.** `electron/main/api/opds.ts` is an OPDS 1.2 catalog (Atom/XML, `/opds`, `/opds/new`, `/opds/all`, `/opds/search`, the browse tree `/opds/unread`, `/opds/authors`, `/opds/series`, `/opds/titles` (each a letters feed, with a count in every entry's title because KOReader shows nothing else) with `/opds/unread/{letter}`, `/opds/titles/{letter}`, `/opds/by-author/{name}` and `/opds/by-series/{name}` beneath them, plus cover and book byte routes) on its own flag, port (default 8789) and token, authenticated by HTTP Basic with the fixed username `musaeum`. It is the same shape as the REST listener, a thin `node:http` socket over services, and shares its bind rule (`services/api/bind.ts`: loopback or tailnet, never LAN), its constant-time compare and `services/book-bytes.ts`'s containment, but not its lifecycle code: that is a deliberate parallel, because `api/rest.ts` is large and its tests forbid binding the real tailnet. Pages and search go through `db.getBooksPage` / `db.searchBooksPage`, the feed's XML through `services/opds/feed.ts`. Rules: `docs/invariants/settings-and-editing.md` → _The OPDS keys_; design: `docs/superpowers/specs/2026-09-19-opds-catalog-design.md`.

---

## Directory Structure (as built)

```
Musaeum/
├── CLAUDE.md / README.md / tasks.md / CHANGELOG.md / requirements.md
├── docs/
│   ├── architecture.md           # process model, layout, perf targets
│   ├── data-contracts.md         # metadata.json, SQLite, sidecar RPC, preload API
│   ├── rest-api.md               # THE REST contract: routes, payloads, statuses, methods
│   ├── roadmap-history.md        # the shipped record, moved out of tasks.md (2026-10-06)
│   ├── invariants/               # one file per subsystem — rules + reasoning
│   └── superpowers/              # specs/ and plans/, one per feature
├── package.json / tsconfig*.json / electron.vite.config.ts
├── electron-builder.yml          # DMG packaging (see invariants/packaging-and-python.md)
├── postcss.config.js / eslint.config.mjs   (Tailwind 4: the palette's `@theme` is in src/index.css)
├── vitest.config.ts              # main-process test config (@shared, @ask, electron aliases)
├── test/                         # shared vitest fixtures only: helpers/, the
│                                 # electron mock and fixtures/theme/ (the two
│                                 # .itermcolors provider fixtures); tests are
│                                 # colocated *.test.ts
├── index.html                    # renderer entry (CSP: self + musaeum: + blob:)
├── vendor/foliate-js/            # VENDORED reader engine — never edited; see
│                                 # its VENDORED.md (the npm package is a
│                                 # stale third-party republish)
├── helpers/musaeum-layout/       # the PDF reflow's Swift helper (spec D4R): Vision's
│                                 # regions and reading order, one JSON line per page.
│                                 # Built by scripts/build-layout-helper.sh into
│                                 # helpers/bin/ (gitignored), and shipped in the
│                                 # packaged app by electron-builder.yml's
│                                 # extraResources entry (149 KB). A wrong `to:`
│                                 # makes every book answer no_layout with no code
│                                 # defect to find.
├── scripts/
│   ├── api-smoke.sh              # every REST route against a live app: PASS/FAIL per check
│   ├── dev-app-branding.mjs      # postinstall: name + icon the dev Electron bundle
│   ├── make-icons.mjs            # build/icon.png → build/icon.icns (npm run icons)
│   ├── pdf-reflow-probe.py       # the reflow CLI: one book → EPUB, --gate-only DIR for
│   │                             # existing artifacts, --production for the production
│   │                             # pass over the corpus (slice 2's own bar)
│   └── build-layout-helper.sh    # xcrun swiftc → helpers/bin/musaeum-layout (Xcode toolchain)
│
├── electron/
│   ├── main/
│   │   ├── index.ts              # app lifecycle, window, musaeum:// protocol
│   │   ├── env.d.ts              # *.sql?raw / *.yaml?raw module declarations
│   │   ├── api/
│   │   │   ├── rest.ts           # the JSON API's node:http socket (thin) — off unless rest_api_enabled
│   │   │   └── opds.ts           # the OPDS 1.2 catalog's node:http socket — off unless opds_enabled
│   │   ├── ipc/
│   │   │   ├── handle.ts         # IPCResult wrapper — all handlers use this
│   │   │   ├── library.ts        # book CRUD + import handlers
│   │   │   ├── shelves.ts        # thin wrappers over services/shelves.ts
│   │   │   ├── metadata.ts       # conflict queue, resolve, rehydrate
│   │   │   ├── device.ts         # devices, transfers, Apple Books
│   │   │   ├── nas.ts            # status, reconnect, choose library root
│   │   │   ├── settings.ts       # get/save app_config, executable pickers
│   │   │   ├── reader.ts         # saveProgress (tiered reading-state write)
│   │   │   ├── theme.ts          # theme get/set (thin over services/theme/store)
│   │   │   └── migration.ts      # scan, start, progress, cutover
│   │   ├── services/             # ALL business logic lives here
│   │   │   ├── events.ts         # broadcast to the renderer + main's own subscribers
│   │   │   │                     # (the window background and nativeTheme follow
│   │   │   │                     # themeChanged through this one signal)
│   │   │   ├── db.ts             # connection, migrations, queries, config
│   │   │   ├── nas-manager.ts    # mount detection, backoff reconnect
│   │   │   ├── file-watcher.ts   # chokidar on {root}/imports/
│   │   │   ├── importer.ts       # import pipeline + metadata.json writer
│   │   │   ├── device-manager.ts # /Volumes polling, Kindle and Kobo detection
│   │   │   ├── device-kind.ts    # per-kind facts: book folder, display name
│   │   │   ├── transfer-queue.ts # serial queue, conversion, copy progress
│   │   │   ├── sidecar.ts        # python spawn, JSON-RPC, notifications
│   │   │   ├── python-env.ts     # interpreter resolution + first-run venv bootstrap
│   │   │   ├── migration.ts      # migration orchestration (node side)
│   │   │   ├── catalog.ts        # catalog.json read/write/upsert + rebuild walk
│   │   │   ├── library-sync.ts   # catalog ⇄ SQLite cache (adopt, refresh, rebuild)
│   │   │   ├── shelves.ts        # every shelf write: one queue, file then cache
│   │   │   ├── shelves-file.ts   # shelves.json parse (strict) + atomic write
│   │   │   ├── settings.ts       # app_config reads/writes + validation
│   │   │   ├── menu.ts           # native application menu (⌘, ⌘1 ⌘2)
│   │   │   ├── api/              # the REST surface's logic, none of it in the socket
│   │   │   │   ├── auth.ts       #   bearer check + the rejection record
│   │   │   │   ├── bind.ts       #   where the API may listen (tailnet, or named exactly)
│   │   │   │   └── shape.ts      #   THE wire's payloads — pure, one place (D10)
│   │   │   ├── opds/             # the OPDS catalog's pure halves
│   │   │   │   ├── feed.ts       #   Atom builders, OPDS_PAGE_SIZE
│   │   │   │   ├── browse.ts     #   the browse tree's route matcher and feed server
│   │   │   │   └── basic-auth.ts #   the Basic credential check
│   │   │   ├── initials.ts       # A–Z / # bucket helper for the OPDS browse tree
│   │   │   ├── book-bytes.ts     # book + cover path resolution, containment, byte ranges
│   │   │   ├── reading-state.ts  # tiered position writes + quit flush
│   │   │   ├── quit.ts           # before-quit handshake (flush, then teardown)
│   │   │   ├── apple-books.ts    # open -a Books
│   │   │   └── theme/            # theming (palette only, never layout)
│   │   │       ├── index.ts      #   loader + barrel; THEME_ENGINE_VERSION
│   │   │       ├── color.ts      #   color math — sRGB/Oklab, contrast, mixes
│   │   │       ├── derive.ts     #   palette → derived tokens, floors enforced
│   │   │       ├── store.ts      #   the app_config keys: read+validate, write in one
│   │   │       │                 #   transaction, the inlined built-in registry,
│   │   │       │                 #   the imported library + its resolve ladder
│   │   │       │                 #   (store.test.ts holds its pins)
│   │   │       ├── importer.ts   #   a provider file → the library row: read, parse,
│   │   │       │                 #   derive, validate, upsert; the drop-box scan
│   │   │       ├── parse/        #   base16.ts + itermcolors.ts (hand-rolled,
│   │   │       │                 #   no new dependency)
│   │   │       └── builtin/      #   vendored scheme corpus — see its VENDORED.md
│   │   └── schema/migrations/
│   │       ├── 001_initial.sql   # includes FTS5 sync triggers + indices
│   │       ├── 002_sort_keys.sql # backfills sort_title / author_sort
│   │       ├── 003_reading_state.sql # reading_position/percent/updated_at
│   │       ├── 004_device_file_identity.sql
│   │       ├── 005_device_history_outlives_book.sql
│   │       ├── 006_shelves.sql
│   │       └── 007_owned_fields.sql  # books.owned_fields (the user's claims); the seed from app_config is a db.ts step beside the migration, not in the .sql
│   └── preload/
│       └── index.ts              # window.Musaeum contextBridge surface
│
├── src/                          # Renderer (React)
│   ├── main.tsx / App.tsx / index.css
│   ├── components/
│   │   ├── layout/               # Sidebar, Toolbar, StatusBar, ShelfList (the shelf
│   │   │                         # section + its rename field and delete confirm)
│   │   ├── library/              # GridView, ListView, BookCard, BookDetail, ImportOverlay,
│   │   │                         # ShelfPicker (Add to Shelf…), ShelfRemoveDialog
│   │   ├── metadata/             # ConflictQueue, ConflictResolver
│   │   ├── device/               # DevicePanel, TransferQueue
│   │   ├── migration/            # MigrationWizard
│   │   ├── settings/             # SettingsModal, AppearanceSection (the theme
│   │   │                         # picker: rows, drop zone, the themes folder)
│   │   ├── reader/               # ReaderView, ReaderEngine, ReaderToc, ReaderSearch,
│   │   │                         # ReaderAsk, ReaderPrefsPopover
│   │   └── shared/               # FilterSidebar, SearchBar, NASStatusBanner, Toasts,
│   │                             # icons
│   ├── stores/                   # library / shelves / device / nas / ui / reader / theme
│   │                             # zustand stores (shelves = the list + a revision)
│   ├── hooks/                    # useLibrary, useDevice, useNASStatus, useDragDrop,
│   │                             # useMenuCommands, useTheme
│   ├── lib/                      # renderer-side pure logic: selection, metadata-feedback,
│   │                             # metadata-refresh, notify, reader-search,
│   │                             # shelf-membership (the add/remove/Undo pair),
│   │                             # shelf-feedback (one failure sentence per session),
│   │                             # theme/ (css var apply path + the reader's
│   │                             # derived page palette and its injected stylesheet)
│   └── types/                    # SHARED contracts: book / device / metadata /
│                                 # settings / api (MusaeumAPI + IPCResult) /
│                                 # theme (IR + derived tokens) / window-chrome
│                                 # (the traffic lights' geometry and the strip
│                                 # height every titlebar row is built from) —
│                                 # imported by main and preload via @shared
│
├── shared/                       # cross-boundary pure modules, imported by
│   └── ask/                      # both the renderer and main via @ask:
│                                 # ask-context.ts (the prompt assembler and the
│                                 # disclosure line) and recall.ts (the probe's
│                                 # parser and scorer)
│
└── sidecar/                      # Python sidecar (venv at sidecar/.venv)
    ├── requirements.txt
    ├── requirements-dev.txt      # pytest, for `sidecar/tests/`
    ├── main.py                   # JSON-RPC over stdio, thread pool dispatch
    ├── extractors/               # epub_metadata.py, pdf_metadata.py, calibre_db.py
    ├── fetchers/                 # google_books.py, openlibrary.py, goodreads.py
    ├── pipeline/                 # hydration.py, conflict.py, cover.py, migrate.py,
    │                             # topup.py (Calibre PDF top-up)
    ├── conversion/               # converter.py (the convert_format RPC), azw3/ (the
    │                             # in-house EPUB → AZW3 writer)
    ├── reflow/                   # PDF → EPUB (spec C2): produce.py (the production pass
    │                             # behind `reflow_pdf` — the D9 stamp and its re-run
    │                             # triggers, one lock per artifact, temp-verify-rename,
    │                             # the D6 fallback, reflow_progress), chars.py (the
    │                             # pdfium characters), vision.py (the helper's stream),
    │                             # regions.py (Vision's order filled with the PDF's
    │                             # words), layout.py (roles, furniture, figures, plates),
    │                             # outline.py, epub.py, model.py, gate.py (the corpus
    │                             # gate's checks G1–G8)
    └── tests/                    # pytest — pdf_metadata, hydration_pdf, topup,
                                  # the reflow suite (test_reflow_*)
```

Path aliases: `@/*` → `src/*` (renderer), `@shared/*` → `src/types/*` (all three layers), `@ask/*` → `shared/ask/*` (the ask panel's pure prompt and recall modules — imported by the renderer and by the main process's REST relay), `@vendor/*` → `vendor/*` (renderer only — the reader engine). Configured in `electron.vite.config.ts`, both tsconfigs and `vitest.config.ts`.

---

## Performance Targets

| Metric                          | Target       |
| ------------------------------- | ------------ |
| Library load (7000 books)       | < 2 seconds  |
| Search response time            | < 100ms      |
| App cold start                  | < 3 seconds  |
| Metadata hydration per book     | < 5 seconds  |
| NAS reconnection detection      | < 5 seconds  |
| Format conversion (epub → mobi) | < 30 seconds |
| Memory footprint (typical use)  | < 500MB      |

Both library views are virtualized (see `docs/invariants/library-views.md`); measured against a synthetic 7000-book library at ~1000 DOM nodes, 32MB heap, 115ms `getBooks`, 18ms search.

---

## External Dependencies

- **Calibre** — **not a dependency.** Conversion is the sidecar's own EPUB → AZW3 writer (`sidecar/conversion/azw3/`), and nothing in the app runs a Calibre binary. A Calibre _library_ stays readable for the migration wizard, which opens its `metadata.db` as plain SQLite and needs no Calibre install.
- **Python 3.11+** — sidecar venv at `sidecar/.venv` (see `docs/getting-started.md`).
- Sidecar deps: `sidecar/requirements.txt` (isbnlib, requests, bs4, lxml, Pillow, pypdf, pypdfium2). Dev deps: `sidecar/requirements-dev.txt` (pytest).
- Node deps: see `package.json`.

---

## iOS Companion

**The client is real and lives in its own repository: `jasonoh/musaeum-ios`** (locally `../musaeum-ios`) — SwiftUI over Readium, deployment target iOS 18, built with XcodeGen from `project.yml`. It browses the library over the tailnet, downloads a book into its own storage, reads it, and reports the fraction back. A PDF-only book downloads as this repo's `format=reflow` EPUB; one the reflow refuses (a `422 cannot reflow`) is offered as its original `format=pdf` and read in Readium's PDF navigator, which reports no position back (D5). Shelves and reading queues, the upload and the Ask relay are clients of their own routes here. Its decisions are its own (`docs/specs/2026-09-22-client-v1-design.md` there); **the wire contract is this repo's** — `docs/rest-api.md` is the single description of it, the client derives its test fixtures from that document by script rather than restating it, and `scripts/api-smoke.sh` is the contract's executable half. A change to a payload is a change here first, document and goldens together.

The staging claims below are what Phase 1 put in place so that client would be cheap. All six held:

1. SQLite schema contains no UI-coupled fields
2. `metadata.json` is the canonical data contract (documented above)
3. REST API is real at `electron/main/api/rest.ts` — six read routes and two writes (the reading report and a book upload) behind a generated bearer token, bound to the tailnet address, still disabled by default via the `app_config` flag `rest_api_enabled = false`; the client contract is `docs/rest-api.md`
4. All book file paths stored as relative paths from library root
5. Covers at two resolutions: `cover_thumb.jpg` (200px), `cover_full.jpg` (600px)
6. All data access goes through the service layer (IPC handlers contain no business logic) so extraction to a standalone API server stays cheap

---
