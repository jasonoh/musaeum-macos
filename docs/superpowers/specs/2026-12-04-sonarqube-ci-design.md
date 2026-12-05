# SonarQube Cloud in CI — design

Date: 2026-12-04 · Size: small change · Status: approved 2026-12-04

## Intent

Static analysis and dependency checks run on every PR and block the merge when new code brings a security problem, so security fixes are part of building a change rather than a cleanup pass afterwards (the three `fix(sonar)` commits of 2026-11-23 were that cleanup pass, run by hand against a local server at `localhost:9000`).

## Goals

- Every PR to `main` is scanned by SonarQube Cloud; a new security finding blocks the merge.
- Every PR runs a dependency audit (npm + pip); a high/critical advisory blocks the merge.
- Dependabot opens update PRs for npm, pip and GitHub Actions.
- The rule "a change that introduces a security finding fixes it in the same change" is written where humans and agents read it: `CLAUDE.md`, the `reviewer` agent, `docs/security.md`.

## Non-goals

- `musaeum-ios`: same pattern, separate change in that repo, after this one is green.
- Fixing the existing backlog. The gate judges new code only; the backlog is triaged separately.
- Replacing the local SonarQube server for ad hoc scans (it can stay or go; nothing depends on it).

## Anti-goals

- A gate that fails on things unrelated to the change (whole-repo backlog, flaky network), training everyone to ignore red.
- Any edit to `vendor/foliate-js/` to satisfy a rule (invariant 11): it is excluded from analysis.

## Approaches

1. **SonarQube Cloud, CI-based analysis** — chosen. Free for public repos, PR decoration, a status check GitHub can require.
2. Self-hosted runner reaching the local server — rejected: only runs while the Mac is awake and the server is up.
3. Local pre-push hook — rejected: skippable, not CI.

Blocking vs report-only: **blocking** (Jason, 2026-12-04). `main` requires a PR; direct pushes stop.

## Design

- `sonar-project.properties` at the root: sources `electron`, `src`, `shared`, `sidecar`; tests `**/*.test.ts`, `sidecar/tests`; exclusions `vendor/**`, `out/**`, `dist/**`, `sidecar/.venv/**`, generated assets; coverage reports from vitest (lcov) and pytest (`coverage.xml`).
- Coverage: vitest gains `@vitest/coverage-v8` (lcov reporter), pytest gains `pytest-cov`. The existing `check` job produces both and uploads them as an artifact.
- `ci.yml` gains a `sonar` job (`ubuntu-latest`, `needs: check`) that downloads the coverage artifact and runs `SonarSource/sonarqube-scan-action` with `SONAR_TOKEN`; and an `audit` job (`npm audit` over **all** dependencies through `scripts/audit-gate.ts`, `pip-audit -r sidecar/requirements.txt`).
- `.github/dependabot.yml`: npm, pip (`/sidecar`), github-actions; weekly, grouped minor/patch.
- `docs/security.md`: how a finding is triaged — fix it; or, if a false positive, `// NOSONAR <reason>` inline (the 2026-11-23 pattern) or "Safe" with a reason on the hotspot in the Sonar UI. Never a blanket rule exclusion without a reason in that doc.
- `CLAUDE.md` Conventions gains a Security subsection pointing at `docs/security.md`; `.claude/agents/reviewer.md` gains a check: new findings fixed or justified in the same change.

## Amended during implementation (2026-12-04)

- **The audit covers devDependencies.** `electron` is a devDependency and ships in the app; it carried a high advisory that `--omit=dev` hid.
- **The scan runs as the last step of `check`** (macOS), not in its own Ubuntu job, so the coverage reports' paths resolve on the machine that wrote them.
- **An allowlist with expiry** (`.github/audit-allowlist.json`, checked by `scripts/audit-gate.ts`): `tar` 7 has high advisories whose only fix, tar 8, breaks node-gyp's native rebuild. `npm audit` cannot accept a reasoned exception, so without this the gate would be red from the first day.
- **The audit backlog was cleared first:** pypdf 6.21.4, Pillow 13.0.0, vitest 5, `npm audit fix` (electron 44.12.1).

## Manual steps (Jason, in web UIs)

1. SonarQube Cloud → project `musaeum-macos` → Administration → Analysis Method → turn **off** Automatic Analysis.
2. Copy the project key and organization key into `sonar-project.properties` (`jasonoh_musaeum-macos` / `jasonoh`, confirmed).
3. GitHub → repo Settings → Secrets → Actions → `SONAR_TOKEN` (from SonarQube Cloud → My Account → Security). No Dependabot copy: the Sonar steps skip without it.
4. GitHub → Settings → Rules → ruleset on `main`: require a PR, require status checks `check` and `audit` (the Sonar security gate runs inside `check`); block force pushes.

## Quality gate

Security-only (Jason, 2026-12-04): on new code, no security issue and every hotspot reviewed; coverage reported, not blocking. **SonarQube Cloud's free plan has no custom gates** — only "Sonar way", which also fails on coverage below 80%, duplication and any new issue. So (option A, Jason, 2026-12-04) the gate is `scripts/sonar-security-gate.ts`, a step in `check` after the scan: it waits for the server-side analysis, then queries the issues and hotspots APIs for the PR — PRs only, since a branch's default "new code" is everything since the first analysis (58 security issues of backlog on 2026-12-04) and a push to `main` has already merged — and fails on any security issue or `TO_REVIEW` hotspot. "Sonar way"'s verdict still shows on the PR and is not required by the ruleset. Rejected: requiring "Sonar way" (turns the gate into a coverage and style requirement) and not blocking on Sonar at all (back to a warning). The scan and the gate skip when `SONAR_TOKEN` is absent (fork and Dependabot PRs), so no Dependabot secret is needed.

## Left to the builder

Exact exclusion globs once a first scan shows what Sonar picks up; Dependabot grouping details.
