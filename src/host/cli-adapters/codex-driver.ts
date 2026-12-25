import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { CodingNsAgentEvent, CodingNsAgentImageArtifact, CodingNsAgentQuestionResponse, CodingNsCliModelCatalog, CodingNsCliServiceTier, CodingNsAgentPermissionResponse, CodingNsCliSandboxMode, CodingNsCliTurnInput, CodingNsCliSkillDescriptor, CodingNsCliSkillListInput } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsCliCompactionInput, CodingNsCliCompactionResult, CodingNsCliDriver, CodingNsCliSessionForkInput, CodingNsCliSessionForkResult, CodingNsCliSessionProbeInput, CodingNsCliSessionProbeResult } from './driver.js'
import { JsonRpcProcess, JsonRpcRequestError, type JsonRpcMessage } from './json-rpc-process.js'
import { detectBinary, emptyCatalog, isRecord, textValue, usageChunk } from './rpc-driver-utils.js'
import { CODEX_CATALOG, isProviderDefaultModel } from './model-catalog.js'
import { probeStoredSession, readFirstJsonRecord } from './session-probe.js'
import { firstToolText, normalizeToolStatus, serializeToolValue } from './tool-observation.js'
import { isQuestionEvent, questionAnswersRecord, readAgentQuestions } from './interaction-events.js'
import { codexBridgeArgs, codexBridgeDeveloperInstructions, codexComputerUseLaunchSettings, connectorToken, cuaToken, scheduleToken, teamBridgeToken, type CodexComputerUseMode, type CodexComputerUseServerConfig } from '../cli-bridge/injections.js'
import { CodexFileCitationNormalizer } from './codex-file-citations.js'
import { CodexPerformanceTracker } from './codex-performance.js'
import { readAgentPlan } from './agent-plan.js'
import { readCodexGoal } from './codex-progress.js'
import { codexCliCandidates } from './desktop-app-runtime.js'

export interface CodexAppServerDriverOptions {
  readonly now?: () => number
  readonly binaries?: readonly string[]
  readonly sessionRoots?: readonly string[]
  readonly spawnSync?: typeof spawnSync
  readonly spawn?: typeof spawn
  /** Computer Use 运行时策略；生产 Feature 使用 auto，受限部署可显式关闭。 */
  readonly computerUse?: CodexComputerUseMode
  /** 注入测试或受控部署提供的官方 cua_repl 配置。 */
  readonly computerUseConfig?: CodexComputerUseServerConfig
  readonly codexHome?: string
  /**
   * 插话被 Codex 以“无活动回合”拒绝后，等待真实终态通知的最长毫秒数。
   * 拒绝响应可能先于 turn/completed 到达；超时仍未收到才按正常结束处理。
   */
  readonly steerTerminalGraceMs?: number
}

/** Codex app-server 对已结束回合执行 turn/steer 时返回的固定错误文本。 */
const CODEX_NO_ACTIVE_TURN_TO_STEER = 'no active turn to steer'
const DEFAULT_STEER_TERMINAL_GRACE_MS = 2_000

interface CodexSegmentedTurn {
  readonly queue: CodexTurnEventQueue
  readonly decode: ReturnType<typeof createCodexTurnDecoder>
  removeNotificationListener: () => void
  removeAbortListener: () => void
  removeExitListener?: () => void
  terminalReason: 'stop' | 'cancel' | 'error' | null
  failure: { message: string; code?: string } | undefined
  done: boolean
  pendingChunk: CodingNsAgentEvent | undefined
  currentAssistantMessageId: string | undefined
  sawCompletedTool: boolean
}

interface CodexTurnEventQueue {
  readonly iterable: AsyncIterable<JsonRpcMessage>
  next(): Promise<IteratorResult<JsonRpcMessage>>
  push(message: JsonRpcMessage): void
  close(): void
}

/**
 * Codex 进程启动时实际下发的权限覆盖项。
 *
 * 只包含 Host 已解析到生效值的字段；缺省字段不下发 `-c`，交由 Codex 自身
 * config.toml 决定，避免把“未读到”静默当成保守策略。
 */
interface CodexLaunchPermission {
  readonly sandboxMode?: CodingNsCliSandboxMode
  readonly approvalPolicy?: 'never' | 'on-request'
}

interface CodexSession {
  readonly teamToken: string | undefined
  readonly resumeThreadId: string | undefined
  readonly runtimeEnvFingerprint: string
  readonly permission: CodexLaunchPermission | undefined
  readonly launchFingerprint: string
  readonly performance: CodexPerformanceTracker
  readonly rpc: JsonRpcProcess
  readonly cwd: string | undefined
  modelId: string | undefined
  contextWindow: number | undefined
  contextTokens: number | undefined
  threadId: string
  /**
   * 线程当前真正生效的模型。
   *
   * Codex 只在 `thread/start` 时确定线程模型：同一 app-server 进程内再次
   * `thread/resume` 不会改写已持久化的模型。必须与期望模型分开记录，才能在
   * 模型变化或线程被错误模型污染时显式纠正。
   */
  threadModelId: string | undefined
  /**
   * 线程当前真正生效的服务档位。
   *
   * `thread/start` 的响应会回显 `serviceTier`，但 `thread/settings/update` 只返回
   * `{}`：档位纠正后无法从响应读回，只能按“已下发值”记录。这样下一轮才能判断
   * 用户是否真的改了档位，而不是每轮重复下发同一次设置。
   */
  threadServiceTierId: string | undefined
  /**
   * 旧版 Codex 没有 `thread/settings/update`；失败一次后不再每轮重试。
   *
   * 模型与服务档位的纠正共用该方法，因此也共用这个能力开关。
   */
  threadSettingsUpdateUnsupported: boolean
  turnId: string | null
  providerSessionId: string
  readonly pendingPermissions: Map<string, PendingCodexPermission>
  readonly pendingQuestions: Map<string, (value: unknown) => void>
  segmentedTurn: CodexSegmentedTurn | undefined
  compacting: Promise<void> | undefined
  suppressCompactionNotifications: boolean
  readonly suppressedCompactionTurnIds: Set<string>
  pendingCompactionEvents: CodingNsAgentEvent[]
  /** 自动压缩的待闭合事务：item/started 开启，item/completed 或 turn 终结时闭合。 */
  autoCompaction: { readonly compactionId: string | undefined; open: boolean } | undefined
  /** 当前 app-server 进程按工作目录读取到的 Skill 摘要；路径只留在 Host。 */
  skillsCwd: string | undefined
  readonly skills: Map<string, CodexSkillEntry>
}

interface CodexSkillEntry extends CodingNsCliSkillDescriptor {
  /** Codex `turn/start` 的 skill 输入项需要此路径；绝不返回给 Client。 */
  readonly path?: string
}

// 只有 Provider 已明确报告超过窗口时才主动压缩；接近上限仍交给 Codex
// 自身的 auto-compact，避免对正常的高占用回合重复发起压缩。
const CODEX_COMPACTION_THRESHOLD = 1
const CODEX_COMPACTION_TIMEOUT_MS = 60_000
const CODEX_APP_SERVER_BASE_ARGS = [
  // 原生 request_permissions 默认关闭。必须在插件进程内启用，模型才能主动
  // 发出 item/permissions/requestApproval，而不是靠试写文件碰沙箱边界。
  // 用配置覆盖而非 --enable：旧版会忽略未知 feature 配置，保留原命令审批通道。
  '-c', 'features.request_permissions_tool=true',
  'app-server',
  // Codex 默认关闭 request_user_input；不开启时模型只能把“提问”写成普通文本，
  // app-server 不会发出 item/tool/requestUserInput，DSH 也就没有问题事件可投影。
  '--enable', 'default_mode_request_user_input',
] as const

/**
 * DSH 的问题面板只实现了 Codex 的同步 `request_user_input` 回路。
 *
 * Codex 0.153.0 起还会按模型目录暴露 `request_user_input_async`。该工具只
 * 追加带 `delivery: "async"` 的 AgentMessage，然后立即返回 accepted，没有可供
 * DSH 通过 `item/tool/requestUserInput` 回复的 JSON-RPC 请求。若不在模型上下文
 * 中明确约束，模型可能把“已提问”写成普通文本，回合随即结束，用户看不到可提交
 * 的问题面板。这里使用 Codex 官方建议的宿主侧 workaround：强制模型选择同步
 * 工具，并等待结构化答案。
 */
const CODEX_QUESTION_DEVELOPER_INSTRUCTIONS = [
  'CodingNS 提供的是阻塞式原生问题面板。',
  '需要向用户提问时，必须调用同步的 request_user_input 工具，提供 1 到 3 个完整问题和可选项，并等待结构化回答。',
  '不要调用 request_user_input_async，也不要只用普通文本声称问题已经发送；在收到问题回答前不要结束当前回合。',
].join('\n')

/**
 * 权限申请属于宿主接入契约，由适配器提供指令，不要求用户指定工具、参数和路径。
 * 指令负责让模型选择原生申请通道；实际执行边界仍由每轮下发的沙箱策略强制执行。
 * 这里不缓存权限档位，避免用户在后续回合切换权限后沿用旧的行为说明。
 */
const CODEX_PERMISSION_DEVELOPER_INSTRUCTIONS = [
  'CodingNS 通过 DSH 原生审批面板处理权限申请，权限边界和审批策略以当前回合的运行时上下文为准。',
  'Computer Use 只在 macOS 官方 cua_repl 运行时可用，需要系统为运行时授予屏幕录制和辅助功能权限；权限不足时如实报告失败，不要反复重试或改用命令工具绕过拒绝。',
  '操作需要额外权限且当前审批策略允许交互时，优先调用原生 request_permissions 工具，申请完成任务所需的最小文件或网络权限，并等待结构化审批结果。',
  '用户要求主动触发或验证权限申请时，应自行选择当前允许范围之外的最小权限并调用 request_permissions；工作区、/tmp、/private/tmp 和 TMPDIR 可能已可写，在这些目录执行普通写入不等于发起审批。',
  '只有当前工具列表没有 request_permissions 时，才使用原生命令工具的 require_escalated 审批通道；工具参数和目标路径由你确定，不要要求用户编写提权命令。',
  '审批策略为 never 时不要申请或反复重试；如果当前已有所需权限，如实说明无需额外授权，不要声称已发生用户审批。',
  '审批返回后检查实际授予的权限范围，只执行被授予范围内的操作；测试批准结果时选择不会覆盖已有文件的最小操作，并验证真实执行结果。',
  '权限未授予、被拒绝或取消时停止对应的受限操作，不要用其他工具或路径绕过同一次拒绝；申请已发送、命令成功和用户已批准是不同事实，报告结论必须依据实际审批及执行结果。',
].join('\n')

interface PendingCodexPermission {
  readonly resolve: (value: unknown) => void
  readonly response: 'legacy' | 'command' | 'file-change' | 'permissions'
  /**
   * `item/permissions/requestApproval` 的原始请求画像。
   *
   * 该协议的应答不是布尔值，而是 `{permissions, scope}`：批准必须回显 Codex 请求的
   * 权限范围，拒绝必须给出空画像。丢掉请求画像就无法构造合法应答。
   */
  readonly requested?: unknown
}

/** Codex app-server 的 JSON-RPC 驱动，Host 只暴露统一文本流，不暴露线程和 token。 */
export class CodexAppServerDriver implements CodingNsCliDriver {
  readonly descriptor = { id: 'codex', name: 'Codex', protocol: 'json-rpc', capabilities: ['models', 'skills', 'stream', 'resume', 'interrupt', 'tool-events', 'reasoning', 'usage', 'permission', 'questions', 'steer', 'computer-use'] as const } as const
  // Codex 一个 Provider turn 可能同时包含多个工具调用。只有 assistant item
  // 切换后才分段，不能在每个工具完成后注入下一 step。
  readonly supportsSegmentedTurns = true
  private readonly binaries: readonly string[]
  private readonly runSpawnSync: typeof spawnSync
  private readonly runSpawn: typeof spawn
  private readonly now: () => number
  private readonly sessionRoots: readonly string[]
  /** Codex 配置根目录；`config.toml` 与 `auth.json` 都位于这里。 */
  private readonly codexHome: string
  private readonly computerUseMode: CodexComputerUseMode
  private readonly computerUseConfig: CodexComputerUseServerConfig | undefined
  private readonly steerTerminalGraceMs: number
  private cachedBinary: string | null = null
  private binaryFingerprint = ''
  private readonly processes = new Set<JsonRpcProcess>()
  private readonly sessions = new Map<string, CodexSession>()
  private readonly startingSessions = new Map<string, Promise<CodexSession>>()

  constructor(options: CodexAppServerDriverOptions = {}) {
    this.binaries = options.binaries ?? codexCliCandidates()
    this.runSpawnSync = options.spawnSync ?? spawnSync
    this.runSpawn = options.spawn ?? spawn
    this.now = options.now ?? Date.now
    const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
    this.codexHome = codexHome
    // 直接构造驱动时保持旧的安全默认值；正式 Feature 显式传入 auto，避免测试
    // 或第三方嵌入在没有桌面宿主时意外启动 CUA 运行时。
    this.computerUseMode = options.computerUse ?? 'disabled'
    this.computerUseConfig = options.computerUseConfig
    this.steerTerminalGraceMs = options.steerTerminalGraceMs ?? DEFAULT_STEER_TERMINAL_GRACE_MS
    this.sessionRoots = options.sessionRoots ?? [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]
  }

  /**
   * Codex 目录语义指纹。
   *
   * 目录里的 `officialSubscription` 与 `defaultServiceTier` 完全由 `config.toml`
   * 的 `model_provider` / `openai_base_url` / `service_tier` 和 `auth.json` 的登录
   * 模式决定。用户在 cc-switch 之类的工具里切供应商时，只改写这两个文件，
   * `codex` 可执行文件不变，安装探测指纹也就不会变——若不单独比对它们，
   * 10 分钟 TTL 的目录缓存会把「第三方」判定一直沿用下去，官方订阅的 Fast
   * 档位开关就会长期不出现。
   *
   * 只对解析出的**非敏感字段**做哈希：`auth.json` 里的 token 永远不进入指纹，
   * 因此这里返回的内容不能反推凭据。
   */
  catalogFingerprint(): string | undefined {
    const config = readTextFile(join(this.codexHome, 'config.toml'))
    const auth = readTextFile(join(this.codexHome, 'auth.json'))
    // 两个文件都读不到时返回 undefined，表示无法判断；Registry 不会据此失效缓存，
    // 避免在非标准部署下把目录变成每次都重新探测。
    if (config === undefined && auth === undefined) return undefined
    const configSummary = config === undefined ? 'missing' : summarizeCodexConfig(config)
    const authSummary = auth === undefined ? 'missing' : summarizeCodexAuth(auth)
    return createHash('sha256').update(`${configSummary}\u0000${authSummary}`).digest('hex').slice(0, 16)
  }

  async detect(): Promise<{ installed: boolean; version: string | null; command: string | null }> {
    const result = await detectBinary({ adapterId: this.descriptor.id, binaries: this.binaries, spawnSync: this.runSpawnSync })
    if (result.installed) {
      this.cachedBinary = result.command
      this.binaryFingerprint = JSON.stringify([result.command, result.version])
    }
    return result
  }

