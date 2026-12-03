import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SreIncidentOrchestrator, canTransitionIncident } from '../src/orchestrator.js'
import { applySreAgentLoopTools } from '../src/tools.js'
import {
  SreWorkflowController,
  applySreWorkflowHooks,
} from '../src/workflow-guard.js'

describe('SreWorkflowController & deterministic workflow state machine', () => {
  let tempDir: string
  let dshHome: string
  let workspaceRoot: string

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'sre-wf-guard-'))
    dshHome = path.join(tempDir, 'dsh-home')
    workspaceRoot = path.join(tempDir, 'workspace')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('enforces valid finite-state transitions on IncidentRecord and rejects illegal jumps', async () => {
    expect(canTransitionIncident('triaging', 'investigating')).toBe(true)
    expect(canTransitionIncident('triaging', 'awaiting_human_review')).toBe(true)
    expect(canTransitionIncident('triaging', 'verifying')).toBe(false)
    expect(canTransitionIncident('resolved', 'repairing')).toBe(false)

    const orchestrator = new SreIncidentOrchestrator(new Context(), {
      dshHome,
      workspaceRoot,
    })
    const ingested = await orchestrator.ingestAlerts({
      source: 'manual',
      service: 'edge-gateway',
      severity: 'P1',
      title: '502 spike',
      summary: '502 error rate 8%',
      fingerprint: 'fp-edge-502',
    })
    const incidentId = ingested.items[0]!.incident.id

    await expect(
      orchestrator.transitionIncident(incidentId, { status: 'verifying' }),
    ).rejects.toMatchObject({ code: 'invalid_state_transition' })
  })

  it('short-circuits incident to awaiting_human_review and hard-blocks acp_worktree_repair when RCA is non-actionable', async () => {
    const orchestrator = new SreIncidentOrchestrator(new Context(), {
      dshHome,
      workspaceRoot,
    })
    const controller = new SreWorkflowController(orchestrator, {
      maxRepairAttempts: 2,
    })

    const ingested = await orchestrator.ingestAlerts({
      source: 'manual',
      service: 'ingress-prod',
      severity: 'P1',
      title: 'Edge 504 spike',
      summary: '504 rate up',
      fingerprint: 'fp-edge-504',
    })
    const incidentId = ingested.items[0]!.incident.id

    const rcaRes = await orchestrator.writeRcaReport({
      incidentId,
      timeRange: 'last-15m',
      toolsUsed: ['acp_readonly_run'],
      rootCause: 'Live telemetry returned 401; static ingress config shows healthy timeouts',
      confidence: 0.35,
      evidenceSummary: ['Owl returned 401 InvalidAPIKey'],
      inferences: ['Cannot confirm active proxy defect without live metrics'],
      suspectedFiles: [],
      rollbackPlan: 'No changes required',
    })

    expect(rcaRes.report.repairActionable).toBe(false)
    expect(rcaRes.report.evidenceStatus).toBe('insufficient_evidence')
    expect(rcaRes.incident?.status).toBe('awaiting_human_review')

    const denial = controller.checkPreExecute({
      name: 'acp_worktree_repair',
      arguments: { repoPath: workspaceRoot, prompt: 'guess a fix' },
      agent: { id: 'member-fixer-1' },
    })
    expect(denial).toBeDefined()
    expect(denial?.reason).toMatch(/SRE_REPAIR_GATE_SHORT_CIRCUIT/)
  })

  it('allows acp_worktree_repair when RCA is actionable up to maxRepairAttempts, then hard-blocks loop', async () => {
    const orchestrator = new SreIncidentOrchestrator(new Context(), {
      dshHome,
      workspaceRoot,
    })
    const controller = new SreWorkflowController(orchestrator, {
      maxRepairAttempts: 2,
    })

    const ingested = await orchestrator.ingestAlerts({
      source: 'manual',
      service: 'ingress-prod',
      severity: 'P1',
      title: 'Upstream timeout',
      summary: '504 timeout at 5s',
      fingerprint: 'fp-timeout-5s',
    })
    const incidentId = ingested.items[0]!.incident.id

    const rcaRes = await orchestrator.writeRcaReport({
      incidentId,
      timeRange: 'last-15m',
      toolsUsed: ['owl_exec_readonly'],
      rootCause: 'Traefik ServersTransport responseHeaderTimeout is 2s (< upstream p99 4.5s)',
      confidence: 0.9,
      evidenceSummary: ['504s cluster at 2001ms'],
      inferences: ['Timeout misconfigured in ingress-prod'],
      suspectedFiles: ['services/prod-k3s-v6/ingress-prod/servers-transport.yaml'],
      rollbackPlan: 'Revert servers-transport.yaml timeout to 2s',
    })

    expect(rcaRes.report.repairActionable).toBe(true)
    expect(rcaRes.report.evidenceStatus).toBe('actionable')
    expect(rcaRes.incident?.status).toBe('repairing')

    const exec1 = {
      name: 'acp_worktree_repair',
      arguments: { incidentId, prompt: 'attempt 1' },
      agent: { id: 'fixer-1' },
    }
    expect(controller.checkPreExecute(exec1)).toBeUndefined()
    controller.observePostExecute(exec1, {
      isError: true,
      content: [{ type: 'text', text: 'check failed' }],
    })

    const exec2 = {
      name: 'acp_worktree_repair',
      arguments: { incidentId, prompt: 'attempt 2 with updated test' },
      agent: { id: 'fixer-1' },
    }
    expect(controller.checkPreExecute(exec2)).toBeUndefined()
    controller.observePostExecute(exec2, {
      isError: true,
      content: [{ type: 'text', text: 'check failed again' }],
    })

    const exec3 = {
      name: 'acp_worktree_repair',
      arguments: { incidentId, prompt: 'attempt 3 loop' },
      agent: { id: 'fixer-1' },
    }
    const denial = controller.checkPreExecute(exec3)
    expect(denial).toBeDefined()
    expect(denial?.reason).toMatch(/SRE_MAX_REPAIR_ATTEMPTS_EXCEEDED/)
  })

  it('trips backend circuit breaker immediately on 401 / soft InvalidAPIKey / unconfigured endpoint', () => {
    let nowMs = 1_000_000
    const orchestrator = new SreIncidentOrchestrator(
      new Context(),
      { dshHome, workspaceRoot },
      { nowFn: () => nowMs },
    )
    const controller = new SreWorkflowController(orchestrator, {
      nowFn: () => nowMs,
      circuitCooldownMs: 60_000,
    })

    const owlCall = {
      name: 'owl_exec_readonly',
      arguments: { toolName: 'owl.data.show_dql_namespace', params: {} },
      agent: { id: 'ops-1' },
    }
    expect(controller.checkPreExecute(owlCall)).toBeUndefined()

    // Owl CLI exits 0 but JSON body contains soft error ft.InvalidAPIKey (401)
    controller.observePostExecute(owlCall, {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: { code: 'ft.InvalidAPIKey', status: 401, message: 'Invalid API Key' },
          }),
        },
      ],
    })

    // Different owl tool in the same session is immediately blocked by the open owl circuit!
    const secondOwlCall = {
      name: 'owl_data_show',
      arguments: {},
      agent: { id: 'ops-1' },
    }
    const denied = controller.checkPreExecute(secondOwlCall)
    expect(denied).toBeDefined()
    expect(denied?.reason).toMatch(/SRE_CIRCUIT_OPEN.*owl/i)

    // After cooldown expires, circuit resets cleanly
    nowMs += 61_000
    expect(controller.checkPreExecute(secondOwlCall)).toBeUndefined()
  })

  it('blocks duplicate calls, caps owl_sync at 1 per agent, and enforces per-agent step budget', () => {
    const orchestrator = new SreIncidentOrchestrator(new Context(), { dshHome, workspaceRoot })
    const controller = new SreWorkflowController(orchestrator, {
      maxTotalToolCallsPerAgent: 4,
    })

    const syncCall = { name: 'owl_sync', arguments: {}, agent: { id: 'ops-2' } }
    expect(controller.checkPreExecute(syncCall)).toBeUndefined()
    controller.observePostExecute(syncCall, {
      isError: false,
      content: [{ type: 'text', text: '{"ok":true}' }],
    })

    // 2nd owl_sync in same agent session is blocked even with different args
    const syncCall2 = { name: 'owl_sync', arguments: { force: true }, agent: { id: 'ops-2' } }
    expect(controller.checkPreExecute(syncCall2)?.reason).toMatch(/SRE_TOOL_CALL_CAP_EXCEEDED/)

    // Failing call cannot be repeated identically
    const promCall = {
      name: 'obs_promql_query',
      arguments: { query: 'up' },
      agent: { id: 'ops-2' },
    }
    expect(controller.checkPreExecute(promCall)).toBeUndefined()
    controller.observePostExecute(promCall, {
      isError: true,
      content: [{ type: 'text', text: 'parse error' }],
    })
    expect(controller.checkPreExecute(promCall)?.reason).toMatch(
      /SRE_DUPLICATE_FAILED_CALL_BLOCKED/,
    )

    // Remaining calls consume budget up to 4
    for (const q of ['up == 1', 'up == 0']) {
      const c = { name: 'obs_promql_query', arguments: { query: q }, agent: { id: 'ops-2' } }
      expect(controller.checkPreExecute(c)).toBeUndefined()
      controller.observePostExecute(c, {
        isError: false,
        content: [{ type: 'text', text: '[]' }],
      })
    }

    // 5th call hits hard per-agent budget (maxTotalToolCallsPerAgent = 4)
    const overBudget = {
      name: 'obs_promql_query',
      arguments: { query: 'rate(http_requests_total[5m])' },
      agent: { id: 'ops-2' },
    }
    expect(controller.checkPreExecute(overBudget)?.reason).toMatch(/SRE_AGENT_BUDGET_EXCEEDED/)
  })

  it('compacts oversized owl_sync catalogs and truncates >maxToolOutputChars outputs in post-execute hook', async () => {
    const orchestrator = new SreIncidentOrchestrator(new Context(), { dshHome, workspaceRoot })
    const controller = new SreWorkflowController(orchestrator, {
      maxToolOutputChars: 1_500,
    })

    const hugeCatalog = Array.from({ length: 83 }, (_, i) => ({
      name: `owl.metric.tool_${i}`,
      category: i % 2 === 0 ? 'metric' : 'log',
      description: 'Very verbose description '.repeat(30),
      inputSchema: { type: 'object', properties: { workspace: { type: 'string' } } },
    }))
    const syncText = JSON.stringify({ synced: hugeCatalog }, null, 2)
    expect(syncText.length).toBeGreaterThan(20_000)

    const decision = controller.observePostExecute(
      { name: 'owl_sync', arguments: {}, agent: { id: 'ops-3' } },
      { isError: false, content: [{ type: 'text', text: syncText }] },
    )
    expect(decision.kind).toBe('accept')
    expect(decision.content).toBeDefined()
    const compactedText = decision.content![0]!.text!
    expect(compactedText.length).toBeLessThan(3_500)
    expect(compactedText).toContain('"syncedCount": 83')

    // Generic oversized output truncation
    const hugeLogs = '2026-12-03T00:00:00Z ERROR 502 Bad Gateway\n'.repeat(200)
    const logDecision = controller.observePostExecute(
      { name: 'obs_logql_query', arguments: { query: '{job="traefik"}' }, agent: { id: 'ops-3' } },
      { isError: false, content: [{ type: 'text', text: hugeLogs }] },
    )
    expect(logDecision.content).toBeDefined()
    expect(logDecision.content![0]!.text!.length).toBeLessThanOrEqual(1_750)
    expect(logDecision.content![0]!.text!).toMatch(/truncated.*SRE workflow output guard/i)
  })

  it('sre_preflight_check pre-opens circuits for unconfigured OTel endpoints and wires tools.guard', async () => {
    const guards: Array<(exec: unknown) => { reason: string } | undefined> = []
    const registeredTools = new Map<string, { execute: (input: Record<string, unknown>) => Promise<unknown> }>()

    const fakeCtx = {
      get(key: string) {
        if (key === 'tools') {
          return {
            register(def: { name: string; execute: (input: Record<string, unknown>) => Promise<unknown> }) {
              registeredTools.set(def.name, def)
              return () => registeredTools.delete(def.name)
            },
            guard(fn: (exec: unknown) => { reason: string } | undefined) {
              guards.push(fn)
              return () => {}
            },
          }
        }
        if (key === 'connectorOtelProm') {
          return {
            async getStatus() {
              return {
                configured: true,
                endpoints: {
                  metricsHost: null,
                  logsHost: 'logs.svc.plus',
                  tracesHost: null,
                  alertmanagerHost: null,
                },
              }
            },
          }
        }
        if (key === 'connectorOwl') {
          return {
            async getStatus() {
              return {
                owlCliDetected: true,
                credentialsReady: true,
                endpointHost: 'cn6-owl-api.guance.one',
              }
            },
          }
        }
        if (key === 'subagentAcp') {
          return {
            async getStatus() {
              return {
                engines: ['gemini-acp', 'codex-acp', 'grok-build-acp', 'custom'],
                recommendedEngine: 'codex-acp',
                clis: [
                  {
                    engine: 'codex-acp',
                    available: true,
                    transport: 'acp-stdio',
                    acpReady: true,
                    authMethods: ['chatgpt'],
                  },
                ],
              }
            },
          }
        }
        return undefined
      },
      on() {
        return () => {}
      },
    } as unknown as Context

    const orchestrator = new SreIncidentOrchestrator(fakeCtx, { dshHome, workspaceRoot })
    const controller = new SreWorkflowController(orchestrator)
    applySreAgentLoopTools(fakeCtx, orchestrator, controller)
    applySreWorkflowHooks(fakeCtx, controller)

    const preflight = registeredTools.get('sre_preflight_check')
    expect(preflight).toBeDefined()
    const status = (await preflight!.execute({})) as {
      otelProm: { metricsReady: boolean; logsReady: boolean }
      subagentAcp: { recommendedEngine: string | null; clis: Array<{ engine: string; acpReady: boolean }> }
      openCircuits: string[]
    }
    expect(status.otelProm.metricsReady).toBe(false)
    expect(status.otelProm.logsReady).toBe(true)
    expect(status.subagentAcp.recommendedEngine).toBe('codex-acp')
    expect(status.subagentAcp.clis[0]?.acpReady).toBe(true)
    expect(status.openCircuits).toContain('otel_metrics')
    expect(status.openCircuits).toContain('otel_alerts')

    // Guard wired onto ctx.tools immediately blocks obs_promql_query before dispatch!
    expect(guards.length).toBe(1)
    const promBlocked = guards[0]!({
      name: 'obs_promql_query',
      arguments: { query: 'up' },
      agent: { id: 'any-agent' },
    })
    expect(promBlocked?.reason).toMatch(/SRE_CIRCUIT_OPEN.*otel_metrics/)

    // Configured logs endpoint remains open
    const logsAllowed = guards[0]!({
      name: 'obs_logql_query',
      arguments: { query: '{app="traefik"}' },
      agent: { id: 'any-agent' },
    })
    expect(logsAllowed).toBeUndefined()
  })

  it('blocks a failed zero-change ACP engine without consuming maxRepairAttempts for another ready engine', async () => {
    const orchestrator = new SreIncidentOrchestrator(new Context(), {
      dshHome,
      workspaceRoot,
    })
    const controller = new SreWorkflowController(orchestrator, {
      maxRepairAttempts: 2,
    })

    const ingested = await orchestrator.ingestAlerts({
      source: 'manual',
      service: 'ingress-prod',
      severity: 'P1',
      title: 'Upstream timeout',
      summary: '504 timeout',
      fingerprint: 'fp-switch-engine',
    })
    const incidentId = ingested.items[0]!.incident.id

    await orchestrator.writeRcaReport({
      incidentId,
      timeRange: 'last-15m',
      toolsUsed: ['acp_readonly_run'],
      rootCause: 'Confirmed timeout mismatch in ingress config',
      confidence: 0.9,
      evidenceSummary: ['504 timeout'],
      inferences: ['Needs 30s timeout'],
      suspectedFiles: ['ingress.yaml'],
      rollbackPlan: 'Revert ingress.yaml',
    })

    // First attempt with gemini-acp fails at startup with zero changedFiles
    const geminiAttempt = {
      name: 'acp_worktree_repair',
      arguments: { incidentId, engine: 'gemini-acp', prompt: 'fix ingress.yaml' },
      agent: { id: 'fixer-switch' },
    }
    expect(controller.checkPreExecute(geminiAttempt)).toBeUndefined()
    controller.observePostExecute(geminiAttempt, {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            run: { engine: 'gemini-acp', stopReason: 'error', error: 'OAuth required' },
            changedFiles: [],
          }),
        },
      ],
    })

    // Retrying the same broken engine is immediately blocked
    const geminiRetry = controller.checkPreExecute({
      name: 'acp_worktree_repair',
      arguments: { incidentId, engine: 'gemini-acp', prompt: 'retry gemini' },
      agent: { id: 'fixer-switch' },
    })
    expect(geminiRetry?.reason).toMatch(/SRE_ACP_ENGINE_FAILED/)

    // Switching to ready codex-acp and grok-build-acp still has full 2-attempt budget!
    const codexAttempt = {
      name: 'acp_worktree_repair',
      arguments: { incidentId, engine: 'codex-acp', prompt: 'fix ingress.yaml' },
      agent: { id: 'fixer-switch' },
    }
    expect(controller.checkPreExecute(codexAttempt)).toBeUndefined()
    controller.observePostExecute(codexAttempt, {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            run: { engine: 'codex-acp', stopReason: 'completed' },
            changedFiles: ['ingress.yaml'],
          }),
        },
      ],
    })

    const grokAttempt = {
      name: 'acp_worktree_repair',
      arguments: { incidentId, engine: 'grok-build-acp', prompt: 'refine ingress.yaml' },
      agent: { id: 'fixer-switch' },
    }
    expect(controller.checkPreExecute(grokAttempt)).toBeUndefined()
  })
})
