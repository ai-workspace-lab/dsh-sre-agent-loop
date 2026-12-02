import { homedir } from 'node:os'
import path from 'node:path'
import type {
  AlertSeverity,
  IncidentCounts,
  IncidentRecord,
  IncidentStatus,
  RcaReport,
} from './types.js'

export const ALLOWED_INCIDENT_TRANSITIONS: Readonly<
  Record<IncidentStatus, readonly IncidentStatus[]>
> = {
  triaging: ['triaging', 'investigating', 'repairing', 'awaiting_human_review', 'resolved', 'failed'],
  investigating: [
    'investigating',
    'repairing',
    'awaiting_human_review',
    'verifying',
    'resolved',
    'failed',
  ],
  repairing: ['repairing', 'awaiting_human_review', 'verifying', 'resolved', 'failed'],
  awaiting_human_review: ['awaiting_human_review', 'repairing', 'verifying', 'resolved', 'failed'],
  verifying: ['verifying', 'repairing', 'resolved', 'failed'],
  resolved: ['resolved', 'failed'],
  failed: ['failed', 'triaging', 'investigating', 'resolved'],
}

export function canTransitionIncident(from: IncidentStatus, to: IncidentStatus): boolean {
  return ALLOWED_INCIDENT_TRANSITIONS[from]?.includes(to) ?? false
}

export function resolveDshHomeDir(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate =
    explicit?.trim() || env.DSH_HOME?.trim() || env.XWORKMATE_DSH_HOME?.trim()
  if (candidate) return candidate
  return path.join(homedir(), '.dsh')
}

export function mapSeverityToBoardColumn(severity: AlertSeverity): 'backlog' | 'todo' {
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

export function mapSeverityToPriority(severity: AlertSeverity): 'low' | 'medium' | 'high' {
  if (severity === 'P0' || severity === 'P1') return 'high'
  if (severity === 'P2') return 'medium'
  return 'low'
}

export function computeIncidentCounts(incidents: readonly IncidentRecord[]): IncidentCounts {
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

export function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || fallback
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
    `- **Evidence Status**: \`${report.evidenceStatus}\` (repairActionable: \`${String(report.repairActionable)}\`)`,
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
