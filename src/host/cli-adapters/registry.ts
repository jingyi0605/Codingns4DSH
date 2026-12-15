import { randomUUID } from 'node:crypto'
import { hasNativeStepNoticeInput } from './native-step-input.js'
import { isNativeApprovalMode } from '../../shared/native-approval-modes.js'
import type { CodingNsBackgroundTurn } from './background-turn.js'
import type {
  CodingNsAgentEvent,
  CodingNsAgentQuestionResponse,
  CodingNsCliAdapterDescriptor,
  CodingNsCliAdapterId,
  CodingNsCliAttachment,
  CodingNsCliMessage,
  CodingNsCliModelCatalog,
  CodingNsAgentPermissionResponse,
  CodingNsCliSessionConfig,
  CodingNsCliSessionRecord,
  CodingNsCliTurnInput,
  CodingNsCliTeamDiagnostic,
  CodingNsCliSessionUsage,
  CodingNsCliSkillDescriptor,
  CodingNsCliSkillListInput,
  CodingNsCliDetection,
  CodingNsDelegatedTarget,
} from '../../shared/contracts/cli-adapter.js'
import { hasConcreteModels, supportsModelRetry } from '../../shared/contracts/cli-adapter.js'
import { invalidateCommandEnvironment, withCommandSignal } from './process-utils.js'
import { isRecord } from './rpc-driver-utils.js'
import { failedDetection } from './binary-detection.js'
import { uninstalledOverrideHint } from './install-location-override.js'
import { CodingNsRpcError } from '../rpc-table.js'
import { debugInfo } from '../../shared/debug.js'
import type {
  CodingNsCliCompactionResult,
  CodingNsCliDriver,
  CodingNsCliSessionForkInput,
  CodingNsCliSessionForkResult,
  CodingNsCliSessionProbeInput,
  CodingNsCliSessionProbeResult,
} from './driver.js'
import { CodingNsCliSessionStore } from './session-store.js'
import { readLegacyImportedAdapterPreferences } from './legacy-session-settings.js'
import { knownAntigravityContextWindow, knownClaudeContextWindow, knownCodexContextWindow, knownCommandCodeContextWindow, knownOpenCodeContextWindow } from './model-catalog.js'
import { toCliProviderId } from '../../shared/cli-provider-route.js'
import { parseDelegationInstruction } from '../../shared/delegation-instruction.js'
import type { CodingNsNativeSessionBridge } from '../native-session-bridge.js'
import type { CodingNsSettings, CodingNsCliAdapterPreference } from '../../shared/contracts/config.js'
import type { DshHostSettingsScope } from '../../dsh-capabilities/host/config-forms-adapter.js'
import type {
  CommandCodeHistoryDelta,
  CommandCodeHistoryDirection,
  CommandCodeHistoryPage,
  CommandCodeSessionDiscovery,
  CommandCodeSessionSummary,
  CommandCodeContextUsage,
  CommandCodeForkResult,
  CommandCodeSessionStats,
  CommandCodeResumeSessionResult,
  CommandCodeSendMessageResult,
  CommandCodeStartSessionResult,
} from './command-code-history.js'

interface CommandCodeHistoryDriver {
  detectSessions(workspacePath: string): Promise<readonly CommandCodeSessionSummary[]>
  detectSessionsDetailed(workspacePath: string): Promise<CommandCodeSessionDiscovery>
  readSessionHistory(providerSessionId: string, rawStoreRef: string, cursor: string | null, limit: number, direction?: CommandCodeHistoryDirection): Promise<CommandCodeHistoryPage>
  readSessionHistoryDelta(providerSessionId: string, rawStoreRef: string, cursor: string | null, limit: number, direction?: CommandCodeHistoryDirection): Promise<CommandCodeHistoryDelta>
  readSessionTitle(providerSessionId: string, rawStoreRef: string): Promise<string>
  renameSessionTitle(providerSessionId: string, rawStoreRef: string, title: string): Promise<string>
  updateSessionArchiveState(providerSessionId: string, rawStoreRef: string, isArchived: boolean): Promise<{ readonly rawStoreRef: string; readonly isArchived: boolean }>
  deleteSession(providerSessionId: string, rawStoreRef: string): Promise<void>
  readContextUsage(providerSessionId: string, rawStoreRef: string): Promise<CommandCodeContextUsage | null>
  readSessionStats(providerSessionId: string, rawStoreRef: string): Promise<CommandCodeSessionStats | null>
  forkSession(providerSessionId: string, workspacePath: string, options: { readonly rawStoreRef: string; readonly sourceType: 'session' | 'message'; readonly sourceMessageId?: string | null }): Promise<CommandCodeForkResult>
  startSession(workspacePath: string, options?: { readonly initialPrompt?: string }): Promise<CommandCodeStartSessionResult>
  resumeSession(providerSessionId: string, rawStoreRef: string): Promise<CommandCodeResumeSessionResult>
  sendMessage(providerSessionId: string, rawStoreRef: string, content: string): Promise<CommandCodeSendMessageResult>
}

interface CacheEntry<Value> {
  readonly value: Value
}

interface CachedFailure {
  readonly error: unknown
}


export class CodingNsCliAdapterRegistry {
  stageRecoveredBackgroundTurn(reply: import('./zcode-background-recovery.js').ZcodeRecoveredReply & CodingNsBackgroundTurn): void {
    const binding = this.getSession(reply.sessionId)
    if (binding.adapterId === 'zcode' && binding.providerSessionId === reply.providerSessionId) this.drivers.get('zcode')?.stageRecoveredBackgroundTurn?.(reply.sessionId, reply)
  }
  async recoverBackgroundTurns(sessionId: string) {
    const binding = this.sessionStore?.get(sessionId)
    if (!binding || binding.status === 'archived' || binding.adapterId !== 'zcode' || !binding.providerSessionId) return []
    const driver = this.drivers.get(binding.adapterId)
    const replies = await driver?.recoverBackgroundTurns?.(sessionId, binding.providerSessionId, Date.parse(binding.createdAt) || 0) ?? []
    return replies.map(reply => ({ ...reply, sessionId, providerSessionId: binding.providerSessionId! }))
  }
  subscribeBackgroundTurns(listener: (turn: CodingNsBackgroundTurn) => void): () => void {
    const disposers = [...this.drivers.values()].flatMap(driver => {
      const dispose = driver.subscribeBackgroundTurns?.(turn => {
        const binding = this.sessions.get(turn.sessionId) ?? this.sessionStore?.get(turn.sessionId)
        if (binding?.adapterId === driver.descriptor.id && binding.providerSessionId === turn.providerSessionId) listener(turn)
      })
      return dispose ? [dispose] : []
    })
    return () => { for (const dispose of disposers) dispose() }
  }
  subscribeBackgroundTasks(listener: (event: import('./driver.js').CodingNsExternalBackgroundTaskEvent) => void): () => void {
    const disposers = [...this.drivers.values()].flatMap(driver => {
      const dispose = driver.subscribeBackgroundTasks?.(listener)
      return dispose ? [dispose] : []
    })
    return () => { for (const dispose of disposers) dispose() }
  }
  async stopBackgroundTask(sessionId: string, adapterId: string, taskId: string): Promise<boolean> {
    const driver = this.drivers.get(adapterId)
    if (driver?.stopBackgroundTask === undefined) return false
    return Boolean(await driver.stopBackgroundTask(sessionId, taskId))
  }

  private readonly drivers = new Map<CodingNsCliAdapterId, CodingNsCliDriver>()
  private readonly sessions = new Map<string, CodingNsCliSessionConfig>()
  private readonly lastUsages = new Map<string, CodingNsCliSessionUsage>()
  /** 支持插件侧自动压缩的适配器；目前只有 ZCode（Codex 自己会压）。 */
  private readonly autoCompactAdapters = new Set<CodingNsCliAdapterId>(['zcode'])
  private readonly autoCompactionTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly autoCompactedAt = new Map<string, number>()
  /**
   * 正在进行中的插件侧自动压缩。
   *
   * 压缩会占用与会话执行同一把锁（`executingSessions`），如果任由它挡住用户，
   * 用户会看到「外部会话已有一轮执行正在进行」这种看不懂的错误。用户发来新回合时
   * 用这里的 controller 让压缩让位。
   */
  private readonly autoCompactions = new Map<string, AbortController>()
  /**
   * 刚压缩过、还没等到新的用量上报的会话。
   *
   * 压缩成功后原先只是删掉旧快照，但如果这段时间里又读到压缩前的旧规模（例如让位
   * 路径没有清掉基线），就会拿过期数据再压一次——实测出现过 10 毫秒的「空压缩」，
   * 还在会话里留下噪声。这里要求压缩后必须先收到**新**的用量上报才允许重新判定。
   */
  private readonly awaitingFreshUsage = new Set<string>()
  private readonly autoCompactionSettleMs: number
  private readonly autoCompactionThresholdRatio: number
  private readonly autoCompactionRatioOverridden: boolean
  private autoCompactionFailures = 0
  private readonly enabled = new Map<CodingNsCliAdapterId, boolean>()
  private readonly delegatedTargets = new Map<string, readonly CodingNsDelegatedTarget[]>()
  private readonly providerProbeTtlMs: number
  private readonly missingConfirmationDelayMs: number
  private readonly providerProbeTimeoutMs: number
  private readonly providerProbeConcurrency: number
  private readonly probes = new Map<string, Promise<void>>()
  private readonly executingSessions = new Map<string, CodingNsCliAdapterId>()
  private readonly maintenanceAdapters = new Set<string>()
  private readonly archivingSessions = new Set<string>()
  private readonly detectionCache = new Map<CodingNsCliAdapterId, CacheEntry<CodingNsCliDetection>>()
  private readonly detectionRefreshes = new Map<CodingNsCliAdapterId, Promise<CodingNsCliDetection>>()
  private readonly modelCache = new Map<CodingNsCliAdapterId, CacheEntry<CodingNsCliModelCatalog>>()
  private readonly modelFailures = new Map<CodingNsCliAdapterId, CachedFailure>()
  private readonly modelRefreshes = new Map<CodingNsCliAdapterId, Promise<CodingNsCliModelCatalog>>()
  private readonly modelGenerations = new Map<CodingNsCliAdapterId, number>()
  /**
   * 上次构建目录时驱动声明的 Provider 配置指纹。
   *
   * 与安装探测指纹不同：用户在外部工具里切换供应商或登录状态时，CLI 可执行文件
   * 完全没变，`detectionFingerprint` 因此不变，长 TTL 的目录缓存会把旧的账号判定
   * 一直沿用下去——界面就会长期缺少依赖该判定的控件（Codex 官方订阅的 Fast 档位
   * 开关正是如此）。这里按驱动声明的指纹在每次读取目录时校验，配置一变立即失效。
   */
  private readonly catalogFingerprints = new Map<CodingNsCliAdapterId, string>()
  /**
   * 已切到下一个 DSH step、但仍在继续产出 Provider 流的运行。
   *
   * 通用切分由 Registry 持有活迭代器；驱动自行分段的适配器（Codex、Command Code）
   * 把进程和段状态留在驱动内，这里只登记续段意图，用 null 迭代器区分两者。
   */
  private readonly segmentedTurns = new Map<string, {
    readonly adapterId: CodingNsCliAdapterId
    readonly iterator: AsyncIterator<CodingNsAgentEvent> | null
    readonly deferredPeerInput?: CodingNsCliTurnInput
    /** Runtime state required when a driver-owned segment is resumed later. */
    readonly runtimeEnv?: Readonly<Record<string, string>>
    /** A DSH step boundary does not start a new user turn or adopt a saved permission change. */
    readonly permission: CodingNsCliTurnInput['permission']
    /**
     * 被切分的那一轮当时发给 Provider 的提示词。
     *
     * 续段请求通常带着同一句提示词（DSH 只是又走了一次 llm/stream）；一旦不同，
     * 说明用户在 Provider 回合进行中插入了新指令，必须走 steer 而不是静默续读。
     */
    readonly lastPrompt?: string
    /** 最近一次人类用户消息的唯一标识（id / source.rpcId），用于识别文案相同但确属新插话的场景。 */
    readonly lastMessageKey?: string
  }>()
  /** 当前正在执行的外部回合尚未结算的工具集合，用于判断工具期间能否安全提前透传 steer。 */
  private readonly activeToolCalls = new Map<string, Set<string>>()
  /** 工具执行期间已通过实时通道透传给驱动的用户 steer，供下一个 step 边界精确去重。 */
  private readonly liveSteers = new Map<string, Map<string, Promise<boolean>>>()
  private cacheGeneration = 0
  private startupTimer: ReturnType<typeof setTimeout> | undefined
  private readonly lifetime = new AbortController()
  private readonly originalDetections = new Map<CodingNsCliAdapterId, CodingNsCliDriver['detect']>()
  private readonly detectionStates = new Map<CodingNsCliAdapterId, 'running' | 'ready' | 'error'>()
  private readonly detectionTimes = new Map<CodingNsCliAdapterId, string>()
  private disposed = false

  constructor(
    drivers: readonly CodingNsCliDriver[],
    enabled: Readonly<Record<string, boolean>> = {},
    options: {
      readonly sessionStore?: CodingNsCliSessionStore
      readonly nativeSessions?: CodingNsNativeSessionBridge
      readonly providerProbeTtlMs?: number
      readonly missingConfirmationDelayMs?: number
      readonly providerProbeTimeoutMs?: number
      readonly providerProbeConcurrency?: number
      /** @deprecated 检测已改为启动一次和手动刷新，旧 TTL 参数仅兼容调用方。 */
      readonly installedCacheTtlMs?: number
      readonly uninstalledCacheTtlMs?: number
      readonly modelCacheTtlMs?: number
      readonly modelRetryTtlMs?: number
      /** 适配器级最近模型选择的持久化设置。 */
      readonly autoCompactionSettleMs?: number
      readonly autoCompactionThresholdRatio?: number
      readonly settings?: DshHostSettingsScope<CodingNsSettings>
    } = {},
  ) {
    this.sessionStore = options.sessionStore
    this.nativeSessions = options.nativeSessions
    this.settings = options.settings
    this.providerProbeTtlMs = options.providerProbeTtlMs ?? 60_000
    this.missingConfirmationDelayMs = options.missingConfirmationDelayMs ?? 2_000
    this.providerProbeTimeoutMs = Math.max(1, options.providerProbeTimeoutMs ?? 10_000)
    this.providerProbeConcurrency = Math.max(1, Math.floor(options.providerProbeConcurrency ?? 4))
    this.autoCompactionSettleMs = Math.max(0, options.autoCompactionSettleMs ?? AUTO_COMPACTION_SETTLE_MS)
    const ratioOverride = options.autoCompactionThresholdRatio
    this.autoCompactionThresholdRatio = ratioOverride !== undefined && ratioOverride > 0 && ratioOverride <= 1
      ? ratioOverride
      : AUTO_COMPACTION_THRESHOLD_RATIO
    // 显式给了比例（选项或环境变量）时忽略 Provider 原生阈值：调用方明确要求按这个比例判。
    this.autoCompactionRatioOverridden = ratioOverride !== undefined || COMPACTION_RATIO_OVERRIDDEN
    const configuredPreferences = options.settings?.get().agentAdapterPreferences
    const legacyPreferences = options.settings === undefined ? {} : readLegacyImportedAdapterPreferences()
    const mergedPreferences = mergePreferenceRecords(legacyPreferences, configuredPreferences)
    this.syncPreferences(mergedPreferences)
    // DSH 0.1.7 不会把旧 `codingns` 设置段自动映射到 scoped Config entry。
    // 先用旧值恢复当前进程，再把缺失值写入新配置，后续重启即可走正常路径。
    if (options.settings !== undefined && hasMissingPreferences(configuredPreferences, legacyPreferences)) {
      this.persistPreferences()
    }
    for (const driver of drivers) {
      if (this.drivers.has(driver.descriptor.id)) throw new Error(`重复 Agent: ${driver.descriptor.id}`)
      this.drivers.set(driver.descriptor.id, driver)
      // 驱动在模型查询和执行前的自检也必须复用同一缓存，不能绕过注册表反复启动 CLI。
      this.originalDetections.set(driver.descriptor.id, driver.detect)
      driver.detect = () => this.readDetection(driver)
      this.enabled.set(driver.descriptor.id, enabled[driver.descriptor.id] !== false)
    }
    for (const record of this.sessionStore?.list({ includeArchived: true }) ?? []) {
      const {
        dshSessionId: _dshSessionId,
        title: _title,
        cwd: _cwd,
        status: _status,
        providerState: _providerState,
        providerCheckedAt: _providerCheckedAt,
        providerStateReason: _providerStateReason,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        lastError: _lastError,
        ...config
      } = record
      this.sessions.set(record.dshSessionId, config)
    }
  }