  async listModels(): Promise<CodingNsCliModelCatalog> {
    const command = this.cachedBinary ?? (await this.detect()).command
    if (command === null) return emptyCatalog()
    // 模型目录查询不需要启动桌面运行时；否则每次刷新模型都会唤起 CUA 服务，
    // 还可能在没有系统权限时把一个与模型无关的失败带进目录查询。
    const rpc = new JsonRpcProcess({ command, args: this.appServerArgs(false), explicitWindowsShell: true, spawn: this.runSpawn })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'Codex', version: '0.1.1' },
        capabilities: {},
      }, { signal: controller.signal })
      rpc.notify('initialized', {})
      // config/read 让 Codex 完成一次配置加载；model/list 才返回带 effort 元数据的目录。
      const config = await rpc.request('config/read', {}, { signal: controller.signal })
      const response = await rpc.request('model/list', {}, { signal: controller.signal })
      const catalog = parseCodexCatalog(response)
      if (catalog.groups.length === 0) return CODEX_CATALOG
      // 配置里的 service_tier 是线程未显式选择时真正生效的档位：app-server 会继承
      // 它，但**不会**继承 model/list 的 defaultServiceTier。取错来源会让界面显示
      // “Fast 已开启”，而线程实际以标准档运行。
      const configuredTier = readConfiguredServiceTier(config)
      const withDefault = configuredTier === undefined ? catalog : { ...catalog, defaultServiceTier: configuredTier }
      // 服务档位是官方订阅能力。目录本身在第三方配置下也会返回 serviceTiers，
      // 必须再用账号类型确认，否则界面会给出一个切换后不生效的开关。
      // 没有任何模型声明档位时不必多花一次 RPC，保留“未确认”语义。
      if (!catalogHasServiceTiers(withDefault)) return withDefault
      const officialSubscription = await readCodexOfficialSubscription(rpc, controller.signal, config, this.codexHome)
      return officialSubscription === undefined ? withDefault : { ...withDefault, officialSubscription }
    } catch {
      return CODEX_CATALOG
    } finally {
      clearTimeout(timer)
      rpc.dispose()
    }
  }

  async probeSession(input: CodingNsCliSessionProbeInput): Promise<CodingNsCliSessionProbeResult> {
    return probeStoredSession(input, {
      roots: this.sessionRoots,
      matches: (_path, entry, id) => entry.isFile() &&
        (entry.name.endsWith(`${id}.jsonl`) || entry.name.endsWith(`${id}.jsonl.zst`)),
      validate: async (path, id) => {
        const record = await readFirstJsonRecord(path, input.signal)
        return isRecord(record?.payload) && record.payload.id === id
      },
    })
  }

  /**
   * 读取 Codex 当前工作目录的 Skill 目录。
   *
   * Skill 路径和内容只在本驱动缓存，Client 只能拿到可展示的摘要；这样既能
   * 给 DSH `/skills` 提供目录，也不会把任意本地绝对路径变成浏览器输入。
   */
  async listSkills(input: CodingNsCliSkillListInput): Promise<readonly CodingNsCliSkillDescriptor[]> {
    const command = this.cachedBinary ?? (await this.detect()).command
    if (command === null) return []
    const sessionInput: CodingNsCliTurnInput = {
      sessionId: input.sessionId,
      messages: [],
      prompt: '',
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }
    const session = await this.getSession(sessionInput, command, true)
    await this.refreshSkillCatalog(session, input.cwd, input.forceReload === true, input.signal)
    return [...session.skills.values()].map(({ path: _path, ...descriptor }) => descriptor)
  }

  /** Eagerly fork an existing Codex thread via `thread/fork` without sending a prompt. */
  async forkProviderSession(input: CodingNsCliSessionForkInput): Promise<CodingNsCliSessionForkResult | null> {
    const sourceThreadId = input.providerSessionId?.trim()
    if (!sourceThreadId) return null
    const command = this.cachedBinary ?? (await this.detect()).command
    if (command === null) return null
    const rpc = new JsonRpcProcess({
      command,
      args: this.appServerArgs(),
      cwd: input.cwd,
      explicitWindowsShell: true,
      spawn: this.runSpawn,
    })
    this.processes.add(rpc)
    rpc.addExitListener(() => { this.processes.delete(rpc) })
    try {
      input.signal?.throwIfAborted()
      await rpc.request('initialize', { clientInfo: { name: 'Codex', version: '0.1.1' }, capabilities: { experimentalApi: true } }, { signal: input.signal, killOnAbort: true })
      input.signal?.throwIfAborted()
      rpc.notify('initialized', {})
      const serviceTier = codexServiceTier(input.serviceTierId)
      const response = await rpc.request('thread/fork', {
        threadId: sourceThreadId,
        cwd: input.cwd ?? process.cwd(),
        excludeTurns: true,
        ...(!isProviderDefaultModel(input.modelId) ? { model: input.modelId } : {}),
        ...(serviceTier === undefined ? {} : { serviceTier }),
      }, { signal: input.signal, killOnAbort: true })
      const forkedThreadId = readId(response)?.trim()
      if (!forkedThreadId || forkedThreadId === sourceThreadId) return null
      return { providerSessionId: forkedThreadId }
    } finally {
      this.processes.delete(rpc)
      rpc.dispose()
    }
  }

  async compact(input: CodingNsCliCompactionInput): Promise<CodingNsCliCompactionResult> {
    input.signal?.throwIfAborted()
    if (!input.providerSessionId) throw new Error('CODEX_COMPACTION_SESSION_REQUIRED')
    const previous = this.sessions.get(input.sessionId)
    if (previous?.turnId || previous?.segmentedTurn || previous?.compacting) throw new Error('CODEX_COMPACTION_BUSY')
    const turnInput: CodingNsCliTurnInput = { ...input, messages: [], prompt: '' }
    const command = this.cachedBinary ?? (await this.detect()).command
    if (command === null) throw new Error('Codex 未安装')
    if (previous && previous.threadId !== '' && previous.threadId !== input.providerSessionId) {
      await this.retireSession(previous)
      if (this.sessions.get(input.sessionId) === previous) this.sessions.delete(input.sessionId)
    }
    let session: CodexSession | undefined
    try {
      session = await this.getSession(turnInput, command)
      if (session.threadId === '') {
        const response = await session.rpc.request('thread/resume', {
          threadId: input.providerSessionId, ...codexThreadParams(turnInput),
        }, { signal: input.signal, killOnAbort: false })
        session.threadId = readId(response) ?? input.providerSessionId
        session.providerSessionId = session.threadId
        session.threadModelId = readThreadModel(response)
        session.threadServiceTierId = readThreadServiceTier(response)
      }
      if (session.threadId !== input.providerSessionId) throw new Error('CODEX_COMPACTION_SESSION_MISMATCH')
      await this.compactThread(session, turnInput)
      return { compacted: true }
    } catch (error) {
      if (session !== undefined) {
        await this.retireSession(session)
        if (this.sessions.get(input.sessionId) === session) this.sessions.delete(input.sessionId)
      }
      throw error
    } finally {
      // Manual commands have their own command/run + command/done log. Do not replay
      // these standalone maintenance events inside the next user turn.
      if (session !== undefined) session.pendingCompactionEvents.length = 0
    }
  }

  async *executeTurn(input: CodingNsCliTurnInput): AsyncIterable<CodingNsAgentEvent> {
    const citations = new CodexFileCitationNormalizer()
    for await (const chunk of this.executeRawTurn(input)) yield* citations.push(chunk)
    yield* citations.flush()
  }

  private async *executeRawTurn(input: CodingNsCliTurnInput): AsyncIterable<CodingNsAgentEvent> {
    const command = this.cachedBinary ?? (await this.detect()).command
    if (command === null) throw new Error('Codex 未安装')
    if (input.splitToolSteps && this.supportsSegmentedTurns) {
      yield* this.executeSegmentedTurn(input, command)
      return
    }
    const session = await this.getSession(input, command)
    prepareCodexSession(session, input)
    const rpc = session.rpc
    try {
      if (session.threadId === '') {
        const threadParams = codexThreadParams(input)
        const resumeThreadId = input.providerSessionId ?? session.resumeThreadId
        const thread = resumeThreadId
          ? await rpc.request('thread/resume', { threadId: resumeThreadId, ...threadParams }, { signal: input.signal, killOnAbort: false })
          : await rpc.request('thread/start', threadParams, { signal: input.signal, killOnAbort: false })
        session.threadId = readId(thread) ?? input.providerSessionId ?? input.sessionId
        session.providerSessionId = session.threadId
        session.threadModelId = readThreadModel(thread)
        session.threadServiceTierId = readThreadServiceTier(thread)
      }
      await this.alignThreadModel(session, input)
      await this.alignThreadServiceTier(session, input)
      await this.ensureContextCapacity(session, input)
      yield* drainCompactionEvents(session)
      yield { type: 'session-binding', providerSessionId: session.providerSessionId }
      const eventQueue = createCodexTurnEventQueue()
      let turnStartResolved = false
      const notificationsBeforeTurnStart: JsonRpcMessage[] = []
      let terminalReason: 'stop' | 'cancel' | 'error' | null = null
      let failure: { message: string; code?: string } | undefined
      let sawMeaningfulEvent = false
      const acceptNotification = (message: JsonRpcMessage, allowUnidentifiedTool: boolean): void => {
        // Codex 自动压缩可能在独立的内部 turn 中运行。它不属于当前用户 turn，
        // 但压缩 item 和 thread/compacted 必须继续进入公共投影层，否则压缩虽已发生，
        // 原生会话不会显示任何 compaction 活动。
        if (isCodexCompactionNotification(message, session.threadId)) {
          const notificationTurnId = readTurnId(message)
          // 显式 thread/compact/start 由 waitForCompaction 独占消费通知并生成
          // start/summary/end，当前 turn 队列不能再次投影同一组事件。
          if (!session.suppressCompactionNotifications
            && (notificationTurnId === null || !session.suppressedCompactionTurnIds.has(notificationTurnId))) eventQueue.push(message)
          return
        }
        // `turn/steer` 可能把 Codex 的活动回合切换成新的 turnId。这里必须读取
        // 会话共享状态；闭包里的旧 turnId 会把新回合正文误判成别的回合，随后
        // 迟到的旧 turn/completed 关闭队列，表现为插话消息发送后立即消失。
        if (!isCodexNotificationForTurn(message, session.threadId, session.turnId, allowUnidentifiedTool)) return
        const turnId = readTurnId(message)
        if (turnId !== null) {
          session.turnId = turnId
        }
        eventQueue.push(withCodexPerformance(session, message))
        const reason = readCodexTerminalReason(message)
        if (reason !== null) {
          terminalReason = reason
          if (reason === 'error') failure = codexFailure(message)
          eventQueue.close()
        }
      }
      const onNotification = (message: JsonRpcMessage): void => {
        // thread/resume 后，Codex 可能把旧回合的 item 通知迟到到达，并且
        // 与本次 turn/start 的响应交错。响应返回前不能把这些通知当成当前回合，
        // 否则旧工具历史会在流式界面被追加到当前消息末尾。
        if (!turnStartResolved) {
          notificationsBeforeTurnStart.push(message)
          return
        }
        acceptNotification(message, true)
      }
      // 与父仓库 CodexRuntimeAdapter 一致：监听器必须先于 turn/start 注册，
      // 否则响应前到达的 turn/started 或文本通知也会丢失。
      const removeNotificationListener = rpc.addNotificationListener(onNotification)
      const removeExitListener = rpc.addExitListener(error => {
        if (terminalReason !== null || input.signal?.aborted) return
        terminalReason = 'error'
        failure = { message: error.message, code: 'PROVIDER_ERROR' }
        eventQueue.close()
      })
      const onAbort = (): void => {
        if (terminalReason !== null) return
        terminalReason = 'cancel'
        eventQueue.close()
      }
      if (input.signal?.aborted) onAbort()
      else input.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const response = await this.startTurn(session, input)
        // turn/start 可能因上下文超限内部触发 compact；压缩事件在重试成功后
        // 仍需先交给公共投影器，不能留在驱动的暂存队列里。
        yield* drainCompactionEvents(session)
        const responseTurnId = readTurnId(response)
        if (responseTurnId !== null) {
          session.turnId = responseTurnId
        }
        turnStartResolved = true
        // 响应前缓存的通知可能来自 thread/resume 的旧历史。没有 turnId 的事件
        // 无法证明属于本次回合，因此只能丢弃；有明确 turnId 的事件仍按原有规则处理。
        for (const message of notificationsBeforeTurnStart.splice(0)) acceptNotification(message, false)
        // 某些 app-server 会直接在 turn/start 响应中返回终态。父仓库把它
        // 归一化成 turn/completed，这里复用同一规则，避免永久等待通知。
        const responseTerminal = buildCodexCompletionNotification(response, session.threadId)
        if (responseTerminal !== null) onNotification(responseTerminal)

        const decode = createCodexTurnDecoder(input.cwd)
        for await (const message of eventQueue.iterable) {
          const rawChunk = decode(message)
          if (rawChunk === null) continue
          for (const chunk of expandCodexCompactionChunk(session, rawChunk)) {
            if (chunk.type !== 'finish') sawMeaningfulEvent = true
            yield stabilizeCodexEvent(session, chunk)
          }
        }
        if (input.signal?.aborted) await this.interrupt(input.sessionId)
      } catch (error) {
        if (input.signal?.aborted) await this.interrupt(input.sessionId)
        else if (terminalReason !== 'error') throw error
      } finally {
        input.signal?.removeEventListener('abort', onAbort)
        removeNotificationListener()
        removeExitListener()
        eventQueue.close()
      }
      // 终态 chunk 之后调用方不会再拉动本迭代器，turnId 必须在产出 finish
      // 前复位，否则下一轮 steer/interrupt 会指向已经结束的 turn。
      session.turnId = null
      const danglingCompaction = closeDanglingAutoCompaction(session)
      if (danglingCompaction !== undefined) yield stabilizeCodexEvent(session, danglingCompaction)
      if (!input.signal?.aborted && terminalReason !== 'cancel' && !sawMeaningfulEvent) {
        yield { type: 'text-delta', text: 'CODINGNS_PROVIDER_EMPTY_RESPONSE: Codex Provider 未返回任何有效事件。' }
        yield { type: 'finish', reason: 'error', ...(failure === undefined ? {} : { failure }) }
      } else {
        const reason = (terminalReason as 'stop' | 'cancel' | 'error' | null) ?? (input.signal?.aborted ? 'cancel' : 'stop')
        yield { type: 'finish', reason, ...(reason === 'error' && failure !== undefined ? { failure } : {}) }
      }
    } finally {
      // app-server 在会话结束前保持连接；但回合中止时仍挂起的问题/审批必须
      // 结算，否则 Codex 认为该 turn 还在等待输入，后续回合会卡住。
      if (input.signal?.aborted) this.releasePendingRequests(session)
    }
  }

  /**
   * 将一个 Codex turn 按 assistant item 切成多个 DSH step。
   *
   * DSH 的 step 边界只能由 Agent Loop 提交；这里仅提前结束本次 llm/stream，
   * 保留同一个 Codex turn 的通知队列，下一次 llm/stream 再继续消费它。
   */
  private async *executeSegmentedTurn(input: CodingNsCliTurnInput, command: string): AsyncIterable<CodingNsAgentEvent> {
    const session = await this.getSession(input, command)
    prepareCodexSession(session, input)
    const rpc = session.rpc
    let active: CodexSegmentedTurn | undefined
    try {
      if (session.threadId === '') {
        const threadParams = codexThreadParams(input)
        const resumeThreadId = input.providerSessionId ?? session.resumeThreadId
        const thread = resumeThreadId
          ? await rpc.request('thread/resume', { threadId: resumeThreadId, ...threadParams }, { signal: input.signal, killOnAbort: false })
          : await rpc.request('thread/start', threadParams, { signal: input.signal, killOnAbort: false })
        session.threadId = readId(thread) ?? input.providerSessionId ?? input.sessionId
        session.providerSessionId = session.threadId
        session.threadModelId = readThreadModel(thread)
        session.threadServiceTierId = readThreadServiceTier(thread)
      }
      // 只有 Host 显式声明续段时才复用挂起的 Provider 运行。新用户回合、注入
      // 失败或取消后的下一次执行必须丢弃旧段：旧段要么已经跑完，要么其队列
      // 已关闭，复用只会立刻产出 stop，把新消息变成空回合。
      const suspended = input.resumeSegmentedTurn === true
        && session.segmentedTurn !== undefined
        && !session.segmentedTurn.done
        ? session.segmentedTurn
        : undefined
      if (suspended === undefined && session.segmentedTurn !== undefined) {
        this.closeSegmentedTurn(session, session.segmentedTurn)
      }
      // 分段 step 仍属于同一个 Provider turn；恢复它时不能插入 compact turn，
      // 也不能改写线程模型或服务档位（同一个 Provider turn 中途换档会被 Codex 拒绝）。
      const hasSuspendedTurn = suspended !== undefined
      if (!hasSuspendedTurn) await this.alignThreadModel(session, input)
      if (!hasSuspendedTurn) await this.alignThreadServiceTier(session, input)
      if (!hasSuspendedTurn) await this.ensureContextCapacity(session, input)
      if (!hasSuspendedTurn) yield* drainCompactionEvents(session)
      active = suspended ?? await this.startSegmentedTurn(session, input)
      yield* drainCompactionEvents(session)
      const isNew = suspended === undefined
      if (isNew) session.segmentedTurn = active
      if (isNew) yield { type: 'session-binding', providerSessionId: session.providerSessionId }

      // DSH 原生 steer 会把消息放进下一个 step。Codex 分段流仍复用同一个
      // Provider turn，单纯续读旧队列会让这条消息只在 DSH 临时快照里出现，
      // 随即被消费掉；只有把真实用户输入转成 `turn/steer`，Codex 才会继续
      // 生成新方向的正文。内部 step 提示和问题回答不属于用户插话，不能重复注入。
      if (!isNew && isCodexSteeringInput(input)) {
        const delivered = yield* this.deliverSegmentedSteer(session, active, input, command)
        if (delivered) return
      }

      for await (const chunk of this.consumeSegment(session, active, input)) yield chunk
      if (active.done && session.segmentedTurn === active) session.segmentedTurn = undefined
    } catch (error) {
      if (active !== undefined && !active.done) this.closeSegmentedTurn(session, active)
      if (!input.signal?.aborted) throw error
      await this.interrupt(input.sessionId)
    }
  }

  /**
   * 把续段中的真实用户插话交给 Codex；返回 true 表示本次 llm/stream 已经处理完毕。
   *
   * DSH 翻译插话期间，挂起的 Provider turn 可能已经结束。此时 `turn/steer` 无处投递，
   * 只能先产出旧回合的剩余输出，再用新 turn 执行插话。只有 Codex 明确回复“无活动
   * 回合”才允许重新提交；超时或其他协议错误可能已被接收，重发会让同一输入执行两次。
   */
  private async *deliverSegmentedSteer(
    session: CodexSession,
    active: CodexSegmentedTurn,
    input: CodingNsCliTurnInput,
    command: string,
  ): AsyncGenerator<CodingNsAgentEvent, boolean> {
    let terminalFallback: ReturnType<typeof setTimeout> | undefined
    if (active.terminalReason === null) {
      try {
        await this.steer(input.sessionId, input.prompt)
        return false
      } catch (error) {
        if (!isCodexNoActiveTurnError(error)) throw error
        // 拒绝响应可能先于终态通知到达。立即关闭队列会丢弃随后到达的 interrupted
        // 或 failed，把被中断的回合误判为正常结束并重新执行插话；因此先等待真实终态。
        if (active.terminalReason === null) {
          terminalFallback = setTimeout(() => {
            active.terminalReason ??= 'stop'
            active.queue.close()
          }, this.steerTerminalGraceMs)
        }
      }
    }
    try {
      // 旧回合的剩余输出与新回合正文同属插话后的这一步。中途的 step 边界和 stop
      // 不能交给 DSH，否则 DSH 会结算这一步并再次消费同一条插话。
      while (!active.done) {
        for await (const chunk of this.consumeSegment(session, active, input)) {
          if (chunk.type === 'step-boundary') continue
          if (chunk.type === 'finish' && chunk.reason === 'stop') continue
          // 旧回合已经结束，它遗留的问题或审批无法再影响结果；直接回绝，
          // 不能让 DSH 等待用户回答一个已失效的请求而阻塞插话。
          if (chunk.type === 'question-request') {
            this.releaseStaleRequest(() => this.respondQuestion(input.sessionId, { requestId: chunk.requestId, answers: [] }))
            continue
          }
          if (chunk.type === 'permission-request') {
            this.releaseStaleRequest(() => this.respondPermission(input.sessionId, { requestId: chunk.requestId, approved: false }))
            continue
          }
          yield chunk
        }
      }
    } finally {
      clearTimeout(terminalFallback)
    }
    // 中断或失败的回合已由上面的 finish 报告终态，不能再自动执行插话。
    if (active.terminalReason !== 'stop' || input.signal?.aborted) return true
    yield* this.executeSegmentedTurn({ ...input, resumeSegmentedTurn: false }, command)
    return true
  }

  /** 回绝已结束回合遗留的反向请求；请求已被其他路径清理时忽略。 */
  private releaseStaleRequest(release: () => void): void {
    try { release() } catch { /* 请求已不存在 */ }
  }

  private async startSegmentedTurn(
    session: CodexSession,
    input: CodingNsCliTurnInput,
  ): Promise<CodexSegmentedTurn> {
    const eventQueue = createCodexTurnEventQueue()
    let turnStartResolved = false
    const notificationsBeforeTurnStart: JsonRpcMessage[] = []
    const active: CodexSegmentedTurn = {
      queue: eventQueue,
      decode: createCodexTurnDecoder(input.cwd),
      removeNotificationListener: () => undefined,
      terminalReason: null,
      failure: undefined,
      done: false,
      pendingChunk: undefined,
      currentAssistantMessageId: undefined,
      sawCompletedTool: false,
      removeAbortListener: () => undefined,
    }
    const acceptNotification = (message: JsonRpcMessage, allowUnidentifiedTool: boolean): void => {
      if (isCodexCompactionNotification(message, session.threadId)) {
        const notificationTurnId = readTurnId(message)
        // 显式 thread/compact/start 由 waitForCompaction 独占消费通知并生成
        // start/summary/end，当前分段 turn 不能再次投影同一组事件。
        if (!session.suppressCompactionNotifications
          && (notificationTurnId === null || !session.suppressedCompactionTurnIds.has(notificationTurnId))) eventQueue.push(message)
        return
      }
      // 分段流与普通流一样，插话后必须跟随会话当前 turnId，不能继续使用
      // startTurn 时捕获的旧值，否则新回合的通知会全部被丢弃。
      if (!isCodexNotificationForTurn(message, session.threadId, session.turnId, allowUnidentifiedTool)) return
      const turnId = readTurnId(message)
      if (turnId !== null) {
        session.turnId = turnId
      }
      eventQueue.push(withCodexPerformance(session, message))
      const reason = readCodexTerminalReason(message)
      if (reason !== null) {
        active.terminalReason = reason
        if (reason === 'error') active.failure = codexFailure(message)
        eventQueue.close()
      }
    }
    const onNotification = (message: JsonRpcMessage): void => {
      if (!turnStartResolved) {
        notificationsBeforeTurnStart.push(message)
        return
      }
      acceptNotification(message, true)
    }
    active.removeNotificationListener = session.rpc.addNotificationListener(onNotification)
    const onAbort = (): void => {
      active.terminalReason = 'cancel'
      eventQueue.close()
    }
    active.removeAbortListener = () => input.signal?.removeEventListener('abort', onAbort)
    if (input.signal?.aborted) onAbort()
    else input.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const response = await this.startTurn(session, input)
      const responseTurnId = readTurnId(response)
      if (responseTurnId !== null) {
        session.turnId = responseTurnId
      }
      turnStartResolved = true
      for (const message of notificationsBeforeTurnStart.splice(0)) acceptNotification(message, false)
      const responseTerminal = buildCodexCompletionNotification(response, session.threadId)
      if (responseTerminal !== null) onNotification(responseTerminal)
      active.removeExitListener = session.rpc.addExitListener(error => {
        if (active.terminalReason === null) {
          active.terminalReason = 'error'
          active.failure = { message: error.message, code: 'PROVIDER_ERROR' }
        }
        this.releasePendingRequests(session)
        eventQueue.close()
      })
      return active
    } catch (error) {
      this.closeSegmentedTurn(session, active)
      throw error
    }
  }

  private async *consumeSegment(session: CodexSession, active: CodexSegmentedTurn, input: CodingNsCliTurnInput): AsyncIterable<CodingNsAgentEvent> {
    let hasAssistantContent = false
    while (true) {
      let chunk: CodingNsAgentEvent | null
      if (active.pendingChunk !== undefined) {
        chunk = active.pendingChunk
        active.pendingChunk = undefined
      } else {
        const next = await active.queue.next()
        if (next.done) {
          if (input.signal?.aborted) throw new Error('请求已取消')
          session.turnId = null
          // finish 是调用方看到的最后一个 chunk，之后不会再拉动本迭代器。
          // 悬挂段必须在产出终态前解除，否则它会被当成下一轮的可续段复用。
          this.closeSegmentedTurn(session, active)
          const danglingCompaction = closeDanglingAutoCompaction(session)
          if (danglingCompaction !== undefined) yield stabilizeCodexEvent(session, danglingCompaction)
          const reason = active.terminalReason ?? 'stop'
          yield { type: 'finish', reason, ...(reason === 'error' && active.failure !== undefined ? { failure: active.failure } : {}) }
          return
        }
        if (input.signal?.aborted) throw new Error('请求已取消')
        chunk = active.decode(next.value)
      }
      if (chunk === null) continue

      for (const part of expandCodexCompactionChunk(session, chunk)) {
        // DSH 按 step 结算一条正文消息，工具历史却在提问时立即写入。
        // 先结算已经输出的前文，再把尚未回答的问题交给下一段，保证历史顺序。
        if (part.type === 'question-request' && hasAssistantContent) {
          active.pendingChunk = part
          yield { type: 'step-boundary' }
          return
        }
        // 一个 assistant item 可能在多个工具调用之间切换。把新 item 的首个
        // 正文留给下一次 llm/stream，当前流只返回边界，确保 DSH 先创建新 step。
        if ((part.type === 'text-delta' || part.type === 'reasoning-delta')
          && part.messageId !== undefined) {
          const previousMessageId = active.currentAssistantMessageId
          if (previousMessageId !== undefined
            && previousMessageId !== part.messageId
            && active.sawCompletedTool) {
            active.pendingChunk = part
            active.currentAssistantMessageId = part.messageId
            active.sawCompletedTool = false
            yield { type: 'step-boundary' }
            return
          }
          active.currentAssistantMessageId = part.messageId
        }
        const stabilizedChunk = stabilizeCodexEvent(session, part)
        if (stabilizedChunk.type === 'tool-event' && (stabilizedChunk.status === 'completed' || stabilizedChunk.status === 'failed')) {
          active.sawCompletedTool = true
        }
        if ((stabilizedChunk.type === 'text-delta' || stabilizedChunk.type === 'reasoning-delta') && stabilizedChunk.text !== '') {
          hasAssistantContent = true
        }
        yield stabilizedChunk
        // 提问没有普通工具的 completed 通知。调用方已等待原生问题组件并回传
        // 答案后才会继续读取，因此从这里恢复时可沿用工具完成后的消息分段规则。
        if (stabilizedChunk.type === 'question-request') active.sawCompletedTool = true
      }
    }
  }

  private closeSegmentedTurn(session: CodexSession, active: CodexSegmentedTurn): void {
    active.done = true
    active.removeAbortListener()
    active.removeNotificationListener()
    active.removeExitListener?.()
    active.queue.close()
    if (session.segmentedTurn === active) session.segmentedTurn = undefined
    this.releasePendingRequests(session)
  }

  /**
   * 释放仍挂起的反向请求。
   *
   * Codex app-server 把 `requestUserInput` 和各类审批作为 server request 发给
   * 客户端，驱动只有拿到回包才会让对应 turn 继续。回合被中止、分段被丢弃或
   * 会话被替换时，如果这些 Promise 永远不 resolve，app-server 侧就会认为
   * 该 turn 仍在等待输入；后续同一个 thread 上的新回合会表现成“发消息没有
   * 反应”或直接卡住。这里统一按“取消/拒绝”结算，属于协议层的收尾。
   */
  private releasePendingRequests(session: CodexSession): void {
    for (const resolve of session.pendingQuestions.values()) {
      try { resolve({ answers: {} }) } catch { /* 请求可能已被其他路径清理 */ }
    }
    session.pendingQuestions.clear()
    for (const requestId of session.pendingPermissions.keys()) {
      settleCodexPermission(session, { requestId, approved: false })
    }
  }

  /**
   * 让线程真正生效的模型与 DSH 当前选择的模型保持一致。
   *
   * Codex 只在 `thread/start` 时决定线程模型，同一 app-server 进程内再次
   * `thread/resume` 不会改写已持久化的模型。用户在 DSH 里切换模型后，如果不
   * 显式纠正，后续 turn 仍会沿用旧模型；而线程一旦被写入错误模型（例如历史
   * 路由把 DSH 主模型泄漏给 Codex），会话就会持续以 404 失败且无法自愈。
   * 这里只在两者确实不同时下发一次纠正，避免每个 step 都产生额外 RPC。
   */
  private async alignThreadModel(session: CodexSession, input: CodingNsCliTurnInput): Promise<void> {
    if (session.threadId === '' || session.threadSettingsUpdateUnsupported) return
    const desired = isProviderDefaultModel(input.modelId) ? undefined : input.modelId?.trim()
    if (desired === undefined || desired === '') return
    if (session.threadModelId === desired) return
    try {
      const response = await session.rpc.request(
        'thread/settings/update',
        { threadId: session.threadId, model: desired },
        { signal: input.signal, killOnAbort: false },
      )
      session.threadModelId = readThreadModel(response) ?? desired
    } catch (error) {
      // 旧版 Codex 可能没有该方法；纠正失败不能阻断本轮，模型仍由 turn 自身决定。
      // 只有“方法不存在”才永久关闭纠正，避免网络类瞬时失败让会话再也无法换模型。
      if (isMethodNotFound(error)) session.threadSettingsUpdateUnsupported = true
    }
  }

  /**
   * 让线程真正生效的服务档位与 DSH 当前选择保持一致。
   *
   * 服务档位（Codex 官方订阅的 Fast）与模型一样是线程级设置：`thread/start` 与
   * `thread/resume` 之后，线程会保留已持久化的档位。用户在 DSH 里关掉 Fast 时，
   * 如果不显式下发 `default`，后续回合仍会以加速档运行并持续消耗更多额度。
   *
   * `thread/settings/update` 的响应不回显档位，因此这里按“已下发值”记账。只在
   * 期望值与记账值确实不同时下发，避免每个 step 都产生额外 RPC。旧版 Codex 没有
   * 该方法时永久关闭纠正，模型侧能力不受影响。
   */
  private async alignThreadServiceTier(session: CodexSession, input: CodingNsCliTurnInput): Promise<void> {
    if (session.threadId === '' || session.threadSettingsUpdateUnsupported) return
    const desired = codexServiceTier(input.serviceTierId)
    // 未声明档位表示 Host 没有该选择（非 Codex 会话或旧版调用方），不能擅自改写线程档位。
    if (desired === undefined) return
    if (session.threadServiceTierId === desired) return
    try {
      await session.rpc.request(
        'thread/settings/update',
        { threadId: session.threadId, serviceTier: desired },
        { signal: input.signal, killOnAbort: false },
      )
      session.threadServiceTierId = desired
    } catch (error) {
      // 与模型纠正共用同一个能力开关：方法不存在说明这是旧版 Codex，
      // 瞬时失败则保留重试机会，否则一次抖动会让会话再也无法切换档位。
      if (isMethodNotFound(error)) session.threadSettingsUpdateUnsupported = true
    }
  }

  /** 在下一轮开始前主动压缩，避免把已满的线程直接交给 turn/start。 */
  private async ensureContextCapacity(session: CodexSession, input: CodingNsCliTurnInput): Promise<void> {
    if (session.contextWindow === undefined || session.contextTokens === undefined) return
    // 达到窗口上限时下一轮还会追加用户输入，必须在 turn/start 前压缩；
    // 只用严格大于会把恰好满窗的会话直接送进超限错误路径。
    if (session.contextTokens < session.contextWindow * CODEX_COMPACTION_THRESHOLD) return
    await this.compactThread(session, input)
  }

  /** turn/start 遇到上下文超限时压缩一次并重试，兼容关闭自动压缩的 Codex 配置。 */
  private async startTurn(session: CodexSession, input: CodingNsCliTurnInput): Promise<unknown> {
    await this.prepareSkillInputs(session, input)
    session.performance.beginTurn()
    try {
      return await session.rpc.request('turn/start', codexTurnStartParams(input, session.threadId, session.skills), { signal: input.signal, killOnAbort: false })
    } catch (error) {
      if (!isContextWindowError(error)) throw error
      await this.compactThread(session, input)
      session.performance.beginTurn()
      return session.rpc.request('turn/start', codexTurnStartParams(input, session.threadId, session.skills), { signal: input.signal, killOnAbort: false })
    }
  }

  /** 只为显式 `/skill-name` 或 `$skill-name` 预取目录；没有显式调用时保留 Codex 自己的隐式匹配。 */
  private async prepareSkillInputs(session: CodexSession, input: CodingNsCliTurnInput): Promise<void> {
    const names = codexSkillNames(input.prompt)
    if (names.length === 0) return
    const cwd = input.cwd ?? process.cwd()
    if (session.skillsCwd !== cwd) session.skills.clear()
    if (session.skillsCwd !== cwd || session.skills.size === 0) {
      try {
        await this.refreshSkillCatalog(session, cwd, false, input.signal)
      } catch (error) {
        // 旧版 app-server 可能还没有 skills/list；保留原始 Skill 文本，让 Codex
        // 继续走它自己的解析路径，而不是把一次能力探测失败变成整轮失败。
        if (!isMethodNotFound(error)) throw error
        return
      }
    }
  }

  private async refreshSkillCatalog(
    session: CodexSession,
    cwd: string | undefined,
    forceReload: boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const resolvedCwd = cwd ?? process.cwd()
    const response = await session.rpc.request('skills/list', {
      cwds: [resolvedCwd],
      ...(forceReload ? { forceReload: true } : {}),
    }, { signal, killOnAbort: false })
    const entries = parseCodexSkills(response, resolvedCwd)
    session.skills.clear()
    for (const entry of entries) session.skills.set(entry.name, entry)
    session.skillsCwd = resolvedCwd
  }

  /** thread/compact/start 立即返回，真正完成由 contextCompaction turn 的终态通知表示。 */
  private async compactThread(session: CodexSession, input: CodingNsCliTurnInput): Promise<void> {
    if (session.compacting !== undefined) return session.compacting
    // 在创建异步等待器前同步设置，避免多个 RPC 监听器交错处理同一批通知时
    // 另一个监听器重复投影显式压缩事件。
    session.suppressCompactionNotifications = true
    const compacting = this.waitForCompaction(session, input)
    session.compacting = compacting
    try {
      await compacting
      session.contextTokens = 0
    } finally {
      if (session.compacting === compacting) session.compacting = undefined
      session.suppressCompactionNotifications = false
    }
  }

  private async waitForCompaction(session: CodexSession, input: CodingNsCliTurnInput): Promise<void> {
    const compactionId = `codex-compaction-${randomUUID()}`
    session.pendingCompactionEvents.push({ type: 'context-compaction', phase: 'start', compactionId })
    let compactTurnId: string | null = null
    let sawCompaction = false
    let summary: string | undefined
    let shadowedTokenCount: number | undefined
    let shadowedItemCount: number | undefined
    let resolveDone: (() => void) | undefined
    let rejectDone: ((error: Error) => void) | undefined
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
    // The RPC acknowledges starting compaction before it finishes. Keep cancellation
    // live while awaiting its terminal notification, too.
    const onAbort = (): void => {
      rejectDone?.(input.signal?.reason instanceof Error ? input.signal.reason : new Error('CODEX_COMPACTION_CANCELLED'))
      session.rpc.dispose()
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })
    // Both an immediate abort and a failed start can reject before we await done.
    void done.catch(() => undefined)
    if (input.signal?.aborted) onAbort()
    const onNotification = (message: JsonRpcMessage): void => {
      const params = isRecord(message.params) ? message.params : null
      if (readScopedId(params, ['threadId', 'thread_id'], 'thread') !== session.threadId) return
      if (message.method === 'thread/compacted') {
        const details = compactionDetails(params)
        summary = details.summary ?? summary
        shadowedTokenCount = details.shadowedTokenCount ?? shadowedTokenCount
        shadowedItemCount = details.shadowedItemCount ?? shadowedItemCount
        resolveDone?.()
        return
      }
      if (message.method === 'item/started') {
        const item = isRecord(params?.item) ? params.item : null
        if (isCodexCompactionItemType(item?.type)) {
          sawCompaction = true
          compactTurnId = readTurnId(message)
          if (compactTurnId !== null) session.suppressedCompactionTurnIds.add(compactTurnId)
        }
        return
      }
      if (message.method === 'item/completed') {
        const item = isRecord(params?.item) ? params.item : null
        if (isCodexCompactionItemType(item?.type)) {
          const itemTurnId = readTurnId(message)
          if (itemTurnId !== null) session.suppressedCompactionTurnIds.add(itemTurnId)
          const details = compactionDetails(item)
          summary = details.summary ?? summary
          shadowedTokenCount = details.shadowedTokenCount ?? shadowedTokenCount
          shadowedItemCount = details.shadowedItemCount ?? shadowedItemCount
        }
        return
      }
      if (message.method !== 'turn/completed') return
      const turnId = readTurnId(message)
      if (sawCompaction && compactTurnId !== null && turnId !== compactTurnId) return
      if (!sawCompaction && compactTurnId === null) return
      const turn = isRecord(params?.turn) ? params.turn : null
      if (turn?.status === 'failed' || turn?.status === 'interrupted' || turn?.status === 'cancelled') {
        rejectDone?.(new Error('Codex 上下文压缩失败'))
      } else {
        resolveDone?.()
      }
    }
    const removeListener = session.rpc.addNotificationListener(onNotification)
    const removeExitListener = session.rpc.addExitListener(error => rejectDone?.(error))
    const timer = setTimeout(() => {
      rejectDone?.(new Error('Codex 上下文压缩超时'))
      session.rpc.dispose()
    }, CODEX_COMPACTION_TIMEOUT_MS)
    timer.unref?.()
    try {
      await session.rpc.request('thread/compact/start', { threadId: session.threadId }, { signal: input.signal, killOnAbort: false })
      await done
      if (summary !== undefined || shadowedTokenCount !== undefined || shadowedItemCount !== undefined) {
        // Codex 的 app-server 通知通常不携带被压缩 token 数。DSH 的
        // contextPressure 必须用该数扣除已被替换的 surface；这里使用压缩前
        // 最后一次 Provider prompt 规模作为保守锚点，不能把缺失值写成 0。
        const resolvedShadowedTokenCount = shadowedTokenCount ?? session.contextTokens
        session.pendingCompactionEvents.push({
          type: 'context-compaction',
          phase: 'summary',
          compactionId,
          ...(summary === undefined ? {} : { summary }),
          ...(resolvedShadowedTokenCount === undefined ? {} : { shadowedTokenCount: resolvedShadowedTokenCount }),
          ...(shadowedItemCount === undefined ? {} : { shadowedItemCount }),
        })
      }
      session.pendingCompactionEvents.push({ type: 'context-compaction', phase: 'end', compactionId })
    } catch (error) {
      session.pendingCompactionEvents.push({
        type: 'context-compaction',
        phase: 'end',
        compactionId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    } finally {
      clearTimeout(timer)
      removeListener()
      removeExitListener()
      input.signal?.removeEventListener('abort', onAbort)
    }
  }

  /** 将新输入 steer 到当前 Codex turn。 */
  async steer(sessionId: string, prompt: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.threadId === '' || session.turnId === null) throw new Error('Codex 会话未运行')
    // 插话协议用 expectedTurnId 校验目标回合；turnId 仅用于 turn/interrupt。
    const expectedTurnId = session.turnId
    const result = await session.rpc.request('turn/steer', {
      threadId: session.threadId,
      expectedTurnId,
      input: [{ type: 'text', text: prompt }],
    }, { killOnAbort: false })
    const turnId = readTurnId(result)
    // 等待响应期间回合可能已经结束或切换，迟到的响应不能恢复旧回合。
    if (turnId && session.turnId === expectedTurnId) session.turnId = turnId
  }

  /** 中断当前 Codex turn，但保留 app-server 线程。 */
  async interrupt(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.threadId === '' || session.turnId === null) return
    try { await session.rpc.request('turn/interrupt', { threadId: session.threadId, turnId: session.turnId }, { killOnAbort: false }) }
    catch { /* app-server 可能已经发出 turn/completed */ }
  }

  /**
   * 丢弃等待下一个 DSH step 的分段运行（取消、注入失败或切换适配器时）。
   * 队列关闭后旧回合的通知不会再被投影进下一轮，续段标记同时解除。
   */
  discardSegmentedTurn(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session?.segmentedTurn === undefined) return
    this.closeSegmentedTurn(session, session.segmentedTurn)
  }

  /** 回传原生权限请求；审批值只在 Host 进程中流转。 */
  respondPermission(sessionId: string, response: CodingNsAgentPermissionResponse): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined || !settleCodexPermission(session, response)) {
      throw new Error('Codex 权限请求不存在')
    }
  }

  /** 回传 requestUserInput 的结构化回答。 */
  respondQuestion(sessionId: string, response: CodingNsAgentQuestionResponse): void {
    const session = this.sessions.get(sessionId)
    const resolve = session?.pendingQuestions.get(response.requestId)
    if (resolve === undefined || session === undefined) throw new Error('Codex 问题请求不存在')
    session.pendingQuestions.delete(response.requestId)
    resolve({ answers: questionAnswersRecord(response) })
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.segmentedTurn !== undefined) this.closeSegmentedTurn(session, session.segmentedTurn)
      else this.releasePendingRequests(session)
    }
    for (const rpc of this.processes) rpc.dispose()
    this.sessions.clear()
    this.startingSessions.clear()
    this.processes.clear()
    this.cachedBinary = null
  }

  private appServerArgs(includeComputerUse = true): readonly string[] {
    const computerUse = codexComputerUseLaunchSettings(
      includeComputerUse ? this.computerUseMode : 'disabled',
      includeComputerUse ? this.computerUseConfig : undefined,
      this.codexHome,
    )
    return [
      ...CODEX_APP_SERVER_BASE_ARGS.slice(0, 2),
      ...computerUse.args,
      ...CODEX_APP_SERVER_BASE_ARGS.slice(2, 3),
      ...(computerUse.enabled ? ['--enable', 'computer_use'] : ['--disable', 'computer_use']),
      ...CODEX_APP_SERVER_BASE_ARGS.slice(3),
    ]
  }

  private async retireSession(session: CodexSession): Promise<void> {
    if (session.segmentedTurn !== undefined) this.closeSegmentedTurn(session, session.segmentedTurn)
    else this.releasePendingRequests(session)
    await session.rpc.disposeAndWait()
    this.processes.delete(session.rpc)
  }

  private async getSession(input: CodingNsCliTurnInput, command: string, skillDiscovery = false): Promise<CodexSession> {
    input.signal?.throwIfAborted()
    let starting = this.startingSessions.get(input.sessionId)
    while (starting !== undefined) {
      await starting
      input.signal?.throwIfAborted()
      starting = this.startingSessions.get(input.sessionId)
    }
    const previous = this.sessions.get(input.sessionId)
    const sameWorkspace = previous !== undefined && previous.cwd === input.cwd
    if (skillDiscovery && sameWorkspace && !previous.rpc.isClosed) return previous
    // 真实回合（非技能发现）若 Host 未提供权限事实，必须显式告警，不能静默按缺省处理。
    if (!skillDiscovery && input.permission === undefined) {
      console.warn(`[codingns4dsh] Codex 真实回合未收到 Host 权限事实（permission 缺省），本次启动不注入沙箱/审批覆盖，交由 Codex 自身配置；sessionId=${input.sessionId}`)
    }
    const teamToken = teamBridgeToken(input.sessionId)
    const runtimeEnvFingerprint = fingerprintRuntimeEnvironment(input.runtimeEnv)
    // Only skill discovery omits permission intentionally. Otherwise the launch
    // overrides come from the DSH-resolved effective permission: when Host has not
    // read any effective value yet, we omit the `-c` pair and let Codex use its own
    // config.toml instead of silently forcing workspace-write + on-request.
    const permission = skillDiscovery && previous !== undefined
      ? previous.permission
      : codexLaunchPermission(input)
    const launchFingerprint = JSON.stringify([command, this.binaryFingerprint, permission ?? null, connectorToken(input.sessionId), cuaToken(input.sessionId), scheduleToken(input.sessionId)])
    const canDrainClosedSegment = input.splitToolSteps === true && input.resumeSegmentedTurn === true
      && previous?.segmentedTurn !== undefined && previous.segmentedTurn.terminalReason !== null
    if (sameWorkspace
      && previous.teamToken === teamToken
      && previous.runtimeEnvFingerprint === runtimeEnvFingerprint
      && previous.launchFingerprint === launchFingerprint
      && (!previous.rpc.isClosed || canDrainClosedSegment)) return previous

    const start = this.startSession(input, command, previous, { teamToken, runtimeEnvFingerprint, permission, launchFingerprint })
    this.startingSessions.set(input.sessionId, start)
    try {
      return await start
    } finally {
      if (this.startingSessions.get(input.sessionId) === start) this.startingSessions.delete(input.sessionId)
    }
  }

  private async startSession(
    input: CodingNsCliTurnInput,
    command: string,
    previous: CodexSession | undefined,
    launch: Pick<CodexSession, 'teamToken' | 'runtimeEnvFingerprint' | 'permission' | 'launchFingerprint'>,
  ): Promise<CodexSession> {
    if (input.resumeSegmentedTurn === true && previous?.segmentedTurn !== undefined) {
      await this.retireSession(previous)
      // Do not automatically replay a partially executed prompt after replacement.
      throw new Error('Codex 启动配置或权限已更改，旧回合已停止；请重新发送后续请求。')
    }
    // 子代理托管开启时用 `-c` 覆盖注入 MCP 替身工具；工具由桥接转投成 DSH 原生子会话。
    const bridgeArgs = codexBridgeArgs(input.sessionId, this.descriptor.id)
    const magpieProvider = readCodexMagpieProvider(this.codexHome, input.runtimeEnv)
    const magpieArgs = magpieProvider === null
      ? []
      : ['-c', `model_providers.${magpieProvider}.env_http_headers.x-magpie-session=${JSON.stringify('CODINGNS_MAGPIE_SESSION')}`]
    // Codex 的 `-c` 覆盖项必须与 app-server 的其余启动参数放在同一侧；
    // 统一置于子命令前，避免不同版本对全局/子命令参数的解析差异。
    // 只下发 Host 实际解析到的权限字段；缺省字段保留 Codex 自身配置默认值。
    const { permission } = launch
    const permissionArgs = permission === undefined ? [] : [
      ...(permission.sandboxMode === undefined ? [] : ['-c', `sandbox_mode=${JSON.stringify(permission.sandboxMode)}`]),
      ...(permission.approvalPolicy === undefined ? [] : ['-c', `approval_policy=${JSON.stringify(permission.approvalPolicy)}`]),
    ]
    const rpc = new JsonRpcProcess({
      command,
      // Keep initial configuration aligned with the thread/turn policies when the
      // effective permission is known; otherwise leave it to Codex config.
      args: [...bridgeArgs, ...magpieArgs, ...permissionArgs, ...this.appServerArgs()],
      cwd: input.cwd,
      env: {
        ...(input.runtimeEnv ?? {}),
        ...(magpieProvider === null ? {} : { CODINGNS_MAGPIE_SESSION: input.sessionId }),
      },
      explicitWindowsShell: true,
      spawn: this.runSpawn,
    })
    const session: CodexSession = {
      ...launch,
      resumeThreadId: input.providerSessionId ?? (previous?.cwd === input.cwd ? previous?.threadId || previous?.resumeThreadId : undefined),
      performance: new CodexPerformanceTracker(this.now),
      rpc,
      cwd: input.cwd,
      modelId: input.modelId,
      contextWindow: undefined as number | undefined,
      contextTokens: undefined as number | undefined,
      threadId: '',
      threadModelId: undefined as string | undefined,
      threadServiceTierId: undefined as string | undefined,
      threadSettingsUpdateUnsupported: false,
      turnId: null as string | null,
      providerSessionId: input.providerSessionId ?? input.sessionId,
      pendingPermissions: new Map<string, PendingCodexPermission>(),
      pendingQuestions: new Map<string, (value: unknown) => void>(),
      segmentedTurn: undefined as CodexSegmentedTurn | undefined,
      compacting: undefined as Promise<void> | undefined,
      suppressCompactionNotifications: false,
      suppressedCompactionTurnIds: new Set<string>(),
      pendingCompactionEvents: [] as CodingNsAgentEvent[],
      autoCompaction: undefined as CodexSession['autoCompaction'],
      skillsCwd: undefined,
      skills: new Map<string, CodexSkillEntry>(),
    }
    this.processes.add(rpc)
    // Codex 目录发生变化时丢弃 Host 侧路径缓存；下一次显式调用会重新读取目录。
    rpc.addNotificationListener((message) => {
      if (message.method !== 'skills/changed') return
      session.skills.clear()
      session.skillsCwd = undefined
    })
    rpc.setServerRequestHandler((request) => {
      const requestId = readRequestId(request)
      if (requestId === null) return { approved: false }
      const params = isRecord(request.params) ? request.params : request
      const item = isRecord(params.item) ? params.item : params
      const method = typeof request.method === 'string' ? request.method : ''
      const type = typeof item.type === 'string' ? item.type : ''
      // 动态工具服务端请求要求客户端执行任意工具。
      // DSH 适配器只负责观察 Codex 已执行的工具，不具备安全执行任意动态工具
      // 的能力；必须显式回绝请求，不能把它挂进权限等待表，否则 Provider 会永久等待。
      if (method === ['item', 'tool', 'call'].join('/')) {
        return {
          success: false,
          contentItems: [{ type: 'inputText', text: 'CodingNS 不支持由 Codex 反向调用动态工具' }],
        }
      }
      if (isQuestionEvent(`${method} ${type}`)) {
        return new Promise<unknown>((resolve) => session.pendingQuestions.set(requestId, resolve))
      }
      const kind = permissionResponseKind(method, params)
      return new Promise<unknown>((resolve) => session.pendingPermissions.set(requestId, {
        resolve,
        response: kind,
        ...(kind === 'permissions' ? { requested: params.permissions } : {}),
      }))
    })
    try {
      if (previous !== undefined) await this.retireSession(previous)
      input.signal?.throwIfAborted()
      await rpc.request('initialize', { clientInfo: { name: 'Codex', version: '0.1.1' }, capabilities: { experimentalApi: true } }, { signal: input.signal, killOnAbort: false })
      input.signal?.throwIfAborted()
      rpc.notify('initialized', {})
      this.sessions.set(input.sessionId, session)
      return session
    } catch (error) {
      await this.retireSession(session)
      throw error
    }
  }
}

