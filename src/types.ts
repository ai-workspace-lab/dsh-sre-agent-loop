export type AlertSource = 'alertmanager' | 'cloudevents' | 'owl' | 'manual'

export type AlertSeverity = 'P0' | 'P1' | 'P2' | 'P3'

export type AlertStatus = 'firing' | 'resolved'

export interface AlertEvent {
  readonly id: string
  readonly fingerprint: string
  readonly source: AlertSource
  readonly severity: AlertSeverity
  readonly status: AlertStatus
  readonly service: string
  readonly title: string
  readonly summary: string
  readonly startsAt: string
  readonly labels: Readonly<Record<string, string>>
  readonly annotations: Readonly<Record<string, string>>
  readonly generatorUrl?: string
}

export type EvidenceStatus = 'actionable' | 'insufficient_evidence' | 'no_defect'

export interface RcaReport {
  readonly incidentId: string
  readonly timeRange: string
  readonly toolsUsed: readonly string[]
  readonly rootCause: string
  readonly confidence: number
  readonly evidenceSummary: readonly string[]
  readonly inferences: readonly string[]
  readonly suspectedFiles: readonly string[]
  readonly rollbackPlan: string
  readonly reportPath: string
  readonly evidenceStatus: EvidenceStatus
  readonly repairActionable: boolean
}

export interface RepairArtifact {
  readonly incidentId: string
  readonly worktreePath?: string
  readonly branch?: string
  readonly commitSha?: string
  readonly prUrl?: string
  readonly draft?: boolean
  readonly checksPassed?: boolean
  readonly summary: string
  readonly createdAt: string
}

export type IncidentStatus =
  | 'triaging'
  | 'investigating'
  | 'repairing'
  | 'awaiting_human_review'
  | 'verifying'
  | 'resolved'
  | 'failed'

export interface IncidentRecord {
  readonly id: string
  readonly fingerprint: string
  readonly source: AlertSource
  readonly severity: AlertSeverity
  readonly service: string
  readonly title: string
  readonly summary: string
  readonly status: IncidentStatus
  readonly suppressedCount: number
  readonly occurrenceCount: number
  readonly firstSeenAt: string
  readonly lastSeenAt: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly labels: Readonly<Record<string, string>>
  readonly annotations: Readonly<Record<string, string>>
  readonly generatorUrl?: string
  readonly boardTaskId?: string
  readonly rcaReport?: RcaReport
  readonly repairArtifact?: RepairArtifact
  readonly verificationScheduleId?: string
  readonly verificationScheduledAt?: string
  readonly lastError?: string
}

export interface OptionalCapabilities {
  readonly subagentAcp: boolean
  readonly connectorOwl: boolean
  readonly connectorOtelProm: boolean
  readonly workbenchAnalytics: boolean
  readonly connectors: boolean
  readonly credentials: boolean
  readonly schedule: boolean
  readonly tools: boolean
  readonly webServer: boolean
}

export interface IncidentCounts {
  readonly triaging: number
  readonly investigating: number
  readonly repairing: number
  readonly awaiting_human_review: number
  readonly verifying: number
  readonly resolved: number
  readonly failed: number
  readonly total: number
}

export interface WorkflowGuardSnapshot {
  readonly openCircuits: readonly {
    readonly backend: string
    readonly reason: string
    readonly openedAtMs: number
    readonly expiresAtMs: number
  }[]
  readonly trackedAgents: number
  readonly maxRepairAttempts: number
  readonly maxTotalToolCallsPerAgent: number
  readonly maxToolOutputChars: number
}

export interface SreLoopStatus {
  readonly plugin: string
  readonly service: 'sreAgentLoop'
  readonly dshHome: string
  readonly dedupWindowMs: number
  readonly capabilities: OptionalCapabilities
  readonly incidentCounts: IncidentCounts
  readonly loadedProfiles: readonly string[]
  readonly workflowGuard?: WorkflowGuardSnapshot
}

export interface SreToolPolicy {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
}

export interface SreProfileMember {
  readonly name: string
  readonly role: string
  readonly provider?: string
  readonly model?: string
  readonly reasoning_effort?: string
  readonly executionPrompt?: string
  readonly fallback?: { readonly provider: string; readonly model: string }
  readonly tool_policy: string
}

export interface SreProfileTask {
  readonly id: string
  readonly subject: string
  readonly description: string
  readonly assignee: string
  readonly dependencies: readonly string[]
}

export interface SreReviewPolicy {
  readonly requirementsMinRounds: number
  readonly requirementsMaxRounds?: number
  readonly codeMaxRounds: number
  readonly maxRepairAttempts: number
  readonly requiredReviewers?: readonly string[]
}

export interface SreClosedLoopProfile {
  readonly id: string
  readonly captainPersona: string
  readonly description: string
  readonly protocol: string
  readonly executionPrompt: string
  readonly taskPlanning: 'seed' | 'captain'
  readonly reviewPolicy: SreReviewPolicy
  readonly members: readonly SreProfileMember[]
  readonly tasks: readonly SreProfileTask[]
}

export interface SreAgentLoopConfig {
  readonly dshHome?: string
  readonly workspaceRoot?: string
  readonly reportsDir?: string
  readonly dedupWindowMs?: number
  readonly vaultScope?: string
  readonly webhookSecrets?: Readonly<Partial<Record<AlertSource, string>>>
  readonly minRepairConfidence?: number
  readonly maxRepairAttempts?: number
  readonly maxTotalToolCallsPerAgent?: number
  readonly maxToolOutputChars?: number
  readonly circuitCooldownMs?: number
}

export interface AlertIngestItemResult {
  readonly event: AlertEvent
  readonly accepted: boolean
  readonly dedupReason: 'new' | 'status_change' | 'cooldown_expired' | 'suppressed'
  readonly created: boolean
  readonly incident: IncidentRecord
}

export interface AlertIngestResult {
  readonly received: number
  readonly created: number
  readonly updated: number
  readonly suppressed: number
  readonly items: readonly AlertIngestItemResult[]
}
