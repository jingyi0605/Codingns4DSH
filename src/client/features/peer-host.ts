import { createElement } from 'react'
import type { ReactElement } from 'react'
import type { CodingNsClientFeatureModule, FeaturePanelProps } from './types.js'
import { startPeerHostManagementPanel } from '../peer-host-management-panel.js'
import { createPeerHostManagementApi } from '../peer-host-management-api.js'
import { DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL, readDshPeerHostPrebootShimMode, readDshPeerHostPrebootShimState } from '../../bootstrap/dsh-peer-host-preboot-shim.js'
import type { CodingNsTransportHooks } from '../../shared/contracts/transport.js'
import { dshSettingsNoteStyle, dshThemeColor } from '../theme.js'
import type { AggregateHostResult, HostScope } from '../../shared/contracts/peer-host.js'
import { classifyPeerHostPlane, type CrossHostSessionBinding } from '../../shared/contracts/cross-host-agent.js'
import { createVirtualSessionId, createVirtualWorkspaceId, parseVirtualSessionId, parseVirtualWorkspaceId } from '../../shared/index.js'
import {
  clearRememberedActiveCrossHostSession,
  findCrossHostBindingInPayload,
  getCrossHostBinding,
  getCrossHostBindings,
  getCrossHostBindingsMutationVersion,
  isCrossHostBlankSession,
  isHiddenCrossHostLocalSession,
  isHiddenWorkspaceAnchorSession,
  markCrossHostSessionEngaged,
  readRememberedActiveCrossHostSession,
  rememberActiveCrossHostSession,
  resetCrossHostClientStores,
  restoreCrossHostWorkspaceResponse,
  rewriteCrossHostAgentSessionDirectory,
  rewriteCrossHostWorkspacePayload,
  setCrossHostAgentHosts,
  setCrossHostBindings,
  setCrossHostLocalHiddenResources,
  subscribeCrossHostBindings,
  upsertCrossHostBinding,
} from '../cross-host-bindings-store.js'
import { decodeNativeResponseBytes, isDshNativeRemoteMethod } from '../../host/modules/peer-host/peer-host-native-protocol.js'
import { createPeerHostNativeProjection, type PeerHostNativeProjection } from '../peer-host-native-projection.js'
import { installPeerHostNativeStoreProjection, refreshPeerHostNativeSessions } from '../peer-host-native-store-projection.js'
import { startPeerHostWorkspaceTag } from '../peer-host-workspace-tag.js'
import { startPeerHostWorkspaceTab } from '../peer-host-workspace-tab.js'
import { isPeerHostAggregateRefreshRegistered, registerPeerHostAggregateRefresh, requestPeerHostAggregateRefresh } from '../peer-host-aggregate-refresh.js'
import { resolveCodingNsTranslator, useCodingNsTranslator, type CodingNsLocale } from '../locale.js'
import { publishSessionAdapter } from '../session-adapter-cache.js'
import { startSerialPolling } from '../serial-polling.js'
import { PeerHostRemoteEvents } from '../peer-host-remote-events.js'
import { registerPeerHostReferenceSource } from '../peer-host-reference-source.js'
import { installPeerHostAttachmentIntake } from '../../dsh-capabilities/client/peer-host-attachment-adapter.js'
import { openCrossHostSession, registerCrossHostAgentSwitcher } from '../cross-host-agent-selector.js'

/** 聚合刷新周期；远端资源只影响自身节点，刷新失败不改变本机界面。 */
const PEER_HOST_AGGREGATE_REFRESH_MS = 30_000
/** 有断线节点时缩短复检周期，成功重连后恢复正常频率。 */
const PEER_HOST_RECOVERY_REFRESH_MS = 5_000
/** 新建会话尚未出现在聚合摘要时，临时保留其远端作用域的最长时间。 */
const PEER_HOST_PENDING_SESSION_SCOPE_TTL_MS = 30_000
/** 远端会话流刷新聚合的合并窗口，避免每个文本增量都触发完整摘要读取。 */
const PEER_HOST_SESSION_REFRESH_DEBOUNCE_MS = 200

/** PeerHost Client 模块的边界声明；远端凭据和目标连接始终由 Host 侧持有。 */
export const peerHostFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'peerHost',
    version: '0.1.0',
    enabledByDefault: false,
    dependencies: [],
    runtime: 'client',
    requires: [
      // 页面 Transport 不可包装（shim 未注入或形状未知）时只停用 PeerHost，
      // 不再提示"请刷新"——这属于结构不支持，刷新不会改变结果。
      { capability: 'peer-host.client-preboot-transport', required: false, fallback: 'disable' },
      { capability: 'peer-host.native-navigation', required: false, fallback: 'degrade' },
      { capability: 'peer-host.remote-web-context-fallback', required: false, fallback: 'degrade' },
    ],
    ui: {
      label: 'Manage other DSH Hosts',
      labelKey: 'feature.peerHost.label',
      description: 'Aggregate sessions from multiple Hosts',
      descriptionKey: 'feature.peerHost.description',
      order: 50,
      defaultOpen: false,
    },
  },
  start: (context) => {
    const shim = (globalThis as typeof globalThis & { [DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]?: { activate: (transport?: CodingNsTransportHooks) => string; deactivate: () => string; getMode?: () => string } })[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]
    const projection = createPeerHostNativeProjection()
    const transport = shim === undefined ? undefined : createPeerHostPageTransport(projection, context.services.uiContext, context.services.locale)
    // 官方 ui-reference 在远程 Session 尚未完成本地保留、或目标 Host 版本没有
    // sessionReferenceResolver 时会静默丢弃整组对话候选。PeerHost 已经持有摘要，
    // 让兜底源只在可确认的远程会话/工作区上生效，保证 @ 菜单仍能列出可引用会话。
    const referenceSource = context.services.uiContext?.inject(['inputTriggers', 'sessions'], (scope) => {
      scope.effect(() => {
        // 先挂载不依赖新 Remote 的摘要兜底；若嵌套 Remote 随后就绪，切换到
        // Resolver 感知版本，官方候选成功时不会在菜单中产生重复项。
        let dispose = registerPeerHostReferenceSource(scope, projection, context.services.locale)
        const resolverFiber = scope.inject(['remote.sessionReferenceResolver'], (resolverScope) => {
          dispose()
          dispose = registerPeerHostReferenceSource(resolverScope, projection, context.services.locale)
        })
        return () => {
          dispose()
          void resolverFiber.dispose()
        }
      }, 'codingns4dsh: PeerHost session reference source')
    })
    if (referenceSource !== undefined) context.resources.add(() => referenceSource.dispose())
    const management = createPeerHostManagementApi(context.services.rpc)
    // Agent 执行主机的切换入口在 Agent 下拉的「Agent」分组标题上，这里只提供切换能力。
    context.resources.add(registerCrossHostAgentSwitcher({
      management,
      ...(context.services.uiContext === undefined ? {} : { uiContext: context.services.uiContext }),
      ...(transport === undefined ? {} : {
        onWorkspaceSessionCreated: (created) => transport.rememberCreatedWorkspaceSession(created),
      }),
    }))
    if (shim !== undefined) {
      shim.activate(transport!.hooks)
      context.resources.add(() => {
        const hadActiveEventStream = transport!.hasActiveEventStream()
        transport!.dispose()
        resetCrossHostClientStores()
        shim.deactivate()
        // 资源按逆序释放：此时 Desktop 路由和导航订阅已还原，重新加载本机目录，
        // 避免停用 PeerHost 后仍展示最后一个远端 Host 的全局缓存。
        refreshDshModelCatalog(context.services.uiContext)
        // 如果 `$events` 已经接入聚合流（Web 与 Desktop 皆可能），停用后切回原生流，
        // 避免浏览器停留在已销毁的聚合队列上。
        if (hadActiveEventStream || shim.getMode?.() === 'desktop') reconnectNativeEvents(context.services.uiContext)
      })
      // 原生侧栏在插件 apply 时按引用捕获 `workspaces.list`，只能就地投影这个对象；
      // 没有 shim 就没有原生 Remote 路由，此时不注入，避免出现点不开的远端条目。
      context.resources.add(installPeerHostNativeStoreProjection({
        uiContext: context.services.uiContext,
        projection,
        moveWorkspace: (workspaceId, beforeWorkspaceId) => management.moveWorkspace(workspaceId, beforeWorkspaceId),
        refreshWorkspaceOrder: async () => {
          // 原生侧栏可能在首次聚合完成前就收到远端 Workspace；拖拽入口此时
          // 先补一次聚合和顺序快照，再继续原操作，避免把虚拟 ID误判成未知项。
          const aggregate = await management.aggregate()
          const order = await management.workspaceOrder()
          transport!.setAggregate(aggregate, order.orderedWorkspaceIds)
          return order.orderedWorkspaceIds
        },
      }))
      // Desktop 的 Transport 只有 `{ ownsHost, streamBaseUrl }`，shim 不提供 `rpc`，
      // 因此 DSH 用原生 `createWebConnectionRpc` 建立了 Connection。这里在 Connection
      // 就绪后就地补聚合分流：`rpc.call` 上放行聚合请求，本机流在 Remote 服务的
      // `openRemoteStream` 处原样落回 DSH 自己的实现（含 uplink 与原生 mux）。
      if (shim.getMode?.() === 'desktop') {
        const route = installPeerHostConnectionRouting({
          ...(context.services.uiContext === undefined ? {} : { uiContext: context.services.uiContext }),
          ...(context.services.remote === undefined ? {} : { remote: context.services.remote }),
          hooks: transport!.hooks,
          matchesScope: transport!.matchesScope,
          mergeEvents: transport!.mergeEvents,
          decorateLocalResult: (method, result) => method === 'session/list' ? transport!.decorateLocalSessionList(result) : result,
        })
        if (route !== undefined) context.resources.add(route)
      }
      // uiWorkspace 可能晚于 CodingNS 就绪；跟随服务生命周期订阅真实选择状态。
      // 模块请求、右栏保留资源和后台流都不能代替前台导航。
      const navigation = context.services.uiContext?.inject(['uiWorkspace'], (scope) => {
        scope.effect(() => transport!.watchNavigation(), 'codingns4dsh: PeerHost model catalog navigation')
        scope.effect(() => watchCrossHostActiveSessionPersistence(scope, () => initialCrossHostRestoreDone), 'codingns4dsh: Cross-Host active session persistence')
      })
      if (navigation !== undefined) context.resources.add(() => navigation.dispose())
      // 原生 `$events` 在 Web（`peerHost` 异步等待 `settings.load()` 后才激活 shim）
      // 和 Desktop 路径下都可能早于插件启动；若当前尚未接入聚合流，切换一次客户端
      // 连接代次，让 `$events` 通过聚合入口接收远端审批/提问与状态事件。
      if (!transport!.hasActiveEventStream()) reconnectNativeEvents(context.services.uiContext)
    }
    const panel = startPeerHostManagementPanel({ rpc: context.services.rpc, locale: context.services.locale })
    context.resources.add(() => panel.dispose())
    // 工作区标签：远端工作区不再把 Host 名写进标题文本，改由彩色标签表达归属。
    let latestAggregate: readonly AggregateHostResult[] = []
    const tag = startPeerHostWorkspaceTag({
      locale: context.services.locale,
      onDismissDisconnectedWorkspace: async (virtualWorkspaceId) => {
        const workspace = parseVirtualWorkspaceId(virtualWorkspaceId)
        if (workspace === null || workspace.targetHostId === null) return
        await management.dismissDisconnectedWorkspace(workspace.targetHostId, workspace.workspaceId)
        // 本地立即隐藏已确认移除的缓存，不等待下一次网络复检完成。
        latestAggregate = latestAggregate.map((host) => host.targetHostId === workspace.targetHostId && host.availability !== 'ready'
          ? { ...host, workspaces: host.workspaces.filter((item) => item.workspaceId !== workspace.workspaceId) } : host)
        tag.setAggregate(latestAggregate)
        if (transport?.setAggregate(latestAggregate) === true) await refreshPeerHostNativeSessions(context.services.uiContext)
        await polling.refresh({ afterPending: true })
      },
    })
    context.resources.add(() => tag.dispose())
    // 原生"添加工作区"对话框保持主体不变，只额外挂一个"远程 HOST"标签页。
    const workspaceTab = startPeerHostWorkspaceTab({
      api: management,
      onWorkspaceAdded: () => polling.refresh({ afterPending: true }),
      onWorkspaceRemoved: () => polling.refresh({ afterPending: true }),
      locale: context.services.locale,
    })
    context.resources.add(() => workspaceTab.dispose())
    // 虚拟会话必须进入原生 SessionManager 目录（否则 sessions.retain 解析失败），
    // 因此聚合变化后触发一次原生列表刷新，由页面 Transport 在 session/list 响应里补齐。
    let initialCrossHostRestoreDone = false
    const refresh = async (signal: AbortSignal): Promise<boolean> => {
      const orderReference = projection.workspaceOrder()
      const hadAggregateBefore = projection.hasAggregate()
      const sessionMembershipBefore = sessionMembershipKey(projection.sessions())
      try {
        // 聚合失败（例如某个远端暂时不可达）不能让 Agent 候选主机停在旧数据上，
        // 否则已移除的主机会一直出现在 Agent 下拉里；并行拉取跨 Host 绑定与候选主机，
        // 避免慢远端拖慢页面重载后的跨 Host 会话恢复。
        const bindingsVersionBefore = getCrossHostBindingsMutationVersion()
        let aggregate: Awaited<ReturnType<typeof management.aggregate>> | undefined
        let aggregateError: unknown
        const aggregateTask = management.aggregate(signal).then(
          (value) => { aggregate = value },
          (error: unknown) => { aggregateError = error },
        )
        const crossHostStateTask = (management.listCrossHostState !== undefined
          ? management.listCrossHostState(signal)
          : management.listCrossHostBindings(signal).then((bindings) => ({ bindings }))
        ).catch(() => undefined)
        const agentHostsTask = management.listAgentHosts(signal).catch(() => undefined)

        const [crossHostState, agentHosts] = await Promise.all([crossHostStateTask, agentHostsTask])
        signal.throwIfAborted()
        let crossBindingsChanged = false
        let localHiddenChanged = false
        // Skip overwriting if a local create/delete mutated bindings while this poll was in flight.
        if (crossHostState !== undefined) {
          const stateLocalHostId = 'localHostId' in crossHostState ? crossHostState.localHostId : undefined
          if (getCrossHostBindingsMutationVersion() === bindingsVersionBefore) {
            crossBindingsChanged = setCrossHostBindings(crossHostState.bindings)
            transport?.setCrossHostBindings(crossHostState.bindings, stateLocalHostId)
          }
          if ('localHidden' in crossHostState && crossHostState.localHidden !== undefined) {
            localHiddenChanged = setCrossHostLocalHiddenResources(crossHostState.localHidden)
          }
        }
        if (agentHosts !== undefined) {
          setCrossHostAgentHosts(agentHosts)
        }
        // Hydrate DSH's native SessionManager immediately once cross-host bindings arrive,
        // without waiting on potentially slow/offline peers in `aggregateTask`.
        const rememberedToRestore = !initialCrossHostRestoreDone && crossHostState !== undefined
          ? resolveRememberedCrossHostRestoreTarget(crossHostState.bindings)
          : undefined
        if (crossBindingsChanged || localHiddenChanged || rememberedToRestore !== undefined) {
          await refreshPeerHostNativeSessions(
            context.services.uiContext,
            {
              force: true,
              ...(rememberedToRestore === undefined ? {} : { ensureSessionId: rememberedToRestore }),
            },
          )
        }
        if (!initialCrossHostRestoreDone && crossHostState !== undefined) {
          initialCrossHostRestoreDone = true
          if (rememberedToRestore !== undefined) {
            maybeRestoreCrossHostSelection(context.services.uiContext, rememberedToRestore)
          } else {
            clearRememberedActiveCrossHostSession()
          }
        }
        await aggregateTask
        if (aggregate === undefined) {
          signal.throwIfAborted()
          throw aggregateError
        }
        // Host 端先完成 aggregate 再 hydrate 顺序；按同一顺序读取可避免拿到空的初始 order，
        // 同时保持 aggregate 的旧返回形状，旧 Host 不支持该 RPC 时仍回退为追加远端项。
        let orderedWorkspaceIds: readonly string[] | undefined
        try {
          orderedWorkspaceIds = (await management.workspaceOrder(signal)).orderedWorkspaceIds
        } catch {
          orderedWorkspaceIds = undefined
        }
        // 串行刷新合并并发请求；停用或超时后，不允许迟到响应重新写入原生列表。
        signal.throwIfAborted()
        // 聚合读取期间如果用户完成了一次拖拽，保留本地刚确认的顺序；本轮只更新
        // 工作区内容，下一轮再从 Host 读取顺序，避免旧的 order 响应覆盖拖拽结果。
        const refreshedOrder = projection.workspaceOrder() === orderReference ? orderedWorkspaceIds : undefined
        latestAggregate = aggregate
        tag.setAggregate(aggregate)
        const projectionChanged = transport === undefined
          ? projection.setAggregate(aggregate, refreshedOrder)
          : transport.setAggregate(aggregate, refreshedOrder)
        // 运行态、标题和更新时间都由事件流增量承载；只有远端会话成员集合增删时
        // 才需要让原生 SessionManager 再取一次完整 session/list，避免流事件放大成风暴。
        const remoteSessionMembershipChanged = projectionChanged && sessionMembershipBefore !== sessionMembershipKey(projection.sessions())
        const firstAggregateCompletedForRemoteBindings = !hadAggregateBefore
          && projection.hasAggregate()
          && getCrossHostBindings().some((binding) => binding.workspaceHostId !== 'local')
        if (remoteSessionMembershipChanged || firstAggregateCompletedForRemoteBindings) {
          await refreshPeerHostNativeSessions(context.services.uiContext)
        }
        return true
      } catch {
        // 单个 Host 的摘要失败由聚合层降级，不阻断本机原生工作区与会话。
        return false
      }
    }
    // 首次聚合后台执行，慢远端不能挡住后续模块启动；隐藏页面暂停自动刷新。
    const polling = startSerialPolling(refresh, PEER_HOST_AGGREGATE_REFRESH_MS, {
      // 即使断线缓存被手动隐藏，也继续检查 Host；隐藏页仍暂停轮询。
      getIntervalMs: () => latestAggregate.some((host) => host.targetHostId !== null && host.availability !== 'ready')
        ? PEER_HOST_RECOVERY_REFRESH_MS : PEER_HOST_AGGREGATE_REFRESH_MS,
    })
    context.resources.add(() => polling.dispose())
    const online = (): void => { void polling.refresh({ afterPending: true }) }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', online)
      context.resources.add(() => window.removeEventListener('online', online))
    }
    // 归档入口等原生操作完成后可以立刻请求刷新，而不必等待下一个周期。
    context.resources.add(registerPeerHostAggregateRefresh(() => polling.refresh({ afterPending: true })))
  },
  settingsPanel: PeerHostPanel,
}

