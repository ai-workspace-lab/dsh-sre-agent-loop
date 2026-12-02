# @ai-workspace-lab/dsh-sre-agent-loop

Optional standalone SRE Closed-Loop Incident Orchestrator plugin for **DeepSeek Harness (`dsh`)** and **XWorkmate**.

- **Non-built-in / Optional (`builtIn: false`)**: Zero hard dependencies on other optional plugins (`dsh-workbench-analytics`, `dsh-subagent-acp`, `dsh-connector-owl`, `dsh-connector-otel-prom`, `schedule`); all integrations are discovered and bound dynamically via `ctx.inject`.
- **Multi-Source Alert Ingestion & Storm Deduplication**:
  - Normalizes **Prometheus Alertmanager Webhook v4**, **CloudEvents 1.0**, **Owl Event** payloads, and manual alerts into portable `AlertEvent` records.
  - Constant-time HMAC-SHA256 webhook signature verification (`sha256=<hex>` or raw hex) with optional Vault KV v2 lookup (`kv/data/<scope>/svc.plus/services/sre-agent-loop/webhooks/<source>`).
  - Fingerprint cooldown deduplication (`300_000` ms default) collapsing alert storms while immediately admitting `firing <-> resolved` transitions.
- **Least-Privilege 4-Bot AgentTeams Profile (`sre-closed-loop`)**:
  - Captain persona `sre-navigator` coordinating `alert-oncall` (`sre-alert-oncall`), `ops-analyst` (`sre-ops-readonly`), and `codeagent-fixer` (`sre-acp-worktree`).
  - Seed DAG: `t1-triage -> t2-rca -> t3-repair -> t4-review` with `reviewPolicy: { requirementsMinRounds: 1, codeMaxRounds: 3, maxRepairAttempts: 2 }`.
- **Host Tools & Desktop/Webhook Routes**:
  - Tools: `sre_alert_triage`, `sre_write_rca_report` (writes Markdown to `./sre-reports/` or `./owl-reports/`), `sre_schedule_post_verify`.
  - Routes: `GET /plugins/sre-agent-loop/{status,profile,incidents}` and `POST /plugins/sre-agent-loop/alerts`.
- **Bundled Agent Skills**: `skills/sre-incident-loop`, `skills/ops-rca`, `skills/alert-oncall`.

## Development

```bash
pnpm install
pnpm run check
```
