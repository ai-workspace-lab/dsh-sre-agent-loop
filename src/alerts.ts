import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { AlertEvent, AlertSeverity, AlertSource, AlertStatus } from './types.js'

const DEFAULT_DEDUP_WINDOW_MS = 300_000
const MAX_TITLE_LENGTH = 200

export class AlertNormalizationError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(message: string, statusCode = 400, code = 'invalid_alert_payload') {
    super(message)
    this.name = 'AlertNormalizationError'
    this.statusCode = statusCode
    this.code = code
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

function toStringRecord(value: unknown): Record<string, string> {
  const rec = asRecord(value)
  if (!rec) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string') {
      out[k] = v
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v)
    }
  }
  return out
}

function firstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

export function normalizeSeverity(raw: unknown, fallback: AlertSeverity = 'P2'): AlertSeverity {
  if (typeof raw !== 'string') return fallback
  const value = raw.trim().toLowerCase()
  if (!value) return fallback
  if (value === 'p0' || value === 'sev0' || value === 's0' || value === 'critical' || value === 'emergency' || value === 'fatal') {
    return 'P0'
  }
  if (value === 'p1' || value === 'sev1' || value === 's1' || value === 'high' || value === 'error' || value === 'major' || value === 'page') {
    return 'P1'
  }
  if (value === 'p2' || value === 'sev2' || value === 's2' || value === 'medium' || value === 'moderate' || value === 'warning' || value === 'warn') {
    return 'P2'
  }
  if (value === 'p3' || value === 'sev3' || value === 's3' || value === 'low' || value === 'minor' || value === 'info' || value === 'notice') {
    return 'P3'
  }
  return fallback
}

export function normalizeAlertStatus(raw: unknown, fallback: AlertStatus = 'firing'): AlertStatus {
  if (typeof raw !== 'string') return fallback
  const value = raw.trim().toLowerCase()
  if (value === 'resolved' || value === 'ok' || value === 'closed' || value === 'recovered' || value === 'clear') {
    return 'resolved'
  }
  if (value === 'firing' || value === 'alerting' || value === 'open' || value === 'triggered' || value === 'active') {
    return 'firing'
  }
  return fallback
}

function normalizeIsoTimestamp(raw: unknown, fallbackMs: number): string {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim())
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000
    return new Date(ms).toISOString()
  }
  return new Date(fallbackMs).toISOString()
}