/** 将 DSH preboot shim 绑定到当前页面的 Host RPC；不调用 Connection.rpc，避免递归。 */
export function createPeerHostPageTransport(
  projection: PeerHostNativeProjection = createPeerHostNativeProjection(),
  uiContext?: { get(name: string): unknown },
  locale?: CodingNsLocale,
): {
  readonly hooks: CodingNsTransportHooks
  readonly matchesScope: (value: unknown, method?: string) => boolean
  readonly setAggregate: (aggregate: readonly AggregateHostResult[], orderedWorkspaceIds?: readonly string[]) => boolean
  /** Update active N-to-M cross-host session bindings for dual-plane routing. */
  readonly setCrossHostBindings: (bindings: readonly CrossHostSessionBinding[], localHostId?: string) => void
  /** Register a newly created remote workspace session before navigation opens `session/follow`. */
  readonly rememberCreatedWorkspaceSession: (input: { readonly workspaceHostId: string; readonly workspaceId: string; readonly uiSessionId: string }) => void
  /** Merge projected, cross-host, and pending created remote sessions into a local `session/list` response. */
  readonly decorateLocalSessionList: (result: unknown) => unknown
  /** 跟随原生前台选择刷新 Host 模型目录；返回导航订阅的清理函数。 */
  readonly watchNavigation: () => () => void
  readonly mergeEvents: (local: (signal: AbortSignal) => AsyncIterable<unknown>, signal?: AbortSignal) => AsyncIterable<unknown>
  readonly hasActiveEventStream: () => boolean
  readonly dispose: () => void
} {
  const t = resolveCodingNsTranslator(locale)
  const originalGlobalFetch = globalThis.fetch
  const fetchImpl = typeof originalGlobalFetch === 'function' ? originalGlobalFetch.bind(globalThis) : undefined
  const scopes = new Map<string, HostScope>()
  const remoteHostScopes = new Map<string, HostScope>()
  const crossHostByUiSession = new Map<string, CrossHostSessionBinding>()
  let knownLocalHostId: string | undefined
  const resolveLocalHostId = (): string => projection.localHostId() ?? knownLocalHostId ?? 'local-host'
  const ensureRemoteHostScope = (hostId: string, localHost: string): void => {
    const existing = remoteHostScopes.get(hostId)
    if (existing !== undefined && existing.hostId === localHost) return
    if (existing !== undefined && localHost === 'local-host') return
    remoteHostScopes.set(hostId, {
      hostId: localHost,
      targetHostId: hostId,
      workspaceId: existing?.workspaceId ?? '__aggregate__',
      sessionId: null,
      scopeGeneration: existing?.scopeGeneration ?? 0,
    })
  }
  const syncCrossHostBindingsMap = (bindings: readonly CrossHostSessionBinding[], refreshCatalog = true, localHostId?: string): void => {
    if (typeof localHostId === 'string' && localHostId.trim() !== '') knownLocalHostId = localHostId.trim()
    crossHostByUiSession.clear()
    const localHost = resolveLocalHostId()
    if (localHost !== 'local-host') {
      for (const [hostId, existing] of remoteHostScopes) {
        if (existing.hostId === 'local-host') {
          remoteHostScopes.set(hostId, { ...existing, hostId: localHost })
        }
      }
    }
    for (const binding of bindings) {
      crossHostByUiSession.set(binding.uiSessionId, binding)
      if (binding.workspaceHostId !== 'local') {
        ensureRemoteHostScope(binding.workspaceHostId, localHost)
      }
      if (binding.agentHostId !== 'local') {
        ensureRemoteHostScope(binding.agentHostId, localHost)
        scopes.set(binding.uiSessionId, {
          hostId: localHost,
          targetHostId: binding.agentHostId,
          workspaceId: binding.agentScratchWorkspaceId || '__cross_host__',
          sessionId: binding.agentSessionId,
          scopeGeneration: 0,
        })
      }
    }
    if (refreshCatalog) refreshModelCatalogForScope(navigationScope(), true)
  }
  const lookupCrossHostBinding = (uiSessionId: string): CrossHostSessionBinding | undefined =>
    crossHostByUiSession.get(uiSessionId)
  const buildWorkspaceScopeForBinding = (binding: CrossHostSessionBinding): HostScope | undefined => {
    if (binding.workspaceHostId === 'local') return undefined
    if (!remoteHostScopes.has(binding.workspaceHostId)) return undefined
    return {
      hostId: resolveLocalHostId(),
      targetHostId: binding.workspaceHostId,
      workspaceId: binding.workspaceId,
      sessionId: binding.workspaceAnchorSessionId,
      scopeGeneration: 0,
    }
  }
  const unsubscribeCrossHostStore = subscribeCrossHostBindings(() => {
    syncCrossHostBindingsMap(getCrossHostBindings(), true)
  })
  syncCrossHostBindingsMap(getCrossHostBindings(), false)
  const restoreAttachmentIntake = installPeerHostAttachmentIntake(uiContext, t('peerHost.attachmentFolderUnsupported'))
  // DSH 的模型目录是 Host generation 级缓存；PeerHost 工作区切换不会触发 DSH
  // 自己的 connection/reset，因此仅按前台导航的 Host 变化使目录失效。
  let activeModelCatalogScopeKey: string | undefined
  const modelCatalogScopeKey = (scope: HostScope | undefined): string | undefined => {
    if (scope?.targetHostId === null || scope?.targetHostId === undefined) return undefined
    return scope.targetHostId
  }
  const refreshModelCatalogForScope = (scope: HostScope | undefined, retryOnError = false): void => {
    const nextKey = modelCatalogScopeKey(scope)
    if (nextKey === activeModelCatalogScopeKey) {
      if (retryOnError && nextKey !== undefined && isDshModelCatalogInError(uiContext)) {
        refreshDshModelCatalog(uiContext)
      }
      return
    }
    activeModelCatalogScopeKey = nextKey
    refreshDshModelCatalog(uiContext)
  }
  let aggregateRefreshTimer: ReturnType<typeof setTimeout> | undefined
  let aggregateRefreshInFlight: Promise<void> | undefined
  let aggregateRefreshQueued = false
  let aggregateRefreshLastStartedAt: number | undefined
  const scheduleAggregateRefresh = (): void => {
    if (!isPeerHostAggregateRefreshRegistered()) return
    aggregateRefreshQueued = true
    if (aggregateRefreshTimer !== undefined || aggregateRefreshInFlight !== undefined) return
    const elapsed = aggregateRefreshLastStartedAt === undefined ? 0 : Date.now() - aggregateRefreshLastStartedAt
    const delay = Math.max(0, PEER_HOST_SESSION_REFRESH_DEBOUNCE_MS - elapsed)
    aggregateRefreshTimer = setTimeout(() => {
      aggregateRefreshTimer = undefined
      if (!aggregateRefreshQueued) return
      aggregateRefreshQueued = false
      if (!isPeerHostAggregateRefreshRegistered()) return
      aggregateRefreshLastStartedAt = Date.now()
      let result: void | Promise<void>
      try {
        result = requestPeerHostAggregateRefresh()
      } catch {
        result = undefined
      }
      if (result === undefined) {
        if (aggregateRefreshQueued) scheduleAggregateRefresh()
        return
      }
      aggregateRefreshInFlight = Promise.resolve(result).catch(() => undefined).finally(() => {
        aggregateRefreshInFlight = undefined
        if (aggregateRefreshQueued) scheduleAggregateRefresh()
      })
    }, delay)
  }
  const request = async (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> => {
    if (fetchImpl === undefined) throw new Error('当前页面没有 fetch')
    const body = JSON.stringify({ type: 'client-request', rpcId: createRequestId(), method: endpoint, payload })
    const paths = [`${channel.replace(/\/$/u, '')}/${endpoint.replace(/^\//u, '')}`, `/api${channel.replace(/\/$/u, '')}/${endpoint.replace(/^\//u, '')}`]
    let response: Response | undefined
    for (const path of paths) {
      response = await fetchImpl(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body, ...(signal === undefined ? {} : { signal }) })
      if (response.status !== 404 && response.status !== 405) break
    }
    if (response === undefined || !response.ok) throw new Error(`transport failure: HTTP ${response?.status ?? 500}`)
    const envelope = await readPageRpcResponse(response)
    return envelope.result
  }
  const codingNsCall = async (endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> => {
    const result = asRecord(await request('/codingns', endpoint, payload, signal))
    if (result?.ok === true) return result.value
    const error = asRecord(result?.error)
    const failure = new Error(typeof error?.message === 'string' ? error.message : `DSH More Agents RPC 失败: ${endpoint}`)
    // 保留稳定错误码，让 DSH 的 Remote 失败装上原始 code 而不是退化成 carrierFailure。
    if (typeof error?.code === 'string') (failure as Error & { code?: string }).code = error.code
    throw failure
  }
  const scopeForSessionExport = (url: URL): HostScope | undefined => {
    const virtualSessionId = url.searchParams.get('sessionId')
    if (virtualSessionId === null) return undefined
    const parsed = parseVirtualSessionId(virtualSessionId)
    if (parsed === null) return undefined
    const scope = scopes.get(virtualSessionId)
    return scope?.targetHostId === parsed.hostId ? scope : undefined
  }
  const scopeForFileUpload = (url: URL): { readonly virtualSessionId: string; readonly scope: HostScope } | undefined => {
    const virtualSessionId = url.searchParams.get('sessionId')
    if (virtualSessionId === null) return undefined
    const parsed = parseVirtualSessionId(virtualSessionId)
    if (parsed === null) return undefined
    const scope = scopes.get(virtualSessionId)
    return scope?.targetHostId === parsed.hostId && scope.sessionId === parsed.sessionId
      ? { virtualSessionId, scope }
      : undefined
  }
  const sessionExportPath = (url: URL, scope: HostScope): string => {
    const parsed = parseVirtualSessionId(url.searchParams.get('sessionId') ?? '')
    if (parsed === null || scope.targetHostId !== parsed.hostId) throw new Error('远程 Session 导出作用域不匹配')
    const rewritten = new URL(url.href)
    rewritten.searchParams.set('sessionId', parsed.sessionId)
    return rewritten.pathname + rewritten.search
  }
  const readFetchUrl = (input: RequestInfo | URL): URL => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return new URL(raw, typeof document === 'undefined' ? 'http://codingns.invalid' : document.baseURI)
  }
  const remoteFileUploadFetch = async (
    url: URL,
    request: Request | undefined,
    init: RequestInit | undefined,
    virtualSessionId: string,
    scope: HostScope,
  ): Promise<Response> => {
    const signal = init?.signal ?? request?.signal
    signal?.throwIfAborted()
    // DSH 的 Blob/ReadableStream 上传使用这个原始 HTTP 入口。PeerHost 不能把
    // 原始字节交给通用 HTTP 代理，因此在页面边界一次性编码后复用白名单 Remote。
    // 以原 Request 作为基底合并 init，避免 DSH 传入 Request 后只覆盖 headers
    // 时丢掉原始 Blob/ReadableStream body。
    const bodyRequest = new Request(request ?? url.href, init)
    const bytes = new Uint8Array(await bodyRequest.arrayBuffer())
    const name = url.searchParams.get('name')
    const payload = {
      args: {
        // 保留虚拟 ID 到 Host 边界，由 rewriteNativeRequestIds 统一还原真实 SessionId。
        agentId: virtualSessionId,
        request: {
          data: encodeUploadBytesBase64(bytes),
          ...(name === null ? {} : { name }),
        },
      },
    }
    try {
      const value = decodeNativeResponseBytes(await codingNsCall('peerHost/native', {
        method: 'fileUploads/upload',
        payload,
        scope,
      }, signal))
      return jsonResponse({ ok: true, value })
    } catch (error) {
      signal?.throwIfAborted()
      const code = (error as { code?: unknown }).code
      return jsonResponse({
        ok: false,
        error: {
          code: typeof code === 'string' ? code : 'gateway/internal',
          message: error instanceof Error ? error.message : String(error),
          details: {},
        },
      })
    }
  }
  const remoteSessionExportFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (fetchImpl === undefined) throw new Error('当前页面没有 fetch')
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    const url = readFetchUrl(input)
    if (url.pathname === '/api/session/uploadFileBinary' && method === 'POST') {
      const parsed = parseVirtualSessionId(url.searchParams.get('sessionId') ?? '')
      const uploadScope = scopeForFileUpload(url)
      if (uploadScope !== undefined && uploadScope.scope.targetHostId !== null) {
        return remoteFileUploadFetch(url, request, init, uploadScope.virtualSessionId, uploadScope.scope)
      }
      // 虚拟 Session 不能静默交给本机上传服务；真实本机会话和普通请求仍保持
      // 原有 fetch 行为，未完成聚合时返回明确的作用域错误。
      if (parsed !== null) return jsonResponse({
        ok: false,
        error: { code: 'PEER_HOST_SCOPE_MISMATCH', message: t('peerHost.sessionUnavailable'), details: {} },
      }, 409)
    }
    if (url.pathname !== '/api/session.export' || (method !== 'GET' && method !== 'HEAD')) return fetchImpl(input, init)
    const scope = scopeForSessionExport(url)
    if (scope === undefined || scope.targetHostId === null) return fetchImpl(input, init)
    const headers = init?.headers === undefined && request === undefined
      ? undefined
      : Object.fromEntries(new Headers(init?.headers ?? request?.headers).entries())
    const response = asRecord(await codingNsCall('peerHost/request', {
      peerHostId: scope.targetHostId,
      scope,
      path: sessionExportPath(url, scope),
      method,
      ...(headers === undefined ? {} : { headers }),
    }, init?.signal ?? request?.signal))
    const status = typeof response?.status === 'number' ? response.status : 502
    const responseHeaders = new Headers(Array.isArray(response?.headers) ? response.headers as [string, string][] : undefined)
    // DSH 导出控制器会读取 HEAD 的正文来补充失败原因。浏览器原生 HEAD
    // 响应不会暴露正文，但这里是页面内合成的 Response，保留代理返回的
    // 文本错误可以把目标 Host 的真实鉴权原因传回 UI；成功 HEAD 仍为空正文。
    const body = typeof response?.bodyBase64 === 'string'
      ? decodeBase64(response.bodyBase64)
      : typeof response?.body === 'string' ? response.body : ''
    return new Response(body, { status, headers: responseHeaders })
  }
  const restoreGlobalFetch = installSessionExportFetchPatch(originalGlobalFetch, remoteSessionExportFetch)
  const restoreAnchorClick = installSessionExportAnchorPatch(remoteSessionExportFetch, scopeForSessionExport)
  const findScope = (value: unknown): HostScope | undefined => {
    if (typeof value === 'string') {
      const session = scopes.get(value)
      if (session !== undefined) return session
      const workspace = scopes.get(value)
      if (workspace !== undefined) return workspace
      return undefined
    }
    if (Array.isArray(value)) {
      for (const item of value) { const found = findScope(item); if (found !== undefined) return found }
      return undefined
    }
    const object = asRecord(value)
    if (object === null) return undefined
    for (const item of Object.values(object)) { const found = findScope(item); if (found !== undefined) return found }
    return undefined
  }
  /**
   * Recover an Agent-plane scope directly from a virtual session ID.
   *
   * On a browser reload the native navigation store can restore a virtual
   * session before the first PeerHost aggregate has populated `scopes`. CLI
   * catalog/model requests still carry the authoritative Host ID in that
   * virtual session, so they can be routed safely without waiting for the
   * aggregate poll.
   */
  const virtualAgentScope = (value: unknown): HostScope | undefined => {
    const visit = (item: unknown, key = ''): string | undefined => {
      if (typeof item === 'string') {
        if (key !== 'sessionId' && key !== 'parentSessionId' && key !== 'childSessionId' && key !== 'agentId') return undefined
        return parseVirtualSessionId(item) === null ? undefined : item
      }
      if (Array.isArray(item)) {
        for (const child of item) {
          const found = visit(child, key)
          if (found !== undefined) return found
        }
        return undefined
      }
      const record = asRecord(item)
      if (record === null) return undefined
      for (const [childKey, child] of Object.entries(record)) {
        const found = visit(child, childKey)
        if (found !== undefined) return found
      }
      return undefined
    }
    const virtualSessionId = visit(value)
    if (virtualSessionId === undefined) return undefined
    const parsed = parseVirtualSessionId(virtualSessionId)
    if (parsed === null) return undefined
    return {
      hostId: resolveLocalHostId(),
      targetHostId: parsed.hostId,
      workspaceId: '__aggregate__',
      sessionId: parsed.sessionId,
      scopeGeneration: 0,
    }
  }
  const sessionCreateWorkspaceId = (value: unknown): string | undefined => {
    const input = asRecord(value)
    const request = asRecord(asRecord(input?.args)?.request ?? input?.request ?? input?.args ?? input)
    return typeof request?.workspaceId === 'string' && request.workspaceId.trim() !== ''
      ? request.workspaceId
      : undefined
  }
  const scopeForNativeRequest = (method: string, value: unknown): HostScope | undefined => {
    // 问题答案是任意用户内容，只能由正式 agentId 决定目标，不能扫描答案里的字符串。
    if (isUserQuestionsMethod(method)) return findScope(questionAgentId(value))
    // 反馈只能由 request.sessionId 决定归属，消息 ID、反馈文字和版本号都不是路由身份。
    if (method.startsWith('messageFeedback/') || method === 'sessionFeedback/record') {
      const input = asRecord(value)
      const request = asRecord(asRecord(input?.args)?.request ?? input?.request)
      return findScope(request?.sessionId)
    }
    // session/create targets the workspace's host; a cross-host blank sessionId candidate
    // under a local workspace must not hijack local session creation to a PeerHost.
    if (method === 'session/create') {
      const workspaceId = sessionCreateWorkspaceId(value)
      if (workspaceId !== undefined) {
        return parseVirtualWorkspaceId(workspaceId) === null ? undefined : findScope(workspaceId)
      }
    }
    const direct = findScope(value)
    if (direct !== undefined) return direct
    return (method === 'session/modelCatalog' || method === 'models/catalog') && !containsResourceId(value)
      ? navigationScope()
      : undefined
  }
  const scopeForPluginRequest = (endpoint: string, value: unknown): HostScope | undefined => {
    // Agent installation is scoped to the settings Host, never foreground navigation.
    if (endpoint.startsWith('cli/management/')) return undefined
    // 设置页明确选择本机时，不能让无会话的目录查询跟随前台远端工作区。
    if ((endpoint === 'cli/catalog' || endpoint === 'cli/models' || endpoint === 'cli/catalog/refresh')
      && asRecord(value)?.catalogHostId === 'local') return undefined
    if (endpoint.startsWith('fileManagement/')) {
      // 文件内容与路径均不参与路由；显式资源必须属于同一台 Host 的同一工作区。
      const input = asRecord(value)
      const workspace = findScope(input?.workspaceId)
      const session = findScope(input?.sessionId)
      if (hasVirtualResourceScope(value)) {
        if (typeof input?.workspaceId === 'string' && workspace === undefined) return undefined
        if (typeof input?.sessionId === 'string' && session === undefined) return undefined
        if (workspace !== undefined && session !== undefined
          && (workspace.targetHostId !== session.targetHostId || workspace.workspaceId !== session.workspaceId)) return undefined
      }
      return workspace ?? session
    }
    // 调试只按顶层资源选择 Host，配置正文里的字符串不能影响路由。
    if (isDebugPluginEndpoint(endpoint)) {
      const input = asRecord(value)
      return findScope(input?.workspaceId) ?? findScope(input?.sessionId)
    }
    const direct = findScope(value)
    if (direct !== undefined) return direct
    const virtual = virtualAgentScope(value)
    if (virtual !== undefined) return virtual
    // 显式指定本机 Session 的目录请求保持本机；无资源 ID 的工具栏目录和
    // 环境订阅概览跟随前台导航，不能被其他会话的 CLI 请求带到错误 Host。
    const followsNavigation = endpoint === 'cli/catalog'
      || endpoint === 'cli/models'
      || endpoint === 'cli/subscription/overview'
    // The environment overview is issued by the foreground SessionPanel. Its
    // DOM session marker can be an ordinary native ID even when the selected
    // PeerHost session is represented by a virtual ID in navigation state, so
    // let this request use the same navigation fallback as the empty query.
    if (!followsNavigation || (containsResourceId(value) && endpoint !== 'cli/subscription/overview')) return undefined
    return navigationScope()
  }
  const navigationScope = (): HostScope | undefined => {
    const selection = readNativeNavigationStore(uiContext)?.getSnapshot()
    // 空选择和本机选择都是明确的本机状态；Desktop/PWA 的根地址不表达导航，
    // 也不能让旧 URL 覆盖当前会话。新远端会话的 ID 由 pending 作用域补齐。
    if (selection !== undefined) {
      // Cross-host sessions always resolve catalog/model host from Agent Host A, not Workspace Host W.
      const selected = asRecord(selection)
      const selectedSessionId = typeof selected?.sessionId === 'string'
        ? selected.sessionId
        : typeof asRecord(selected?.subagentAddress)?.parentSessionId === 'string'
          ? String(asRecord(selected?.subagentAddress)?.parentSessionId)
          : undefined
      if (selectedSessionId !== undefined) {
        const crossHost = lookupCrossHostBinding(selectedSessionId)
        if (crossHost !== undefined) {
          return crossHost.agentHostId === 'local' ? undefined : remoteHostScopes.get(crossHost.agentHostId)
        }
      }
      const direct = findScope(selection)
      if (direct !== undefined) return direct
      // 目录属于 Host，不依赖会话是否已进入聚合。pending 到期或摘要暂时缺行时，
      // 虚拟 ID 仍明确携带目标 Host，不能把远端目录静默换成本机目录。
      const sessionId = selected?.sessionId ?? asRecord(selected?.subagentAddress)?.parentSessionId
      const session = typeof sessionId === 'string' ? parseVirtualSessionId(sessionId) : null
      const workspace = typeof selected?.workspaceId === 'string' ? parseVirtualWorkspaceId(selected.workspaceId) : null
      const hostId = session?.hostId ?? workspace?.targetHostId
      return hostId === null || hostId === undefined ? undefined : remoteHostScopes.get(hostId)
    }
    // 没有原生导航服务的旧宿主只依据显式工作区 URL；从不猜最近请求属于谁。
    return currentLocationWorkspaceScope()
  }
  const currentLocationWorkspaceScope = (): HostScope | undefined => {
    if (typeof window === 'undefined') return undefined
    const match = window.location.pathname.match(/\/workspaces\/([^/]+)/u)
    if (match?.[1] === undefined) return undefined
    let workspaceId: string
    try { workspaceId = decodeURIComponent(match[1]) } catch { return undefined }
    const parsed = parseVirtualWorkspaceId(workspaceId)
    if (parsed === null || parsed.targetHostId === null) return undefined
    return findScope(parsed.virtualWorkspaceId)
  }
  const containsResourceId = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(containsResourceId)
    const record = asRecord(value)
    if (record === null) return false
    for (const [key, child] of Object.entries(record)) {
      if ((key === 'workspaceId' || key === 'sessionId' || key === 'parentSessionId') && typeof child === 'string' && child !== '') return true
      if (containsResourceId(child)) return true
    }
    return false
  }
  /** 判断请求中是否仍携带虚拟资源 ID；作用域丢失时不能把它交给本机 Gateway。 */
  const containsVirtualResourceId = (value: unknown): boolean => {
    if (typeof value === 'string') return parseVirtualSessionId(value) !== null || parseVirtualWorkspaceId(value) !== null
    if (Array.isArray(value)) return value.some(containsVirtualResourceId)
    const record = asRecord(value)
    return record !== null && Object.values(record).some(containsVirtualResourceId)
  }
  const hasUnresolvedVirtualNativeScope = (method: string, value: unknown): boolean => {
    // 问题答案正文允许引用任意会话 ID；唯一的路由身份是 agentId，不能扫描正文。
    if (isUserQuestionsMethod(method)) return false
    // 反馈只能由 request.sessionId 决定归属，消息 ID、反馈文字和版本号都不是路由身份。
    if (method.startsWith('messageFeedback/') || method === 'sessionFeedback/record') {
      const input = asRecord(value)
      const request = asRecord(asRecord(input?.args)?.request ?? input?.request)
      return typeof request?.sessionId === 'string' && parseVirtualSessionId(request.sessionId) !== null
    }
    if (method === 'session/create') {
      const workspaceId = sessionCreateWorkspaceId(value)
      if (workspaceId !== undefined) return parseVirtualWorkspaceId(workspaceId) !== null
    }
    return containsVirtualResourceId(value)
  }
  const rewriteCliPayload = (value: unknown, scope: HostScope, key = ''): unknown => {
    if (typeof value === 'string') {
      const parsed = parseVirtualSessionId(value)
      const isSessionField = key === 'sessionId' || key === 'parentSessionId' || key === 'childSessionId'
      return isSessionField && parsed !== null && parsed.hostId === (scope.targetHostId ?? scope.hostId) ? parsed.sessionId : value
    }
    if (Array.isArray(value)) return value.map((item) => rewriteCliPayload(item, scope, key))
    const record = asRecord(value)
    if (record === null) return value
    return Object.fromEntries(Object.entries(record).map(([childKey, child]) => [childKey, rewriteCliPayload(child, scope, childKey)]))
  }
  const remotePluginRpc = async (scope: HostScope, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> => {
    if (scope.targetHostId === null) throw new Error('PeerHost 插件请求缺少目标 Host')
    const response = asRecord(await codingNsCall('peerHost/request', {
      peerHostId: scope.targetHostId,
      scope,
      path: `/api/codingns/${endpoint}`,
      method: 'POST',
      body: JSON.stringify({ rpcId: createRequestId(), method: endpoint, payload: endpoint.startsWith('git/')
        ? { ...asRecord(payload), workspaceId: scope.workspaceId }
        : endpoint.startsWith('cli/') ? rewriteCliPayload(payload, scope) : rewritePluginResourcePayload(payload, scope) }),
    }, signal))
    const status = typeof response?.status === 'number' ? response.status : 500
    const body = typeof response?.body === 'string' ? response.body : ''
    if (status < 200 || status >= 300) {
      // Host 代理已经生成脱敏的稳定错误，不能再用裸 HTTP 状态掩盖认证原因。
      let error: Record<string, unknown> | null = null
      try { error = asRecord(asRecord(JSON.parse(body))?.error) } catch { /* 非 JSON 响应继续使用状态码兜底。 */ }
      if (typeof error?.code === 'string' && typeof error.message === 'string') {
        return { ok: false, error: { code: error.code, message: error.message } }
      }
      throw new Error(`远端 Host 插件 RPC 失败: HTTP ${status}`)
    }
    try {
      const envelope = asRecord(JSON.parse(body))
      // Git 面板及缓存继续持有虚拟 ID，真实 ID 只出现在目标 Host 的请求中。
      return endpoint.startsWith('git/')
        ? projectGitWorkspaceIds(envelope?.result, scope.workspaceId, createVirtualWorkspaceId(scope.targetHostId, scope.workspaceId))
        : envelope?.result
    } catch {
      throw new Error('远端 Host 插件 RPC 响应不是 JSON')
    }
  }
  const mergeRemoteAdapterMap = async (localResult: unknown, signal?: AbortSignal): Promise<unknown> => {
    const localEnvelope = asRecord(localResult)
    if (localEnvelope?.ok !== true || !Array.isArray(localEnvelope.value)) return localResult
    const rows = [...localEnvelope.value]
    for (const [targetHostId, scope] of remoteHostScopes) {
      try {
        const remoteEnvelope = asRecord(await remotePluginRpc(scope, 'cli/session/adapter-map', {}, signal))
        if (remoteEnvelope?.ok !== true || !Array.isArray(remoteEnvelope.value)) continue
        for (const raw of remoteEnvelope.value) {
          const row = asRecord(raw)
          const sessionId = typeof row?.sessionId === 'string' ? row.sessionId : ''
          const adapterId = typeof row?.adapterId === 'string' ? row.adapterId : ''
          if (sessionId !== '' && adapterId !== '') rows.push({ sessionId: createVirtualSessionId(targetHostId, sessionId), adapterId })
        }
      } catch {
        // 旧版目标 Host 没有 CLI 映射时保留本机结果，远端会话仍可打开。
      }
    }
    return { ...localEnvelope, value: rows }
  }
  const mergeRemoteArchiveTimestamps = async (localResult: unknown, signal?: AbortSignal): Promise<unknown> => {
    const localEnvelope = asRecord(localResult)
    const localValue = localEnvelope?.ok === true ? asRecord(localEnvelope.value) : null
    if (localEnvelope === null || localValue === null) return localResult
    const merged: Record<string, number> = {}
    for (const [sessionId, ts] of Object.entries(localValue)) {
      if (sessionId.trim() !== '' && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        merged[sessionId.trim()] = Math.trunc(ts)
      }
    }
    for (const [targetHostId, scope] of remoteHostScopes) {
      try {
        const remoteEnvelope = asRecord(await remotePluginRpc(scope, 'archiveTimestamps/list', {}, signal))
        const remoteValue = remoteEnvelope?.ok === true ? asRecord(remoteEnvelope.value) : null
        if (remoteValue === null) continue
        for (const [sessionId, ts] of Object.entries(remoteValue)) {
          if (sessionId.trim() !== '' && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
            merged[createVirtualSessionId(targetHostId, sessionId.trim())] = Math.trunc(ts)
          }
        }
      } catch {
        // 旧版目标 Host 没有归档时间端点时保留本机结果，不影响远端会话展示。
      }
    }
    return { ...localEnvelope, value: merged }
  }
  const openRemoteStream = (method: string, payload: unknown, scope: HostScope, signal?: AbortSignal): AsyncIterable<unknown> => (async function* () {
    const opened = asRecord(await codingNsCall('peerHost/nativeStream', { method, payload, scope }, signal))
    const streamId = typeof opened?.streamId === 'string' ? opened.streamId : ''
    if (streamId === '') throw new Error('PeerHost 原生 Remote 未返回 streamId')
    try {
      while (!(signal?.aborted ?? false)) {
        const next = asRecord(await codingNsCall('peerHost/nativeStreamNext', { streamId, scope, waitMs: 20_000 }, signal))
        if (next?.keepalive === true) continue
        if (next?.done === true) return
        yield decodeNativeResponseBytes(next?.value)
      }
      signal?.throwIfAborted()
    } finally {
      await codingNsCall('peerHost/nativeStreamClose', { streamId, scope }, AbortSignal.timeout(5_000)).catch(() => undefined)
    }
  })()
  // DSH 自己会在每个 Connection 代次完成时刷新一次真实 session/list；PeerHost
  // 只需在首次事件流握手成功后补一次虚拟会话基线，后续增量由事件流和聚合变化驱动。
  let nativeSessionPrepared = false
  const events = new PeerHostRemoteEvents({
    open: (scope, signal) => openRemoteStream('$events', { args: {} }, scope, signal),
    reply: (scope, payload, signal) => codingNsCall('peerHost/native', { method: '$events/result', payload, scope }, signal),
    accepts: (agentId, scope) => scopes.get(agentId)?.targetHostId === scope.targetHostId,
    resolveAccepted: async (agentId, scope, signal) => {
      if (scopes.get(agentId)?.targetHostId === scope.targetHostId) return true
      if (!isPeerHostAggregateRefreshRegistered()) return false
      try {
        const refreshTask = Promise.resolve(requestPeerHostAggregateRefresh())
        await waitForPromiseOrSignal(refreshTask, AbortSignal.any([signal, AbortSignal.timeout(5_000)]))
      } catch {
        // 刷新失败或超时时按当前作用域判定，避免卡住远端事件流。
      }
      if (signal.aborted) return false
      return scopes.get(agentId)?.targetHostId === scope.targetHostId
    },
    onSessionStatus: (sessionId, running) => {
      // 状态帧本身会进入 DSH 原生事件总线；这里仅保留投影覆盖，避免每个
      // true/false 边沿都再发起一次完整 session/list。成员增删仍由聚合刷新负责。
      projection.setSessionRunning(sessionId, running)
    },
    prepare: async () => {
      if (nativeSessionPrepared) return
      nativeSessionPrepared = true
      await refreshPeerHostNativeSessions(uiContext as Parameters<typeof refreshPeerHostNativeSessions>[0])
    },
  })
  /**
   * 记录刚在远端新建的会话作用域。
   *
   * 新会话要等下一轮聚合刷新才会进入投影，但 DSH 在 `session/create` 返回后立刻
   * 用同一个虚拟会话 ID 发起 `session/follow`。不在这里登记，作用域查找会落空并
   * 退回本机 Gateway，表现为"会话建好了却打不开"。
   */
  interface PendingSessionScope {
    readonly scope: HostScope
    readonly expiresAt: number
    readonly timer: ReturnType<typeof setTimeout>
    readonly summary?: PendingRemoteSessionSummary
  }
  const pendingSessionScopes = new Map<string, PendingSessionScope>()
  const forgetPendingSession = (sessionId: string): PendingSessionScope | undefined => {
    const pending = pendingSessionScopes.get(sessionId)
    if (pending === undefined) return undefined
    clearTimeout(pending.timer)
    pendingSessionScopes.delete(sessionId)
    return pending
  }
  const rememberCreatedSession = (
    scope: HostScope,
    value: unknown,
    summaryInput?: { readonly cwd?: string },
  ): void => {
    const sessionId = asRecord(value)?.sessionId
    if (typeof sessionId !== 'string') return
    const parsed = parseVirtualSessionId(sessionId)
    if (parsed === null) return
    // 只接受目标 Host 自己编码回来的虚拟 ID，避免把别的 Host 的会话挂到当前作用域。
    if (parsed.hostId !== (scope.targetHostId ?? scope.hostId)) return
    const created: HostScope = { ...scope, sessionId: parsed.sessionId }
    const expiresAt = Date.now() + PEER_HOST_PENDING_SESSION_SCOPE_TTL_MS
    const previous = forgetPendingSession(sessionId)
    if (previous !== undefined && scopes.get(sessionId) === previous.scope) scopes.delete(sessionId)
    const timer = setTimeout(() => {
      const pending = pendingSessionScopes.get(sessionId)
      if (pending === undefined || pending.expiresAt !== expiresAt) return
      pendingSessionScopes.delete(sessionId)
      // 聚合确认后 scopes 会持有新的对象；只清理仍由 pending 持有的旧作用域。
      if (scopes.get(sessionId) === pending.scope) scopes.delete(sessionId)
      refreshModelCatalogForScope(navigationScope())
    }, PEER_HOST_PENDING_SESSION_SCOPE_TTL_MS)
    // Node 测试进程不应因一个未确认的远端会话被定时器阻塞退出；浏览器没有 unref 时照常运行。
    ;(timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()
    const summary: PendingRemoteSessionSummary | undefined = summaryInput === undefined
      ? undefined
      : {
          sessionId,
          updatedAt: Date.now(),
          ...(summaryInput.cwd === undefined ? {} : { cwd: summaryInput.cwd }),
        }
    pendingSessionScopes.set(sessionId, { scope: created, expiresAt, timer, ...(summary === undefined ? {} : { summary }) })
    scopes.set(sessionId, created)
    refreshModelCatalogForScope(navigationScope(), true)
  }
  const collectPendingRemoteSessionSummaries = (): readonly PendingRemoteSessionSummary[] => {
    const result: PendingRemoteSessionSummary[] = []
    for (const pending of pendingSessionScopes.values()) {
      if (pending.summary !== undefined) result.push(pending.summary)
    }
    return result
  }
  /** 父会话目录早于聚合到达时，复用新建会话的临时作用域与清理机制。 */
  const rememberSubagentCatalog = (scope: HostScope, value: unknown): boolean => {
    const catalog = asRecord(asRecord(asRecord(value)?.projections)?.values)?.subagentCatalog
    if (!Array.isArray(catalog)) return false
    let changed = false
    for (const child of catalog) {
      const id = asRecord(child)?.id
      if (typeof id === 'string' && !scopes.has(id)) {
        rememberCreatedSession(scope, { sessionId: id })
        changed = true
      }
    }
    return changed
  }
  const hooks: CodingNsTransportHooks = {
    rpc: async <TResponse = unknown>({ method, payload, signal }: { method: string; payload: unknown; signal?: AbortSignal }): Promise<TResponse> => {
      const value = asRecord(payload)
      const channel = typeof value?.channel === 'string' ? value.channel : '/codingns'
      const body = value?.payload
      if (channel === '/api' && method === '$events/result' && events.ownsResult(body)) {
        try {
          return { ok: true, value: await events.reply(body, signal) } as TResponse
        } catch (error) {
          const code = (error as { code?: unknown }).code
          return { ok: false, error: { code: typeof code === 'string' ? code : 'gateway/internal', message: error instanceof Error ? error.message : String(error) } } as TResponse
        }
      }
      const endpoint = peerHostPluginEndpoint(channel, method)
      if (endpoint === 'cli/session/adapter-map') {
        return await mergeRemoteAdapterMap(await request(channel, method, body, signal), signal) as TResponse
      }
      if (endpoint === 'archiveTimestamps/list') {
        return await mergeRemoteArchiveTimestamps(await request(channel, method, body, signal), signal) as TResponse
      }
      if (endpoint !== undefined) {
        const pluginPlane = classifyPeerHostPlane('/codingns', endpoint)
        if (pluginPlane === 'workspace') {
          const crossHost = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
          if (crossHost !== undefined) {
            const rewrittenBody = rewriteCrossHostWorkspacePayload(body, crossHost)
            if (crossHost.workspaceHostId === 'local') {
              const localRes = await request(channel, method, rewrittenBody, signal)
              return restoreCrossHostWorkspaceResponse(localRes, crossHost) as TResponse
            }
            const wsScope = buildWorkspaceScopeForBinding(crossHost)
            if (wsScope === undefined) {
              return { ok: false, error: { code: 'PEER_HOST_UNREACHABLE', message: t('peerHost.sessionUnavailable') } } as TResponse
            }
            try {
              const remoteRes = await remotePluginRpc(wsScope, endpoint, rewrittenBody, signal)
              return restoreCrossHostWorkspaceResponse(remoteRes, crossHost) as TResponse
            } catch (error) {
              return { ok: false, error: { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error) } } as TResponse
            }
          }
        }
        if (endpoint.startsWith('fileManagement/') && hasVirtualResourceScope(body) && scopeForPluginRequest(endpoint, body) === undefined) {
          return { ok: false, error: { code: 'PEER_HOST_SCOPE_MISMATCH', message: t('peerHost.fileWorkspaceUnavailable') } } as TResponse
        }
        if (isDebugPluginEndpoint(endpoint) && hasVirtualResourceScope(body) && scopeForPluginRequest(endpoint, body) === undefined) {
          return { ok: false, error: { code: 'PEER_HOST_SCOPE_MISMATCH', message: t('peerHost.debugWorkspaceUnavailable') } } as TResponse
        }
        // Git 只由顶层 workspaceId 决定归属，文件名和提交正文不能参与 Host 选择。
        const workspaceId = asRecord(body)?.workspaceId
        const scope = endpoint.startsWith('git/') ? findScope(workspaceId) : scopeForPluginRequest(endpoint, body)
        if (endpoint.startsWith('git/') && typeof workspaceId === 'string' && parseVirtualWorkspaceId(workspaceId) !== null && scope === undefined) {
          return { ok: false, error: { code: 'PEER_HOST_SCOPE_MISMATCH', message: t('peerHost.gitWorkspaceUnavailable') } } as TResponse
        }
        if (scope !== undefined && scope.targetHostId !== null) {
          try {
            return await remotePluginRpc(scope, endpoint, body, signal) as TResponse
          } catch (error) {
            return { ok: false, error: { code: 'gateway/internal', message: error instanceof Error ? error.message : String(error) } } as TResponse
          }
        }
      }
      if (channel === '/api' && isDshNativeRemoteMethod(method)) {
        const nativePlane = classifyPeerHostPlane('/api', method)
        if (nativePlane === 'workspace') {
          const crossHost = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
          if (crossHost !== undefined) {
            const rewrittenBody = rewriteCrossHostWorkspacePayload(body, crossHost)
            if (crossHost.workspaceHostId === 'local') {
              const localRes = await request(channel, method, rewrittenBody, signal)
              return restoreCrossHostWorkspaceResponse(localRes, crossHost) as TResponse
            }
            const wsScope = buildWorkspaceScopeForBinding(crossHost)
            if (wsScope === undefined) {
              return { ok: false, error: { code: 'PEER_HOST_UNREACHABLE', message: t('peerHost.sessionUnavailable') } } as TResponse
            }
            try {
              const value = decodeNativeResponseBytes(await codingNsCall('peerHost/native', { method, payload: rewrittenBody, scope: wsScope }, signal))
              return { ok: true, value: restoreCrossHostWorkspaceResponse(value, crossHost) } as TResponse
            } catch (error) {
              const code = (error as { code?: unknown }).code
              return {
                ok: false,
                error: { code: typeof code === 'string' ? code : 'gateway/internal', message: error instanceof Error ? error.message : String(error) },
              } as TResponse
            }
          }
        }
        const scope = scopeForNativeRequest(method, body)
        if (scope === undefined && hasVirtualQuestionAgent(method, body)) {
          return { ok: false, error: { code: 'PEER_HOST_SCOPE_MISMATCH', message: t('peerHost.questionSessionUnavailable') } } as TResponse
        }
        if (scope === undefined && hasUnresolvedVirtualNativeScope(method, body)) {
          return { ok: false, error: { code: 'PEER_HOST_SCOPE_MISMATCH', message: t('peerHost.sessionUnavailable') } } as TResponse
        }
        if (scope !== undefined && scope.targetHostId !== null) {
          // DSH 的 client 契约要求 unary 结果是 `{ok, value}` / `{ok:false, error}` 信封：
          // 返回裸值会让网关在 `rebuiltFailure(result.error)` 读 undefined.code 而崩成 carrierFailure。
          try {
            if (method === 'session/prompt') {
              const prompted = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
              if (prompted !== undefined) markCrossHostSessionEngaged(prompted.uiSessionId)
            }
            const rawCreated = decodeNativeResponseBytes(await codingNsCall('peerHost/native', { method, payload: body, scope }, signal))
            const directoryCrossHost = (method === 'session/events' || method === 'session/page' || method === 'session/projections')
              ? findCrossHostBindingInPayload(body, lookupCrossHostBinding)
              : undefined
            const created = directoryCrossHost === undefined
              ? rawCreated
              : rewriteCrossHostAgentSessionDirectory(rawCreated, directoryCrossHost)
            const createsSession = method === 'session/create' || method === 'session/fork'
            const refreshesNativeList = method === 'session/rename'
              || method === 'workspace/archiveSession'
              || method === 'workspace/archiveAllSessions'
              || method === 'workspace/unarchiveSession'
            if (createsSession) {
              rememberCreatedSession(scope, created)
              if (method === 'session/fork') {
                const sourceCrossHost = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
                const forkedUiId = asRecord(created)?.sessionId
                if (sourceCrossHost !== undefined && typeof forkedUiId === 'string') {
                  const forkedParsed = parseVirtualSessionId(forkedUiId)
                  const forkedRealId = forkedParsed?.sessionId ?? forkedUiId
                  void codingNsCall('peerHost/createCrossHostSession', {
                    workspaceHostId: sourceCrossHost.workspaceHostId,
                    workspaceId: sourceCrossHost.workspaceId,
                    agentHostId: sourceCrossHost.agentHostId,
                    existingAgentSessionId: forkedRealId,
                  }).then((res) => {
                    const inherited = asRecord(res)?.binding as CrossHostSessionBinding | undefined
                    if (inherited !== undefined) upsertCrossHostBinding(inherited)
                  }).catch(() => undefined)
                }
              }
              // 侧栏按聚合摘要里的 workspace.sessionIds 归组，新会话只有在刷新后的摘要里
              // 才会挂到远端工作区。不立刻刷新，它会先落在"未分组/本机默认工作区"，
              // 看起来像新建到了本机。刷新失败不影响创建结果。
            }
            if (createsSession || refreshesNativeList) {
              // 这些是用户明确完成的写操作，允许补一次聚合读取，避免等待 30 秒轮询。
              // 改名、归档和取消归档的成员集合不变，因此在聚合完成后额外刷新一次原生
              // session/list；refreshPeerHostNativeSessions 自身保留 5 秒最小间隔。
              let aggregateRefresh: void | Promise<void>
              try {
                aggregateRefresh = requestPeerHostAggregateRefresh()
              } catch {
                aggregateRefresh = undefined
              }
              if (refreshesNativeList) {
                void Promise.resolve(aggregateRefresh)
                  .then(() => refreshPeerHostNativeSessions(uiContext as Parameters<typeof refreshPeerHostNativeSessions>[0]))
                  .catch(() => undefined)
              }
            }
            return { ok: true, value: created } as TResponse
          } catch (error) {
            const code = (error as { code?: unknown }).code
            return {
              ok: false,
              error: { code: typeof code === 'string' ? code : 'gateway/internal', message: error instanceof Error ? error.message : String(error) },
            } as TResponse
          }
        }
      }
      if (channel === '/api' && method === 'session/prompt') {
        const prompted = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
        if (prompted !== undefined) markCrossHostSessionEngaged(prompted.uiSessionId)
      }
      const rawResult = await request(channel, method, body, signal)
      const localDirectoryCrossHost = channel === '/api' && (method === 'session/events' || method === 'session/page' || method === 'session/projections')
        ? findCrossHostBindingInPayload(body, lookupCrossHostBinding)
        : undefined
      const result = localDirectoryCrossHost === undefined
        ? rawResult
        : rewriteCrossHostAgentSessionDirectory(rawResult, localDirectoryCrossHost)
      if (channel === '/api' && method === 'session/fork') {
        const sourceCrossHost = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
        const forkedId = asRecord(asRecord(result)?.value)?.sessionId
        if (sourceCrossHost !== undefined && typeof forkedId === 'string' && forkedId.trim() !== '') {
          void codingNsCall('peerHost/createCrossHostSession', {
            workspaceHostId: sourceCrossHost.workspaceHostId,
            workspaceId: sourceCrossHost.workspaceId,
            agentHostId: sourceCrossHost.agentHostId,
            existingAgentSessionId: forkedId.trim(),
          }).then((res) => {
            const inherited = asRecord(res)?.binding as CrossHostSessionBinding | undefined
            if (inherited !== undefined) upsertCrossHostBinding(inherited)
          }).catch(() => undefined)
        }
      }
      // 原生会话目录必须认识远端会话，否则点击时会因 sessions.retain 解析失败而打不开。
      if (channel === '/api' && method === 'session/list') {
        return mergeSessionListResult(
          result,
          projection,
          [...crossHostByUiSession.values()],
          collectPendingRemoteSessionSummaries(),
        ) as TResponse
      }
      return result as TResponse
    },
    openStream: <TChunk = unknown>({ method, payload, signal }: { method: string; payload: unknown; signal?: AbortSignal; uplink?: AsyncIterable<unknown> }): AsyncIterable<TChunk> => {
      const value = asRecord(payload)
      const channel = typeof value?.channel === 'string' ? value.channel : '/api'
      const body = value?.payload
      if (channel === '/api' && method === '$events') {
        return events.open(localSignal => openDshGatewayStream(method, body, localSignal), signal) as AsyncIterable<TChunk>
      }
      if (channel === '/api' && isDshNativeRemoteMethod(method)) {
        const nativePlane = classifyPeerHostPlane('/api', method)
        if (nativePlane === 'workspace') {
          const crossHost = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
          if (crossHost !== undefined) {
            const rewrittenBody = rewriteCrossHostWorkspacePayload(body, crossHost)
            if (crossHost.workspaceHostId === 'local') {
              const localStream = openDshGatewayStream<TChunk>(method, rewrittenBody, signal)
              return (async function* (): AsyncIterable<TChunk> {
                for await (const chunk of localStream) yield restoreCrossHostWorkspaceResponse(chunk, crossHost) as TChunk
              })()
            }
            const wsScope = buildWorkspaceScopeForBinding(crossHost)
            if (wsScope === undefined) {
              const error = new Error(t('peerHost.sessionUnavailable')) as Error & { code?: string }
              error.code = 'PEER_HOST_UNREACHABLE'
              throw error
            }
            const remoteStream = openRemoteStream(method, rewrittenBody, wsScope, signal) as AsyncIterable<TChunk>
            return (async function* (): AsyncIterable<TChunk> {
              for await (const chunk of remoteStream) yield restoreCrossHostWorkspaceResponse(chunk, crossHost) as TChunk
            })()
          }
        }
        const scope = scopeForNativeRequest(method, body)
        if (scope === undefined && hasVirtualQuestionAgent(method, body)) throw new Error('远端问题所属会话不可用，请重新连接')
        if (scope === undefined && hasUnresolvedVirtualNativeScope(method, body)) {
          const error = new Error(t('peerHost.sessionUnavailable')) as Error & { code?: string }
          error.code = 'PEER_HOST_SCOPE_MISMATCH'
          throw error
        }
        if (scope !== undefined && scope.targetHostId !== null) {
          const stream = openRemoteStream(method, body, scope, signal) as AsyncIterable<TChunk>
          if (method !== 'session/follow') return stream
          const followCrossHost = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
          // session/follow 承载远端新建、续接过程中的实时事件。聚合摘要本身仍按轮询
          // 读取，但由这里把事件转成合并刷新，侧栏无需切换到别的会话才能更新状态。
          return (async function* (): AsyncIterable<TChunk> {
            try {
              for await (const chunk of stream) {
                // 父会话先公布子会话目录，聚合稍后才补基线。立即登记已验证的虚拟 ID，
                // 避免用户在这段窗口打开子会话时把 CLI 配置读到本机并缓存成 dsh。
                // 普通消息增量不改变工作区/会话成员，不应在历史回放期间反复读取完整摘要。
                if (rememberSubagentCatalog(scope, chunk)) scheduleAggregateRefresh()
                yield (followCrossHost === undefined
                  ? chunk
                  : rewriteCrossHostAgentSessionDirectory(chunk, followCrossHost)) as TChunk
              }
            } finally {
              // 某些实现只在回合结束时写入 updatedAt/status，流正常结束或异常断开时
              // 补一次刷新；用户主动取消/切换会话时不再额外启动聚合请求。
              if (!(signal?.aborted ?? false)) scheduleAggregateRefresh()
            }
          })()
        }
      }
      // 其余本机流必须回到 DSH Gateway：本地 baseline 不能
      // 走 PeerHost，否则原生 workspace/session Store 会整体停在 loading。
      if (channel !== '/api') throw new Error('CODINGNS_BASELINE_STREAM')
      const localStream = openDshGatewayStream<TChunk>(method, body, signal)
      if (method === 'session/follow') {
        const localFollowCrossHost = findCrossHostBindingInPayload(body, lookupCrossHostBinding)
        if (localFollowCrossHost !== undefined) {
          return (async function* (): AsyncIterable<TChunk> {
            for await (const chunk of localStream) {
              yield rewriteCrossHostAgentSessionDirectory(chunk, localFollowCrossHost) as TChunk
            }
          })()
        }
      }
      if (method === 'session/control') {
        return (async function* (): AsyncIterable<TChunk> {
          for await (const chunk of localStream) {
            yield rewriteCrossHostControlFrame(chunk, lookupCrossHostBinding) as TChunk
          }
        })()
      }
      return localStream
    },
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      return remoteSessionExportFetch(input, init)
    },
  }
  return {
    hooks,
    mergeEvents: (local, signal) => events.open(local, signal),
    hasActiveEventStream: () => events.hasActiveGeneration(),
    dispose() {
      unsubscribeCrossHostStore()
      events.dispose()
      restoreAttachmentIntake()
      restoreAnchorClick()
      restoreGlobalFetch()
      if (aggregateRefreshTimer !== undefined) clearTimeout(aggregateRefreshTimer)
      for (const sessionId of pendingSessionScopes.keys()) forgetPendingSession(sessionId)
    },
    /** 该请求是否落在某个远端 Host 的作用域内；Desktop 连接路由用它决定是否分流。 */
    matchesScope(value: unknown, method?: string): boolean {
      if (method === '$events/result') return events.ownsResult(value)
      if (hasVirtualQuestionAgent(method ?? '', value)) return true
      const endpoint = method?.replace(/^codingns\//u, '') ?? ''
      const channelForPlane: '/api' | '/codingns' = (endpoint.startsWith('fileManagement/') || endpoint.startsWith('git/') || isDebugPluginEndpoint(endpoint) || endpoint.startsWith('cli/'))
        ? '/codingns'
        : '/api'
      const plane = classifyPeerHostPlane(channelForPlane, endpoint)
      if (plane === 'workspace' && findCrossHostBindingInPayload(value, lookupCrossHostBinding) !== undefined) {
        // Both W=local and W=peer cross-host workspace calls must pass through hooks for anchor ID rewriting.
        return true
      }
      if (plane === 'agent' && method !== 'session/create') {
        const crossHost = findCrossHostBindingInPayload(value, lookupCrossHostBinding)
        if (crossHost !== undefined) {
          if (method === 'session/follow' || method === 'session/events' || method === 'session/page' || method === 'session/projections') return true
          return crossHost.agentHostId !== 'local'
        }
      }
      if (endpoint.startsWith('fileManagement/')) {
        const scope = scopeForPluginRequest(endpoint, value)
        return scope === undefined ? hasVirtualResourceScope(value) : scope.targetHostId !== null
      }
      if (isDebugPluginEndpoint(endpoint)) {
        const scope = scopeForPluginRequest(endpoint, value)
        // 聚合暂时缺失时仍接管虚拟资源，返回明确错误，禁止回落本机调试服务。
        return scope === undefined ? hasVirtualResourceScope(value) : scope.targetHostId !== null
      }
      if (method?.startsWith('git/') || method?.startsWith('codingns/git/')) {
        const workspaceId = asRecord(value)?.workspaceId
        // 聚合断线后也要接管虚拟 ID，交给上面的明确错误，不能落回本机 Git。
        return typeof workspaceId === 'string' && parseVirtualWorkspaceId(workspaceId) !== null
      }
      const cli = method === undefined
        ? undefined
        : method.startsWith('cli/')
          ? method
          : method.startsWith('codingns/cli/') ? method.slice('codingns/'.length) : undefined
      const scope = cli === undefined
        ? scopeForNativeRequest(method ?? '', value)
        : scopeForPluginRequest(cli, value)
      if (scope !== undefined) return scope.targetHostId !== null
      // 只有原生 Remote 方法会在 hooks 里明确报错、拒绝回落本机；CLI 等插件端点
      // 没有这层守卫，作用域丢失时必须交还本机，不能假装接管后静默落到本机。
      return isDshNativeRemoteMethod(method ?? '') && hasUnresolvedVirtualNativeScope(method ?? '', value)
    },
    watchNavigation() {
      const store = readNativeNavigationStore(uiContext)
      const refresh = (): void => refreshModelCatalogForScope(navigationScope())
      const stop = store?.subscribe(refresh)
      refresh()
      return stop ?? (() => undefined)
    },
    setCrossHostBindings(bindings, localHostId) {
      syncCrossHostBindingsMap(bindings, true, localHostId)
    },
    rememberCreatedWorkspaceSession({ workspaceHostId, workspaceId, uiSessionId }) {
      if (workspaceHostId === 'local') return
      const virtualWorkspaceId = createVirtualWorkspaceId(workspaceHostId, workspaceId)
      const baseScope = scopes.get(virtualWorkspaceId) ?? remoteHostScopes.get(workspaceHostId)
      const scope: HostScope = baseScope !== undefined
        ? { ...baseScope, targetHostId: workspaceHostId, workspaceId, sessionId: null }
        : { hostId: resolveLocalHostId(), targetHostId: workspaceHostId, workspaceId, sessionId: null, scopeGeneration: 0 }
      const workspaceView = projection.workspaces().find((item) => item.workspaceId === virtualWorkspaceId)
      rememberCreatedSession(
        scope,
        { sessionId: uiSessionId },
        workspaceView?.workspacePath === undefined ? {} : { cwd: workspaceView.workspacePath },
      )
    },
    decorateLocalSessionList(result) {
      return mergeSessionListResult(
        result,
        projection,
        [...crossHostByUiSession.values()],
        collectPendingRemoteSessionSummaries(),
      )
    },
    setAggregate(aggregate, orderedWorkspaceIds) {
      const aggregateLocalHost = aggregate.find((host) => host.targetHostId === null)?.hostId
      if (typeof aggregateLocalHost === 'string' && aggregateLocalHost.trim() !== '') knownLocalHostId = aggregateLocalHost.trim()
      const previousScopes = new Map(scopes)
      const now = Date.now()
      scopes.clear()
      remoteHostScopes.clear()
      const visibleWorkspaceIds = new Set<string>()
      for (const host of aggregate) {
        if (host.targetHostId !== null) {
          remoteHostScopes.set(host.targetHostId, { hostId: host.hostId, targetHostId: host.targetHostId, workspaceId: '__aggregate__', sessionId: null, scopeGeneration: 0 })
        }
        for (const workspace of host.workspaces) {
          const virtualHostId = host.targetHostId ?? host.hostId
          const virtualWorkspaceId = createVirtualWorkspaceId(virtualHostId, workspace.workspaceId)
          visibleWorkspaceIds.add(virtualWorkspaceId)
          const workspaceScope: HostScope = { hostId: host.hostId, targetHostId: host.targetHostId, workspaceId: workspace.workspaceId, sessionId: null, scopeGeneration: 0 }
          scopes.set(virtualWorkspaceId, workspaceScope)
          // 归档会话也要能解析作用域：取消归档请求按虚拟会话 ID 路由到目标 Host。
          for (const session of [...workspace.sessions, ...(workspace.archivedSessions ?? []), ...(workspace.subagentSessions ?? [])]) {
            if (session.scope.sessionId === null) continue
            scopes.set(createVirtualSessionId(virtualHostId, session.scope.sessionId), { ...workspaceScope, sessionId: session.scope.sessionId })
          }
        }
      }
      // 聚合刷新可能暂时漏掉会话元数据，但只要工作区仍存在，当前页面的远端会话
      // 就不能立即改走本机 Gateway。真实删除会在目标 Host 返回明确的 not-found。
      for (const [sessionId, scope] of previousScopes) {
        if (scope.targetHostId === null || scope.sessionId === null || scopes.has(sessionId)) continue
        const pending = pendingSessionScopes.get(sessionId)
        if (pending !== undefined && pending.expiresAt <= now) continue
        if (visibleWorkspaceIds.has(createVirtualWorkspaceId(scope.targetHostId, scope.workspaceId))) scopes.set(sessionId, scope)
      }
      // 刚创建、尚未进入聚合的会话要保住作用域；聚合里已存在的以聚合为准。
      // 聚合确认后清掉 pending 记录；会话摘要暂缺时由上面的最后确认作用域接管，
      // 直到工作区消失。目标 Host 的会话错误仍保持在 PeerHost 边界内，不回落本机。
      for (const [sessionId, pending] of [...pendingSessionScopes]) {
        if (scopes.has(sessionId)) {
          forgetPendingSession(sessionId)
          continue
        }
        if (pending.expiresAt <= now) {
          forgetPendingSession(sessionId)
          continue
        }
        scopes.set(sessionId, pending.scope)
      }
      // Keep remote-agent cross-host session scopes registered even when their scratch workspaces are hidden.
      const localHost = aggregate.find((host) => host.targetHostId === null)?.hostId ?? resolveLocalHostId()
      for (const binding of crossHostByUiSession.values()) {
        if (binding.agentHostId !== 'local') {
          scopes.set(binding.uiSessionId, {
            hostId: localHost,
            targetHostId: binding.agentHostId,
            workspaceId: binding.agentScratchWorkspaceId || '__cross_host__',
            sessionId: binding.agentSessionId,
            scopeGeneration: 0,
          })
        }
      }
      refreshModelCatalogForScope(navigationScope(), true)
      const changed = projection.setAggregate(aggregate, orderedWorkspaceIds)
      for (const sessionId of projection.consumeCompletedSessionTransitions()) {
        const scope = scopes.get(sessionId)
        if (scope === undefined) continue
        projection.setSessionRunning(sessionId, false)
        events.replayCompletedSessionStatus(sessionId, scope)
      }
      events.replayPendingSessionStatuses()
      const crossHostAgentHosts = new Set(
        [...crossHostByUiSession.values()]
          .filter((binding) => binding.agentHostId !== 'local')
          .map((binding) => binding.agentHostId),
      )
      const readyHosts = new Set(
        aggregate
          .filter(host => host.availability === 'ready' && (host.workspaces.length > 0 || (host.targetHostId !== null && crossHostAgentHosts.has(host.targetHostId))))
          .map(host => host.targetHostId),
      )
      events.setPeers([...remoteHostScopes.values()].filter(scope => readyHosts.has(scope.targetHostId)))
      return changed
    },
  }
}

