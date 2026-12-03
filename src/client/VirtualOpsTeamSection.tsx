import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react'
import type {
  IncidentCounts,
  IncidentRecord,
  IncidentStatus,
  OptionalCapabilities,
  SreClosedLoopProfile,
  SreLoopStatus,
  SreProfileMember,
  SreProfileTask,
} from '../types.js'
import { createHttpSreTransport, type SreClientTransport } from './transport.js'

export interface VirtualOpsTeamSectionProps {
  readonly transport?: SreClientTransport
  readonly initialStatus?: SreLoopStatus
  readonly initialProfile?: SreClosedLoopProfile
  readonly initialIncidents?: readonly IncidentRecord[]
  readonly initialError?: string | null
  readonly onStartLoop?: () => void
  readonly onOpenWorkbench?: () => void
}

const EMPTY_COUNTS: IncidentCounts = {
  triaging: 0,
  investigating: 0,
  repairing: 0,
  awaiting_human_review: 0,
  verifying: 0,
  resolved: 0,
  failed: 0,
  total: 0,
}

const CAPABILITY_ITEMS: ReadonlyArray<{
  readonly key: keyof OptionalCapabilities
  readonly label: string
}> = [
  { key: 'subagentAcp', label: 'Subagent ACP' },
  { key: 'connectorOwl', label: 'Owl 可观测' },
  { key: 'connectorOtelProm', label: 'OTel / Prom' },
  { key: 'workbenchAnalytics', label: '工作台看板' },
  { key: 'connectors', label: '连接器总线' },
  { key: 'credentials', label: '凭据托管' },
  { key: 'schedule', label: '定时回检' },
  { key: 'tools', label: '工具注册表' },
  { key: 'webServer', label: 'HTTP 网关' },
]

const INCIDENT_STATE_ITEMS: ReadonlyArray<{
  readonly status: IncidentStatus
  readonly label: string
}> = [
  { status: 'triaging', label: '分诊中' },
  { status: 'investigating', label: '诊断中' },
  { status: 'repairing', label: '修复中' },
  { status: 'awaiting_human_review', label: '待人审' },
  { status: 'verifying', label: '回检中' },
  { status: 'resolved', label: '已解决' },
  { status: 'failed', label: '已失败' },
]

const STATUS_LABELS: Readonly<Record<IncidentStatus, string>> = {
  triaging: '分诊中',
  investigating: '诊断中',
  repairing: '修复中',
  awaiting_human_review: '待人审',
  verifying: '回检中',
  resolved: '已解决',
  failed: '已失败',
}

function getBotDisplayLabel(
  task: SreProfileTask,
  profile: SreClosedLoopProfile,
): string {
  switch (task.id) {
    case 't1-triage':
      return '③ Alert Bot'
    case 't2-rca':
      return '② OPS Bot'
    case 't3-repair':
      return '④ CodeAgent Bot'
    case 't4-review':
      return '① SRE 领航员'
    default:
      return task.assignee || profile.captainPersona
  }
}

export function createDrillAlertPayload(nowIso = new Date().toISOString()) {
  return {
    version: '4',
    status: 'firing' as const,
    alerts: [
      {
        status: 'firing' as const,
        labels: {
          alertname: 'SreDrillHighErrorRate',
          service: 'sre-drill-target',
          severity: 'P1',
          env: 'drill',
        },
        annotations: {
          title: 'SRE 闭环演练：线上服务 5xx 错误率飙升',
          summary: '模拟 Alertmanager v4 演练告警，触发 4-Bot 分诊→RCA→修复→人审闭环（后续由 Chaos Mesh 插件注入真实故障）。',
          description: 'Simulated Alertmanager v4 drill alert triggered from Virtual Ops Team panel.',
        },
        startsAt: nowIso,
      },
    ],
  }
}

