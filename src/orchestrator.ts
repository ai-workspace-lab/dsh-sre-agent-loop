import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  AlertDeduplicator,
  AlertNormalizationError,
  normalizeAlertPayload,
  verifyWebhookSignature,
} from './alerts.js'
import { SRE_CLOSED_LOOP_PROFILE } from './profiles.js'
import type {
  AlertEvent,
  AlertIngestItemResult,
  AlertIngestResult,
  AlertSeverity,
  AlertSource,
  IncidentCounts,
  IncidentRecord,
  IncidentStatus,
  OptionalCapabilities,
  RcaReport,
  RepairArtifact,
  SreAgentLoopConfig,
  SreLoopStatus,
} from './types.js'

const DEFAULT_DEDUP_WINDOW_MS = 300_000
const DEFAULT_VAULT_SCOPE = 'prod'

interface IncidentStoreFile {
  readonly version: 1
  readonly incidents: IncidentRecord[]
}

export interface WorkbenchAnalyticsLike {
  createBoardTask?(input: {
    readonly title: string
    readonly description?: string
    readonly status?: 'backlog' | 'todo' | 'in_progress' | 'done' | 'failed'
    readonly priority?: 'low' | 'medium' | 'high'
    readonly project?: string
    readonly labels?: readonly string[]
  }): Promise<{ readonly id: string }>
  updateBoardTask?(input: {
    readonly id: string
    readonly title?: string
    readonly description?: string
    readonly status?: 'backlog' | 'todo' | 'in_progress' | 'done' | 'failed'
    readonly priority?: 'low' | 'medium' | 'high'
    readonly project?: string
  }): Promise<{ readonly id: string }>
}

export interface ScheduleServiceLike {
  create?(
    sessionId: string,
    request: {
      readonly title: string
      readonly prompt: string
      readonly after_seconds: number
    },
  ): Promise<{ readonly id: string; readonly scheduledAt?: string }>
}

interface ConnectorsServiceLike {
  getInstanceSettings?(id: string):
    | {
        readonly enabled?: boolean
        readonly baseUrl?: string
        readonly namespace?: string
        readonly envRef?: string
      }
    | undefined
}

interface CredentialsServiceLike {
  readRecord?(key: string): Promise<
    | {
        readonly kind?: string
        readonly key?: string
        readonly payload?: { readonly accessToken?: string }
      }
    | undefined
  >
  resolve?(ref: string): Promise<{ readonly value?: string } | undefined>
}

export interface OrchestratorDeps {
  readonly nowFn?: () => number
  readonly env?: NodeJS.ProcessEnv
  readonly fetchFn?: typeof fetch
  readonly cwd?: string
}

export interface WriteRcaReportInput {
  readonly incidentId: string
  readonly timeRange: string
  readonly toolsUsed: readonly string[]
  readonly rootCause: string
  readonly confidence: number
  readonly evidenceSummary: readonly string[]
  readonly inferences: readonly string[]
  readonly suspectedFiles: readonly string[]
  readonly rollbackPlan: string
  readonly reportDir?: 'sre-reports' | 'owl-reports'
  readonly fileName?: string
}

export interface SchedulePostVerifyInput {
  readonly incidentId: string
  readonly afterSeconds?: number
  readonly sessionId?: string
  readonly prUrl?: string
  readonly service?: string
  readonly prompt?: string
}

export interface SchedulePostVerifyResult {
  readonly incidentId: string
  readonly scheduled: boolean
  readonly degraded: boolean
  readonly afterSeconds: number
  readonly scheduleId?: string
  readonly scheduledAt: string
  readonly reason?: string
}

export class SreOrchestratorError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(message: string, statusCode = 400, code = 'sre_orchestrator_error') {
    super(message)
    this.name = 'SreOrchestratorError'
    this.statusCode = statusCode
    this.code = code
  }
}

export function resolveDshHomeDir(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = explicit?.trim() || env.DSH_HOME?.trim() || env.XWORKMATE_DSH_HOME?.trim()
  if (candidate) return candidate
  return path.join(homedir(), '.dsh')
}

export function mapSeverityToBoardColumn(
  severity: AlertSeverity,
): 'backlog' | 'todo' {
  return severity === 'P0' || severity === 'P1' ? 'todo' : 'backlog'
}