/** 两种 Connection 通道共用插件白名单，避免页面 Transport 与原生连接分流不一致。 */
function peerHostPluginEndpoint(channel: string, method: string): string | undefined {
  const endpoint = channel === '/codingns' ? method
    : channel === '/api' && method.startsWith('codingns/') ? method.slice('codingns/'.length) : ''
  return endpoint.startsWith('cli/') || endpoint.startsWith('git/') || endpoint.startsWith('debug/') || endpoint.startsWith('fileManagement/') || endpoint === 'terminal/status' || endpoint === 'archiveTimestamps/list' ? endpoint : undefined
}

function isUserQuestionsMethod(method: string): boolean {
  return method === 'userQuestions/answer'
    || method === 'userQuestions/attachWait'
    || method === 'userQuestions/watchTimeout'
    || method === 'userQuestions/holdTimeout'
}

function questionAgentId(value: unknown): unknown {
  const input = asRecord(value)
  return asRecord(input?.args)?.agentId ?? input?.agentId
}

function hasVirtualQuestionAgent(method: string, value: unknown): boolean {
  if (!isUserQuestionsMethod(method)) return false
  const id = questionAgentId(value)
  return typeof id === 'string' && parseVirtualSessionId(id) !== null
}

function isDebugPluginEndpoint(endpoint: string): boolean {
  return endpoint.startsWith('debug/') || endpoint === 'terminal/status'
}

