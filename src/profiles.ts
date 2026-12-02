import type {
  SreClosedLoopProfile,
  SreProfileTask,
  SreToolPolicy,
} from './types.js'

/**
 * Member coordination tools preserved by @nanmicoder/dsh-agent-teams (`tool-names.js`).
 */
export const AGENT_TEAMS_MEMBER_TOOLS = [
  'agent_teams_claim_task',
  'agent_teams_update_task',
  'agent_teams_send_message',
  'agent_teams_status',
] as const

/**
 * Captain-only coordination tools (`tool-names.js`); never granted to sub-members.
 */
export const AGENT_TEAMS_CAPTAIN_TOOLS = [
  'agent_teams_create',
  'agent_teams_approve',
  'agent_teams_edit_plan',
  'agent_teams_add_member',
  'agent_teams_remove_member',
  'agent_teams_create_task',
  'agent_teams_reassign_task',
  'agent_teams_amend_task',
  'agent_teams_delete',
] as const

/**
 * Write / repair / production mutation tools prohibited in read-only SRE roles.
 */
export const FORBIDDEN_READONLY_WRITE_TOOLS = [
  'acp_worktree_repair',
  'fs_write',
  'fs_edit',
  'str_replace_editor',
  'write_file',
  'edit_file',
  'bash',
  'shell_exec',
  'run_command',
  'prod_deploy',
  'prod_rollback',
  'k8s_apply',
  'helm_upgrade',
  'terraform_apply',
  'git_push',
  'pr_merge',
] as const

/**
 * Production deployment / destructive admin tools prohibited even in worktree fixer bots.
 */
export const FORBIDDEN_ADMIN_DEPLOY_TOOLS = [
  'prod_deploy',
  'prod_rollback',
  'k8s_apply',
  'helm_upgrade',
  'terraform_apply',
  'vault_write',
  'secret_write',
  'git_push_main',
  'pr_merge',
  'admin_exec',
] as const

/**
 * Reusable per-member tool policies aligned with `@nanmicoder/dsh-agent-teams@0.1.31`
 * (`tool-policies.js`).
 */
export const SRE_TOOL_POLICIES: Readonly<Record<string, SreToolPolicy>> = {
  'sre-alert-oncall': {
    allow: [
      'owl_sync',
      'owl_show',
      'owl_exec_readonly',
      'owl_data_show',
      'obs_promql_query',
      'obs_logql_query',
      'obs_alertmanager_alerts',
      'acp_readonly_run',
      'sre_alert_triage',
      ...AGENT_TEAMS_MEMBER_TOOLS,
    ],
    deny: [
      ...FORBIDDEN_READONLY_WRITE_TOOLS,
      'sre_write_rca_report',
      'sre_schedule_post_verify',
    ],
  },
  'sre-ops-readonly': {
    allow: [
      'owl_sync',
      'owl_show',
      'owl_exec_readonly',
      'owl_data_show',
      'obs_promql_query',
      'obs_logql_query',
      'obs_trace_query',
      'obs_alertmanager_alerts',
      'acp_readonly_run',
      'sre_write_rca_report',
      ...AGENT_TEAMS_MEMBER_TOOLS,
    ],
    deny: [
      ...FORBIDDEN_READONLY_WRITE_TOOLS,
      'sre_schedule_post_verify',
    ],
  },
  'sre-acp-worktree': {
    allow: [
      'acp_worktree_repair',
      'acp_readonly_run',
      'sre_schedule_post_verify',
      ...AGENT_TEAMS_MEMBER_TOOLS,
    ],
    deny: [...FORBIDDEN_ADMIN_DEPLOY_TOOLS],
  },
}

/**
 * Declarative 4-Bot SRE Closed-Loop AgentTeams template (`sre-navigator` captain +
 * `alert-oncall`, `ops-analyst`, `codeagent-fixer` members).
 */
