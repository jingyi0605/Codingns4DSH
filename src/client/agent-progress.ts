import { Fragment, createElement as h, useEffect, useState, useSyncExternalStore, type SyntheticEvent } from 'react'
import type { CodingNsAgentGoal } from '../shared/contracts/cli-adapter.js'
import type { AgentSessionProgress } from '../shared/contracts/agent-progress.js'
import { followPresentationEntry, type PresentationSlots } from '../dsh-capabilities/client/slot-presentation-mirror.js'
import { callCliRpc } from './cli-catalog.js'
import type { CodingNsClientServices, CodingNsRpcClient } from './features/types.js'
import { useCodingNsTranslator } from './locale.js'
import { sessionAdapterId, subscribeSessionAdapters } from './session-adapter-cache.js'
import { dshThemeColor } from './theme.js'
import { uiFontSize } from './font-scale.js'

function useProgress(rpc: CodingNsRpcClient, sessionId: string | undefined, adapter: string | undefined): AgentSessionProgress | null {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; adapter: string | undefined; progress: AgentSessionProgress | null }>()
  useEffect(() => {
    setSnapshot(undefined)
    if (!sessionId || typeof document === 'undefined') return
    if (adapter !== undefined && adapter !== 'zcode' && adapter !== 'codex' && adapter !== 'antigravity') return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let loading = false
    const refresh = async (): Promise<void> => {
      if (controller.signal.aborted || document.hidden || loading) return
      clearTimeout(timer)
      loading = true
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
        const progress = await callCliRpc<AgentSessionProgress | null>(rpc, 'session/progress', { sessionId }, signal)
        if (!signal.aborted) setSnapshot({ sessionId, adapter, progress })
      } catch { /* 等下一次轮询，保留已有显示。 */ }
      finally {
        loading = false
        // AGY live updates use todo/write. Its transcript only fills gaps on open or refocus.
        if (!controller.signal.aborted && (adapter === 'codex' || adapter === 'zcode')) {
          timer = setTimeout(() => { void refresh() }, 2500)
        }
      }
    }
    const onVisible = (): void => { void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    onVisible()
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [rpc, sessionId, adapter])
  return snapshot && snapshot.sessionId === sessionId && snapshot.adapter === adapter ? snapshot.progress : null
}

const goalStatus = new Map([
  ['active', 'cli.agentGoalActive'],
  ['paused', 'cli.agentGoalPaused'],
  ['complete', 'cli.agentGoalComplete'],
  ['blocked', 'cli.agentGoalBlocked'],
  ['usageLimited', 'cli.agentGoalUsageLimited'],
  ['budgetLimited', 'cli.agentGoalBudgetLimited'],
])

function GoalDock({ goal, title, status, zcode }: { goal: CodingNsAgentGoal; title: string; status: string; zcode: boolean }) {
  const [open, setOpen] = useState(false)
  return h('details', {
    'data-codingns-agent-goal': true,
    'data-codingns-zcode-goal': zcode ? true : undefined,
    onToggle: (event: SyntheticEvent<HTMLDetailsElement>) => setOpen(event.currentTarget.open),
    style: {
      // Follow the same composer insets and maximum width as the native TodoDock.
      width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px))',
      maxWidth: 'calc(var(--dsh-composer-card-max-width, 712px) - 4 * var(--dsh-composer-dock-inset, 8px))',
      minWidth: 0, boxSizing: 'border-box', flex: '0 0 auto', margin: '0 auto', padding: '6px 12px',
      borderRadius: 'var(--dsw-radius-lg, 12px)', background: 'var(--dsw-specific-menu, Canvas)',
      boxShadow: 'var(--dsw-elevation-panel, 0 1px 4px #0001)', color: dshThemeColor.labelPrimary,
      fontSize: uiFontSize(13), lineHeight: 1.6,
    },
  },
  h('summary', { title: goal.objective, style: { cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
    h('strong', null, title), ' ',
    h('span', { style: { color: dshThemeColor.labelSecondary } }, status), open ? null : ' · ' + goal.objective),
  open ? h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '30vh', overflowY: 'auto', marginTop: 4 } }, goal.objective) : null)
}

/** Reuse the DSH todo dock and its locale, progress badges, and collapsed state. */
export function registerAgentProgressUi(services: CodingNsClientServices): () => void {
  const slots = services.slots as unknown as PresentationSlots | undefined
  if (!slots || typeof slots.entries !== 'function' || typeof slots.subscribe !== 'function') return () => undefined
  const name = 'conversation.input.dock'
  const wrappers = new Set<unknown>()
  return followPresentationEntry(slots, name,
    entry => entry.options.id === 'todo' && !wrappers.has(entry.component),
    native => {
      const TodoDock = native.component
      function AgentProgressDock(props: { sessionId?: string; useProjection: (key: string) => unknown }) {
        const { sessionId } = props
        const adapter = useSyncExternalStore(subscribeSessionAdapters, () => sessionAdapterId(sessionId ?? ''))
        const progress = useProgress(services.rpc, sessionId, adapter)
        const t = useCodingNsTranslator(services.locale)
        const goal = progress?.goal
        const statusKey = goal ? goalStatus.get(goal.status) : undefined
        return h(Fragment, null,
          goal ? h(GoalDock, {
            key: sessionId, goal, zcode: adapter === 'zcode', title: t('cli.agentGoal'),
            status: statusKey ? t(statusKey) : goal.status,
          }) : null,
          h(TodoDock, {
            ...props,
            useProjection: (key: string) => {
              const nativeValue = props.useProjection(key)
              if (key !== 'todos' || progress?.todos === undefined) return nativeValue
              // DSH returns null before the first todo/write. [] is a real, cleared list.
              if (adapter !== 'zcode' && Array.isArray(nativeValue)) return nativeValue
              return progress.todos
            },
          }),
        )
      }
      wrappers.add(AgentProgressDock)
      const remove = slots.register({
        name, ...native.options, priority: (native.options.priority ?? 0) - 1,
        ...(native.locale === undefined ? {} : { locale: native.locale }),
        ...(native.inject === undefined ? {} : { inject: native.inject }),
      }, AgentProgressDock)
      return () => { remove(); wrappers.delete(AgentProgressDock) }
    })
}