export function mapIncidentStatusToBoardColumn(
  status: IncidentStatus,
  severity: AlertSeverity,
): 'backlog' | 'todo' | 'in_progress' | 'done' | 'failed' {
  switch (status) {
    case 'triaging':
      return mapSeverityToBoardColumn(severity)
    case 'investigating':
    case 'repairing':
    case 'awaiting_human_review':
    case 'verifying':
      return 'in_progress'
    case 'resolved':
      return 'done'
    case 'failed':
      return 'failed'
  }
}

function mapSeverityToPriority(severity: AlertSeverity): 'low' | 'medium' | 'high' {
  if (severity === 'P0' || severity === 'P1') return 'high'
  if (severity === 'P2') return 'medium'
  return 'low'
}

function computeIncidentCounts(incidents: readonly IncidentRecord[]): IncidentCounts {
  let triaging = 0
  let investigating = 0
  let repairing = 0
  let awaiting_human_review = 0
  let verifying = 0
  let resolved = 0
  let failed = 0

  for (const item of incidents) {
    switch (item.status) {
      case 'triaging':
        triaging += 1
        break
      case 'investigating':
        investigating += 1
        break
      case 'repairing':
        repairing += 1
        break
      case 'awaiting_human_review':
        awaiting_human_review += 1
        break
      case 'verifying':
        verifying += 1
        break
      case 'resolved':
        resolved += 1
        break
      case 'failed':
        failed += 1
        break
    }
  }

  return {
    triaging,
    investigating,
    repairing,
    awaiting_human_review,
    verifying,
    resolved,
    failed,
    total: incidents.length,
  }
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || fallback
}

function getCtxService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
  if (typeof getter === 'function') {
    const val = getter.call(ctx, name)
    if (val !== undefined) return val as T
  }
  return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
}

function validateVaultBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim())
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new SreOrchestratorError('Vault server URL must use HTTPS (or loopback HTTP)', 400, 'insecure_vault_url')
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function renderRcaMarkdown(report: RcaReport, incident?: IncidentRecord): string {
  const lines: string[] = [
    `# RCA Report: ${report.incidentId}`,
    '',
    `- **Incident ID**: \`${report.incidentId}\``,
    ...(incident
      ? [
          `- **Service**: \`${incident.service}\``,
          `- **Severity**: \`${incident.severity}\``,
          `- **Title**: ${incident.title}`,
        ]
      : []),
    `- **Time Range**: ${report.timeRange}`,
    `- **Confidence**: ${(Math.max(0, Math.min(1, report.confidence)) * 100).toFixed(0)}% (${report.confidence.toFixed(2)})`,
    `- **Tools Used**: ${report.toolsUsed.length > 0 ? report.toolsUsed.map((t) => `\`${t}\``).join(', ') : '_none recorded_'}`,
    '',
    '## Root Cause',
    '',
    report.rootCause,
    '',
    '## Evidence Summary (Verified Facts)',
    '',
    ...(report.evidenceSummary.length > 0
      ? report.evidenceSummary.map((item) => `- ${item}`)
      : ['- _No direct evidence recorded._']),
    '',
    '## Inferences & Hypotheses',
    '',
    ...(report.inferences.length > 0
      ? report.inferences.map((item) => `- ${item}`)
      : ['- _None._']),
    '',
    '## Suspected Files',
    '',
    ...(report.suspectedFiles.length > 0
      ? report.suspectedFiles.map((file) => `- \`${file}\``)
      : ['- _None identified._']),
    '',
    '## Rollback Plan',
    '',
    report.rollbackPlan,
    '',
  ]
  return lines.join('\n')
}

export class SreIncidentOrchestrator {
  readonly #ctx: Context
  readonly #dshHome: string
  readonly #workspaceRoot: string
  readonly #reportsDir: 'sre-reports' | 'owl-reports'
  readonly #storePath: string
  readonly #vaultScope: string
  readonly #staticSecrets: Readonly<Partial<Record<AlertSource, string>>>
  readonly #deduplicator: AlertDeduplicator
  readonly #nowFn: () => number
  readonly #fetchFn: typeof fetch
  readonly #injectedServices = new Set<string>()
  #writeChain: Promise<unknown> = Promise.resolve()