function stabilizeCodexUsage(session: CodexSession, event: CodingNsAgentEvent): CodingNsAgentEvent {
  if (event.type !== 'usage') return event
  if (event.contextTokens !== undefined) session.contextTokens = event.contextTokens
  if (event.contextWindow === undefined) return event
  if (session.contextWindow === undefined) {
    session.contextWindow = event.contextWindow
    return event
  }
  if (session.contextWindow === event.contextWindow) return event
  // 同一 Codex thread/model 的 usage 通知可能带有全局默认窗口或迟到旧值。
  // 它不能覆盖首个已确认窗口，否则 DSH 会把 256K 错显示成 1M，并跳过压缩。
  const contextTokens = event.contextTokens ?? event.inputTokens
  return {
    ...event,
    contextWindow: session.contextWindow,
    contextTokens,
    contextUsageRatio: Number(Math.min(1, contextTokens / session.contextWindow).toFixed(6)),
  }
}

function stabilizeCodexEvent(session: CodexSession, event: CodingNsAgentEvent): CodingNsAgentEvent {
  if (event.type !== 'context-compaction') return stabilizeCodexUsage(session, event)

  // 自动压缩的 item 通知没有独立 usage。压缩结束后清零本地状态，避免下一轮
  // 把压缩前的旧 prompt 规模误认为当前上下文并再次发起压缩。
  if (event.phase === 'end') {
    session.contextTokens = 0
    return event
  }

  if (event.phase !== 'summary' || event.shadowedTokenCount !== undefined || session.contextTokens === undefined) return event
  return { ...event, shadowedTokenCount: session.contextTokens }
}

