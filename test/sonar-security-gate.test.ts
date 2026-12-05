import { describe, expect, it } from 'vitest'
import { runSecurityGate, type GateOptions } from '../scripts/sonar-security-gate'

/**
 * The CI Sonar gate (`docs/security.md`). SonarQube Cloud's free plan allows
 * only the "Sonar way" quality gate, which also fails on coverage, duplication
 * and style; this script is the security-only gate the design chose instead.
 * After the scan it waits for the server to finish the analysis, then fails
 * if the PR's new code carries a security issue or an unreviewed hotspot.
 */

type Routes = Record<string, unknown[]>

/** A fake `fetch` that answers each API path from a queue of JSON bodies. */
function fakeFetch(routes: Routes, seen: string[] = []): GateOptions['fetch'] {
  return async (url: string) => {
    seen.push(url)
    const path = new URL(url).pathname
    const queue = routes[path]
    if (!queue || queue.length === 0) return new Response('not found', { status: 404 })
    const body = queue.length > 1 ? queue.shift() : queue[0]
    return new Response(JSON.stringify(body), { status: 200 })
  }
}

const done = { task: { status: 'SUCCESS' } }
const noIssues = { paging: { pageIndex: 1, pageSize: 500, total: 0 }, issues: [] }
const noHotspots = { paging: { pageIndex: 1, pageSize: 500, total: 0 }, hotspots: [] }

function options(routes: Routes, extra: Partial<GateOptions> = {}): GateOptions {
  return {
    fetch: fakeFetch(routes),
    sleep: async () => {},
    token: 't',
    host: 'https://sonarcloud.io',
    projectKey: 'jasonoh_musaeum-macos',
    ceTaskId: 'task-1',
    pullRequest: '42',
    ...extra
  }
}

