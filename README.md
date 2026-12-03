# @ai-workspace-lab/dsh-sre-agent-loop

Optional standalone SRE Closed-Loop Incident Orchestrator plugin for **DeepSeek Harness (`dsh`)** and **XWorkmate**.


## Screenshots

![4-Bot SRE Closed-Loop DAG and Incident Queue in XWorkmate](assets/screenshot-1.jpg)

## Quick Prompt（C+V 直接执行）

```text
/agent-teams --profile sre-closed-loop 针对最近 1 小时高错误率与 P99 慢接口启动 4-Bot 闭环：t1 归并取证 → t2 只读写脱敏 RCA → t3 隔离 worktree 最小修复提 Draft PR → t4 等待人工审批，严禁直推 main 或改生产。
```

## TL;DR 快速配置

### 1. 零配置本地演练（无需 Vault 即可使用）

插件安装后即自动注册 **虚拟 AI 运维团队** 面板到 **Bot 团队 · Agent Teams**：

- 在面板中点击 **「模拟告警演练」**，即可直接触发本机桌面鉴权请求 `POST /plugins/sre-agent-loop/alerts`；
- 自动完成告警标准化、指纹去重、4-Bot（`sre-navigator` / `alert-oncall` / `ops-analyst` / `codeagent-fixer`）角色编排，并在安装 `dsh-workbench-analytics` 时自动联动写入 **工作台 → 任务看板**。

### 2. 配置 XWorkmate Vault Server（外部 Webhook 验签 & 观测连接器公共前提）

如需接收外部集群告警或联动观测插件，先打开 XWorkmate **设置 → 连接器 → Vault Server**（`id: vault-server` / `connectors/vault-server`）：

- `baseUrl`：Vault 服务地址（HTTPS，本地调试可用 `http://127.0.0.1:8200`）
- `namespace`：可选（仅 Enterprise / HCP Vault）
- 凭据：填入 Vault Token 或配置 `envRef`（默认 `VAULT_TOKEN`）

### 3. 可选：配置外部告警 Webhook HMAC-SHA256 验签密钥

外部非桌面请求调用 `POST /plugins/sre-agent-loop/alerts` 时，需携带签名头（支持 `X-SRE-Signature`、`X-Hub-Signature-256`、`X-Signature-256` 或 `X-Alertmanager-Signature`，值为 `sha256=<hex>` 或纯 `<hex>`）。

默认按告警源从 Vault KV v2 读取密钥：`kv/prod/svc.plus/services/sre-agent-loop/webhooks/<source>`  
（`<source>` 支持 `alertmanager` | `cloudevents` | `owl` | `manual`）：

```bash
vault kv put kv/prod/svc.plus/services/sre-agent-loop/webhooks/alertmanager \
  hmac_secret="<your-webhook-hmac-secret>"
```

代码兼容读取的字段名：`secret` / `hmacSecret` / `hmac_secret` / `token`。

### 4. 可选组合插件配置一览（全部非内置、按需安装、自动联动）

| 组合插件 | 最小配置要求 | 未安装/未配置时的影响 |
| --- | --- | --- |
| `@ai-workspace-lab/dsh-subagent-acp` | 本机安装 `gemini` / `codex` CLI（无需 Vault） | 跳过自动化只读诊断与 `git worktree` 修复 |
| `@ai-workspace-lab/dsh-connector-owl` | 本机 `owl` CLI + Vault `kv/observability/datakit/hk-commercial`（`-mount="kv" "observability/datakit/hk-commercial"`） | 跳过观测云 DQL / 事件 / Trace 查询 |
| `@ai-workspace-lab/dsh-connector-otel-prom` | Vault `kv/observability/datakit/hk-commercial`（`-mount="kv" "observability/datakit/hk-commercial"`） | 跳过 PromQL / LogQL / Trace / Alert 查询 |
| `@ai-workspace-lab/dsh-workbench-analytics` & `dsh-schedule` | 安装即用（无需额外凭据） | 自动降级为仅本地 incident ledger 记录 |

### 5. 可选插件参数

- `vaultScope`（默认 `prod`）、`reportsDir`（`sre-reports` | `owl-reports`，默认 `sre-reports`）、`dedupWindowMs`（默认 `300000`）。

## Capabilities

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
