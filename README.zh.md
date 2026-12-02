# @ai-workspace-lab/dsh-sre-agent-loop

面向 **DeepSeek Harness (`dsh`)** 与 **XWorkmate** 的可选独立 SRE 闭环故障编排插件。

- **可选独立插件（`builtIn: false`）**：对其他可选插件（`dsh-workbench-analytics`、`dsh-subagent-acp`、`dsh-connector-owl`、`dsh-connector-otel-prom`、`schedule`）保持零硬依赖，全部通过 `ctx.inject` 可选发现与优雅降级。
- **多源告警归一化与风暴收敛**：
  - 支持 **Prometheus Alertmanager Webhook v4**、**CloudEvents 1.0**、**Owl 事件** 及手动告警归一化为统一 `AlertEvent`。
  - 支持常时间复杂度 HMAC-SHA256 签名校验（`sha256=<hex>` 或纯十六进制），并可在绑定 `connectors` + `credentials`（`vault-server`）时从 Vault KV v2（`kv/data/<scope>/svc.plus/services/sre-agent-loop/webhooks/<source>`）拉取密钥。
  - 基于指纹的冷却窗口去重（默认 `300_000` ms），合并告警风暴并累计抑制次数，同时立即放行 `firing <-> resolved` 状态切换。
- **最小权限 4-Bot AgentTeams 模板（`sre-closed-loop`）**：
  - Captain `sre-navigator` 协同 `alert-oncall`（`sre-alert-oncall`）、`ops-analyst`（`sre-ops-readonly`）、`codeagent-fixer`（`sre-acp-worktree`）。
  - 任务有向无环图：`t1-triage -> t2-rca -> t3-repair -> t4-review`，评审策略：`requirementsMinRounds: 1, codeMaxRounds: 3, maxRepairAttempts: 2`。
- **主机工具与 HTTP 路由**：
  - 工具：`sre_alert_triage`、`sre_write_rca_report`（写入 `./sre-reports/` 或 `./owl-reports/` 标准 Markdown 报告）、`sre_schedule_post_verify`。
  - 路由：`GET /plugins/sre-agent-loop/{status,profile,incidents}` 与 `POST /plugins/sre-agent-loop/alerts`（支持桌面校验或 HMAC 签名鉴权）。
- **内置 Agent Skills**：`skills/sre-incident-loop`、`skills/ops-rca`、`skills/alert-oncall`。

## 开发与校验

```bash
pnpm install
pnpm run check
```