  private readonly sessionStore: CodingNsCliSessionStore | undefined
  private readonly nativeSessions: CodingNsNativeSessionBridge | undefined
  private readonly settings: DshHostSettingsScope<CodingNsSettings> | undefined
  private readonly preferences = new Map<CodingNsCliAdapterId, CodingNsCliAdapterPreference>()
  private preferenceWritesPending = 0
  /** 设置服务更新必须按选择顺序落盘；并发 update 会让旧快照覆盖新模型/档位。 */
  private preferenceWriteTail: Promise<void> = Promise.resolve()

  /** 启动让出首屏，只检测一次；模型目录留到首次使用时异步加载。 */
  warmCatalog(): void {
    if (this.disposed || this.startupTimer !== undefined) return
    this.startupTimer = setTimeout(() => {
      for (const driver of this.drivers.values()) void this.readDetection(driver)
    }, 1_000)
    unrefTimer(this.startupTimer)
  }

  /** 普通目录查询只读内存，不等待 CLI，也不触发过期刷新。 */
  async catalog(): Promise<CodingNsCliAdapterDescriptor[]> {
    return [...this.drivers.values()].map((driver) => {
      const id = driver.descriptor.id
      const checkedAt = this.detectionTimes.get(id)
      return {
        ...driver.descriptor, enabled: this.isEnabled(id),
        ...(this.detectionCache.get(id)?.value ?? { installed: false, version: null, command: null }),
        detectionState: this.detectionStates.get(id) ?? 'pending',
        ...(checkedAt === undefined ? {} : { checkedAt }),
      }
    })
  }

  /** 真正执行用户选择时，只等待这些目标的首轮检测，避免把 pending 误判成未安装。 */
  async catalogForUse(adapterIds: readonly CodingNsCliAdapterId[]): Promise<CodingNsCliAdapterDescriptor[]> {
    await Promise.all([...new Set(adapterIds)].map((id) => {
      const driver = this.drivers.get(id)
      return driver === undefined || !this.isEnabled(id) ? undefined : this.readDetection(driver)
    }))
    return this.catalog()
  }

  /** 仅设置页显式重新检测；并发请求合并，已有模型在重新检测后按需刷新。 */
  async refreshCatalog(adapterId?: CodingNsCliAdapterId, options: { readonly afterPending?: boolean } = {}): Promise<CodingNsCliAdapterDescriptor[]> {
    if (this.disposed) throw new Error('Agent 注册表已关闭')
    const drivers = adapterId === undefined ? [...this.drivers.values()] : [this.requireDriver(adapterId)]
    invalidateCommandEnvironment()
    await Promise.all(drivers.map(async (driver) => {
      if (options.afterPending) await this.detectionRefreshes.get(driver.descriptor.id)
      await this.refreshDetection(driver)
      this.invalidateModelCache(driver.descriptor.id)
    }))
    return this.catalog()
  }