function prepareCodexSession(session: CodexSession, input: CodingNsCliTurnInput): void {
  if (input.modelId !== undefined && session.modelId !== input.modelId) {
    // A model change may change context capacity, so discard the old anchor first.
    session.modelId = input.modelId
    session.contextWindow = undefined
  }
  // Host-validated Magpie metadata is authoritative for this model and must be
  // applied before the first usage event can anchor a stale provider value.
  if (typeof input.modelContextWindow === 'number'
    && Number.isSafeInteger(input.modelContextWindow)
    && input.modelContextWindow > 0) {
    session.contextWindow = input.modelContextWindow
  }
}

function fingerprintRuntimeEnvironment(environment: Readonly<Record<string, string>> | undefined): string {
  const entries = Object.entries(environment ?? {}).sort(([left], [right]) => left.localeCompare(right))
  return createHash('sha256').update(JSON.stringify(entries), 'utf8').digest('hex')
}

/**
 * Return the active Codex provider when it points at a loopback OpenAI-compatible
 * gateway. The provider override is passed only to that process, so the user's
 * config file and unrelated remote providers remain unchanged.
 */
function readCodexMagpieProvider(
  codexHome: string,
  runtimeEnv: Readonly<Record<string, string>> | undefined,
): string | null {
  const config = readTextFile(join(codexHome, 'config.toml'))
  const provider = config === undefined ? 'openai' : readCodexTopLevelString(config, 'model_provider') ?? 'openai'
  const baseUrl = readCodexProviderBaseUrl(config, provider)
    ?? (provider === 'openai'
      ? config === undefined ? undefined : readCodexTopLevelString(config, 'openai_base_url')
      : undefined)
    ?? (provider === 'openai' ? runtimeEnv?.OPENAI_BASE_URL ?? process.env.OPENAI_BASE_URL : undefined)
  if (!isLoopbackV1Url(baseUrl) || !/^[A-Za-z0-9_-]+$/u.test(provider)) return null
  return provider
}

