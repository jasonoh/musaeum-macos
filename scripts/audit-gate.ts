/**
 * The CI `audit` job's npm gate — see `docs/security.md`.
 *
 *   npm audit --json | node --experimental-strip-types scripts/audit-gate.ts
 *
 * Fails (exit 1) on any high or critical advisory, unless
 * `.github/audit-allowlist.json` names the package with a reason and an
 * `until` date that has not passed. `npm audit` alone has no way to accept a
 * known, reasoned exception, and without one a single advisory with no
 * compatible fix (tar 7 under node-gyp, 2026-12-04) keeps the gate red until
 * people learn to ignore it. Tested by `test/audit-gate.test.ts`.
 */
import { readFileSync } from 'fs'
import { join } from 'path'

export interface NpmAuditReport {
  vulnerabilities?: Record<string, { name: string; severity: string }>
  /** Present instead of `vulnerabilities` when `npm audit` could not run. */
  error?: { code?: string; summary?: string }
}

export interface AllowEntry {
  package: string
  reason: string
  /** YYYY-MM-DD, inclusive: the last day the exception holds. */
  until: string
}

export interface AuditVerdict {
  blocking: string[]
  allowed: string[]
  unused: string[]
}

const BLOCKING = new Set(['high', 'critical'])

/** `today` is YYYY-MM-DD; dates compare as strings in that form. */
export function evaluateAudit(
  report: NpmAuditReport,
  allowlist: AllowEntry[],
  today: string
): AuditVerdict {
  const verdict: AuditVerdict = { blocking: [], allowed: [], unused: [] }
  // An audit that could not run is not a clean audit.
  if (!report.vulnerabilities) {
    const why = [report.error?.code, report.error?.summary].filter(Boolean).join(' ')
    verdict.blocking.push(`npm audit returned no report: ${why || 'unknown error'}`)
    return verdict
  }
  const vulns = Object.values(report.vulnerabilities)
  for (const v of vulns) {
    if (!BLOCKING.has(v.severity)) continue
    const label = `${v.name} (${v.severity})`
    const allow = allowlist.find((e) => e.package === v.name)
    if (!allow) verdict.blocking.push(label)
    else if (allow.until < today)
      verdict.blocking.push(`${label} — allowlist entry expired ${allow.until}`)
    else verdict.allowed.push(`${label} until ${allow.until}`)
  }
  for (const e of allowlist) {
    if (!vulns.some((v) => v.name === e.package && BLOCKING.has(v.severity)))
      verdict.unused.push(e.package)
  }
  return verdict
}

function main(): void {
  const report = JSON.parse(readFileSync(0, 'utf8')) as NpmAuditReport
  const allowlist = JSON.parse(
    readFileSync(join(process.cwd(), '.github', 'audit-allowlist.json'), 'utf8')
  ) as AllowEntry[]
  const today = new Date().toISOString().slice(0, 10)
  const v = evaluateAudit(report, allowlist, today)
  for (const a of v.allowed) console.log(`allowed: ${a}`)
  for (const u of v.unused) console.log(`unused allowlist entry (remove it): ${u}`)
  for (const b of v.blocking) console.error(`BLOCKING: ${b}`)
  if (v.blocking.length) {
    console.error('npm audit gate failed — see docs/security.md')
    process.exit(1)
  }
  console.log('npm audit gate passed')
}

if (process.argv[1]?.endsWith('audit-gate.ts')) main()
