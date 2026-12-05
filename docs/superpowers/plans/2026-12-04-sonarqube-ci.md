# SonarQube Cloud in CI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every PR to `main` is scanned by SonarQube Cloud and audited for vulnerable dependencies, and either failing blocks the merge.

**Architecture:** The existing macOS `check` job in `.github/workflows/ci.yml` gains coverage output and a SonarQube Cloud scan as its last steps (same machine, so coverage paths resolve without artifact juggling). A separate `audit` job runs `npm audit` and `pip-audit`. Dependabot keeps dependencies moving. Process rules land in `docs/security.md`, `CLAUDE.md` and the `reviewer` agent.

**Tech Stack:** GitHub Actions, `SonarSource/sonarqube-scan-action`, `@vitest/coverage-v8`, `pytest-cov`, `pip-audit`, Dependabot.

**Spec:** `docs/superpowers/specs/2026-12-04-sonarqube-ci-design.md`

## Global Constraints

- Organization `jasonoh`, project key `jasonoh_musaeum-macos`.
- Gate is a custom security-only gate configured in the SonarQube Cloud UI (not in the repo).
- `vendor/**` is excluded from analysis and never edited (invariant 11).
- `npm test` is the only way to run vitest (Electron-as-Node ABI); coverage runs through the same wrapper.
- Prose in `.md` files is not hard-wrapped.
- Branch: `ci/sonarqube-cloud`. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Measured 2026-12-04 (re-measure before relying on these)

