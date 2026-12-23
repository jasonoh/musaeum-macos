# Releasing

How the version number moves, and how to build the app. Set up 2026-12-04 (`.github/workflows/release.yml`).

## Build and install a release

1. Merge the release PR once `check` and `audit` are green.
2. On the Mac: `git switch main && git pull && npm install`.
3. `caffeinate -dis npm run pack`. This builds, signs, notarizes and writes `dist/Musaeum-<version>-arm64.dmg`. `caffeinate` keeps the screen from sleeping and locking, which would hide the notarization login; don't lock it yourself either. After the `signing` line it prints nothing until Apple answers, so a quiet terminal is not a stall: signing takes about 15 seconds, then the upload and the wait on Apple take from 90 seconds (2026-12-22) to about 20 minutes (the first time). To see whether Apple has it: `xcrun notarytool history --keychain-profile musaeum-notary`.
4. Quit Musaeum, open the DMG, and drag the app to Applications, replacing the old one. The library and settings live elsewhere and are not touched.
5. Optionally attach the DMG to the release on GitHub (_Releases_ → the new tag → _Edit_ → drop the file).

## The build commands

```bash
npm run pack       # → dist/Musaeum-<version>-arm64.dmg
npm run pack:dir   # → dist/mac-arm64/Musaeum.app, unpacked, for a quick look
```

The version in the file name is `package.json`'s. `npm run pack` signs the app with the Developer ID certificate and sends it to Apple to be notarized, so it needs the setup below and a network, and it fails if either is missing. `npm run pack:dir` signs but does not notarize. Needs Node 22.12+ and a clean `npm install` (a stale `node_modules` packs the old Electron); more in `docs/getting-started.md` → _Packaging_. CI packs the app unsigned, to check the bundle; releases are built on the owner's Mac, so the signing key never leaves it.

### One-time setup: signing

1. The **Developer ID Application: Jason Oh (PA4N2B6UW5)** certificate and its private key, in the login keychain. Only the team's Account Holder can create one (developer.apple.com → Certificates → **+**, G2 Sub-CA, from a Keychain Access request file). It expires 2028-01-19.
2. The notarization login, saved under the name `npm run pack` looks for, with an app-specific password from account.apple.com: `xcrun notarytool store-credentials musaeum-notary --apple-id <the developer account's Apple ID> --team-id PA4N2B6UW5`. Set `APPLE_KEYCHAIN_PROFILE` to use another name.

**Keep the Mac unlocked until `npm run pack` finishes.** macOS hides the saved login while the screen is locked, and the build then fails with _No Keychain password item found for profile: musaeum-notary_; the login is still there. Most of the run is spent waiting on Apple: the first one, on 2026-12-19, took about 20 minutes in all.

To check a build: `codesign --verify --deep --strict <app>`, `spctl -a -vv <app>` (wants _source=Notarized Developer ID_) and `xcrun stapler validate <app>`.

Without the certificate: `npm run build && npx electron-builder -c.mac.identity=null`.

## How the version moves

[release-please](https://github.com/googleapis/release-please) reads the commit subjects on `main` since the last release and keeps **one release PR** open, titled like `chore(main): release 0.6.0`, that bumps `package.json`, `package-lock.json`, and the example `version` in `docs/rest-api.md`'s health payload (between its `x-release-please-start-version` / `x-release-please-end` comments; the contract test `shape.test.ts` requires it to equal `package.json`'s):

| Commits since the last release include                        | Next version (below 1.0)       |
| ------------------------------------------------------------- | ------------------------------ |
| a `fix:` (or `perf:`), and no `feat:`                         | patch: 0.6.0 → 0.6.1           |
| a `feat:`                                                     | minor: 0.6.0 → 0.7.0           |
| a breaking change (`feat!:`, or a `BREAKING CHANGE:` footer)  | minor too, until we choose 1.0 |
| only `docs:`, `test:`, `ci:`, `chore:`, `refactor:`, `build:` | no release PR                  |

So the commit's type is the release decision: write `fix:` not `bugfix:`; a type release-please does not know (`audit:`, `wip:`) counts for nothing. A merged PR's own merge commit does not count; its commits do.

The release PR updates itself on every push to `main`. Nothing ships until you merge it; then release-please tags `vX.Y.Z` and publishes a GitHub Release whose notes list the commits.

## The changelog

`CHANGELOG.md` stays hand-written; release-please does not write it. Add new entries under a section headed `## [Unreleased] — YYYY-MM-DD` at the top, as before. On the release PR's branch the workflow runs `scripts/changelog-release.ts`, which renames every `[Unreleased]` section above the newest version to that version, keeping its date, e.g. `## [0.6.0] — 2026-10-09`. Read the release PR's `CHANGELOG.md` diff before merging it; that is the moment to tidy the prose.

The 15 sections that were already in the changelog when `v0.5.0` was tagged were relabelled `[0.5.0]` by hand on 2026-12-04; the sections dated after that are what 0.6.0 will carry.

## One-time setup: `RELEASE_PLEASE_TOKEN`

The workflow needs a repository secret named `RELEASE_PLEASE_TOKEN`, and fails with an error naming it if it is missing. It is a **fine-grained personal access token**: GitHub → your avatar → _Settings_ → _Developer settings_ → _Personal access tokens_ → _Fine-grained tokens_ → _Generate new token_; _Repository access_: only `musaeum-macos`; _Permissions_: **Contents** read and write, **Pull requests** read and write; an expiry you will notice (renew it here when it lapses). Then this repo → _Settings_ → _Secrets and variables_ → _Actions_ → _New repository secret_.

Why not the built-in `GITHUB_TOKEN`: GitHub runs no workflows for a PR or a push that token makes, so the release PR would never get the `check` and `audit` results that `main`'s ruleset requires, and could not be merged.
