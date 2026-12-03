import type { Context } from '@deepseek-ai/cordis'
import type { SreIncidentOrchestrator } from './orchestrator.js'
import { SRE_CLOSED_LOOP_PROFILE } from './profiles.js'
import type { SreWorkflowController } from './workflow-guard.js'

interface ToolOutputBlock {
  type: string
  [key: string]: unknown
}

interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: unknown) => ToolOutputBlock[]
  }
  execute: (input: Record<string, unknown>, execution?: unknown) => Promise<unknown>
}

interface ToolRegistryLike {
  register?(definition: ToolDefinitionLike): () => void
}

function createJsonToolOutput() {
  return {
    schema: {},
    render: (_args: Record<string, unknown>, value: unknown): ToolOutputBlock[] => {
      let text: string
      if (typeof value === 'string') {
        text = value
      } else if (value === null || value === undefined) {
        text = ''
      } else {
        text = JSON.stringify(value, null, 2)
      }
      return [{ type: 'text', text }]
    },
  }
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

export function applySreAgentLoopTools(
  ctx: Context,
  orchestrator: SreIncidentOrchestrator,
  workflowController?: SreWorkflowController,
): () => void {
  const registry = (ctx as unknown as { get?: (k: string) => unknown }).get?.('tools') as
    | ToolRegistryLike
    | undefined
  if (!registry || typeof registry.register !== 'function') {
    return () => {}
  }

  const disposers: Array<() => void> = []

  disposers.push(
    registry.register({
      name: 'sre_preflight_check',
      description:
        'Deterministically inspect live readiness of Owl, OTel/Prometheus/Loki/Alertmanager, and Subagent ACP connectors in one call, pre-opening circuit breakers for unconfigured endpoints.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: createJsonToolOutput(),
      execute: async () => {
        const owlSvc = orchestrator.getOptionalService<{
          getStatus?: () => Promise<Record<string, unknown>>
        }>('connectorOwl')
        const otelSvc = orchestrator.getOptionalService<{
          getStatus?: () => Promise<Record<string, unknown>>
        }>('connectorOtelProm')
        const acpSvc = orchestrator.getOptionalService<{
          getStatus?: () => Promise<Record<string, unknown>>
        }>('subagentAcp')

        const [owlStatus, otelStatus, acpStatus, incidentsList] = await Promise.all([
          owlSvc?.getStatus
            ? owlSvc.getStatus().catch((e): Record<string, unknown> => ({ error: String(e) }))
            : Promise.resolve<Record<string, unknown> | undefined>(undefined),
          otelSvc?.getStatus
            ? otelSvc.getStatus().catch((e): Record<string, unknown> => ({ error: String(e) }))
            : Promise.resolve<Record<string, unknown> | undefined>(undefined),
          acpSvc?.getStatus
            ? acpSvc.getStatus().catch((e): Record<string, unknown> => ({ error: String(e) }))
            : Promise.resolve<Record<string, unknown> | undefined>(undefined),
          orchestrator.listIncidents(),
        ])

        const owlReady = Boolean(
          owlStatus && owlStatus.owlCliDetected === true && owlStatus.credentialsReady === true,
        )
        if (owlStatus && !owlReady && workflowController) {
          workflowController.tripCircuit(
            'owl',
            typeof owlStatus.error === 'string'
              ? owlStatus.error
              : 'Owl CLI or credentials not ready in preflight',
          )
        }

        const endpoints = (otelStatus?.endpoints ?? {}) as Record<string, unknown>
        const metricsReady = Boolean(endpoints.metricsHost)
        const logsReady = Boolean(endpoints.logsHost)
        const tracesReady = Boolean(endpoints.tracesHost)
        const alertsReady = Boolean(endpoints.alertmanagerHost)

        if (otelStatus && workflowController) {
          if (!metricsReady) {
            workflowController.tripCircuit('otel_metrics', 'metricsHost is not configured')
          }
          if (!logsReady) {
            workflowController.tripCircuit('otel_logs', 'logsHost is not configured')
          }
          if (!tracesReady) {
            workflowController.tripCircuit('otel_traces', 'tracesHost is not configured')
          }
          if (!alertsReady) {
            workflowController.tripCircuit('otel_alerts', 'alertmanagerHost is not configured')
          }
        }

        const guardSnapshot = workflowController?.getSnapshot()
        return {
          owl: {
            bound: Boolean(owlSvc),
            ready: owlReady,
            endpointHost: owlStatus?.endpointHost ?? null,
          },
          otelProm: {
            bound: Boolean(otelSvc),
            metricsReady,
            logsReady,
            tracesReady,
            alertsReady,
            otlpHost: endpoints.otlpHost ?? null,
          },
          subagentAcp: {
            bound: Boolean(acpSvc),
            engines: acpStatus?.engines ?? [],
            recommendedEngine:
              typeof acpStatus?.recommendedEngine === 'string'
                ? acpStatus.recommendedEngine
                : null,
            clis: Array.isArray(acpStatus?.clis)
              ? acpStatus.clis.map((c: Record<string, unknown>) => ({
                  engine: c.engine ?? null,
                  available: Boolean(c.available),
                  transport: c.transport ?? null,
                  acpReady: typeof c.acpReady === 'boolean' ? c.acpReady : null,
                  authMethods: Array.isArray(c.authMethods) ? c.authMethods : [],
                  ...(typeof c.acpReason === 'string' ? { acpReason: c.acpReason } : {}),
                }))
              : [],
          },
          openCircuits: guardSnapshot ? guardSnapshot.openCircuits.map((c) => c.backend) : [],
          activeIncidentCount: incidentsList.incidents.filter(
            (i) => i.status !== 'resolved' && i.status !== 'failed',
          ).length,
        }
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'sre_alert_triage',
      description:
        'Normalize and deduplicate an incoming alert payload (Alertmanager v4, CloudEvents 1.0, Owl, or manual) or inspect an existing incident, persist state, and sync optional Kanban tasks.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          incidentId: { type: 'string', description: 'Existing incident ID to inspect when no payload is passed.' },
          payload: { type: 'object', description: 'Raw alert webhook payload (Alertmanager v4, CloudEvents 1.0, or Owl).' },
          source: { type: 'string', enum: ['alertmanager', 'cloudevents', 'owl', 'manual'] },
          severity: { type: 'string', description: 'Optional override/manual severity (P0-P3).' },
          service: { type: 'string', description: 'Service name for manual alert triage.' },
          title: { type: 'string', description: 'Alert title for manual alert triage.' },
          summary: { type: 'string', description: 'Alert summary for manual alert triage.' },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        const incidentId = typeof input.incidentId === 'string' ? input.incidentId.trim() : ''
        if (incidentId && input.payload === undefined && input.service === undefined && input.title === undefined) {
          const incident = await orchestrator.getIncident(incidentId)
          if (!incident) {
            return { found: false, incidentId }
          }
          return {
            found: true,
            incident,
            recommendedProfile: SRE_CLOSED_LOOP_PROFILE.id,
            nextTaskId: 't2-rca',
          }
        }

        const payload =
          input.payload !== undefined
            ? input.payload
            : {
                source: typeof input.source === 'string' ? input.source : 'manual',
                severity: typeof input.severity === 'string' ? input.severity : 'P2',
                service: typeof input.service === 'string' ? input.service : 'unknown-service',
                title: typeof input.title === 'string' ? input.title : 'Manual SRE Triage Alert',
                summary: typeof input.summary === 'string' ? input.summary : '',
              }

        const ingested = await orchestrator.ingestAlerts(payload)
        return {
          ...ingested,
          recommendedProfile: SRE_CLOSED_LOOP_PROFILE.id,
          nextTaskId: 't2-rca',
        }
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'sre_write_rca_report',
      description:
        'Persist a structured evidence-first Markdown RCA report under ./sre-reports/ or ./owl-reports/ and attach it to the incident record.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: [
          'incidentId',
          'timeRange',
          'toolsUsed',
          'rootCause',
          'confidence',
          'evidenceSummary',
          'inferences',
          'suspectedFiles',
          'rollbackPlan',
        ],
        properties: {
          incidentId: { type: 'string', description: 'Target SRE incident ID.' },
          timeRange: { type: 'string', description: 'Investigated telemetry time range (e.g. 2026-12-02T06:00Z..07:00Z).' },
          toolsUsed: { type: 'array', items: { type: 'string' } },
          rootCause: { type: 'string', description: 'Concise root-cause statement grounded in collected evidence.' },
          confidence: { type: 'number', description: 'Confidence score between 0.0 and 1.0.' },
          evidenceSummary: { type: 'array', items: { type: 'string' } },
          inferences: { type: 'array', items: { type: 'string' } },
          suspectedFiles: { type: 'array', items: { type: 'string' } },
          rollbackPlan: { type: 'string', description: 'Actionable rollback or mitigation plan.' },
          evidenceStatus: {
            type: 'string',
            enum: ['actionable', 'insufficient_evidence', 'no_defect'],
            description: 'Optional explicit classification; non-actionable RCAs short-circuit repair in code.',
          },
          reportDir: { type: 'string', enum: ['sre-reports', 'owl-reports'] },
          fileName: { type: 'string', description: 'Optional Markdown filename override.' },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        const result = await orchestrator.writeRcaReport({
          incidentId: String(input.incidentId ?? ''),
          timeRange: String(input.timeRange ?? 'last-1h'),
          toolsUsed: toStringArray(input.toolsUsed),
          rootCause: String(input.rootCause ?? ''),
          confidence: typeof input.confidence === 'number' ? input.confidence : 0.5,
          evidenceSummary: toStringArray(input.evidenceSummary),
          inferences: toStringArray(input.inferences),
          suspectedFiles: toStringArray(input.suspectedFiles),
          rollbackPlan: String(input.rollbackPlan ?? ''),
          ...(input.evidenceStatus === 'actionable' ||
          input.evidenceStatus === 'insufficient_evidence' ||
          input.evidenceStatus === 'no_defect'
            ? { evidenceStatus: input.evidenceStatus }
            : {}),
          ...(input.reportDir === 'owl-reports' || input.reportDir === 'sre-reports'
            ? { reportDir: input.reportDir }
            : {}),
          ...(typeof input.fileName === 'string' ? { fileName: input.fileName } : {}),
        })
        return result
      },
    }),
  )

  disposers.push(
    registry.register({
      name: 'sre_schedule_post_verify',
      description:
        'Schedule a delayed post-deploy verification check (e.g. 600s or 1800s after repair Draft PR merge) via the optional DSH schedule service.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['incidentId'],
        properties: {
          incidentId: { type: 'string', description: 'Incident ID entering post-deploy verification.' },
          afterSeconds: { type: 'integer', description: 'Delay in seconds before verification (e.g. 600 or 1800).' },
          sessionId: { type: 'string', description: 'Optional DSH session ID to receive the scheduled verification prompt.' },
          prUrl: { type: 'string', description: 'Optional merged PR URL under verification.' },
          service: { type: 'string', description: 'Target service name.' },
          prompt: { type: 'string', description: 'Optional custom verification prompt.' },
        },
      },
      output: createJsonToolOutput(),
      execute: async (input) => {
        return orchestrator.schedulePostVerify({
          incidentId: String(input.incidentId ?? ''),
          ...(typeof input.afterSeconds === 'number' ? { afterSeconds: input.afterSeconds } : {}),
          ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
          ...(typeof input.prUrl === 'string' ? { prUrl: input.prUrl } : {}),
          ...(typeof input.service === 'string' ? { service: input.service } : {}),
          ...(typeof input.prompt === 'string' ? { prompt: input.prompt } : {}),
        })
      },
    }),
  )

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}
