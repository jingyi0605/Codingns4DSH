import { useEffect, useState, useSyncExternalStore } from 'react'
import type { CrossHostAgentHostOption, CrossHostEndpointId, CrossHostSessionBinding } from '../shared/contracts/cross-host-agent.js'
import { parseVirtualSessionId, parseVirtualWorkspaceId } from '../shared/contracts/peer-host.js'
import {
  getCrossHostAgentHosts,
  getCrossHostBindings,
  rememberActiveCrossHostSession,
  subscribeCrossHostAgentHosts,
  subscribeCrossHostBindings,
  upsertCrossHostBinding,
} from './cross-host-bindings-store.js'
import { resolvePeerHostColor } from './peer-host-color.js'
import { useCodingNsTranslator, type CodingNsLocale } from './locale.js'
import { navigateToDshSession } from './cli-catalog.js'
import { requestPeerHostAggregateRefresh } from './peer-host-aggregate-refresh.js'
import { refreshPeerHostNativeSessions } from './peer-host-native-store-projection.js'
import type { PeerHostManagementApi } from './peer-host-management-api.js'
import { readNativeService, readNativeWorkspaceListStore } from './native-workspace-store.js'

/** 切换 Agent 执行主机所需的外部依赖；由 PeerHost 模块启动时注册。 */
export interface CrossHostAgentSwitcherOptions {
  readonly management: Pick<PeerHostManagementApi, 'createCrossHostSession'>
  readonly uiContext?: { get(name: string): unknown }
  /** Optional test/override workspace resolver. */
  readonly resolveWorkspaceForSession?: (sessionId: string) => { readonly workspaceHostId: CrossHostEndpointId; readonly workspaceId: string } | undefined
  /** Optional test/override navigation hook. */
  readonly onNavigateSession?: (uiSessionId: string) => void
}

let activeSwitcher: CrossHostAgentSwitcherOptions | undefined
const switcherListeners = new Set<() => void>()

function subscribeSwitcher(listener: () => void): () => void {
  switcherListeners.add(listener)
  return () => { switcherListeners.delete(listener) }
}

function getSwitcher(): CrossHostAgentSwitcherOptions | undefined {
  return activeSwitcher
}

/**
 * 注册 Agent 执行主机的切换能力（spec024）。
 *
 * 切换入口在 Agent 下拉的「Agent」分组标题上，由 `AgentSlot` 通过
 * `useCrossHostAgentHost` 读取；这里不再注册独立的输入框控件。
 */
export function registerCrossHostAgentSwitcher(options: CrossHostAgentSwitcherOptions): () => void {
  activeSwitcher = options
  for (const listener of [...switcherListeners]) listener()
  return () => {
    if (activeSwitcher !== options) return
    activeSwitcher = undefined
    for (const listener of [...switcherListeners]) listener()
  }
}

/** 切换主机后新会话里要自动展开 Agent 下拉；超过这个时间的标记视为过期。 */
const AGENT_MENU_REOPEN_TTL_MS = 10_000
let agentMenuReopen: { readonly sessionId: string; readonly expiresAt: number } | undefined

/**
 * 记下「进入这个会话时重新展开 Agent 下拉」。
 *
 * 切换 Agent 执行主机会新建会话并跳转，输入框可能随之重新挂载；
 * 有这个标记，用户选完主机后看到的仍是展开的 Agent 下拉。
 */
export function markAgentMenuReopen(sessionId: string): void {
  agentMenuReopen = { sessionId, expiresAt: Date.now() + AGENT_MENU_REOPEN_TTL_MS }
}

/** 这个会话是否需要在进入时展开 Agent 下拉。只读取，不清除（重复挂载时仍要生效）。 */
export function shouldReopenAgentMenu(sessionId: string | undefined): boolean {
  return sessionId !== undefined
    && agentMenuReopen !== undefined
    && agentMenuReopen.sessionId === sessionId
    && agentMenuReopen.expiresAt > Date.now()
}

/** 用户主动关闭下拉后清掉标记，避免之后无故重新展开。 */
export function clearAgentMenuReopen(): void {
  agentMenuReopen = undefined
}

