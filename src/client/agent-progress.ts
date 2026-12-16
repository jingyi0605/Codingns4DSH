import { Fragment, createElement as h, useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject, type SyntheticEvent } from 'react'
import type { CodingNsAgentGoal, CodingNsAgentPlanItem } from '../shared/contracts/cli-adapter.js'
import type { AgentSessionProgress } from '../shared/contracts/agent-progress.js'
import { parseVirtualSessionId } from '../shared/contracts/peer-host.js'
import { mountAgentProgressTodoDock } from '../dsh-capabilities/client/interaction-presentation-adapter.js'
import type { CodingNsClientServices, CodingNsRpcClient, CodingNsRpcResult } from './features/types.js'
import { useCodingNsTranslator } from './locale.js'
import { callCodingNsRpcResult } from './rpc-call.js'
import { sessionAdapterId, subscribeSessionAdapters } from './session-adapter-cache.js'
import { dshThemeColor } from './theme.js'
import { uiFontSize } from './font-scale.js'

const UNSUPPORTED_HOST_REPROBE_MS = 5 * 60_000
const ACTIVE_POLL_MS = 2_500
const IDLE_ACTIVE_GOAL_POLL_MS = 12_000
const IDLE_INACTIVE_GOAL_POLL_MS = 30_000
const IDLE_NO_GOAL_CODEX_POLL_MS = 45_000
const IDLE_NO_GOAL_ZCODE_POLL_MS = 30_000
const UNKNOWN_RUNNING_IDLE_POLL_MS = 15_000
const MAX_BACKOFF_POLL_MS = 60_000

const unsupportedProgressHosts = new WeakMap<CodingNsRpcClient, Map<string, number>>()

function progressHostKey(sessionId: string): string {
  return parseVirtualSessionId(sessionId)?.hostId ?? '__local__'
}

function isHostProgressUnsupported(rpc: CodingNsRpcClient, hostKey: string, now = Date.now()): boolean {
  const markedAt = unsupportedProgressHosts.get(rpc)?.get(hostKey)
  return markedAt !== undefined && now - markedAt < UNSUPPORTED_HOST_REPROBE_MS
}

function markHostProgressUnsupported(rpc: CodingNsRpcClient, hostKey: string, now = Date.now()): void {
  let hosts = unsupportedProgressHosts.get(rpc)
  if (hosts === undefined) {
    hosts = new Map()
    unsupportedProgressHosts.set(rpc, hosts)
  }
  hosts.set(hostKey, now)
}

function clearHostProgressUnsupported(rpc: CodingNsRpcClient, hostKey: string): void {
  unsupportedProgressHosts.get(rpc)?.delete(hostKey)
}

function isUnsupportedRpcMessage(message: string): boolean {
  return /CODINGNS_RPC_NOT_FOUND/u.test(message)
    || /未知\s*(?:CLI|Codingns4DSH)\s*RPC:\s*cli\/session\/progress/iu.test(message)
    || /unknown\s+(?:cli|codingns4dsh)\s+rpc:\s*cli\/session\/progress/iu.test(message)
    || /HTTP\s+(?:404|405)\b/u.test(message)
}

function isUnsupportedRpcResult(result: CodingNsRpcResult): boolean {
  if (result.ok) return false
  return result.error.code === 'CODINGNS_RPC_NOT_FOUND' || isUnsupportedRpcMessage(result.error.message)
}

function isUnsupportedRpcError(error: unknown): boolean {
  return isUnsupportedRpcMessage(error instanceof Error ? error.message : String(error))
}

function todoListKey(items: readonly unknown[]): string {
  return JSON.stringify(items.map(item => {
    if (item === null || typeof item !== 'object') return item
    const record = item as Partial<CodingNsAgentPlanItem>
    return [record.content ?? '', record.status ?? '']
  }))
}

interface TodoPrecedenceState {
  sessionId: string | undefined
  adapter: string | undefined
  nativeRevision: number
  lastNativeKey: string | null
  lastDbKey: string | null
  staleDbKeys: Set<string>
  preferNative: boolean
}

function createTodoPrecedenceState(sessionId: string | undefined, adapter: string | undefined, nativeValue: unknown): TodoPrecedenceState {
  return {
    sessionId,
    adapter,
    nativeRevision: 0,
    lastNativeKey: Array.isArray(nativeValue) ? todoListKey(nativeValue) : null,
    lastDbKey: null,
    staleDbKeys: new Set(),
    preferNative: false,
  }
}