  /** Serialize installation changes against active and suspended Agent turns. */
  beginMaintenance(adapterId: string): () => void {
    if (this.disposed) throw new CodingNsRpcError('CODINGNS_CLI_MANAGEMENT_UNAVAILABLE', 'The Agent registry is stopped.')
    this.requireDriver(adapterId)
    if (this.maintenanceAdapters.has(adapterId)
      || [...this.executingSessions.values()].includes(adapterId)
      || [...this.segmentedTurns.values()].some((turn) => turn.adapterId === adapterId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_MANAGEMENT_BUSY', 'Wait for this Agent to finish its active tasks before changing its installation.')
    }
    this.maintenanceAdapters.add(adapterId)
    return () => { this.maintenanceAdapters.delete(adapterId) }
  }

  async models(adapterId: CodingNsCliAdapterId, refresh = false): Promise<CodingNsCliModelCatalog> {
    const driver = this.requireEnabledDriver(adapterId)
    // Provider 配置（供应商、登录方式、默认档位）变化时必须先作废目录，否则
    // 账号级判定会跟着 10 分钟 TTL 一起被沿用，界面上的档位开关等控件长期缺失。
    if (this.invalidateOnCatalogFingerprintChange(adapterId, driver) || (refresh && supportsModelRetry(adapterId))) {
      return this.refreshModels(driver)
    }
    const cached = this.modelCache.get(adapterId)
    if (cached !== undefined) {
      return cached.value
    }
    const failure = this.modelFailures.get(adapterId)
    if (failure !== undefined) {
      throw failure.error
    }
    return this.refreshModels(driver)
  }

  /** 读取当前外部会话绑定 Agent 的 Skill 目录；不把路径或文件内容暴露给 Client。 */
  async listSkills(sessionId: string, options: Omit<CodingNsCliSkillListInput, 'sessionId'> = {}): Promise<readonly CodingNsCliSkillDescriptor[]> {
    const session = this.getSession(sessionId)
    // DSH 原生 Skill 由 DSH 自己的 `skills/list` Remote 提供；外部目录 RPC
    // 对它以及旧 Client 误请求的适配器统一视为空目录，避免能力探测刷错误日志。
    if (session.adapterId === 'dsh') return []
    const driver = this.requireEnabledDriver(session.adapterId)
    if (!driver.descriptor.capabilities?.includes('skills') || typeof driver.listSkills !== 'function') return []
    const storedCwd = this.sessionStore?.get(sessionId)?.cwd
    const cwd = options.cwd ?? storedCwd
    return driver.listSkills({
      sessionId,
      ...(cwd === undefined ? {} : { cwd }),
      ...(options.forceReload === true ? { forceReload: true } : {}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  }

  setEnabled(adapterId: CodingNsCliAdapterId, enabled: boolean): boolean {
    this.requireDriver(adapterId)
    const previous = this.isEnabled(adapterId)
    this.enabled.set(adapterId, enabled)
    if (previous === enabled) return enabled
    return enabled
  }

  applyEnabledSettings(settings: Readonly<Record<string, boolean>> | undefined): void {
    for (const adapterId of this.enabled.keys()) this.setEnabled(adapterId, settings?.[adapterId] !== false)
  }

  isEnabled(adapterId: CodingNsCliAdapterId): boolean {
    return this.enabled.get(adapterId) ?? false
  }

  /** 返回当前启用的外部 Provider 路由，供 DSH 虚拟 Provider 注册使用。 */
  enabledAdapterIds(): readonly CodingNsCliAdapterId[] {
    return [...this.drivers.keys()].filter((adapterId) => this.isEnabled(adapterId))
  }

  enabledSnapshot(): Record<string, boolean> {
    return Object.fromEntries(this.enabled.entries())
  }

  getAdapterDisplayName(adapterId: CodingNsCliAdapterId): string | undefined {
    return this.drivers.get(adapterId)?.descriptor.name
  }

  /**
   * Execute a one-shot, non-persisted headless turn on an installed and enabled external driver.
   * Used for auxiliary Host tasks such as AI role avatar generation without polluting session history.
   */
  async *executeEphemeralTurn(
    adapterId: CodingNsCliAdapterId,
    input: Omit<CodingNsCliTurnInput, 'sessionId'> & { readonly sessionId?: string },
  ): AsyncGenerator<CodingNsAgentEvent> {
    if (this.disposed) {
      throw new CodingNsRpcError('CODINGNS_CLI_UNAVAILABLE', 'The Agent registry is stopped.')
    }
    const driver = this.requireEnabledDriver(adapterId)
    const detection = await this.readDetection(driver)
    if (!detection.installed) {
      throw new CodingNsRpcError(
        'CODINGNS_CLI_NOT_INSTALLED',
        `${driver.descriptor.name} is not installed or unavailable on this host.`,
      )
    }
    const sessionId = input.sessionId?.trim() || `codingns-ephemeral-${randomUUID()}`
    let completed = false
    try {
      for await (const event of driver.executeTurn({ ...input, sessionId })) {
        yield event
      }
      completed = true
    } finally {
      if (!completed) {
        try {
          await driver.interrupt?.(sessionId)
        } catch {
          // Best-effort cleanup for early exit or timeout.
        }
      }
    }
  }

  /**
   * DSH 0.2 的 Team 必须由原生 TeamService 创建 continuable child、mailbox
   * 和 task board。当前外部 CLI 仍是独立进程，不能伪装成原生成员；统一返回
   * 可诊断结果，避免 Client 把普通 CLI 会话误显示成 Team 成员。
   */
  teamDiagnostic(): CodingNsCliTeamDiagnostic {
    return {
      supported: false,
      code: 'DSH_TEAM_NATIVE_UNAVAILABLE',
      message: '当前插件仅提供外部 CLI 会话适配器，尚未接入 DSH 0.2 原生 Agent Team 生命周期。',
    }
  }

  setSession(sessionId: string, config: CodingNsCliSessionConfig, options: { readonly rememberPreference?: boolean; readonly inheritSelection?: boolean } = {}): CodingNsCliSessionConfig {
    if (sessionId.trim() === '') throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', 'sessionId 不能为空')
    // dsh 是 DSH 自带的默认 Agent，不对应一个外部驱动，但仍需要作为会话
    // 配置保存值，方便 Client 从外部 CLI 切回默认 Agent。
    if (config.adapterId !== 'dsh') this.requireEnabledDriver(config.adapterId)
    const storedTeam = this.sessionStore?.get(sessionId)
    const previous = this.sessions.get(sessionId) ?? (storedTeam?.adapterId === config.adapterId ? this.getSession(sessionId) : undefined)
    const sameAdapter = previous?.adapterId === config.adapterId
    if (config.nativeApprovalMode !== undefined && !isNativeApprovalMode(config.adapterId, config.nativeApprovalMode)) {
      throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', 'Unsupported native approval mode')
    }
    if (previous !== undefined && !sameAdapter) this.lastUsages.delete(sessionId)
    const remembered = this.preferences.get(config.adapterId) ?? this.findRememberedPreference(config.adapterId)
    // A resolved child route owns its complete model selection. An omitted
    // effort must remain omitted instead of borrowing another model's choice.
    const previousSelection = options.inheritSelection === false ? undefined : sameAdapter ? previous : undefined
    const ownsNativeTeamSelection = config.adapterId === 'dsh' && Boolean(config.teamId ?? previous?.teamId)
    const rememberedSelection = options.inheritSelection === false || ownsNativeTeamSelection ? undefined : remembered
    // Only a new binding may borrow a remembered mode. Old sessions and subagents/team children stay isolated.
    const isolated = config.teamId || previous?.teamId || config.origin === 'subagent' || previous?.origin === 'subagent'
    const nativeApprovalMode = config.nativeApprovalMode ?? (sameAdapter ? previousSelection?.nativeApprovalMode : isolated ? undefined : rememberedSelection?.nativeApprovalMode)
    const providerSessionId = config.providerSessionId?.trim()
    const providerIdentityChanged = providerSessionId !== undefined
      && providerSessionId !== previous?.providerSessionId
    const zcodeReplyLanguage = config.zcodeReplyLanguage ?? (sameAdapter ? previous?.zcodeReplyLanguage : undefined)
    const antigravityOrchestrator = config.antigravityOrchestrator ?? (sameAdapter ? previous?.antigravityOrchestrator : undefined)
    const normalized = {
      adapterId: config.adapterId,
      ...(nativeApprovalMode === undefined ? {} : { nativeApprovalMode }),
      ...(config.modelId?.trim()
        ? { modelId: config.modelId.trim() }
        : previousSelection?.modelId
          ? { modelId: previousSelection.modelId }
          : rememberedSelection?.modelId
            ? { modelId: rememberedSelection.modelId }
            : {}),
      ...(config.effortId?.trim()
        ? { effortId: config.effortId.trim() }
        : previousSelection?.effortId
          ? { effortId: previousSelection.effortId }
          : rememberedSelection?.effortId
            ? { effortId: rememberedSelection.effortId }
            : {}),
      // 服务档位是“显式选择”而不是“可回退的最近值”：`default` 表示标准速度，
      // 与 undefined（Host 没有该选择）语义不同，必须原样保留，不能被记忆值覆盖。
      ...(config.serviceTierId?.trim()
        ? { serviceTierId: config.serviceTierId.trim() }
        : previousSelection?.serviceTierId
          ? { serviceTierId: previousSelection.serviceTierId }
          : rememberedSelection?.serviceTierId
            ? { serviceTierId: rememberedSelection.serviceTierId }
            : {}),
      ...(config.translationEnabled !== undefined
        ? { translationEnabled: config.translationEnabled }
        : sameAdapter && previous?.translationEnabled !== undefined
          ? { translationEnabled: previous.translationEnabled }
          : remembered?.translationEnabled !== undefined
            ? { translationEnabled: remembered.translationEnabled }
            : {}),
      ...(config.providerId?.trim()
        ? { providerId: config.providerId.trim() }
        : sameAdapter && previous?.providerId
          ? { providerId: previous.providerId }
          : {}),
      ...(config.adapterId === 'zcode' && zcodeReplyLanguage !== undefined
        ? { zcodeReplyLanguage }
        : {}),
      ...(config.adapterId === 'antigravity' && antigravityOrchestrator !== undefined ? { antigravityOrchestrator } : {}),
      ...(providerSessionId ? { providerSessionId } : sameAdapter && previous?.providerSessionId ? { providerSessionId: previous.providerSessionId } : {}),
      ...(config.rawStoreRef?.trim()
        ? { rawStoreRef: config.rawStoreRef.trim() }
        : sameAdapter && !providerIdentityChanged && previous?.rawStoreRef
          ? { rawStoreRef: previous.rawStoreRef }
          : {}),
      ...(config.parentSessionId?.trim()
        ? { parentSessionId: config.parentSessionId.trim() }
        : sameAdapter && previous?.parentSessionId ? { parentSessionId: previous.parentSessionId } : {}),
      ...(config.origin === 'user' || config.origin === 'subagent' || config.origin === 'plugin'
        ? { origin: config.origin }
        : sameAdapter && previous?.origin ? { origin: previous.origin } : {}),
      ...(config.delegationDepth !== undefined && Number.isSafeInteger(config.delegationDepth) && config.delegationDepth >= 0
        ? { delegationDepth: config.delegationDepth }
        : sameAdapter && previous?.delegationDepth !== undefined ? { delegationDepth: previous.delegationDepth } : {}),
      ...(config.continuationId?.trim()
        ? { continuationId: config.continuationId.trim() }
        : sameAdapter && previous?.continuationId ? { continuationId: previous.continuationId } : {}),
      ...(config.teamId?.trim()
        ? { teamId: config.teamId.trim() }
        : sameAdapter && previous?.teamId ? { teamId: previous.teamId } : {}),
      ...(config.teamMemberId?.trim()
        ? { teamMemberId: config.teamMemberId.trim() }
        : sameAdapter && previous?.teamMemberId ? { teamMemberId: previous.teamMemberId } : {}),
      ...(config.credentialRefs !== undefined
        ? { credentialRefs: config.credentialRefs }
        : sameAdapter && previous?.credentialRefs !== undefined ? { credentialRefs: previous.credentialRefs } : {}),
      ...(config.delegatedTargets !== undefined
        ? (config.delegatedTargets.length > 0 ? { delegatedTargets: config.delegatedTargets } : {})
        : (previous?.delegatedTargets ?? this.delegatedTargets.get(sessionId)) !== undefined
          && (previous?.delegatedTargets ?? this.delegatedTargets.get(sessionId))!.length > 0
          ? { delegatedTargets: (previous?.delegatedTargets ?? this.delegatedTargets.get(sessionId))! }
          : {}),
      ...(config.roleSlug === ''
        ? {}
        : config.roleSlug !== undefined
          ? {
              roleSlug: config.roleSlug,
              ...(config.roleSnapshot !== undefined
                ? { roleSnapshot: config.roleSnapshot }
                : previous?.roleSlug === config.roleSlug && previous.roleSnapshot !== undefined
                  ? { roleSnapshot: previous.roleSnapshot }
                  : {}),
              ...(config.roleInstructionsDelivered === true
                ? { roleInstructionsDelivered: true }
                : previous?.roleSlug === config.roleSlug && !providerIdentityChanged && previous.roleInstructionsDelivered === true
                  ? { roleInstructionsDelivered: true }
                  : {}),
            }
          : sameAdapter && previous?.roleSlug !== undefined
            ? {
                roleSlug: previous.roleSlug,
                ...(previous.roleSnapshot !== undefined ? { roleSnapshot: previous.roleSnapshot } : {}),
                ...(config.roleInstructionsDelivered === true || (!providerIdentityChanged && previous.roleInstructionsDelivered === true)
                  ? { roleInstructionsDelivered: true }
                  : {}),
              }
            : {}),
    }
    this.sessions.set(sessionId, normalized)
    this.sessionStore?.upsert(sessionId, {
      ...normalized,
      ...(config.roleSlug === '' ? { roleSlug: '' } : {}),
    })
    if (options.rememberPreference !== false && normalized.teamId === undefined && normalized.parentSessionId === undefined && normalized.origin !== 'subagent' && normalized.roleSlug === undefined) {
      const modeSelected = config.nativeApprovalMode !== undefined && (!sameAdapter || config.nativeApprovalMode !== previous?.nativeApprovalMode)
      this.rememberPreference(config.adapterId, normalized, config.adapterId !== 'antigravity' || modeSelected)
    }
    return normalized
  }

  /** 设置服务变更后重新载入适配器级默认选择。 */
  syncPreferences(value: Readonly<Record<string, CodingNsCliAdapterPreference>> | undefined): void {
    if (value === undefined || this.preferenceWritesPending > 0) return
    // 0.1.7 ConfigForms 在 entry 重新描述的瞬间可能只返回默认空字典；
    // 不能让这次短暂快照抹掉当前进程已经恢复的选择。
    if (Object.keys(value).length === 0 && this.preferences.size > 0) return
    this.preferences.clear()
    for (const [rawAdapterId, preference] of Object.entries(value)) {
      const adapterId = rawAdapterId === 'codebuddy-cn' ? 'codebuddy' : rawAdapterId
      const modelId = preference?.modelId?.trim()
      const effortId = preference?.effortId?.trim()
      const serviceTierId = preference?.serviceTierId?.trim()
      const nativeApprovalMode = isNativeApprovalMode(adapterId, preference?.nativeApprovalMode) ? preference.nativeApprovalMode : undefined
      if (modelId === undefined && effortId === undefined && serviceTierId === undefined && preference?.translationEnabled === undefined && nativeApprovalMode === undefined) continue
      this.preferences.set(adapterId, {
        ...(modelId ? { modelId } : {}),
        ...(effortId ? { effortId } : {}),
        ...(serviceTierId ? { serviceTierId } : {}),
        ...(preference.translationEnabled === undefined ? {} : { translationEnabled: preference.translationEnabled }),
        ...(nativeApprovalMode === undefined ? {} : { nativeApprovalMode }),
      })
    }
  }

  private findRememberedPreference(adapterId: CodingNsCliAdapterId): CodingNsCliAdapterPreference | undefined {
    const records = this.sessionStore?.list({ includeArchived: true, adapterId }).filter(record => record.teamId === undefined && record.parentSessionId === undefined && record.origin !== 'subagent' && record.roleSlug === undefined) ?? []
    for (const record of records) {
      if (record.modelId !== undefined || record.effortId !== undefined || record.serviceTierId !== undefined || record.translationEnabled !== undefined || record.nativeApprovalMode !== undefined) {
        const preference = {
          ...(record.modelId ? { modelId: record.modelId } : {}),
          ...(record.effortId ? { effortId: record.effortId } : {}),
          ...(record.serviceTierId ? { serviceTierId: record.serviceTierId } : {}),
          ...(record.translationEnabled === undefined ? {} : { translationEnabled: record.translationEnabled }),
          ...(record.nativeApprovalMode === undefined ? {} : { nativeApprovalMode: record.nativeApprovalMode }),
        }
        this.preferences.set(adapterId, preference)
        return preference
      }
    }
    return undefined
  }

  private rememberPreference(adapterId: CodingNsCliAdapterId, config: CodingNsCliSessionConfig, rememberMode = true): void {
    const previous = this.preferences.get(adapterId)
    const modelId = config.modelId?.trim() || previous?.modelId
    const effortId = config.effortId?.trim() || previous?.effortId
    const serviceTierId = config.serviceTierId?.trim() || previous?.serviceTierId
    const translationEnabled = config.translationEnabled ?? previous?.translationEnabled
    const nativeApprovalMode = (rememberMode ? config.nativeApprovalMode : undefined) ?? previous?.nativeApprovalMode
    if (previous?.modelId === modelId && previous?.effortId === effortId && previous?.serviceTierId === serviceTierId && previous?.translationEnabled === translationEnabled && previous?.nativeApprovalMode === nativeApprovalMode) return
    const preference = {
      ...previous,
      ...(modelId ? { modelId } : {}),
      ...(effortId ? { effortId } : {}),
      ...(serviceTierId ? { serviceTierId } : {}),
      ...(translationEnabled === undefined ? {} : { translationEnabled }),
      ...(nativeApprovalMode === undefined ? {} : { nativeApprovalMode }),
    }
    this.preferences.set(adapterId, preference)
    this.persistPreferences()
  }

  private persistPreferences(): void {
    if (this.settings === undefined) return
    const snapshot = preferenceSnapshot(this.preferences)
    this.preferenceWritesPending += 1
    this.preferenceWriteTail = this.preferenceWriteTail
      .catch(() => undefined)
      .then(() => this.settings!.update({ agentAdapterPreferences: snapshot }))
      .catch(() => undefined)
      .finally(() => { this.preferenceWritesPending -= 1 })
  }

  /**
   * 会话索引。迁移 fork 子会话的继承绑定需要在 Registry 外部补写记录，
   * 因此这里暴露只读引用，避免调用方自己再建一份索引。
   */
  get sessionRecords(): CodingNsCliSessionStore | undefined {
    return this.sessionStore
  }

  /** Record accepted /delegate targets for this session so later turns and restarts can reuse the same Agent. */
  recordDelegatedTargets(sessionId: string, targets: readonly CodingNsDelegatedTarget[]): void {
    const id = sessionId.trim()
    if (id === '' || targets.length === 0) return
    const merged = new Map<string, string | undefined>()
    for (const existing of this.delegatedTargets.get(id) ?? this.sessionStore?.get(id)?.delegatedTargets ?? []) {
      const adapterId = existing.adapterId.trim()
      if (adapterId !== '') merged.set(adapterId, existing.modelId?.trim() || undefined)
    }
    for (const target of targets) {
      const adapterId = target.adapterId.trim()
      if (adapterId === '') continue
      merged.set(adapterId, target.modelId?.trim() || undefined)
    }
    if (merged.size === 0) return
    const next: readonly CodingNsDelegatedTarget[] = [...merged.entries()].map(([adapterId, modelId]) => (
      modelId === undefined ? { adapterId } : { adapterId, modelId }
    ))
    this.delegatedTargets.set(id, next)
    const current = this.sessions.get(id)
    if (current !== undefined) this.sessions.set(id, { ...current, delegatedTargets: next })
    const stored = this.sessionStore?.get(id)
    if (stored !== undefined) this.sessionStore!.upsert(id, { ...stored, delegatedTargets: next })
  }

  /** Return all targets delegated in this session (persisted /delegate grants plus persisted subagent children). */
  getDelegatedTargets(sessionId: string): readonly CodingNsDelegatedTarget[] {
    const id = sessionId.trim()
    if (id === '') return []
    const byAdapter = new Map<string, string | undefined>()
    const addTarget = (adapterId: string, modelId?: string, overwrite = true): void => {
      const normalized = adapterId.trim()
      if (normalized === '') return
      if (!overwrite && byAdapter.has(normalized)) return
      const normalizedModel = modelId?.trim() || undefined
      byAdapter.set(normalized, normalizedModel)
    }
    for (const target of this.sessionStore?.get(id)?.delegatedTargets ?? []) {
      addTarget(target.adapterId, target.modelId, true)
    }
    for (const target of this.delegatedTargets.get(id) ?? []) {
      addTarget(target.adapterId, target.modelId, true)
    }
    for (const record of this.sessionStore?.list({ includeArchived: true }) ?? []) {
      if (record.origin === 'subagent' && record.parentSessionId === id) {
        addTarget(record.adapterId, record.modelId, false)
      }
    }
    return [...byAdapter.entries()].map(([adapterId, modelId]) => (
      modelId === undefined ? { adapterId } : { adapterId, modelId }
    ))
  }

  /** 读取宿主原生 Session；身份判断必须优先使用其 header。 */
  nativeSession(sessionId: string): unknown | undefined {
    try { return this.nativeSessions?.get(sessionId) }
    catch { return undefined }
  }

  getSession(sessionId: string): CodingNsCliSessionConfig {
    const teamRecord = this.sessions.get(sessionId) ?? this.sessionStore?.get(sessionId)
    if (teamRecord?.teamId && teamRecord.adapterId !== 'dsh' && !this.isEnabled(teamRecord.adapterId)) {
      throw new CodingNsRpcError('TEAM_ADAPTER_UNAVAILABLE', 'The Team participant adapter is disabled.')
    }
    const session = this.sessions.get(sessionId)
    if (session !== undefined && (session.adapterId === 'dsh' || this.isEnabled(session.adapterId))) {
      if (session.adapterId === 'dsh') return mergeDshNativeSelection(
        session,
        this.nativeSessions?.get(sessionId),
        this.nativeSessions?.modelSelection?.(sessionId),
      )
      // Provider 绑定可能在 llm/stream 的 session-binding 事件中先写入持久化索引，
      // 而旧的内存配置仍被页面复用；补齐缺失字段，避免续接时重新开空会话。
      return { ...mergeStoredSessionFields(session, this.sessionStore?.get(sessionId)), ...lastUsageField(this.lastUsages.get(sessionId)) }
    }
    // 迁移可能在 Registry 构造之后才完成（用户点击打开旧会话、或 fork 子会话
    // 刚被加载）。此时必须读取 SessionStore，否则子会话会被当成 DSH 主会话，
    // 用户看到的仍是“默认 DSH Agent”。
    const stored = this.sessionStore?.get(sessionId)
    if (stored !== undefined && (stored.adapterId === 'dsh' ? stored.teamId !== undefined : this.isEnabled(stored.adapterId))) {
      const config: CodingNsCliSessionConfig = {
        adapterId: stored.adapterId,
        ...(stored.nativeApprovalMode === undefined ? {} : { nativeApprovalMode: stored.nativeApprovalMode }),
        ...(stored.modelId === undefined ? {} : { modelId: stored.modelId }),
        ...(stored.effortId === undefined ? {} : { effortId: stored.effortId }),
        ...(stored.serviceTierId === undefined ? {} : { serviceTierId: stored.serviceTierId }),
        ...(stored.translationEnabled === undefined ? {} : { translationEnabled: stored.translationEnabled }),
        ...(stored.zcodeReplyLanguage === undefined ? {} : { zcodeReplyLanguage: stored.zcodeReplyLanguage }),
        ...(stored.antigravityOrchestrator === undefined ? {} : { antigravityOrchestrator: stored.antigravityOrchestrator }),
        ...(stored.providerId === undefined ? {} : { providerId: stored.providerId }),
        ...(stored.providerSessionId === undefined ? {} : { providerSessionId: stored.providerSessionId }),
        ...(stored.rawStoreRef === undefined ? {} : { rawStoreRef: stored.rawStoreRef }),
        ...(stored.parentSessionId === undefined ? {} : { parentSessionId: stored.parentSessionId }),
        ...(stored.origin === undefined ? {} : { origin: stored.origin }),
        ...(stored.teamId === undefined ? {} : { teamId: stored.teamId }),
        ...(stored.teamMemberId === undefined ? {} : { teamMemberId: stored.teamMemberId }),
        ...(stored.credentialRefs === undefined ? {} : { credentialRefs: stored.credentialRefs }),
        ...(stored.delegatedTargets === undefined || stored.delegatedTargets.length === 0 ? {} : { delegatedTargets: stored.delegatedTargets }),
      }
      this.sessions.set(sessionId, config)
      return { ...config, ...lastUsageField(this.lastUsages.get(sessionId)) }
    }
    const remembered = this.preferences.get('dsh') ?? this.findRememberedPreference('dsh')
    return mergeDshNativeSelection({
      adapterId: 'dsh',
      ...(remembered?.modelId ? { modelId: remembered.modelId } : {}),
      ...(remembered?.effortId ? { effortId: remembered.effortId } : {}),
      ...(remembered?.serviceTierId ? { serviceTierId: remembered.serviceTierId } : {}),
      // 原生会话没有插件会话索引，翻译开关按适配器偏好持久化并在这里回读。
      ...(remembered?.translationEnabled === undefined ? {} : { translationEnabled: remembered.translationEnabled }),
    }, this.nativeSessions?.get(sessionId), this.nativeSessions?.modelSelection?.(sessionId))
  }

  /** 只有已验证能维护连续事件流的驱动，Host 才把工具边界映射到 DSH step。 */
  supportsSegmentedTurns(adapterId: CodingNsCliAdapterId): boolean {
    const driver = this.drivers.get(adapterId)
    return driver?.supportsSegmentedTurns === true || driver?.supportsStreamStepSplitting === true
  }

  /** Qoder 等 ACP 驱动由 Registry 挂起同一个迭代器完成通用工具分步。 */
  supportsToolStepSplitting(adapterId: CodingNsCliAdapterId): boolean {
    return this.drivers.get(adapterId)?.supportsToolStepSplitting === true
  }

  /** Whether the driver already seeds its first unbound turn from `input.messages`. */
  inheritsHistoryFromMessages(adapterId: CodingNsCliAdapterId): boolean {
    return this.drivers.get(adapterId)?.inheritsHistoryFromMessages === true
  }

  /**
   * Best-effort native provider session fork used at DSH `session/fork` time.
   * Failures return `null` so DSH fork never breaks and the child falls back to
   * inherited-history handoff on its first turn.
   */
  async forkProviderSessionBinding(
    adapterId: CodingNsCliAdapterId,
    input: CodingNsCliSessionForkInput,
  ): Promise<CodingNsCliSessionForkResult | null> {
    if (this.disposed || !this.isEnabled(adapterId)) return null
    const driver = this.drivers.get(adapterId)
    if (driver === undefined || typeof driver.forkProviderSession !== 'function') return null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    const signal = input.signal === undefined
      ? AbortSignal.any([controller.signal, this.lifetime.signal])
      : AbortSignal.any([input.signal, controller.signal, this.lifetime.signal])
    try {
      const result = await driver.forkProviderSession({ ...input, signal })
      const providerSessionId = result?.providerSessionId?.trim()
      if (!providerSessionId) return null
      if (input.providerSessionId?.trim() && providerSessionId === input.providerSessionId.trim()) return null
      const rawStoreRef = result?.rawStoreRef?.trim()
      if (rawStoreRef && input.rawStoreRef?.trim() && rawStoreRef === input.rawStoreRef.trim()) return null
      return {
        providerSessionId,
        ...(rawStoreRef ? { rawStoreRef } : {}),
      }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  supportsCompaction(sessionId: string): boolean {
    return this.supportsCompactionFor(this.getSession(sessionId).adapterId, sessionId)
  }

  /**
   * 驱动能力判断。
   *
   * 绑定尚未建立时也可能没有会话记录，此时按适配器直接判断，避免把「刚开的新会话」
   * 误判成不支持压缩。
   */
  private supportsCompactionFor(adapterId: CodingNsCliAdapterId, sessionId: string): boolean {
    const driver = this.drivers.get(adapterId) ?? this.drivers.get(this.getSession(sessionId).adapterId)
    return typeof driver?.compact === 'function'
  }

  /** Shares the execution lock with normal turns, installation and suspended steps. */
  async compact(sessionId: string, cwd: string | undefined, signal: AbortSignal, sourceCommandId?: string): Promise<CodingNsCliCompactionResult> {
    signal.throwIfAborted()
    if (this.disposed) throw new CodingNsRpcError('CODINGNS_CLI_UNAVAILABLE', 'Agent adapters have been stopped.')
    const config = this.getSession(sessionId)
    const driver = this.requireEnabledDriver(config.adapterId)
    if (!driver.compact) throw new CodingNsRpcError('CODINGNS_CLI_UNSUPPORTED', 'Native compaction is unavailable for this Agent.')
    if (this.executingSessions.has(sessionId) || this.segmentedTurns.has(sessionId)
      || this.maintenanceAdapters.has(config.adapterId) || this.archivingSessions.has(sessionId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_MANAGEMENT_BUSY', 'The Agent or session is busy.')
    }
    if (!config.providerSessionId) throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', 'There is no provider conversation to compact yet.')
    this.executingSessions.set(sessionId, config.adapterId)
    let sourceEventSeq: number | undefined
    try {
      const result = await driver.compact({
        sessionId, providerSessionId: config.providerSessionId,
        ...(cwd === undefined ? {} : { cwd }),
        ...(config.modelId === undefined ? {} : { modelId: config.modelId }),
        ...(config.effortId === undefined ? {} : { effortId: config.effortId }),
        signal: AbortSignal.any([signal, this.lifetime.signal]),
        onCompactionEvent: event => {
          try {
            const bridge = this.nativeSessions
            if (!bridge?.appendCompactionEvent?.(sessionId, { ...event,
              provider: event.provider ?? config.adapterId, model: event.model ?? config.modelId ?? config.adapterId,
              ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
            })) return
            if (event.phase === 'summary') {
              const session = bridge.get(sessionId) as { snapshotEvents?(): readonly unknown[] } | undefined
              const summary = [...session?.snapshotEvents?.() ?? []].reverse().find(candidate => isRecord(candidate)
                && candidate.type === 'compaction/summary' && isRecord(candidate.data)
                && candidate.data.compactionId === event.compactionId)
              if (isRecord(summary) && typeof summary.seq === 'number') sourceEventSeq = summary.seq
            }
          } catch { /* Display projection must not interrupt native maintenance. */ }
        },
      })
      // Until the next real usage report, do not present pre-compaction usage as current.
      if (result.compacted) {
        this.lastUsages.delete(sessionId)
        this.awaitingFreshUsage.add(sessionId)
      }
      return { ...result, ...(sourceEventSeq === undefined ? {} : { sourceEventSeq }) }
    } finally {
      this.executingSessions.delete(sessionId)
    }
  }

  /** 供原生 Subagent Provider 执行首轮；不创建普通外部会话索引。 */
  async *runSubagentTurn(input: CodingNsCliTurnInput & { readonly adapterId: CodingNsCliAdapterId }): AsyncIterable<CodingNsAgentEvent> {
    if (this.maintenanceAdapters.has(input.adapterId) || this.executingSessions.has(input.sessionId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_MANAGEMENT_BUSY', 'This Agent or session is already busy.')
    }
    const driver = this.requireEnabledDriver(input.adapterId)
    this.executingSessions.set(input.sessionId, input.adapterId)
    try { yield* driver.executeTurn(withCodexContextWindow(input, input.adapterId)) }
    finally { this.executingSessions.delete(input.sessionId) }
  }

  /** 子会话 Provider 绑定完成后立即落盘，确保冷恢复不会丢失适配器身份。 */
  async flushSessionBindings(): Promise<void> {
    await this.sessionStore?.flush()
  }

  async *execute(input: CodingNsCliTurnInput & { readonly adapterId: CodingNsCliAdapterId }, sessionTitle?: string, beforeDispatch?: () => void): AsyncIterable<CodingNsAgentEvent> {
    if (this.maintenanceAdapters.has(input.adapterId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_MANAGEMENT_BUSY', 'This Agent is being installed or updated. Wait for it to finish.')
    }
    const driver = this.requireEnabledDriver(input.adapterId)
    let driverInput = withTurnPermission(withCodexContextWindow(input, input.adapterId), input.permission)
    if (this.archivingSessions.has(input.sessionId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', '外部会话正在归档，不能开始新一轮执行')
    }
    const pendingTimer = this.autoCompactionTimers.get(input.sessionId)
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer)
      this.autoCompactionTimers.delete(input.sessionId)
    }
    await this.awaitAutoCompaction(input.sessionId, input.signal)
    if (input.signal?.aborted || this.disposed) { yield { type: 'finish', reason: 'cancel' }; return }
    if (this.maintenanceAdapters.has(input.adapterId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_MANAGEMENT_BUSY', 'Wait for this Agent’s installation change to finish.')
    }
    if (this.executingSessions.has(input.sessionId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', '外部会话已有一轮执行正在进行')
    }
    this.executingSessions.set(input.sessionId, input.adapterId)
    const previous = this.sessions.get(input.sessionId) ?? this.sessionStore?.get(input.sessionId)
    if (previous !== undefined && previous.adapterId !== input.adapterId) this.lastUsages.delete(input.sessionId)
    let current = {
      ...(previous ?? { adapterId: input.adapterId }),
      ...(input.modelId?.trim() ? { modelId: input.modelId.trim() } : {}),
      ...(input.effortId?.trim() ? { effortId: input.effortId.trim() } : {}),
      ...(input.serviceTierId?.trim() ? { serviceTierId: input.serviceTierId.trim() } : {}),
      ...(input.translationEnabled !== undefined ? { translationEnabled: input.translationEnabled } : {}),
      // 续接请求自身带有 Provider 身份时必须写回当前内存配置；否则首轮
      // 恰好发生在页面恢复/迁移窗口内，会在下一轮丢失 --resume 所需的 ID。
      ...(input.providerSessionId?.trim() ? { providerSessionId: input.providerSessionId.trim() } : {}),
      ...(input.rawStoreRef?.trim() ? { rawStoreRef: input.rawStoreRef.trim() } : {}),
    }
    // 除了 Client 的 session/set，Host 内部和未来的调用方也可能直接执行一轮。
    // 最近使用应由真实执行参数更新，不能依赖某个 UI 一定先发 RPC。
    // A role's preset belongs to this session, even when the driver sends the model on every turn.
    if (current.teamId === undefined && current.roleSlug === undefined && input.externalTurnId === undefined) {
      this.rememberPreference(input.adapterId, input)
    }
    // 手动 next() 不会自动转发外层的 return()；本轮持有的迭代器必须在 finally 关闭。
    // 只有显式交给 segmentedTurns 的流才能跨 DSH step 保留。
    let iterator: AsyncIterator<CodingNsAgentEvent> | undefined
    let nativeSessionReady = false
    const pendingToolCalls = new Set<string>()
    this.activeToolCalls.set(input.sessionId, pendingToolCalls)
    try {
      const stored = this.sessionStore?.get(input.sessionId)
      if (stored?.status === 'archived') {
        throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', '外部会话已归档，不能继续执行')
      }
      if (input.externalTurnId === undefined && stored !== undefined && (stored.providerSessionId !== undefined || stored.rawStoreRef !== undefined)) {
        await this.refreshProviderState(stored, true)
        if (this.sessionStore?.get(input.sessionId)?.providerState === 'missing') {
          throw new CodingNsRpcError('CODINGNS_CLI_SESSION_MISSING', '外部 Agent 原始会话已删除，无法继续恢复')
        }
      }
      const suspended = this.segmentedTurns.get(input.sessionId)
      const internalContinuation = !input.peerInput && hasNativeStepNoticeInput(input.messages)
      const currentMessageKey = internalContinuation ? undefined : latestHumanMessageKey(input.messages)
      let alreadySteered = input.steerAlreadyDelivered === true
      if (!alreadySteered && currentMessageKey !== undefined) {
        const sessionLiveSteers = this.liveSteers.get(input.sessionId)
        const pendingLive = sessionLiveSteers?.get(currentMessageKey)
        if (pendingLive !== undefined) {
          sessionLiveSteers?.delete(currentMessageKey)
          if (sessionLiveSteers?.size === 0) this.liveSteers.delete(input.sessionId)
          if (await pendingLive) {
            alreadySteered = true
            driverInput = { ...driverInput, steerAlreadyDelivered: true }
          }
        }
      }
      const hasNewUserMessage = suspended !== undefined && (
        currentMessageKey !== undefined && suspended.lastMessageKey !== undefined
          ? currentMessageKey !== suspended.lastMessageKey
          : suspended.lastPrompt !== undefined && input.prompt !== suspended.lastPrompt
      )
      const changedPrompt = suspended?.adapterId === input.adapterId
        && !input.peerInput
        && !internalContinuation
        && !alreadySteered
        && input.prompt.trim() !== ''
        && hasNewUserMessage
      let restartForSteer = false
      if (changedPrompt && suspended !== undefined) {
        if (driver.steer !== undefined && suspended.iterator !== null) {
          // Pi、ZCode 等流式/工具分步且具备原生 steer 通道的驱动：直接向活跃进程透传。
          // 若旧回合恰好在切换窗口结束（无活跃回合），退回干净重开新回合，绝不吞消息。
          beforeDispatch?.()
          try {
            await driver.steer(input.sessionId, input.prompt, input.attachments)
          } catch (error) {
            if (isNoActiveTurnSteerError(error)) restartForSteer = true
            else throw error
          }
        } else if (driver.steer === undefined) {
          // Claude Code、OpenCode、Grok、CodeBuddy、Qoder、Antigravity、Cursor、Kiro、Command Code 等
          // 无原生 steer 接口的分段驱动：在干净的工具边界中止旧分段，保留 providerSessionId 以新指令重开。
          restartForSteer = true
        }
      }
      if (restartForSteer && suspended !== undefined) {
        this.segmentedTurns.delete(input.sessionId)
        this.liveSteers.delete(input.sessionId)
        if (suspended.iterator !== null) await closeAgentIterator(suspended.iterator)
        else {
          try { driver.discardSegmentedTurn?.(input.sessionId) } catch { /* 清理旧分段失败不阻断转向新回合 */ }
        }
        try { await driver.interrupt?.(input.sessionId) } catch { /* 旧回合可能已自然结束 */ }
      }
      const resumingSegmentedTurn = !restartForSteer && suspended?.adapterId === input.adapterId
      if (resumingSegmentedTurn && suspended !== undefined) driverInput = withTurnPermission(driverInput, suspended.permission)
      const preserveSuspendedUserInput = internalContinuation || (resumingSegmentedTurn && input.peerInput === true)
      let effectivePrompt = preserveSuspendedUserInput && suspended?.lastPrompt !== undefined ? suspended.lastPrompt : input.prompt
      let effectiveMessageKey = preserveSuspendedUserInput && suspended?.lastMessageKey !== undefined ? suspended.lastMessageKey : currentMessageKey
      let deferredPeerInput = resumingSegmentedTurn ? suspended?.deferredPeerInput : undefined
      if (resumingSegmentedTurn && input.peerInput) {
        // ZCode's explicit user steer may stop the current turn. Peer input still waits for it.
        const steerPeer = input.adapterId === 'zcode' ? undefined : driver.steer
        if (suspended?.iterator !== null && steerPeer !== undefined) {
          beforeDispatch?.()
          await steerPeer.call(driver, input.sessionId, input.prompt, input.attachments)
        } else if (steerPeer === undefined) {
          deferredPeerInput = deferredPeerInput ? {
            ...input, prompt: `${deferredPeerInput.prompt}\n\n${input.prompt}`,
            attachments: [...(deferredPeerInput.attachments ?? []), ...(input.attachments ?? [])],
          } : input
        }
      }
      // 驱动自行分段时，续段必须由 Host 显式声明；驱动不能靠猜输入形状决定是否
      // 复用旧进程，否则注入失败后的新用户消息会被拼进上一次运行。
      const resumingDriverTurn = resumingSegmentedTurn && suspended !== undefined && suspended.iterator === null
      const resumedDriverInput = resumingDriverTurn && suspended?.runtimeEnv !== undefined
        ? {
            ...driverInput,
            // A segmented turn keeps its original execution context. Combining a
            // refreshed broker token with the old endpoint (or vice versa) can
            // invalidate credentials midway through the same provider turn.
            runtimeEnv: suspended.runtimeEnv,
          }
        : driverInput
      if (resumingDriverTurn) this.segmentedTurns.delete(input.sessionId)
      const refreshed = this.sessions.get(input.sessionId)
      if (refreshed !== previous && refreshed?.adapterId === current.adapterId) current = { ...current, ...refreshed }
      this.sessions.set(input.sessionId, current)
      this.sessionStore?.upsert(input.sessionId, {
        ...current,
        adapterId: input.adapterId,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        status: 'active',
        ...(resumingSegmentedTurn || restartForSteer || input.externalTurnId !== undefined ? {} : {
          title: sessionTitle ?? parseDelegationInstruction(input.prompt)?.task ?? input.prompt,
        }),
      })
      // Agent Loop 通常已经创建了同名 DSH 原生会话；直接调用 Registry 时才按需补建。
      // 原生服务失败不能阻断外部 Agent，消息仍由现有 llm/stream 链路处理。
      try { nativeSessionReady = await this.nativeSessions?.ensure(input.sessionId, input.cwd) === input.sessionId } catch { /* Optional native projection is unavailable. */ }
      // Check before launch without changing the native policy for the whole turn.
      if (!resumingSegmentedTurn && !restartForSteer && driverInput.permission?.nativeApprovalMode === 'full-access-confirm'
        && this.nativeSessions?.supportsInteractiveApproval?.(input.sessionId) !== true) {
        throw new CodingNsRpcError('CODINGNS_CLI_APPROVAL_UNAVAILABLE', 'DSH interactive approval is unavailable. Select another approval mode or restore the approval service.')
      }
      // 每轮都写入稳定的适配器身份。旧日志只有通用 codingns-external 标记，
      // 这条 request/context 是升级后自动迁移时唯一可靠的回填依据。
      try {
        const contextWindow = input.adapterId === 'codex'
          ? driverInput.modelContextWindow
          : input.adapterId === 'command-code'
            ? knownCommandCodeContextWindow(input.modelId)
            : input.adapterId === 'antigravity'
              ? knownAntigravityContextWindow(input.modelId)
              : input.adapterId === 'opencode'
                ? knownOpenCodeContextWindow(input.modelId)
                : input.adapterId === 'claude-code'
                  ? knownClaudeContextWindow(input.modelId)
                : undefined
        if (nativeSessionReady) this.nativeSessions?.appendRequestContext?.(input.sessionId, {
          provider: toCliProviderId(input.adapterId),
          model: input.modelId ?? input.adapterId,
          ...(contextWindow === undefined ? {} : { contextWindow, confirmed: true, source: 'catalog' as const }),
        })
      } catch { /* 原生历史写入失败不应阻断外部 Agent */ }
      if (suspended !== undefined && suspended.adapterId !== input.adapterId) {
        this.segmentedTurns.delete(input.sessionId)
        this.liveSteers.delete(input.sessionId)
        if (suspended.iterator !== null) await closeAgentIterator(suspended.iterator)
        try { this.drivers.get(suspended.adapterId)?.discardSegmentedTurn?.(input.sessionId) } catch { /* 切换适配器不能被旧驱动清理失败阻断 */ }
      }
      beforeDispatch?.()
      // 通用切分要在复用时立刻撤销登记，否则耗尽后的旧迭代器会被下一条用户消息再次消费。
      if (resumingSegmentedTurn && suspended !== undefined && suspended.iterator !== null) {
        this.segmentedTurns.delete(input.sessionId)
        iterator = suspended.iterator
      } else {
        // 中止旧分段并转向新回合时，沿用本会话刚绑定落盘的最新 providerSessionId / rawStoreRef，
        // 避免首轮工具已创建外部会话但调用方入参尚未带上时丢失上下文。
        const launchInput = restartForSteer
          ? {
              ...resumedDriverInput,
              ...(resumedDriverInput.providerSessionId === undefined && current.providerSessionId !== undefined
                ? { providerSessionId: current.providerSessionId }
                : {}),
              ...(resumedDriverInput.rawStoreRef === undefined && current.rawStoreRef !== undefined
                ? { rawStoreRef: current.rawStoreRef }
                : {}),
              resumeSegmentedTurn: false,
            }
          : { ...resumedDriverInput, ...(resumingDriverTurn ? { resumeSegmentedTurn: true } : {}) }
        iterator = driver.executeTurn(launchInput)[Symbol.asyncIterator]()
      }
      while (true) {
        const next = await iterator.next()
        // A CLI may deliver a tool result only after cancellation. Never retain
        // that aborted iterator for a subsequent DSH step or user prompt.
        if (input.signal?.aborted) {
          this.segmentedTurns.delete(input.sessionId)
          this.liveSteers.delete(input.sessionId)
          this.sessionStore?.upsert(input.sessionId, { ...this.sessions.get(input.sessionId) ?? current, status: 'idle' })
          yield { type: 'finish', reason: 'cancel' }
          return
        }
        if (next.done || next.value.type === 'finish') {
          if (deferredPeerInput) {
            if (!next.done && next.value.type === 'finish' && next.value.reason !== 'stop') {
              throw new CodingNsRpcError('TEAM_DELIVERY_UNCERTAIN', 'The provider turn ended unsuccessfully before pending Team input could be delivered. Inspect the session before resending.')
            }
            await closeAgentIterator(iterator)
            const pending = deferredPeerInput
            deferredPeerInput = undefined
            effectivePrompt = pending.prompt
            effectiveMessageKey = undefined
            iterator = driver.executeTurn(withTurnPermission(withCodexContextWindow({ ...pending, ...(current.providerSessionId ? { providerSessionId: current.providerSessionId } : {}), resumeSegmentedTurn: false }, input.adapterId), driverInput.permission))[Symbol.asyncIterator]()
            continue
          }
          if (next.done) { iterator = undefined; break }
        }
        const event = next.value
        if (event.type === 'tool-event' && event.callId !== undefined) {
          if (event.status === 'completed' || event.status === 'failed') pendingToolCalls.delete(event.callId)
          else if (event.status === 'started' || event.status === 'running') pendingToolCalls.add(event.callId)
        }
        if (event.type === 'usage') {
          this.lastUsages.set(input.sessionId, usageSnapshot(event))
          this.awaitingFreshUsage.delete(input.sessionId)
        }
        if (event.type === 'session-binding') {
          const latest = this.sessions.get(input.sessionId)
          if (latest?.adapterId === current.adapterId) current = { ...current, ...latest }
          const providerIdentityChanged = event.providerSessionId !== current.providerSessionId
          const { rawStoreRef: previousRawStoreRef, ...currentWithoutRawStoreRef } = current
          const nextConfig = {
            ...currentWithoutRawStoreRef,
            providerSessionId: event.providerSessionId,
            ...(event.rawStoreRef
              ? { rawStoreRef: event.rawStoreRef }
              : !providerIdentityChanged && previousRawStoreRef
                ? { rawStoreRef: previousRawStoreRef }
                : {}),
          }
          this.sessions.set(input.sessionId, nextConfig)
          current = nextConfig
          this.sessionStore?.upsert(input.sessionId, {
            ...nextConfig,
            status: 'active',
            providerState: 'available',
            providerCheckedAt: new Date().toISOString(),
          })
          // 首次或重绑的 Provider ID 必须先落盘，避免崩溃后丢失续接身份。
          if (providerIdentityChanged) await this.sessionStore?.flush()
        }
        if (event.type === 'finish') {
          this.segmentedTurns.delete(input.sessionId)
          this.liveSteers.delete(input.sessionId)
          this.sessionStore?.upsert(input.sessionId, { ...this.sessions.get(input.sessionId) ?? current, status: event.reason === 'error' ? 'error' : 'idle' })
          if (event.reason === 'error' && event.failure?.contextOverflow === true) this.scheduleOverflowRecovery(input.sessionId, input.adapterId)
        }
        // Explicit boundaries preserve the driver's grouping of messages and tool batches.
        if (event.type === 'step-boundary') {
          const segmentedRuntimeEnv = resumedDriverInput.runtimeEnv
          if (driver.supportsStreamStepSplitting === true) {
            this.segmentedTurns.set(input.sessionId, {
              adapterId: input.adapterId,
              iterator,
              permission: resumedDriverInput.permission,
              lastPrompt: effectivePrompt,
              ...(effectiveMessageKey === undefined ? {} : { lastMessageKey: effectiveMessageKey }),
              ...(deferredPeerInput ? { deferredPeerInput } : {}),
              ...(segmentedRuntimeEnv === undefined ? {} : { runtimeEnv: segmentedRuntimeEnv }),
            })
          } else {
            await closeAgentIterator(iterator)
            // Driver-owned segments resume through a new executeTurn call.
            this.segmentedTurns.set(input.sessionId, {
              adapterId: input.adapterId,
              iterator: null,
              permission: resumedDriverInput.permission,
              lastPrompt: effectivePrompt,
              ...(effectiveMessageKey === undefined ? {} : { lastMessageKey: effectiveMessageKey }),
              ...(deferredPeerInput ? { deferredPeerInput } : {}),
              ...(segmentedRuntimeEnv === undefined ? {} : { runtimeEnv: segmentedRuntimeEnv }),
            })
          }
          iterator = undefined
          yield event
          return
        }
        if (input.splitToolSteps
          && driver.supportsSegmentedTurns !== true
          && driver.supportsStreamStepSplitting !== true
          && event.type === 'tool-event'
          && pendingToolCalls.size === 0
          && (event.status === 'completed' || event.status === 'failed')) {
          // 并行工具必须整批结算后再分步，否则本步投影器的 finalize 会把
          // 尚未返回的工具提前写为空成功，下一步又丢失其参数并重复声明。
          // 先保存迭代器再 yield。即使调用方在工具事件后提前关闭流，
          // 下一次 DSH step 仍能从同一个 Provider 进程继续读取正文。
          this.segmentedTurns.set(input.sessionId, {
            adapterId: input.adapterId,
            iterator,
            permission: resumedDriverInput.permission,
            lastPrompt: effectivePrompt,
            ...(effectiveMessageKey === undefined ? {} : { lastMessageKey: effectiveMessageKey }),
            ...(deferredPeerInput ? { deferredPeerInput } : {}),
            ...(resumedDriverInput.runtimeEnv === undefined ? {} : { runtimeEnv: resumedDriverInput.runtimeEnv }),
          })
          // 所有权交给续段表，当前调用结束不得关闭需要继续消费的 Provider 流。
          iterator = undefined
          yield event
          if (input.signal?.aborted) {
            this.discardSegmentedTurn(input.sessionId)
            yield { type: 'finish', reason: 'cancel' }
            return
          }
          yield { type: 'step-boundary' }
          return
        }
        yield event
      }
      this.segmentedTurns.delete(input.sessionId)
      this.liveSteers.delete(input.sessionId)
    } catch (error) {
      this.sessionStore?.upsert(input.sessionId, {
        ...this.sessions.get(input.sessionId) ?? current,
        status: 'error',
        lastError: error instanceof Error ? error.message : String(error),
      })
      throw error
    } finally {
      if (iterator !== undefined) await closeAgentIterator(iterator)
      this.activeToolCalls.delete(input.sessionId)
      this.executingSessions.delete(input.sessionId)
      this.scheduleAutoCompaction(input.sessionId, input.adapterId)
      try { if (nativeSessionReady) await this.nativeSessions?.flush(input.sessionId) } catch { /* DSH 自身检查点策略负责重试 */ }
    }
  }

  permissionForTurn(input: Pick<CodingNsCliTurnInput, 'sessionId' | 'permission'> & { adapterId: string }): CodingNsCliTurnInput['permission'] {
    const suspended = this.segmentedTurns.get(input.sessionId)
    return suspended?.adapterId === input.adapterId ? suspended.permission : input.permission
  }

  async listSessions(options: { readonly includeArchived?: boolean; readonly adapterId?: string } = {}): Promise<CodingNsCliSessionRecord[]> {
    const candidates = this.sessionStore?.list(options) ?? []
    await forEachConcurrent(candidates, this.providerProbeConcurrency, (record) => this.refreshProviderState(record, false))
    return (this.sessionStore?.list(options) ?? [])
      .filter((record) => record.adapterId !== 'dsh')
      .map(({ rawStoreRef: _rawStoreRef, ...record }) => record)
  }

  /** 读取 Provider 原生会话；当前只对实现了 Command Code History 的驱动开放。 */
  async listProviderSessions(adapterId: string, workspacePath: string): Promise<readonly CommandCodeSessionSummary[]> {
    return this.requireHistoryDriver(adapterId).detectSessions(workspacePath)
  }

  async listProviderSessionsDetailed(adapterId: string, workspacePath: string): Promise<CommandCodeSessionDiscovery> {
    return this.requireHistoryDriver(adapterId).detectSessionsDetailed(workspacePath)
  }

  async readProviderHistory(adapterId: string, providerSessionId: string, rawStoreRef: string, cursor: string | null, limit: number, direction: CommandCodeHistoryDirection = 'forward'): Promise<CommandCodeHistoryPage> {
    return this.requireHistoryDriver(adapterId).readSessionHistory(providerSessionId, rawStoreRef, cursor, limit, direction)
  }

  async readProviderHistoryDelta(adapterId: string, providerSessionId: string, rawStoreRef: string, cursor: string | null, limit: number, direction: CommandCodeHistoryDirection = 'forward'): Promise<CommandCodeHistoryDelta> {
    return this.requireHistoryDriver(adapterId).readSessionHistoryDelta(providerSessionId, rawStoreRef, cursor, limit, direction)
  }

  async readProviderSessionTitle(adapterId: string, providerSessionId: string, rawStoreRef: string): Promise<string> {
    return this.requireHistoryDriver(adapterId).readSessionTitle(providerSessionId, rawStoreRef)
  }

  async renameProviderSessionTitle(adapterId: string, providerSessionId: string, rawStoreRef: string, title: string): Promise<string> {
    return this.requireHistoryDriver(adapterId).renameSessionTitle(providerSessionId, rawStoreRef, title)
  }

  async updateProviderSessionArchive(adapterId: string, providerSessionId: string, rawStoreRef: string, isArchived: boolean): Promise<{ readonly rawStoreRef: string; readonly isArchived: boolean }> {
    return this.requireHistoryDriver(adapterId).updateSessionArchiveState(providerSessionId, rawStoreRef, isArchived)
  }

  async deleteProviderSession(adapterId: string, providerSessionId: string, rawStoreRef: string): Promise<void> {
    return this.requireHistoryDriver(adapterId).deleteSession(providerSessionId, rawStoreRef)
  }

  async readProviderContextUsage(adapterId: string, providerSessionId: string, rawStoreRef: string): Promise<CommandCodeContextUsage | null> {
    return this.requireHistoryDriver(adapterId).readContextUsage(providerSessionId, rawStoreRef)
  }

  async readProviderSessionStats(adapterId: string, providerSessionId: string, rawStoreRef: string): Promise<CommandCodeSessionStats | null> {
    return this.requireHistoryDriver(adapterId).readSessionStats(providerSessionId, rawStoreRef)
  }

  async forkProviderSession(adapterId: string, providerSessionId: string, workspacePath: string, options: { readonly rawStoreRef: string; readonly sourceType: 'session' | 'message'; readonly sourceMessageId?: string | null }): Promise<CommandCodeForkResult> {
    return this.requireHistoryDriver(adapterId).forkSession(providerSessionId, workspacePath, options)
  }

  async startProviderSession(adapterId: string, workspacePath: string, options: { readonly initialPrompt?: string } = {}): Promise<CommandCodeStartSessionResult> {
    return this.requireHistoryDriver(adapterId).startSession(workspacePath, options)
  }

  async resumeProviderSession(adapterId: string, providerSessionId: string, rawStoreRef: string): Promise<CommandCodeResumeSessionResult> {
    return this.requireHistoryDriver(adapterId).resumeSession(providerSessionId, rawStoreRef)
  }

  async sendProviderMessage(adapterId: string, providerSessionId: string, rawStoreRef: string, content: string): Promise<CommandCodeSendMessageResult> {
    return this.requireHistoryDriver(adapterId).sendMessage(providerSessionId, rawStoreRef, content)
  }

  async archiveSession(sessionId: string): Promise<CodingNsCliSessionRecord | undefined> {
    const current = this.sessionStore?.get(sessionId)
    if (current === undefined) return undefined
    if (current.status === 'active' || this.executingSessions.has(sessionId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', '外部会话正在执行，不能归档')
    }
    if (this.archivingSessions.has(sessionId)) {
      throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', '外部会话正在归档')
    }
    this.archivingSessions.add(sessionId)
    let providerArchived = false
    try {
      const historyDriver = this.drivers.get(current.adapterId) as (CodingNsCliDriver & Partial<CommandCodeHistoryDriver>) | undefined
      if (current.providerSessionId !== undefined && current.rawStoreRef !== undefined && typeof historyDriver?.updateSessionArchiveState === 'function') {
        await historyDriver.updateSessionArchiveState(current.providerSessionId, current.rawStoreRef, true)
        providerArchived = true
      }
      // 完整 DSH 中先改变原生侧栏可见性；调用失败时不修改插件索引，避免两边状态分叉。
      if (this.nativeSessions !== undefined) {
        const archived = await this.nativeSessions.archive?.(sessionId) ?? false
        if (!archived) {
          throw new CodingNsRpcError('CODINGNS_CLI_UNAVAILABLE', 'DSH 原生会话归档服务不可用，未修改外部会话索引')
        }
      }
      const record = this.sessionStore?.archive(sessionId)
      if (record === undefined) return undefined
      const { rawStoreRef: _rawStoreRef, ...safe } = record
      return safe
    } catch (error) {
      // Provider 元数据先写是为了避免 DSH 已归档而 Provider 仍显示活动；原生归档
      // 失败时尽力回滚文件标记，不能让两套索引长期分叉。
      if (providerArchived && current.providerSessionId !== undefined && current.rawStoreRef !== undefined) {
        const historyDriver = this.drivers.get(current.adapterId) as (CodingNsCliDriver & Partial<CommandCodeHistoryDriver>) | undefined
        const rollback = historyDriver?.updateSessionArchiveState?.(current.providerSessionId, current.rawStoreRef, false)
        await rollback?.catch(() => undefined)
      }
      throw error
    } finally {
      this.archivingSessions.delete(sessionId)
    }
  }

  async respondPermission(sessionId: string, response: CodingNsAgentPermissionResponse): Promise<void> {
    const session = this.requireSession(sessionId)
    const driver = this.requireEnabledDriver(session.adapterId)
    if (driver.respondPermission === undefined) throw new CodingNsRpcError('CODINGNS_CLI_UNSUPPORTED', '当前 Agent 不支持权限回传')
    await driver.respondPermission(sessionId, response)
  }

  async respondQuestion(sessionId: string, response: CodingNsAgentQuestionResponse): Promise<void> {
    const session = this.requireSession(sessionId)
    const driver = this.requireEnabledDriver(session.adapterId)
    if (driver.respondQuestion === undefined) throw new CodingNsRpcError('CODINGNS_CLI_UNSUPPORTED', '当前 Agent 不支持问题回传')
    await driver.respondQuestion(sessionId, response)
  }

  private scheduleAutoCompaction(sessionId: string, adapterId: CodingNsCliAdapterId): void {
    if (this.disposed) return
    if (!this.autoCompactAdapters.has(adapterId)) return
    // 回合刚结束但用户立刻又发了一轮（常见于长任务连发）：此刻压缩会打断新一轮，
    // 直接跳过。冷却标记留到真正执行时才打，下一次回合结束仍会重新评估。
    if (this.executingSessions.has(sessionId) || this.segmentedTurns.has(sessionId)) return
    // 刚压过、还没拿到新的用量读数：不拿压缩前的旧规模重复判定。
    if (this.awaitingFreshUsage.has(sessionId)) return
    if (!this.supportsCompactionFor(adapterId, sessionId)) return
    const config = this.sessions.get(sessionId) ?? this.sessionStore?.get(sessionId)
    if (config === undefined) return
    if (this.sessionStore?.get(sessionId)?.status === 'archived') return
    const usage = this.lastUsages.get(sessionId)
    if (!autoCompactionDue(usage, this.autoCompactionThresholdRatio, this.autoCompactionRatioOverridden)) return
    const now = Date.now()
    if (now - (this.autoCompactedAt.get(sessionId) ?? 0) < AUTO_COMPACTION_COOLDOWN_MS) return
    if (this.autoCompactionTimers.has(sessionId)) return
    this.logAutoCompaction('上下文接近窗口上限，准备自动压缩', sessionId, `${usageSummaryForLog(usage)}（阈值 ${describeCompactionThreshold(usage, this.autoCompactionThresholdRatio, this.autoCompactionRatioOverridden)}）`)
    const timer = setTimeout(() => {
      this.autoCompactionTimers.delete(sessionId)
      void this.runAutoCompaction(sessionId)
    }, this.autoCompactionSettleMs)
    unrefTimer(timer)
    this.autoCompactionTimers.set(sessionId, timer)
  }

  /**
   * 自动压缩只做一次尝试；失败只记日志，下一次用量上报会重新评估。
   *
   * 冷却标记必须在「确认会话空闲」之后才打：繁忙会话里每轮结束都会触发，
   * 若先打标记再发现忙，冷却会被白白消耗，压缩可能永远轮不到。
   */
  private async runAutoCompaction(sessionId: string): Promise<void> {
    if (this.disposed) return
    if (this.executingSessions.has(sessionId) || this.segmentedTurns.has(sessionId)) return
    const config = this.sessions.get(sessionId) ?? this.sessionStore?.get(sessionId)
    if (config === undefined || !this.autoCompactAdapters.has(config.adapterId)) return
    const controller = new AbortController()
    this.autoCompactions.set(sessionId, controller)
    try {
      // cwd 以原生会话表为准：内存绑定不一定带它，而 ZCode 恢复会话需要工作区。
      const cwd = this.sessionStore?.get(sessionId)?.cwd
      // 先用原生阈值兜住第一次判断；驱动没给（旧版或没有会话快照）时才按比例。
      await this.refreshAutoCompactionThreshold(sessionId, config.adapterId)
      if (controller.signal.aborted) return
      // 不值得压时不消耗冷却：只有真正发起压缩才算一次尝试。
      if (!autoCompactionDue(this.lastUsages.get(sessionId), this.autoCompactionThresholdRatio, this.autoCompactionRatioOverridden)) return
      // 先把压缩前的规模记下来：成功后会清掉基线，届时就读不到了。
      const before = usageSummaryForLog(this.lastUsages.get(sessionId))
      const result = await this.compactInNativeMaintenance(sessionId, cwd,
        AbortSignal.any([controller.signal, this.lifetime.signal, AbortSignal.timeout(AUTO_COMPACTION_TIMEOUT_MS)]))
      if (result.compacted) {
        // 压缩已经改变原生会话规模：丢弃旧基线并等新的用量上报，避免按压缩前的规模再次触发。
        // 驱动经 compact() 的事件回调立即投影 DSH 原生节点，无需等待下一条消息。
        this.logAutoCompaction('已自动压缩上下文', sessionId, `压缩前约 ${before}`)
      }
    } catch (error) {
      // 用户抢先发了新回合：这是让位，不是失败；冷却退回，下一轮结束再评估。
      if (controller.signal.aborted && !this.disposed) {
        this.autoCompactedAt.delete(sessionId)
        this.logAutoCompaction('自动压缩已让位给新回合', sessionId, '下一轮结束后重新评估')
        return
      }
      this.autoCompactionFailures += 1
      this.logAutoCompaction('自动上下文压缩未完成', sessionId, error instanceof Error ? error.message : String(error))
    } finally {
      if (this.autoCompactions.get(sessionId) === controller) this.autoCompactions.delete(sessionId)
    }
  }

  /**
   * 用户发来新回合时，等正在进行的自动压缩收尾。
   *
   * 压缩与回合执行共用同一把锁：如果放它继续跑、同时让新回合开始，原生会话会把压缩
   * 那一轮的输出混进用户回合（实测把 ZCode 的「Context is up to date…」当成助手回复
   * 显示）；如果直接报错，用户会看到与自己的操作无关的失败。
   *
   * 压缩期间不开新回合；等待跟随驱动的五分钟预算，用户取消时立即退出等待。
   */
  private async awaitAutoCompaction(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!this.autoCompactions.has(sessionId)) return
    this.logAutoCompaction('上下文压缩进行中，等待完成后再开始新回合', sessionId, '')
    const waiting = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])])
    while (this.autoCompactions.has(sessionId) && !waiting.aborted) {
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); waiting.removeEventListener('abort', finish); resolve() }
        const timer = setTimeout(finish, AUTO_COMPACTION_WAIT_POLL_MS)
        waiting.addEventListener('abort', finish, { once: true })
        if (waiting.aborted) finish()
      })
    }
  }

  /** Native maintenance must precede compaction/start: Registry's lock alone
   * cannot stop DSH from opening the next turn before execute() is called. */
  private async compactInNativeMaintenance(sessionId: string, cwd: string | undefined, signal: AbortSignal): Promise<CodingNsCliCompactionResult> {
    const job = (maintenanceSignal: AbortSignal) => {
      signal.throwIfAborted()
      this.autoCompactedAt.set(sessionId, Date.now())
      return this.compact(sessionId, cwd, AbortSignal.any([signal, maintenanceSignal]))
    }
    if (this.nativeSessions === undefined) return job(signal)
    // Older bridges must not project a standalone lifecycle without the
    // Agent's maintenance lock: a new turn could cross an open compaction.
    if (this.nativeSessions.runMaintenance === undefined) return { compacted: false }
    try { return await this.nativeSessions.runMaintenance(sessionId, job) }
    catch (error) {
      if (error instanceof Error && error.message === 'CODINGNS_NATIVE_MAINTENANCE_UNAVAILABLE') return { compacted: false }
      throw error
    }
  }


  private logAutoCompaction(message: string, sessionId: string, detail: string): void {
    try {
      console.warn(`codingns4dsh: ${message} (${sessionId}): ${detail}`)
    } catch { /* 日志不可用时不影响回合结束 */ }
  }

  /**
   * 撞上「上下文超出窗口」后的补救：自动压缩一次，并告诉用户重试即可。
   *
   * 这是 reactive 兜底——阈值估算可能偏差，但真实失败不会骗人。这里不做自动重发：
   * 重发等于替用户重跑一次可能带副作用的回合，先把上下文清出来、把状态说清楚，
   * 让用户决定是否重试。
   */
  private scheduleOverflowRecovery(sessionId: string, adapterId: CodingNsCliAdapterId): void {
    if (this.disposed) return
    if (!this.autoCompactAdapters.has(adapterId)) return
    if (!this.supportsCompactionFor(adapterId, sessionId)) return
    if (this.autoCompactionTimers.has(sessionId)) return
    const now = Date.now()
    if (now - (this.autoCompactedAt.get(sessionId) ?? 0) < AUTO_COMPACTION_COOLDOWN_MS) return
    this.logAutoCompaction('回合因上下文超限失败，准备自动压缩，完成后可手动重发', sessionId, usageSummaryForLog(this.lastUsages.get(sessionId)))
    const timer = setTimeout(() => {
      this.autoCompactionTimers.delete(sessionId)
      void this.runOverflowRecovery(sessionId)
    }, this.autoCompactionSettleMs)
    unrefTimer(timer)
    this.autoCompactionTimers.set(sessionId, timer)
  }

  /** 超限恢复：同样先确认空闲再打冷却标记，避免忙时白耗冷却。 */
  private async runOverflowRecovery(sessionId: string): Promise<void> {
    if (this.disposed) return
    if (this.executingSessions.has(sessionId) || this.segmentedTurns.has(sessionId)) return
    const config = this.sessions.get(sessionId) ?? this.sessionStore?.get(sessionId)
    if (config === undefined || !this.autoCompactAdapters.has(config.adapterId)) return
    const controller = new AbortController()
    this.autoCompactions.set(sessionId, controller)
    // 超限恢复不看阈值：请求已经被拒过，压缩是唯一出路。
    try {
      const cwd = this.sessionStore?.get(sessionId)?.cwd
      const result = await this.compactInNativeMaintenance(sessionId, cwd,
        AbortSignal.any([controller.signal, this.lifetime.signal, AbortSignal.timeout(AUTO_COMPACTION_TIMEOUT_MS)]))
      if (result.compacted) {
        this.lastUsages.delete(sessionId)
        this.logAutoCompaction('已压缩上下文，可重新发送上一条消息', sessionId, '上下文超限恢复')
      }
    } catch (error) {
      if (controller.signal.aborted && !this.disposed) {
        this.autoCompactedAt.delete(sessionId)
        this.logAutoCompaction('超限恢复压缩已让位给新回合', sessionId, '下一轮结束后重新评估')
        return
      }
      this.autoCompactionFailures += 1
      this.logAutoCompaction('上下文超限后的自动压缩未完成', sessionId, error instanceof Error ? error.message : String(error))
    } finally {
      if (this.autoCompactions.get(sessionId) === controller) this.autoCompactions.delete(sessionId)
    }
  }

  /**
   * 向驱动取一次原生自动压缩阈值并写进用量快照。
   *
   * 触发前主动刷新一次，是为了让第一次判断就用上 Provider 自己的口径；取不到
   * （旧版没有该字段、或没有会话快照）时保持原快照，由 `autoCompactionDue` 按比例兜底。
   */
  private async refreshAutoCompactionThreshold(sessionId: string, adapterId: CodingNsCliAdapterId): Promise<void> {
    const driver = this.drivers.get(adapterId)
    if (driver?.readAutoCompactThreshold === undefined) return
    const current = this.lastUsages.get(sessionId)
    try {
      const threshold = await driver.readAutoCompactThreshold(sessionId, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(AUTO_COMPACTION_THRESHOLD_TIMEOUT_MS)]))
      if (threshold === undefined || current === undefined) return
      if (current.autoCompactThresholdTokens === threshold) return
      this.lastUsages.set(sessionId, { ...current, autoCompactThresholdTokens: threshold })
    } catch { /* 阈值读取失败不阻断判断：按比例兜底即可 */ }
  }