/** Agent 下拉里主机列表的一行。 */
export interface CrossHostAgentHostChoice {
  readonly hostId: CrossHostEndpointId
  readonly name: string
  readonly color: string
  readonly current: boolean
  readonly disabled: boolean
  readonly hint?: string
}

export interface CrossHostAgentHostState {
  readonly currentHostId: CrossHostEndpointId
  readonly currentName: string
  /** 当前 Agent 执行主机的配色；本机使用固定蓝色。 */
  readonly color: string
  /** Agent 是否运行在其他 Peerhost 上。 */
  readonly remote: boolean
  readonly canSwitch: boolean
  readonly busy: boolean
  readonly errorMessage: string | null
  readonly choices: readonly CrossHostAgentHostChoice[]
  readonly select: (hostId: CrossHostEndpointId) => Promise<void>
}

/**
 * 读取当前会话的 Agent 执行主机，并提供切换动作。
 *
 * - 没有配置其他 Peerhost（可选主机不超过 1 台）或尚未注册切换能力时返回 `null`，
 *   单机用户的界面保持原样。
 * - 空白会话可以切换到任意就绪且支持跨主机的 Peerhost；切换会新建一个绑定到目标主机的会话并跳转。
 * - 会话开始后 Agent 下拉本身会锁定，主机也随之固定。
 */
