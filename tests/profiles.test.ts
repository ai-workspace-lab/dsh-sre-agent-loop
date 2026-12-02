import { describe, expect, it } from 'vitest'
import {
  AGENT_TEAMS_CAPTAIN_TOOLS,
  AGENT_TEAMS_MEMBER_TOOLS,
  FORBIDDEN_ADMIN_DEPLOY_TOOLS,
  FORBIDDEN_READONLY_WRITE_TOOLS,
  SRE_CLOSED_LOOP_PROFILE,
  SRE_TEAM_PROFILES,
  SRE_TOOL_POLICIES,
  toAgentTeamsProfileConfig,
  validateSreProfileDag,
} from '../src/profiles.js'

describe('SRE AgentTeams profiles & least-privilege tool policies', () => {
  it('enforces least-privilege invariants: sre-alert-oncall and sre-ops-readonly contain zero repair/write tools', () => {
    const oncall = SRE_TOOL_POLICIES['sre-alert-oncall']!
    const opsReadonly = SRE_TOOL_POLICIES['sre-ops-readonly']!
    const fixer = SRE_TOOL_POLICIES['sre-acp-worktree']!

    expect(oncall.allow).toContain('owl_exec_readonly')
    expect(oncall.allow).toContain('obs_promql_query')
    expect(oncall.allow).toContain('obs_alertmanager_alerts')
    expect(oncall.allow).toContain('acp_readonly_run')
    expect(oncall.allow).toContain('sre_alert_triage')
    expect(oncall.allow).not.toContain('sre_write_rca_report')

    expect(opsReadonly.allow).toContain('owl_exec_readonly')
    expect(opsReadonly.allow).toContain('owl_data_show')
    expect(opsReadonly.allow).toContain('obs_promql_query')
    expect(opsReadonly.allow).toContain('obs_trace_query')
    expect(opsReadonly.allow).toContain('acp_readonly_run')
    expect(opsReadonly.allow).toContain('sre_write_rca_report')

    const fictionalToolNames = [
      'owl_query_events',
      'owl_get_errors',
      'owl_query_traces',
      'owl_service_topology',
      'otel_query_metrics',
      'otel_query_logs',
      'otel_query_traces',
      'prom_query_range',
    ]
    for (const readonlyPolicy of [oncall, opsReadonly]) {
      const allowSet = new Set(readonlyPolicy.allow ?? [])
      const denySet = new Set(readonlyPolicy.deny ?? [])

      for (const fictional of fictionalToolNames) {
        expect(allowSet.has(fictional)).toBe(false)
      }

      for (const writeTool of FORBIDDEN_READONLY_WRITE_TOOLS) {
        expect(allowSet.has(writeTool)).toBe(false)
        expect(denySet.has(writeTool)).toBe(true)
      }
      for (const captainTool of AGENT_TEAMS_CAPTAIN_TOOLS) {
        expect(allowSet.has(captainTool)).toBe(false)
      }
      for (const memberTool of AGENT_TEAMS_MEMBER_TOOLS) {
        expect(denySet.has(memberTool)).toBe(false)
        expect(allowSet.has(memberTool)).toBe(true)
      }
    }

    // Worktree fixer allows isolated repair + post-verify request, denies prod deploy/admin tools
    expect(fixer.allow).toContain('acp_worktree_repair')
    expect(fixer.allow).toContain('sre_schedule_post_verify')
    for (const adminTool of FORBIDDEN_ADMIN_DEPLOY_TOOLS) {
      expect(fixer.allow).not.toContain(adminTool)
      expect(fixer.deny).toContain(adminTool)
    }
    for (const memberTool of AGENT_TEAMS_MEMBER_TOOLS) {
      expect(fixer.deny).not.toContain(memberTool)
    }
  })

  it('defines valid 4-Bot SRE closed-loop profile and topological DAG t1-triage -> t2-rca -> t3-repair -> t4-review', () => {
    expect(SRE_CLOSED_LOOP_PROFILE.id).toBe('sre-closed-loop')
    expect(SRE_CLOSED_LOOP_PROFILE.captainPersona).toBe('sre-navigator')
    expect(SRE_TEAM_PROFILES['sre-closed-loop']).toBe(SRE_CLOSED_LOOP_PROFILE)

    expect(SRE_CLOSED_LOOP_PROFILE.members.map((m) => m.name)).toEqual([
      'alert-oncall',
      'ops-analyst',
      'codeagent-fixer',
    ])
    expect(SRE_CLOSED_LOOP_PROFILE.reviewPolicy).toMatchObject({
      requirementsMinRounds: 1,
      codeMaxRounds: 3,
      maxRepairAttempts: 2,
    })

    const ordered = validateSreProfileDag(SRE_CLOSED_LOOP_PROFILE, SRE_TOOL_POLICIES)
    expect(ordered.map((t) => t.id)).toEqual(['t1-triage', 't2-rca', 't3-repair', 't4-review'])
    expect(ordered[0]?.dependencies).toEqual([])
    expect(ordered[1]?.dependencies).toEqual(['t1-triage'])
    expect(ordered[2]?.dependencies).toEqual(['t2-rca'])
    expect(ordered[3]?.dependencies).toEqual(['t3-repair'])

    // AgentTeams sanitized profile object strips plugin-level metadata keys
    const configForTeams = toAgentTeamsProfileConfig(SRE_CLOSED_LOOP_PROFILE)
    expect(Object.keys(configForTeams).sort()).toEqual([
      'description',
      'executionPrompt',
      'members',
      'protocol',
      'reviewPolicy',
      'taskPlanning',
      'tasks',
    ])
  })

  it('rejects cyclic DAGs and unknown dependencies', () => {
    expect(() =>
      validateSreProfileDag({
        ...SRE_CLOSED_LOOP_PROFILE,
        tasks: [
          { id: 't1', subject: 'A', description: 'A', assignee: 'alert-oncall', dependencies: ['t2'] },
          { id: 't2', subject: 'B', description: 'B', assignee: 'ops-analyst', dependencies: ['t1'] },
        ],
      }),
    ).toThrow(/cycle/i)

    expect(() =>
      validateSreProfileDag({
        ...SRE_CLOSED_LOOP_PROFILE,
        tasks: [
          { id: 't1', subject: 'A', description: 'A', assignee: 'alert-oncall', dependencies: ['missing'] },
        ],
      }),
    ).toThrow(/unknown task/i)
  })

  it('includes generic anti-loop circuit-breaker and no-op convergence guards without env hardcoding', () => {
    const serialized = JSON.stringify(SRE_CLOSED_LOOP_PROFILE)
    expect(SRE_CLOSED_LOOP_PROFILE.protocol).toMatch(/fail-fast/i)
    expect(SRE_CLOSED_LOOP_PROFILE.executionPrompt).toMatch(/insufficient_evidence/i)
    const fixer = SRE_CLOSED_LOOP_PROFILE.members.find((m) => m.name === 'codeagent-fixer')!
    const analyst = SRE_CLOSED_LOOP_PROFILE.members.find((m) => m.name === 'ops-analyst')!
    expect(fixer.executionPrompt).toMatch(/No-Op|short-circuit/i)
    expect(analyst.executionPrompt).toMatch(/needs_revision/i)

    // Must remain 100% generic: no hardcoded environment domains, clusters, or user local paths
    expect(serialized).not.toMatch(/svc\.plus|xworktech\.com|guance\.|prod-k3s|\/Users\//i)
  })
})
