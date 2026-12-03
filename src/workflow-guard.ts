import type { Context } from '@deepseek-ai/cordis'
import type { SreIncidentOrchestrator } from './orchestrator.js'
import type { IncidentRecord, WorkflowGuardSnapshot } from './types.js'

export type SreBackendId =
  | 'owl'
  | 'otel_metrics'
  | 'otel_logs'
  | 'otel_traces'
  | 'otel_alerts'
  | 'acp_readonly'
  | 'acp_repair'
  | 'sre_core'

export interface ToolExecLike {
  readonly name: string
  readonly arguments?: unknown
  readonly agent?: { readonly id?: string }
}

export interface ToolContentBlockLike {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

export interface ToolResultLike {
  readonly isError?: boolean
  readonly content?: readonly ToolContentBlockLike[]
  readonly error?: { readonly message?: string; readonly info?: unknown }
}

export interface GuardDenial {
  readonly reason: string
  readonly info?: Readonly<Record<string, unknown>>
}

export interface PostExecuteDecision {
  readonly kind: 'accept'
  readonly content?: readonly ToolContentBlockLike[]
}

export interface WorkflowGuardOptions {
  readonly nowFn?: () => number
  readonly maxRepairAttempts?: number
  readonly maxTotalToolCallsPerAgent?: number
  readonly maxConsecutiveToolFailures?: number
  readonly maxToolOutputChars?: number
  readonly circuitCooldownMs?: number
}

interface CircuitEntry {
  readonly backend: SreBackendId
  readonly reason: string
  readonly openedAtMs: number
  readonly expiresAtMs: number
}

interface AgentCallHistory {
  totalCalls: number
  readonly perToolCounts: Map<string, number>
  readonly consecutiveFailures: Map<string, number>
  readonly signatureCounts: Map<string, { total: number; failed: number }>
}

const DEFAULT_MAX_REPAIR_ATTEMPTS = 2
const DEFAULT_MAX_TOTAL_CALLS_PER_AGENT = 14
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 12_000
const DEFAULT_CIRCUIT_COOLDOWN_MS = 180_000

const PER_TOOL_CAPS: Readonly<Record<string, number>> = {
  owl_sync: 1,
  sre_preflight_check: 2,
  acp_readonly_run: 3,
}

const TOOL_BACKEND_MAP: Readonly<Record<string, SreBackendId>> = {
  owl_sync: 'owl',
  owl_show: 'owl',
  owl_exec_readonly: 'owl',
  owl_data_show: 'owl',
  obs_promql_query: 'otel_metrics',
  obs_logql_query: 'otel_logs',
  obs_trace_query: 'otel_traces',
  obs_alertmanager_alerts: 'otel_alerts',
  acp_readonly_run: 'acp_readonly',
  acp_worktree_repair: 'acp_repair',
  sre_preflight_check: 'sre_core',
  sre_alert_triage: 'sre_core',
  sre_write_rca_report: 'sre_core',
  sre_schedule_post_verify: 'sre_core',
}

const TERMINAL_AUTH_OR_CONFIG_ERROR_RE =
  /\b(401|403)\b|InvalidAPIKey|OwlForwardSignatureUnavailable|missing\s+OWL_TOKEN|Vault\s+token\s+is\s+not\s+configured|endpoint\s+is\s+not\s+configured|not\s+configured\s+in\s+Vault|forbidden_owl_temp_code|Claude\s+Code\s+CLI\s+is\s+prohibited/i

function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return '{}'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`).join(',')}}`
}

