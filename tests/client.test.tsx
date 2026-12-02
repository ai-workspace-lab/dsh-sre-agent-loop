import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as clientPlugin from '../src/client/index.js'
import { createHttpSreTransport } from '../src/client/transport.js'
import {
  createDrillAlertPayload,
  VirtualOpsTeamSection,
} from '../src/client/VirtualOpsTeamSection.js'
import { SRE_CLOSED_LOOP_PROFILE, SRE_TOOL_POLICIES } from '../src/profiles.js'
import type { IncidentRecord, SreLoopStatus } from '../src/types.js'

function buildSampleStatus(): SreLoopStatus {
  return {
    plugin: '@ai-workspace-lab/dsh-sre-agent-loop',
    service: 'sreAgentLoop',
    dshHome: '/tmp/dsh-home',
    dedupWindowMs: 300_000,
    capabilities: {
      subagentAcp: true,
      connectorOwl: true,
      connectorOtelProm: false,
      workbenchAnalytics: true,
      connectors: true,
      credentials: false,
      schedule: true,
      tools: true,
      webServer: true,
    },
    incidentCounts: {
      triaging: 1,
      investigating: 2,
      repairing: 1,
      awaiting_human_review: 1,
      verifying: 0,
      resolved: 4,
      failed: 1,
      total: 10,
    },
    loadedProfiles: ['sre-closed-loop'],
  }
}