export function useCrossHostAgentHost(
  sessionId: string | undefined,
  locale: CodingNsLocale,
): CrossHostAgentHostState | null {
  const t = useCodingNsTranslator(locale)
  const switcher = useSyncExternalStore(subscribeSwitcher, getSwitcher, getSwitcher)
  const bindings = useSyncExternalStore(subscribeCrossHostBindings, getCrossHostBindings, getCrossHostBindings)
  const agentHosts = useSyncExternalStore(subscribeCrossHostAgentHosts, getCrossHostAgentHosts, getCrossHostAgentHosts)
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  useEffect(() => { setErrorMessage(null) }, [sessionId])

  if (switcher === undefined || sessionId === undefined || sessionId.trim() === '' || agentHosts.length <= 1) {
    return null
  }

  const binding = bindings.find((item) => item.uiSessionId === sessionId)
  const workspaceInfo = resolveSessionWorkspaceInfo(sessionId, binding, switcher.uiContext, switcher.resolveWorkspaceForSession)
  const parsedVirtualSession = parseVirtualSessionId(sessionId)
  const currentHostId: CrossHostEndpointId = binding?.agentHostId ?? (parsedVirtualSession?.hostId ?? 'local')
  const workspaceHostId: CrossHostEndpointId = binding?.workspaceHostId ?? workspaceInfo?.workspaceHostId ?? currentHostId
  const hostLabel = (host: CrossHostAgentHostOption | undefined, hostId: CrossHostEndpointId): string =>
    hostId === 'local' ? t('peerHost.crossHostLocalHost') : (host?.displayName ?? hostId)
  const hostColor = (host: CrossHostAgentHostOption | undefined, hostId: CrossHostEndpointId, name: string): string =>
    hostId === 'local' ? LOCAL_HOST_COLOR : resolvePeerHostColor(host?.color, name)

  const currentOption = agentHosts.find((item) => item.hostId === currentHostId)
  const currentName = hostLabel(currentOption, currentHostId)
  const canSwitch = workspaceInfo !== undefined && !busy

  const choices = agentHosts.map((host): CrossHostAgentHostChoice => {
    const isCurrent = host.hostId === currentHostId
    const isWorkspaceHost = host.hostId === workspaceHostId
    const name = hostLabel(host, host.hostId)
    const ready = host.status === 'ready'
    const supported = host.supportsCrossHost || isWorkspaceHost
    const hint = !ready
      ? t('peerHost.crossHostOfflineHint')
      : !supported
        ? t('peerHost.crossHostUpgradeHint')
        : isWorkspaceHost
          ? t('peerHost.crossHostWorkspaceHostTag')
          : undefined
    return {
      hostId: host.hostId,
      name,
      color: hostColor(host, host.hostId, name),
      current: isCurrent,
      disabled: isCurrent || !ready || !supported || isWorkspaceHost,
      ...(hint === undefined ? {} : { hint }),
    }
  })

  const select = async (targetHostId: CrossHostEndpointId): Promise<void> => {
    if (targetHostId === currentHostId || workspaceInfo === undefined || busy) return
    // 回到工作区所在主机时不新建跨主机会话，保持当前会话。
    if (targetHostId === workspaceHostId) return
    setBusy(true)
    setErrorMessage(null)
    try {
      const discardBlankSessionId = binding === undefined
        ? (parsedVirtualSession?.sessionId ?? sessionId)
        : undefined
      const created = await switcher.management.createCrossHostSession({
        workspaceHostId: workspaceInfo.workspaceHostId,
        workspaceId: workspaceInfo.workspaceId,
        agentHostId: targetHostId,
        ...(discardBlankSessionId === undefined ? {} : { discardBlankSessionId }),
      })
      upsertCrossHostBinding(created, { blank: true })
      rememberActiveCrossHostSession(created.uiSessionId)
      markAgentMenuReopen(created.uiSessionId)
      await refreshPeerHostNativeSessions(
        switcher.uiContext as Parameters<typeof refreshPeerHostNativeSessions>[0],
        { force: true, ensureSessionId: created.uiSessionId },
      ).catch(() => undefined)
      if (switcher.onNavigateSession !== undefined) switcher.onNavigateSession(created.uiSessionId)
      else openCrossHostSession(switcher.uiContext, created.uiSessionId)
      try { requestPeerHostAggregateRefresh() } catch { /* ignore */ }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return {
    currentHostId,
    currentName,
    color: hostColor(currentOption, currentHostId, currentName),
    remote: currentHostId !== 'local',
    canSwitch,
    busy,
    errorMessage,
    choices,
    select,
  }
}

const LOCAL_HOST_COLOR = '#2563eb'

/**
 * Open a newly created cross-host session via DSH's native `uiWorkspace.openSession`
 * when available (DSH 0.2.1+ / 0.3.0-rc.1 no longer routes via `/sessions/:id` popstate),
 * falling back to URL navigation on legacy DSH hosts.
 */
export function openCrossHostSession(
  uiContext: { get(name: string): unknown } | undefined,
  sessionId: string,
): void {
  const uiWorkspace = readNativeService(uiContext as never, 'uiWorkspace')
  if (
    typeof uiWorkspace === 'object'
    && uiWorkspace !== null
    && typeof (uiWorkspace as { openSession?: unknown }).openSession === 'function'
  ) {
    ;(uiWorkspace as { openSession: (target: string) => void }).openSession(sessionId)
    return
  }
  navigateToDshSession(sessionId)
}

function resolveSessionWorkspaceInfo(
  sessionId: string,
  binding: CrossHostSessionBinding | undefined,
  uiContext: { get(name: string): unknown } | undefined,
  override?: (sessionId: string) => { readonly workspaceHostId: CrossHostEndpointId; readonly workspaceId: string } | undefined,
): { readonly workspaceHostId: CrossHostEndpointId; readonly workspaceId: string } | undefined {
  if (binding !== undefined) {
    return { workspaceHostId: binding.workspaceHostId, workspaceId: binding.workspaceId }
  }
  if (override !== undefined) return override(sessionId)
  const store = readNativeWorkspaceListStore(uiContext as never)
  const snapshot = store?.getSnapshot() as { readonly items?: readonly unknown[] } | undefined
  if (Array.isArray(snapshot?.items)) {
    for (const raw of snapshot.items) {
      if (typeof raw !== 'object' || raw === null) continue
      const item = raw as { readonly workspaceId?: unknown; readonly sessionIds?: unknown }
      if (typeof item.workspaceId !== 'string' || !Array.isArray(item.sessionIds)) continue
      if (item.sessionIds.includes(sessionId)) {
        const parsed = parseVirtualWorkspaceId(item.workspaceId)
        if (parsed !== null && parsed.targetHostId !== null) {
          return { workspaceHostId: parsed.targetHostId, workspaceId: parsed.workspaceId }
        }
        return { workspaceHostId: 'local', workspaceId: item.workspaceId }
      }
    }
  }
  return undefined
}