function hasVirtualResourceScope(value: unknown): boolean {
  const input = asRecord(value)
  return (typeof input?.workspaceId === 'string' && parseVirtualWorkspaceId(input.workspaceId) !== null)
    || (typeof input?.sessionId === 'string' && parseVirtualSessionId(input.sessionId) !== null)
}

/** 只投影响应中的工作区标识；Diff、提交正文和文件路径均保持原文。 */
function projectGitWorkspaceIds(value: unknown, workspaceId: string, virtualWorkspaceId: string): unknown {
  if (Array.isArray(value)) return value.map((item) => projectGitWorkspaceIds(item, workspaceId, virtualWorkspaceId))
  const record = asRecord(value)
  if (record === null) return value
  return Object.fromEntries(Object.entries(record).map(([key, child]) => [
    key,
    key === 'workspaceId' && child === workspaceId ? virtualWorkspaceId : projectGitWorkspaceIds(child, workspaceId, virtualWorkspaceId),
  ]))
}

/** 只还原调试与文件请求的顶层资源标识，配置、文件正文和路径必须原样保存。 */
function rewritePluginResourcePayload(value: unknown, scope: HostScope): unknown {
  const input = asRecord(value)
  if (input === null) return value
  const result = { ...input }
  const workspace = typeof input.workspaceId === 'string' ? parseVirtualWorkspaceId(input.workspaceId) : null
  if (workspace !== null) {
    if (workspace.hostId !== scope.targetHostId || workspace.workspaceId !== scope.workspaceId) throw new Error('请求的 Workspace 与目标 Host 作用域不一致')
    result.workspaceId = workspace.workspaceId
  }
  for (const key of ['sessionId', 'dshSessionId']) {
    const session = typeof input[key] === 'string' ? parseVirtualSessionId(input[key]) : null
    if (session === null) continue
    if (session.hostId !== scope.targetHostId) throw new Error('请求的 Session 与目标 Host 作用域不一致')
    result[key] = session.sessionId
  }
  return result
}

