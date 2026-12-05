/**
 * Stamp the changelog for a release — see `docs/releasing.md`.
 *
 *   node --experimental-strip-types scripts/changelog-release.ts
 *
 * Run by `.github/workflows/release.yml` on release-please's release PR
 * branch, after release-please has bumped `package.json`. Every
 * `## [Unreleased] — DATE` section above the newest versioned heading becomes
 * `## [VERSION] — DATE` (an undated one takes today's date); the prose under
 * it is the author's and is not touched. Idempotent, so it can run again each
 * time release-please rebuilds the branch. Tested by
 * `test/changelog-release.test.ts`.
 */
import { readFileSync, writeFileSync } from 'fs'

const VERSIONED = /^## \[\d+\.\d+\.\d+\]/
const UNRELEASED = /^## \[Unreleased\](?: — (\d{4}-\d{2}-\d{2}))?\s*$/

export function stampChangelog(text: string, version: string, today: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a release version: ${version}`)
  const lines = text.split('\n')
  let released = false
  return lines
    .map((line) => {
      if (VERSIONED.test(line)) released = true
      const m = released ? null : UNRELEASED.exec(line)
      return m ? `## [${version}] — ${m[1] ?? today}` : line
    })
    .join('\n')
}

function main(): void {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
  const before = readFileSync('CHANGELOG.md', 'utf8')
  const after = stampChangelog(before, version, new Date().toISOString().slice(0, 10))
  if (after === before) {
    console.log(`CHANGELOG.md: no unreleased section to stamp as ${version}`)
    return
  }
  writeFileSync('CHANGELOG.md', after)
  console.log(`CHANGELOG.md: unreleased sections stamped as ${version}`)
}

if (process.argv[1]?.endsWith('changelog-release.ts')) main()
