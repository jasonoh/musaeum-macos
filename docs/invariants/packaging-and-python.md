# Packaging & the managed Python runtime

> Moved verbatim from `CLAUDE.md` (2026-09-15 doc split). `CLAUDE.md` carries
> the one-line index; this file carries the payload. Heading levels were
> promoted (`###` → `##`) and a handful of cross-references repointed —
> nothing else changed.

**Read before:** touching `electron-builder.yml`, the Python bootstrap, or anything that ships in the bundle.

---

## Packaging

`electron-builder.yml` → `npm run pack` (DMG) / `npm run pack:dir` (unpacked `.app`). **Needs Node 22.12+** since the Electron 44 upgrade (2026-09-25): `@electron/rebuild` 4 requires it, and it runs in `postinstall`. The older floor, 20.19, came from electron-builder 26 `require()`ing an ESM-only dependency — on Node 18 the pack step dies with `ERR_REQUIRE_ESM` *after* electron-vite has already built, which reads as a build failure but isn't.

Three things in that config are load-bearing:

- **`files` is an allowlist** (`out/**`, `package.json`). Production `dependencies` are collected by electron-builder's own node_modules pass, not by this glob, so better-sqlite3 still ships; devDependencies never do.
- **`asarUnpack: '**/*.node'`** — a `.node` binary can't be loaded from inside an asar. smartUnpack already detects this; it's spelled out because the failure (packaged app dies opening the DB, dev is fine) is expensive to find.
- **`mac.identity: null`** — without it electron-builder signs with whatever Developer ID is in the keychain, making the build machine-dependent. Removing this line is step one of enabling signing.

`build/` is the default `buildResources` dir, which is both why `icon.icns` is picked up with no `mac.icon` entry and why `build/` isn't copied into the app.

**Python in a packaged build** (`services/python-env.ts`). The bundle ships `sidecar/` as source but never `sidecar/.venv` — it's built against one machine's interpreter with absolute paths baked in, and nothing may write inside a signed bundle. So on first launch the app builds its own venv in `userData/sidecar-venv` from the bundled `requirements.txt` (~20s, needs network), then skips it forever after.

- **The marker is the whole re-run policy.** `sidecar-venv/.musaeum-requirements` holds a sha256 of `requirements.txt`, written *after* a successful install — so an interrupted install retries, and editing requirements re-installs, without ever asking pip to resolve the world on a normal launch.
- **Requirements are pinned exactly** (`==`, top-level packages only; since 2026-09-24). With `>=` pins a first launch months after a release resolved whatever was newest that day — versions no pytest run had seen. Bump a pin deliberately, re-run pytest, and expect the marker hash to change: every packaged install re-runs pip once on its next launch.
- **`resolvePython()` order is a contract**: configured → bundled runtime → dev venv → managed venv → bare system python. The bundled-runtime slot (`Resources/python/bin/python3`) is empty today and exists so shipping a standalone CPython later is one `extraResources` entry, not a refactor.
- **The reflow's Swift helper ships in the bundle** (since slice 3, 2026-10-09): `helpers/bin/musaeum-layout` is built by `scripts/build-layout-helper.sh` and gitignored, and `electron-builder.yml`'s `extraResources` entry carries it as a binary (`from: helpers/bin`, `to: helpers/bin`). **Before that entry the packaged app could not lay out a single book, and there was no code defect to find** — every book answered `no_layout`, which is why the entry is `find_helper()`'s own path rather than a plausible one: `vision.find_helper()` resolves `parents[2]/helpers/bin/musaeum-layout` from `sidecar/reflow/vision.py`, which in a packaged app is `Contents/Resources/helpers/bin/musaeum-layout`, and the build script writes to the same relative place so a dev tree and the bundle agree. `MUSAEUM_LAYOUT_HELPER` overrides the path for a dev or an experiment. 149 KB against AC9's ≤1 MB.
- **Interpreters are searched by absolute path as well as by name.** launchd hands a double-clicked `.app` a minimal `PATH` (`/usr/bin:/bin:…`), so a Homebrew python that resolves fine from a terminal is invisible from Finder. Test packaged launches with `env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin`.
- **The sidecar starts only after the bootstrap settles** (`index.ts`). Starting first fell through to a bare `python3` and crash-looped on `import PIL` three times before giving up — which is what a packaged build did before this existed. A *failed* bootstrap still starts the sidecar: globally installed dependencies are a setup this can't detect but the sidecar can still use.
- **A failed setup is retried from Settings, never by a relaunch** (Settings → Tools → **Try again**, since 2026-12-11). `services/metadata-engine.ts`'s `setUpPythonEnvAgain` runs `ensurePythonEnv`, the launch's own setup, so a retry follows the same marker and pins and searches for a base interpreter afresh ("install Python, then Try again" is the advice the no-interpreter message gives). Progress goes out on the launch's `pythonEnvProgress` event, so the status bar and the Settings row read one store field and cannot disagree. Only a success restarts the sidecar, and only once idle (`restartWhenIdle`): after a failure it was started anyway, on whatever it could find, and has to be relaunched onto the new venv. A success also broadcasts `ready` itself, because the setup's nothing-to-do path reports nothing and the renderer would otherwise keep the old failure. Two clicks share one run and one restart, and a retry during quit restarts nothing (`sidecar.shutdown()`). The row exists only while the engine is not ready; a forced reinstall of a venv that installed but misbehaves is deliberately not offered (it means deleting and rebuilding the venv, the owner's call of 2026-12-11).
- **A running install shows pip's current step, never a percentage** (since 2026-12-11). `run()` hands pip's stdout to `lineReader` line by line (holding a partial line and a split character across chunks), `pipProgress` turns a line into a step (`Finding packages: X (n so far)`, `Downloading X (size)`, `Installing N packages…`) or nothing, and only a changed step is broadcast as the `installing` progress's `detail`; the status bar shows that detail beside the message while a setup runs, and keeps a failure's detail in its tooltip. pip names no total in advance (11 pinned packages resolved to 29 on 2026-12-11), so a percentage would be invented. The parser reads pip 24's own wording, captured from a real install; a pip that rewords its output shows fewer steps, never a wrong one, because an unrecognised line is no step.
- Version rules (`MIN_PYTHON`, `parseVersion`, `meetsMinimum`) live here and are imported by `settings.ts`, so validating a hand-picked interpreter and auto-choosing one can't disagree. `sidecar.ts` re-exports `resolvePython` so Settings still asks it, per the rule in `docs/invariants/settings-and-editing.md`.

---
