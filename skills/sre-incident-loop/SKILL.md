---
name: sre-incident-loop
description: End-to-end 4-Bot SRE closed-loop incident workflow (triage -> read-only RCA -> isolated worktree Draft PR -> human-gated review -> delayed post-deploy verification) using @ai-workspace-lab/dsh-sre-agent-loop.
---

# SRE Incident Closed Loop

Execute production incident response through the `sre-closed-loop` AgentTeams template (`sre-navigator` Captain + `alert-oncall`, `ops-analyst`, `codeagent-fixer`).

## Workflow DAG

1. **`t1-triage` (`alert-oncall`, policy `sre-alert-oncall`)**
   - Call `sre_alert_triage` to normalize Alertmanager v4 / CloudEvents 1.0 / Owl payloads and enforce fingerprint cooldown deduplication (300 s default).
   - Inspect read-only error events (`owl_query_events`, `owl_get_errors`, `otel_query_logs`) to bound blast radius and confirm severity (`P0`-`P3`).
   - Do **not** perform code edits or production mutations.

2. **`t2-rca` (`ops-analyst`, policy `sre-ops-readonly`)**
   - Correlate metrics, logs, traces, and read-only source context (`acp_readonly_run`, Owl, OTel/Prometheus).
   - Separate verified facts (`evidenceSummary`) from hypotheses (`inferences`), identify `suspectedFiles`, assign a calibrated `confidence` score (`0.0`-`1.0`), and author an actionable `rollbackPlan`.
   - Persist the Markdown report via `sre_write_rca_report` (`./sre-reports/` or `./owl-reports/`).

3. **`t3-repair` (`codeagent-fixer`, policy `sre-acp-worktree`)**
   - Implement the minimal targeted fix inside an isolated git worktree (`acp_worktree_repair`).
   - Run unit/integration tests and static checks; open a **Draft PR** only (never auto-merge to `main` and never deploy directly to production).

4. **`t4-review` (`ops-analyst` + Human Gate)**
   - Review the Draft PR diff against the persisted RCA report and rollback plan (`maxRepairAttempts: 2`, `codeMaxRounds: 3`).
   - Pause at `awaiting_human_review` until an operator approves and merges the PR.
   - Once merged, call `sre_schedule_post_verify` (`afterSeconds: 600` or `1800`) to re-check error budgets and transition the incident to `resolved` or `failed`.

## Guardrails

- Never expose secrets or Vault tokens in reports, board cards, or responses.
- Degrade gracefully when optional services (`workbenchAnalytics`, `schedule`, `subagentAcp`, `connectorOwl`, `connectorOtelProm`) are absent.