function syncNativeTodoPrecedence(
  state: TodoPrecedenceState,
  sessionId: string | undefined,
  adapter: string | undefined,
  nativeValue: unknown,
): void {
  const nativeKey = Array.isArray(nativeValue) ? todoListKey(nativeValue) : null
  if (state.sessionId !== sessionId || state.adapter !== adapter) {
    state.sessionId = sessionId
    state.adapter = adapter
    state.nativeRevision = 0
    state.lastNativeKey = nativeKey
    state.lastDbKey = null
    state.staleDbKeys.clear()
    state.preferNative = false
    return
  }
  if (nativeKey === state.lastNativeKey) return
  if (state.lastNativeKey !== null) state.staleDbKeys.add(state.lastNativeKey)
  if (state.lastDbKey !== null) state.staleDbKeys.add(state.lastDbKey)
  if (nativeKey !== null) state.staleDbKeys.delete(nativeKey)
  state.lastNativeKey = nativeKey
  state.nativeRevision += 1
  state.preferNative = nativeKey !== null
}

function nextPollDelayMs(
  adapter: string | undefined,
  running: boolean | undefined,
  progress: AgentSessionProgress | null,
  consecutiveFailures: number,
): number | null {
  if (adapter !== 'codex' && adapter !== 'zcode') return null
  const hasInProgressTodo = progress?.todos?.some(item => item.status === 'in_progress') === true
  const goalStatusValue = progress?.goal?.status
  let base: number
  if (running === true || hasInProgressTodo) {
    base = ACTIVE_POLL_MS
  } else if (running === false) {
    if (goalStatusValue === 'active') base = IDLE_ACTIVE_GOAL_POLL_MS
    else if (goalStatusValue !== undefined) base = IDLE_INACTIVE_GOAL_POLL_MS
    else if ((progress?.todos?.length ?? 0) > 0) base = IDLE_ACTIVE_GOAL_POLL_MS
    else base = adapter === 'codex' ? IDLE_NO_GOAL_CODEX_POLL_MS : IDLE_NO_GOAL_ZCODE_POLL_MS
  } else {
    if (goalStatusValue === 'active') base = ACTIVE_POLL_MS
    else if (goalStatusValue !== undefined) base = IDLE_INACTIVE_GOAL_POLL_MS
    else base = UNKNOWN_RUNNING_IDLE_POLL_MS
  }
  if (consecutiveFailures <= 0) return base
  return Math.min(MAX_BACKOFF_POLL_MS, Math.max(base, 5_000) * (2 ** Math.min(consecutiveFailures - 1, 4)))
}

function selectSessionRunning(session: { readonly running?: boolean } | undefined): boolean {
  return session?.running === true
}

