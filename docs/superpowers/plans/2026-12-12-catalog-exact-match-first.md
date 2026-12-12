# Catalog matching: exact first, then date-stripped — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An undated model id such as `gpt-4o` finds OpenRouter's undated row instead of always falling back to manual entry, without ever guessing.

**Architecture:** `matchCatalogModel` in `shared/ask/model-figures.ts` runs two stages: compare ids normalized without the date strip; only if that stage finds nothing, compare ids normalized with it. Each stage accepts exactly one hit. `normalizeModelId` keeps its current behaviour; the date-keeping half becomes its own exported function.

**Tech Stack:** TypeScript, vitest (run only through `npm test`).

**Spec:** `docs/superpowers/specs/2026-12-12-ask-with-book-text-design.md`, D2 _Matching_ and its 2026-12-12 (after 0.17.0) amendment; the new Known-limits bullet on non-loopback servers (docs only, nothing to build).

## Global Constraints

- Never guess: several matches at the stage that found any → `{ entry: null, candidates: [those ids] }`; none at both stages → `{ entry: null, candidates: [] }`.
- `===` on normalized ids, never a prefix (`x-4-5` must not claim `x-4-5-haiku`).
- The OpenRouter-endpoint path (id used verbatim) is unchanged.
- Normalization is: lowercase, strip a leading `vendor/`, `.` → `-`; the date stage also strips a trailing `-YYYYMMDD` or `-YYYY-MM-DD`.

## Review Focus

1. A dated id whose own dated row is absent while the undated row and another dated sibling exist (`gpt-4o-2024-05-13` vs `openai/gpt-4o`, `openai/gpt-4o-2024-08-06`): the date stage finds several → manual entry with both listed, never the undated row by preference. Pinned in Task 1.
2. Two vendors listing the same undated id (`openai/gpt-5`, `azure/gpt-5`) beside a dated sibling: the exact stage finds several and must stop there, listing only those two, not fall through to the date stage. Pinned in Task 1.
3. A dated id whose exact dated row exists among siblings (`gpt-4o-2024-08-06`): the exact stage picks that row alone. Pinned in Task 1.

---

### Task 1: Two-stage matching

**Files:**

- Modify: `shared/ask/model-figures.ts:76-97` (`normalizeModelId`, `matchCatalogModel`)
- Test: `shared/ask/model-figures.test.ts` (the `normalizeModelId` and `matchCatalogModel` describes)
- Modify: `CHANGELOG.md` (`[Unreleased]` → `### Fixed`)

**Interfaces:**

- Produces: `export function baseModelId(id: string): string` (lowercase, vendor prefix, dots; no date strip). `normalizeModelId(id)` stays exported and equals `baseModelId(id)` with the trailing date stripped. `matchCatalogModel`'s signature and return shape are unchanged.

- [ ] **Step 1: Write the failing tests** in `shared/ask/model-figures.test.ts`, using the file's existing `cat(id)` helper:
  - `baseModelId keeps a trailing date`: `baseModelId('openai/GPT-4o-2024-08-06')` → `'gpt-4o-2024-08-06'`; `baseModelId('anthropic/Claude-Sonnet-4.5')` → `'claude-sonnet-4-5'`.
  - `an undated id takes the undated row over its dated siblings`: `matchCatalogModel('gpt-4o', [cat('openai/gpt-4o'), cat('openai/gpt-4o-2024-08-06'), cat('openai/gpt-4o-2024-11-20')], false)` → `{ entry: <openai/gpt-4o>, candidates: [] }`.
  - `a dated id takes its own dated row`: `matchCatalogModel('gpt-4o-2024-08-06', <same three>, false).entry?.id` → `'openai/gpt-4o-2024-08-06'`.
  - `a dated id with no row of its own refuses several date-stage matches`: `matchCatalogModel('gpt-4o-2024-05-13', [cat('openai/gpt-4o'), cat('openai/gpt-4o-2024-08-06')], false)` → `{ entry: null, candidates: ['openai/gpt-4o', 'openai/gpt-4o-2024-08-06'] }`.
  - `a tie at the exact stage lists only the exact candidates`: `matchCatalogModel('gpt-5', [cat('openai/gpt-5'), cat('azure/gpt-5'), cat('openai/gpt-5-2025-08-07')], false)` → `{ entry: null, candidates: ['openai/gpt-5', 'azure/gpt-5'] }`. (A dated id reaching an undated row through the date stage is already pinned by the existing "matches exactly one entry, ignoring a sibling" test.)

- [ ] **Step 2: Run them.** `npm test -- shared/ask/model-figures.test.ts`. Expected: `baseModelId`, the undated case and the dated-own-row case FAIL (`baseModelId` is not exported; the undated case returns `entry: null` with three candidates today). The two refusal cases already pass, since today's matcher always strips the date; they guard behaviour the change must keep, and Step 5 proves they can fail.

- [ ] **Step 3: Implement** `baseModelId`, rewrite `normalizeModelId` on top of it, and make `matchCatalogModel` (non-OpenRouter branch) filter by `baseModelId` equality first; if that yields one hit return it, if several return them as candidates, and only if none repeat the filter with `normalizeModelId`. Update the function's doc comment to say "exact, then date-stripped; one hit per stage".

- [ ] **Step 4: Run.** `npm test -- shared/ask/model-figures.test.ts`. Expected: all pass, including the unchanged "refuses to guess between several matches" and "uses the id verbatim on OpenRouter".

- [ ] **Step 5: Prove each new test can fail.** For each new test, a scripted single-point break in `model-figures.ts` that only it catches (e.g. skip the exact stage; fall through to the date stage on several exact hits; drop the date stage; make `baseModelId` strip the date); run the file; record the failure; restore by rewriting the saved original (never `git checkout`).

- [ ] **Step 6: CHANGELOG.** Add `## [Unreleased]` above `## [0.17.0]` with `### Fixed` and one line: **Ask finds prices for undated model names.** A model set as plain `gpt-4o` (or any id OpenRouter also lists with dated versions) now takes OpenRouter's undated row instead of asking you to type its figures; a choice it can't make for sure still asks.

- [ ] **Step 7: Verify.** `npm run typecheck`, `npm run lint`, `npx prettier --check` on every touched file, the full `npm test`; prettier's `^<` count on the spec and CHANGELOG does not rise.

- [ ] **Step 8: Commit** the spec amendment, this plan, the code, the tests and the CHANGELOG — `fix(ask): match a model id exactly before stripping its date`, ending with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage files by name.