function readCodexTopLevelString(config: string, key: string): string | undefined {
  let section = ''
  for (const rawLine of config.split(/\r?\n/u)) {
    const line = rawLine.trim()
    const sectionMatch = line.match(/^\[([^\]]+)\]$/u)
    if (sectionMatch !== null) {
      section = sectionMatch[1]?.trim() ?? ''
      continue
    }
    if (section !== '') continue
    const match = line.match(new RegExp(`^${escapeRegExp(key)}\\s*=\\s*"([^"]+)"\\s*$`, 'u'))
    if (match?.[1] !== undefined && match[1].trim() !== '') return match[1].trim()
  }
  return undefined
}

function readCodexProviderBaseUrl(config: string | undefined, provider: string): string | undefined {
  if (config === undefined) return undefined
  let section = ''
  let inProvider = false
  for (const rawLine of config.split(/\r?\n/u)) {
    const line = rawLine.trim()
    const sectionMatch = line.match(/^\[([^\]]+)\]$/u)
    if (sectionMatch !== null) {
      section = sectionMatch[1]?.trim() ?? ''
      inProvider = section === `model_providers.${provider}`
      continue
    }
    if (!inProvider) continue
    const match = line.match(/^base_url\s*=\s*"([^"]+)"\s*$/u)
    if (match?.[1] !== undefined && match[1].trim() !== '') return match[1].trim()
  }
  return undefined
}

function isLoopbackV1Url(value: string | undefined): boolean {
  if (value === undefined) return false
  try {
    const url = new URL(value)
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
      || url.hostname === '::1' || url.hostname === '[::1]'
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && loopback
      && (url.pathname === '/v1' || url.pathname.startsWith('/v1/'))
  } catch {
    return false
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function parseCodexCatalog(value: unknown): CodingNsCliModelCatalog {
  const root = isRecord(value) && isRecord(value.data) ? value.data : value
  const models = Array.isArray(root)
    ? root
    : isRecord(root) && Array.isArray(root.models) ? root.models
      : isRecord(root) && Array.isArray(root.data) ? root.data
        : []
  const items = models.flatMap((entry) => {
    if (!isRecord(entry)) return []
    if (entry.hidden === true) return []
    const id = typeof entry.model === 'string' ? entry.model.trim() : typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id) return []
    const efforts = Array.isArray(entry.supportedReasoningEfforts)
      ? [...new Set(entry.supportedReasoningEfforts.flatMap((item) => {
          const effort = typeof item === 'string'
            ? item
            : isRecord(item) && typeof item.reasoningEffort === 'string'
              ? item.reasoningEffort
              : null
          return effort?.trim() ? [effort.trim()] : []
        }))]
      : []
    const serviceTiers = parseCodexServiceTiers(entry.serviceTiers)
    return [{
      id,
      name: typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName : id,
      efforts,
      ...(serviceTiers.length === 0 ? {} : { serviceTiers }),
    }]
  })
  if (items.length === 0) return emptyCatalog()
  return {
    groups: [{ id: 'codex', name: 'Codex', models: [...new Map(items.map((item) => [item.id, item])).values()] }],
    currentModel: null,
    currentEffort: null,
  }
}

/**
 * 读取 `model/list` 的服务档位声明。
 *
 * 只接受带非空 id 的条目；`name` 缺失时回退成 id，避免界面出现空标签。
 * 已废弃的 `additionalSpeedTiers` 不参与解析：它给出的是 `fast` 这类别名，
 * 而线协议需要的是 `serviceTiers[].id`（`priority`），直接映射会下发无效取值。
 */
function parseCodexServiceTiers(value: unknown): CodingNsCliServiceTier[] {
  const entries = Array.isArray(value) ? value : []
  const tiers = entries.flatMap((entry) => {
    if (typeof entry === 'string') {
      const id = entry.trim()
      return id === '' ? [] : [{ id, name: id }]
    }
    if (!isRecord(entry)) return []
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id === '') return []
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id
    const description = typeof entry.description === 'string' && entry.description.trim() ? entry.description.trim() : undefined
    return [{ id, name, ...(description === undefined ? {} : { description }) }]
  })
  return [...new Map(tiers.map((tier) => [tier.id, tier])).values()]
}

/** 目录里是否有任何模型声明了服务档位；没有时无需再查询账号类型。 */
function catalogHasServiceTiers(catalog: CodingNsCliModelCatalog): boolean {
  return catalog.groups.some((group) => group.models.some((model) => (model.serviceTiers?.length ?? 0) > 0))
}

/**
 * 读取 Codex 配置里的 `service_tier`。
 *
 * 这是线程未显式选择时真正生效的档位：app-server 在 `thread/start` 时继承它。
 * `null` 表示配置未设置，此时线程以标准档运行；读不到字段时返回 undefined，
 * 让目录保持“未配置”而不是伪造一个档位。
 */
