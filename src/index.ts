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

export const name = '@ai-workspace-lab/dsh-sre-agent-loop'
export const inject: string[] = []

export const Config = z.object({
  dshHome: z.string().default(''),
  workspaceRoot: z.string().default(''),
  reportsDir: z.union(['sre-reports', 'owl-reports']).default('sre-reports'),
  dedupWindowMs: z.number().default(300_000),
  vaultScope: z.string().default('prod'),
})

export class SreAgentLoopService extends Service {
  readonly #orchestrator: SreIncidentOrchestrator

  constructor(
    ctx: Context,
    config: SreAgentLoopConfig = {},
    deps: OrchestratorDeps = {},
  ) {
    super(ctx, 'sreAgentLoop')
    this.#orchestrator = new SreIncidentOrchestrator(ctx, config, deps)
  }

  get orchestrator(): SreIncidentOrchestrator {
    return this.#orchestrator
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
      const dispose = applySreAgentLoopTools(toolsCtx, service.orchestrator)
      toolsCtx.effect(() => dispose, 'dsh-sre-agent-loop: tools')
    })
  }
}
