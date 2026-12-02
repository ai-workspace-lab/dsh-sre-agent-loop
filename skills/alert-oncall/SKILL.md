---
name: alert-oncall
description: Read-only alert normalization, HMAC webhook verification, storm deduplication, and initial P0-P3 severity triage for Alertmanager v4, CloudEvents 1.0, and Owl alerts.
---

# Alert Oncall Triage (`alert-oncall`)

Handle incoming alerts strictly under the `sre-alert-oncall` read-only policy.

## Triage Steps

1. **Normalize & Deduplicate**
   - Ingest Alertmanager Webhook v4, CloudEvents 1.0, Owl Event, or manual alert payloads via `sre_alert_triage` (or `POST /plugins/sre-agent-loop/alerts`).
   - Collapse alert storms by fingerprint within the cooldown window (`300_000` ms default), tracking `suppressedCount` and `occurrenceCount` while immediately admitting `firing <-> resolved` transitions.
2. **Verify Blast Radius (Read-Only)**
   - Cross-check recent error logs and events (`owl_query_events`, `owl_get_errors`, `otel_query_metrics`, `otel_query_logs`) and read-only repo context (`acp_readonly_run`).
   - Confirm severity (`P0` critical outage, `P1` high/page, `P2` warning/degraded, `P3` low/informational) and impacted `service`.
3. **Board & Handoff**
   - When `workbenchAnalytics` is active, verify the incident card landed in `todo` (`P0`/`P1`) or `backlog` (`P2`/`P3`).
   - Hand off structured context to `ops-analyst` (`t2-rca`).

## Prohibited Actions

- Zero file writes, zero worktree mutations, zero RCA report overwrites, and zero production deploys.