function readConfiguredServiceTier(config: unknown): string | null | undefined {
  if (!isRecord(config)) return undefined
  const root = isRecord(config.config) ? config.config : config
  if (!('service_tier' in root)) return undefined
  const value = root.service_tier
  if (value === null || value === undefined) return null
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * 用 `account/read` 确认当前 Codex 是否登录了官方订阅账号。
 *
 * `account.type === 'chatgpt'` is authoritative when present. Some compatible gateways
 * omit the account even when the local Codex profile uses ChatGPT OAuth, so account:null
 * may fall back to the local auth mode unless an alternate model provider is configured.
 * API-key accounts remain unavailable; an unsupported account/read method stays unknown.
 */
async function readCodexOfficialSubscription(
  rpc: JsonRpcProcess,
  signal: AbortSignal,
  config: unknown,
  codexHome: string,
): Promise<boolean | undefined> {
  try {
    const response = await rpc.request('account/read', {}, { signal })
    if (!isRecord(response)) return false
    const account = isRecord(response.account) ? response.account : null
    if (account !== null) return account.type === 'chatgpt'
    // Some compatible gateways return account:null even when Codex itself is signed in via
    // ChatGPT OAuth. Trust the local auth mode only when no alternate model provider is active.
    return !hasAlternateCodexProvider(config) && hasCodexChatGptAuth(codexHome)
  } catch {
    return undefined
  }
}

function hasAlternateCodexProvider(config: unknown): boolean {
  if (!isRecord(config)) return false
  const root = isRecord(config.config) ? config.config : config
  const provider = root.model_provider
  return typeof provider === 'string' && provider.trim() !== '' && provider.trim() !== 'openai'
}

function hasCodexChatGptAuth(codexHome: string): boolean {
  const auth = readTextFile(join(codexHome, 'auth.json'))
  if (auth === undefined) return false
  try {
    const parsed: unknown = JSON.parse(auth)
    if (!isRecord(parsed) || parsed.auth_mode !== 'chatgpt' || parsed.OPENAI_API_KEY) return false
    return isRecord(parsed.tokens)
      && typeof parsed.tokens.refresh_token === 'string'
      && parsed.tokens.refresh_token.trim() !== ''
  } catch {
    return false
  }
}

/** 同步读取文本文件；不存在或不可读时返回 undefined，调用方按“无法判断”处理。 */
function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * 从 `config.toml` 摘出影响目录语义的字段。
 *
 * 这里刻意不做完整 TOML 解析：只需覆盖两种常见写法——顶层 `key = "value"`，
 * 以及 `[model_providers.xxx]` 段内的 `base_url`。手写正则比引入解析依赖更稳，
 * 也不会因为 Codex 新增字段而改变指纹。凭据不在 config.toml 中，无需脱敏。
 */
function summarizeCodexConfig(config: string): string {
  const fields: string[] = []
  let section = ''
  for (const rawLine of config.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const sectionMatch = line.match(/^\[(?<name>[^\]]+)\]$/u)
    if (sectionMatch !== null) {
      section = sectionMatch.groups?.name?.trim() ?? ''
      continue
    }
    const assignment = line.match(/^(?<key>[A-Za-z0-9_.-]+)\s*=\s*(?<value>.*)$/u)
    if (assignment === null) continue
    const key = assignment.groups?.key ?? ''
    const value = (assignment.groups?.value ?? '').trim()
    // 顶层：决定 Provider 与档位；Provider 段内：只有 base_url 影响上游身份。
    const topLevelKeys = ['model_provider', 'model', 'service_tier', 'openai_base_url', 'profile']
    const isTopLevel = section === '' && topLevelKeys.includes(key)
    const isProviderBaseUrl = section.startsWith('model_providers.') && key === 'base_url'
    if (!isTopLevel && !isProviderBaseUrl) continue
    fields.push(`${section}.${key}=${value}`)
  }
  return fields.join('\n')
}

/**
 * 从 `auth.json` 摘出登录模式，**不读取任何凭据**。
 *
 * 官方订阅与 API key 两种登录方式的 `auth_mode` 不同；`OPENAI_API_KEY` 只取
 * 「有没有设置」这一位布尔信息，token 与 key 原文永远不进入指纹。
 */
function summarizeCodexAuth(auth: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(auth)
  } catch {
    // auth.json 不是合法 JSON（例如切换过程中被截断）：用长度当指纹，
    // 下一次读取到完整文件时指纹自然变化并触发失效。
    return `invalid:${auth.length}`
  }
  if (!isRecord(parsed)) return 'invalid:not-object'
  const mode = typeof parsed.auth_mode === 'string' ? parsed.auth_mode : 'unknown'
  const hasApiKey = typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim() !== ''
  // 只比较 token 的“有无”与 account_id 是否变化，不比较 token 内容：
  // 官方订阅每次刷新都会轮换 access_token，把 token 纳入指纹会让目录每次刷新都失效。
  const tokens = isRecord(parsed.tokens) ? parsed.tokens : undefined
  const hasTokens = tokens !== undefined && typeof tokens.refresh_token === 'string'
  const accountId = tokens !== undefined && typeof tokens.account_id === 'string' ? tokens.account_id : ''
  return `${mode}|apiKey=${hasApiKey}|tokens=${hasTokens}|account=${accountId}`
}

function createCodexTurnDecoder(cwd?: string) {
  let candidate: { messageId: string; turnId: string | null } | undefined
  return (message: JsonRpcMessage): CodingNsAgentEvent | null => {
    const params = isRecord(message.params) ? message.params : {}
    const item = isRecord(params.item) ? params.item : undefined
    if (message.method === 'error' && params.willRetry === true) {
      if (candidate === undefined || candidate.turnId !== readTurnId(message)) return null
      return { type: 'text-retry', messageId: candidate.messageId }
    }
    const chunk = codexMessageToChunk(message, cwd)
    if (chunk?.type === 'text-delta' && chunk.messageId !== undefined) {
      candidate = { messageId: chunk.messageId, turnId: readTurnId(message) }
    } else if (message.method === 'item/started' || item?.phase === 'commentary' || chunk?.type === 'tool-event'
      || chunk?.type === 'question-request' || chunk?.type === 'permission-request') {
      candidate = undefined
    }
    return chunk
  }
}

function codexMessageToChunk(message: Record<string, any>, cwd?: string): CodingNsAgentEvent | null {
  const params = isRecord(message.params) ? message.params : message
  const item = isRecord(params.item) ? params.item : params
  const method = typeof message.method === 'string' ? message.method : ''
  const type = typeof item.type === 'string' ? item.type : ''
  const text = textValue(params.delta ?? params.text ?? params.content ?? params.message)
  if (method === 'turn/plan/updated') {
    const items = readAgentPlan(params.plan, 'step')
    return items === undefined ? null : { type: 'plan-update', items }
  }
  if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
    const providerSessionId = params.threadId
    if (typeof providerSessionId !== 'string' || !providerSessionId) return null
    if (method === 'thread/goal/cleared') return { type: 'goal-update', providerSessionId, goal: null }
    if (!isRecord(params.goal) || params.goal.threadId !== undefined && params.goal.threadId !== providerSessionId) return null
    const goal = readCodexGoal(params.goal)
    return goal === null ? null : { type: 'goal-update', providerSessionId, goal }
  }
  if (isCodexCompactionItemType(type)) {
    const details = compactionDetails(item)
    const compactionId = firstToolText(item.id, params.itemId)
    const phase = method === 'thread/compacted'
      ? 'end'
      : method.includes('started') || method.includes('start')
      ? 'start'
      : method.includes('completed') || method.includes('compacted') || method.includes('summary')
        ? 'summary'
        : 'end'
    return {
      type: 'context-compaction',
      phase,
      ...(compactionId === undefined ? {} : { compactionId }),
      ...(details.summary === undefined ? {} : { summary: details.summary }),
      ...(details.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: details.shadowedTokenCount }),
      ...(details.shadowedItemCount === undefined ? {} : { shadowedItemCount: details.shadowedItemCount }),
    }
  }
  if (method === 'thread/compacted') {
    const details = compactionDetails(params)
    return {
      type: 'context-compaction',
      phase: 'end',
      ...(details.summary === undefined ? {} : { summary: details.summary }),
      ...(details.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: details.shadowedTokenCount }),
      ...(details.shadowedItemCount === undefined ? {} : { shadowedItemCount: details.shadowedItemCount }),
    }
  }
  if (method === 'turn/completed' && isContextCompactionTurn(params.turn)) {
    const compactionId = readTurnId(message)
    return { type: 'context-compaction', phase: 'end', ...(compactionId === null ? {} : { compactionId }) }
  }
  const imageArtifact = codexImageArtifact(method, type, params, item, cwd)
  if (imageArtifact !== null) return imageArtifact
  if (isQuestionEvent(`${method} ${type}`)) {
    const requestId = readRequestId(message) ?? readRequestId(params)
    const questions = readAgentQuestions(params.questions ?? item.questions ?? params)
    // JSON-RPC id 用于回复请求，官方 itemId 才是模型的工具调用 ID，供原生历史关联问题和答案。
    const callId = firstToolText(params.itemId)
    if (requestId !== null && questions.length > 0) return {
      type: 'question-request',
      requestId,
      questions,
      ...(callId === undefined ? {} : { callId }),
    }
  }
  if (method.includes('permission') || method.includes('Approval') || type.includes('permission') || type.includes('approval')) {
    const requestId = readRequestId(message) ?? readRequestId(params)
    const permission = codexPermissionDetails(method, params, item)
    const detail = permission.detail ?? text ?? undefined
    if (requestId !== null) return {
      type: 'permission-request',
      requestId,
      kind: permission.kind,
      ...(permission.toolName === undefined ? {} : { toolName: permission.toolName }),
      ...(permission.callId === undefined ? {} : { callId: permission.callId }),
      ...(detail === undefined ? {} : { detail }),
    }
  }
  const messageId = firstToolText(params.itemId, item.id)
  if (method.includes('agentMessage') || method.includes('message') && (type.includes('text') || type === '')) {
    return text ? { type: 'text-delta', text, ...(messageId === undefined ? {} : { messageId }) } : null
  }
  if (method.includes('reason') || type.includes('reason')) {
    return text ? { type: 'reasoning-delta', text, ...(messageId === undefined ? {} : { messageId }) } : null
  }
  if (isCodexCommandOutputDelta(method)) {
    const callId = firstToolText(params.itemId, item.callId, item.call_id, item.id)
    const delta = typeof params.delta === 'string' ? params.delta : typeof item.delta === 'string' ? item.delta : undefined
    if (callId !== undefined && delta !== undefined && delta !== '') {
      return {
        type: 'tool-event',
        toolName: 'command_execution',
        status: 'running',
        callId,
        output: delta,
        outputMode: 'delta',
      }
    }
    return null
  }
  if (isCodexToolEvent(method, type)) {
    const mcpToolName = type.replace(/[_-]/gu, '').toLowerCase() === 'mcptoolcall'
      ? firstToolText(item.server, item.tool) === undefined
        ? undefined
        : `${firstToolText(item.server) ?? 'mcp'}.${firstToolText(item.tool) ?? 'tool'}`
      : undefined
    const name = firstToolText(
      isFileChangeType(type) ? 'edit_file' : undefined,
      mcpToolName,
      item.name,
      item.toolName,
      item.tool,
      item.command !== undefined ? 'command_execution' : undefined,
      type,
    )
    const callId = firstToolText(item.callId, item.call_id, item.toolCallId, item.id, params.itemId)
    const agentId = firstToolText(item.agentId, item.agent_id, type.includes('agent') || type.includes('collab') ? item.id : undefined)
    const input = serializeToolValue(isFileChangeType(type) ? fileChangeToolInput(item) : item.arguments ?? item.input ?? item.command)
    // app-server v2 的 commandExecution 使用 camelCase aggregatedOutput；snake_case 保留给旧协议。
    const rawOutput = item.result ?? item.output ?? item.aggregatedOutput ?? item.aggregated_output
    const explicitError = serializeToolValue(item.error)
    const output = serializeToolValue(rawOutput)
    const exitCodeFailed = typeof item.exitCode === 'number' && item.exitCode !== 0 || typeof item.exit_code === 'number' && item.exit_code !== 0
    const failed = explicitError !== undefined || exitCodeFailed || method.includes('failed') || normalizeToolStatus(item.status ?? item.state, 'running') === 'failed'
    const fallback = failed ? 'failed' : method.includes('completed') || output !== undefined ? 'completed' : 'running'
    const detail = serializeToolValue(item.detail ?? item.description)
    return {
      type: 'tool-event',
      toolName: name ?? (agentId ? 'subagent' : 'tool'),
      status: normalizeToolStatus(item.status ?? item.state, fallback),
      ...(callId ? { callId } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(failed
        ? { error: explicitError ?? output ?? '工具执行失败' }
        : output === undefined ? {} : { output }),
      ...(!failed && output !== undefined ? { outputMode: 'snapshot' as const } : {}),
      ...(agentId ? { agentId } : {}),
      ...(detail !== undefined ? { detail } : {}),
    }
  }
  return codexUsageChunk(params)
}

/**
 * Codex image_gen 在不同版本有两种结果：旧版提供 saved_path，新版扩展可能只
 * 提供 image_generation_end.result 的 base64 PNG。两者都在 Host 内转成附件，不能
 * 把 result 放进普通工具文本，也不能让 Client 读取 Provider 的原始路径。
 */
function codexImageArtifact(
  method: string,
  type: string,
  params: Record<string, any>,
  item: Record<string, any>,
  cwd?: string,
): CodingNsAgentImageArtifact | null {
  const marker = `${method} ${type} ${firstToolText(item.name, item.toolName, item.tool) ?? ''}`.toLowerCase()
  if (!/(?:image[_/-]?generation|image[_/-]?gen|imagegeneration)/u.test(marker)) return null
  const rawPath = firstToolText(
    item.saved_path,
    item.savedPath,
    item.output_path,
    item.outputPath,
    item.image_path,
    item.imagePath,
    params.saved_path,
    params.savedPath,
  )
  const path = rawPath === undefined ? undefined : resolve(cwd ?? process.cwd(), rawPath)
  const data = codexImageData(item.result ?? params.result ?? item.image ?? params.image)
  if (path === undefined && data === undefined) return null
  return {
    type: 'image-artifact',
    ...(path === undefined ? {} : { path }),
    ...(data === undefined ? {} : { data }),
    ...(data === undefined ? {} : { mediaType: 'image/png' as const }),
    ...(path === undefined ? {} : { name: basename(path) }),
  }
}

function codexImageData(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const candidate = value.trim()
    if (/^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/u.test(candidate)) return candidate
    if (candidate.length >= 128 && candidate.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(candidate)) return candidate
    return undefined
  }
  if (!isRecord(value)) return undefined
  return codexImageData(value.b64_json ?? value.base64 ?? value.data ?? value.image_url ?? value.url)
}

/** Codex 明确拒绝插话且未接收输入时才返回 true；其他错误都可能已被接收。 */
function isCodexNoActiveTurnError(error: unknown): boolean {
  return error instanceof JsonRpcRequestError && error.message === CODEX_NO_ACTIVE_TURN_TO_STEER
}