  constructor(
    ctx: Context,
    config: SreAgentLoopConfig = {},
    deps: OrchestratorDeps = {},
  ) {
    this.#ctx = ctx
    this.#nowFn = deps.nowFn ?? Date.now
    this.#fetchFn = deps.fetchFn ?? fetch
    this.#dshHome = resolveDshHomeDir(config.dshHome, deps.env)
    this.#workspaceRoot = path.resolve(config.workspaceRoot?.trim() || deps.cwd || process.cwd())
    this.#reportsDir = config.reportsDir === 'owl-reports' ? 'owl-reports' : 'sre-reports'
    this.#storePath = path.join(this.#dshHome, 'storages', 'sre-agent-loop-incidents.json')
    this.#vaultScope = sanitizeSegment(config.vaultScope ?? DEFAULT_VAULT_SCOPE, DEFAULT_VAULT_SCOPE)
    this.#staticSecrets = config.webhookSecrets ?? {}
    this.#deduplicator = new AlertDeduplicator({
      windowMs: config.dedupWindowMs ?? DEFAULT_DEDUP_WINDOW_MS,
      nowFn: this.#nowFn,
    })

    this.bindOptionalServices()
  }

  private bindOptionalServices(): void {
    const injectFn = (
      this.#ctx as unknown as {
        inject?: (deps: string[], cb: (c: Context) => void) => void
      }
    ).inject
    if (typeof injectFn !== 'function') return

    const optionalNames = [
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

    for (const serviceName of optionalNames) {
      injectFn.call(this.#ctx, [serviceName], (serviceCtx: Context) => {
        this.#injectedServices.add(serviceName)
        serviceCtx.effect(() => () => {
          this.#injectedServices.delete(serviceName)
        }, `dsh-sre-agent-loop: optional:${serviceName}`)
      })
    }
  }

  get dshHome(): string {
    return this.#dshHome
  }

  get storePath(): string {
    return this.#storePath
  }

  get deduplicator(): AlertDeduplicator {
    return this.#deduplicator
  }

  discoverCapabilities(): OptionalCapabilities {
    const has = (name: string): boolean =>
      this.#injectedServices.has(name) || getCtxService(this.#ctx, name) !== undefined

    return {
      subagentAcp: has('subagentAcp'),
      connectorOwl: has('connectorOwl'),
      connectorOtelProm: has('connectorOtelProm'),
      workbenchAnalytics: has('workbenchAnalytics'),
      connectors: has('connectors'),
      credentials: has('credentials'),
      schedule: has('schedule'),
      tools: has('tools'),
      webServer: has('webServer'),
    }
  }

  private serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#writeChain.then(fn, fn)
    this.#writeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async loadIncidents(): Promise<IncidentRecord[]> {
    try {
      const raw = await readFile(this.#storePath, 'utf8')
      const parsed = JSON.parse(raw) as IncidentStoreFile
      if (parsed && Array.isArray(parsed.incidents)) {
        return parsed.incidents
      }
      return []
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return []
      throw new SreOrchestratorError(
        `Failed to read incident store: ${error instanceof Error ? error.message : String(error)}`,
        500,
        'incident_store_read_error',
      )
    }
  }

  private async saveIncidents(incidents: readonly IncidentRecord[]): Promise<void> {
    await mkdir(path.dirname(this.#storePath), { recursive: true })
    const tmpPath = `${this.#storePath}.tmp-${process.pid}-${this.#nowFn()}-${Math.random().toString(36).slice(2, 8)}`
    const payload: IncidentStoreFile = {
      version: 1,
      incidents: [...incidents],
    }
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8')
    await rename(tmpPath, this.#storePath)
  }

  private async syncBoardCardForIncident(
    incident: IncidentRecord,
    mode: 'create' | 'update',
  ): Promise<string | undefined> {
    const board = getCtxService<WorkbenchAnalyticsLike>(this.#ctx, 'workbenchAnalytics')
    if (!board) return incident.boardTaskId

    const column = mapIncidentStatusToBoardColumn(incident.status, incident.severity)
    const priority = mapSeverityToPriority(incident.severity)
    const title = `[${incident.severity}] ${incident.service}: ${incident.title}`.slice(0, 200)
    const description = [
      `Incident: ${incident.id}`,
      `Source: ${incident.source}`,
      `Status: ${incident.status}`,
      `Occurrences: ${incident.occurrenceCount} (suppressed: ${incident.suppressedCount})`,
      '',
      incident.summary,
    ].join('\n')

    try {
      if (mode === 'create' || !incident.boardTaskId) {
        if (typeof board.createBoardTask !== 'function') return incident.boardTaskId
        const created = await board.createBoardTask({
          title,
          description,
          status: column,
          priority,
          project: incident.service,
          labels: ['sre', incident.severity.toLowerCase(), incident.source],
        })
        return created?.id
      }
      if (typeof board.updateBoardTask === 'function') {
        await board.updateBoardTask({
          id: incident.boardTaskId,
          title,
          description,
          status: column,
          priority,
          project: incident.service,
        })
      }
      return incident.boardTaskId
    } catch (error) {
      this.#ctx.logger?.warn?.(
        'sre-agent-loop: optional workbenchAnalytics sync failed: %s',
        error instanceof Error ? error.message : String(error),
      )
      return incident.boardTaskId
    }
  }

  /**
   * Resolves a webhook HMAC secret from Vault KV v2
   * (`kv/data/<scope>/svc.plus/services/sre-agent-loop/webhooks/<source>`)
   * when `connectors` + `credentials` (`vault-server`) are bound, falling back
   * to explicit plugin config secrets if configured.
   */
  async lookupWebhookSecret(source: AlertSource): Promise<string | undefined> {
    const connectors = getCtxService<ConnectorsServiceLike>(this.#ctx, 'connectors')
    const credentials = getCtxService<CredentialsServiceLike>(this.#ctx, 'credentials')

    if (connectors && credentials) {
      try {
        const settings = connectors.getInstanceSettings?.('vault-server')
        if (settings && settings.enabled !== false && settings.baseUrl) {
          const baseUrl = validateVaultBaseUrl(settings.baseUrl)
          const record = await credentials.readRecord?.('connectors/vault-server')
          let token =
            record?.kind === 'api-key'
              ? record.key
              : record?.payload?.accessToken
          if (!token) {
            const envRef = settings.envRef || 'VAULT_TOKEN'
            const resolved = await credentials.resolve?.(envRef)
            token = resolved?.value
          }
          if (token) {
            const safeSource = sanitizeSegment(source, 'manual')
            const kvUrl = `${baseUrl}/v1/kv/data/${this.#vaultScope}/svc.plus/services/sre-agent-loop/webhooks/${safeSource}`
            const headers: Record<string, string> = {
              accept: 'application/json',
              'X-Vault-Token': token,
              ...(settings.namespace ? { 'X-Vault-Namespace': settings.namespace } : {}),
            }
            const res = await this.#fetchFn(kvUrl, { method: 'GET', headers })
            if (res.ok) {
              const body = (await res.json()) as {
                data?: {
                  data?: {
                    secret?: unknown
                    hmacSecret?: unknown
                    hmac_secret?: unknown
                    token?: unknown
                  }
                }
              }
              const kvData = body?.data?.data
              const candidate =
                kvData?.secret ?? kvData?.hmacSecret ?? kvData?.hmac_secret ?? kvData?.token
              if (typeof candidate === 'string' && candidate.trim().length > 0) {
                return candidate.trim()
              }
            }
          }
        }
      } catch (error) {
        this.#ctx.logger?.warn?.(
          'sre-agent-loop: Vault webhook secret lookup failed for %s: %s',
          source,
          error instanceof Error ? error.message : String(error),
        )
      }
    }

    const fallback = this.#staticSecrets[source]
    return typeof fallback === 'string' && fallback.trim() ? fallback.trim() : undefined
  }

  async verifyIncomingWebhookSignature(
    rawBody: string | Buffer,
    signatureHeader: string | undefined,
    preferredSource?: AlertSource,
  ): Promise<boolean> {
    if (!signatureHeader) return false
    const sources: AlertSource[] = preferredSource
      ? [preferredSource]
      : ['alertmanager', 'cloudevents', 'owl', 'manual']
    for (const source of sources) {
      const secret = await this.lookupWebhookSecret(source)
      if (secret && verifyWebhookSignature(rawBody, signatureHeader, secret)) {
        return true
      }
    }
    return false
  }

  async listIncidents(filter?: {
    readonly status?: IncidentStatus
    readonly service?: string
  }): Promise<{ readonly incidents: readonly IncidentRecord[]; readonly counts: IncidentCounts }> {
    const all = await this.loadIncidents()
    const sorted = [...all].sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    const filtered = sorted.filter((item) => {
      if (filter?.status && item.status !== filter.status) return false
      if (filter?.service && item.service !== filter.service) return false
      return true
    })
    return {
      incidents: filtered,
      counts: computeIncidentCounts(sorted),
    }
  }

  async getIncident(id: string): Promise<IncidentRecord | undefined> {
    const all = await this.loadIncidents()
    return all.find((item) => item.id === id)
  }

  async ingestAlerts(payload: unknown): Promise<AlertIngestResult> {
    let events: AlertEvent[]
    try {
      events = normalizeAlertPayload(payload, this.#nowFn)
    } catch (error) {
      if (error instanceof AlertNormalizationError) {
        throw new SreOrchestratorError(error.message, error.statusCode, error.code)
      }
      throw error
    }

    return this.serializeWrite(async () => {
      const incidents = await this.loadIncidents()
      const items: AlertIngestItemResult[] = []
      let createdCount = 0
      let updatedCount = 0
      let suppressedCount = 0

      for (const event of events) {
        const decision = this.#deduplicator.evaluate(event)
        const now = this.#nowFn()
        const existingIdx = incidents.findIndex(
          (inc) => inc.fingerprint === event.fingerprint && inc.status !== 'resolved' && inc.status !== 'failed',
        )

        if (!decision.accepted) {
          suppressedCount += 1
          if (existingIdx >= 0) {
            const curr = incidents[existingIdx]!
            const updated: IncidentRecord = {
              ...curr,
              suppressedCount: curr.suppressedCount + 1,
              occurrenceCount: curr.occurrenceCount + 1,
              lastSeenAt: event.startsAt,
              updatedAtMs: now,
            }
            incidents[existingIdx] = updated
            updatedCount += 1
            items.push({
              event,
              accepted: false,
              dedupReason: decision.reason,
              created: false,
              incident: updated,
            })
          } else {
            const fallback =
              incidents.find((inc) => inc.fingerprint === event.fingerprint) ??
              (await this.createNewIncidentRecord(event, now))
            items.push({
              event,
              accepted: false,
              dedupReason: decision.reason,
              created: false,
              incident: fallback,
            })
          }
          continue
        }

        if (event.status === 'resolved') {
          if (existingIdx >= 0) {
            const curr = incidents[existingIdx]!
            let next: IncidentRecord = {
              ...curr,
              status: 'resolved',
              occurrenceCount: curr.occurrenceCount + 1,
              lastSeenAt: event.startsAt,
              updatedAtMs: now,
            }
            const boardTaskId = await this.syncBoardCardForIncident(next, 'update')
            if (boardTaskId && boardTaskId !== next.boardTaskId) {
              next = { ...next, boardTaskId }
            }
            incidents[existingIdx] = next
            updatedCount += 1
            items.push({
              event,
              accepted: true,
              dedupReason: decision.reason,
              created: false,
              incident: next,
            })
            continue
          }
          const resolvedRecord = await this.createNewIncidentRecord(event, now, 'resolved')
          incidents.push(resolvedRecord)
          createdCount += 1
          items.push({
            event,
            accepted: true,
            dedupReason: decision.reason,
            created: true,
            incident: resolvedRecord,
          })
          continue
        }

        if (existingIdx >= 0) {
          const curr = incidents[existingIdx]!
          let next: IncidentRecord = {
            ...curr,
            severity: event.severity,
            title: event.title,
            summary: event.summary,
            occurrenceCount: curr.occurrenceCount + 1,
            lastSeenAt: event.startsAt,
            updatedAtMs: now,
            labels: { ...curr.labels, ...event.labels },
            annotations: { ...curr.annotations, ...event.annotations },
            ...(event.generatorUrl ? { generatorUrl: event.generatorUrl } : {}),
          }
          const boardTaskId = await this.syncBoardCardForIncident(next, 'update')
          if (boardTaskId && boardTaskId !== next.boardTaskId) {
            next = { ...next, boardTaskId }
          }
          incidents[existingIdx] = next
          updatedCount += 1
          items.push({
            event,
            accepted: true,
            dedupReason: decision.reason,
            created: false,
            incident: next,
          })
        } else {
          const created = await this.createNewIncidentRecord(event, now, 'triaging')
          incidents.push(created)
          createdCount += 1
          items.push({
            event,
            accepted: true,
            dedupReason: decision.reason,
            created: true,
            incident: created,
          })
        }
      }

      await this.saveIncidents(incidents)
      return {
        received: events.length,
        created: createdCount,
        updated: updatedCount,
        suppressed: suppressedCount,
        items,
      }
    })
  }

  private async createNewIncidentRecord(
    event: AlertEvent,
    nowMs: number,
    status: IncidentStatus = 'triaging',
  ): Promise<IncidentRecord> {
    const id = `inc-${sanitizeSegment(event.fingerprint, 'alert')}-${randomUUID().slice(0, 8)}`
    const base: IncidentRecord = {
      id,
      fingerprint: event.fingerprint,
      source: event.source,
      severity: event.severity,
      service: event.service,
      title: event.title,
      summary: event.summary,
      status,
      suppressedCount: 0,
      occurrenceCount: 1,
      firstSeenAt: event.startsAt,
      lastSeenAt: event.startsAt,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      labels: { ...event.labels },
      annotations: { ...event.annotations },
      ...(event.generatorUrl ? { generatorUrl: event.generatorUrl } : {}),
    }
    const boardTaskId = await this.syncBoardCardForIncident(base, 'create')
    return boardTaskId ? { ...base, boardTaskId } : base
  }

  async transitionIncident(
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
    const trimmed = incidentId.trim()
    if (!trimmed) {
      throw new SreOrchestratorError('incidentId is required', 400, 'invalid_incident_id')
    }
    return this.serializeWrite(async () => {
      const incidents = await this.loadIncidents()
      const idx = incidents.findIndex((inc) => inc.id === trimmed)
      if (idx < 0) {
        throw new SreOrchestratorError(`Incident "${trimmed}" not found`, 404, 'incident_not_found')
      }
      const curr = incidents[idx]!
      const now = this.#nowFn()
      let next: IncidentRecord = {
        ...curr,
        status: patch.status ?? curr.status,
        ...(patch.rcaReport !== undefined ? { rcaReport: patch.rcaReport } : {}),
        ...(patch.repairArtifact !== undefined ? { repairArtifact: patch.repairArtifact } : {}),
        ...(patch.verificationScheduleId !== undefined
          ? { verificationScheduleId: patch.verificationScheduleId }
          : {}),
        ...(patch.verificationScheduledAt !== undefined
          ? { verificationScheduledAt: patch.verificationScheduledAt }
          : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
        updatedAtMs: now,
      }
      const boardTaskId = await this.syncBoardCardForIncident(next, 'update')
      if (boardTaskId && boardTaskId !== next.boardTaskId) {
        next = { ...next, boardTaskId }
      }
      incidents[idx] = next
      await this.saveIncidents(incidents)
      return next
    })
  }

  async writeRcaReport(input: WriteRcaReportInput): Promise<{
    readonly report: RcaReport
    readonly markdown: string
    readonly incident?: IncidentRecord
  }> {
    const incidentId = input.incidentId.trim()
    if (!incidentId) {
      throw new SreOrchestratorError('incidentId is required', 400, 'invalid_incident_id')
    }
    const targetDirName = input.reportDir === 'owl-reports' ? 'owl-reports' : this.#reportsDir
    const reportsRoot = path.resolve(this.#workspaceRoot, targetDirName)
    const rawFile = input.fileName?.trim() || `${sanitizeSegment(incidentId, 'incident')}-rca.md`
    const safeFile = sanitizeSegment(path.basename(rawFile), `${sanitizeSegment(incidentId, 'incident')}-rca.md`)
    const finalName = safeFile.endsWith('.md') ? safeFile : `${safeFile}.md`
    const absPath = path.resolve(reportsRoot, finalName)
    if (!absPath.startsWith(`${reportsRoot}${path.sep}`)) {
      throw new SreOrchestratorError('Report path escaped target directory', 400, 'invalid_report_path')
    }

    const relPath = `./${path.posix.join(targetDirName, finalName)}`
    const report: RcaReport = {
      incidentId,
      timeRange: input.timeRange.trim() || 'last-1h',
      toolsUsed: [...input.toolsUsed],
      rootCause: input.rootCause.trim(),
      confidence: Math.max(0, Math.min(1, Number.isFinite(input.confidence) ? input.confidence : 0)),
      evidenceSummary: [...input.evidenceSummary],
      inferences: [...input.inferences],
      suspectedFiles: [...input.suspectedFiles],
      rollbackPlan: input.rollbackPlan.trim(),
      reportPath: relPath,
    }

    const existing = await this.getIncident(incidentId)
    const markdown = renderRcaMarkdown(report, existing)
    await mkdir(reportsRoot, { recursive: true })
    await writeFile(absPath, markdown, 'utf8')

    let updatedIncident: IncidentRecord | undefined
    if (existing) {
      const nextStatus: IncidentStatus =
        existing.status === 'triaging' ? 'investigating' : existing.status
      updatedIncident = await this.transitionIncident(incidentId, {
        status: nextStatus,
        rcaReport: report,
      })
    }

    return {
      report,
      markdown,
      ...(updatedIncident ? { incident: updatedIncident } : {}),
    }
  }

  async schedulePostVerify(
    input: SchedulePostVerifyInput,
  ): Promise<SchedulePostVerifyResult> {
    const incidentId = input.incidentId.trim()
    if (!incidentId) {
      throw new SreOrchestratorError('incidentId is required', 400, 'invalid_incident_id')
    }
    const rawAfter = input.afterSeconds ?? 600
    const afterSeconds = Number.isFinite(rawAfter) && rawAfter >= 60 ? Math.round(rawAfter) : 600
    const now = this.#nowFn()
    const scheduledAt = new Date(now + afterSeconds * 1000).toISOString()

    const existing = await this.getIncident(incidentId)
    const serviceName = input.service?.trim() || existing?.service || 'unknown-service'
    const prompt =
      input.prompt?.trim() ||
      `Run post-deploy SRE verification for incident ${incidentId} (service: ${serviceName}${input.prUrl ? `, PR: ${input.prUrl}` : ''}). Re-check error rates, latency p95/p99, and alert clearance; then transition incident to resolved or failed.`

    const scheduleSvc = getCtxService<ScheduleServiceLike>(this.#ctx, 'schedule')
    let scheduleId: string | undefined
    let scheduled = false
    let degraded = false
    let reason: string | undefined

    if (scheduleSvc && typeof scheduleSvc.create === 'function') {
      try {
        const sessionId = input.sessionId?.trim() || `sre-${incidentId}`
        const created = await scheduleSvc.create(sessionId, {
          title: `SRE Post-Verify ${incidentId}`,
          prompt,
          after_seconds: afterSeconds,
        })
        scheduleId = created?.id
        scheduled = true
      } catch (error) {
        degraded = true
        reason = error instanceof Error ? error.message : String(error)
      }
    } else {
      degraded = true
      reason = 'schedule_service_unavailable'
    }

    if (existing) {
      await this.transitionIncident(incidentId, {
        status: 'verifying',
        ...(scheduleId ? { verificationScheduleId: scheduleId } : {}),
        verificationScheduledAt: scheduledAt,
      })
    }

    return {
      incidentId,
      scheduled,
      degraded,
      afterSeconds,
      ...(scheduleId ? { scheduleId } : {}),
      scheduledAt,
      ...(reason ? { reason } : {}),
    }
  }

  async getStatus(): Promise<SreLoopStatus> {
    const { counts } = await this.listIncidents()
    return {
      plugin: '@ai-workspace-lab/dsh-sre-agent-loop',
      service: 'sreAgentLoop',
      dshHome: this.#dshHome,
      dedupWindowMs: this.#deduplicator.windowMs,
      capabilities: this.discoverCapabilities(),
      incidentCounts: counts,
      loadedProfiles: [SRE_CLOSED_LOOP_PROFILE.id],
    }
  }
}