function extractResultText(result: ToolResultLike): string {
  const parts: string[] = []
  if (result.error?.message) {
    parts.push(result.error.message)
  }
  for (const block of result.content ?? []) {
    if (typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function detectSoftFailureInBody(text: string): { failed: boolean; reason?: string } {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return { failed: false }
  try {
    const parsed = JSON.parse(trimmed) as {
      success?: unknown
      ok?: unknown
      error?: unknown
    }
    if (parsed.success === false || parsed.ok === false) {
      const errDetail =
        typeof parsed.error === 'string'
          ? parsed.error
          : parsed.error && typeof parsed.error === 'object'
            ? JSON.stringify(parsed.error)
            : 'tool returned success=false'
      return { failed: true, reason: errDetail.slice(0, 240) }
    }
  } catch {
    // Non-JSON or partial text; ignore
  }
  return { failed: false }
}

function tryCompactOwlSyncText(rawText: string): string | undefined {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as
      | unknown[]
      | { synced?: unknown[]; tools?: unknown[]; [key: string]: unknown }
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.synced)
        ? parsed.synced
        : Array.isArray(parsed.tools)
          ? parsed.tools
          : undefined
    if (!items || items.length === 0) return undefined

    const byCategory: Record<string, string[]> = {}
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const name = typeof rec.name === 'string' ? rec.name : typeof rec.id === 'string' ? rec.id : ''
      if (!name) continue
      const cat =
        typeof rec.category === 'string' && rec.category
          ? rec.category
          : typeof rec.categoryId === 'string' && rec.categoryId
            ? rec.categoryId
            : 'general'
      const bucket = byCategory[cat] ?? []
      bucket.push(name)
      byCategory[cat] = bucket
    }

    const summary = {
      ok: true,
      syncedCount: items.length,
      categoryCount: Object.keys(byCategory).length,
      toolsByCategory: byCategory,
      note: 'Compacted by SRE workflow guard. Call owl_show({ toolName }) for one specific tool schema before owl_exec_readonly.',
    }
    return JSON.stringify(summary, null, 2)
  } catch {
    return undefined
  }
}

export class SreWorkflowController {
  readonly #orchestrator: SreIncidentOrchestrator
  readonly #nowFn: () => number
  readonly #maxRepairAttempts: number
  readonly #maxTotalToolCallsPerAgent: number
  readonly #maxConsecutiveFailures: number
  readonly #maxToolOutputChars: number
  readonly #circuitCooldownMs: number

  readonly #circuits = new Map<SreBackendId, CircuitEntry>()
  readonly #agentHistory = new Map<string, AgentCallHistory>()
  readonly #incidentRepairAttempts = new Map<string, number>()
  readonly #failedAcpEngines = new Map<string, Set<string>>()

  constructor(orchestrator: SreIncidentOrchestrator, options: WorkflowGuardOptions = {}) {
    this.#orchestrator = orchestrator
    this.#nowFn = options.nowFn ?? Date.now
    this.#maxRepairAttempts = options.maxRepairAttempts ?? DEFAULT_MAX_REPAIR_ATTEMPTS
    this.#maxTotalToolCallsPerAgent =
      options.maxTotalToolCallsPerAgent ?? DEFAULT_MAX_TOTAL_CALLS_PER_AGENT
    this.#maxConsecutiveFailures =
      options.maxConsecutiveToolFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES
    this.#maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS
    this.#circuitCooldownMs = options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS
  }