- `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities. **But `electron` is a devDependency and ships in the app**, and it carries a *high* advisory; `--omit=dev` would hide it. So the audit job audits **all** dependencies, which deviates from the spec's `--omit=dev` (Task 5 amends the spec).
- `npm audit` (all): 3 critical (`vitest`, `tinypool`, `cross-spawn`), ~14 high. All but `vitest`/`tinypool` are fixable without a major bump; those two need `vitest@5`.
- `pip-audit -r sidecar/requirements.txt`: `pypdf 6.16.1`, 8 CVEs, all fixed by `6.21.4`.

So the audit gate would fail on day one; Tasks 1–2 clear the backlog first.

## Review Focus

1. **Dependabot PRs get no Actions secrets**, so the scan step fails on them without `SONAR_TOKEN` and the required Sonar check never arrives. Expected: Dependabot PRs scan normally. Pinned by Task 6's manual step (add `SONAR_TOKEN` as a *Dependabot* secret too) and verified on the first Dependabot PR.
2. **Coverage under Electron-as-Node** may silently produce an empty `lcov.info` (v8 coverage via `node:inspector`). Expected: non-empty report naming `electron/main/services/*.ts`. Task 3 Step 2 asserts on content, not existence.
3. **Shallow clone** breaks Sonar's new-code detection (blames every line as new). `fetch-depth: 0` is already set; Task 4 must not change it.
4. **The vitest major bump changes runner semantics** (pool, aliases, `include`) and could quietly run fewer tests. Expected: the same test-file count before and after. Task 2 compares counts.
5. **Ruleset requires checks that never report** (a typo in a check name blocks every PR forever). Expected: required names copied from a real green run. Task 6 orders the ruleset after the first green run.

---

### Task 1: Clear non-breaking audit findings

**Files:**
- Modify: `sidecar/requirements.txt` (`pypdf==6.16.1` → `pypdf==6.21.4`)
- Modify: `package.json`, `package-lock.json` (via `npm audit fix` and `npm install electron@^44 --save-dev` to the newest 44.x patch carrying the fix)

- [ ] **Step 1:** Record baseline: `npm test 2>&1 | tail -5` and `sidecar/.venv/bin/python -m pytest sidecar/tests -q | tail -3` — note pass/skip counts.
- [ ] **Step 2:** Bump `pypdf` in `sidecar/requirements.txt`; `sidecar/.venv/bin/pip install -r sidecar/requirements.txt`.
- [ ] **Step 3:** `npm audit fix` (never `--force`). Then check `npm audit --json` for `electron`'s `fixAvailable`; bump within `^44` only. If the fix needs Electron 45, stop and escalate (Stack table pins Electron 44).
- [ ] **Step 4:** Verify: `npm run typecheck && npm run lint && npm run build && npm test` and pytest — same pass counts as Step 1. `pip-audit -r sidecar/requirements.txt` → "No known vulnerabilities found". `npm audit --audit-level=high` → only `vitest`/`tinypool` (and their dependents) remain.
- [ ] **Step 5:** Commit `fix(deps): clear non-breaking audit findings — pypdf 6.21.4, npm audit fix, electron patch`.

### Task 2: vitest 3 → 5

**Files:**
- Modify: `package.json`, `package-lock.json` (`vitest` and any `@vitest/*` to `^5`)
- Modify: `vitest.config.ts` only if the v5 migration guide requires it

- [ ] **Step 1:** Record `npm test` test-file and test counts (from Task 1 Step 4).
- [ ] **Step 2:** `npm install -D vitest@^5`; read the vitest 4 and 5 migration notes for `pool: 'forks'`, `resolve.alias`, `test.include` and the `node_modules/vitest/vitest.mjs` entry the `test` script calls. Adjust the script path if it moved.
- [ ] **Step 3:** `npm test` — same file count, same test count, all pass. If two repair attempts fail on the same test, stop and escalate (CLAUDE.md).
- [ ] **Step 4:** `npm audit --audit-level=high` → exit 0. `npm run typecheck && npm run lint` clean.
- [ ] **Step 5:** Commit `chore(deps): vitest 5 — clears the last critical audit findings`.

### Task 3: Coverage reports

**Files:**
- Modify: `package.json` — devDependency `@vitest/coverage-v8` (same major as vitest); script `"test:coverage": "ELECTRON_RUN_AS_NODE=1 electron node_modules/vitest/vitest.mjs run --coverage"` (match whatever entry path Task 2 settled)
- Modify: `vitest.config.ts` — `test.coverage = { provider: 'v8', reporter: ['lcov', 'text-summary'], reportsDirectory: 'coverage', include: ['electron/**/*.ts', 'src/**/*.{ts,tsx}', 'shared/**/*.ts'], exclude: ['**/*.test.ts'] }`
- Modify: `sidecar/requirements-dev.txt` — add `pytest-cov` (pinned to current release)
- Modify: `.gitignore` — `coverage/`, `sidecar/coverage.xml`, `.coverage`

- [ ] **Step 1:** Run `npm run test:coverage` — expect it to fail before the dependency is added (missing provider).
- [ ] **Step 2:** Add the dependency and config; rerun. Verify: `grep -c '^SF:' coverage/lcov.info` > 100 and `grep -q 'SF:.*electron/main/services/' coverage/lcov.info`. Same test count as plain `npm test`.
- [ ] **Step 3:** `sidecar/.venv/bin/pip install -r sidecar/requirements-dev.txt`; `sidecar/.venv/bin/python -m pytest sidecar/tests -q --cov=sidecar --cov-report=xml:sidecar/coverage.xml`. Verify `grep -q 'filename=' sidecar/coverage.xml`.
- [ ] **Step 4:** `git status` shows no coverage files. Commit `test: coverage reports for vitest (lcov) and pytest (xml)`.

### Task 4: Sonar config, CI scan, audit job, Dependabot

**Files:**
- Create: `sonar-project.properties`
- Modify: `.github/workflows/ci.yml`
- Create: `.github/dependabot.yml`

**sonar-project.properties** values:
```
sonar.organization=jasonoh
sonar.projectKey=jasonoh_musaeum-macos
sonar.sources=electron,src,shared,sidecar
sonar.tests=electron,src,shared,test,sidecar/tests
sonar.test.inclusions=**/*.test.ts,sidecar/tests/**
sonar.exclusions=vendor/**,out/**,dist/**,build/**,coverage/**,sidecar/.venv/**,sidecar/tests/**,**/*.test.ts,helpers/**
sonar.javascript.lcov.reportPaths=coverage/lcov.info
sonar.python.coverage.reportPaths=sidecar/coverage.xml
sonar.python.version=3.12
```
(Check `ls` for any other top-level source dir — e.g. `scripts/` — and decide explicitly whether it is analysed; record the call in a comment.)

- [ ] **Step 1:** `check` job: replace `npm test` with `npm run test:coverage`; add `--cov=sidecar --cov-report=xml:sidecar/coverage.xml` to the pytest step; append a final step `uses: SonarSource/sonarqube-scan-action@<latest major — check its releases page>` with `env: SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}`. Keep `fetch-depth: 0`.
- [ ] **Step 2:** New job `audit` on `ubuntu-latest`: checkout, setup-node 22, setup-python 3.12, `npm audit --audit-level=high` (no `npm ci` needed — audit reads the lockfile), `pipx run pip-audit -r sidecar/requirements.txt`.
- [ ] **Step 3:** `.github/dependabot.yml`: ecosystems `npm` (`/`), `pip` (`/sidecar`), `github-actions` (`/`); `schedule.interval: weekly`; for npm and pip a `groups` entry collecting `minor` and `patch` updates.
- [ ] **Step 4:** Verify locally: `python3 -c "import yaml,sys;[yaml.safe_load(open(f)) for f in sys.argv[1:]]" .github/workflows/ci.yml .github/dependabot.yml` exits 0; if `actionlint` is available (`brew install actionlint` — ask first), run it on `ci.yml`.
- [ ] **Step 5:** Commit `ci: SonarQube Cloud scan, dependency audit, Dependabot`.

### Task 5: The process, written down

**Files:**
- Create: `docs/security.md`
- Modify: `CLAUDE.md` (Conventions → new `### Security` subsection, and a row in the routing table: `docs/security.md` | a Sonar finding, a dependency advisory, the CI security gates)
- Modify: `.claude/agents/reviewer.md` (new check between 4 and 5)
- Modify: `docs/superpowers/specs/2026-12-04-sonarqube-ci-design.md` (audit covers all deps; why: Electron is a devDependency that ships)

`docs/security.md` must say:
- What runs and where: the Sonar scan (security-only gate on new code: Security Rating A, hotspots 100% reviewed), the audit job (high+ on all npm deps, all sidecar pip deps), Dependabot weekly.
- The rule: a change that introduces a finding fixes it in the same change; the PR does not merge red.
- Triage: fix; or for a false positive, `// NOSONAR <reason>` / `# NOSONAR <reason>` inline (the 2026-11-23 pattern), or mark the hotspot Safe in the Sonar UI with a reason. No project-wide rule exclusion without a line in this doc saying which rule and why.
- An advisory with no fix: how to proceed (pin, document here with date and advisory id, revisit on next Dependabot run). No ignore list in CI without that entry.
- Running a scan locally is optional (the old `localhost:9000` server); CI is authoritative.

Reviewer check text: "**Security.** If the change adds dependencies, `npm audit --audit-level=high` and `pip-audit -r sidecar/requirements.txt` are clean. Any new `NOSONAR` carries a reason. A change that a Sonar finding flagged fixes or justifies it here, not in a follow-up — see `docs/security.md`."

- [ ] **Step 1:** Write the four edits. Verify no hard-wrapped prose: `awk 'length>0 && length<100 && prev!="" && prev !~ /^(#|-|\||```|>|$)/ {print FILENAME": "FNR} {prev=$0}' docs/security.md` reviewed by eye.
- [ ] **Step 2:** Commit `docs(security): the gate, the triage rule, the reviewer's check`.

### Task 6: First run, then lock `main` (with Jason)

- [ ] **Step 1 (Jason):** SonarQube Cloud: Automatic Analysis off; create the security-only gate (on New Code: Security Rating is worse than A → fail; Security Hotspots Reviewed is less than 100% → fail) and assign it to `musaeum-macos`. GitHub: Actions secret `SONAR_TOKEN`, **and** the same value as a Dependabot secret (Settings → Secrets → Dependabot).
- [ ] **Step 2:** `git push -u origin ci/sonarqube-cloud`; open the PR (no `gh` on this machine — Jason opens it from the push URL, or `brew install gh`).
- [ ] **Step 3:** Verify on the PR: `check` green with a "Quality Gate passed" Sonar comment, `audit` green, `SonarCloud Code Analysis` status present. Sonar's project page shows coverage > 0 for both TS and Python.
- [ ] **Step 4 (Jason):** Ruleset on `main` — require PR, require checks `check`, `audit`, `SonarCloud Code Analysis` (names copied from Step 3's run), block force pushes. Then merge.
- [ ] **Step 5:** Spot-check after merge: the first Dependabot PR gets a Sonar check (Review Focus 1).
