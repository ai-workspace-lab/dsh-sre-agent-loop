import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { SreOrchestratorError, type SreIncidentOrchestrator } from './orchestrator.js'
import { SRE_CLOSED_LOOP_PROFILE, SRE_TOOL_POLICIES } from './profiles.js'
import type { AlertSource, IncidentStatus } from './types.js'

interface WebRouteLike {
  readonly kind: 'exact'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
}

interface WebServerLike {
  register?(route: WebRouteLike): () => void
  verifyDesktop?(req: IncomingMessage): Promise<boolean>
}

const MAX_ALERT_BODY_BYTES = 256 * 1024

const VALID_INCIDENT_STATUSES = new Set<IncidentStatus>([
  'triaging',
  'investigating',
  'repairing',
  'awaiting_human_review',
  'verifying',
  'resolved',
  'failed',
])

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof SreOrchestratorError) {
    sendJson(res, error.statusCode, { error: error.message, code: error.code })
    return
  }
  sendJson(res, 500, {
    error: error instanceof Error ? error.message : String(error),
  })
}

function parseQuery(rawUrl: string | undefined): URLSearchParams {
  if (!rawUrl) return new URLSearchParams()
  try {
    return new URL(rawUrl, 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    total += buf.length
    if (total > MAX_ALERT_BODY_BYTES) {
      throw new SreOrchestratorError('Request payload exceeds 256 KB limit', 413, 'payload_too_large')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function extractSignatureHeader(req: IncomingMessage): string | undefined {
  const headerNames = [
    'x-sre-signature',
    'x-hub-signature-256',
    'x-signature-256',
    'x-alertmanager-signature',
  ]
  for (const name of headerNames) {
    const raw = req.headers[name]
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim()
    }
    if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) {
      return raw[0].trim()
    }
  }
  return undefined
}

function inferPreferredSource(payload: unknown): AlertSource | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return undefined
  }
  const obj = payload as Record<string, unknown>
  if (obj.specversion === '1.0') return 'cloudevents'
  if (Array.isArray(obj.alerts) && obj.source === undefined) return 'alertmanager'
  if (obj.source === 'owl' || obj.provider === 'owl') return 'owl'
  if (obj.source === 'alertmanager' || obj.source === 'cloudevents' || obj.source === 'manual') {
    return obj.source
  }
  return undefined
}

export function applySreAgentLoopRoutes(
  ctx: Context,
  orchestrator: SreIncidentOrchestrator,
): () => void {
  const server = (ctx as unknown as { get?: (k: string) => unknown }).get?.('webServer') as
    | WebServerLike
    | undefined
  if (!server || typeof server.register !== 'function') {
    return () => {}
  }

  const verifyDesktop = async (req: IncomingMessage): Promise<boolean> => {
    if (typeof server.verifyDesktop === 'function') {
      return server.verifyDesktop(req)
    }
    const host = (req.headers.host ?? '').toLowerCase()
    return host.startsWith('127.0.0.1') || host.startsWith('localhost')
  }

  const desktopGuard =
    (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!(await verifyDesktop(req))) {
        sendJson(res, 403, { error: 'Forbidden' })
        return
      }
      try {
        await handler(req, res)
      } catch (error) {
        sendError(res, error)
      }
    }

  const disposers: Array<() => void> = []

  disposers.push(
    server.register({
      kind: 'exact',
      path: '/plugins/sre-agent-loop/status',
      handler: desktopGuard(async (req, res) => {
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' })
          return
        }
        const status = await orchestrator.getStatus()
        sendJson(res, 200, { status })
      }),
    }),
  )

  disposers.push(
    server.register({
      kind: 'exact',
      path: '/plugins/sre-agent-loop/profile',
      handler: desktopGuard(async (req, res) => {
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' })
          return
        }
        sendJson(res, 200, {
          profile: SRE_CLOSED_LOOP_PROFILE,
          toolPolicies: SRE_TOOL_POLICIES,
        })
      }),
    }),
  )

  disposers.push(
    server.register({
      kind: 'exact',
      path: '/plugins/sre-agent-loop/incidents',
      handler: desktopGuard(async (req, res) => {
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          sendJson(res, 405, { error: 'Method Not Allowed' })
          return
        }
        const query = parseQuery(req.url)
        const rawStatus = query.get('status')?.trim()
        const status =
          rawStatus && VALID_INCIDENT_STATUSES.has(rawStatus as IncidentStatus)
            ? (rawStatus as IncidentStatus)
            : undefined
        const service = query.get('service')?.trim() || undefined
        const result = await orchestrator.listIncidents({ status, service })
        sendJson(res, 200, result)
      }),
    }),
  )

  disposers.push(
    server.register({
      kind: 'exact',
      path: '/plugins/sre-agent-loop/alerts',
      handler: async (req, res) => {
        if ((req.method ?? 'POST').toUpperCase() !== 'POST') {
          sendJson(res, 405, { error: 'Method Not Allowed' })
          return
        }
        try {
          const rawBody = await readRawBody(req)
          const text = rawBody.toString('utf8').trim()
          if (!text) {
            throw new SreOrchestratorError('Alert request body must not be empty', 400, 'empty_body')
          }

          let parsed: unknown
          try {
            parsed = JSON.parse(text)
          } catch {
            throw new SreOrchestratorError('Request body is not valid JSON', 400, 'invalid_json')
          }

          const desktopOk = await verifyDesktop(req)
          if (!desktopOk) {
            const sig = extractSignatureHeader(req)
            const preferredSource = inferPreferredSource(parsed)
            const sigOk = await orchestrator.verifyIncomingWebhookSignature(
              rawBody,
              sig,
              preferredSource,
            )
            if (!sigOk) {
              sendJson(res, 403, { error: 'Forbidden: desktop auth or valid HMAC signature required' })
              return
            }
          }

          const result = await orchestrator.ingestAlerts(parsed)
          const statusCode = result.created > 0 ? 201 : 200
          sendJson(res, statusCode, result)
        } catch (error) {
          sendError(res, error)
        }
      },
    }),
  )

  return () => {
    for (const dispose of disposers) {
      dispose()
    }
  }
}