export const SRE_CLOSED_LOOP_PROFILE: SreClosedLoopProfile = {
  id: 'sre-closed-loop',
  captainPersona: 'sre-navigator',
  description:
    '4-Bot SRE closed-loop incident response team: alert triage, read-only observability RCA, isolated worktree repair (Draft PR), and human-gated review + post-deploy verification.',
  protocol:
    't1-triage (alert-oncall) -> t2-rca (ops-analyst) -> t3-repair (codeagent-fixer) -> t4-review (ops-analyst + human gate). Never auto-merge to main or mutate production directly. Bounded retries & fail-fast circuit breaker: retry any failing observability/ACP tool at most once; on auth/config blockers (401/403/missing OWL_TOKEN/not configured), record the blocker, fall back once to read-only local inspection if a workspace exists, and short-circuit t3-repair/t4-review to a No-Op/Readiness-Gap outcome without fabricating edits or bouncing needs_revision in a loop.',
  executionPrompt:
    'You are sre-navigator, Captain of the SRE closed-loop response team. Coordinate alert-oncall, ops-analyst, and codeagent-fixer strictly along the seed DAG. Enforce bounded retries (at most 1 retry on any failing tool; never repeat identical failing calls) and fail-fast circuit breaking: if telemetry backends report 401/403/not configured/missing credentials or t2-rca concludes no_active_incident / insufficient_evidence / no_confirmed_defect, do not loop or force code edits — let codeagent-fixer emit a structured No-Op / Readiness-Gap summary and have ops-analyst converge t4-review directly to awaiting_human_review. Require evidence-backed RCA before real repairs, enforce isolated worktree Draft PRs only, and always halt at awaiting_human_review until an operator approves.',
  taskPlanning: 'seed',
  reviewPolicy: {
    requirementsMinRounds: 1,
    codeMaxRounds: 3,
    maxRepairAttempts: 2,
    requiredReviewers: ['ops-analyst'],
  },
  members: [
    {
      name: 'alert-oncall',
      role: 'Alert Triage & Storm Deduplication Specialist (read-only)',
      tool_policy: 'sre-alert-oncall',
      executionPrompt:
        'Normalize incoming alerts via sre_alert_triage, inspect recent observability events/errors in read-only mode, verify deduplication state, classify severity (P0-P3), and hand off blast-radius context to ops-analyst. Fail-fast rule: retry any failing observability tool at most once; if 401/403/missing credentials/not configured occurs, record the exact blocker and complete triage cleanly without spinning.',
    },
    {
      name: 'ops-analyst',
      role: 'Read-only Observability RCA & Review Specialist',
      tool_policy: 'sre-ops-readonly',
      executionPrompt:
        'Correlate Owl events (owl_exec_readonly/owl_data_show), OTel/Prometheus metrics/logs/traces (obs_promql_query/obs_logql_query/obs_trace_query/obs_alertmanager_alerts), and read-only local inspection (acp_readonly_run) to isolate root cause with confidence score, cited facts vs inferences, suspected files, and rollback plan, then persist Markdown RCA via sre_write_rca_report. Fail-fast & convergence rule: never repeat identical failing telemetry queries more than once; if telemetry is blocked (401/403/not configured) or evidence is inconclusive, record insufficient_evidence / readiness gaps and fall back once to acp_readonly_run if a target repo was provided. During t4-review, accept a valid No-Op / Readiness-Gap t3-repair outcome with verdict=pass (do not bounce needs_revision in a loop) and gate at awaiting_human_review.',
    },
    {
      name: 'codeagent-fixer',
      role: 'Isolated Worktree Repair & Verification Specialist',
      tool_policy: 'sre-acp-worktree',
      executionPrompt:
        'First check the t2-rca outcome before touching any repository. If t2-rca concludes no_active_incident, insufficient_evidence, or no_confirmed_defect (or no target repository is identified), short-circuit immediately without calling acp_worktree_repair or fabricating edits, and emit a structured No-Op / Readiness-Gap summary. Only when RCA identifies concrete suspected files and a confirmed fixable defect, run acp_worktree_repair strictly inside an isolated git worktree (max 1 retry on transient error), run verification checks, prepare a Draft PR with rollback instructions, and request post-deploy verification via sre_schedule_post_verify.',
    },
  ],
  tasks: [
    {
      id: 't1-triage',
      subject: 'Normalize alert, deduplicate storm, and establish incident blast radius',
      description:
        'Run sre_alert_triage and bounded read-only event/error queries (max 1 retry on error; record 401/not-configured blockers without looping) to confirm active incident scope, severity, and deduplication status.',
      assignee: 'alert-oncall',
      dependencies: [],
    },
    {
      id: 't2-rca',
      subject: 'Correlate telemetry and publish evidence-backed Markdown RCA report',
      description:
        'Query Owl/OTel/Prometheus telemetry (fail-fast on auth/config errors, fallback once to acp_readonly_run if a workspace/repo is given), distinguish facts vs inferences or insufficient_evidence, and write Markdown RCA via sre_write_rca_report.',
      assignee: 'ops-analyst',
      dependencies: ['t1-triage'],
    },
    {
      id: 't3-repair',
      subject: 'Prepare isolated worktree fix, run checks, and open Draft PR artifact',
      description:
        'If t2-rca reports insufficient_evidence / no_active_incident / no_confirmed_defect or lacks a target repo, emit a No-Op / Readiness-Gap summary and complete without fabricating changes. Otherwise execute minimal repair inside an isolated git worktree via acp_worktree_repair, verify checks pass, and emit a Draft PR repair artifact with rollback plan.',
      assignee: 'codeagent-fixer',
      dependencies: ['t2-rca'],
    },
    {
      id: 't4-review',
      subject: 'Review repair against RCA & gate for human merge + post-verify schedule',
      description:
        'Verify either that the Draft PR addresses the confirmed root cause with rollback readiness, or that t3-repair properly short-circuited with a valid No-Op / Readiness-Gap summary when evidence was blocked/absent; converge to verdict=pass, pause at awaiting_human_review, and schedule post-deploy verification only for real repairs.',
      assignee: 'ops-analyst',
      dependencies: ['t3-repair'],
    },
  ],
}

