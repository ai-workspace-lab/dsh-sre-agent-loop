import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { apply as applySreAgentLoop } from '../src/index.js'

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

function createMockRequest(options: {
  method: string
  url: string
  headers?: Record<string, string>
  body?: string
}): IncomingMessage {
  const stream = Readable.from(options.body !== undefined ? [Buffer.from(options.body, 'utf8')] : [])
  return Object.assign(stream, {
    method: options.method,
    url: options.url,
    headers: options.headers ?? { host: '127.0.0.1' },
  }) as unknown as IncomingMessage
}

function createMockResponse() {
  let statusCode = 0
  let rawBody = ''
  const headers = new Map<string, string>()
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value)
    },
    end(chunk?: string) {
      rawBody = chunk ?? ''
    },
    get statusCode() {
      return statusCode
    },
    set statusCode(code: number) {
      statusCode = code
    },
  } as unknown as ServerResponse

  return {
    res,
    read: () => ({
      statusCode,
      headers,
      rawBody,
      json: () => JSON.parse(rawBody) as Record<string, unknown>,
    }),
  }
}

describe('dsh-sre-agent-loop Cordis plugin integration', () => {
  it('serves /status, /profile, /incidents, /alerts (200/201/403) with zero secrets exposed and registers tools', async () => {
    const dshHome = makeTempDir('dsh-sre-plugin-home-')
    const workspaceRoot = makeTempDir('dsh-sre-plugin-ws-')
    const ctx = new Context()
    const routes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    >()
    const registeredTools = new Map<
      string,
      {
        name: string
        execute: (input: Record<string, unknown>) => Promise<unknown>
      }
    >()

    let desktopVerified = true

    class MockWebServer extends Service {
      constructor(c: Context) {
        super(c, 'webServer')
      }
      register(route: {
        kind: 'exact'
        path: string
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
      }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      }
      async verifyDesktop() {
        return desktopVerified
      }
    }

    class MockTools extends Service {
      constructor(c: Context) {
        super(c, 'tools')
      }
      register(def: { name: string; execute: (input: Record<string, unknown>) => Promise<unknown> }) {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      }
    }

    const secretValue = 'top-secret-webhook-hmac-999'
    ctx.plugin(MockWebServer)
    ctx.plugin(MockTools)
    applySreAgentLoop(ctx, {
      dshHome,
      workspaceRoot,
      webhookSecrets: { alertmanager: secretValue },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Tools registered via ctx.inject(['tools'])
    expect(registeredTools.has('sre_alert_triage')).toBe(true)
    expect(registeredTools.has('sre_write_rca_report')).toBe(true)
    expect(registeredTools.has('sre_schedule_post_verify')).toBe(true)

    // GET /status (200, zero secrets)
    const statusRes = createMockResponse()
    await routes.get('/plugins/sre-agent-loop/status')!(
      createMockRequest({ method: 'GET', url: '/plugins/sre-agent-loop/status' }),
      statusRes.res,
    )
    expect(statusRes.read().statusCode).toBe(200)
    expect(statusRes.read().rawBody).not.toContain(secretValue)
    expect(statusRes.read().json().status).toMatchObject({
      plugin: '@ai-workspace-lab/dsh-sre-agent-loop',
      service: 'sreAgentLoop',
      loadedProfiles: ['sre-closed-loop'],
    })

    // GET /profile (200)
    const profileRes = createMockResponse()
    await routes.get('/plugins/sre-agent-loop/profile')!(
      createMockRequest({ method: 'GET', url: '/plugins/sre-agent-loop/profile' }),
      profileRes.res,
    )
    expect(profileRes.read().statusCode).toBe(200)
    expect(profileRes.read().json().profile).toMatchObject({
      id: 'sre-closed-loop',
      captainPersona: 'sre-navigator',
    })

    // Forbidden 403 when desktop verification fails and no valid HMAC signature is present
    desktopVerified = false
    const unauthStatus = createMockResponse()
    await routes.get('/plugins/sre-agent-loop/status')!(
      createMockRequest({ method: 'GET', url: '/plugins/sre-agent-loop/status' }),
      unauthStatus.res,
    )
    expect(unauthStatus.read().statusCode).toBe(403)

    const alertPayload = JSON.stringify({
      version: '4',
      alerts: [
        {
          status: 'firing',
          fingerprint: 'fp-http-1',
          labels: { alertname: 'HighCpu', severity: 'warning', service: 'search-indexer' },
          annotations: { summary: 'CPU > 90% for 5m' },
        },
      ],
    })

    const unauthAlert = createMockResponse()
    await routes.get('/plugins/sre-agent-loop/alerts')!(
      createMockRequest({
        method: 'POST',
        url: '/plugins/sre-agent-loop/alerts',
        headers: { host: 'webhook.external', 'x-sre-signature': 'sha256=' + 'f'.repeat(64) },
        body: alertPayload,
      }),
      unauthAlert.res,
    )
    expect(unauthAlert.read().statusCode).toBe(403)

    // Valid HMAC signature passes even when verifyDesktop returns false -> 201 Created
    const sig = createHmac('sha256', secretValue).update(alertPayload).digest('hex')
    const hmacAlert = createMockResponse()
    await routes.get('/plugins/sre-agent-loop/alerts')!(
      createMockRequest({
        method: 'POST',
        url: '/plugins/sre-agent-loop/alerts',
        headers: { host: 'webhook.external', 'x-sre-signature': `sha256=${sig}` },
        body: alertPayload,
      }),
      hmacAlert.res,
    )
    expect(hmacAlert.read().statusCode).toBe(201)
    expect(hmacAlert.read().rawBody).not.toContain(secretValue)
    expect(hmacAlert.read().json().created).toBe(1)

    // Duplicate storm alert via desktop auth returns 200 (deduplicated, 0 created)
    desktopVerified = true
    const dupAlert = createMockResponse()
    await routes.get('/plugins/sre-agent-loop/alerts')!(
      createMockRequest({
        method: 'POST',
        url: '/plugins/sre-agent-loop/alerts',
        body: alertPayload,
      }),
      dupAlert.res,
    )
    expect(dupAlert.read().statusCode).toBe(200)
    expect(dupAlert.read().json().suppressed).toBe(1)

    // GET /incidents returns persisted incident without secrets
    const incRes = createMockResponse()
    await routes.get('/plugins/sre-agent-loop/incidents')!(
      createMockRequest({ method: 'GET', url: '/plugins/sre-agent-loop/incidents' }),
      incRes.res,
    )
    expect(incRes.read().statusCode).toBe(200)
    expect(incRes.read().rawBody).not.toContain(secretValue)
    const incidentsData = incRes.read().json() as { incidents: Array<{ id: string; suppressedCount: number }> }
    expect(incidentsData.incidents).toHaveLength(1)
    expect(incidentsData.incidents[0]?.suppressedCount).toBe(1)

    // Invoke registered tools directly
    const triageOut = (await registeredTools.get('sre_alert_triage')!.execute({
      incidentId: incidentsData.incidents[0]!.id,
    })) as { found: boolean; recommendedProfile: string }
    expect(triageOut.found).toBe(true)
    expect(triageOut.recommendedProfile).toBe('sre-closed-loop')
  })
})