  /**
   * 仅当会话正在执行支持原生 steer 且工具结束必经 step-boundary 的外部驱动（如 Pi、Codex）
   * 且当前存在未结算工具调用时，允许在工具运行期间提前将 DSH next-step 插话透传给驱动。
   * 这样既能抢在 Provider 下一轮 LLM 请求前注入转向，又能保证工具完成必切 DSH step 展示气泡且不重复执行。
   */
  canDeliverLiveSteer(sessionId: string): boolean {
    const adapterId = this.executingSessions.get(sessionId)
    if (adapterId === undefined) return false
    const driver = this.drivers.get(adapterId)
    if (driver?.steer === undefined) return false
    if (driver.supportsStreamStepSplitting === true) return false
    if (driver.supportsToolStepSplitting !== true && driver.supportsSegmentedTurns !== true) return false
    return (this.activeToolCalls.get(sessionId)?.size ?? 0) > 0
  }

  /**
   * 在工具运行期间将用户刚投入 DSH next-step 的插话实时送达驱动，并按 messageKey 登记，
   * 供紧接着到来的 step-boundary 精确去重。失败时返回 false，由 step-boundary 自动兜底。
   */
  deliverLiveSteer(
    sessionId: string,
    messageKey: string,
    resolveInput: () => Promise<{ readonly prompt: string; readonly attachments?: readonly CodingNsCliAttachment[] } | null>,
    canDispatch?: () => boolean,
  ): Promise<boolean> {
    const adapterId = this.executingSessions.get(sessionId)
    if (adapterId === undefined || !this.canDeliverLiveSteer(sessionId)) return Promise.resolve(false)
    let sessionMap = this.liveSteers.get(sessionId)
    const existing = sessionMap?.get(messageKey)
    if (existing !== undefined) return existing
    const driver = this.drivers.get(adapterId)
    if (driver?.steer === undefined) return Promise.resolve(false)
    const task = (async (): Promise<boolean> => {
      try {
        const resolved = await resolveInput()
        if (resolved === null || resolved.prompt.trim() === '') return false
        const activeAdapterId = this.executingSessions.get(sessionId) ?? this.segmentedTurns.get(sessionId)?.adapterId
        if (activeAdapterId !== adapterId || this.disposed || canDispatch?.() === false) return false
        await driver.steer!(sessionId, resolved.prompt, resolved.attachments)
        return true
      } catch {
        return false
      }
    })().then((delivered) => {
      if (!delivered) {
        const currentMap = this.liveSteers.get(sessionId)
        if (currentMap?.get(messageKey) === task) {
          currentMap.delete(messageKey)
          if (currentMap.size === 0) this.liveSteers.delete(sessionId)
        }
      }
      return delivered
    })
    if (sessionMap === undefined) {
      sessionMap = new Map()
      this.liveSteers.set(sessionId, sessionMap)
    }
    sessionMap.set(messageKey, task)
    return task
  }

