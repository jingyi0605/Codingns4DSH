/**
 * DSH Host 入口。
 *
 * Host 侧能力全部以功能模块形式交给 FeatureRegistry 管理：依赖顺序、启停和
 * 资源释放由注册表负责，设置里的模块开关通过 watch 驱动 reconcile。入口本身
 * 只负责装配，不承载任何具体业务逻辑，因此新增模块不需要修改这个文件。
 */
import type { Context } from '@deepseek-ai/cordis'
import { FeatureRegistry } from '../features/registry.js'
import { captureRestartFeatureStates, DEFAULT_SESSION_HANDLE_EVICTION_SETTINGS, enabledFeatureNames, type CodingNsSettings, type SessionHandleEvictionSettings } from '../shared/contracts/config.js'
import { HOST_FEATURES, createHostFeatures } from './features/index.js'
import type { CodingNsHostServices } from './features/types.js'
import { registerCodingNsRpc } from './rpc.js'
import { CodingNsRpcError, CodingNsRpcTable } from './rpc-table.js'
import { cleanupLegacyAssistantSettings, registerCodingNsSettings } from './settings.js'
import { createCodingNsNativeSessionBridge } from './native-session-bridge.js'
import { createSessionTranslationService } from './features/session-translation-service.js'
import { installTerminalController } from './terminal/startup.js'
import { TerminalBridgeExecutor } from './terminal/terminal-bridge-executor.js'
import { resolveTerminalAgentAccess } from './terminal/terminal-agent-access.js'
import { setTerminalBridge } from './cli-bridge/terminal-bridge-holder.js'
import type { DshTerminalAgent } from './terminal/terminal-controller.js'
import { DebugWorkspaceService } from './debug.js'
import { detectRuntimeDshVersion, DSH_VERSION_INJECTION_NAME } from './dsh-runtime-version.js'
import { createDshCapabilityRegistry } from '../dsh-capabilities/index.js'
import { debugInfo, debugWarn } from '../shared/debug.js'
import { createLegacySessionRepair } from './session-migration-repair.js'
import { injectDshWebPwaMetadata, injectDshWebTransportOwnership } from './index-injection.js'
import { applyViewportFitTap } from './modules/pwa/pwa-viewport.js'
import type { DshHostSettingsProvider, DshHostSettingsScope } from '../dsh-capabilities/host/config-forms-adapter.js'
import { DshNativeTeamProxy, type AgentRegistry, type NativeTeamService } from './cli-adapters/native-team-proxy.js'
import { createAgentSubagentTool } from './cli-adapters/subagent-tool.js'
import { registerNativeTeamSubagentProviders, type NativeSubagentService } from './cli-adapters/native-team-subagent.js'
import { setNativeSubagents } from './cli-adapters/native-subagent-holder.js'
import { installSidebarSessionCompat } from '../dsh-capabilities/host/sidebar-session-compat.js'
import { isStage0Runtime, registerStage0DevHmr } from './stage0-dev-hmr.js'
import { CODINGNS_STAGE0_GLOBAL } from '../shared/runtime-environment.js'
import { registerProviderIconRoutes } from './provider-icon-assets.js'
import { listWorkspaceRoots as listRegistryWorkspaceRoots, resolveWorkspaceRoot as resolveRegistryWorkspaceRoot } from './workspace-root.js'
import { installSessionHandleEviction, type SessionHandleEvictionController } from './session-handle-eviction.js'
import { CredentialService } from './credentials/service.js'
import { CredentialBroker } from './credentials/broker.js'
import { createCredentialBrokerTool } from './credentials/tool.js'
import type { BrowserEntryUrl } from '../dsh-capabilities/host/browser-entry-url-adapter.js'
import { hostConnectionServices } from '../dsh-capabilities/host/connection-peer-adapter.js'
import { CLOUD_COMPUTER_FRAME_STREAM_PATH } from '../shared/contracts/cloud-computer.js'
import { ROLE_AVATAR_HTTP_PATH } from '../shared/contracts/agent-role.js'
import { createNativeLlmTextAdapter } from '../dsh-capabilities/host/llm-text-adapter.js'
import { resolveHostPushLocale } from './browser-text.js'
import { getAdapterRegistry } from './cli-adapters/registry-holder.js'
import { AgentRoleService } from './roles/service.js'
import { ArchiveTimestampTracker } from './session-cleanup/archive-timestamps.js'
import { ArchivedSessionAutoEvictor } from './session-cleanup/live-eviction.js'
import { installActivationFailureLog } from './activation-failure-log.js'
import { detectPackageConflict, installPackageConflictNotice, readLoader } from './package-conflict.js'
import { buildUpgradeNotice, createUpgradeNoticeScript } from './upgrade-notice.js'
import { CODINGNS_PACKAGE_NAME } from '../shared/contracts/plugin-update.js'