function useProgress(
  rpc: CodingNsRpcClient,
  sessionId: string | undefined,
  adapter: string | undefined,
  running: boolean | undefined,
  precedenceRef: MutableRefObject<TodoPrecedenceState>,
): AgentSessionProgress | null {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; adapter: string | undefined; progress: AgentSessionProgress | null }>()
  const runningRef = useRef(running)
  runningRef.current = running
  const triggerRefreshRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    setSnapshot(undefined)
    triggerRefreshRef.current = undefined
    if (!sessionId || typeof document === 'undefined') return
    if (adapter !== undefined && adapter !== 'zcode' && adapter !== 'codex' && adapter !== 'antigravity') return
    const hostKey = progressHostKey(sessionId)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let loading = false
    let consecutiveFailures = 0
    let latestProgress: AgentSessionProgress | null = null
    let stopPolling = false

    const scheduleNext = (): void => {
      clearTimeout(timer)
      timer = undefined
      if (controller.signal.aborted || document.hidden || stopPolling) return
      const delay = nextPollDelayMs(adapter, runningRef.current, latestProgress, consecutiveFailures)
      if (delay === null) return
      timer = setTimeout(() => { void refresh() }, delay)
    }

    const refresh = async (): Promise<void> => {
      if (controller.signal.aborted || document.hidden || loading) return
      if (isHostProgressUnsupported(rpc, hostKey)) {
        stopPolling = true
        clearTimeout(timer)
        timer = undefined
        return
      }
      stopPolling = false
      clearTimeout(timer)
      timer = undefined
      loading = true
      const startedNativeRevision = precedenceRef.current.nativeRevision
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
        const result = await callCodingNsRpcResult(rpc, 'cli/session/progress', { sessionId }, signal)
        if (controller.signal.aborted || signal.aborted) return
        if (!result.ok) {
          if (isUnsupportedRpcResult(result)) {
            markHostProgressUnsupported(rpc, hostKey)
            stopPolling = true
            return
          }
          consecutiveFailures += 1
          return
        }
        clearHostProgressUnsupported(rpc, hostKey)
        consecutiveFailures = 0
        const incoming = (result.value ?? null) as AgentSessionProgress | null
        const precedence = precedenceRef.current
        let resolved: AgentSessionProgress | null = incoming
        if (adapter === 'zcode' && incoming !== null && incoming.todos !== undefined && precedence.sessionId === sessionId && precedence.adapter === adapter) {
          const dbKey = todoListKey(incoming.todos)
          if (startedNativeRevision < precedence.nativeRevision) {
            if (dbKey !== precedence.lastNativeKey) precedence.staleDbKeys.add(dbKey)
            resolved = latestProgress?.todos === undefined ? { goal: incoming.goal } : { goal: incoming.goal, todos: latestProgress.todos }
          } else if (precedence.preferNative) {
            if (dbKey === precedence.lastNativeKey) {
              precedence.staleDbKeys.clear()
              precedence.lastDbKey = dbKey
              precedence.preferNative = false
            } else if (precedence.staleDbKeys.has(dbKey)) {
              resolved = latestProgress?.todos === undefined ? { goal: incoming.goal } : { goal: incoming.goal, todos: latestProgress.todos }
            } else {
              precedence.staleDbKeys.clear()
              precedence.lastDbKey = dbKey
              precedence.preferNative = false
            }
          } else {
            precedence.lastDbKey = dbKey
          }
        }
        latestProgress = resolved
        setSnapshot({ sessionId, adapter, progress: resolved })
      } catch (error) {
        if (controller.signal.aborted) return
        if (isUnsupportedRpcError(error)) {
          markHostProgressUnsupported(rpc, hostKey)
          stopPolling = true
          return
        }
        consecutiveFailures += 1
      } finally {
        loading = false
        scheduleNext()
      }
    }

    triggerRefreshRef.current = () => { void refresh() }
    const onVisible = (): void => {
      if (document.hidden) {
        clearTimeout(timer)
        timer = undefined
        return
      }
      void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    onVisible()
    return () => {
      controller.abort()
      clearTimeout(timer)
      triggerRefreshRef.current = undefined
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [rpc, sessionId, adapter, precedenceRef])

  useEffect(() => {
    if (running !== undefined) triggerRefreshRef.current?.()
  }, [running])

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

interface AgentProgressDockProps {
  readonly sessionId?: string
  readonly useProjection: (key: string) => unknown
  readonly useSession?: <T>(select: (session: { readonly running?: boolean } | undefined) => T) => T
}

/** Reuse the DSH todo dock and its locale, progress badges, and collapsed state. */
export function registerAgentProgressUi(services: CodingNsClientServices): () => void {
  return mountAgentProgressTodoDock(services, TodoDock => {
    return function AgentProgressDock(props: AgentProgressDockProps) {
      const { sessionId } = props
      const adapter = useSyncExternalStore(subscribeSessionAdapters, () => sessionAdapterId(sessionId ?? ''))
      const running = typeof props.useSession === 'function' ? props.useSession(selectSessionRunning) : undefined
      const nativeTodos = props.useProjection('todos')
      const precedenceRef = useRef<TodoPrecedenceState | undefined>(undefined)
      if (precedenceRef.current === undefined) {
        precedenceRef.current = createTodoPrecedenceState(sessionId, adapter, nativeTodos)
      } else {
        syncNativeTodoPrecedence(precedenceRef.current, sessionId, adapter, nativeTodos)
      }
      const progress = useProgress(services.rpc, sessionId, adapter, running, precedenceRef as MutableRefObject<TodoPrecedenceState>)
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
            if (key !== 'todos') return nativeValue
            if (precedenceRef.current !== undefined) {
              syncNativeTodoPrecedence(precedenceRef.current, sessionId, adapter, nativeValue)
            }
            if (progress?.todos === undefined) return nativeValue
            // DSH returns null before the first todo/write. [] is a real, cleared list.
            if (adapter !== 'zcode' && Array.isArray(nativeValue)) return nativeValue
            if (adapter === 'zcode' && precedenceRef.current?.preferNative && Array.isArray(nativeValue)) return nativeValue
            return progress.todos
          },
        }),
      )
    }
  })
}