export function VirtualOpsTeamSection({
  transport,
  initialStatus,
  initialProfile,
  initialIncidents,
  initialError = null,
  onStartLoop,
  onOpenWorkbench,
}: VirtualOpsTeamSectionProps): ReactElement {
  const resolvedTransport = useMemo(
    () => transport ?? createHttpSreTransport(),
    [transport],
  )

  const [status, setStatus] = useState<SreLoopStatus | undefined>(initialStatus)
  const [profile, setProfile] = useState<SreClosedLoopProfile | undefined>(initialProfile)
  const [incidents, setIncidents] = useState<readonly IncidentRecord[]>(
    initialIncidents ?? [],
  )
  const [counts, setCounts] = useState<IncidentCounts>(
    initialStatus?.incidentCounts ?? EMPTY_COUNTS,
  )
  const [loading, setLoading] = useState<boolean>(false)
  const [drilling, setDrilling] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(initialError)
  const [notice, setNotice] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<IncidentStatus | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [nextStatus, nextProfileRes, nextIncidentsRes] = await Promise.all([
        resolvedTransport.getStatus(),
        resolvedTransport.getProfile(),
        resolvedTransport.listIncidents(),
      ])
      setStatus(nextStatus)
      setProfile(nextProfileRes.profile)
      setIncidents(nextIncidentsRes.incidents)
      setCounts(nextIncidentsRes.counts ?? nextStatus.incidentCounts)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [resolvedTransport])

  useEffect(() => {
    if (
      initialStatus !== undefined &&
      initialProfile !== undefined &&
      initialIncidents !== undefined
    ) {
      return
    }
    void refresh()
    const timer = setInterval(() => {
      void Promise.all([
        resolvedTransport.getStatus(),
        resolvedTransport.listIncidents(),
      ])
        .then(([nextStatus, nextIncidentsRes]) => {
          setStatus(nextStatus)
          setIncidents(nextIncidentsRes.incidents)
          setCounts(nextIncidentsRes.counts ?? nextStatus.incidentCounts)
        })
        .catch(() => {
          // Ignore transient polling errors during background sync.
        })
    }, 5_000)
    return () => {
      clearInterval(timer)
    }
  }, [initialIncidents, initialProfile, initialStatus, refresh, resolvedTransport])

  const handleSimulateDrill = useCallback(async () => {
    setDrilling(true)
    setError(null)
    setNotice(null)
    try {
      const result = await resolvedTransport.ingestAlert(createDrillAlertPayload())
      await refresh()
      setNotice(
        `演练告警已投递：新建 ${result.created}，更新 ${result.updated}，风暴抑制 ${result.suppressed}`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDrilling(false)
    }
  }, [refresh, resolvedTransport])

  const memberMap = useMemo(() => {
    const map = new Map<string, SreProfileMember>()
    if (profile) {
      for (const member of profile.members) {
        map.set(member.name, member)
      }
    }
    return map
  }, [profile])

  const visibleIncidents = useMemo(() => {
    const filtered = statusFilter
      ? incidents.filter((item) => item.status === statusFilter)
      : incidents
    return filtered.slice(0, 20)
  }, [incidents, statusFilter])

  const capabilities = status?.capabilities

  return (
    <section
      className="sre-loop-root"
      data-sre-loop-section="virtual-ops-team"
      aria-label="虚拟 AI 运维团队"
    >
      <header className="sre-loop-header">
        <div className="sre-loop-header-main">
          <div className="sre-loop-title-row">
            <h3 className="sre-loop-title">虚拟 AI 运维团队 · 观测驱动闭环</h3>
            <span className="sre-loop-profile-badge" data-sre-profile-badge>
              {profile?.id ?? status?.loadedProfiles[0] ?? 'sre-closed-loop'}
            </span>
            {profile?.captainPersona && (
              <span className="sre-loop-captain-badge">
                领航员: {profile.captainPersona}
              </span>
            )}
          </div>
          <p className="sre-loop-subtitle">
            {profile?.description ??
              'Alertmanager / CloudEvents / Owl 自动分诊、只读可观测 RCA、隔离 Worktree 修复与人工门禁审查闭环。'}
          </p>
        </div>

        <div className="sre-loop-actions">
          <button
            type="button"
            className="sre-loop-btn sre-loop-btn--primary"
            data-sre-action="start-loop"
            onClick={() => onStartLoop?.()}
          >
            启动 4-Bot SRE 闭环
          </button>
          <button
            type="button"
            className="sre-loop-btn"
            data-sre-action="open-workbench"
            onClick={() => onOpenWorkbench?.()}
          >
            打开工作台看板
          </button>
          <button
            type="button"
            className="sre-loop-btn"
            data-sre-action="refresh"
            disabled={loading}
            onClick={() => void refresh()}
          >
            {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {error && (
        <div className="sre-loop-banner sre-loop-banner--error" role="alert">
          {error}
        </div>
      )}
      {notice && !error && (
        <div className="sre-loop-banner sre-loop-banner--info" role="status">
          {notice}
        </div>
      )}

      {/* 4-Bot 编排闭环 DAG */}
      <div className="sre-loop-section" data-sre-subsection="dag">
        <div className="sre-loop-section-head">
          <h4 className="sre-loop-section-title">4-Bot 编排闭环 DAG</h4>
          {profile && (
            <div className="sre-loop-section-meta">
              <span className="sre-loop-policy-chip">
                codeMaxRounds: {profile.reviewPolicy.codeMaxRounds}
              </span>
              <span className="sre-loop-policy-chip">
                maxRepairAttempts: {profile.reviewPolicy.maxRepairAttempts}
              </span>
            </div>
          )}
        </div>

        {profile ? (
          <div className="sre-loop-dag-grid">
            {profile.tasks.map((task) => {
              const member = memberMap.get(task.assignee)
              const botLabel = getBotDisplayLabel(task, profile)
              return (
                <article
                  key={task.id}
                  className="sre-loop-dag-node"
                  data-sre-dag-task={task.id}
                >
                  <div className="sre-loop-dag-node-head">
                    <span className="sre-loop-dag-bot">{botLabel}</span>
                    <span className="sre-loop-dag-task-id">{task.id}</span>
                  </div>
                  <div className="sre-loop-dag-subject">{task.subject}</div>
                  {member && (
                    <div className="sre-loop-dag-role">{member.role}</div>
                  )}
                  <div className="sre-loop-dag-meta">
                    {member && (
                      <span className="sre-loop-policy-chip">
                        {member.tool_policy}
                      </span>
                    )}
                    <span className="sre-loop-dag-deps">
                      {task.dependencies.length > 0
                        ? `前置: ${task.dependencies.join(', ')}`
                        : '入口节点'}
                    </span>
                  </div>
                </article>
              )
            })}
          </div>
        ) : (
          <div className="sre-loop-empty">
            {loading ? '正在加载 4-Bot SRE Profile…' : '暂无编排 Profile 数据'}
          </div>
        )}
      </div>

      {/* 宿主可选能力发现矩阵 */}
      <div className="sre-loop-section" data-sre-subsection="capabilities">
        <div className="sre-loop-section-head">
          <h4 className="sre-loop-section-title">宿主可选能力发现矩阵</h4>
          <span className="sre-loop-section-meta">
            仅展示宿主服务探测状态，独立插件卡片由各自插件在上方状态区注册
          </span>
        </div>

        <div className="sre-loop-cap-grid">
          {CAPABILITY_ITEMS.map(({ key, label }) => {
            const enabled = Boolean(capabilities?.[key])
            return (
              <span
                key={key}
                className={`sre-loop-cap-pill ${
                  enabled ? 'sre-loop-cap-pill--active' : 'sre-loop-cap-pill--muted'
                }`}
                data-sre-capability={key}
                data-enabled={enabled ? 'true' : 'false'}
              >
                <span className="sre-loop-cap-dot" aria-hidden="true" />
                <span>{label}</span>
                <span className="sre-loop-cap-key">{key}</span>
              </span>
            )
          })}
        </div>
      </div>

      {/* 活跃 Incident 故障闭环队列 */}
      <div className="sre-loop-section" data-sre-subsection="incidents">
        <div className="sre-loop-section-head">
          <h4 className="sre-loop-section-title">活跃 Incident 故障闭环队列</h4>
          <span className="sre-loop-section-meta">
            总计 {counts.total} 条
            {statusFilter ? ` · 筛选: ${STATUS_LABELS[statusFilter]}` : ''}
          </span>
        </div>

        <div className="sre-loop-counters-grid">
          {INCIDENT_STATE_ITEMS.map(({ status: stateKey, label }) => {
            const count = counts[stateKey]
            const active = statusFilter === stateKey
            return (
              <button
                key={stateKey}
                type="button"
                className="sre-loop-counter-card"
                data-sre-state-counter={stateKey}
                data-active={active ? 'true' : 'false'}
                onClick={() =>
                  setStatusFilter((prev) => (prev === stateKey ? null : stateKey))
                }
              >
                <span className="sre-loop-counter-label">{label}</span>
                <span className="sre-loop-counter-value">{count}</span>
              </button>
            )
          })}
        </div>

        {visibleIncidents.length > 0 ? (
          <div className="sre-loop-incident-list">
            {visibleIncidents.map((inc) => (
              <article
                key={inc.id}
                className="sre-loop-incident-row"
                data-sre-incident-id={inc.id}
              >
                <div className="sre-loop-incident-top">
                  <span
                    className={`sre-loop-sev-pill sre-loop-sev--${inc.severity}`}
                    data-sre-incident-severity={inc.severity}
                  >
                    {inc.severity}
                  </span>
                  <span className="sre-loop-incident-service">{inc.service}</span>
                  <span className="sre-loop-incident-title">{inc.title}</span>
                  <span className="sre-loop-status-pill">
                    {STATUS_LABELS[inc.status]}
                  </span>
                </div>
                <div className="sre-loop-incident-meta">
                  <span>来源: {inc.source}</span>
                  <span>抑制次数: {inc.suppressedCount}</span>
                  {inc.boardTaskId && (
                    <span className="sre-loop-board-badge" data-sre-board-task={inc.boardTaskId}>
                      看板卡片: {inc.boardTaskId}
                    </span>
                  )}
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="sre-loop-empty">
            {statusFilter
              ? `当前没有处于「${STATUS_LABELS[statusFilter]}」状态的 Incident`
              : '暂无活跃 Incident，可点击「模拟告警演练」验证 SRE 闭环流程'}
          </div>
        )}
      </div>
    </section>
  )
}