export async function apply(ctx?: Context): Promise<void> {
  if (ctx === undefined) return
  // 放在最前面：后面任何一步失败，或同一轮热加载里别的组件失败，都要留下错误原文。
  const activationLog = installActivationFailureLog(ctx, { source: 'host' })
  activationLog('apply')
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => activationLog('dispose'), 'codingns4dsh: 组件启动诊断')
  }
  // 过渡版：新包 @jingyi0605/dsh-more-agents 已启用时让位，避免两个版本重复注册同一批路由和 RPC。
  const packageConflict = detectPackageConflict(readLoader(ctx), CODINGNS_PACKAGE_NAME)
  const profileContext = Reflect.get(ctx as object, 'profileContext') as { name?: unknown } | undefined
  const profileName = typeof profileContext?.name === 'string' ? profileContext.name : undefined
  if (packageConflict !== undefined) {
    installPackageConflictNotice(ctx, packageConflict, profileName)
    return
  }
  const upgradeNoticeScript = createUpgradeNoticeScript(buildUpgradeNotice(profileName))
  let sessionHandleEviction: SessionHandleEvictionController | undefined
  const dshVersion = await detectRuntimeDshVersion()
  const stage0 = isStage0Runtime()
  debugInfo('codingns4dsh: host apply entered', { dshVersion })
  registerStage0DevHmr(ctx)

  // 原生侧栏早于本插件 Client 启动；取消误报修复必须在首屏资源下发时生效。
  ctx.inject(['clientModules', 'webServer'], (webCtx) => installSidebarSessionCompat(webCtx, dshVersion))

  // DSH 0.1.7 的官方 v3->v4 迁移器要求每个 tool/call 先有 assistant/message
  // 声明。旧版外部 Agent 曾直接写入 tool/call，必须在任何会话 open 前修复。
  ctx.inject(['sessionPersistence'], (sessionCtx) => {
    const persistence = sessionCtx.get('sessionPersistence') as unknown
    if (!isRecord(persistence) || typeof persistence.root !== 'string') return
    const eviction = installSessionHandleEviction(persistence, {
      settings: readSessionHandleEvictionSettings(ctx),
      logger: {
        debug: (message, fields) => debugInfo(`codingns4dsh: ${message}`, fields),
        warn: (message, fields) => debugWarn(`codingns4dsh: ${message}`, fields),
      },
    })
    sessionHandleEviction = eviction
    const open = persistence.open
    if (typeof open !== 'function') return
    const lifetime = new AbortController()
    const repairBeforeOpen = createLegacySessionRepair({
      root: persistence.root,
      signal: lifetime.signal,
      logger: (message, error) => console.warn('codingns4dsh:', message, error),
    })
    // 官方转换发生在 open(id, access, options) 内；只检查即将打开的会话，
    // 启动时不扫描磁盘，也不让无关历史日志挡住首次会话打开。
    const wrappedOpen = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      // 后安装的包装可能仍持有本层引用；卸载后必须透明转发，不能让旧层永久拒绝 open。
      if (lifetime.signal.aborted) return open.apply(this, args)
      const signal = isRecord(args[2]) ? args[2].signal as AbortSignal | undefined : undefined
      signal?.throwIfAborted()
      if (typeof args[0] === 'string' && args[0] !== '') {
        try {
          await repairBeforeOpen(args[0])
        } catch (error) {
          if (!lifetime.signal.aborted) console.warn('codingns4dsh: 历史会话检查失败', error)
        }
      }
      signal?.throwIfAborted()
      return open.apply(this, args)
    }
    try {
      persistence.open = wrappedOpen
      // persistence 是其他插件拥有的服务；重载时只撤销自己安装的这一层。
      sessionCtx.effect(() => () => {
        lifetime.abort()
        if (persistence.open === wrappedOpen) persistence.open = open
        if (sessionHandleEviction === eviction) sessionHandleEviction = undefined
        void eviction?.dispose()
      }, 'codingns4dsh: 会话读取修复包装')
    } catch (error) {
      // 冻结的服务保持原生读取行为；不能退回全盘扫描拖慢启动。
      console.warn('codingns4dsh: 无法包装 sessionPersistence.open', error)
    }
  })

  ctx.inject(['settings', 'webServer', ...hostConnectionServices(dshVersion)], async (hostCtx) => {
    const settingsContext = hostCtx as Context & { readonly settings: DshHostSettingsProvider }
    debugInfo('codingns4dsh: host inject ready', {
      hasConnection: hostCtx.connection !== undefined,
      hasSettings: settingsContext.settings !== undefined,
      hasWebServer: (hostCtx as Context & { webServer?: unknown }).webServer !== undefined,
    })
    // 仅在 DSH 已提供 Transport 时补充 ownsHost；普通 Web 的 Codingns4DSH
    // 设置由 Client RPC 桥接持久化，不能在这里追加同名全局覆盖 Desktop。
    const indexInjectionEvents = hostCtx as unknown as { on(name: string, listener: (table: unknown[]) => void): unknown }
    // 设置服务在下面才注册；注入回调在每个页面渲染时读取最新值，避免缓存旧开关。
    let indexInjectionSettings: DshHostSettingsScope<CodingNsSettings> | undefined
    // 结构化 `html` 行属于版本相关能力；缺失时 PWA 注入整块跳过（Transport 注入保持原样）。
    let indexInjectionCapabilityReady = false
    debugInfo('codingns4dsh: host index injection registration begin')
    indexInjectionEvents.on('webserver/index-inject', (table) => {
      try {
        injectDshWebTransportOwnership(table)
        table.push({ kind: 'script', placement: 'head', text: upgradeNoticeScript })
        table.push({ kind: 'global', name: DSH_VERSION_INJECTION_NAME, value: dshVersion })
        table.push({ kind: 'global', name: CODINGNS_STAGE0_GLOBAL, value: stage0 })
        if (indexInjectionSettings !== undefined && indexInjectionCapabilityReady) {
          injectDshWebPwaMetadata(table, indexInjectionSettings.get().lanAccessDsh.pwa)
        }
      } catch (error) {
        // 首页认证不应因插件注入表异常变成 WebServer 的 HTTP 400。
        debugWarn('codingns4dsh: host index injection skipped', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
    debugInfo('codingns4dsh: host index injection registration ready')
    debugInfo('codingns4dsh: host settings registration begin')
    let cleanupFinished = false
    let cleanupRunning = false
    let disposeCleanupListener: (() => void) | undefined
    const disposeCleanupSubscription = (): void => {
      const dispose = disposeCleanupListener
      disposeCleanupListener = undefined
      try { dispose?.() } catch (error) {
        debugWarn('codingns4dsh: legacy assistant settings listener cleanup failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const cleanupLegacySettings = async (): Promise<void> => {
      if (cleanupFinished || cleanupRunning) return
      cleanupRunning = true
      try {
        const result = await cleanupLegacyAssistantSettings(settingsContext.settings)
        debugInfo('codingns4dsh: legacy assistant settings cleanup', result)
        if (result.status !== 'skipped') {
          cleanupFinished = true
          disposeCleanupSubscription()
        }
      } catch (error) {
        // Stale settings must never prevent the plugin from starting.
        debugWarn('codingns4dsh: legacy assistant settings cleanup skipped', {
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        cleanupRunning = false
      }
    }
    try {
      disposeCleanupListener = settingsContext.settings.on?.('settings/document-updated', () => {
        void cleanupLegacySettings()
      })
    } catch (error) {
      debugWarn('codingns4dsh: legacy assistant settings listener unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    hostCtx.effect(() => disposeCleanupSubscription, 'codingns4dsh: stale assistant settings cleanup')
    await cleanupLegacySettings()
    // 注入回调是子 Fiber；配置必须从拥有插件 Config 的入口 Fiber 读取。
    const settings = registerCodingNsSettings(settingsContext, () => ctx.fiber.config)
    indexInjectionSettings = settings
    debugInfo('codingns4dsh: host settings registered')
    hostCtx.effect(() => registerProviderIconRoutes(hostCtx.connection.fetch), 'codingns4dsh: 提供商图标资源')
    const capabilityProfile = createDshCapabilityRegistry(dshVersion, 'host', hostCtx).getProfile(hostCtx)
    const workingDirectoryCapability = capabilityProfile.capabilities.get('session.working-directory')
    const workingDirectoryService = workingDirectoryCapability?.status === 'ready'
      ? workingDirectoryCapability.value as { get(session: unknown): string } | undefined
      : undefined
    const workspaceRoots = new Map<string, string>()
    // controller 必须在功能模块和浏览器 Client 开始消费状态前完成装配。
    // 工厂在本次启动只读取一次开关，设置 watcher 不会热切同名 service。
    const terminal = await installTerminalController(hostCtx, settings, settingsContext.settings, {
      resolveWorkspaceRoot: (workspaceId) => workspaceRoots.get(workspaceId) ?? resolveRegistryWorkspaceRoot(hostCtx, workspaceId),
      registerWorkspaceRoot: (workspaceId, cwd) => workspaceRoots.set(workspaceId, cwd),
      // alpha.2 起会话「当前目录」可被模型切换；旧版本没有该服务，回调整体缺省，
      // 终端自动回退到不可变的会话头目录。
      ...(workingDirectoryService === undefined ? {} : {
        workingDirectory: (agent: DshTerminalAgent): string | undefined => {
          const session = (agent as { session?: unknown }).session
          if (session === undefined) return undefined
          try {
            return workingDirectoryService.get(session)
          } catch {
            // 会话尚未建立投影时按缺失处理，让终端回退到会话头目录。
            return undefined
          }
        },
      }),
    })
    debugInfo('codingns4dsh: host terminal controller ready', { mode: terminal.mode })
    // 外部 Agent 通过 CLI bridge 读写侧栏终端；权限每次调用都重新读设置，用户改设置后立即生效。
    setTerminalBridge(new TerminalBridgeExecutor({
      processes: terminal.processService,
      resolveWorkspaceId: (sessionId) => terminal.controller.resolveSessionWorkspaceId(sessionId),
      access: () => resolveTerminalAgentAccess(settings),
    }))
    hostCtx.effect(() => () => setTerminalBridge(undefined), 'codingns4dsh: 外部 Agent 终端桥接')
    const sessionTranslation = createSessionTranslationService(hostCtx, dshVersion)
    const credentialService = new CredentialService()
    const credentialBroker = new CredentialBroker({ service: credentialService })
    // Track archive timestamps unconditionally on Host startup so sidebar archive views
    // and cleanup share one durable source without waiting for sessionPersistence capability probes.
    const archiveTimestampsStateDir = resolveStateDirectory()
    const archiveTimestamps = new ArchiveTimestampTracker({
      stateDirectory: archiveTimestampsStateDir,
      dshContext: hostCtx,
    })
    hostCtx.effect(() => () => archiveTimestamps.dispose(), 'codingns4dsh: 会话归档时间追踪')
    const archivedAutoEvictor = new ArchivedSessionAutoEvictor({ dshContext: hostCtx })
    hostCtx.effect(() => () => archivedAutoEvictor.dispose(), 'codingns4dsh: 归档会话自动内存释放')
    const webServerPort = (hostCtx as Context & { webServer: { port?: number } }).webServer.port
    const browserEntryUrl = capabilityProfile.capabilities.get('web.browser-entry-url')?.value as BrowserEntryUrl | undefined
    const dshWebAuthenticatedUrl = webServerPort === undefined ? undefined : browserEntryUrl?.(`http://127.0.0.1:${webServerPort}`)
    const services: CodingNsHostServices = {
      rpc: new CodingNsRpcTable(),
      dshContext: hostCtx,
      dshVersion,
      settings,
      settingsProvider: settingsContext.settings,
      ...(webServerPort === undefined ? {} : { dshWebPort: webServerPort }),
      ...(dshWebAuthenticatedUrl === undefined ? {} : { dshWebAuthenticatedUrl }),
      ...(browserEntryUrl === undefined ? {} : {
        resolveDshWebAuthenticatedUrl: (baseUrl: string) => {
          const port = (hostCtx as Context & { webServer: { port?: number } }).webServer.port
          // A LAN mapping can target another local port. Never send this Host's token to it.
          return port !== undefined && baseUrl === `http://127.0.0.1:${port}/` ? browserEntryUrl(baseUrl) : undefined
        },
      }),
      events: {
        on: (name: string, listener: (...args: any[]) => any, options?: unknown): unknown =>
          hostCtx.on(name as never, listener as never, options as never),
        emit: hostCtx.emit.bind(hostCtx),
      },
      nativeSessions: createCodingNsNativeSessionBridge(hostCtx, dshVersion),
      ...(sessionTranslation === undefined ? {} : { sessionTranslation }),
      credentials: credentialService,
      credentialBroker,
      nativeTeam: new DshNativeTeamProxy(
        readOptionalService(hostCtx, 'agentTeams') as NativeTeamService | undefined,
        readOptionalService(hostCtx, 'agents') as AgentRegistry | undefined,
        readOptionalService(hostCtx, 'subagents') as import('../dsh-capabilities/host/agent-team-adapter.js').NativeSubagentTeamService | undefined,
      ),
      terminalProcesses: terminal.processService,
      resolveWorkspaceRoot: (workspaceId) => workspaceRoots.get(workspaceId) ?? resolveRegistryWorkspaceRoot(hostCtx, workspaceId),
      resolveManagedWorkspaceRoot: (workspaceId) => resolveRegistryWorkspaceRoot(hostCtx, workspaceId),
      listWorkspaceRoots: () => [...workspaceRoots.values(), ...listRegistryWorkspaceRoots(hostCtx)],
      registerDebugProxyRoute: (handler) => hostCtx.connection.fetch.register({
        path: '/api/codingns/debug-proxy',
        methods: ['GET', 'HEAD', 'POST'],
        requestBody: 'streaming',
        fetch: handler,
      }),
      registerPeerHostHandshakeRoute: (handler) => hostCtx.connection.fetch.register({
        path: '/api/public/host-handshake',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: handler,
      }),
      registerCloudComputerFrameRoute: (handler) => hostCtx.connection.fetch.register({
        path: CLOUD_COMPUTER_FRAME_STREAM_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: handler,
      }),
      registerRoleAvatarRoute: (handler) => hostCtx.connection.fetch.register({
        path: ROLE_AVATAR_HTTP_PATH,
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: handler,
      }),
      agentRoles: new AgentRoleService({
        llmText: () => createNativeLlmTextAdapter(hostCtx, dshVersion),
        avatarAdapterRunner: () => getAdapterRegistry(),
        locale: () => resolveHostPushLocale(settingsContext.settings),
      }),
      archiveTimestamps,
    }
    const disposeArchiveTimestampsRpc = services.rpc.register('archiveTimestamps', async (action) => {
      if (action === 'list') return archiveTimestamps.toRecord()
      throw new CodingNsRpcError('CODINGNS_RPC_NOT_FOUND', `未知 Codingns4DSH RPC: archiveTimestamps/${action}`)
    })
    hostCtx.effect(() => disposeArchiveTimestampsRpc, 'codingns4dsh: 会话归档时间 RPC')
    const debug = new DebugWorkspaceService({
      resolveWorkspaceRoot: (workspaceId) => workspaceRoots.get(workspaceId) ?? resolveRegistryWorkspaceRoot(hostCtx, workspaceId),
      terminalProcesses: terminal.processService,
    })
    const servicesWithDebug: CodingNsHostServices = {
      ...services,
      debug,
      get sessionHandleEviction() { return sessionHandleEviction },
    }
    debugInfo('codingns4dsh: host capabilities resolved', {
      dshVersion,
      capabilities: [...capabilityProfile.capabilities.entries()].map(([capability, resolution]) => ({ capability, status: resolution.status, route: resolution.routeId, reason: resolution.reason ?? null })),
      diagnostics: capabilityProfile.diagnostics,
    })
    // viewport 改写是版本相关的 raw HTML 变换：能力缺失时整块跳过并留诊断，
    // 不能把版本判断写进业务代码。
    indexInjectionCapabilityReady = capabilityProfile.capabilities.get('web.index-inject')?.status === 'ready'
    if (!indexInjectionCapabilityReady) {
      debugWarn('codingns4dsh: 跳过启动页 PWA 元数据注入', {
        status: capabilityProfile.capabilities.get('web.index-inject')?.status ?? 'missing',
      })
    }
    const indexTap = capabilityProfile.capabilities.get('web.index-tap')
    const webServerForTaps = (hostCtx as Context & { webServer?: { tapIndex?: (transform: (html: string) => string) => () => void } }).webServer
    if (indexTap?.status === 'ready' && typeof webServerForTaps?.tapIndex === 'function') {
      hostCtx.effect(() => {
        const dispose = webServerForTaps.tapIndex?.((html) => applyViewportFitTap(html))
        return () => { dispose?.() }
      }, 'codingns4dsh: 启动页 viewport 改写')
      debugInfo('codingns4dsh: index viewport tap registered')
    } else {
      debugWarn('codingns4dsh: 跳过启动页 viewport 改写', { status: indexTap?.status ?? 'missing' })
    }
    const registry = new FeatureRegistry<CodingNsHostServices>(servicesWithDebug, capabilityProfile)
    registry.registerMany(createHostFeatures({
      terminalStatus: {
        controllerMode: terminal.mode,
        effectiveEnabled: terminal.mode === 'enhanced',
        runtimeTypes: terminal.runtimeTypes,
        ...(terminal.runtimeWarning === undefined ? {} : { runtimeWarning: terminal.runtimeWarning }),
      },
    }))
    registry.validate()
    debugInfo('codingns4dsh: host feature registry ready', { features: registry.descriptors().map((item) => item.name) })
    const restartStates = captureRestartFeatureStates(registry.descriptors(), settings.get(), dshVersion)
    let markFeaturesReady!: () => void
    const featuresReady = new Promise<void>(resolve => { markFeaturesReady = resolve })

    try {
      registerCodingNsRpc(hostCtx, services.rpc, services.settingsProvider, featuresReady)
      debugInfo('codingns4dsh: host RPC registration requested')
    } catch (error) {
      console.error('codingns4dsh: host RPC registration failed', error)
      throw error
    }

    // DSH 提供原生工具运行时后再注册；能力缺失时不阻塞 Host 启动。
    hostCtx.inject(['tools'], (toolsCtx) => {
      const tools = (toolsCtx as unknown as { tools?: { register(definition: Record<string, unknown>): unknown } }).tools
      if (tools === undefined || typeof tools.register !== 'function') return
      try {
        if (services.credentialBroker !== undefined) {
          const credentialDispose = tools.register(createCredentialBrokerTool(services.credentialBroker))
          services.credentialBroker.setNativeToolAvailable(true)
          hostCtx.effect(() => () => {
            services.credentialBroker?.setNativeToolAvailable(false)
            if (typeof credentialDispose === 'function') credentialDispose()
          }, 'CodingNS credential tool')
        }
        const subagentStatus = capabilityProfile.capabilities.get('subagent.continuable')?.status
        if (subagentStatus === undefined || subagentStatus === 'unavailable') return
        const dispose = tools.register(createAgentSubagentTool({ nativeSessions: services.nativeSessions }))
        return typeof dispose === 'function' ? dispose : undefined
      } catch (error) {
        debugWarn('codingns4dsh: agent_subagent 工具注册失败', { error: error instanceof Error ? error.message : String(error) })
        return undefined
      }
    })
    hostCtx.inject(['subagents'], (subagentCtx) => {
      const subagentStatus = capabilityProfile.capabilities.get('subagent.continuable')?.status
      if (subagentStatus === undefined || subagentStatus === 'unavailable') return
      const service = (subagentCtx as unknown as { subagents?: NativeSubagentService }).subagents
      if (service === undefined || typeof service.registerProvider !== 'function') return
      const disposeProviders = registerNativeTeamSubagentProviders(service, { dshContext: services.dshContext })
      setNativeSubagents(service)
      return () => {
        disposeProviders()
        setNativeSubagents(undefined)
      }
    })

    hostCtx.effect(() => {
      const sync = (): void => {
        const enabled = enabledFeatureNames(registry.descriptors(), settings.get(), restartStates, dshVersion)
        debugInfo('codingns4dsh: host feature sync', { enabled, states: registry.list() })
        void registry
          .reconcile(enabled)
          .catch((error: unknown) => {
            console.error('codingns4dsh: 功能模块状态同步失败', error)
          })
          .finally(markFeaturesReady)
      }
      sync()
      const unwatch = settings.watch(sync)
      // 原生 Host HMR 会销毁上一代 Fiber，必须连同功能资源一起收回。
      return async () => {
        unwatch()
        markFeaturesReady()
        await registry.reconcile([])
      }
    }, 'codingns4dsh: 功能模块启停同步')
  })
}

function readSessionHandleEvictionSettings(ctx: Context): SessionHandleEvictionSettings {
  try {
    const configured = (ctx as unknown as { readonly fiber?: { readonly config?: unknown } }).fiber?.config
    const config = isRecord(configured) && typeof configured.get === 'function' ? configured.get() : configured
    const value = isRecord(config) && isRecord(config.sessionHandleEviction) ? config.sessionHandleEviction : {}
    const idleTtlMs = typeof value.idleTtlMs === 'number' && Number.isFinite(value.idleTtlMs)
      ? Math.max(1_000, Math.floor(value.idleTtlMs))
      : DEFAULT_SESSION_HANDLE_EVICTION_SETTINGS.idleTtlMs
    const maxOpenHandles = typeof value.maxOpenHandles === 'number' && Number.isFinite(value.maxOpenHandles)
      ? Math.max(1, Math.floor(value.maxOpenHandles))
      : DEFAULT_SESSION_HANDLE_EVICTION_SETTINGS.maxOpenHandles
    return {
      enabled: value.enabled !== false,
      idleTtlMs,
      maxOpenHandles,
    }
  } catch {
    return DEFAULT_SESSION_HANDLE_EVICTION_SETTINGS
  }
}

function readOptionalService(ctx: Context, name: string): unknown {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export {
  HOST_FEATURES,
  createAuthFeature,
  createLanAccessDshFeature,
  createTerminalStatusFeature,
  createHostFeatures,
  createCliAdaptersFeature,
  createTerminalProcessFeature,
  createGitManagementFeature,
  createFileManagementFeature,
  createPeerHostFeature,
  createCloudComputerFeature,
} from './features/index.js'
export type {
  CodingNsHostServices,
} from './features/index.js'
export { CodingNsSettingsSchema, registerCodingNsSettings } from './settings.js'
export { createCodingNsRpcHandler, createCodingNsSettingsRpcHandler, registerCodingNsRpc } from './rpc.js'
export {
  AGGREGATED_HOST_RPC_ROUTES,
  AggregatedHostTransportError,
  AggregatedHostTransportService,
  PeerHostAggregatedTransport,
  type AggregatedHostLocalHandlers,
  type AggregatedHostPeerHandlers,
  type AggregatedHostTransportOptions,
} from './modules/peer-host/aggregated-host-transport.js'
export {
  FileAggregateWorkspaceOrderStore,
  VirtualWorkspaceRegistry,
  type AggregateWorkspaceOrderStore,
  type VirtualSessionEntry,
  type VirtualWorkspaceEntry,
} from './modules/peer-host/peer-host-virtual-registry.js'
export {
  DSH_NATIVE_REMOTE_METHODS,
  isDshNativeRemoteMethod,
  rewriteNativeRequestIds,
  rewriteNativeResponseIds,
  type DshNativeRemoteMethod,
  type VirtualIdResolver,
} from './modules/peer-host/peer-host-native-protocol.js'
export {
  DebugWorkspaceService,
  NodeDebugPortInspector,
  type DebugPortCheck,
  type DebugPortInspector,
  type DebugPortProcess,
  type DebugProxyBinding,
} from './debug.js'
export {
  CodingNsRpcError,
  CodingNsRpcTable,
  type CodingNsRpcHandler,
  type CodingNsRpcTarget,
} from './rpc-table.js'

export { CodingNsAuthSession } from './auth-session.js'
export {
  createCodingNsNativeSessionBridge,
  type CodingNsNativeSessionBridge,
  type CodingNsNativeSessionController,
  type CodingNsNativeSessionStore,
  type CodingNsNativeWorkspaceController,
  type CodingNsNativeRequestContext,
  type CodingNsNativeUsageSample,
} from './native-session-bridge.js'
export {
  repairLegacySessionLog,
  repairLegacySessionLogs,
  type LegacySessionRepairOptions,
  type LegacySessionRepairReport,
} from './session-migration-repair.js'
export {
  defaultLegacySettingsPath,
  parseLegacyImportedSessionRecords,
  readLegacyImportedSessionRecords,
} from './cli-adapters/legacy-session-settings.js'
export { CommandCodeDriver } from './cli-adapters/command-code-driver.js'
export {
  startSubagentBridgeServer,
  type SubagentBridgeServer,
  type SubagentBridgeDispatchRequest,
  type SubagentBridgeDispatchResult,
} from './cli-bridge/bridge-server.js'
export {
  createSubagentBridgeRuntime,
  getSubagentBridge,
  setSubagentBridge,
  type SubagentBridgeRuntime,
  type SubagentBridgeRedirect,
} from './cli-bridge/bridge-holder.js'
export { dispatchBridgeSubagent, type BridgeAgentRegistry, type SubagentBridgeDispatchDeps } from './cli-bridge/dispatch.js'
export {
  dispatchNativeSubagent,
  NATIVE_SUBAGENT_TIMEOUT_MS,
  BACKGROUND_NATIVE_SUBAGENT_TIMEOUT_MS,
  type NativeParentAgent,
  type NativeSubagentDispatchRequest,
  type NativeSubagentDispatchResult,
} from './cli-adapters/native-subagent-dispatch.js'
export { CommandCodeSubscriptionService, readCommandCodeApiKey } from './cli-adapters/command-code-subscription.js'
export {
  ProviderSubscriptionService,
  CodexSubscriptionService,
  ClaudeCodeSubscriptionService,
  DeepseekSubscriptionService,
  Sub2ApiUsageService,
  type Sub2ApiReadResult,
  OpenCodeSubscriptionService,
  type DeepseekSubscriptionOptions,
  type Sub2ApiSource,
  type Sub2ApiUsageOptions,
  isSub2ApiUsageSignature,
} from './cli-adapters/provider-subscription.js'
export {
  NewApiSubscriptionService,
  normalizeNewApiUsage,
  normalizeNewApiBilling,
  resolveNewApiSources,
  isOfficialAgentBaseUrl,
  type NewApiReadResult,
  type NewApiSource,
  type NewApiSubscriptionOptions,
} from './cli-adapters/new-api-subscription.js'
export {
  CustomUpstreamClassifier,
  mergeCustomUpstreamCandidates,
  type CustomUpstreamCandidate,
  type CustomUpstreamClassification,
  type CustomUpstreamClassifierOptions,
  type CustomUpstreamKind,
  type CustomUpstreamReadResult,
  type CustomUpstreamReaders,
  type CustomUpstreamSource,
} from './cli-adapters/custom-upstream-classifier.js'
export {
  CodeBuddySubscriptionService,
  normalizeCodeBuddySummary,
  type CodeBuddySubscriptionOptions,
} from './cli-adapters/codebuddy-subscription.js'
export { QoderSubscriptionService, readLatestQoderQuota, type QoderSubscriptionOptions } from './cli-adapters/qoder-subscription.js'
export { OfficialProviderSubscriptionService, type OfficialProviderSubscriptionOptions } from './cli-adapters/official-provider-subscription.js'
export {
  MODEL_PROVIDER_DEFINITIONS,
  identifyModelProvider,
  normalizeProviderBaseUrl,
  normalizeProviderName,
  thirdPartyProvider,
  type ProviderDefinition,
  type ProviderIdentity,
  type ProviderSubscriptionCapability,
  type ProviderSubscriptionReader,
} from './cli-adapters/provider-registry.js'
export { ClaudeCodeDriver } from './cli-adapters/claude-driver.js'
export { KimiCliDriver } from './cli-adapters/kimi-driver.js'
export { GeminiCliDriver } from './cli-adapters/gemini-driver.js'
export { PiAgentDriver } from './cli-adapters/pi-driver.js'
export { CodexAppServerDriver } from './cli-adapters/codex-driver.js'
export { OpenCodeDriver } from './cli-adapters/opencode-driver.js'
export { GrokBuildDriver } from './cli-adapters/grok-driver.js'
export { AntigravityDriver } from './cli-adapters/antigravity-driver.js'
export { AcpCliDriver } from './cli-adapters/acp-cli-driver.js'
export { CursorCliDriver } from './cli-adapters/cursor-driver.js'
export { KiroCliDriver } from './cli-adapters/kiro-driver.js'
export {
  CodeBuddyCliDriver,
  CodeBuddyDriver,
  CodeBuddyCnCliDriver,
  CodeBuddyCnDriver,
  WorkBuddyCliDriver,
  CODEBUDDY_PROFILE,
  CODEBUDDY_CN_PROFILE,
  WORKBUDDY_PROFILE,
  type CodeBuddyRuntimeProfile,
  type CodeBuddyDriverOptions,
} from './cli-adapters/codebuddy-driver.js'
export {
  QoderCliDriver,
  QODER_PROFILES,
  type QoderCliProfile,
  type QoderCliDriverOptions,
} from './cli-adapters/qoder-driver.js'
export { StandardStreamDriver } from './cli-adapters/standard-stream-driver.js'
export { JsonRpcProcess } from './cli-adapters/json-rpc-process.js'
export { HttpSseClient } from './cli-adapters/http-sse-client.js'
export { CodingNsCliAdapterRegistry } from './cli-adapters/registry.js'
export {
  CodingNsCliSessionStore,
  type CodingNsCliSessionPersistence,
  type CodingNsCliSessionPatch,
  type CodingNsCliProviderStatePatch,
  type CodingNsCliSessionStoreOptions,
} from './cli-adapters/session-store.js'
export type {
  CodingNsCliDriver,
  CodingNsCliSessionProbeInput,
  CodingNsCliSessionProbeResult,
  CodingNsCliSessionProbeState,
} from './cli-adapters/driver.js'
export {
  CODINGNS_CONTROL_API_PATHS,
  CodingNsControlApiError,
  HttpCodingNsControlApiClient,
  type CodingNsControlApiClient,
  type CodingNsControlClient,
  type HttpCodingNsControlApiClientOptions,
} from './control-api-client.js'
export {
  InMemoryCodingNsCredentialStore,
  FileCodingNsCredentialStore,
  InMemoryDshDeviceCredentialStore,
  FileDshDeviceCredentialStore,
  type CodingNsCredentialStore,
  type HostCredentialRecord,
  type DshDeviceCredentialStore,
} from './credential-store.js'
export {
  startDshHostDeviceRuntime,
  type DshHostDeviceRuntime,
  type DshHostDeviceRuntimeOptions,
} from './dsh-device-runtime.js'
export { createDshRpcGatewayFeature } from './dsh-gateway-feature.js'
export {
  createLocalDshWebRuntimeProvider,
  createRemoteWebRuntimeFeature,
  type DshWebAsset,
  type DshWebBoot,
  type DshWebRuntimeProvider,
  type DshWebSession,
  type DshWebSocketLike,
  type LocalDshWebRuntimeProviderOptions,
  type RemoteWebRuntimeFeatureOptions,
} from './remote-web-runtime.js'
export type {
  LoginByEmailResponse,
  RefreshTokenRequest,
  RefreshTokenResponse,
} from './control-api-client.js'
export {
  LanAccessDshError,
  LanAccessDshProxy,
  FileLanAccessDshLoginStore,
  InMemoryLanAccessDshLoginStore,
  createLanAccessDshRpcHandler,
  createNodeLanAccessDshRuntime,
  normalizeLanAccessDshConfig,
  openLoginProtectionSession,
  resolveLanAccessDshPwaResponse,
  synthLanResponse,
  verifyLoginProtectionSession,
  type LanAccessDshRuntime,
  type LanAccessDshStream,
  type LanAccessDshLoginRecord,
  type LanAccessDshLoginStore,
  type LanSynthesizedResponse,
} from './lan-access-dsh.js'
export { injectDshWebPwaMetadata, injectDshWebTransportOwnership, CODINGNS_PWA_METADATA_MARKUP } from './index-injection.js'
export {
  PWA_ASSET_PREFIX,
  PWA_MANIFEST_PATH,
  PWA_SERVICE_WORKER_PATH,
  createLanAccessDshPwaBundle,
  createLanAccessDshPwaProvider,
  createPwaClientScript,
  createPwaIconPng,
  createPwaManifest,
  createPwaServiceWorkerScript,
  type LanAccessDshPwaAsset,
  type LanAccessDshPwaBundle,
  type LanAccessDshPwaProvider,
} from './modules/pwa/index.js'
export { applyViewportFitTap, hasViewportFit } from './modules/pwa/pwa-viewport.js'
export {
  CODINGNS_TUNNEL_DATA_CHANNEL_LABEL,
  FileHostDtlsIdentityStore,
  createRegisteredHostSignalingSocket,
  adaptWeriftPeerConnection,
  createWeriftPeerConnectionFactory,
  type WeriftPeerConnectionLike,
  ensureHostDtlsIdentity,
  formatHostDtlsFingerprint,
  generateHostDtlsIdentity,
  startHostRelayRuntime,
  type HostDtlsIdentityMaterial,
  type HostDtlsIdentityStore,
  type HostRelayRuntime,
  type HostRelayRuntimeOptions,
  type HostRelaySession,
  type HostSignalingSocket,
} from './relay-tunnel-runtime.js'
export * from './terminal/index.js'
export { PeerHostWebSocketGateway, PEER_HOST_WS_PATH } from './modules/peer-host/peer-host-ws-gateway.js'
export {
  createPeerHostRelayConnector,
  PeerHostReconnectManager,
  type PeerHostRelayConnectorOptions,
  type PeerHostRelayTransportFactory,
  type PeerHostReconnectManagerOptions,
  type PeerHostReconnectSnapshot,
  type PeerHostReconnectState,
} from './modules/peer-host/peer-host-relay.js'
export {
  createPeerHostDiagnosticSink,
  peerHostSafeError,
  toPeerHostDiagnosticSnapshot,
  type PeerHostDiagnosticSink,
  type PeerHostDiagnosticSnapshot,
} from './modules/peer-host/peer-host-diagnostics.js'
import { resolveStateDirectory } from './state-directory.js'
