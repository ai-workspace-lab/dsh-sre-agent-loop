import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  SreIncidentOrchestrator,
  type OrchestratorDeps,
  type SchedulePostVerifyInput,
  type SchedulePostVerifyResult,
  type WriteRcaReportInput,
} from './orchestrator.js'
import { applySreAgentLoopRoutes } from './routes.js'
import { applySreAgentLoopTools } from './tools.js'
import { SreWorkflowController, applySreWorkflowHooks } from './workflow-guard.js'
import type {
  AlertIngestResult,
  IncidentCounts,
  IncidentRecord,
  IncidentStatus,
  OptionalCapabilities,
  RcaReport,
  RepairArtifact,
  SreAgentLoopConfig,
  SreLoopStatus,
} from './types.js'

export * from './types.js'
export * from './alerts.js'
export * from './profiles.js'
export * from './orchestrator.js'
export * from './routes.js'
export * from './tools.js'
export * from './workflow-guard.js'

export const name = '@ai-workspace-lab/dsh-sre-agent-loop'
export const inject: string[] = []

export const Config = z.object({
  dshHome: z.string().default(''),
  workspaceRoot: z.string().default(''),
  reportsDir: z.union(['sre-reports', 'owl-reports']).default('sre-reports'),
  dedupWindowMs: z.number().default(300_000),
  vaultScope: z.string().default('prod'),
  minRepairConfidence: z.number().default(0.6),
  maxRepairAttempts: z.number().default(2),
  maxTotalToolCallsPerAgent: z.number().default(14),
  maxToolOutputChars: z.number().default(12_000),
  circuitCooldownMs: z.number().default(180_000),
})

export class SreAgentLoopService extends Service {
  readonly #orchestrator: SreIncidentOrchestrator
  readonly #workflowController: SreWorkflowController

  constructor(
    ctx: Context,
    config: SreAgentLoopConfig = {},
    deps: OrchestratorDeps = {},
  ) {
    super(ctx, 'sreAgentLoop')
    this.#orchestrator = new SreIncidentOrchestrator(ctx, config, deps)
    this.#workflowController = new SreWorkflowController(this.#orchestrator, {
      ...(deps.nowFn ? { nowFn: deps.nowFn } : {}),
      ...(typeof config.maxRepairAttempts === 'number'
        ? { maxRepairAttempts: config.maxRepairAttempts }
        : {}),
      ...(typeof config.maxTotalToolCallsPerAgent === 'number'
        ? { maxTotalToolCallsPerAgent: config.maxTotalToolCallsPerAgent }
        : {}),
      ...(typeof config.maxToolOutputChars === 'number'
        ? { maxToolOutputChars: config.maxToolOutputChars }
        : {}),
      ...(typeof config.circuitCooldownMs === 'number'
        ? { circuitCooldownMs: config.circuitCooldownMs }
        : {}),
    })
    this.#orchestrator.setWorkflowGuardSnapshotProvider(() =>
      this.#workflowController.getSnapshot(),
    )
  }

  get orchestrator(): SreIncidentOrchestrator {
    return this.#orchestrator
  }

  get workflowController(): SreWorkflowController {
    return this.#workflowController
  }

  discoverCapabilities(): OptionalCapabilities {
    return this.#orchestrator.discoverCapabilities()
  }

  getStatus(): Promise<SreLoopStatus> {
    return this.#orchestrator.getStatus()
  }

  listIncidents(filter?: {
    readonly status?: IncidentStatus
    readonly service?: string
  }): Promise<{ readonly incidents: readonly IncidentRecord[]; readonly counts: IncidentCounts }> {
    return this.#orchestrator.listIncidents(filter)
  }

  getIncident(id: string): Promise<IncidentRecord | undefined> {
    return this.#orchestrator.getIncident(id)
  }

  ingestAlerts(payload: unknown): Promise<AlertIngestResult> {
    return this.#orchestrator.ingestAlerts(payload)
  }

  transitionIncident(
    incidentId: string,
    patch: {
      readonly status?: IncidentStatus
      readonly rcaReport?: RcaReport
      readonly repairArtifact?: RepairArtifact
      readonly verificationScheduleId?: string
      readonly verificationScheduledAt?: string
      readonly lastError?: string
    },
  ): Promise<IncidentRecord> {
    return this.#orchestrator.transitionIncident(incidentId, patch)
  }

  writeRcaReport(input: WriteRcaReportInput): Promise<{
    readonly report: RcaReport
    readonly markdown: string
    readonly incident?: IncidentRecord
  }> {
    return this.#orchestrator.writeRcaReport(input)
  }

  schedulePostVerify(input: SchedulePostVerifyInput): Promise<SchedulePostVerifyResult> {
    return this.#orchestrator.schedulePostVerify(input)
  }
}

export function apply(
  ctx: Context,
  config: SreAgentLoopConfig = {},
  deps: OrchestratorDeps = {},
): void {
  const service = new SreAgentLoopService(ctx, config, deps)
  const injectFn = (
    ctx as unknown as {
      inject?: (deps: string[], cb: (c: Context) => void) => void
    }
  ).inject

  if (typeof injectFn === 'function') {
    injectFn.call(ctx, ['webServer'], (serverCtx: Context) => {
      const dispose = applySreAgentLoopRoutes(serverCtx, service.orchestrator)
      serverCtx.effect(() => dispose, 'dsh-sre-agent-loop: webServer')
    })

    injectFn.call(ctx, ['tools'], (toolsCtx: Context) => {
      const disposeTools = applySreAgentLoopTools(
        toolsCtx,
        service.orchestrator,
        service.workflowController,
      )
      const disposeHooks = applySreWorkflowHooks(toolsCtx, service.workflowController)
      toolsCtx.effect(
        () => () => {
          disposeHooks()
          disposeTools()
        },
        'dsh-sre-agent-loop: tools',
      )
    })
  }
}