function buildSampleIncidents(): readonly IncidentRecord[] {
  return [
    {
      id: 'inc-p0-1',
      fingerprint: 'fp-p0-1',
      source: 'alertmanager',
      severity: 'P0',
      service: 'payment-gateway',
      title: 'HTTP 502 spike on /v1/charge',
      summary: 'Upstream timeout burst',
      status: 'awaiting_human_review',
      suppressedCount: 7,
      occurrenceCount: 8,
      firstSeenAt: '2026-12-02T10:00:00.000Z',
      lastSeenAt: '2026-12-02T10:12:00.000Z',
      createdAtMs: 1_764_669_600_000,
      updatedAtMs: 1_764_670_320_000,
      labels: { env: 'prod', service: 'payment-gateway' },
      annotations: { summary: 'Upstream timeout burst' },
      boardTaskId: 'tb-sre-409',
    },
    {
      id: 'inc-p2-2',
      fingerprint: 'fp-p2-2',
      source: 'owl',
      severity: 'P2',
      service: 'search-indexer',
      title: 'Slow shard rebalance latency',
      summary: 'p99 > 900ms',
      status: 'investigating',
      suppressedCount: 2,
      occurrenceCount: 3,
      firstSeenAt: '2026-12-02T09:50:00.000Z',
      lastSeenAt: '2026-12-02T10:05:00.000Z',
      createdAtMs: 1_764_669_000_000,
      updatedAtMs: 1_764_669_900_000,
      labels: { env: 'prod', service: 'search-indexer' },
      annotations: {},
    },
  ]
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('dsh-sre-agent-loop client UI & Cordis plugin', () => {
  it('renders VirtualOpsTeamSection SSR HTML with 4-Bot DAG, 9 capabilities, 7 state counters, and incidents', () => {
    const html = renderToStaticMarkup(
      createElement(VirtualOpsTeamSection, {
        initialStatus: buildSampleStatus(),
        initialProfile: SRE_CLOSED_LOOP_PROFILE,
        initialIncidents: buildSampleIncidents(),
      }),
    )

    // Header card & action buttons
    expect(html).toContain('虚拟 AI 运维团队 · 观测驱动闭环')
    expect(html).toContain('sre-closed-loop')
    expect(html).toContain('启动 4-Bot SRE 闭环')
    expect(html).not.toContain('模拟告警演练')
    expect(html).toContain('打开工作台看板')
    expect(html).toContain('刷新')

    // 4-Bot DAG nodes, roles, tool policies, and reviewPolicy
    expect(html).toContain('③ Alert Bot')
    expect(html).toContain('t1-triage')
    expect(html).toContain('② OPS Bot')
    expect(html).toContain('t2-rca')
    expect(html).toContain('④ CodeAgent Bot')
    expect(html).toContain('t3-repair')
    expect(html).toContain('① SRE 领航员')
    expect(html).toContain('t4-review')
    expect(html).toContain('sre-alert-oncall')
    expect(html).toContain('sre-ops-readonly')
    expect(html).toContain('sre-acp-worktree')
    expect(html).toContain('Alert Triage &amp; Storm Deduplication Specialist (read-only)')
    expect(html).toContain('Read-only Observability RCA &amp; Review Specialist')
    expect(html).toContain('Isolated Worktree Repair &amp; Verification Specialist')
    expect(html).toContain('codeMaxRounds: 3')
    expect(html).toContain('maxRepairAttempts: 2')

    // 9 host optional capability badges (green active vs muted)
    const capKeys = [
      'subagentAcp',
      'connectorOwl',
      'connectorOtelProm',
      'workbenchAnalytics',
      'connectors',
      'credentials',
      'schedule',
      'tools',
      'webServer',
    ] as const
    for (const key of capKeys) {
      expect(html).toContain(`data-sre-capability="${key}"`)
    }
    expect(html).toContain('data-sre-capability="subagentAcp" data-enabled="true"')
    expect(html).toContain('data-sre-capability="connectorOtelProm" data-enabled="false"')
    expect(html).toContain('data-sre-capability="credentials" data-enabled="false"')

    // 7 incident state counters
    expect(html).toContain('分诊中')
    expect(html).toContain('诊断中')
    expect(html).toContain('修复中')
    expect(html).toContain('待人审')
    expect(html).toContain('回检中')
    expect(html).toContain('已解决')
    expect(html).toContain('已失败')

    // Incident rows (severity, service, title, source, suppressed count, status, boardTaskId)
    expect(html).toContain('data-sre-incident-severity="P0"')
    expect(html).toContain('payment-gateway')
    expect(html).toContain('HTTP 502 spike on /v1/charge')
    expect(html).toContain('来源: alertmanager')
    expect(html).toContain('抑制次数: 7')
    expect(html).toContain('tb-sre-409')
    expect(html).toContain('data-sre-incident-severity="P2"')
    expect(html).toContain('search-indexer')
    expect(html).toContain('来源: owl')
  })

  it('calls exact /plugins/sre-agent-loop/* HTTP endpoints without hardcoded sibling plugin fetches', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    const sampleStatus = buildSampleStatus()
    const sampleIncidents = buildSampleIncidents()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        calls.push({
          url,
          method,
          body: typeof init?.body === 'string' ? init.body : undefined,
        })

        let payload: unknown = {}
        if (url === '/plugins/sre-agent-loop/status') {
          payload = { status: sampleStatus }
        } else if (url === '/plugins/sre-agent-loop/profile') {
          payload = { profile: SRE_CLOSED_LOOP_PROFILE, toolPolicies: SRE_TOOL_POLICIES }
        } else if (url.startsWith('/plugins/sre-agent-loop/incidents')) {
          payload = { incidents: sampleIncidents, counts: sampleStatus.incidentCounts }
        } else if (url === '/plugins/sre-agent-loop/alerts' && method === 'POST') {
          payload = { received: 1, created: 1, updated: 0, suppressed: 0, items: [] }
        }

        return {
          ok: true,
          status: 200,
          json: async () => payload,
        } as Response
      }),
    )

    const transport = createHttpSreTransport()
    const status = await transport.getStatus()
    const profileRes = await transport.getProfile()
    const incidentsRes = await transport.listIncidents({ status: 'awaiting_human_review' })
    const drillPayload = createDrillAlertPayload('2026-12-02T10:30:00.000Z')
    const ingestRes = await transport.ingestAlert(drillPayload)

    expect(status.plugin).toBe('@ai-workspace-lab/dsh-sre-agent-loop')
    expect(profileRes.profile.id).toBe('sre-closed-loop')
    expect(incidentsRes.incidents).toHaveLength(2)
    expect(ingestRes.created).toBe(1)

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /plugins/sre-agent-loop/status',
      'GET /plugins/sre-agent-loop/profile',
      'GET /plugins/sre-agent-loop/incidents?status=awaiting_human_review',
      'POST /plugins/sre-agent-loop/alerts',
    ])
    expect(JSON.parse(calls[3]!.body!)).toMatchObject({
      status: 'firing',
      alerts: [{ status: 'firing', labels: { service: 'sre-drill-target' } }],
    })
  })

  it('mounts cleanly in Cordis Context with MockSlots + optional MockLayout/MockUiWorkspace', async () => {
    expect(clientPlugin.inject).toEqual(['slots'])

    const ctx = new Context()
    const registered: Array<{
      options: Record<string, unknown>
      component: (props: Record<string, unknown>) => ReactElement | null
    }> = []
    const selectedPanels: Array<string | null> = []
    let startedSessions = 0

    class MockSlots extends Service {
      constructor(c: Context) {
        super(c, 'slots')
      }
      inject(_name: string, factory: () => () => void) {
        return factory()
      }
      register(
        options: Record<string, unknown>,
        component: (props: Record<string, unknown>) => ReactElement | null,
      ) {
        registered.push({ options, component })
        return () => {}
      }
    }

    class MockLayout extends Service {
      constructor(c: Context) {
        super(c, 'layout')
      }
      selectPanel(panelId: string | null) {
        selectedPanels.push(panelId)
      }
    }

    class MockUiWorkspace extends Service {
      constructor(c: Context) {
        super(c, 'uiWorkspace')
      }
      startSession() {
        startedSessions += 1
      }
    }

    ctx.plugin(MockSlots)
    ctx.plugin(MockLayout)
    ctx.plugin(MockUiWorkspace)
    ctx.plugin(clientPlugin)
    await new Promise((r) => setTimeout(r, 20))

    const entry = registered.find((r) => r.options.name === 'bot-team.sections')
    expect(entry).toBeDefined()
    expect(entry?.options).toMatchObject({
      name: 'bot-team.sections',
      id: 'sre-virtual-ops-team',
      order: 10,
    })

    const element = entry!.component({}) as ReactElement<{
      onStartLoop?: () => void
      onOpenWorkbench?: () => void
    }>
    expect(element).not.toBeNull()
    element.props.onOpenWorkbench?.()
    expect(selectedPanels).toContain('workbench-analytics')

    element.props.onStartLoop?.()
    expect(startedSessions).toBe(1)
    expect(selectedPanels).toContain(null)
  })

  it('mounts cleanly in Cordis Context when optional layout and uiWorkspace services are omitted', async () => {
    const ctx = new Context()
    const registered: Array<{
      options: Record<string, unknown>
      component: (props: Record<string, unknown>) => ReactElement | null
    }> = []

    class MockSlots extends Service {
      constructor(c: Context) {
        super(c, 'slots')
      }
      inject(_name: string, factory: () => () => void) {
        return factory()
      }
      register(
        options: Record<string, unknown>,
        component: (props: Record<string, unknown>) => ReactElement | null,
      ) {
        registered.push({ options, component })
        return () => {}
      }
    }

    ctx.plugin(MockSlots)
    ctx.plugin(clientPlugin)
    await new Promise((r) => setTimeout(r, 20))

    const entry = registered.find(
      (r) => r.options.name === 'bot-team.sections' && r.options.id === 'sre-virtual-ops-team',
    )
    expect(entry).toBeDefined()

    const element = entry!.component({}) as ReactElement<{
      onStartLoop?: () => void
      onOpenWorkbench?: () => void
    }>
    expect(() => element.props.onStartLoop?.()).not.toThrow()
    expect(() => element.props.onOpenWorkbench?.()).not.toThrow()
  })
})