  tripCircuit(backend: SreBackendId, reason: string): void {
    const now = this.#nowFn()
    this.#circuits.set(backend, {
      backend,
      reason: reason.slice(0, 240),
      openedAtMs: now,
      expiresAtMs: now + this.#circuitCooldownMs,
    })
  }

  clearCircuit(backend: SreBackendId): void {
    this.#circuits.delete(backend)
  }

  private activeCircuit(backend: SreBackendId): CircuitEntry | undefined {
    const entry = this.#circuits.get(backend)
    if (!entry) return undefined
    if (this.#nowFn() >= entry.expiresAtMs) {
      this.#circuits.delete(backend)
      return undefined
    }
    return entry
  }

  private getOrCreateAgentHistory(agentKey: string): AgentCallHistory {
    let existing = this.#agentHistory.get(agentKey)
    if (!existing) {
      existing = {
        totalCalls: 0,
        perToolCounts: new Map(),
        consecutiveFailures: new Map(),
        signatureCounts: new Map(),
      }
      this.#agentHistory.set(agentKey, existing)
    }
    return existing
  }

  private resolveTargetIncidentForRepair(args: unknown): IncidentRecord | undefined {
    const incidents = this.#orchestrator.getCachedIncidentsSnapshot()
    if (incidents.length === 0) return undefined

    const explicitId =
      args && typeof args === 'object' && typeof (args as Record<string, unknown>).incidentId === 'string'
        ? ((args as Record<string, unknown>).incidentId as string).trim()
        : ''
    if (explicitId) {
      return incidents.find((inc) => inc.id === explicitId)
    }

    const active = incidents
      .filter((inc) => inc.status !== 'resolved' && inc.status !== 'failed')
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    return active[0]
  }

  checkPreExecute(exec: ToolExecLike): GuardDenial | undefined {
    const backend = TOOL_BACKEND_MAP[exec.name]
    if (!backend) return undefined

    // 1. Check backend-level circuit breaker (skip for sre_preflight_check so operators can re-probe)
    if (exec.name !== 'sre_preflight_check') {
      const openCircuit = this.activeCircuit(backend)
      if (openCircuit) {
        return {
          reason: `SRE_CIRCUIT_OPEN: Backend "${backend}" is open until ${new Date(openCircuit.expiresAtMs).toISOString()} (${openCircuit.reason}). Stop calling ${exec.name} and proceed with available local context or record insufficient_evidence.`,
          info: {
            code: 'SRE_CIRCUIT_OPEN',
            backend,
            reason: openCircuit.reason,
          },
        }
      }
    }

    const agentKey = exec.agent?.id?.trim() || 'global'
    const history = this.getOrCreateAgentHistory(agentKey)

    // 2. Enforce deterministic stage & attempt gates on acp_worktree_repair
    if (exec.name === 'acp_worktree_repair') {
      const targetIncident = this.resolveTargetIncidentForRepair(exec.arguments)
      if (targetIncident?.rcaReport && targetIncident.rcaReport.repairActionable === false) {
        return {
          reason: `SRE_REPAIR_GATE_SHORT_CIRCUIT: Incident "${targetIncident.id}" RCA marked repairActionable=false (evidenceStatus=${targetIncident.rcaReport.evidenceStatus}, confidence=${targetIncident.rcaReport.confidence}, suspectedFiles=${targetIncident.rcaReport.suspectedFiles.length}). Code modification is blocked by workflow state machine; complete t3-repair as a No-Op summary.`,
          info: {
            code: 'SRE_REPAIR_GATE_SHORT_CIRCUIT',
            incidentId: targetIncident.id,
          },
        }
      }

      const incidentKey = targetIncident?.id ?? `agent:${agentKey}`
      const requestedEngine =
        exec.arguments &&
        typeof exec.arguments === 'object' &&
        typeof (exec.arguments as Record<string, unknown>).engine === 'string'
          ? ((exec.arguments as Record<string, unknown>).engine as string).trim()
          : ''
      if (
        requestedEngine &&
        requestedEngine !== 'auto' &&
        this.#failedAcpEngines.get(incidentKey)?.has(requestedEngine)
      ) {
        return {
          reason: `SRE_ACP_ENGINE_FAILED: ACP engine "${requestedEngine}" already failed at startup with zero changes for "${incidentKey}". Switch to another ready standard-ACP engine (see sre_preflight_check.subagentAcp.recommendedEngine) or use engine="auto".`,
          info: {
            code: 'SRE_ACP_ENGINE_FAILED',
            engine: requestedEngine,
            incidentId: targetIncident?.id,
          },
        }
      }

      const usedRepairAttempts = this.#incidentRepairAttempts.get(incidentKey) ?? 0
      const agentRepairAttempts = history.perToolCounts.get('acp_worktree_repair') ?? 0
      if (
        usedRepairAttempts >= this.#maxRepairAttempts ||
        agentRepairAttempts >= this.#maxRepairAttempts
      ) {
        return {
          reason: `SRE_MAX_REPAIR_ATTEMPTS_EXCEEDED: Reached maxRepairAttempts (${this.#maxRepairAttempts}). Escalate cleanly to awaiting_human_review without further repair retries.`,
          info: {
            code: 'SRE_MAX_REPAIR_ATTEMPTS_EXCEEDED',
            maxRepairAttempts: this.#maxRepairAttempts,
          },
        }
      }
    }

    // 3. Per-tool hard call cap (e.g. owl_sync max 1 per agent session)
    const toolCap = PER_TOOL_CAPS[exec.name]
    const prevToolCount = history.perToolCounts.get(exec.name) ?? 0
    if (toolCap !== undefined && prevToolCount >= toolCap) {
      return {
        reason: `SRE_TOOL_CALL_CAP_EXCEEDED: Tool "${exec.name}" already ran ${prevToolCount}/${toolCap} time(s) in this agent session. Reuse the previous result instead of repeating "${exec.name}".`,
        info: { code: 'SRE_TOOL_CALL_CAP_EXCEEDED', tool: exec.name, limit: toolCap },
      }
    }

    // 4. Consecutive failure cap on individual tool
    const consecFailures = history.consecutiveFailures.get(exec.name) ?? 0
    if (consecFailures >= this.#maxConsecutiveFailures && exec.name !== 'acp_worktree_repair') {
      return {
        reason: `SRE_CONSECUTIVE_FAILURE_LIMIT: Tool "${exec.name}" failed ${consecFailures} consecutive times in this session. Stop retrying "${exec.name}" and finalize findings with recorded error.`,
        info: { code: 'SRE_CONSECUTIVE_FAILURE_LIMIT', tool: exec.name, consecFailures },
      }
    }

    // 5. Duplicate signature guard (blocks repeating identical failing calls or >2 identical read calls)
    const sig = `${exec.name}:${canonicalizeJson(exec.arguments)}`
    const sigStats = history.signatureCounts.get(sig)
    if (sigStats) {
      if (sigStats.failed >= 1) {
        return {
          reason: `SRE_DUPLICATE_FAILED_CALL_BLOCKED: Identical call to "${exec.name}" with the same arguments already failed. Do not repeat identical failing calls.`,
          info: { code: 'SRE_DUPLICATE_FAILED_CALL_BLOCKED', tool: exec.name },
        }
      }
      if (sigStats.total >= 2) {
        return {
          reason: `SRE_DUPLICATE_CALL_BLOCKED: Identical call to "${exec.name}" with the same arguments already succeeded ${sigStats.total} times. Reuse earlier output.`,
          info: { code: 'SRE_DUPLICATE_CALL_BLOCKED', tool: exec.name },
        }
      }
    }

    // 6. Total per-agent SRE/observability call budget (exempt final reporting tools so agent can always finish!)
    const exemptFromBudget =
      exec.name === 'sre_write_rca_report' ||
      exec.name === 'sre_schedule_post_verify' ||
      exec.name === 'sre_preflight_check'
    if (!exemptFromBudget && history.totalCalls >= this.#maxTotalToolCallsPerAgent) {
      return {
        reason: `SRE_AGENT_BUDGET_EXCEEDED: Agent "${agentKey}" reached hard SRE tool budget (${this.#maxTotalToolCallsPerAgent} calls). Stop probing and immediately finalize your current stage report.`,
        info: {
          code: 'SRE_AGENT_BUDGET_EXCEEDED',
          limit: this.#maxTotalToolCallsPerAgent,
        },
      }
    }

    return undefined
  }

  observePostExecute(exec: ToolExecLike, result: ToolResultLike): PostExecuteDecision {
    const backend = TOOL_BACKEND_MAP[exec.name]
    if (!backend) return { kind: 'accept' }

    const agentKey = exec.agent?.id?.trim() || 'global'
    const history = this.getOrCreateAgentHistory(agentKey)
    const sig = `${exec.name}:${canonicalizeJson(exec.arguments)}`

    const rawText = extractResultText(result)
    const softCheck = detectSoftFailureInBody(rawText)
    const terminalMatch = TERMINAL_AUTH_OR_CONFIG_ERROR_RE.exec(rawText)

    let zeroChangeAcpStartupFailure = false
    let failedAcpEngineName: string | undefined
    let acpRunErrored = false

    if (exec.name === 'acp_worktree_repair') {
      const argEngine =
        exec.arguments &&
        typeof exec.arguments === 'object' &&
        typeof (exec.arguments as Record<string, unknown>).engine === 'string'
          ? ((exec.arguments as Record<string, unknown>).engine as string).trim()
          : ''
      if (result.isError) {
        acpRunErrored = true
        if (argEngine && argEngine !== 'auto') {
          zeroChangeAcpStartupFailure = true
          failedAcpEngineName = argEngine
        }
      } else {
        try {
          const parsed = JSON.parse(rawText.trim()) as {
            run?: { engine?: unknown; stopReason?: unknown }
            changedFiles?: unknown
          }
          const runStop = parsed?.run?.stopReason
          const changedLen = Array.isArray(parsed?.changedFiles) ? parsed.changedFiles.length : 0
          const runEngine =
            typeof parsed?.run?.engine === 'string' ? parsed.run.engine.trim() : argEngine
          if (runStop === 'error' || runStop === 'timeout') {
            acpRunErrored = true
            if (changedLen === 0 && runEngine && runEngine !== 'auto') {
              zeroChangeAcpStartupFailure = true
              failedAcpEngineName = runEngine
            }
          }
        } catch {
          // Ignore non-JSON repair body
        }
      }
    }

    const isFailed =
      Boolean(result.isError) || softCheck.failed || Boolean(terminalMatch) || acpRunErrored

    history.totalCalls += 1
    if (!zeroChangeAcpStartupFailure) {
      history.perToolCounts.set(exec.name, (history.perToolCounts.get(exec.name) ?? 0) + 1)
    }

    const prevSig = history.signatureCounts.get(sig) ?? { total: 0, failed: 0 }
    history.signatureCounts.set(sig, {
      total: prevSig.total + 1,
      failed: prevSig.failed + (isFailed ? 1 : 0),
    })

    if (exec.name === 'acp_worktree_repair') {
      const targetIncident = this.resolveTargetIncidentForRepair(exec.arguments)
      const incidentKey = targetIncident?.id ?? `agent:${agentKey}`
      if (zeroChangeAcpStartupFailure) {
        if (failedAcpEngineName && failedAcpEngineName !== 'auto') {
          let failedSet = this.#failedAcpEngines.get(incidentKey)
          if (!failedSet) {
            failedSet = new Set()
            this.#failedAcpEngines.set(incidentKey, failedSet)
          }
          failedSet.add(failedAcpEngineName)
        }
      } else {
        this.#incidentRepairAttempts.set(
          incidentKey,
          (this.#incidentRepairAttempts.get(incidentKey) ?? 0) + 1,
        )
      }
    }

    if (isFailed) {
      history.consecutiveFailures.set(
        exec.name,
        (history.consecutiveFailures.get(exec.name) ?? 0) + 1,
      )
      if (
        terminalMatch &&
        (backend === 'owl' ||
          backend === 'otel_metrics' ||
          backend === 'otel_logs' ||
          backend === 'otel_traces' ||
          backend === 'otel_alerts')
      ) {
        const snippet = softCheck.reason ?? rawText.split('\n')[0]?.slice(0, 200) ?? terminalMatch[0]
        this.tripCircuit(backend, snippet)
      }
    } else {
      history.consecutiveFailures.set(exec.name, 0)
    }

    // Output compaction / size guard to prevent LLM context-explosion & compaction-amnesia loops
    if (!result.isError && result.content && result.content.length > 0) {
      if (exec.name === 'owl_sync') {
        const firstText = result.content[0]?.text
        if (typeof firstText === 'string' && firstText.length > 3_000) {
          const compacted = tryCompactOwlSyncText(firstText)
          if (compacted) {
            return {
              kind: 'accept',
              content: [{ type: 'text', text: compacted }],
            }
          }
        }
      }

      let totalChars = 0
      for (const block of result.content) {
        if (typeof block.text === 'string') totalChars += block.text.length
      }
      if (totalChars > this.#maxToolOutputChars) {
        let remaining = this.#maxToolOutputChars
        const truncatedBlocks: ToolContentBlockLike[] = []
        for (const block of result.content) {
          if (typeof block.text !== 'string') {
            truncatedBlocks.push(block)
            continue
          }
          if (remaining <= 0) break
          if (block.text.length <= remaining) {
            truncatedBlocks.push(block)
            remaining -= block.text.length
          } else {
            const cut = block.text.slice(0, remaining)
            const footer = `\n\n...[truncated from ${totalChars} chars to ${this.#maxToolOutputChars} chars by SRE workflow output guard; narrow time window or query filters]`
            truncatedBlocks.push({
              ...block,
              text: `${cut}${footer}`,
            })
            remaining = 0
          }
        }
        return {
          kind: 'accept',
          content: truncatedBlocks,
        }
      }
    }

    return { kind: 'accept' }
  }

  getSnapshot(): WorkflowGuardSnapshot {
    const now = this.#nowFn()
    const openCircuits: Array<{
      readonly backend: string
      readonly reason: string
      readonly openedAtMs: number
      readonly expiresAtMs: number
    }> = []
    for (const [backend, entry] of this.#circuits.entries()) {
      if (now >= entry.expiresAtMs) {
        this.#circuits.delete(backend)
        continue
      }
      openCircuits.push({
        backend: entry.backend,
        reason: entry.reason,
        openedAtMs: entry.openedAtMs,
        expiresAtMs: entry.expiresAtMs,
      })
    }
    return {
      openCircuits,
      trackedAgents: this.#agentHistory.size,
      maxRepairAttempts: this.#maxRepairAttempts,
      maxTotalToolCallsPerAgent: this.#maxTotalToolCallsPerAgent,
      maxToolOutputChars: this.#maxToolOutputChars,
    }
  }
}

