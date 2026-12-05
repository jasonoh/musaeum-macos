/**
 * The CI Sonar gate — see `docs/security.md`.
 *
 *   node --experimental-strip-types scripts/sonar-security-gate.ts
 *
 * Runs after the SonarQube Cloud scan step in the `check` job. SonarQube
 * Cloud's free plan allows only the built-in "Sonar way" gate, which also
 * fails on coverage, duplication and every style issue; the design chose a
 * security-only gate (2026-12-04), so this is it: wait for the server to
 * finish the analysis the scan just submitted, then fail if the PR's new
 * code carries a security issue or a hotspot nobody has reviewed. PRs only: a
 * branch's "new code" defaults to everything since the first analysis (the
 * whole backlog), and a push to `main` has already merged. Sonar's own "Sonar way" verdict still
 * shows on the PR, as information; this script is what the ruleset trusts.
 *
 * Reads `.scannerwork/report-task.txt` (written by the scan) for the server,
 * project and task; `SONAR_TOKEN` and `PR_NUMBER` from the env.
 * Every API failure throws, so the step fails closed. Tested by
 * `test/sonar-security-gate.test.ts`.
 */
import { readFileSync } from 'fs'

export interface GateOptions {
  fetch: (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>
  sleep: (ms: number) => Promise<void>
  token: string
  host: string
  projectKey: string
  ceTaskId: string
  pullRequest: string
  /** How many times to ask whether the analysis has finished (default 60, 5 s apart). */
  maxPolls?: number
}

export interface GateResult {
  blocking: string[]
}

interface Paged {
  paging?: { pageIndex: number; pageSize: number; total: number }
}

interface SonarIssue {
  type?: string
  impacts?: { softwareQuality: string }[]
  component: string
  line?: number
  message: string
  rule: string
}

interface SonarHotspot {
  component: string
  line?: number
  message: string
  ruleKey?: string
}

const PAGE_SIZE = 500

export async function runSecurityGate(o: GateOptions): Promise<GateResult> {
  if (!o.pullRequest) throw new Error('the Sonar security gate runs on a PR; no PR number given')
  const get = async <T>(path: string, params: Record<string, string>): Promise<T> => {
    const url = `${o.host}${path}?${new URLSearchParams(params)}`
    const res = await o.fetch(url, { headers: { Authorization: `Bearer ${o.token}` } })
    if (!res.ok) throw new Error(`SonarQube Cloud ${path} answered ${res.status}`)
    return (await res.json()) as T
  }

  const maxPolls = o.maxPolls ?? 60
  let status = 'PENDING'
  for (let i = 0; i < maxPolls; i++) {
    const { task } = await get<{ task: { status: string } }>('/api/ce/task', { id: o.ceTaskId })
    status = task.status
    if (status !== 'PENDING' && status !== 'IN_PROGRESS') break
    if (i < maxPolls - 1) await o.sleep(5000)
  }
  if (status === 'PENDING' || status === 'IN_PROGRESS')
    return {
      blocking: [`SonarQube Cloud analysis ${o.ceTaskId} still ${status} after ${maxPolls} checks`]
    }
  if (status !== 'SUCCESS')
    return { blocking: [`SonarQube Cloud analysis ${o.ceTaskId} ended ${status}`] }

  // A PR's analysis holds only the issues its own changes raised.
  const scope = { pullRequest: o.pullRequest }

  const all = async <T>(
    path: string,
    params: Record<string, string>,
    key: string
  ): Promise<T[]> => {
    const out: T[] = []
    for (let p = 1; ; p++) {
      const page = await get<Paged & Record<string, unknown>>(path, {
        ...params,
        ...scope,
        ps: String(PAGE_SIZE),
        p: String(p)
      })
      const items = (page[key] as T[] | undefined) ?? []
      out.push(...items)
      const total = page.paging?.total ?? out.length
      if (items.length === 0 || out.length >= total) return out
    }
  }

  const where = (component: string, line?: number) =>
    `${component.slice(component.indexOf(':') + 1)}${line ? `:${line}` : ''}`

  const issues = await all<SonarIssue>(
    '/api/issues/search',
    { componentKeys: o.projectKey, resolved: 'false' },
    'issues'
  )
  const hotspots = await all<SonarHotspot>(
    '/api/hotspots/search',
    { projectKey: o.projectKey, status: 'TO_REVIEW' },
    'hotspots'
  )

  const blocking: string[] = []
  for (const i of issues) {
    const security =
      i.type === 'VULNERABILITY' || (i.impacts ?? []).some((m) => m.softwareQuality === 'SECURITY')
    if (security)
      blocking.push(`security issue ${where(i.component, i.line)} ${i.rule} — ${i.message}`)
  }
  for (const h of hotspots)
    blocking.push(
      `unreviewed hotspot ${where(h.component, h.line)} ${h.ruleKey ?? ''} — ${h.message}`
    )
  return { blocking }
}

function readReportTask(): Record<string, string> {
  const text = readFileSync('.scannerwork/report-task.txt', 'utf8')
  return Object.fromEntries(
    text
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
  )
}

async function main(): Promise<void> {
  const token = process.env.SONAR_TOKEN
  if (!token) throw new Error('SONAR_TOKEN is not set')
  const task = readReportTask()
  const result = await runSecurityGate({
    fetch: (url, init) => fetch(url, init),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    token,
    host: task.serverUrl ?? 'https://sonarcloud.io',
    projectKey: task.projectKey ?? '',
    ceTaskId: task.ceTaskId ?? '',
    pullRequest: process.env.PR_NUMBER ?? ''
  })
  for (const b of result.blocking) console.error(`BLOCKING: ${b}`)
  if (result.blocking.length) {
    console.error('Sonar security gate failed — see docs/security.md')
    process.exit(1)
  }
  console.log('Sonar security gate passed: no new security issues, no unreviewed hotspots')
}

if (process.argv[1]?.endsWith('sonar-security-gate.ts'))
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  })