export function computeAlertFingerprint(parts: {
  readonly source: AlertSource
  readonly service: string
  readonly title: string
  readonly labels: Readonly<Record<string, string>>
}): string {
  const sortedLabels = Object.keys(parts.labels)
    .sort()
    .map((key) => `${key}=${parts.labels[key]}`)
    .join('&')
  const raw = `${parts.source}|${parts.service}|${parts.title}|${sortedLabels}`
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

/**
 * Normalizes Prometheus Alertmanager Webhook v4 payloads into portable AlertEvent items.
 */
export function normalizeAlertmanagerWebhook(
  payload: unknown,
  nowFn: () => number = Date.now,
): AlertEvent[] {
  const root = asRecord(payload)
  if (!root || !Array.isArray(root.alerts)) {
    throw new AlertNormalizationError('Alertmanager webhook payload must contain an alerts array')
  }
  const now = nowFn()
  const commonLabels = toStringRecord(root.commonLabels)
  const commonAnnotations = toStringRecord(root.commonAnnotations)
  const rootStatus = normalizeAlertStatus(root.status, 'firing')
  const externalUrl = firstNonEmptyString(root.externalURL)

  const events: AlertEvent[] = []
  for (let i = 0; i < root.alerts.length; i += 1) {
    const item = asRecord(root.alerts[i])
    if (!item) continue
    const labels: Record<string, string> = {
      ...commonLabels,
      ...toStringRecord(item.labels),
    }
    const annotations: Record<string, string> = {
      ...commonAnnotations,
      ...toStringRecord(item.annotations),
    }
    const status = normalizeAlertStatus(item.status, rootStatus)
    const service = firstNonEmptyString(
      labels.service,
      labels.app,
      labels.job,
      labels.deployment,
      labels.namespace,
      'unknown-service',
    )!
    const title = (
      firstNonEmptyString(
        annotations.title,
        labels.alertname,
        annotations.summary,
        `Alert on ${service}`,
      )!
    ).slice(0, MAX_TITLE_LENGTH)
    const summary = firstNonEmptyString(
      annotations.description,
      annotations.summary,
      annotations.message,
      title,
    )!
    const severity = normalizeSeverity(labels.severity ?? annotations.severity, 'P2')
    const fingerprint =
      firstNonEmptyString(item.fingerprint, labels.fingerprint) ??
      computeAlertFingerprint({ source: 'alertmanager', service, title, labels })
    const startsAt = normalizeIsoTimestamp(item.startsAt, now)
    const generatorUrl = firstNonEmptyString(item.generatorURL, item.generatorUrl, externalUrl)
    const id = `am-${fingerprint}-${Date.parse(startsAt) || now}`

    events.push({
      id,
      fingerprint,
      source: 'alertmanager',
      severity,
      status,
      service,
      title,
      summary,
      startsAt,
      labels,
      annotations,
      ...(generatorUrl ? { generatorUrl } : {}),
    })
  }
  return events
}

/**
 * Normalizes a CloudEvents 1.0 envelope (single object or batch array) into AlertEvent[].
 */
export function normalizeCloudEvent(
  payload: unknown,
  nowFn: () => number = Date.now,
): AlertEvent[] {
  const list = Array.isArray(payload) ? payload : [payload]
  const now = nowFn()
  const events: AlertEvent[] = []

  for (const rawEntry of list) {
    const ce = asRecord(rawEntry)
    if (!ce || ce.specversion !== '1.0') {
      throw new AlertNormalizationError('CloudEvents 1.0 payload must specify specversion: "1.0"')
    }
    const ceId = firstNonEmptyString(ce.id)
    const ceSource = firstNonEmptyString(ce.source)
    const ceType = firstNonEmptyString(ce.type)
    if (!ceId || !ceSource || !ceType) {
      throw new AlertNormalizationError('CloudEvents 1.0 payload requires id, source, and type')
    }

    const data = asRecord(ce.data) ?? {}
    const labels: Record<string, string> = {
      ...toStringRecord(data.labels),
      'ce.source': ceSource,
      'ce.type': ceType,
      ...(firstNonEmptyString(ce.subject) ? { 'ce.subject': firstNonEmptyString(ce.subject)! } : {}),
    }
    const annotations: Record<string, string> = {
      ...toStringRecord(data.annotations),
    }

    const typeLower = ceType.toLowerCase()
    const inferredStatus: AlertStatus =
      typeLower.endsWith('.resolved') || typeLower.includes('resolved') ? 'resolved' : 'firing'
    const status = normalizeAlertStatus(data.status ?? data.state, inferredStatus)
    const service = firstNonEmptyString(
      data.service,
      labels.service,
      labels.app,
      ce.subject,
      ceSource,
    )!
    const title = (
      firstNonEmptyString(
        data.title,
        data.alertname,
        annotations.summary,
        ce.subject,
        ceType,
      )!
    ).slice(0, MAX_TITLE_LENGTH)
    const summary = firstNonEmptyString(
      data.summary,
      data.description,
      data.message,
      annotations.description,
      title,
    )!
    const severity = normalizeSeverity(data.severity ?? labels.severity ?? ce.severity, 'P2')
    const startsAt = normalizeIsoTimestamp(data.startsAt ?? ce.time, now)
    const fingerprint =
      firstNonEmptyString(data.fingerprint, ce.fingerprint, labels.fingerprint) ??
      computeAlertFingerprint({ source: 'cloudevents', service, title, labels })
    const generatorUrl = firstNonEmptyString(data.generatorUrl, data.generatorURL, data.url)

    events.push({
      id: ceId,
      fingerprint,
      source: 'cloudevents',
      severity,
      status,
      service,
      title,
      summary,
      startsAt,
      labels,
      annotations,
      ...(generatorUrl ? { generatorUrl } : {}),
    })
  }

  return events
}

/**
 * Normalizes Owl observability alert/event payloads into AlertEvent[].
 */
export function normalizeOwlEvent(
  payload: unknown,
  nowFn: () => number = Date.now,
): AlertEvent[] {
  const root = asRecord(payload)
  if (!root) {
    throw new AlertNormalizationError('Owl event payload must be an object')
  }
  const now = nowFn()
  const rawEvents = Array.isArray(root.events)
    ? root.events
    : Array.isArray(root.alerts)
      ? root.alerts
      : [asRecord(root.event) ?? asRecord(root.alert) ?? asRecord(root.data) ?? root]

  const events: AlertEvent[] = []
  for (const rawEntry of rawEvents) {
    const entry = asRecord(rawEntry)
    if (!entry) continue
    const labels: Record<string, string> = {
      ...toStringRecord(root.labels),
      ...toStringRecord(entry.labels),
      ...toStringRecord(entry.tags),
    }
    const annotations: Record<string, string> = {
      ...toStringRecord(root.annotations),
      ...toStringRecord(entry.annotations),
    }
    const service = firstNonEmptyString(
      entry.service,
      root.service,
      labels.service,
      entry.resource,
      entry.component,
      'owl-monitored-service',
    )!
    const title = (
      firstNonEmptyString(
        entry.title,
        entry.ruleName,
        entry.rule_name,
        entry.name,
        root.title,
        `Owl alert on ${service}`,
      )!
    ).slice(0, MAX_TITLE_LENGTH)
    const summary = firstNonEmptyString(
      entry.summary,
      entry.message,
      entry.description,
      root.summary,
      title,
    )!
    const severity = normalizeSeverity(
      entry.severity ?? entry.level ?? root.severity ?? labels.severity,
      'P2',
    )
    const status = normalizeAlertStatus(entry.status ?? entry.state ?? root.status, 'firing')
    const startsAt = normalizeIsoTimestamp(
      entry.startsAt ?? entry.timestamp ?? entry.occurredAt ?? root.timestamp,
      now,
    )
    const fingerprint =
      firstNonEmptyString(
        entry.fingerprint,
        entry.ruleId,
        entry.rule_id,
        root.fingerprint,
      ) ?? computeAlertFingerprint({ source: 'owl', service, title, labels })
    const generatorUrl = firstNonEmptyString(entry.generatorUrl, entry.url, entry.link, root.url)
    const id =
      firstNonEmptyString(entry.id, entry.eventId, entry.event_id, root.id) ??
      `owl-${fingerprint}-${Date.parse(startsAt) || now}`

    events.push({
      id,
      fingerprint,
      source: 'owl',
      severity,
      status,
      service,
      title,
      summary,
      startsAt,
      labels,
      annotations,
      ...(generatorUrl ? { generatorUrl } : {}),
    })
  }
  return events
}

function normalizeManualEvent(payload: unknown, nowFn: () => number = Date.now): AlertEvent[] {
  const root = asRecord(payload)
  if (!root) {
    throw new AlertNormalizationError('Alert payload must be a JSON object or CloudEvents array')
  }
  const now = nowFn()
  const labels = toStringRecord(root.labels)
  const annotations = toStringRecord(root.annotations)
  const service = firstNonEmptyString(root.service, labels.service, 'unknown-service')!
  const title = (firstNonEmptyString(root.title, root.alertname, `Manual alert on ${service}`)!).slice(
    0,
    MAX_TITLE_LENGTH,
  )
  const summary = firstNonEmptyString(root.summary, root.description, root.message, title)!
  const severity = normalizeSeverity(root.severity ?? labels.severity, 'P2')
  const status = normalizeAlertStatus(root.status, 'firing')
  const startsAt = normalizeIsoTimestamp(root.startsAt, now)
  const fingerprint =
    firstNonEmptyString(root.fingerprint) ??
    computeAlertFingerprint({ source: 'manual', service, title, labels })
  const generatorUrl = firstNonEmptyString(root.generatorUrl, root.generatorURL)
  const id = firstNonEmptyString(root.id) ?? `manual-${fingerprint}-${Date.parse(startsAt) || now}`

  return [
    {
      id,
      fingerprint,
      source: 'manual',
      severity,
      status,
      service,
      title,
      summary,
      startsAt,
      labels,
      annotations,
      ...(generatorUrl ? { generatorUrl } : {}),
    },
  ]
}

/**
 * Auto-detects Alertmanager v4, CloudEvents 1.0, Owl Event, or manual alert payloads.
 */
export function normalizeAlertPayload(
  payload: unknown,
  nowFn: () => number = Date.now,
): AlertEvent[] {
  if (Array.isArray(payload)) {
    if (payload.length === 0) return []
    const first = asRecord(payload[0])
    if (first?.specversion === '1.0') {
      return normalizeCloudEvent(payload, nowFn)
    }
    throw new AlertNormalizationError('Unsupported array alert payload format')
  }

  const root = asRecord(payload)
  if (!root) {
    throw new AlertNormalizationError('Alert payload must be a JSON object')
  }

  if (root.specversion === '1.0') {
    return normalizeCloudEvent(root, nowFn)
  }
  if (Array.isArray(root.alerts) && (root.source === undefined || root.source === 'alertmanager')) {
    return normalizeAlertmanagerWebhook(root, nowFn)
  }
  if (
    root.source === 'owl' ||
    root.provider === 'owl' ||
    typeof root.ruleId === 'string' ||
    typeof root.rule_id === 'string' ||
    asRecord(root.event) !== undefined ||
    Array.isArray(root.events)
  ) {
    return normalizeOwlEvent(root, nowFn)
  }
  return normalizeManualEvent(root, nowFn)
}

/**
 * Constant-time HMAC-SHA256 webhook signature verification.
 * Accepts `sha256=<hex>` (case-insensitive prefix) or raw 64-character `<hex>`.
 */
export function verifyWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string | undefined,
): boolean {
  if (!secret || !signatureHeader) return false
  const trimmedSecret = secret.trim()
  const trimmedHeader = signatureHeader.trim()
  if (!trimmedSecret || !trimmedHeader) return false

  const lower = trimmedHeader.toLowerCase()
  const hexPart = lower.startsWith('sha256=') ? trimmedHeader.slice(7).trim() : trimmedHeader
  if (!/^[0-9a-fA-F]{64}$/.test(hexPart)) {
    return false
  }

  const provided = Buffer.from(hexPart, 'hex')
  const expected = createHmac('sha256', trimmedSecret).update(rawBody).digest()
  if (provided.length !== expected.length) {
    return false
  }
  return timingSafeEqual(provided, expected)
}