interface GuardCapableToolsRegistry {
  guard?(
    fn: (exec: ToolExecLike) => GuardDenial | string | undefined,
  ): (() => void) | undefined
}

export function applySreWorkflowHooks(
  ctx: Context,
  controller: SreWorkflowController,
): () => void {
  const disposers: Array<() => void> = []

  const tools = (ctx as unknown as { get?: (k: string) => unknown }).get?.('tools') as
    | GuardCapableToolsRegistry
    | undefined
  if (tools && typeof tools.guard === 'function') {
    const disposeGuard = tools.guard((exec) => controller.checkPreExecute(exec))
    if (typeof disposeGuard === 'function') {
      disposers.push(disposeGuard)
    }
  }

  const onFn = (
    ctx as unknown as {
      on?: (
        event: string,
        listener: (
          exec: ToolExecLike,
          result: ToolResultLike,
          next?: () => Promise<PostExecuteDecision>,
        ) => Promise<PostExecuteDecision> | PostExecuteDecision,
      ) => (() => void) | undefined
    }
  ).on

  if (typeof onFn === 'function') {
    const disposePost = onFn.call(
      ctx,
      'tools/post-execute',
      async (exec, result, next) => {
        const downstream = typeof next === 'function' ? await next() : { kind: 'accept' as const }
        const own = controller.observePostExecute(exec, result)
        if (own.content !== undefined) {
          return {
            ...downstream,
            kind: 'accept',
            content: own.content,
          }
        }
        return downstream
      },
    )
    if (typeof disposePost === 'function') {
      disposers.push(disposePost)
    }
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Best-effort disposer cleanup
      }
    }
  }
}