  async steer(sessionId: string, prompt: string, followUp = false): Promise<void> {
    const session = this.requireSession(sessionId)
    const driver = this.requireEnabledDriver(session.adapterId)
    const handler = followUp ? driver.followUp : driver.steer
    if (handler === undefined) throw new CodingNsRpcError('CODINGNS_CLI_UNSUPPORTED', '当前 Agent 不支持运行中消息')
    await handler.call(driver, sessionId, prompt)
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId)
    const driver = this.requireEnabledDriver(session.adapterId)
    if (driver.interrupt === undefined) throw new CodingNsRpcError('CODINGNS_CLI_UNSUPPORTED', '当前 Agent 不支持中断')
    await driver.interrupt(sessionId)
  }

  /** 丢弃等待下一步的 Provider 流，避免取消后的旧正文进入新回合。 */
  discardSegmentedTurn(sessionId: string): void {
    this.liveSteers.delete(sessionId)
    const suspended = this.segmentedTurns.get(sessionId)
    if (suspended === undefined) return
    this.segmentedTurns.delete(sessionId)
    if (suspended.iterator !== null) void closeAgentIterator(suspended.iterator)
    // 驱动自行分段时进程留在驱动内，必须显式通知它结束悬挂的 Provider 运行。
    try { this.drivers.get(suspended.adapterId)?.discardSegmentedTurn?.(sessionId) } catch { /* 取消流程不能被清理失败阻断 */ }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.liveSteers.clear()
    this.activeToolCalls.clear()
    for (const timer of this.autoCompactionTimers.values()) clearTimeout(timer)
    this.autoCompactionTimers.clear()
    for (const controller of this.autoCompactions.values()) controller.abort()
    this.autoCompactions.clear()
    this.awaitingFreshUsage.clear()
    this.lifetime.abort()
    this.cacheGeneration += 1
    clearTimeout(this.startupTimer)
    for (const timer of this.autoCompactionTimers.values()) clearTimeout(timer)
    this.autoCompactionTimers.clear()
    this.autoCompactedAt.clear()
    for (const controller of this.autoCompactions.values()) controller.abort()
    this.autoCompactions.clear()
    for (const [id, detect] of this.originalDetections) this.drivers.get(id)!.detect = detect
    this.detectionCache.clear()
    this.modelCache.clear()
    this.modelFailures.clear()
    this.modelGenerations.clear()
    this.catalogFingerprints.clear()
    this.delegatedTargets.clear()
    await Promise.all([...this.segmentedTurns.values()].map(({ iterator }) => iterator === null ? Promise.resolve() : closeAgentIterator(iterator)))
    this.segmentedTurns.clear()
    this.lastUsages.clear()
    await Promise.all([...this.drivers.values()].map((driver) => driver.dispose?.()))
    await this.preferenceWriteTail
  }

  private async readDetection(driver: CodingNsCliDriver): Promise<CodingNsCliDetection> {
    const adapterId = driver.descriptor.id
    const cached = this.detectionCache.get(adapterId)
    if (cached !== undefined) {
      // 仅实际使用时重试失败状态，列表仍然只读；确实未安装的 Agent 不后台轮询。
      const checkedAt = this.detectionTimes.get(adapterId)
      const retry = this.detectionStates.get(adapterId) === 'error' && checkedAt !== undefined && Date.now() - Date.parse(checkedAt) >= 30_000
      if (!retry) return cached.value
    }
    return this.refreshDetection(driver)
  }

  /** 同一适配器只允许一个探测；刷新失败时保留最后一次可用状态。 */
  private refreshDetection(driver: CodingNsCliDriver): Promise<CodingNsCliDetection> {
    const adapterId = driver.descriptor.id
    const running = this.detectionRefreshes.get(adapterId)
    if (running !== undefined) return running
    if (this.disposed) return Promise.resolve(this.detectionCache.get(adapterId)?.value ?? { installed: false, version: null, command: null })
    this.detectionStates.set(adapterId, 'running')
    const generation = this.cacheGeneration
    const previous = this.detectionCache.get(adapterId)
    const refresh = (async () => {
      let detection: CodingNsCliDetection
      let failed = false
      try {
        const detected = await withCommandSignal(this.lifetime.signal, () => this.originalDetections.get(adapterId)!.call(driver))
        const getDiagnostic = driver.getDiscoveryDiagnostic
        const diagnostic = (getDiagnostic === undefined ? undefined : getDiagnostic.call(driver)) ?? detected.diagnostic
        detection = diagnostic === undefined ? detected : { ...detected, diagnostic }
        const failure = detected.detectionFailure ?? driver.getDiscoveryFailure?.()
        if (!detected.installed && failure !== undefined) {
          failed = true
          detection = detectionError(failure, previous?.value, diagnostic)
        } else if (!detected.installed && diagnostic === undefined) {
          detection = { ...detection, diagnostic: uninstalledOverrideHint(driver.descriptor.name, adapterId) }
        }
      } catch {
        failed = true
        detection = detectionError('launch', previous?.value)
      }
      if (this.disposed || generation !== this.cacheGeneration) return detection

      this.detectionCache.set(adapterId, { value: detection })
      this.detectionStates.set(adapterId, failed ? 'error' : 'ready')
      this.detectionTimes.set(adapterId, new Date().toISOString())

      if (previous !== undefined && detectionFingerprint(previous.value) !== detectionFingerprint(detection)) {
        this.invalidateModelCache(adapterId)
      }
      return detection
    })().finally(() => {
      if (this.detectionRefreshes.get(adapterId) === refresh) this.detectionRefreshes.delete(adapterId)
    })
    this.detectionRefreshes.set(adapterId, refresh)
    return refresh
  }

  /** 模型目录合并并发请求；缓存由手动检测或配置变化失效，不后台定时重跑。 */
  private refreshModels(driver: CodingNsCliDriver): Promise<CodingNsCliModelCatalog> {
    const adapterId = driver.descriptor.id
    const running = this.modelRefreshes.get(adapterId)
    if (running !== undefined) return running
    const generation = this.cacheGeneration
    const modelGeneration = this.modelGenerations.get(adapterId) ?? 0
    const previous = this.modelCache.get(adapterId)
    const refresh = (async () => {
      const probeFingerprint = readCatalogFingerprint(driver)
      try {
        // 指纹必须在探测开始前捕获：若在 listModels() 返回后再读，探测期间发生的
        // 第二次供应商切换会被记成“已应用”，而目录其实来自切换前的配置，之后
        // 指纹比对会一直命中，旧判定又被锁进缓存。
        const catalog = await withCommandSignal(this.lifetime.signal, () => driver.listModels())
        if (this.disposed || generation !== this.cacheGeneration) return previous?.value ?? catalog
        if (modelGeneration !== (this.modelGenerations.get(adapterId) ?? 0)) return this.models(adapterId)

        this.modelFailures.delete(adapterId)
        // 向刷新发起者报告探测失败，保留上一次成功的缓存供普通读取使用。
        if (supportsModelRetry(adapterId) && (catalog.fallback || !hasConcreteModels(catalog))) return { ...catalog, fallback: true }
        const hasModels = catalogHasModels(catalog)
        const keepPrevious = !hasModels && previous !== undefined && catalogHasModels(previous.value)
        const value = keepPrevious ? previous.value : catalog
        // Only cache non-fallback catalogs so transient probe failures (such as
        // Antigravity cold-start timeouts) can recover on the next request.
        if (hasModels || keepPrevious) {
          if (hasModels && probeFingerprint !== undefined) this.catalogFingerprints.set(adapterId, probeFingerprint)
          this.modelCache.set(adapterId, { value })
        }
        return value
      } catch (error) {
        if (this.disposed || generation !== this.cacheGeneration) {
          if (previous !== undefined) return previous.value
          throw error
        }
        if (modelGeneration !== (this.modelGenerations.get(adapterId) ?? 0)) return this.models(adapterId)
        // 冷启动或网络异常可以恢复，不能让后续重试一直命中同一个错误。
        if (supportsModelRetry(adapterId)) throw error
        if (probeFingerprint !== undefined) this.catalogFingerprints.set(adapterId, probeFingerprint)
        if (previous !== undefined) {
          this.modelCache.set(adapterId, { value: previous.value })
          return previous.value
        }
        this.modelFailures.set(adapterId, { error })
        throw error
      }
    })().finally(() => {
      if (this.modelRefreshes.get(adapterId) === refresh) this.modelRefreshes.delete(adapterId)
    })
    this.modelRefreshes.set(adapterId, refresh)
    return refresh
  }

  private invalidateModelCache(adapterId: CodingNsCliAdapterId): void {
    this.modelGenerations.set(adapterId, (this.modelGenerations.get(adapterId) ?? 0) + 1)
    this.modelRefreshes.delete(adapterId)
    this.modelCache.delete(adapterId)
    this.modelFailures.delete(adapterId)
    this.catalogFingerprints.delete(adapterId)
  }

  /**
   * 比对驱动的 Provider 配置指纹，变化时立即作废该适配器的目录缓存。
   *
   * 返回 true 表示调用方必须等待一次全新探测，不能复用任何旧值——包括
   * stale-while-revalidate 的旧值：账号判定从「第三方」变成「官方订阅」时，
   * 继续先回旧值会让界面在本次渲染里仍然缺少依赖该判定的控件。
   *
   * 驱动没有声明 `catalogFingerprint` 或当前读不到配置（返回 undefined）时保持
   * 原行为，不把「无法判断」当成「已变化」，避免目录退化成每次都重新探测。
   */
  private invalidateOnCatalogFingerprintChange(adapterId: CodingNsCliAdapterId, driver: CodingNsCliDriver): boolean {
    const fingerprint = readCatalogFingerprint(driver)
    if (fingerprint === undefined) return false
    // 指纹在目录构建成功时写入，因此这里的旧值一定对应缓存里的那份目录。
    const previous = this.catalogFingerprints.get(adapterId)
    if (previous === undefined || previous === fingerprint) return false
    debugInfo('codingns4dsh: cli catalog fingerprint changed', { adapterId })
    this.invalidateModelCache(adapterId)
    return true
  }

  private async refreshProviderState(record: CodingNsCliSessionRecord, force: boolean): Promise<void> {
    if (record.status === 'archived') return
    if (!force && record.status === 'active') return
    if (!force && isFreshProviderState(record.providerCheckedAt, this.providerProbeTtlMs)) return
    if (record.providerSessionId === undefined && record.rawStoreRef === undefined) return
    const driver = this.drivers.get(record.adapterId)
    if (driver?.probeSession === undefined) return

    const probeKey = providerProbeKey(record)
    const running = this.probes.get(probeKey)
    if (running !== undefined) return running
    const probe = this.runProviderProbe(record, driver, force).finally(() => {
      if (this.probes.get(probeKey) === probe) this.probes.delete(probeKey)
    })
    this.probes.set(probeKey, probe)
    return probe
  }

  private async runProviderProbe(record: CodingNsCliSessionRecord, driver: CodingNsCliDriver, force: boolean): Promise<void> {
    const input: CodingNsCliSessionProbeInput = {
      ...(record.providerSessionId ? { providerSessionId: record.providerSessionId } : {}),
      ...(record.rawStoreRef ? { rawStoreRef: record.rawStoreRef } : {}),
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(force ? { bypassDirectoryCache: true } : {}),
    }
    let result
    try {
      result = await this.probeWithTimeout(driver, input)
      if (result.state === 'missing') {
        await delay(this.missingConfirmationDelayMs)
        result = await this.probeWithTimeout(driver, { ...input, bypassDirectoryCache: true })
      }
    } catch (error) {
      result = {
        state: 'unknown' as const,
        reason: `会话探测失败: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    // 探测期间绑定可能已经切换；旧结果不得覆盖新 Provider 会话。
    const current = this.sessionStore?.get(record.dshSessionId)
    if (current === undefined || current.adapterId !== record.adapterId) return
    if (current.providerSessionId !== record.providerSessionId || current.rawStoreRef !== record.rawStoreRef) return
    this.sessionStore?.updateProviderState(record.dshSessionId, {
      state: result.state,
      checkedAt: new Date().toISOString(),
      reason: result.reason,
      ...(result.rawStoreRef ? { rawStoreRef: result.rawStoreRef } : {}),
    })
  }

  private async probeWithTimeout(
    driver: CodingNsCliDriver,
    input: CodingNsCliSessionProbeInput,
  ): Promise<CodingNsCliSessionProbeResult> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<CodingNsCliSessionProbeResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve({ state: 'unreachable', reason: `Provider 会话探测超过 ${this.providerProbeTimeoutMs}ms` })
      }, this.providerProbeTimeoutMs)
    })
    try {
      return await Promise.race([
        driver.probeSession!({ ...input, signal: controller.signal }),
        timeout,
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private requireDriver(adapterId: CodingNsCliAdapterId): CodingNsCliDriver {
    const driver = this.drivers.get(adapterId)
    if (driver === undefined) throw new CodingNsRpcError('CODINGNS_CLI_UNAVAILABLE', `Agent 不可用: ${adapterId}`)
    return driver
  }

  private requireHistoryDriver(adapterId: string): CommandCodeHistoryDriver {
    const driver = this.requireEnabledDriver(adapterId) as CodingNsCliDriver & Partial<CommandCodeHistoryDriver>
    if (typeof driver.detectSessions !== 'function'
      || typeof driver.detectSessionsDetailed !== 'function'
      || typeof driver.readSessionHistory !== 'function'
      || typeof driver.readSessionHistoryDelta !== 'function'
      || typeof driver.readSessionTitle !== 'function'
      || typeof driver.renameSessionTitle !== 'function'
      || typeof driver.updateSessionArchiveState !== 'function'
      || typeof driver.deleteSession !== 'function'
      || typeof driver.readContextUsage !== 'function'
      || typeof driver.readSessionStats !== 'function'
      || typeof driver.forkSession !== 'function'
      || typeof driver.startSession !== 'function'
      || typeof driver.resumeSession !== 'function'
      || typeof driver.sendMessage !== 'function') {
      throw new CodingNsRpcError('CODINGNS_CLI_UNSUPPORTED', `Agent 不支持 Provider History: ${adapterId}`)
    }
    return driver as CommandCodeHistoryDriver
  }

  private requireEnabledDriver(adapterId: CodingNsCliAdapterId): CodingNsCliDriver {
    const driver = this.requireDriver(adapterId)
    if (!this.isEnabled(adapterId)) throw new CodingNsRpcError('CODINGNS_CLI_DISABLED', `Agent 已停用: ${adapterId}`)
    return driver
  }

  private requireSession(sessionId: string): CodingNsCliSessionConfig {
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.adapterId === 'dsh') throw new CodingNsRpcError('CODINGNS_CLI_INVALID_SESSION', '会话未绑定外部 Agent')
    return session
  }
}

function isFreshProviderState(checkedAt: string | undefined, ttlMs: number): boolean {
  if (checkedAt === undefined || ttlMs <= 0) return false
  const timestamp = Date.parse(checkedAt)
  return Number.isFinite(timestamp) && Date.now() - timestamp < ttlMs
}

function providerProbeKey(record: CodingNsCliSessionRecord): string {
  return JSON.stringify([
    record.dshSessionId,
    record.adapterId,
    record.providerSessionId ?? null,
    record.rawStoreRef ?? null,
  ])
}

function delay(milliseconds: number): Promise<void> {
  return milliseconds <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function closeAgentIterator(iterator: AsyncIterator<CodingNsAgentEvent>): Promise<void> {
  try { await iterator.return?.() } catch { /* 驱动清理失败不能阻断 Registry 释放 */ }
}

async function forEachConcurrent<T>(
  values: readonly T[],
  concurrency: number,
  task: (value: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0
  const workerCount = Math.min(concurrency, values.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex
      nextIndex += 1
      await task(values[index]!)
    }
  })
  await Promise.all(workers)
}

function detectionFingerprint(detection: CodingNsCliDetection): string {
  return JSON.stringify([detection.installed, detection.runtimeState, detection.command, detection.version, detection.diagnostic])
}

/**
 * 读取驱动的 Provider 配置指纹。
 *
 * 驱动未声明该方法、抛错或返回空白时一律视为「无法判断」，调用方不得据此失效
 * 缓存——指纹只是让配置变化立刻生效的加速手段，不能成为目录可用的前提。
 */
function readCatalogFingerprint(driver: CodingNsCliDriver): string | undefined {
  const read = driver.catalogFingerprint
  if (read === undefined) return undefined
  try {
    const value = read.call(driver)
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  } catch {
    return undefined
  }
}

function catalogHasModels(catalog: CodingNsCliModelCatalog): boolean {
  return catalog.fallback !== true && catalog.groups.some((group) => group.models.length > 0)
}

function mergePreferenceRecords(
  legacy: Readonly<Record<string, CodingNsCliAdapterPreference>>,
  configured: Readonly<Record<string, CodingNsCliAdapterPreference>> | undefined,
): Readonly<Record<string, CodingNsCliAdapterPreference>> {
  const merged: Record<string, CodingNsCliAdapterPreference> = {}
  for (const [adapterId, preference] of Object.entries(legacy)) {
    const normalized = normalizePreference(preference)
    if (normalized !== undefined) merged[adapterId] = normalized
  }
  for (const [adapterId, preference] of Object.entries(configured ?? {})) {
    const normalized = normalizePreference(preference)
    if (normalized === undefined) continue
    merged[adapterId] = { ...merged[adapterId], ...normalized }
  }
  return merged
}

function normalizePreference(value: CodingNsCliAdapterPreference | undefined): CodingNsCliAdapterPreference | undefined {
  if (value === undefined) return undefined
  const modelId = value.modelId?.trim()
  const effortId = value.effortId?.trim()
  const serviceTierId = value.serviceTierId?.trim()
  if (modelId === undefined && effortId === undefined && serviceTierId === undefined && value.translationEnabled === undefined && value.nativeApprovalMode === undefined) return undefined
  return {
    ...(modelId ? { modelId } : {}),
    ...(effortId ? { effortId } : {}),
    ...(serviceTierId ? { serviceTierId } : {}),
    ...(value.translationEnabled === undefined ? {} : { translationEnabled: value.translationEnabled }),
    ...(value.nativeApprovalMode === undefined ? {} : { nativeApprovalMode: value.nativeApprovalMode }),
  }
}

function hasMissingPreferences(
  configured: Readonly<Record<string, CodingNsCliAdapterPreference>> | undefined,
  legacy: Readonly<Record<string, CodingNsCliAdapterPreference>>,
): boolean {
  for (const [adapterId, legacyPreference] of Object.entries(legacy)) {
    const current = configured?.[adapterId]
    if (legacyPreference.modelId !== undefined && !hasText(current?.modelId)) return true
    if (legacyPreference.effortId !== undefined && !hasText(current?.effortId)) return true
    if (legacyPreference.serviceTierId !== undefined && !hasText(current?.serviceTierId)) return true
    if (legacyPreference.translationEnabled !== undefined && current?.translationEnabled === undefined) return true
  }
  return false
}

function hasText(value: string | undefined): boolean {
  return value?.trim() !== '' && value !== undefined
}

function preferenceSnapshot(
  preferences: ReadonlyMap<string, CodingNsCliAdapterPreference>,
): Record<string, CodingNsCliAdapterPreference> {
  return Object.fromEntries([...preferences.entries()].map(([adapterId, preference]) => [adapterId, { ...preference }]))
}

/** Overlay DSH's current native route so subscription checks use the selected model. */
function mergeDshNativeSelection(
  config: CodingNsCliSessionConfig,
  session: unknown,
  currentSelection?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string },
): CodingNsCliSessionConfig {
  if (config.adapterId !== 'dsh') return config
  const root = asRecord(session)
  const rows = asRecord(root?.record)?.rows
  const selectionRow = asRecord(asRecord(rows)?.modelSelection)
  const selection = asRecord(currentSelection) ?? asRecord(root?.modelSelection) ?? selectionRow
  const value = asRecord(selection?.val) ?? selection
  const lastUsed = asRecord(value?.lastUsed)
  const next = asRecord(value?.next)
  const pending = asRecord(value?.pending)
  const direct = stringValue(value?.provider) !== undefined && stringValue(value?.model) !== undefined ? value : undefined
  // Prefer the explicit pending/next route; lastUsed can describe a previous
  // model until DSH consumes the newly selected one.
  const candidate = direct ?? pending ?? next ?? lastUsed
  if (candidate === null) return config
  const providerId = stringValue(candidate.provider)
  const modelId = stringValue(candidate.model)
  const effortId = stringValue(candidate.reasoningEffort)
  return {
    ...config,
    ...(providerId === undefined ? {} : { providerId }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(effortId === undefined ? {} : { effortId }),
  }
}

/** 以内存配置为主、用持久化记录补齐 Provider 续接所需的身份字段。 */
function mergeStoredSessionFields(
  config: CodingNsCliSessionConfig,
  stored: CodingNsCliSessionRecord | undefined,
): CodingNsCliSessionConfig {
  if (stored === undefined || stored.adapterId !== config.adapterId) return config
  return {
    ...config,
    ...(config.nativeApprovalMode === undefined && stored.nativeApprovalMode !== undefined ? { nativeApprovalMode: stored.nativeApprovalMode } : {}),
    ...(config.providerSessionId === undefined && stored.providerSessionId !== undefined ? { providerSessionId: stored.providerSessionId } : {}),
    ...(config.rawStoreRef === undefined && stored.rawStoreRef !== undefined ? { rawStoreRef: stored.rawStoreRef } : {}),
    ...(config.modelId === undefined && stored.modelId !== undefined ? { modelId: stored.modelId } : {}),
    ...(config.effortId === undefined && stored.effortId !== undefined ? { effortId: stored.effortId } : {}),
    ...(config.serviceTierId === undefined && stored.serviceTierId !== undefined ? { serviceTierId: stored.serviceTierId } : {}),
    ...(config.translationEnabled === undefined && stored.translationEnabled !== undefined ? { translationEnabled: stored.translationEnabled } : {}),
    ...(config.zcodeReplyLanguage === undefined && stored.zcodeReplyLanguage !== undefined ? { zcodeReplyLanguage: stored.zcodeReplyLanguage } : {}),
    ...(config.antigravityOrchestrator === undefined && stored.antigravityOrchestrator !== undefined ? { antigravityOrchestrator: stored.antigravityOrchestrator } : {}),
    ...(config.delegatedTargets === undefined && stored.delegatedTargets !== undefined && stored.delegatedTargets.length > 0 ? { delegatedTargets: stored.delegatedTargets } : {}),
  }
}

function withTurnPermission(input: CodingNsCliTurnInput, permission: CodingNsCliTurnInput['permission']): CodingNsCliTurnInput {
  const { permission: _refreshed, ...rest } = input
  return permission === undefined ? rest : { ...rest, permission: { ...permission } }
}

function withCodexContextWindow(input: CodingNsCliTurnInput, adapterId: CodingNsCliAdapterId): CodingNsCliTurnInput {
  if (adapterId !== 'codex') return input
  const supplied = input.modelContextWindow
  const contextWindow = typeof supplied === 'number' && Number.isSafeInteger(supplied) && supplied > 0
    ? supplied
    : knownCodexContextWindow(input.modelId)
  return contextWindow === undefined ? input : { ...input, modelContextWindow: contextWindow }
}

function usageSnapshot(event: Extract<CodingNsAgentEvent, { type: 'usage' }>): CodingNsCliSessionUsage {
  return {
    inputTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    ...(event.totalTokens === undefined ? {} : { totalTokens: event.totalTokens }),
    ...(event.contextWindow === undefined ? {} : { contextWindow: event.contextWindow }),
    ...(event.contextTokens === undefined ? {} : { contextTokens: event.contextTokens }),
    ...(event.contextUsageRatio === undefined ? {} : { contextUsageRatio: event.contextUsageRatio }),
    ...(event.autoCompactThresholdTokens === undefined ? {} : { autoCompactThresholdTokens: event.autoCompactThresholdTokens }),
    ...(event.providerCredits === undefined ? {} : { providerCredits: event.providerCredits }),
    capturedAt: Date.now(),
  }
}

const AUTO_COMPACTION_THRESHOLD_RATIO = readRatioOverride('CODINGNS_AUTO_COMPACT_RATIO', 0.8)
const AUTO_COMPACTION_COOLDOWN_MS = readNumberOverride('CODINGNS_AUTO_COMPACT_COOLDOWN_MS', 10 * 60_000)
const AUTO_COMPACTION_SETTLE_MS = readNumberOverride('CODINGNS_AUTO_COMPACT_SETTLE_MS', 3_000)
/** 是否显式覆盖过阈值比例；覆盖时忽略 Provider 原生阈值。 */
const COMPACTION_RATIO_OVERRIDDEN = (process.env.CODINGNS_AUTO_COMPACT_RATIO ?? '').trim() !== ''
/** 自动压缩自己的等待上限；超时只放弃这一次，不影响会话。 */
const AUTO_COMPACTION_TIMEOUT_MS = 300_000
/** 读取原生阈值的时间上限：只读一次快照，慢就放弃并退回比例。 */
const AUTO_COMPACTION_THRESHOLD_TIMEOUT_MS = 3_000
const AUTO_COMPACTION_WAIT_POLL_MS = 200

function readRatioOverride(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback
}

function readNumberOverride(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * 判断当前用量是否已经需要压缩。
 *
 * 只认权威的**上下文占用**（`contextTokens`，由用量事件按请求粒度给出）：
 * 整轮的累计 token 会把压缩误判成每轮都触发。窗口缺失时退回比例字段；
 * 两者都没有就一律不自动压缩，宁可不动也不能误伤。
 */
function autoCompactionDue(usage: CodingNsCliSessionUsage | undefined, ratio: number, ratioOverridden: boolean): boolean {
  if (usage === undefined) return false
  const hasTokens = typeof usage.contextTokens === 'number' && Number.isFinite(usage.contextTokens) && usage.contextTokens >= 0
  // 显式覆盖了比例（环境变量或构造选项）时忽略原生阈值，直接按比例判定。
  if (hasTokens && ratioOverridden && typeof usage.contextWindow === 'number' && usage.contextWindow > 0) {
    return usage.contextTokens! >= usage.contextWindow * ratio
  }
  // 原生阈值优先：Provider 自己定的口径比我们猜的比例更贴近它的实际行为。
  if (hasTokens && typeof usage.autoCompactThresholdTokens === 'number' && usage.autoCompactThresholdTokens > 0) {
    return usage.contextTokens! >= usage.autoCompactThresholdTokens
  }
  if (hasTokens && typeof usage.contextWindow === 'number' && usage.contextWindow > 0) {
    return usage.contextTokens! >= usage.contextWindow * ratio
  }
  if (typeof usage.contextUsageRatio === 'number' && Number.isFinite(usage.contextUsageRatio)) return usage.contextUsageRatio >= ratio
  return false
}

/** 日志用的规模摘要；不含消息内容。 */
function usageSummaryForLog(usage: CodingNsCliSessionUsage | undefined): string {
  if (usage === undefined) return '规模未知'
  const ratio = usage.contextUsageRatio
  const threshold = usage.autoCompactThresholdTokens === undefined
    ? ''
    : `，原生阈值 ${usage.autoCompactThresholdTokens}`
  return `${usage.contextTokens ?? '?'} / ${usage.contextWindow ?? '?'} tokens（${ratio === undefined ? '比例未知' : `${Math.round(ratio * 100)}%`}${threshold}）`
}

/** 说明本次判定实际用的阈值来源，便于确认走的是原生口径还是兜底比例。 */
function describeCompactionThreshold(
  usage: CodingNsCliSessionUsage | undefined,
  ratio: number,
  ratioOverridden: boolean,
): string {
  if (usage !== undefined && !ratioOverridden
    && typeof usage.autoCompactThresholdTokens === 'number' && usage.autoCompactThresholdTokens > 0) {
    return `原生 ${usage.autoCompactThresholdTokens}`
  }
  if (usage !== undefined && typeof usage.contextWindow === 'number' && usage.contextWindow > 0) {
    return `比例 ${Math.round(ratio * 100)}% ≈ ${Math.round(usage.contextWindow * ratio)}`
  }
  return `比例 ${Math.round(ratio * 100)}%`
}

function lastUsageField(usage: CodingNsCliSessionUsage | undefined): { readonly lastUsage?: CodingNsCliSessionUsage } {
  return usage === undefined ? {} : { lastUsage: usage }
}

function asRecord(value: unknown): Record<string, any> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, any> : null
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const nodeTimer = timer as ReturnType<typeof setTimeout> & { unref?: () => void }
  nodeTimer.unref?.()
}

/** 提取最近一条真实人类用户消息的稳定标识（id / source.rpcId），供实时 steer 去重与同文案插话识别。 */
function latestHumanMessageKey(messages: readonly CodingNsCliMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'user') continue
    const source = isRecord(message.source) ? message.source : null
    if (source !== null && source.kind !== undefined && source.kind !== 'user') continue
    return stringValue(message.id) ?? stringValue(source?.rpcId)
  }
  return undefined
}

/** 判断驱动 steer 失败是否源于“旧回合已结束”，这类竞态可安全降级为开启新回合执行插话。 */
function isNoActiveTurnSteerError(error: unknown): boolean {
  if (isRecord(error) && error.code === 'CODINGNS_CLI_NO_ACTIVE_TURN') return true
  if (!(error instanceof Error)) return false
  return error.message === 'ZCode 没有可插话的前台回合'
    || error.message === 'Codex 会话未运行'
    || /no active turn to steer/iu.test(error.message)
}

/** 短暂探测失败保留最后一次成功入口，失败原因始终来自本次探测。 */
function detectionError(reason: NonNullable<CodingNsCliDetection['detectionFailure']>, previous?: CodingNsCliDetection, diagnostic?: string): CodingNsCliDetection {
  return {
    ...failedDetection(reason),
    ...(previous?.installed ? { installed: true, version: previous.version, command: previous.command } : {}),
    ...(diagnostic === undefined ? {} : { diagnostic }),
  }
}
