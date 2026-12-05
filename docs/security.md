# Security in the development loop

Security findings are fixed in the change that introduces them, not in a cleanup pass afterwards. CI enforces it: `main` takes changes only through a PR, and a PR does not merge while a security check is red. Design: `docs/superpowers/specs/2026-12-04-sonarqube-ci-design.md`.

## What runs, and where

| Check                | Where                                                                                                                                                   | Blocks on                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SonarQube Cloud scan | near the end of the `check` job in `.github/workflows/ci.yml`; then `scripts/sonar-security-gate.ts` reads the result back from the SonarQube Cloud API | any **new** security issue (a vulnerability, or any issue whose impact is on security) or any **unreviewed** security hotspot — in the PR's changes. PRs only — a push to `main` is scanned (it is what PRs compare against) but not gated. Skipped when GitHub withholds `SONAR_TOKEN` (fork and Dependabot PRs); anywhere else a missing token **fails** `check`, so a run that scanned nothing cannot pass |
| npm audit            | `audit` job → `scripts/audit-gate.ts`                                                                                                                   | any high or critical advisory, in **all** dependencies (devDependencies included: `electron` is one and ships in the app), unless allowlisted below; an audit that returned no report also blocks                                                                                                                                                                                                             |
| pip-audit            | `audit` job                                                                                                                                             | any known vulnerability in `sidecar/requirements.txt`                                                                                                                                                                                                                                                                                                                                                         |
| Dependabot           | `.github/dependabot.yml`, weekly                                                                                                                        | nothing by itself; its PRs run the checks above like any other                                                                                                                                                                                                                                                                                                                                                |

Coverage (vitest lcov, pytest xml) is uploaded and shown on the PR but does not block. SonarQube Cloud's free plan allows only its built-in "Sonar way" gate, which also fails on coverage below 80%, duplication and every style issue; its verdict appears on the PR as the Sonar check and is **information, not a gate** — the `main` ruleset does not require it. Its coverage condition is measured against "new code", which on `main` starts at the last release: the scan passes `package.json`'s version as `sonar.projectVersion` and the project's _Administration → New Code_ is set to _Previous version_ (since 2026-12-05; before that, new code was everything since the first analysis, so the check could never recover). The security gate is ours, in `check`. Organization `jasonoh`, project `jasonoh_musaeum-macos`; `sonar-project.properties` says what is analysed. `vendor/**` is excluded because it is never edited (CLAUDE.md invariant 11).

## The rule

A change that introduces a finding fixes it, or justifies it as below, in the same PR. "Follow-up" is not a disposition. The existing backlog is not new code and does not fail the gate; it is fixed on its own schedule, the way the `fix(sonar)` commits of 2026-11-23 did it. On 2026-12-04 SonarQube Cloud's first analysis held 58 open security issues and 0 hotspots on `main`, 42 of them still open after the first merge. They were cleared that day by triage: 28 came from the probe scripts' own command-line arguments and left with the scope exclusion below; the log injection in `rest.ts` was fixed (`services/api/log-safe.ts`) and so was the espeak download's unpinned redirect; the rest (`http://` XML namespace URIs, a smoke script's `http://` to its own local server, a user-chosen Calibre folder, the AZW3 child process's own arguments) were marked in the UI as below.

## Triage a Sonar finding

1. **Real:** fix it in the PR.
2. **False positive, or a risk accepted:** mark the issue in the SonarQube Cloud UI (the issue's status: _False positive_, or _Accept_ for a real but acceptable risk) with a one-line reason in its comment. On a PR, do it in that PR's analysis, then re-run `check`; the gate counts only unresolved issues. **`NOSONAR` does not work for security issues:** the security engine ignores it (`epub.py`'s `# NOSONAR: XML namespace identifier` lines were still open on 2026-12-04). It still suppresses ordinary rules, the 2026-11-23 pattern (`// NOSONAR <why>`, `# NOSONAR <why>`; a bare `NOSONAR` with no reason is a review finding).
3. **Security hotspot that is safe:** mark it _Safe_ in the SonarQube Cloud UI with a one-line reason. That is what brings "hotspots reviewed" back to 100%.
4. **A rule that is wrong for this codebase:** never a silent project-wide exclusion. Add it to the list below (rule key, why, date) in the same PR that turns it off.

Project-wide rule exclusions: none.

Analysis scope exclusions (`sonar.exclusions`, beyond build output and `vendor/`):

- `scripts/*.py`, 2026-12-04. One-off research probes a developer runs by hand on their own files; never shipped. Analysed, their command-line arguments become a taint source for every sidecar function they call. A new Python script that ships, or that the app runs, does not belong in `scripts/`.

## Triage a dependency advisory

1. **A fix exists in a compatible version:** take it (`npm audit fix`, never `--force`; or bump the pin in `sidecar/requirements*.txt`) and run the full suite.
2. **The fix is a major version:** take it if the suite stays green. Pillow 13 and vitest 5 (2026-12-04) went this way.
3. **No usable fix**, e.g. the fix breaks a dependency that cannot move yet: add an entry to `.github/audit-allowlist.json` with the package, the exact GHSA ids it accepts (a new advisory against the same package is not covered and blocks until someone judges it), a reason that says why it cannot be fixed **and why the exposure is acceptable** (build-time only, never parses untrusted input, …), and an `until` date no more than three months out. On that date the entry expires and the gate goes red again, which forces a recheck. An entry that no longer matches anything is reported as unused; delete it. For pip, the equivalent is `pip-audit --ignore-vuln <ID>` in `ci.yml`, with the same reason and date written here.

Current exceptions:

- `tar` (npm, high; 20 advisories; GHSA-9239-v992-p74f added 2026-12-05, listed in the file), until 2027-03-04. Build-time only, under `node-gyp` and `electron-builder`; every fix is in tar 8, and forcing tar 8 broke `node-gyp`'s better-sqlite3 rebuild (2026-12-04). Remove when both depend on tar 8.

## Running a scan locally

Optional. A local SonarQube server (the `localhost:9000` one used on 2026-11-23) or SonarQube for IDE in the editor will show findings before you push, with the same `sonar-project.properties`. CI is authoritative either way.
