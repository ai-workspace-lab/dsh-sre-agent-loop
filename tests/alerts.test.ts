import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  AlertDeduplicator,
  AlertNormalizationError,
  normalizeAlertPayload,
  normalizeAlertmanagerWebhook,
  normalizeCloudEvent,
  normalizeOwlEvent,
  verifyWebhookSignature,
} from '../src/alerts.js'

describe('alerts normalization & verification', () => {
  it('normalizes Prometheus Alertmanager Webhook v4 firing and resolved alerts', () => {
    const payload = {
      version: '4',
      groupKey: '{}:{alertname="HighErrorRate"}',
      status: 'firing',
      receiver: 'sre-loop',
      commonLabels: { service: 'checkout-api', env: 'prod' },
      commonAnnotations: { runbook: 'https://wiki.internal/checkout' },
      externalURL: 'https://alertmanager.internal',
      alerts: [
        {
          status: 'firing',
          fingerprint: 'fp-am-001',
          labels: { alertname: 'HighErrorRate', severity: 'critical' },
          annotations: {
            summary: '5xx error rate > 5% on checkout-api',
            description: 'HTTP 502 spike detected across eu-west pods',
          },
          startsAt: '2026-12-02T07:00:00Z',
          generatorURL: 'https://prom.internal/graph?g0.expr=up',
        },
        {
          status: 'resolved',
          fingerprint: 'fp-am-002',
          labels: { alertname: 'LatencyWarning', severity: 'warning' },
          annotations: { summary: 'p99 latency normalized' },
          startsAt: '2026-12-02T06:50:00Z',
        },
      ],
    }

    const events = normalizeAlertmanagerWebhook(payload, () => 1_796_194_800_000)
    expect(events).toHaveLength(2)

    expect(events[0]).toMatchObject({
      fingerprint: 'fp-am-001',
      source: 'alertmanager',
      severity: 'P0',
      status: 'firing',
      service: 'checkout-api',
      title: 'HighErrorRate',
      summary: 'HTTP 502 spike detected across eu-west pods',
      startsAt: '2026-12-02T07:00:00.000Z',
      generatorUrl: 'https://prom.internal/graph?g0.expr=up',
    })
    expect(events[0]?.labels).toMatchObject({ service: 'checkout-api', env: 'prod', severity: 'critical' })

    expect(events[1]).toMatchObject({
      fingerprint: 'fp-am-002',
      source: 'alertmanager',
      severity: 'P2',
      status: 'resolved',
      service: 'checkout-api',
      generatorUrl: 'https://alertmanager.internal',
    })
  })

  it('normalizes CloudEvents 1.0 single and batch payloads including resolved type inference', () => {
    const single = {
      specversion: '1.0',
      id: 'ce-100',
      source: 'urn:monitoring:k8s',
      type: 'io.xworkmate.alert.firing',
      time: '2026-12-02T07:10:00Z',
      subject: 'auth-gateway',
      data: {
        severity: 'high',
        title: 'OOMKilled pod restart loop',
        summary: 'auth-gateway container exited with code 137',
        fingerprint: 'fp-ce-oom',
        labels: { cluster: 'prod-tokyo' },
      },
    }

    const [ev] = normalizeCloudEvent(single)
    expect(ev).toMatchObject({
      id: 'ce-100',
      fingerprint: 'fp-ce-oom',
      source: 'cloudevents',
      severity: 'P1',
      status: 'firing',
      service: 'auth-gateway',
      title: 'OOMKilled pod restart loop',
      summary: 'auth-gateway container exited with code 137',
      startsAt: '2026-12-02T07:10:00.000Z',
    })
    expect(ev?.labels['ce.source']).toBe('urn:monitoring:k8s')

    const resolvedBatch = normalizeAlertPayload([
      {
        specversion: '1.0',
        id: 'ce-101',
        source: 'urn:monitoring:k8s',
        type: 'io.xworkmate.alert.resolved',
        time: '2026-12-02T07:20:00Z',
        data: { service: 'auth-gateway', title: 'OOMKilled pod restart loop', fingerprint: 'fp-ce-oom' },
      },
    ])
    expect(resolvedBatch).toHaveLength(1)
    expect(resolvedBatch[0]?.status).toBe('resolved')
  })

  it('normalizes Owl Event payloads', () => {
    const owlPayload = {
      source: 'owl',
      event: {
        event_id: 'owl-evt-99',
        rule_id: 'rule-db-pool-saturation',
        rule_name: 'Postgres Connection Pool Exhausted',
        severity: 'critical',
        status: 'firing',
        service: 'billing-worker',
        message: 'Active connections hit 100/100 for > 2m',
        timestamp: '2026-12-02T07:15:00Z',
        url: 'https://owl.svc.plus/events/owl-evt-99',
        labels: { region: 'ap-northeast-1' },
      },
    }

    const events = normalizeAlertPayload(owlPayload)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      id: 'owl-evt-99',
      fingerprint: 'rule-db-pool-saturation',
      source: 'owl',
      severity: 'P0',
      status: 'firing',
      service: 'billing-worker',
      title: 'Postgres Connection Pool Exhausted',
      summary: 'Active connections hit 100/100 for > 2m',
      generatorUrl: 'https://owl.svc.plus/events/owl-evt-99',
    })

    expect(() => normalizeOwlEvent(null)).toThrow(AlertNormalizationError)
  })

  it('verifies HMAC-SHA256 signatures in constant time for sha256=<hex> and raw hex', () => {
    const secret = 'super-secret-hmac-key'
    const rawBody = JSON.stringify({ hello: 'sre-loop' })
    const digest = createHmac('sha256', secret).update(rawBody).digest('hex')

    expect(verifyWebhookSignature(rawBody, `sha256=${digest}`, secret)).toBe(true)
    expect(verifyWebhookSignature(rawBody, `SHA256=${digest.toUpperCase()}`, secret)).toBe(true)
    expect(verifyWebhookSignature(rawBody, digest, secret)).toBe(true)

    expect(verifyWebhookSignature(rawBody, `sha256=${'0'.repeat(64)}`, secret)).toBe(false)
    expect(verifyWebhookSignature(rawBody, 'sha256=not-hex', secret)).toBe(false)
    expect(verifyWebhookSignature(rawBody, `sha256=${digest}`, 'wrong-secret')).toBe(false)
    expect(verifyWebhookSignature(rawBody, undefined, secret)).toBe(false)
    expect(verifyWebhookSignature(rawBody, `sha256=${digest}`, '')).toBe(false)
  })

  it('collapses alert storms within cooldown window while admitting state transitions and post-cooldown events', () => {
    let now = 1_000_000
    const dedup = new AlertDeduplicator({ windowMs: 300_000, nowFn: () => now })

    const [firing] = normalizeAlertPayload({
      source: 'manual',
      service: 'orders-api',
      severity: 'P1',
      title: 'High latency',
      fingerprint: 'fp-storm-1',
    })

    const d1 = dedup.evaluate(firing!)
    expect(d1).toEqual({ accepted: true, reason: 'new', suppressedCount: 0, totalCount: 1 })

    now += 30_000
    const d2 = dedup.evaluate(firing!)
    expect(d2).toEqual({ accepted: false, reason: 'suppressed', suppressedCount: 1, totalCount: 2 })

    now += 60_000
    const d3 = dedup.evaluate(firing!)
    expect(d3).toEqual({ accepted: false, reason: 'suppressed', suppressedCount: 2, totalCount: 3 })

    // Status transition firing -> resolved bypasses cooldown immediately
    now += 10_000
    const resolved = { ...firing!, status: 'resolved' as const }
    const d4 = dedup.evaluate(resolved)
    expect(d4).toEqual({ accepted: true, reason: 'status_change', suppressedCount: 2, totalCount: 4 })

    // Re-firing immediately also admitted as status_change
    now += 5_000
    const d5 = dedup.evaluate(firing!)
    expect(d5).toEqual({ accepted: true, reason: 'status_change', suppressedCount: 2, totalCount: 5 })

    // After full cooldown expires
    now += 300_000
    const d6 = dedup.evaluate(firing!)
    expect(d6).toEqual({ accepted: true, reason: 'cooldown_expired', suppressedCount: 2, totalCount: 6 })
  })
})
