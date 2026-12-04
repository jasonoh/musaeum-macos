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

function report(vulns: Record<string, string>): NpmAuditReport {
  return {
    vulnerabilities: Object.fromEntries(
      Object.entries(vulns).map(([name, severity]) => [name, { name, severity }])
    )
  }
}

const entry = (pkg: string, until: string): AllowEntry => ({
  package: pkg,
  reason: 'build-time only',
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
      expect(e.until).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(Number.isNaN(Date.parse(e.until))).toBe(false)
    }
  })
})