/** 判断分段续流是否带来了新的真实用户插话。 */
function isCodexSteeringInput(input: CodingNsCliTurnInput): boolean {
  if (input.resumeSegmentedTurn !== true || input.steerAlreadyDelivered === true || input.prompt.trim() === '') return false
  if (input.peerInput) return true
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index]
    if (message?.role !== 'user') continue
    const source = isRecord(message.source) ? message.source : null
    // 旧版调用方没有 source 时按真实用户输入兼容；DSH 内部 notice、问题回答
    // 等带 source 的控制消息必须排除，避免把同一份上下文再次 steer 给 Codex。
    return source === null || source.kind === undefined || source.kind === 'user'
  }
  return false
}

function* drainCompactionEvents(session: CodexSession): Generator<CodingNsAgentEvent> {
  while (session.pendingCompactionEvents.length > 0) {
    const event = session.pendingCompactionEvents.shift()
    if (event !== undefined) yield event
  }
}

/**
 * 把自动压缩的 item 生命周期展开成闭合的 start/summary/end 事务。
 *
 * Codex 0.158 起，压缩只通过 contextCompaction item 的 started/completed 通知
 * 发布，`thread/compacted`（ContextCompactedNotification）已废弃且不再发送。
 * 而 DSH 会话格式要求每个 compaction/start 必须由 compaction/end 闭合，否则
 * 历史加载会以 "turn/end crosses an open compaction" 失败。这里在 item/completed
 * 之后合成 end，同时兼容旧版 Codex 仍会发送的 thread/compacted 完成信号。
 */
function* expandCodexCompactionChunk(session: CodexSession, chunk: CodingNsAgentEvent): Generator<CodingNsAgentEvent> {
  if (chunk.type !== 'context-compaction') {
    yield chunk
    return
  }
  if (chunk.phase === 'start') {
    if (session.autoCompaction?.open === true && session.autoCompaction.compactionId === chunk.compactionId) {
      yield chunk
      return
    }
    session.autoCompaction = { compactionId: chunk.compactionId, open: true }
    yield chunk
    return
  }
  if (chunk.phase === 'summary') {
    yield chunk
    const pending = session.autoCompaction
    if (pending !== undefined && pending.open) {
      pending.open = false
      yield {
        type: 'context-compaction',
        phase: 'end',
        ...(chunk.compactionId === undefined ? {} : { compactionId: chunk.compactionId }),
      }
    }
    return
  }
  const pending = session.autoCompaction
  if (pending !== undefined) {
    if (pending.open) {
      // item/started 之后直接收到完成信号（旧版 Codex 的 thread/compacted）：
      // 由该信号闭合事务。
      pending.open = false
      yield chunk
    }
    // 已经由 item/completed 合成过 end 的重复完成信号不再下发；桥接层虽然
    // 对重复 end 幂等，但重复通知没有新的语义。
    return
  }
  yield chunk
}

/** 流终结时为未收到完成通知的自动压缩补一个 end，避免会话日志残留未闭合事务。 */
function closeDanglingAutoCompaction(session: CodexSession): CodingNsAgentEvent | undefined {
  const pending = session.autoCompaction
  if (pending === undefined || !pending.open) return undefined
  session.autoCompaction = undefined
  return {
    type: 'context-compaction',
    phase: 'end',
    ...(pending.compactionId === undefined ? {} : { compactionId: pending.compactionId }),
  }
}

interface CodexCompactionDetails {
  readonly summary?: string
  readonly shadowedTokenCount?: number
  readonly shadowedItemCount?: number
}

function compactionDetails(value: unknown): CodexCompactionDetails {
  if (!isRecord(value)) return {}
  const nested = isRecord(value.compaction) ? value.compaction : isRecord(value.item) ? value.item : value
  const summary = textValue(nested.summary ?? nested.summaryText ?? nested.compactionSummary)
  const shadowedTokenCount = optionalToken(nested.shadowedTokenCount ?? nested.shadowed_tokens ?? nested.compactedTokens)
  const shadowedItemCount = optionalToken(nested.shadowedItemCount ?? nested.shadowed_items ?? nested.compactedItems)
  return {
    ...(summary === null || summary.trim() === '' ? {} : { summary: summary.trim() }),
    ...(shadowedTokenCount === undefined ? {} : { shadowedTokenCount }),
    ...(shadowedItemCount === undefined ? {} : { shadowedItemCount }),
  }
}

function isContextCompactionTurn(value: unknown): boolean {
  if (!isRecord(value)) return false
  const kind = String(value.type ?? value.kind ?? value.name ?? '').toLowerCase()
  return kind.includes('contextcompaction') || kind.includes('compaction')
}

interface CodexPermissionDetails {
  readonly kind: string
  readonly toolName?: string
  readonly callId?: string
  readonly detail?: string
}

function codexPermissionDetails(method: string, params: Record<string, any>, item: Record<string, any>): CodexPermissionDetails {
  const fileChange = method.includes('fileChange') || method.includes('file_change') || String(item.type ?? '').toLowerCase() === 'filechange'
  // 沙箱提权请求没有 command/grantRoot，只有一个待授予的权限画像；
  // 必须把画像摘要带进 detail，否则审批弹窗只会显示一个空理由。
  const permissions = method.includes('permissions') && method.includes('Approval') ? params.permissions : undefined
  const command = typeof params.command === 'string' ? params.command : typeof item.command === 'string' ? item.command : undefined
  const reason = typeof params.reason === 'string' ? params.reason : typeof params.description === 'string' ? params.description : undefined
  const grantRoot = typeof params.grantRoot === 'string' ? params.grantRoot : undefined
  const paths = permissionPaths(params.fileChanges ?? params.file_changes ?? item.changes)
  const callId = firstToolText(params.callId, params.call_id, params.itemId, item.id)
  const detail = [reason, command, paths.length > 0 ? `文件: ${paths.join(', ')}` : undefined, grantRoot ? `允许写入: ${grantRoot}` : undefined, permissionProfileSummary(permissions)]
    .filter((value): value is string => value !== undefined && value.trim() !== '')
    .join('；')
  return {
    kind: permissions !== undefined ? 'permissions' : typeof params.kind === 'string' ? params.kind : fileChange ? 'file_change' : 'command',
    ...(fileChange ? { toolName: 'edit' } : {}),
    ...(callId === undefined ? {} : { callId }),
    ...(detail === '' ? {} : { detail }),
  }
}

/** 把权限画像压成一句可读摘要；未知形状返回 undefined，不猜测语义。 */
function permissionProfileSummary(value: unknown): string | undefined {
  const profile = isRecord(value) ? value : null
  if (profile === null) return undefined
  const fileSystem = isRecord(profile.fileSystem) ? profile.fileSystem : null
  const network = isRecord(profile.network) ? profile.network : null
  const parts: string[] = []
  const write = stringList(fileSystem?.write)
  const read = stringList(fileSystem?.read)
  if (write.length > 0) parts.push(`请求写入: ${write.join(', ')}`)
  if (read.length > 0) parts.push(`请求读取: ${read.join(', ')}`)
  if (network?.enabled === true) parts.push('请求网络访问')
  return parts.length === 0 ? undefined : parts.join('；')
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : []
}

function permissionPaths(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => permissionPaths(entry))
  if (!isRecord(value)) return []
  const path = firstToolText(value.path, value.filePath, value.file_path)
  return path === undefined ? [] : [path]
}

function isFileChangeType(type: string): boolean {
  return type.replace(/[_-]/gu, '').toLowerCase() === 'filechange'
}

function fileChangeToolInput(item: Record<string, any>): unknown {
  const changes = Array.isArray(item.changes) ? item.changes : []
  return {
    changes: changes.map((change) => isRecord(change) ? {
      file_path: firstToolText(change.path, change.filePath, change.file_path) ?? '',
      ...(typeof change.kind === 'string' ? { kind: change.kind } : {}),
      ...(typeof change.diff === 'string' ? { diff: change.diff } : typeof change.patch === 'string' ? { diff: change.patch } : {}),
    } : change),
  }
}

/** Codex app-server 的 inputTokens 是含缓存读取的完整输入，cachedInputTokens 是其中已命中的子集。 */
function codexUsageChunk(params: Record<string, any>): CodingNsAgentEvent | null {
  const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : isRecord(params.token_usage) ? params.token_usage : null
  if (tokenUsage === null) return usageChunk(params)
  const latest = isRecord(tokenUsage.last)
    ? tokenUsage.last
    : isRecord(tokenUsage.lastUsage)
      ? tokenUsage.lastUsage
      : isRecord(tokenUsage.last_token_usage)
        ? tokenUsage.last_token_usage
        : isRecord(tokenUsage.total)
          ? tokenUsage.total
          : tokenUsage
  const inputTokens = optionalToken(latest.inputTokens ?? latest.input_tokens)
  const cacheReadTokens = optionalToken(latest.cachedInputTokens ?? latest.cached_input_tokens)
  const usage = usageChunk({
    inputTokens: inputTokens ?? 0,
    ...(latest.outputTokens === undefined && latest.output_tokens === undefined ? {} : { outputTokens: latest.outputTokens ?? latest.output_tokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(latest.totalTokens === undefined && latest.total_tokens === undefined ? {} : { totalTokens: latest.totalTokens ?? latest.total_tokens }),
  })
  if (usage === null) return null
  if (usage.type !== 'usage') return null
  const contextWindowValue = optionalToken(
    tokenUsage.contextWindow
      ?? tokenUsage.context_window
      ?? tokenUsage.modelContextWindow
      ?? tokenUsage.model_context_window
      ?? latest.contextWindow
      ?? latest.context_window
      ?? latest.modelContextWindow
      ?? latest.model_context_window
      ?? params.contextWindow
      ?? params.context_window,
  )
  const contextWindow = contextWindowValue !== undefined && contextWindowValue > 0 ? contextWindowValue : undefined
  const contextTokens = usage.inputTokens
  return {
    ...usage,
    ...(params.codingnsCodexPerformance === undefined ? {} : { codexPerformance: params.codingnsCodexPerformance }),
    ...(contextWindow === undefined ? {} : {
      contextWindow,
      contextTokens,
      contextUsageRatio: Number(Math.min(1, contextTokens / contextWindow).toFixed(6)),
    }),
  }
}

function optionalToken(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function withCodexPerformance(session: CodexSession, message: JsonRpcMessage): JsonRpcMessage {
  const performance = session.performance.observe(message)
  return performance === undefined ? message : {
    ...message, params: { ...(isRecord(message.params) ? message.params : {}), codingnsCodexPerformance: performance },
  }
}

function readRequestId(value: unknown): string | null {
  if (!isRecord(value)) return null
  for (const key of ['requestId', 'request_id', 'id']) if (typeof value[key] === 'string' || typeof value[key] === 'number') return String(value[key])
  return null
}

function readTurnId(message: unknown): string | null {
  if (!isRecord(message)) return null
  const params = isRecord(message.params) ? message.params : message
  for (const key of ['turnId', 'turn_id']) if (typeof params[key] === 'string') return params[key]
  if (isRecord(params.turn) && typeof params.turn.id === 'string') return params.turn.id
  return null
}

/**
 * 复用父仓库 CodexRuntimeAdapter 的事件队列结构：终止时先排空已入队事件，
 * 再结束异步迭代，保证 turn/completed 前到达的最后一个文本片段不会丢失。
 */
function createCodexTurnEventQueue(): CodexTurnEventQueue {
  const values: JsonRpcMessage[] = []
  const waiters: Array<(result: IteratorResult<JsonRpcMessage>) => void> = []
  let closed = false
  const next = (): Promise<IteratorResult<JsonRpcMessage>> => {
    const value = values.shift()
    if (value !== undefined) return Promise.resolve({ done: false, value })
    if (closed) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve) => waiters.push(resolve))
  }
  return {
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next,
        }
      },
    },
    next,
    push(message) {
      if (closed) return
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter({ done: false, value: message })
      else values.push(message)
    },
    close() {
      if (closed) return
      closed = true
      while (waiters.length > 0) waiters.shift()?.({ done: true, value: undefined })
    },
  }
}

/** 只接收当前 thread/turn 的事件，避免子 Agent 的完成通知提前结束父轮次。 */
function isCodexNotificationForTurn(
  message: JsonRpcMessage,
  threadId: string,
  turnId: string | null,
  allowUnidentifiedTool: boolean,
): boolean {
  const params = isRecord(message.params) ? message.params : null
  const notificationThreadId = readScopedId(params, ['threadId', 'thread_id'], 'thread')
  const notificationTurnId = readTurnId(message)
  if (notificationThreadId !== null && notificationThreadId !== threadId) return false
  // Goals belong to the thread. A clear (or an update with turnId=null) can precede turn/start.
  if (message.method === 'thread/goal/updated' || message.method === 'thread/goal/cleared') {
    if (notificationThreadId !== threadId) return false
    if (notificationTurnId === null) return true
  }
  if (message.method === 'turn/plan/updated' && (notificationThreadId === null || notificationTurnId === null)) return false
  // 权限/问题审批是 Codex 发起的 JSON-RPC 请求，必须先交给交互层，不能因
  // 它的 turnId 尚未出现在 turn/start 响应中而丢弃。
  if (message.id !== undefined && message.id !== null) return true
  // 响应返回前当前 turnId 为空；带 turnId 的旧通知不能提前关闭新回合队列。
  if (turnId === null && notificationTurnId !== null) return false
  // turn/start 响应前的无 turnId 通知无法证明属于本次回合，尤其不能让迟到的
  // 无标识 turn/completed 直接关闭新回合；响应后再交给当前开放的 DSH step。
  if (notificationTurnId === null && !allowUnidentifiedTool) return false
  return turnId === null || notificationTurnId === null || notificationTurnId === turnId
}

function isCodexCompactionNotification(message: JsonRpcMessage, threadId: string): boolean {
  const params = isRecord(message.params) ? message.params : null
  if (readScopedId(params, ['threadId', 'thread_id'], 'thread') !== null
    && readScopedId(params, ['threadId', 'thread_id'], 'thread') !== threadId) return false
  if (message.method === 'thread/compacted') return true
  if (message.method !== 'item/started' && message.method !== 'item/completed') return false
  const item = isRecord(params?.item) ? params.item : null
  return isCodexCompactionItemType(item?.type)
}

function isCodexCompactionItemType(value: unknown): boolean {
  return value === 'contextCompaction' || value === 'context_compaction' || value === 'context-compaction'
}

function isContextWindowError(error: unknown): boolean {
  if (error instanceof JsonRpcRequestError) return hasContextWindowError(error.data)
  return hasContextWindowError(error)
}

/**
 * 判断 RPC 失败是否表示“服务端不认识这个方法”。
 *
 * 旧版 Codex app-server 没有 `thread/settings/update`。只有这种情况才应永久
 * 关闭模型纠正；进程退出、超时等瞬时失败必须保留重试机会，否则一次抖动就会让
 * 该会话再也无法切换模型。
 */
function isMethodNotFound(error: unknown): boolean {
  if (error instanceof JsonRpcRequestError) {
    if (error.code === -32601) return true
    const data = isRecord(error.data) ? error.data : null
    if (data?.code === -32601) return true
    return typeof data?.message === 'string' && /method\s*not\s*found|unknown method/iu.test(data.message)
  }
  if (isRecord(error) && error.code === -32601) return true
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /method\s*not\s*found|unknown method/iu.test(message)
}

