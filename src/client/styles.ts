export const SRE_LOOP_CSS = `
.sre-loop-root {
  --sre-bg: var(--xw-surface-primary, #ffffff);
  --sre-surface: var(--xw-surface-secondary, #f6f8fc);
  --sre-surface-card: #ffffff;
  --sre-border: var(--xw-border-subtle, #e4e8f0);
  --sre-text: var(--xw-text-primary, #111827);
  --sre-text-muted: var(--xw-text-secondary, #667085);
  --sre-accent: var(--xw-accent-primary, #0b57d0);
  --sre-accent-soft: rgba(11, 87, 208, 0.1);
  --sre-ok-bg: rgba(16, 185, 129, 0.12);
  --sre-ok-border: rgba(16, 185, 129, 0.35);
  --sre-ok-text: #047857;
  --sre-muted-bg: #f1f5f9;
  --sre-muted-text: #64748b;
  --sre-warn-bg: rgba(245, 158, 11, 0.14);
  --sre-warn-text: #b45309;
  --sre-danger-bg: rgba(239, 68, 68, 0.12);
  --sre-danger-border: rgba(239, 68, 68, 0.35);
  --sre-danger-text: #b91c1c;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 18px;
  border: 1px solid var(--sre-border);
  border-radius: 14px;
  background: var(--sre-bg);
  color: var(--sre-text);
  font-size: 13px;
  line-height: 1.5;
  box-sizing: border-box;
}

body[data-ds-dark-theme] .sre-loop-root {
  --sre-bg: var(--xw-surface-primary, #1b2030);
  --sre-surface: var(--xw-surface-secondary, #22293b);
  --sre-surface-card: #171c29;
  --sre-border: var(--xw-border-subtle, #2b3347);
  --sre-text: var(--xw-text-primary, #f3f4f6);
  --sre-text-muted: var(--xw-text-secondary, #9ca3af);
  --sre-accent: var(--xw-accent-primary, #4b8fe8);
  --sre-accent-soft: rgba(75, 143, 232, 0.18);
  --sre-ok-bg: rgba(16, 185, 129, 0.18);
  --sre-ok-border: rgba(52, 211, 153, 0.38);
  --sre-ok-text: #6ee7b7;
  --sre-muted-bg: #232a3d;
  --sre-muted-text: #94a3b8;
  --sre-warn-bg: rgba(245, 158, 11, 0.18);
  --sre-warn-text: #fcd34d;
  --sre-danger-bg: rgba(239, 68, 68, 0.18);
  --sre-danger-border: rgba(248, 113, 113, 0.4);
  --sre-danger-text: #fca5a5;
}

.sre-loop-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--sre-border);
}

.sre-loop-header-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 240px;
  flex: 1;
}

.sre-loop-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.sre-loop-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--sre-text);
}

.sre-loop-profile-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: var(--sre-accent-soft);
  color: var(--sre-accent);
}

.sre-loop-captain-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--sre-border);
  font-size: 11px;
  color: var(--sre-text-muted);
  background: var(--sre-surface);
}

.sre-loop-subtitle {
  margin: 0;
  font-size: 12px;
  color: var(--sre-text-muted);
}

.sre-loop-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.sre-loop-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 8px;
  border: 1px solid var(--sre-border);
  background: var(--sre-surface);
  color: var(--sre-text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.sre-loop-btn:hover:not(:disabled) {
  border-color: var(--sre-accent);
}

.sre-loop-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.sre-loop-btn--primary {
  background: var(--sre-accent);
  border-color: var(--sre-accent);
  color: #ffffff;
}

.sre-loop-btn--primary:hover:not(:disabled) {
  filter: brightness(1.06);
}

.sre-loop-banner {
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12px;
  border: 1px solid var(--sre-border);
  background: var(--sre-surface);
  color: var(--sre-text);
}

.sre-loop-banner--info {
  border-color: var(--sre-ok-border);
  background: var(--sre-ok-bg);
  color: var(--sre-ok-text);
}

.sre-loop-banner--error {
  border-color: var(--sre-danger-border);
  background: var(--sre-danger-bg);
  color: var(--sre-danger-text);
}

.sre-loop-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sre-loop-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.sre-loop-section-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--sre-text);
}

.sre-loop-section-meta {
  font-size: 12px;
  color: var(--sre-text-muted);
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.sre-loop-policy-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--sre-border);
  background: var(--sre-surface);
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  color: var(--sre-text-muted);
}

.sre-loop-dag-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(215px, 1fr));
  gap: 10px;
}

.sre-loop-dag-node {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--sre-border);
  background: var(--sre-surface-card);
}

.sre-loop-dag-node-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.sre-loop-dag-bot {
  font-size: 13px;
  font-weight: 600;
  color: var(--sre-text);
}

.sre-loop-dag-task-id {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  padding: 2px 6px;
  border-radius: 6px;
  background: var(--sre-accent-soft);
  color: var(--sre-accent);
}

.sre-loop-dag-subject {
  font-size: 12px;
  color: var(--sre-text);
  font-weight: 500;
}

.sre-loop-dag-role {
  font-size: 11px;
  color: var(--sre-text-muted);
}

.sre-loop-dag-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  padding-top: 4px;
}

.sre-loop-dag-deps {
  font-size: 11px;
  color: var(--sre-text-muted);
}

.sre-loop-cap-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.sre-loop-cap-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--sre-border);
  font-size: 12px;
}

.sre-loop-cap-pill--active {
  background: var(--sre-ok-bg);
  border-color: var(--sre-ok-border);
  color: var(--sre-ok-text);
  font-weight: 500;
}

.sre-loop-cap-pill--muted {
  background: var(--sre-muted-bg);
  color: var(--sre-muted-text);
}

.sre-loop-cap-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: currentColor;
  flex-shrink: 0;
}

.sre-loop-cap-key {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  opacity: 0.85;
}

.sre-loop-counters-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
  gap: 8px;
}

.sre-loop-counter-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--sre-border);
  background: var(--sre-surface);
  color: var(--sre-text);
  cursor: pointer;
  text-align: left;
  font: inherit;
}

.sre-loop-counter-card[data-active='true'] {
  border-color: var(--sre-accent);
  background: var(--sre-accent-soft);
}

.sre-loop-counter-label {
  font-size: 11px;
  color: var(--sre-text-muted);
}

.sre-loop-counter-value {
  font-size: 17px;
  font-weight: 700;
  color: var(--sre-text);
}

.sre-loop-incident-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sre-loop-incident-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--sre-border);
  background: var(--sre-surface-card);
}

.sre-loop-incident-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.sre-loop-sev-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
}

.sre-loop-sev--P0 {
  background: var(--sre-danger-bg);
  color: var(--sre-danger-text);
  border: 1px solid var(--sre-danger-border);
}

.sre-loop-sev--P1 {
  background: var(--sre-warn-bg);
  color: var(--sre-warn-text);
}

.sre-loop-sev--P2 {
  background: var(--sre-accent-soft);
  color: var(--sre-accent);
}

.sre-loop-sev--P3 {
  background: var(--sre-muted-bg);
  color: var(--sre-muted-text);
}

.sre-loop-incident-service {
  font-weight: 600;
  color: var(--sre-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}

.sre-loop-incident-title {
  font-weight: 500;
  color: var(--sre-text);
  flex: 1;
  min-width: 180px;
}

.sre-loop-incident-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--sre-text-muted);
}

.sre-loop-status-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--sre-surface);
  border: 1px solid var(--sre-border);
  color: var(--sre-text);
  font-weight: 500;
}

.sre-loop-board-badge {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--sre-accent-soft);
  color: var(--sre-accent);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.sre-loop-empty {
  padding: 14px;
  border-radius: 10px;
  border: 1px dashed var(--sre-border);
  color: var(--sre-text-muted);
  font-size: 12px;
  text-align: center;
}
`