export interface DedupDecision {
  readonly accepted: boolean
  readonly reason: 'new' | 'status_change' | 'cooldown_expired' | 'suppressed'
  readonly suppressedCount: number
  readonly totalCount: number
}

interface DedupEntry {
  lastAcceptedAtMs: number
  lastStatus: AlertStatus
  suppressedCount: number
  totalCount: number
}

/**
 * Fingerprint-based cooldown deduplicator to collapse alert storms while
 * allowing immediate state transitions (firing <-> resolved) and tracking
 * suppressed occurrences.
 */
export class AlertDeduplicator {
  readonly #windowMs: number
  readonly #nowFn: () => number
  readonly #entries = new Map<string, DedupEntry>()

  constructor(
    options: {
      readonly windowMs?: number
      readonly nowFn?: () => number
    } = {},
  ) {
    const windowMs = options.windowMs ?? DEFAULT_DEDUP_WINDOW_MS
    this.#windowMs = Number.isFinite(windowMs) && windowMs >= 0 ? windowMs : DEFAULT_DEDUP_WINDOW_MS
    this.#nowFn = options.nowFn ?? Date.now
  }

  get windowMs(): number {
    return this.#windowMs
  }

  evaluate(event: AlertEvent): DedupDecision {
    const now = this.#nowFn()
    const existing = this.#entries.get(event.fingerprint)
    if (!existing) {
      this.#entries.set(event.fingerprint, {
        lastAcceptedAtMs: now,
        lastStatus: event.status,
        suppressedCount: 0,
        totalCount: 1,
      })
      return {
        accepted: true,
        reason: 'new',
        suppressedCount: 0,
        totalCount: 1,
      }
    }

    existing.totalCount += 1

    if (event.status !== existing.lastStatus) {
      existing.lastAcceptedAtMs = now
      existing.lastStatus = event.status
      return {
        accepted: true,
        reason: 'status_change',
        suppressedCount: existing.suppressedCount,
        totalCount: existing.totalCount,
      }
    }

    if (now - existing.lastAcceptedAtMs >= this.#windowMs) {
      existing.lastAcceptedAtMs = now
      return {
        accepted: true,
        reason: 'cooldown_expired',
        suppressedCount: existing.suppressedCount,
        totalCount: existing.totalCount,
      }
    }

    existing.suppressedCount += 1
    return {
      accepted: false,
      reason: 'suppressed',
      suppressedCount: existing.suppressedCount,
      totalCount: existing.totalCount,
    }
  }

  getStats(fingerprint: string): Readonly<DedupEntry> | undefined {
    const entry = this.#entries.get(fingerprint)
    return entry ? { ...entry } : undefined
  }

  clear(): void {
    this.#entries.clear()
  }
}