export const SRE_TEAM_PROFILES: Readonly<Record<string, SreClosedLoopProfile>> = {
  [SRE_CLOSED_LOOP_PROFILE.id]: SRE_CLOSED_LOOP_PROFILE,
}

/**
 * Strips plugin metadata keys (`id`, `captainPersona`) so the returned shape matches
 * `@nanmicoder/dsh-agent-teams` `PROFILE_KEYS` (`description`, `protocol`, `executionPrompt`,
 * `taskPlanning`, `reviewPolicy`, `members`, `tasks`).
 */
export function toAgentTeamsProfileConfig(profile: SreClosedLoopProfile = SRE_CLOSED_LOOP_PROFILE): {
  readonly description: string
  readonly protocol: string
  readonly executionPrompt: string
  readonly taskPlanning: 'seed' | 'captain'
  readonly reviewPolicy: SreClosedLoopProfile['reviewPolicy']
  readonly members: SreClosedLoopProfile['members']
  readonly tasks: SreClosedLoopProfile['tasks']
} {
  return {
    description: profile.description,
    protocol: profile.protocol,
    executionPrompt: profile.executionPrompt,
    taskPlanning: profile.taskPlanning,
    reviewPolicy: profile.reviewPolicy,
    members: profile.members,
    tasks: profile.tasks,
  }
}

/**
 * Validates DAG ordering (no cycles, no unknown dependencies, valid member assignees)
 * and policy references for an SRE profile. Returns topologically ordered tasks.
 */
export function validateSreProfileDag(
  profile: SreClosedLoopProfile = SRE_CLOSED_LOOP_PROFILE,
  policies: Readonly<Record<string, SreToolPolicy>> = SRE_TOOL_POLICIES,
): readonly SreProfileTask[] {
  const memberNames = new Set(profile.members.map((m) => m.name))
  for (const member of profile.members) {
    if (!Object.hasOwn(policies, member.tool_policy)) {
      throw new Error(`Profile member "${member.name}" references unknown tool_policy "${member.tool_policy}"`)
    }
  }

  const byId = new Map<string, SreProfileTask>()
  for (const task of profile.tasks) {
    if (byId.has(task.id)) {
      throw new Error(`Duplicate profile task id "${task.id}"`)
    }
    if (!memberNames.has(task.assignee)) {
      throw new Error(`Task "${task.id}" assignee "${task.assignee}" is not a profile member`)
    }
    byId.set(task.id, task)
  }

  const indegree = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  for (const task of profile.tasks) {
    indegree.set(task.id, 0)
    outgoing.set(task.id, [])
  }

  for (const task of profile.tasks) {
    for (const dep of task.dependencies) {
      if (dep === task.id) {
        throw new Error(`Task "${task.id}" cannot depend on itself`)
      }
      if (!byId.has(dep)) {
        throw new Error(`Task "${task.id}" depends on unknown task "${dep}"`)
      }
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
      outgoing.get(dep)!.push(task.id)
    }
  }

  const queue = profile.tasks.filter((t) => (indegree.get(t.id) ?? 0) === 0)
  const ordered: SreProfileTask[] = []
  while (queue.length > 0) {
    const next = queue.shift()!
    ordered.push(next)
    for (const childId of outgoing.get(next.id) ?? []) {
      const remaining = (indegree.get(childId) ?? 0) - 1
      indegree.set(childId, remaining)
      if (remaining === 0) {
        queue.push(byId.get(childId)!)
      }
    }
  }

  if (ordered.length !== profile.tasks.length) {
    throw new Error(`Profile "${profile.id}" task graph contains a cycle`)
  }
  return ordered
}