describe('runSecurityGate', () => {
  it('passes a PR whose new code has no security issues and no unreviewed hotspots', async () => {
    const r = await runSecurityGate(
      options({
        '/api/ce/task': [done],
        '/api/issues/search': [noIssues],
        '/api/hotspots/search': [noHotspots]
      })
    )
    expect(r.blocking).toEqual([])
  })

  it('waits for the analysis to finish before reading results', async () => {
    const seen: string[] = []
    const r = await runSecurityGate({
      ...options({}),
      fetch: fakeFetch(
        {
          '/api/ce/task': [
            { task: { status: 'PENDING' } },
            { task: { status: 'IN_PROGRESS' } },
            done
          ],
          '/api/issues/search': [noIssues],
          '/api/hotspots/search': [noHotspots]
        },
        seen
      )
    })
    expect(r.blocking).toEqual([])
    expect(seen.filter((u) => u.includes('/api/ce/task'))).toHaveLength(3)
  })

  it('blocks when the analysis itself failed on the server', async () => {
    const r = await runSecurityGate(options({ '/api/ce/task': [{ task: { status: 'FAILED' } }] }))
    expect(r.blocking).toEqual(['SonarQube Cloud analysis task-1 ended FAILED'])
  })

  it('blocks a new vulnerability (standard experience: type)', async () => {
    const issues = {
      paging: { pageIndex: 1, pageSize: 500, total: 1 },
      issues: [
        {
          type: 'VULNERABILITY',
          component: 'p:src/a.ts',
          line: 3,
          message: 'SQL injection',
          rule: 'ts:S3649'
        }
      ]
    }
    const r = await runSecurityGate(
      options({
        '/api/ce/task': [done],
        '/api/issues/search': [issues],
        '/api/hotspots/search': [noHotspots]
      })
    )
    expect(r.blocking).toEqual(['security issue src/a.ts:3 ts:S3649 — SQL injection'])
  })

  it('blocks a new issue whose impact is on security (MQR experience: impacts)', async () => {
    const issues = {
      paging: { pageIndex: 1, pageSize: 500, total: 1 },
      issues: [
        {
          type: 'CODE_SMELL',
          impacts: [{ softwareQuality: 'SECURITY', severity: 'HIGH' }],
          component: 'p:sidecar/x.py',
          line: 9,
          message: 'Weak hash',
          rule: 'python:S4790'
        }
      ]
    }
    const r = await runSecurityGate(
      options({
        '/api/ce/task': [done],
        '/api/issues/search': [issues],
        '/api/hotspots/search': [noHotspots]
      })
    )
    expect(r.blocking).toEqual(['security issue sidecar/x.py:9 python:S4790 — Weak hash'])
  })

  it('lets a non-security issue through', async () => {
    const issues = {
      paging: { pageIndex: 1, pageSize: 500, total: 1 },
      issues: [
        {
          type: 'CODE_SMELL',
          impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'LOW' }],
          component: 'p:src/a.ts',
          line: 1,
          message: 'Rename this',
          rule: 'ts:S100'
        }
      ]
    }
    const r = await runSecurityGate(
      options({
        '/api/ce/task': [done],
        '/api/issues/search': [issues],
        '/api/hotspots/search': [noHotspots]
      })
    )
    expect(r.blocking).toEqual([])
  })

  it('blocks an unreviewed security hotspot', async () => {
    const hotspots = {
      paging: { pageIndex: 1, pageSize: 500, total: 1 },
      hotspots: [
        {
          component: 'p:electron/main/x.ts',
          line: 7,
          message: 'Make sure this is safe',
          ruleKey: 'ts:S5332'
        }
      ]
    }
    const r = await runSecurityGate(
      options({
        '/api/ce/task': [done],
        '/api/issues/search': [noIssues],
        '/api/hotspots/search': [hotspots]
      })
    )
    expect(r.blocking).toEqual([
      'unreviewed hotspot electron/main/x.ts:7 ts:S5332 — Make sure this is safe'
    ])
  })

  it('asks the API about the PR only', async () => {
    const pr: string[] = []
    await runSecurityGate({
      ...options({}),
      fetch: fakeFetch(
        {
          '/api/ce/task': [done],
          '/api/issues/search': [noIssues],
          '/api/hotspots/search': [noHotspots]
        },
        pr
      )
    })
    const issuesPr = new URL(pr.find((u) => u.includes('/api/issues/search'))!)
    expect(issuesPr.searchParams.get('pullRequest')).toBe('42')
    expect(issuesPr.searchParams.get('resolved')).toBe('false')
    const hotspotsPr = new URL(pr.find((u) => u.includes('/api/hotspots/search'))!)
    expect(hotspotsPr.searchParams.get('status')).toBe('TO_REVIEW')
    expect(hotspotsPr.searchParams.get('pullRequest')).toBe('42')
  })

  /**
   * A branch's "new code" is, by default, everything since the project's first
   * analysis — the whole backlog (58 security issues on 2026-12-04) — and a
   * push to `main` has already merged, so there is nothing left to block. CI
   * runs the gate on PRs only; called without one, it refuses.
   */
  it('refuses to run without a PR number', async () => {
    await expect(
      runSecurityGate(options({ '/api/ce/task': [done] }, { pullRequest: '' }))
    ).rejects.toThrow(/PR/)
  })

  it('reads every page of results', async () => {
    const vuln = (n: number) => ({
      type: 'VULNERABILITY',
      component: `p:f${n}.ts`,
      line: n,
      message: 'm',
      rule: 'r'
    })
    const r = await runSecurityGate(
      options({
        '/api/ce/task': [done],
        '/api/issues/search': [
          { paging: { pageIndex: 1, pageSize: 1, total: 2 }, issues: [vuln(1)] },
          { paging: { pageIndex: 2, pageSize: 1, total: 2 }, issues: [vuln(2)] }
        ],
        '/api/hotspots/search': [noHotspots]
      })
    )
    expect(r.blocking).toHaveLength(2)
  })

  it('fails closed when the API answers with an error', async () => {
    await expect(runSecurityGate(options({ '/api/ce/task': [done] }))).rejects.toThrow(/404/)
  })

  it('gives up waiting after the attempt limit rather than hanging CI', async () => {
    const r = await runSecurityGate(
      options({ '/api/ce/task': [{ task: { status: 'IN_PROGRESS' } }] }, { maxPolls: 3 })
    )
    expect(r.blocking).toEqual(['SonarQube Cloud analysis task-1 still IN_PROGRESS after 3 checks'])
  })
})
