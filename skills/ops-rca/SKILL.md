---
name: ops-rca
description: Read-only observability root-cause analysis (RCA) and Markdown reporting workflow for SRE incidents using Owl, OTel/Prometheus, acp_readonly_run, and sre_write_rca_report.
---

# Read-Only Ops RCA (`ops-analyst`)

Conduct evidence-first root-cause analysis strictly under the `sre-ops-readonly` tool policy (zero code-write or production-deploy tools).

## Investigation Protocol

1. **Bound the Time Window**
   - Anchor `timeRange` around the incident `firstSeenAt` and `lastSeenAt` (plus a 15-30 minute pre-incident baseline).
2. **Collect Multi-Signal Evidence**
   - Query Owl events/errors/topology (`owl_query_events`, `owl_get_errors`, `owl_query_traces`, `owl_service_topology`).
   - Query OTel/Prometheus signals (`otel_query_metrics`, `otel_query_logs`, `otel_query_traces`, `prom_query_range`).
   - Inspect suspected repository code/configs in read-only mode via `acp_readonly_run`.
3. **Separate Facts from Inferences**
   - Every claim in `evidenceSummary` must cite an observed metric spike, log line, trace ID, or file/line check.
   - Unverified causal hypotheses belong explicitly in `inferences`.
4. **Publish Standardized Markdown RCA**
   - Invoke `sre_write_rca_report` with:
     - `incidentId`, `timeRange`, `toolsUsed`, `rootCause`, `confidence` (`0.0`-`1.0`), `evidenceSummary`, `inferences`, `suspectedFiles`, and `rollbackPlan`.
   - Reports are written atomically to `./sre-reports/` (or `./owl-reports/` when `reportDir: "owl-reports"`).

## Prohibited Actions

- Do **not** edit files, push commits, merge PRs, or run production kubectl/helm/terraform mutations during RCA.
