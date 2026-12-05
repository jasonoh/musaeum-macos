import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { evaluateAudit, type AllowEntry, type NpmAuditReport } from '../scripts/audit-gate'

/**
 * The CI `audit` job's gate (`docs/security.md`): `npm audit --json` is piped
 * through `scripts/audit-gate.ts`, which fails on any high or critical
 * advisory unless `.github/audit-allowlist.json` names the package with a
 * reason and a date it must be looked at again. An entry past its date fails
 * too — an exception nobody revisits is how a gate quietly stops gating.
 */

/** Each package carries one advisory of its own severity, `GHSA-<name>`. */
function report(vulns: Record<string, string>): NpmAuditReport {
  return {
    vulnerabilities: Object.fromEntries(
      Object.entries(vulns).map(([name, severity]) => [
        name,
        { name, severity, via: [{ url: `https://github.com/advisories/GHSA-${name}` }] }
      ])
    )
  }
}

const entry = (pkg: string, until: string, advisories = [`GHSA-${pkg}`]): AllowEntry => ({
  package: pkg,
  reason: 'build-time only',
  advisories,
  until
})

describe('evaluateAudit', () => {
  const today = '2026-12-04'

  it('blocks a high advisory nobody allowed', () => {
    const r = evaluateAudit(report({ tar: 'high' }), [], today)
    expect(r.blocking).toEqual(['tar (high)'])
  })

  it('blocks a critical advisory nobody allowed', () => {
    const r = evaluateAudit(report({ vitest: 'critical' }), [], today)
    expect(r.blocking).toEqual(['vitest (critical)'])
  })

  it('lets moderate and low advisories through', () => {
    const r = evaluateAudit(report({ minimatch: 'moderate', foo: 'low' }), [], today)
    expect(r.blocking).toEqual([])
  })

  it('allows a high advisory whose package is allowlisted until a later date', () => {
    const r = evaluateAudit(report({ tar: 'high' }), [entry('tar', '2027-03-01')], today)
    expect(r.blocking).toEqual([])
    expect(r.allowed).toEqual(['tar (high) until 2027-03-01'])
  })

  it('still allows an entry on its last day', () => {
    const r = evaluateAudit(report({ tar: 'high' }), [entry('tar', today)], today)
    expect(r.blocking).toEqual([])
  })

  it('blocks an allowlisted advisory once its date has passed', () => {
    const r = evaluateAudit(report({ tar: 'high' }), [entry('tar', '2026-12-03')], today)
    expect(r.blocking).toEqual(['tar (high) — allowlist entry expired 2026-12-03'])
  })

  it('blocks an allowlisted package once it carries an advisory the entry does not name', () => {
    const r = evaluateAudit(
      {
        vulnerabilities: {
          tar: {
            name: 'tar',
            severity: 'high',
            via: [
              { url: 'https://github.com/advisories/GHSA-tar' },
              { url: 'https://github.com/advisories/GHSA-new1' }
            ]
          }
        }
      },
      [entry('tar', '2027-03-01')],
      today
    )
    expect(r.blocking).toEqual(['tar (high) — advisories not on the allowlist entry: GHSA-new1'])
  })

  it('judges a package flagged only through a dependency by its own name, not its child', () => {
    const r = evaluateAudit(
      { vulnerabilities: { 'node-gyp': { name: 'node-gyp', severity: 'high', via: ['tar'] } } },
      [],
      today
    )
    expect(r.blocking).toEqual(['node-gyp (high)'])
  })

  it('blocks when npm audit itself failed and reported nothing', () => {
    const r = evaluateAudit({ error: { code: 'ENOAUDIT', summary: 'registry down' } }, [], today)
    expect(r.blocking).toEqual(['npm audit returned no report: ENOAUDIT registry down'])
  })

  it('reports an allowlist entry that no longer matches anything, without failing', () => {
    const r = evaluateAudit(report({}), [entry('tar', '2027-03-01')], today)
    expect(r.blocking).toEqual([])
    expect(r.unused).toEqual(['tar'])
  })
})

describe('.github/audit-allowlist.json', () => {
  const entries = JSON.parse(
    readFileSync(join(__dirname, '..', '.github', 'audit-allowlist.json'), 'utf8')
  ) as AllowEntry[]

  it('gives every entry a package, a reason and a YYYY-MM-DD date', () => {
    for (const e of entries) {
      expect(e.package).toMatch(/\S/)
      expect(e.reason.length).toBeGreaterThan(20)
      expect(e.advisories.length).toBeGreaterThan(0)
      for (const id of e.advisories)
        expect(id).toMatch(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/)
      expect(e.until).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(Number.isNaN(Date.parse(e.until))).toBe(false)
    }
  })
})