function hasContextWindowError(value: unknown): boolean {
  if (typeof value === 'string') return /context[_-]?window[_-]?exceeded|context window exceeded/iu.test(value)
  if (!isRecord(value)) return false
  return Object.entries(value).some(([key, child]) => /context.?window.?exceeded/iu.test(key) || hasContextWindowError(child))
}

function readCodexTerminalReason(message: JsonRpcMessage): 'stop' | 'cancel' | 'error' | null {
  const method = message.method ?? ''
  if (method === 'error') {
    const params = isRecord(message.params) ? message.params : null
    return params?.willRetry === true ? null : 'error'
  }
  if (!isCodexTerminalMethod(method)) return null
  const params = isRecord(message.params) ? message.params : null
  const turn = isRecord(params?.turn) ? params.turn : null
  if (turn?.status === 'failed' || hasContextWindowError(turn?.error)) return 'error'
  if (turn?.status === 'interrupted' || turn?.status === 'cancelled') return 'cancel'
  if (method === 'turn/failed' || method === 'turn/error') return 'error'
  if (method === 'turn/interrupted' || method === 'turn/cancelled' || method === 'turn/aborted') return 'cancel'
  return 'stop'
}

function codexFailure(message: JsonRpcMessage): { message: string; code?: string } {
  const params = isRecord(message.params) ? message.params : message
  const turn = isRecord(params.turn) ? params.turn : params
  const error = isRecord(turn.error) ? turn.error : turn.error ?? params.error
  const detail = textValue(isRecord(error) ? error.message ?? error.detail ?? error.description : error)
    ?? (isRecord(error) ? textValue(error.type) : null)
    ?? 'Codex Provider 未返回具体失败信息。'
  const codeValue = isRecord(error) ? error.code ?? error.errorCode ?? error.error_code ?? error.type ?? error.status ?? error.statusCode : undefined
  const code = typeof codeValue === 'number' && Number.isFinite(codeValue)
    ? String(codeValue)
    : typeof codeValue === 'string' && codeValue.trim() !== ''
      ? codeValue.trim()
      : undefined
  return code === undefined ? { message: detail } : { message: detail, code }
}

/** Codex 版本间曾使用不同的 turn 终态通知名，统一收敛到同一结束路径。 */
function isCodexTerminalMethod(method: string): boolean {
  return method === 'turn/completed'
    || method === 'turn/failed'
    || method === 'turn/error'
    || method === 'turn/interrupted'
    || method === 'turn/cancelled'
    || method === 'turn/aborted'
}

/** 将 turn/start 响应里的终态归一化成父仓库使用的 turn/completed 通知。 */
function buildCodexCompletionNotification(value: unknown, threadId: string): JsonRpcMessage | null {
  if (!isRecord(value) || !isRecord(value.turn)) return null
  const status = value.turn.status
  if (status !== 'completed' && status !== 'failed' && status !== 'interrupted' && status !== 'cancelled') return null
  return { method: 'turn/completed', params: { threadId, turn: value.turn } }
}

function readScopedId(value: Record<string, any> | null, keys: readonly string[], nestedKey: string): string | null {
  if (value === null) return null
  for (const key of keys) if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim()
  const nested = value[nestedKey]
  return isRecord(nested) && typeof nested.id === 'string' && nested.id.trim() ? nested.id.trim() : null
}

function isCodexCommandOutputDelta(method: string): boolean {
  const normalized = method.replace(/[_/-]+/gu, '').toLowerCase()
  return normalized.includes('commandexecutionoutputdelta') || normalized.includes('execcommandoutputdelta')
}

function isCodexToolEvent(method: string, type: string): boolean {
  if (method.includes('command') || method.includes('tool') || method.includes('agent')) return true
  const normalized = type.replace(/[_-]/gu, '').toLowerCase()
  return ['commandexecution', 'filechange', 'mcptoolcall', 'functioncall', 'customtoolcall', 'dynamictoolcall'].includes(normalized)
}

/**
 * `thread/start` 与 `thread/resume` 共用的线程参数。
 *
 * 权限必须在这里就与 `turn/start` 保持一致：Codex 的线程级沙箱会成为后续回合
 * 的默认值，只在 turn 上覆盖会让首次工具调用落到与 DSH 不同的模式。
 */
function codexThreadParams(input: CodingNsCliTurnInput): Record<string, unknown> {
  const bridgeInstructions = codexBridgeDeveloperInstructions(input.sessionId)
  const developerInstructions = [
    CODEX_QUESTION_DEVELOPER_INSTRUCTIONS,
    CODEX_PERMISSION_DEVELOPER_INSTRUCTIONS,
    bridgeInstructions,
    input.roleInstructions?.trim() || undefined,
  ].filter((instructions) => instructions !== undefined).join('\n\n')
  const serviceTier = codexServiceTier(input.serviceTierId)
  return {
    cwd: input.cwd ?? process.cwd(),
    sandbox: codexSandboxMode(input),
    approvalPolicy: codexApprovalPolicy(input),
    approvalsReviewer: input.permission?.nativeApprovalMode === 'auto-review' ? 'auto_review' : 'user',
    ...(!isProviderDefaultModel(input.modelId) ? { model: input.modelId } : {}),
    ...(serviceTier === undefined ? {} : { serviceTier }),
    developerInstructions,
  }
}

/**
 * 把 DSH 的档位选择归一成 Codex 的线协议取值。
 *
 * 未选择档位（undefined 或空串）表示“不下发”，由调用方决定是保留线程现状还是
 * 显式回落；`default` 是 Codex 自己的标准速度取值，原样透传。
 */
function codexServiceTier(value: string | undefined): string | undefined {
  const tier = value?.trim()
  return tier === undefined || tier === '' ? undefined : tier
}

function codexTurnStartParams(input: CodingNsCliTurnInput, threadId: string, skills: ReadonlyMap<string, CodexSkillEntry>): Record<string, unknown> {
  const cwd = resolve(input.cwd ?? process.cwd())
  const inputBlocks: Record<string, unknown>[] = []
  const attachments = input.attachments ?? []
  if (input.prompt.trim() !== '' || attachments.length === 0) inputBlocks.push({ type: 'text', text: input.prompt })
  for (const attachment of attachments) {
    if (attachment.kind === 'image') inputBlocks.push({ type: 'localImage', path: attachment.path })
  }
  for (const name of codexSkillNames(input.prompt)) {
    const skill = skills.get(name)
    if (skill?.enabled !== true || skill.path === undefined) continue
    inputBlocks.push({ type: 'skill', name: skill.name, path: skill.path })
  }
  return {
    threadId,
    input: inputBlocks,
    cwd,
    responsesapiClientMetadata: { workspace_kind: 'project' },
    sandboxPolicy: codexSandboxPolicy(input, cwd),
    approvalPolicy: codexApprovalPolicy(input),
    approvalsReviewer: input.permission?.nativeApprovalMode === 'auto-review' ? 'auto_review' : 'user',
    ...(!isProviderDefaultModel(input.modelId) ? { model: input.modelId } : {}),
    ...(input.effortId ? { effort: input.effortId } : {}),
  }
}

/** 从用户文本提取显式 Skill mention，兼容 DSH 原生 `/name` 与旧版 `$name` 写法。 */
function codexSkillNames(prompt: string): readonly string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const match of prompt.matchAll(/(?:^|\s)(?:\$|\/)([A-Za-z0-9][A-Za-z0-9._-]*)(?=\s|$)/gu)) {
    const name = match[1]?.trim()
    if (name === undefined || name === '' || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

/** 兼容不同 Codex app-server 版本的 `skills/list` 响应包装。 */
function parseCodexSkills(value: unknown, cwd: string): readonly CodexSkillEntry[] {
  const root = isRecord(value) && Array.isArray(value.data) ? value.data : []
  const normalizedCwd = resolve(cwd)
  const scoped = root
    .filter(isRecord)
    .find((item) => typeof item.cwd === 'string' && resolve(item.cwd) === normalizedCwd)
  // 当前请求只传了一个 cwd。部分 Codex 版本会返回规范化前后的路径，
  // 甚至省略 cwd；此时唯一作用域就是本次请求的结果，不能把它误判成空目录。
  const singleScope = root.length === 1 && isRecord(root[0]) && Array.isArray(root[0].skills)
  const rawSkills = Array.isArray(scoped?.skills)
    ? scoped.skills
    : singleScope
      ? root[0].skills
      : root.every((item) => isRecord(item) && typeof item.name === 'string')
        ? root
        : []
  const result: CodexSkillEntry[] = []
  for (const raw of rawSkills) {
    if (!isRecord(raw)) continue
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (name === '') continue
    const interfaceInfo = isRecord(raw.interface) ? raw.interface : null
    const description = firstNonEmptyString(
      raw.description,
      interfaceInfo?.shortDescription,
      interfaceInfo?.displayName,
      name,
    ) ?? name
    const displayName = firstNonEmptyString(interfaceInfo?.displayName)
    const path = firstNonEmptyString(raw.path, raw.skillPath)
    if (result.some((item) => item.name === name)) continue
    result.push({
      id: name,
      name,
      description,
      enabled: raw.enabled !== false,
      ...(displayName === undefined ? {} : { displayName }),
      ...(path === undefined ? {} : { path }),
    })
  }
  return result
}

function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/**
 * 从 DSH 已解析的生效权限派生 Codex 进程启动时下发的覆盖项。
 *
 * 这里只负责**启动参数**：Host 读到生效值就下发对应字段并纳入复用 key，
 * 读不到就完全不注入 `-c`，让 Codex 使用自身 config.toml，而不是把缺省
 * 静默当成 workspace-write + on-request。
 */
function codexLaunchPermission(input: CodingNsCliTurnInput): CodexLaunchPermission | undefined {
  const sandboxMode = input.permission?.sandboxMode
  const rawApproval = input.permission?.approvalPolicy
  const approvalPolicy = rawApproval === undefined ? undefined : rawApproval === 'never' ? 'never' : 'on-request'
  if (sandboxMode === undefined && approvalPolicy === undefined) return undefined
  return {
    ...(sandboxMode === undefined ? {} : { sandboxMode }),
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
  }
}

/**
 * 由 DSH 会话权限状态派生 Codex 原生沙箱模式。
 *
 * `permission` 缺省表示 Host **还没读到**权限事实，此时沿用旧的保守默认
 * （工作区可写），不能推断为完全权限。三个字段必须来自同一份状态。
 */
function codexSandboxMode(input: CodingNsCliTurnInput): CodingNsCliSandboxMode {
  return input.permission?.sandboxMode ?? 'workspace-write'
}

function codexSandboxPolicy(input: CodingNsCliTurnInput, cwd: string): Record<string, unknown> {
  const mode = codexSandboxMode(input)
  // danger-full-access 必须映射成 Codex 自己的 bypass 形状；继续下发
  // workspaceWrite 会让 DSH 声明完全权限、Codex 实际只读，两侧语义分叉。
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' }
  if (mode === 'read-only') return { type: 'readOnly', networkAccess: false }
  // DSH 的 workspace-write 只约束自身工具沙箱，不会自动传递给 Codex
  // app-server。显式声明当前工作区，避免 Codex 将文件编辑误判为只读越权。
  return {
    type: 'workspaceWrite',
    writableRoots: [cwd],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  }
}

/**
 * 由同一份权限状态派生审批策略。
 *
 * DSH 的 `never` 表示“需要审批的动作会被自动拒绝”，因此绝不能同时向 Codex
 * 声明 `on-request`：那会让 Codex 发起注定被自动拒绝的审批，模型还会误以为
 * 用户拒绝了它。`ask` 才映射为 Codex 的 `on-request`。
 */
function codexApprovalPolicy(input: CodingNsCliTurnInput): 'never' | 'on-request' {
  return input.permission?.approvalPolicy === 'never' ? 'never' : 'on-request'
}

function permissionResponseKind(method: string, params: Record<string, any>): PendingCodexPermission['response'] {
  // 沙箱提权请求的应答是 {permissions, scope}，必须在识别 fileChange/command 之前
  // 判定，否则会落到 legacy 分支返回 {approved}，形状不符。
  if (method.includes('permissions') && method.includes('Approval')) return 'permissions'
  if (method.includes('fileChange') || method.includes('file_change')) return 'file-change'
  // 新版 Codex 带 threadId/turnId/itemId，并要求 decision；旧版测试和旧
  // app-server 使用 approved 字段，按请求形状保持向后兼容。
  if (method.includes('commandExecution') && (params.threadId !== undefined || params.turnId !== undefined || params.itemId !== undefined)) return 'command'
  return 'legacy'
}

function settleCodexPermission(session: CodexSession, response: CodingNsAgentPermissionResponse): boolean {
  const pending = session.pendingPermissions.get(response.requestId)
  if (pending === undefined) return false
  session.pendingPermissions.delete(response.requestId)
  if (pending.response === 'command' || pending.response === 'file-change') {
    pending.resolve({ decision: response.approved ? 'accept' : 'decline' })
  } else if (pending.response === 'permissions') {
    pending.resolve({ permissions: response.approved ? grantedPermissionProfile(pending.requested) : {}, scope: 'turn' })
  } else {
    const reason = response.reason?.trim().slice(0, 512)
    pending.resolve({ approved: response.approved, ...(reason ? { reason } : {}) })
  }
  return true
}

/**
 * 把 Codex 请求的权限画像转成可回传的授予画像。
 *
 * `RequestPermissionProfile` 与 `GrantedPermissionProfile` 同形，但缺省字段在
 * 授予侧是可选的；这里只保留实际存在的部分，避免回传 null 触发 schema 拒绝。
 */
function grantedPermissionProfile(requested: unknown): Record<string, unknown> {
  const profile = isRecord(requested) ? requested : null
  const fileSystem = isRecord(profile?.fileSystem) ? profile.fileSystem : undefined
  const network = isRecord(profile?.network) ? profile.network : undefined
  return {
    ...(fileSystem === undefined ? {} : { fileSystem }),
    ...(network === undefined ? {} : { network }),
  }
}

function readId(value: unknown): string | null {
  if (!isRecord(value)) return null
  if (typeof value.threadId === 'string') return value.threadId
  if (typeof value.id === 'string') return value.id
  if (isRecord(value.thread) && typeof value.thread.id === 'string') return value.thread.id
  return null
}

/**
 * 读取线程当前生效的模型。
 *
 * `thread/start`、`thread/resume` 的响应都在顶层返回 `model`；旧版协议把它嵌在
 * `thread.model` 中。读不到时返回 undefined，调用方按“未知”处理并自行纠正。
 */
function readThreadModel(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const direct = value.model
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const nested = isRecord(value.thread) ? value.thread.model : undefined
  return typeof nested === 'string' && nested.trim() !== '' ? nested.trim() : undefined
}

/**
 * 读取线程当前生效的服务档位。
 *
 * `thread/start` 在响应顶层返回 `serviceTier`；旧版协议可能嵌在 `thread` 中，
 * 也可能完全不返回。读不到时返回 undefined，调用方按“未知”处理并在下一轮纠正。
 */
function readThreadServiceTier(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const direct = value.serviceTier ?? value.service_tier
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const nested = isRecord(value.thread) ? value.thread.serviceTier ?? value.thread.service_tier : undefined
  return typeof nested === 'string' && nested.trim() !== '' ? nested.trim() : undefined
}
