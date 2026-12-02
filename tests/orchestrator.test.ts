import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { SreIncidentOrchestrator } from '../src/orchestrator.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SreIncidentOrchestrator', () => {
  it('persists incidents atomically and degrades gracefully when optional workbenchAnalytics and schedule are absent', async () => {
    const dshHome = makeTempDir('dsh-sre-home-')
    const workspaceRoot = makeTempDir('dsh-sre-ws-')
    const ctx = new Context()
    const orchestrator = new SreIncidentOrchestrator(ctx, {
      dshHome,
      workspaceRoot,
      dedupWindowMs: 300_000,
    })

    const caps = orchestrator.discoverCapabilities()
    expect(caps.workbenchAnalytics).toBe(false)
    expect(caps.schedule).toBe(false)
    expect(caps.subagentAcp).toBe(false)
    expect(caps.connectorOwl).toBe(false)
    expect(caps.connectorOtelProm).toBe(false)

    // Ingest firing P1 alert + duplicate storm alert
    const first = await orchestrator.ingestAlerts({
      source: 'manual',
      service: 'payments-api',
      severity: 'P1',
      title: 'Stripe webhook 500s',
      summary: '500 rate at 12%',
      fingerprint: 'fp-pay-500',
    })
    expect(first.created).toBe(1)
    expect(first.suppressed).toBe(0)
    const incidentId = first.items[0]!.incident.id

    const storm = await orchestrator.ingestAlerts({
      source: 'manual',
      service: 'payments-api',
      severity: 'P1',
      title: 'Stripe webhook 500s',
      summary: '500 rate at 14%',
      fingerprint: 'fp-pay-500',
    })
    expect(storm.created).toBe(0)
    expect(storm.suppressed).toBe(1)
    expect(storm.items[0]!.incident.suppressedCount).toBe(1)
    expect(storm.items[0]!.incident.occurrenceCount).toBe(2)

    // Write RCA Markdown report gracefully
    const rcaResult = await orchestrator.writeRcaReport({
      incidentId,
      timeRange: '2026-12-02T06:45Z..07:15Z',
      toolsUsed: ['owl_exec_readonly', 'acp_readonly_run'],
      rootCause: 'Missing nil check on Stripe invoice.payment_failed payload',
      confidence: 0.92,
      evidenceSummary: ['payments-api panic at handler.go:142', 'HTTP 500 spike matches deploy #481'],
      inferences: ['Upstream webhook schema added optional field'],
      suspectedFiles: ['internal/webhook/handler.go'],
      rollbackPlan: 'Revert deploy #481 via helm rollback payments-api 480',
      reportDir: 'owl-reports',
    })
    expect(rcaResult.report.reportPath).toMatch(/^\.\/owl-reports\/.*-rca\.md$/)
    const absReport = path.join(workspaceRoot, rcaResult.report.reportPath)
    const md = readFileSync(absReport, 'utf8')
    expect(md).toContain('Missing nil check on Stripe invoice.payment_failed payload')
    expect(md).toContain('internal/webhook/handler.go')

    // Schedule post-verify degrades gracefully without schedule service
    const verifyRes = await orchestrator.schedulePostVerify({
      incidentId,
      afterSeconds: 1800,
    })
    expect(verifyRes.scheduled).toBe(false)
    expect(verifyRes.degraded).toBe(true)
    expect(verifyRes.reason).toBe('schedule_service_unavailable')
    expect(verifyRes.afterSeconds).toBe(1800)

    // Reload from fresh orchestrator instance reading the same atomic store
    const orchestratorReloaded = new SreIncidentOrchestrator(new Context(), { dshHome, workspaceRoot })
    const listed = await orchestratorReloaded.listIncidents()
    expect(listed.counts.total).toBe(1)
    expect(listed.counts.verifying).toBe(1)
    expect(listed.incidents[0]?.rcaReport?.confidence).toBe(0.92)
    expect(listed.incidents[0]?.suppressedCount).toBe(1)
  })

  it('syncs optional workbenchAnalytics Kanban cards and schedule post-verify jobs when bound', async () => {
    const dshHome = makeTempDir('dsh-sre-home-')
    const workspaceRoot = makeTempDir('dsh-sre-ws-')
    const ctx = new Context()

    const boardCreated: Array<Record<string, unknown>> = []
    const boardUpdated: Array<Record<string, unknown>> = []
    const scheduledCalls: Array<{ sessionId: string; request: Record<string, unknown> }> = []

    class MockWorkbenchAnalytics extends Service {
      constructor(c: Context) {
        super(c, 'workbenchAnalytics')
      }
      async createBoardTask(input: Record<string, unknown>) {
        boardCreated.push(input)
        return { id: `tb-${boardCreated.length}` }
      }
      async updateBoardTask(input: Record<string, unknown>) {
        boardUpdated.push(input)
        return { id: String(input.id) }
      }
    }

    class MockSchedule extends Service {
      constructor(c: Context) {
        super(c, 'schedule')
      }
      async create(sessionId: string, request: Record<string, unknown>) {
        scheduledCalls.push({ sessionId, request })
        return { id: 'sched-post-1' }
      }
    }

    class MockSubagentAcp extends Service {
      constructor(c: Context) {
        super(c, 'subagentAcp')
      }
    }
    class MockConnectorOwl extends Service {
      constructor(c: Context) {
        super(c, 'connectorOwl')
      }
    }
    class MockConnectorOtelProm extends Service {
      constructor(c: Context) {
        super(c, 'connectorOtelProm')
      }
    }

    ctx.plugin(MockWorkbenchAnalytics)
    ctx.plugin(MockSchedule)
    ctx.plugin(MockSubagentAcp)
    ctx.plugin(MockConnectorOwl)
    ctx.plugin(MockConnectorOtelProm)

    const orchestrator = new SreIncidentOrchestrator(ctx, { dshHome, workspaceRoot })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const caps = orchestrator.discoverCapabilities()
    expect(caps).toMatchObject({
      subagentAcp: true,
      connectorOwl: true,
      connectorOtelProm: true,
      workbenchAnalytics: true,
      schedule: true,
    })

    // P0 -> todo; P3 -> backlog
    const ingested = await orchestrator.ingestAlerts({
      version: '4',
      alerts: [
        {
          status: 'firing',
          fingerprint: 'fp-p0',
          labels: { alertname: 'ApiDown', severity: 'critical', service: 'edge-proxy' },
          annotations: { summary: 'All edge nodes unreachable' },
        },
        {
          status: 'firing',
          fingerprint: 'fp-p3',
          labels: { alertname: 'DiskNotice', severity: 'info', service: 'log-archive' },
          annotations: { summary: 'Archive disk at 72%' },
        },
      ],
    })

    expect(ingested.created).toBe(2)
    expect(boardCreated).toHaveLength(2)
    expect(boardCreated[0]?.status).toBe('todo')
    expect(boardCreated[1]?.status).toBe('backlog')

    const p0IncidentId = ingested.items[0]!.incident.id

    // Move to investigating -> in_progress
    await orchestrator.transitionIncident(p0IncidentId, { status: 'investigating' })
    expect(boardUpdated.at(-1)).toMatchObject({ id: 'tb-1', status: 'in_progress' })

    // Schedule delayed post-verify -> schedule.create called with after_seconds: 600
    const schedRes = await orchestrator.schedulePostVerify({
      incidentId: p0IncidentId,
      afterSeconds: 600,
      prUrl: 'https://github.com/ai-workspace-lab/edge-proxy/pull/42',
    })
    expect(schedRes).toMatchObject({
      incidentId: p0IncidentId,
      scheduled: true,
      degraded: false,
      afterSeconds: 600,
      scheduleId: 'sched-post-1',
    })
    expect(scheduledCalls).toHaveLength(1)
    expect(scheduledCalls[0]?.request).toMatchObject({
      after_seconds: 600,
    })

    // Verify pass -> resolved -> done; verify fail -> failed -> failed
    await orchestrator.transitionIncident(p0IncidentId, { status: 'resolved' })
    expect(boardUpdated.at(-1)).toMatchObject({ id: 'tb-1', status: 'done' })

    const p3IncidentId = ingested.items[1]!.incident.id
    await orchestrator.transitionIncident(p3IncidentId, { status: 'failed', lastError: 'Post-verify SLO breach' })
    expect(boardUpdated.at(-1)).toMatchObject({ id: 'tb-2', status: 'failed' })
  })

  it('resolves webhook HMAC secrets from Vault KV v2 when connectors + credentials (vault-server) are bound', async () => {
    const dshHome = makeTempDir('dsh-sre-home-')
    const ctx = new Context()
    const fetchedUrls: Array<{ url: string; token: string | null }> = []

    class MockConnectors extends Service {
      constructor(c: Context) {
        super(c, 'connectors')
      }
      getInstanceSettings(id: string) {
        if (id === 'vault-server') {
          return { enabled: true, baseUrl: 'https://vault.internal:8200', namespace: 'admin/prod' }
        }
        return undefined
      }
    }

    class MockCredentials extends Service {
      constructor(c: Context) {
        super(c, 'credentials')
      }
      async readRecord(key: string) {
        if (key === 'connectors/vault-server') {
          return { kind: 'api-key', key: 'hvs.test-vault-token' }
        }
        return undefined
      }
    }

    ctx.plugin(MockConnectors)
    ctx.plugin(MockCredentials)
    await new Promise((resolve) => setTimeout(resolve, 0))

    const orchestrator = new SreIncidentOrchestrator(
      ctx,
      { dshHome, vaultScope: 'sit' },
      {
        fetchFn: async (input, init) => {
          const url = String(input)
          const headers = new Headers(init?.headers)
          fetchedUrls.push({ url, token: headers.get('X-Vault-Token') })
          return new Response(
            JSON.stringify({ data: { data: { secret: 'vault-hmac-secret-123' } } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      },
    )

    const resolved = await orchestrator.lookupWebhookSecret('alertmanager')
    expect(resolved).toBe('vault-hmac-secret-123')
    expect(fetchedUrls).toEqual([
      {
        url: 'https://vault.internal:8200/v1/kv/data/sit/svc.plus/services/sre-agent-loop/webhooks/alertmanager',
        token: 'hvs.test-vault-token',
      },
    ])
  })
})
