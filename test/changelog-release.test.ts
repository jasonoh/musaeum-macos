import { describe, expect, it } from 'vitest'
import { stampChangelog } from '../scripts/changelog-release'

/**
 * The release workflow (`docs/releasing.md`): release-please bumps the version
 * and keeps a release PR open; this stamp runs on that PR's branch and turns
 * the changelog's `## [Unreleased] — DATE` sections into the version they ship
 * in, keeping each section's own date. The prose stays hand-written.
 */
const head = '# Changelog\n\nIntro.\n\n'

describe('stampChangelog', () => {
  it('turns every unreleased section into the version, keeping its date', () => {
    const text = `${head}## [Unreleased] — 2026-12-04\n\n- b\n\n## [Unreleased] — 2026-11-20\n\n- a\n\n## [0.5.0] — 2026-09-28\n\n- old\n`
    expect(stampChangelog(text, '0.6.0', '2026-12-10')).toBe(
      `${head}## [0.6.0] — 2026-12-04\n\n- b\n\n## [0.6.0] — 2026-11-20\n\n- a\n\n## [0.5.0] — 2026-09-28\n\n- old\n`
    )
  })

  it('dates an undated unreleased section with the release day', () => {
    expect(stampChangelog(`${head}## [Unreleased]\n\n- a\n`, '0.6.0', '2026-12-10')).toBe(
      `${head}## [0.6.0] — 2026-12-10\n\n- a\n`
    )
  })

  it('leaves an unreleased heading below an older version alone', () => {
    const text = `${head}## [0.5.0] — 2026-09-28\n\n## [Unreleased] — 2026-09-01\n`
    expect(stampChangelog(text, '0.6.0', '2026-12-10')).toBe(text)
  })

  it('changes nothing when nothing is unreleased', () => {
    const text = `${head}## [0.5.0] — 2026-09-28\n`
    expect(stampChangelog(text, '0.6.0', '2026-12-10')).toBe(text)
  })

  it('is idempotent: stamping a stamped changelog changes nothing', () => {
    const once = stampChangelog(`${head}## [Unreleased] — 2026-12-04\n`, '0.6.0', '2026-12-10')
    expect(stampChangelog(once, '0.6.0', '2026-12-10')).toBe(once)
  })

  it('refuses a version that is not plain semver', () => {
    expect(() => stampChangelog(head, 'v0.6', '2026-12-10')).toThrow(/version/)
  })
})