/** DSH Connection 的 rpc 句柄形状；只依赖内部契约，不引用 DSH 版本专属类型。 */
interface ConnectionRpcHandle {
  call?: (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>
  [key: string]: unknown
}

/**
 * Desktop 拓扑下把 PeerHost 聚合路由挂到 DSH 原生 Connection 上。
 *
 * Desktop 的页面 Transport 只有 `{ ownsHost, streamBaseUrl }`，DSH 因此用原生
 * `createWebConnectionRpc(transport.fetch)` 建立 `connection.rpc`。shim 不接管这个
 * `rpc`，所以聚合分流必须在这里就地补齐：
 *
 * - `rpc.call`：聚合范围内的请求交给页面 Transport；其余原样委派原生 `call`，
 *   因此 multipart 附件解析、rpcId 校验等原生语义完全保留。本机 `session/list`
 *   需要并入虚拟会话，否则远端会话进不了原生会话目录。
 * - `remote.openRemoteStream`：聚合流交给页面 Transport；本机流原样落回 DSH 自己的
 *   实现，`connection.rpc.open` 始终保持 undefined，网关的 mux 启动与重连判断
 *   因此完全没被改动。
 */
export function installPeerHostConnectionRouting(options: {
  readonly uiContext?: { get(name: string): unknown }
  /** DSH Client Remote 服务；它的 `openRemoteStream` 是所有本机流的唯一入口。 */
  readonly remote?: unknown
  readonly hooks: CodingNsTransportHooks
  /** 作用域判定；与页面 Transport 的 `matchesScope` 是同一个函数，避免白名单漂移。 */
  readonly matchesScope: (value: unknown, method?: string) => boolean
  readonly decorateLocalResult?: (method: string, result: unknown) => unknown
  readonly mergeEvents?: (local: (signal: AbortSignal) => AsyncIterable<unknown>, signal?: AbortSignal) => AsyncIterable<unknown>
}): (() => void) | undefined {
  const connection = readConnectionHandle(options.uiContext)
  const rpc = connection?.rpc
  const remote = readRemoteService(options.remote)
  if (rpc === undefined || remote === undefined) return undefined
  const originalCall = typeof rpc.call === 'function' ? rpc.call : undefined
  if (originalCall === undefined) return undefined
  const originalCallRemote = remote.openRemoteStream
  const isPeerScoped = (channel: string, endpoint: string, payload: unknown): boolean => channel === '/api'
    && isDshNativeRemoteMethod(endpoint)
    && options.matchesScope(payload, endpoint)
  const isPeerPlugin = (channel: string, endpoint: string, payload: unknown): boolean => {
    const pluginEndpoint = peerHostPluginEndpoint(channel, endpoint)
    return pluginEndpoint !== undefined && (pluginEndpoint === 'cli/session/adapter-map' || pluginEndpoint === 'archiveTimestamps/list' || options.matchesScope(payload, endpoint))
  }

  rpc.call = async (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> => {
    if (isPeerScoped(channel, endpoint, payload) || isPeerPlugin(channel, endpoint, payload)) {
      return await options.hooks.rpc!({ method: endpoint, payload: { channel, payload }, ...(signal === undefined ? {} : { signal }) })
    }
    const result = await originalCall.call(rpc, channel, endpoint, payload, signal)
    return options.decorateLocalResult === undefined ? result : options.decorateLocalResult(endpoint, result)
  }
  // 聚合流在 `openRemoteStream` 层拦截：本机流原样落回 DSH 自己的实现（原生
  // RemoteStreamMuxClient），因此 uplink 与重连行为都不受影响；也不要动
  // `connection.rpc.open`，否则网关会认为本页自带流通道而不再启动/重连 mux。
  const patchedOpenRemoteStream = (endpoint: string, payload: unknown, signal?: AbortSignal, uplink?: AsyncIterable<unknown>, noConnection?: string): unknown => {
    if (endpoint === '$events' && options.mergeEvents !== undefined) {
      return options.mergeEvents(localSignal => originalCallRemote.call(remote, endpoint, payload, localSignal, uplink, noConnection) as AsyncIterable<unknown>, signal)
    }
    if (typeof options.hooks.openStream === 'function' && isPeerScoped('/api', endpoint, payload)) {
      return options.hooks.openStream({ method: endpoint, payload: { channel: '/api', payload, uplink }, ...(signal === undefined ? {} : { signal }) })
    }
    return originalCallRemote.call(remote, endpoint, payload, signal, uplink, noConnection)
  }
  try {
    remote.openRemoteStream = patchedOpenRemoteStream
  } catch {
    // 服务对象被冻结时不要留下半接管状态：unary 分流同样回滚。
    rpc.call = originalCall
    return undefined
  }

  return () => {
    rpc.call = originalCall
    if (remote.openRemoteStream === patchedOpenRemoteStream) remote.openRemoteStream = originalCallRemote
  }
}

interface RemoteServiceHandle {
  openRemoteStream(endpoint: string, payload: unknown, signal?: AbortSignal, uplink?: AsyncIterable<unknown>, noConnection?: string): unknown
  [key: string]: unknown
}

function readRemoteService(remote: unknown): RemoteServiceHandle | undefined {
  if (typeof remote !== 'object' || remote === null) return undefined
  const openRemoteStream = (remote as { openRemoteStream?: unknown }).openRemoteStream
  return typeof openRemoteStream === 'function' ? remote as RemoteServiceHandle : undefined
}

/** 聚合范围判定复用页面 Transport 的作用域解析，避免两处白名单漂移。 */
function readConnectionHandle(uiContext: { get(name: string): unknown } | undefined): { rpc?: ConnectionRpcHandle } | undefined {
  if (uiContext === undefined) return undefined
  try {
    const connection = uiContext.get('connection')
    return typeof connection === 'object' && connection !== null ? connection as { rpc?: ConnectionRpcHandle } : undefined
  } catch {
    return undefined
  }
}

/** 只更新浏览器内的事件订阅代次，不重启 Host 或任何运行实例。 */
function reconnectNativeEvents(uiContext: { get(name: string): unknown } | undefined): void {
  try {
    const connection = uiContext?.get('connection') as { reconnect?: () => void } | undefined
    connection?.reconnect?.()
  } catch { /* 原生连接尚未挂载时，首次连接会直接使用新的入口。 */ }
}

/** DSH 前台选择 Store；rc.2 和 alpha.1 都通过它持久化当前会话。 */
interface NativeNavigationStore {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

/** 只借用原生导航数据，不修改选择策略，也不从后台保留会话推断前台。 */
function readNativeNavigationStore(uiContext: { get(name: string): unknown } | undefined): NativeNavigationStore | undefined {
  try {
    const service = asRecord(uiContext?.get('uiWorkspace'))
    const store = asRecord(service?.selection)
    if (typeof store?.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return undefined
    return store as unknown as NativeNavigationStore
  } catch {
    // 服务尚未挂载时由注入生命周期稍后订阅；无此服务的宿主退回显式 URL。
    return undefined
  }
}

interface PendingRemoteSessionSummary {
  readonly sessionId: string
  readonly updatedAt: number
  readonly cwd?: string
}

/** 把虚拟会话摘要并入 session/list 结果；形状不符时保持本机结果不变。 */
function mergeSessionListResult(
  result: unknown,
  projection: PeerHostNativeProjection,
  crossHostBindings: readonly CrossHostSessionBinding[] = getCrossHostBindings(),
  pendingRemoteSessions: readonly PendingRemoteSessionSummary[] = [],
): unknown {
  const envelope = asRecord(result)
  if (envelope?.ok !== true) return result
  const value = asRecord(envelope.value)
  if (value === null || !Array.isArray(value.items)) return result
  const bindingByUiSessionId = new Map(crossHostBindings.map((binding) => [binding.uiSessionId, binding]))
  const visibleRemoteWorkspaceIds = projection.hasAggregate()
    ? new Set(projection.workspaces().map((workspace) => workspace.workspaceId))
    : undefined
  const isBindingWorkspaceVisible = (binding: CrossHostSessionBinding): boolean => {
    if (binding.workspaceHostId === 'local') return true
    if (visibleRemoteWorkspaceIds === undefined) return true
    return visibleRemoteWorkspaceIds.has(createVirtualWorkspaceId(binding.workspaceHostId, binding.workspaceId))
  }
  let localRewritten = false
  const filteredLocalItems = value.items
    .filter((item) => {
      const id = asRecord(item)?.sessionId
      if (typeof id !== 'string') return true
      // Real local DSH sessions never carry a virtual PeerHost session ID; filter out
      // any stale local ghost stub so synthesized cross-host/remote summaries always win.
      if (parseVirtualSessionId(id) !== null) return false
      if (isHiddenWorkspaceAnchorSession(id)) return false
      const binding = bindingByUiSessionId.get(id)
      // A locally hosted hub-relay session is hidden when unbound (to avoid leaking into
      // Unassigned), but once peer binding merge attaches it to a visible workspace it
      // must stay in `session/list` so the sidebar renders it under that workspace.
      if (binding !== undefined) return isBindingWorkspaceVisible(binding)
      return !isHiddenCrossHostLocalSession(id)
    })
    .map((item) => {
      const id = asRecord(item)?.sessionId
      const binding = typeof id === 'string' ? bindingByUiSessionId.get(id) : undefined
      if (binding === undefined) {
        // Before cross-host bindings hydrate on page load, do not poison DSH's higher-seq-wins
        // ProjectionStore with an internal `cross-host-cwd` workingDirectory at the current seq.
        const stripped = stripUnhydratedScratchWorkingDirectory(item)
        if (stripped !== item) localRewritten = true
        return stripped
      }
      const rewritten = rewriteCrossHostAgentSessionDirectory(item, binding)
      if (rewritten !== item) localRewritten = true
      return rewritten
    })
  const virtual = projection.sessions().filter((session) => !isHiddenCrossHostLocalSession(session.sessionId))
  const known = new Set(filteredLocalItems.flatMap((item) => {
    const id = asRecord(item)?.sessionId
    return typeof id === 'string' ? [id] : []
  }))
  for (const session of virtual) {
    if (session.adapterId !== undefined) publishSessionAdapter(session.sessionId, session.adapterId)
  }
  const synthesizedCrossHost: Record<string, unknown>[] = []
  const projectedIds = new Set(virtual.map((session) => session.sessionId))
  for (const binding of crossHostBindings) {
    if (binding.agentHostId === 'local') continue
    if (!isBindingWorkspaceVisible(binding)) continue
    if (known.has(binding.uiSessionId) || projectedIds.has(binding.uiSessionId)) continue
    if (typeof binding.sessionAdapterId === 'string' && binding.sessionAdapterId.trim() !== '') {
      publishSessionAdapter(binding.uiSessionId, binding.sessionAdapterId)
    }
    const isBlank = isCrossHostBlankSession(binding.uiSessionId) || binding.sessionBlank === true
    synthesizedCrossHost.push({
      agentAvailable: true,
      sessionId: binding.uiSessionId,
      updatedAt: binding.sessionUpdatedAt ?? binding.updatedAt,
      running: binding.sessionRunning === true,
      blank: isBlank,
      cwd: binding.workspacePath,
      projections: { kind: 'cached', asOfSeq: 0, values: { title: binding.sessionTitle ?? null } },
    })
  }
  const synthesizedPending: Record<string, unknown>[] = []
  const synthesizedIds = new Set(synthesizedCrossHost.map((item) => String(item.sessionId)))
  for (const pending of pendingRemoteSessions) {
    if (isHiddenCrossHostLocalSession(pending.sessionId)) continue
    if (known.has(pending.sessionId) || projectedIds.has(pending.sessionId) || synthesizedIds.has(pending.sessionId)) continue
    synthesizedIds.add(pending.sessionId)
    synthesizedPending.push({
      agentAvailable: true,
      sessionId: pending.sessionId,
      updatedAt: pending.updatedAt,
      running: false,
      blank: true,
      ...(pending.cwd === undefined ? {} : { cwd: pending.cwd }),
      projections: { kind: 'cached', asOfSeq: 0, values: { title: null } },
    })
  }
  if (!localRewritten && filteredLocalItems.length === value.items.length && virtual.length === 0 && synthesizedCrossHost.length === 0 && synthesizedPending.length === 0) return result
  const items = [
    ...filteredLocalItems,
    ...virtual.filter((session) => !known.has(session.sessionId)),
    ...synthesizedCrossHost,
    ...synthesizedPending,
  ]
  return { ...envelope, value: { ...value, items } }
}

function stripUnhydratedScratchWorkingDirectory(item: unknown): unknown {
  const record = asRecord(item)
  const projections = asRecord(record?.projections)
  const values = asRecord(projections?.values)
  const workingDirectory = values?.workingDirectory
  if (typeof workingDirectory !== 'string' || !/[\\/]cross-host-cwd[\\/]/iu.test(workingDirectory)) {
    return item
  }
  const { workingDirectory: _omitted, ...restValues } = values!
  return {
    ...record,
    projections: {
      ...projections,
      values: restValues,
    },
  }
}

function rewriteCrossHostControlFrame(
  frame: unknown,
  lookup: (uiSessionId: string) => CrossHostSessionBinding | undefined,
): unknown {
  const rec = asRecord(frame)
  if (rec === null) return frame
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : undefined
  if (sessionId !== undefined) {
    const binding = lookup(sessionId)
    return binding === undefined ? frame : rewriteCrossHostAgentSessionDirectory(frame, binding)
  }
  const value = asRecord(rec.value)
  const projections = asRecord(value?.projections)
  if (projections === null) return frame
  let changed = false
  const nextProjections: Record<string, unknown> = {}
  for (const [id, entry] of Object.entries(projections)) {
    const binding = lookup(id)
    if (binding !== undefined) {
      const next = rewriteCrossHostAgentSessionDirectory(entry, binding)
      if (next !== entry) changed = true
      nextProjections[id] = next
      continue
    }
    const entryRec = asRecord(entry)
    const vals = asRecord(entryRec?.values)
    if (typeof vals?.workingDirectory === 'string' && /[\\/]cross-host-cwd[\\/]/iu.test(vals.workingDirectory)) {
      const { workingDirectory: _omitted, ...restVals } = vals
      nextProjections[id] = { ...entryRec, values: restVals }
      changed = true
      continue
    }
    nextProjections[id] = entry
  }
  if (!changed) return frame
  return { ...rec, value: { ...value, projections: nextProjections } }
}

function createRequestId(): string {
  return typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random()}`
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/**
 * 解析页面 DSH Gateway 的 JSON 或 multipart 响应。
 *
 * `workspaceFiles/readBytes` 等 Remote 会把 Uint8Array 放到 multipart 附件里；
 * 页面 Transport 不能直接调用 `response.json()`，否则 multipart 的 `--` 边界会被
 * JSON 解析器当成负数开头，产生误导性的“No number after minus sign”错误。
 */
async function readPageRpcResponse(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'multipart/form-data') return await response.json() as Record<string, unknown>

  const fields = new Map<string, FormDataEntryValue>()
  for (const [name, value] of (await response.formData()).entries()) {
    if (fields.has(name)) throw new TypeError('connection: invalid binary response fields')
    fields.set(name, value)
  }
  const metadata = fields.get('metadata')
  if (typeof metadata !== 'string') throw new TypeError('connection: invalid binary response fields')
  const envelope = asRecord(JSON.parse(metadata))
  const result = asRecord(envelope?.result)
  if (envelope === null || result === null) throw new TypeError('connection: invalid server-response envelope')
  fields.delete('metadata')
  if (result.ok !== true) {
    if (fields.size !== 0) throw new TypeError('connection: invalid binary response fields')
    return envelope
  }
  const attachments = envelope.attachments
  if (!Array.isArray(attachments) || attachments.length === 0) throw new TypeError('connection: invalid binary response result')
  const root = { value: result.value }
  for (const rawAttachment of attachments) {
    const attachment = asRecord(rawAttachment)
    const path = attachment?.path
    const part = attachment?.part
    if (attachment?.codec !== 'bytes' || typeof part !== 'string' || !Array.isArray(path)) {
      throw new TypeError('connection: invalid binary response attachment')
    }
    const data = fields.get(part)
    if (!(data instanceof Blob)) throw new TypeError('connection: invalid binary response fields')
    let parent: object = root
    let key: string | number = 'value'
    for (const segment of path) {
      const value = Reflect.get(parent, key)
      if (typeof value !== 'object' || value === null) throw new TypeError('connection: invalid binary response path')
      if (Array.isArray(value)) {
        if (typeof segment !== 'number' || !Number.isSafeInteger(segment) || segment < 0 || segment >= value.length) {
          throw new TypeError('connection: invalid binary response path')
        }
      } else if (typeof segment !== 'string') {
        throw new TypeError('connection: invalid binary response path')
      }
      if (!Object.hasOwn(value, segment)) throw new TypeError('connection: invalid binary response path')
      parent = value
      key = segment
    }
    if (Reflect.get(parent, key) !== null) throw new TypeError('connection: invalid binary response placeholder')
    Object.defineProperty(parent, key, {
      value: new Uint8Array(await data.arrayBuffer()),
      enumerable: true,
      writable: true,
      configurable: true,
    })
    fields.delete(part)
  }
  if (fields.size !== 0) throw new TypeError('connection: invalid binary response fields')
  return { ...envelope, result: { ...result, value: root.value } }
}

function isDshModelCatalogInError(uiContext: { get(name: string): unknown } | undefined): boolean {
  if (uiContext === undefined) return false
  try {
    const service = asRecord(uiContext.get('modelDirectories'))
    const catalog = service === null ? null : asRecord(service.catalog)
    const store = catalog === null ? null : asRecord(catalog.store)
    if (typeof store?.getSnapshot !== 'function') return false
    const snapshot = asRecord((store.getSnapshot as () => unknown).call(store))
    return snapshot?.status === 'error'
  } catch {
    return false
  }
}

/**
 * 让 DSH 原生模型目录丢弃上一工作区的缓存并立即读取新作用域。
 *
 * `modelDirectories.catalog` 在 DSH 类型中是内部字段，这里只做运行时结构探测，
 * 这样旧版 DSH 或 Desktop 没有该服务时仍保持原有路由行为。
 */
function refreshDshModelCatalog(uiContext: { get(name: string): unknown } | undefined): void {
  if (uiContext === undefined) return
  try {
    const service = asRecord(uiContext.get('modelDirectories'))
    const catalog = service === null ? null : asRecord(service.catalog)
    if (catalog === null) return
    const resetGeneration = catalog.resetGeneration
    const refresh = catalog.refresh
    if (typeof resetGeneration === 'function') {
      resetGeneration.call(catalog)
      return
    }
    if (typeof refresh === 'function') refresh.call(catalog)
  } catch {
    // 模型选择插件未挂载或 DSH 版本没有该内部服务时，不影响远程请求本身。
  }
}

/** 只比较会话成员集合，避免把每个状态增量放大成完整列表请求。 */
function sessionMembershipKey(sessions: readonly { readonly sessionId: string }[]): string {
  return sessions.map((session) => session.sessionId).join('\u0000')
}

/** 打开当前页面 DSH Gateway 的单个 Remote 流；协议与 dsh-api-gateway 保持一致。 */
function openDshGatewayStream<TChunk>(endpoint: string, payload: unknown, signal?: AbortSignal): AsyncIterable<TChunk> {
  const streamId = `codingns_${Date.now()}_${Math.random().toString(36).slice(2)}`
  return (async function* () {
    signal?.throwIfAborted()
    const WebSocketCtor = (globalThis as typeof globalThis & { WebSocket?: new (url: string) => WebSocket }).WebSocket
    if (typeof WebSocketCtor !== 'function') throw new Error('当前页面没有可用 WebSocket')
    const transport = (globalThis as typeof globalThis & { __DSH_TRANSPORT__?: { streamBaseUrl?: string } }).__DSH_TRANSPORT__
    const base = transport?.streamBaseUrl ?? (typeof globalThis.location === 'object' ? globalThis.location.href : 'http://localhost/')
    const socketUrl = new URL('/api/remote.mux', base)
    if (socketUrl.protocol === 'http:') socketUrl.protocol = 'ws:'
    else if (socketUrl.protocol === 'https:') socketUrl.protocol = 'wss:'
    const socket = new WebSocketCtor(socketUrl.href)
    const frames: TChunk[] = []
    let wake: (() => void) | undefined
    let ended = false
    let failure: Error | undefined
    const notify = (): void => { const resolve = wake; wake = undefined; resolve?.() }
    const onMessage = (event: MessageEvent): void => {
      try {
        const frame = JSON.parse(String(event.data)) as { streamId?: unknown; type?: unknown; value?: unknown; error?: { message?: unknown } }
        if (frame.streamId !== streamId) return
        if (frame.type === 'end') ended = true
        else if (frame.type === 'error') failure = new Error(typeof frame.error?.message === 'string' ? frame.error.message : 'DSH Remote stream 失败')
        else if (frame.type === 'item') frames.push(frame.value as TChunk)
        notify()
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error))
        notify()
      }
    }
    const onError = (): void => { failure = new Error('DSH Remote stream WebSocket 失败'); notify() }
    const onAbort = (): void => { failure = signal?.reason instanceof Error ? signal.reason : new Error('DSH Remote stream 已取消'); notify(); socket.close(1000, 'stream aborted') }
    const onClose = (): void => { if (!ended) failure ??= new Error('DSH Remote stream WebSocket 已关闭'); notify() }
    socket.addEventListener('message', onMessage)
    socket.addEventListener('error', onError)
    socket.addEventListener('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          socket.removeEventListener('open', opened)
          socket.removeEventListener('error', failed)
          socket.removeEventListener('close', failed)
          signal?.removeEventListener('abort', failed)
        }
        const opened = (): void => { cleanup(); resolve() }
        const failed = (): void => { cleanup(); reject(failure ?? new Error('DSH Remote stream WebSocket 打开失败')) }
        socket.addEventListener('open', opened, { once: true })
        socket.addEventListener('error', failed, { once: true })
        socket.addEventListener('close', failed, { once: true })
        signal?.addEventListener('abort', failed, { once: true })
        if (signal?.aborted) failed()
      })
      signal?.throwIfAborted()
      socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload }))
      while (!ended || frames.length > 0) {
        if (failure !== undefined) throw failure
        if (frames.length === 0) {
          if (ended) break
          await new Promise<void>((resolve) => { wake = resolve })
        }
        while (frames.length > 0) yield frames.shift() as TChunk
      }
      if (failure !== undefined) throw failure
    } finally {
      signal?.removeEventListener('abort', onAbort)
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
      socket.close(1000, 'stream closed')
    }
  })()
}

/** Desktop 壳的页面判据；与 shim 的拓扑识别保持同一组特征。 */
function isDesktopTopologyPage(): boolean {
  if ((globalThis as typeof globalThis & { dshDesktopBoot?: unknown }).dshDesktopBoot !== undefined) return true
  try {
    return globalThis.location?.protocol?.toLowerCase() === 'dsh-app:'
  } catch {
    return false
  }
}

/** 导出插件直接使用全局 fetch；把远程虚拟 Session 的预检请求接入页面 Transport。 */
function installSessionExportFetchPatch(
  original: typeof fetch | undefined,
  routed: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): () => void {
  if (original === undefined || typeof window === 'undefined') return () => undefined
  const wrapped = ((input: RequestInfo | URL, init?: RequestInit) => routed(input, init)) as typeof fetch
  try {
    globalThis.fetch = wrapped
  } catch {
    return () => undefined
  }
  return () => {
    if (globalThis.fetch === wrapped) globalThis.fetch = original
  }
}

/** 导出插件的 GET 使用原生锚点导航；远程 ZIP 必须先经代理取回 Blob 再触发下载。 */
function installSessionExportAnchorPatch(
  fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  findScope: (url: URL) => HostScope | undefined,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => undefined
  const prototype = globalThis.HTMLAnchorElement?.prototype
  const originalClick = prototype?.click
  if (prototype === undefined || originalClick === undefined) return () => undefined
  const patchedClick = function(this: HTMLAnchorElement): void {
    let url: URL
    try { url = new URL(this.href, document.baseURI) } catch { originalClick.call(this); return }
    if (url.pathname !== '/api/session.export' || findScope(url) === undefined) {
      originalClick.call(this)
      return
    }
    const filename = this.download
    void fetcher(url, { method: 'GET' }).then(async (response) => {
      if (!response.ok) return
      const blobUrl = URL.createObjectURL(await response.blob())
      const download = document.createElement('a')
      download.href = blobUrl
      download.download = filename
      originalClick.call(download)
      setTimeout(() => URL.revokeObjectURL(blobUrl), 0)
    }).catch(() => undefined)
  }
  try {
    prototype.click = patchedClick
  } catch {
    return () => undefined
  }
  return () => {
    if (prototype.click === patchedClick) prototype.click = originalClick
  }
}

function decodeBase64(value: string): ArrayBuffer {
  if (typeof atob !== 'function') throw new Error('当前页面不支持 Base64 解码')
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes.buffer as ArrayBuffer
}

function encodeUploadBytesBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  if (typeof btoa === 'function') return btoa(binary)
  const nodeBuffer = (globalThis as { Buffer?: { from(value: Uint8Array): { toString(encoding: string): string } } }).Buffer
  if (nodeBuffer !== undefined) return nodeBuffer.from(bytes).toString('base64')
  throw new Error('当前运行时不支持 Base64 编码')
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function readSelectedSessionId(uiContext: { get(name: string): unknown } | undefined): string | undefined {
  const snapshot = asRecord(readNativeNavigationStore(uiContext)?.getSnapshot())
  const sessionId = snapshot?.sessionId
  return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : undefined
}

function isNativeSessionBlank(uiContext: { get(name: string): unknown } | undefined, sessionId: string | undefined): boolean {
  if (sessionId === undefined) return true
  try {
    const sessions = asRecord(uiContext?.get('sessions'))
    const list = asRecord(sessions?.list)
    if (typeof list?.getSnapshot !== 'function') return false
    const snapshot = asRecord((list.getSnapshot as () => unknown)())
    const byId = asRecord(snapshot?.byId)
    const entry = asRecord(byId?.[sessionId])
    return entry?.blank === true
  } catch {
    return false
  }
}

function watchCrossHostActiveSessionPersistence(
  uiContext: { get(name: string): unknown } | undefined,
  isInitialRestoreDone: () => boolean,
): () => void {
  const store = readNativeNavigationStore(uiContext)
  if (store === undefined) return () => undefined
  const sync = (): void => {
    const selectedId = readSelectedSessionId(uiContext)
    if (selectedId === undefined) return
    if (getCrossHostBinding(selectedId) !== undefined) {
      rememberActiveCrossHostSession(selectedId)
      return
    }
    if (isInitialRestoreDone() && !isNativeSessionBlank(uiContext, selectedId)) {
      clearRememberedActiveCrossHostSession()
    }
  }
  const unsubscribe = store.subscribe(sync)
  sync()
  return unsubscribe
}

function resolveRememberedCrossHostRestoreTarget(bindings: readonly CrossHostSessionBinding[]): string | undefined {
  const remembered = readRememberedActiveCrossHostSession()
  if (remembered === undefined) return undefined
  const binding = bindings.find((item) => item.uiSessionId === remembered)
  if (binding === undefined || binding.archived === true) return undefined
  return binding.uiSessionId
}

function maybeRestoreCrossHostSelection(
  uiContext: { get(name: string): unknown } | undefined,
  targetUiSessionId: string,
): void {
  const currentId = readSelectedSessionId(uiContext)
  if (currentId === targetUiSessionId) return
  if (currentId !== undefined && !isNativeSessionBlank(uiContext, currentId)) return
  openCrossHostSession(uiContext, targetUiSessionId)
}

/** PeerHost 启用状态说明；安装动作发生在启动页 preboot 阶段。 */
function PeerHostPanel({ services, enabled }: FeaturePanelProps): ReactElement {
  const t = useCodingNsTranslator(services.locale)
  // shim 状态在启用变化后可能改变（刚激活为 active），每次渲染都重读全局。
  const state = readDshPeerHostPrebootShimState()
  const mode = readDshPeerHostPrebootShimMode()
  const desktop = mode === 'desktop' || isDesktopTopologyPage()
  const structural = state === 'external' || state === 'not-installed'
  const message = state === 'external'
    ? t('peerHost.stateExternal')
    : state === 'not-installed'
      ? desktop
        ? t('peerHost.stateNotInstalledDesktop')
        : t('peerHost.stateNotInstalledWeb')
      : state === 'requires-reload'
        ? t('peerHost.stateRequiresReload')
        : state === 'active'
          ? t('peerHost.stateActive')
          : t('peerHost.statePending')
  return createElement('div', {
    role: structural ? 'alert' : 'status',
    'aria-disabled': !enabled,
    style: { ...dshSettingsNoteStyle, color: structural ? dshThemeColor.error : dshThemeColor.labelSecondary, opacity: enabled ? 1 : 0.65 },
  }, message)
}

function waitForPromiseOrSignal(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
    void promise.then(finish, finish)
  })
}
