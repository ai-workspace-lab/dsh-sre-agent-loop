import { createElement, type ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { SRE_LOOP_CSS } from './styles.js'
import { VirtualOpsTeamSection } from './VirtualOpsTeamSection.js'

export * from './VirtualOpsTeamSection.js'
export * from './transport.js'
export * from './styles.js'
export * from '../types.js'

interface LayoutServiceLike {
  selectPanel(panelId: string | null): void
}

interface UiWorkspaceServiceLike {
  startSession?(workspaceId?: string): void
}

interface ScopedContextLike {
  readonly layout?: LayoutServiceLike
  readonly uiWorkspace?: UiWorkspaceServiceLike
  effect(fn: () => (() => void) | void, label?: string): void
}

interface ClientContextLike {
  slots: {
    inject(slotName: string, factory: () => () => void): () => void
    register(
      options: Record<string, unknown>,
      component: (props: Record<string, unknown>) => ReactElement | null,
    ): () => void
  }
  inject?(deps: string[], callback: (ctx: ScopedContextLike) => void): void
  effect(fn: () => (() => void) | void, label?: string): void
}

export const inject = ['slots']

export function apply(ctx: Context): void {
  const client = ctx as unknown as ClientContextLike
  if (!client.slots) return

  let layoutRef: LayoutServiceLike | undefined
  let workspaceRef: UiWorkspaceServiceLike | undefined

  if (typeof document !== 'undefined') {
    client.effect(() => {
      const styleEl = document.createElement('style')
      styleEl.dataset.plugin = '@ai-workspace-lab/dsh-sre-agent-loop'
      styleEl.textContent = SRE_LOOP_CSS
      document.head.appendChild(styleEl)
      return () => {
        styleEl.remove()
      }
    }, 'dsh-sre-agent-loop: stylesheet')
  }

  if (typeof client.inject === 'function') {
    client.inject(['layout'], (layoutCtx) => {
      const layout = layoutCtx.layout
      layoutRef = layout
      layoutCtx.effect(() => () => {
        if (layoutRef === layout) layoutRef = undefined
      }, 'dsh-sre-agent-loop: layout')
    })

    client.inject(['uiWorkspace'], (wsCtx) => {
      const workspace = wsCtx.uiWorkspace
      workspaceRef = workspace
      wsCtx.effect(() => () => {
        if (workspaceRef === workspace) workspaceRef = undefined
      }, 'dsh-sre-agent-loop: uiWorkspace')
    })
  }

  const handleStartLoop = (): void => {
    workspaceRef?.startSession?.()
    if (!layoutRef) return
    try {
      layoutRef.selectPanel(null)
    } catch {
      // Layout panel might not be active during teardown.
    }
  }

  const handleOpenWorkbench = (): void => {
    if (!layoutRef) return
    try {
      layoutRef.selectPanel('workbench-analytics')
    } catch {
      try {
        layoutRef.selectPanel('task-board')
      } catch {
        // Neither workbench-analytics nor task-board panel is registered.
      }
    }
  }

  client.slots.inject('bot-team.sections', () =>
    client.slots.register(
      {
        name: 'bot-team.sections',
        id: 'sre-virtual-ops-team',
        order: 10,
      },
      () =>
        createElement(VirtualOpsTeamSection, {
          onStartLoop: handleStartLoop,
          onOpenWorkbench: handleOpenWorkbench,
        }),
    ),
  )
}
