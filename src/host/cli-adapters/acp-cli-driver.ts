import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { acpPlanEvent } from './agent-plan.js'
import type {
  CodingNsAgentEvent,
  CodingNsAgentPermissionResponse,
  CodingNsAgentQuestion,
  CodingNsAgentQuestionResponse,
  CodingNsCliCapability,
  CodingNsCliModelCatalog,
  CodingNsCliTurnInput,
} from '../../shared/contracts/cli-adapter.js'
import type { CodingNsCliDriver, CodingNsCliSessionProbeInput, CodingNsCliSessionProbeResult } from './driver.js'
import { JsonRpcProcess, JsonRpcRequestError, type JsonRpcMessage } from './json-rpc-process.js'
import { isWindowsBatchCommand } from './process-utils.js'
import { detectBinary, emptyCatalog, isRecord, streamRpcRequest, usageChunk } from './rpc-driver-utils.js'
import { acpToolStatusFields, firstToolText, isToolRecord, serializeToolValue } from './tool-observation.js'
import { buildAcpPromptBlocks } from './attachment-utils.js'
import { acpBridgeMcpServers, connectorToken, cuaToken, scheduleToken, teamBridgeToken } from '../cli-bridge/injections.js'
import { advanceCodingNsSegment, createCodingNsSegmentState, decorateCodingNsSegmentEvent } from './stream-normalizer.js'
import { reasoningText } from './reasoning-content.js'
import { ACP_FORM_CLIENT_CAPABILITIES, acpElicitationResponse, readAcpElicitationRequest } from './acp-elicitation.js'

export interface AcpCliDriverOptions {
  readonly binaries?: readonly string[]
  readonly resolveWindowsCommand?: boolean
  readonly spawnSync?: typeof spawnSync
  readonly spawn?: typeof spawn
  /** 传给 Provider 子进程的环境覆盖；不会改写 Host 自身的 process.env。 */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** 仅在 ACP 会话进程启动时加载的扩展环境；不参与版本、路径或模型探测。 */
  readonly sessionEnvironment?: Readonly<Record<string, string | undefined>>
  /** 按当前 DSH 会话生成 ACP 子进程的扩展环境；不参与版本、路径或模型探测。 */
  readonly sessionEnvironmentForInput?: (input: CodingNsCliTurnInput) => Readonly<Record<string, string | undefined>>
  /** ACP 的启动参数；每个产品的参数必须在驱动文件中显式写出。 */
  readonly args: readonly string[]
  /**
   * 按当前会话选择生成启动参数。Cursor 的 ACP 只能在进程启动时固定模型，
   * 因此不能把所有产品都强行塞进 session/set_model。
   */
  readonly buildArgs?: (input: CodingNsCliTurnInput) => readonly string[]
  /** Provider 是否支持在已经建立的 ACP 会话内切换模型。 */
  readonly runtimeModelSelection?: boolean
  /** Provider 需要在 session/new 或 session/load 之前显式认证时，由每个新进程调用。 */
  readonly authenticate?: (rpc: JsonRpcProcess, input: CodingNsCliTurnInput) => Promise<void>
  /**
   * session/new 或 session/load 被 Provider 以“需要认证”拒绝时，由产品重新认证。
   * 返回 true 表示已完成认证，驱动在同一进程上重试一次打开会话；返回 false 或抛错
   * 则把原始错误或新错误交给调用方。缺省不重试，保持各产品原有失败语义。
   */
  readonly recoverAuthentication?: (params: {
    readonly rpc: JsonRpcProcess
    readonly input: CodingNsCliTurnInput
    readonly error: unknown
  }) => Promise<boolean>
  /** 产品通过原生 ACP 请求设置会话模型、权限和思考强度；失败时禁止继续发送 prompt。 */
  readonly configureSession?: (rpc: JsonRpcProcess, sessionId: string, input: CodingNsCliTurnInput, openedSession: unknown) => Promise<void>
  /**
   * 会话配置失败（例如 Provider 仍认为上一轮 prompt 未结束）时重建会话并重试一次。
   * 返回 true 表示会话已被丢弃、可以新建；缺省不重试，保持各产品原有失败语义。
   */
  readonly recoverConfigureSession?: (params: {
    readonly rpc: JsonRpcProcess
    readonly sessionId: string
    readonly input: CodingNsCliTurnInput
    readonly error: unknown
    readonly abandonSession: () => void
  }) => Promise<boolean>
  /** 读取 Provider 自己公开的只读模型目录；返回 null 表示本次读取失败。 */
  readonly readModelCatalog?: (command: string, runSpawnSync: typeof spawnSync, environment: Readonly<Record<string, string | undefined>>) => CodingNsCliModelCatalog | null | Promise<CodingNsCliModelCatalog | null>
  readonly id: string
  readonly name: string
  /** 只保留已经验证的能力，默认不声明 usage/fork/压缩/权限交互。 */
  readonly capabilities: readonly CodingNsCliCapability[]
  /** 模型目录没有从 ACP 返回时使用的静态回退；未知时应传空目录。 */
  readonly fallbackCatalog?: CodingNsCliModelCatalog
  /** 产品没有可靠的本地会话索引时保持 unknown，不扫描猜测路径。 */
  readonly probeReason?: string
  /** Provider 自定义的问题请求解析器；标准 ACP form 由默认解析器处理。 */
  readonly readQuestionRequest?: (message: JsonRpcMessage) => AcpPendingQuestionRequest | null
  /** 在 DSH 已明确授权的范围内自动回应 ACP 权限请求；返回 undefined 继续交给原生审批面板。 */
  readonly decidePermission?: (message: JsonRpcMessage, input: CodingNsCliTurnInput) => 'allow' | 'reject' | undefined
  readonly permissionOptions?: 'once'
  readonly createPromptFollowup?: () => {
    observe(message: JsonRpcMessage): void
    waitAfterResponse(response: unknown): number | undefined
  }
  /** Provider 可在 Host 侧补齐 ACP 未携带的上下文窗口等用量字段。 */
  readonly enrichUsage?: (
    usage: Extract<CodingNsAgentEvent, { type: 'usage' }>,
    input: CodingNsCliTurnInput,
  ) => Extract<CodingNsAgentEvent, { type: 'usage' }>
  /**
   * Provider 自带的逐请求用量读取器。
   *
   * 多数 ACP Provider 会在一次 `session/prompt` 里跑完整个 agent 循环，只在结束时
   * 报告整轮累计用量；把它当成一个 step 的样本，DSH token-meter 会把整轮累计显示成
   * 当前上下文占用。提供该读取器后，驱动会在每个工具边界前投影该请求自己的增量
   * 用量，并让整轮累计只在没有增量样本时兜底。
   */
  readonly stepUsage?: AcpStepUsageReader
  /**
   * `session/load` 的历史重放保护。
   *
   * 部分 Provider（实测 Antigravity）在 `session/load` 期间和响应之后仍会连续发出整段
   * 历史的 `session/update`，且没有任何重放标记。这些通知若落进后面的 `session/prompt`
   * 监听器，就会被当成本回合的新内容，历史消息会出现在最新消息下面。
   *
   * 开启后：load 期间用独立监听器吞掉所有通知，响应到达后继续等到通知静默 `quietMs`
   * （最多 `maxMs`）才进入配置和 prompt；同时记下重放过的 toolCallId，prompt 期间
   * 迟到的同 ID 工具通知也会被丢弃。
   */
  readonly loadReplayGuard?: { readonly quietMs: number; readonly maxMs: number }
  /** Optional process lifecycle hooks scoped to each spawned ACP runtime instance. */
  readonly onProcessStart?: (sessionId: string, runtimeId: string) => void
  readonly onProcessExit?: (sessionId: string, runtimeId: string, reason: string) => void
  /** Close only the ACP process instance owned by a turn once its iterator finishes. */
  readonly closeSessionOnTurnEnd?: boolean
}

/** Provider 逐请求用量的增量读取器；`take` 只返回自上次调用以来的新增请求。 */
export interface AcpStepUsageReader {
  /** 新回合开始：把增量基线对齐到 Provider 当前累计用量。 */
  begin(input: CodingNsCliTurnInput, providerSessionId: string): Promise<void> | void
  /** 读取自上次调用以来新增模型请求的用量；没有新增时返回 null。 */
  take(
    input: CodingNsCliTurnInput,
    providerSessionId: string,
  ): Promise<Extract<CodingNsAgentEvent, { type: 'usage' }> | null> | Extract<CodingNsAgentEvent, { type: 'usage' }> | null
}

/** ACP 交互问题在 Host 中等待 DSH 回答时保留的请求状态。 */
export interface AcpPendingQuestionRequest {
  readonly requestId: string
  readonly rpcId: number | string
  readonly questions: readonly CodingNsAgentQuestion[]
  readonly respond: (response: CodingNsAgentQuestionResponse) => unknown
}

interface AcpSession {
  readonly runtimeId: string
  readonly notifyExit: (reason: string) => void
  pendingExitReason?: string
  readonly teamToken: string | undefined
  readonly rpc: JsonRpcProcess
  readonly cwd: string | undefined
  readonly argsKey: string
  acpSessionId: string
  currentInput: CodingNsCliTurnInput
  readonly permissions: Map<string, AcpPermissionRequest>
  readonly questions: Map<string, AcpPendingQuestionRequest>
  /** 已由 Host 自动回应的请求不会再投影成 UI 权限组件。 */
  readonly autoResolvedPermissions: Set<string>
  /** `session/load` 重放过的工具调用 ID；prompt 期间迟到的同 ID 通知属于历史，不能进入本回合。 */
  readonly replayedToolCallIds: Set<string>
}

interface AcpPermissionRequest {
  readonly rpcId: number | string
  readonly allowOptionId: string | undefined
  readonly rejectOptionId: string | undefined
  readonly signal?: AbortSignal | undefined
}

/**
 * Cursor/Kiro 共用的最小 ACP 驱动。
 *
 * ACP 标准权限和 form elicitation 请求由本驱动保留原始 JSON-RPC id，并通过
 * 统一权限/问题事件交给 DSH 原生组件；未知的扩展 server request 仍然快速取消，
 * 避免 Provider 永久等待。URL elicitation 需要浏览器安全同意流程，本驱动不宣告。
 */
export class AcpCliDriver implements CodingNsCliDriver {
  readonly descriptor
  /** Cursor/Kiro 的 ACP 流可由 Registry 在工具完成后暂停并续读。 */
  readonly supportsToolStepSplitting = true
  private readonly binaries: readonly string[]
  private readonly resolveWindowsCommand: boolean
  private readonly args: readonly string[]
  private readonly buildArgsForTurn: (input: CodingNsCliTurnInput) => readonly string[]
  private readonly runtimeModelSelection: boolean
  private readonly createPromptFollowup: AcpCliDriverOptions['createPromptFollowup']
  private readonly authenticate: AcpCliDriverOptions['authenticate']
  private readonly recoverAuthentication: AcpCliDriverOptions['recoverAuthentication']
  private readonly configureSession: AcpCliDriverOptions['configureSession']
  private readonly recoverConfigureSession: AcpCliDriverOptions['recoverConfigureSession']
  private readonly readModelCatalog: AcpCliDriverOptions['readModelCatalog']
  private readonly fallbackCatalog: CodingNsCliModelCatalog
  private readonly runSpawnSync: typeof spawnSync
  private readonly runSpawn: typeof spawn
  private readonly environment: Readonly<Record<string, string | undefined>>
  private readonly sessionEnvironment: Readonly<Record<string, string | undefined>>
  private readonly sessionEnvironmentForInput: (input: CodingNsCliTurnInput) => Readonly<Record<string, string | undefined>>
  private readonly probeReason: string
  private readonly readQuestionRequest: (message: JsonRpcMessage) => AcpPendingQuestionRequest | null
  private readonly decidePermission: AcpCliDriverOptions['decidePermission']
  private readonly permissionOptions: AcpCliDriverOptions['permissionOptions']
  private readonly enrichUsage: AcpCliDriverOptions['enrichUsage']
  private readonly stepUsage: AcpCliDriverOptions['stepUsage']
  private readonly loadReplayGuard: AcpCliDriverOptions['loadReplayGuard']
  private readonly onProcessStart: AcpCliDriverOptions['onProcessStart']
  private readonly onProcessExit: AcpCliDriverOptions['onProcessExit']
  private readonly closeSessionOnTurnEnd: boolean
  private cachedBinary: string | null = null
  private readonly processes = new Set<JsonRpcProcess>()
  private readonly sessions = new Map<string, AcpSession>()

  constructor(options: AcpCliDriverOptions) {
    this.descriptor = {
      id: options.id,
      name: options.name,
      protocol: 'acp' as const,
      capabilities: options.capabilities,
    }
    this.binaries = options.binaries ?? []
    this.resolveWindowsCommand = options.resolveWindowsCommand ?? false
    this.args = options.args
    this.buildArgsForTurn = options.buildArgs ?? (() => this.args)
    this.runtimeModelSelection = options.runtimeModelSelection ?? true
    this.createPromptFollowup = options.createPromptFollowup
    this.authenticate = options.authenticate
    this.recoverAuthentication = options.recoverAuthentication
    this.configureSession = options.configureSession
    this.recoverConfigureSession = options.recoverConfigureSession
    this.readModelCatalog = options.readModelCatalog
    this.fallbackCatalog = options.fallbackCatalog ?? emptyCatalog()
    this.runSpawnSync = options.spawnSync ?? spawnSync
    this.environment = options.environment ?? {}
    this.sessionEnvironment = { ...this.environment, ...(options.sessionEnvironment ?? {}) }
    this.sessionEnvironmentForInput = options.sessionEnvironmentForInput ?? (() => ({}))
    this.runSpawn = options.spawn ?? spawn
    this.probeReason = options.probeReason ?? 'Provider 未公开可安全读取的会话索引，未执行有副作用的探测'
    this.readQuestionRequest = options.readQuestionRequest ?? readStandardQuestionRequest
    this.decidePermission = options.decidePermission
    this.permissionOptions = options.permissionOptions
    this.enrichUsage = options.enrichUsage
    this.stepUsage = options.stepUsage
    this.loadReplayGuard = options.loadReplayGuard
    this.onProcessStart = options.onProcessStart
    this.onProcessExit = options.onProcessExit
    this.closeSessionOnTurnEnd = options.closeSessionOnTurnEnd ?? false
  }

  async detect(): Promise<{ installed: boolean; version: string | null; command: string | null }> {
    const result = await detectBinary({ adapterId: this.descriptor.id, binaries: this.binaries, spawnSync: this.runSpawnSync, environment: this.environment, resolveWindowsCommand: this.resolveWindowsCommand })
    if (result.installed) this.cachedBinary = result.command
    return result
  }

  async listModels(): Promise<CodingNsCliModelCatalog> {
    if (this.readModelCatalog !== undefined) {
      const command = (await this.detect()).command
      if (command === null) return this.fallbackCatalog
      try {
        const catalog = await this.readModelCatalog(command, this.runSpawnSync, this.environment)
        if (catalog !== null && catalog.groups.some((group) => group.models.length > 0)) return catalog
      } catch { /* 目录读取失败时继续使用明确的静态回退。 */ }
    }
    // ACP 的 session/new 会创建 Provider 会话，不能拿“列模型”当探测手段。
    // 没有只读目录时返回静态回退，由 Client 按 Provider 默认模型运行。
    return this.fallbackCatalog
  }

  async probeSession(input: CodingNsCliSessionProbeInput): Promise<CodingNsCliSessionProbeResult> {
    if (!input.providerSessionId?.trim()) return { state: 'unknown', reason: '缺少 Provider 会话标识' }
    return { state: 'unknown', reason: this.probeReason }
  }

  /** 回复 ACP 标准 `session/request_permission`，只使用 Provider 给出的选项 id。 */
  respondPermission(sessionId: string, response: CodingNsAgentPermissionResponse): void {
    const session = this.sessions.get(sessionId)
    const pending = session?.permissions.get(response.requestId)
    if (session === undefined || pending === undefined) throw new Error(`${this.descriptor.name} 权限请求不存在`)
    session.permissions.delete(response.requestId)
    const optionId = response.approved ? pending.allowOptionId : pending.rejectOptionId
    session.rpc.respond(pending.rpcId, acpPermissionOutcome(pending.signal?.aborted ? undefined : optionId))
  }

  /** 回复 ACP 标准 `elicitation/create` 的 form 内容。 */
  respondQuestion(sessionId: string, response: CodingNsAgentQuestionResponse): void {
    const session = this.sessions.get(sessionId)
    const pending = session?.questions.get(response.requestId)
    if (session === undefined || pending === undefined) throw new Error(`${this.descriptor.name} 问题请求不存在`)
    session.questions.delete(response.requestId)
    session.rpc.respond(pending.rpcId, pending.respond(response))
  }

  async *executeTurn(input: CodingNsCliTurnInput): AsyncIterable<CodingNsAgentEvent> {
    const command = this.cachedBinary ?? (await this.detect()).command
    if (command === null) throw new Error(`${this.descriptor.name} 未安装`)
    let session = await this.getSession(input, command, this.buildArgsForTurn(input))
    try {
      const openedSession = await this.openAcpSession(session, input)
      let providerSessionId = session.acpSessionId
      yield { type: 'session-binding', providerSessionId }

      const configured = await this.configureWithRecovery(session, providerSessionId, input, openedSession)
      if (configured.session !== session) {
        // 会话配置失败已被恢复：换了新的进程和会话，必须把新的绑定告诉 DSH，
        // 否则下一轮还会拿着旧会话 ID 去恢复一个已经不存在的 Provider 会话。
        session = configured.session
        providerSessionId = configured.providerSessionId
        yield { type: 'session-binding', providerSessionId }
      }
      if (this.runtimeModelSelection && input.modelId && input.modelId !== 'provider-default') {
        await session.rpc.request('session/set_model', { sessionId: providerSessionId, modelId: input.modelId }, { signal: input.signal, killOnAbort: false }).catch(error => { if (session.teamToken) throw error })
      }

    let emittedFinish = false
    let pendingFinish: Extract<CodingNsAgentEvent, { type: 'finish' }> | null = null
    let latestUsage: Extract<CodingNsAgentEvent, { type: 'usage' }> | null = null
    const segmentState = createCodingNsSegmentState()
    // 逐请求用量只在 Registry 会按工具边界切分 step 时启用：同一个 step 里的多份
    // usage 会被 token-meter 覆盖，只有分段才谈得上「一个 step 一次模型请求」。
    const stepUsage = input.splitToolSteps === true ? this.stepUsage : undefined
    let stepUsageActive = stepUsage !== undefined
    if (stepUsage !== undefined) {
      try {
        await stepUsage.begin(input, providerSessionId)
      } catch {
        // 基线对齐失败时退回 ACP 终态口径，不冒用增量样本。
        stepUsageActive = false
      }
    }
    /** 已投影的逐请求样本累计，只用于与 ACP 终态累计做差。 */
    const emittedUsage: AcpEmittedUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    /** 当前 step 是否已经有样本；工具边界之前只允许一份。 */
    let stepSampleEmitted = false
    /** 本回合是否投影过逐请求样本；有样本时终态累计只用于补差。 */
    let turnSampleEmitted = false
    const takeStepUsage = async (): Promise<Extract<CodingNsAgentEvent, { type: 'usage' }> | null> => {
      if (!stepUsageActive || stepUsage === undefined) return null
      try {
        return await stepUsage.take(input, providerSessionId) ?? null
      } catch {
        stepUsageActive = false
        return null
      }
    }
    const emitStepUsage = async (): Promise<Extract<CodingNsAgentEvent, { type: 'usage' }> | null> => {
      const usage = await takeStepUsage()
      if (usage === null) return null
      stepSampleEmitted = true
      turnSampleEmitted = true
      emittedUsage.inputTokens += usage.inputTokens
      emittedUsage.outputTokens += usage.outputTokens
      emittedUsage.cacheReadTokens += usage.cacheReadTokens ?? 0
      emittedUsage.cacheWriteTokens += usage.cacheWriteTokens ?? 0
      return usage
    }
    /** 逐请求样本统一带上 Provider 已确认的上下文占用与容量。 */
    const projectStepUsage = (usage: Extract<CodingNsAgentEvent, { type: 'usage' }>): Extract<CodingNsAgentEvent, { type: 'usage' }> => {
      const merged = mergeAcpUsageContext(usage, latestUsage)
      return this.enrichUsage?.(merged, input) ?? merged
    }
    let requestDone = true
    const followup = this.createPromptFollowup?.()
    let stream: ReturnType<typeof streamRpcRequest> | undefined
    try {
      stream = streamRpcRequest(session.rpc, 'session/prompt', {
        sessionId: providerSessionId,
        prompt: await buildAcpPromptBlocks(input.prompt, input.attachments ?? []),
      }, input.signal, {
        dispose: false,
        killOnAbort: false,
        ...(followup === undefined ? {} : { waitAfterResponse: (response) => followup.waitAfterResponse(response) }),
      })
      let response: unknown
      while (true) {
        const next = await stream.next()
        if (next.done) {
          response = next.value
          requestDone = false
          break
        }
        // load 重放过的工具调用在静默窗口之后仍可能迟到，属于历史，不属于本回合。
        const replayedToolCallId = acpUpdateToolCallId(next.value)
        if (replayedToolCallId !== undefined && session.replayedToolCallIds.has(replayedToolCallId)) continue
        followup?.observe(next.value)
        const rawChunk = acpPlanEvent(next.value, providerSessionId)
          ?? acpMessageToChunk(next.value, input.signal?.aborted ?? false, this.readQuestionRequest, session.autoResolvedPermissions, this.permissionOptions)
        const enrichedChunk = rawChunk?.type === 'usage' ? this.enrichUsage?.(rawChunk, input) ?? rawChunk : rawChunk
        const chunk = enrichedChunk === null ? null : decorateCodingNsSegmentEvent(enrichedChunk, input, segmentState, this.descriptor.id)
        if (chunk === null) continue
        if (chunk.type === 'usage') {
          latestUsage = mergeAcpUsageContext(chunk, latestUsage)
          // Command Code 的 usage_update 只报告上下文占用，等最终响应的 token
          // 统计到达后合并成一个完整用量事件，避免同一轮写入两个重复样本。
          if (isContextOnlyUsage(chunk)) continue
        }
        if (chunk.type === 'finish') {
          emittedFinish = true
          // ACP 的结束通知可能先于 session/prompt 响应到达；先缓存，确保响应中的
          // 最终 token 用量在 finish 之前投影给 DSH。
          pendingFinish = chunk
          continue
        }
        // 工具边界就是 Registry 切分 step 的位置：该请求的用量必须在工具事件之前
        // 投影，才会落进即将结束的 step，而不是被下一个 step 的样本覆盖。
        if (stepUsageActive && chunk.type === 'tool-event' && (chunk.status === 'completed' || chunk.status === 'failed')) {
          const stepSample = await emitStepUsage()
          // 该请求的用量属于即将结束的 step；Provider 还没报告上下文占用时只补容量。
          if (stepSample !== null) yield projectStepUsage(stepSample)
          // 工具事件之后进入下一个 step，样本槽重新开始。
          stepSampleEmitted = false
        }
        yield chunk
        advanceCodingNsSegment(chunk, segmentState)
      }
      if (input.signal?.aborted) {
        if (pendingFinish !== null) {
          yield pendingFinish
          advanceCodingNsSegment(pendingFinish, segmentState)
        } else if (!emittedFinish) {
          yield { type: 'finish', reason: 'cancel' }
        }
      } else {
        // 最后一个模型请求的用量必须在 finish 之前结算，否则当前 step 会缺样本。
        const finalSample = await emitStepUsage()
        if (finalSample !== null) yield projectStepUsage(finalSample)
        const responseUsage = acpResponseUsage(response)
        if (responseUsage !== null) {
          if (!turnSampleEmitted) {
            // 没有任何逐请求样本（Provider 未写 transcript、或本轮不是分段回合）：
            // 保持 ACP 终态口径，宁可占用偏大也不能丢用量。
            yield projectStepUsage(responseUsage)
          } else if (!stepSampleEmitted) {
            // 当前 step 还没有样本：把终态累计与已投影增量的差额补上。
            const remainder = subtractAcpUsage(responseUsage, emittedUsage)
            if (remainder !== null) yield projectStepUsage(remainder)
          }
        } else if (!turnSampleEmitted && latestUsage !== null && isContextOnlyUsage(latestUsage)) {
          yield latestUsage
        }
        if (pendingFinish !== null) {
          yield pendingFinish
          advanceCodingNsSegment(pendingFinish, segmentState)
        } else if (!emittedFinish) {
          yield { type: 'finish', reason: promptReason(response) }
        }
      }
    } catch (error) {
      if (input.signal?.aborted) {
        if (pendingFinish !== null) {
          yield pendingFinish
          advanceCodingNsSegment(pendingFinish, segmentState)
        } else if (!emittedFinish) {
          yield { type: 'finish', reason: 'cancel' }
        }
      } else if (pendingFinish !== null) {
        yield pendingFinish
        advanceCodingNsSegment(pendingFinish, segmentState)
      } else if (!emittedFinish) {
        yield { type: 'finish', reason: 'error', failure: failureFromUnknown(error) }
      }
    } finally {
      await stream?.return(undefined)
      // 回合中止（用户停止）或消费方提前关闭迭代器时，必须让 Provider 真正
      // 结束这条 prompt。`JsonRpcProcess` 在 abort 时补发的是 JSON-RPC 通用
      // `$/cancelRequest`，ACP 服务只认 `session/cancel`，否则 Provider 的
      // prompt 会一直挂起（例如仍停在 ask_user_question 的权限请求上），
      // 进程内“有 prompt 在运行”的状态还会毒化后续所有回合。
      // 取消是通知，不等响应，避免已经卡死的请求继续阻塞清理。
      if (input.signal?.aborted || requestDone) {
        if (this.permissionOptions === 'once') {
          for (const pending of session.permissions.values()) {
            try { session.rpc.respond(pending.rpcId, acpPermissionOutcome(undefined)) } catch { }
          }
          session.permissions.clear()
        }
        try { session.rpc.notify('session/cancel', { sessionId: providerSessionId }) } catch { /* 进程可能已退出 */ }
      }
    }
    } finally {
      if (this.closeSessionOnTurnEnd) {
        this.abandonSession(input.sessionId, session, input.signal?.aborted ? 'turn cancelled' : 'session closed')
      }
    }
  }

  /**
   * 执行会话配置；失败时交给产品决定是否丢弃会话后重建。
   *
   * Command Code 这类 Provider 会拒绝“上一轮 prompt 仍未结束”的会话上的
   * set_model/set_mode。单纯重试同一个进程没有意义，必须先处理掉旧会话：
   * 丢弃进程（进程内状态随进程消失）并新建会话，然后在同一回合内重试。
   * 否则一次异常会把整个会话永久锁死，用户看到的就是“发什么都失败”。
   *
   * 返回本回合最终使用的会话（可能是新建的），调用方必须用返回值继续。
   */
  private async configureWithRecovery(session: AcpSession, providerSessionId: string, input: CodingNsCliTurnInput, openedSession: unknown): Promise<{ session: AcpSession; providerSessionId: string }> {
    if (this.configureSession === undefined) return { session, providerSessionId }
    try {
      await this.configureSession(session.rpc, providerSessionId, input, openedSession)
      return { session, providerSessionId }
    } catch (error) {
      if (this.recoverConfigureSession === undefined) throw error
      const recovered = await this.recoverConfigureSession({
        rpc: session.rpc,
        sessionId: providerSessionId,
        input,
        error,
        abandonSession: () => this.abandonSession(input.sessionId, session),
      })
      if (!recovered) throw error
      // 旧会话已被产品丢弃；同一回合内重建进程与新会话，避免把这一轮判死。
      const replacement = await this.getSession(input, this.cachedBinary ?? (await this.detect()).command ?? '', this.buildArgsForTurn(input))
      const reopenedSession = await this.openAcpSession(replacement, input)
      const replacedSessionId = replacement.acpSessionId
      await this.configureSession(replacement.rpc, replacedSessionId, input, reopenedSession)
      return { session: replacement, providerSessionId: replacedSessionId }
    }
  }

  /** 在一个已经拿到进程的会话上确保存在 ACP 会话 ID（session/new 或 session/load）。 */
  private async openAcpSession(session: AcpSession, input: CodingNsCliTurnInput): Promise<unknown> {
    if (session.acpSessionId !== '') return undefined
    const open = (): Promise<unknown> => input.providerSessionId === undefined
      ? session.rpc.request('session/new', {
        cwd: input.cwd ?? process.cwd(),
        mcpServers: acpBridgeMcpServers(input.sessionId, this.descriptor.id, input.messages),
      }, { signal: input.signal, killOnAbort: false })
      : this.loadWithReplayGuard(session, input)
    let created: unknown
    try {
      created = await open()
    } catch (error) {
      // Provider 记住的上一次登录方式可能与本轮不符（例如被其他路径改成 API Key）：
      // 静默登录失败时只补一次显式认证，再重试一次，其他错误原样抛出。
      if (this.recoverAuthentication === undefined || input.signal?.aborted === true || !isAcpAuthenticationRequired(error)) throw error
      if (!(await this.recoverAuthentication({ rpc: session.rpc, input, error }))) throw error
      created = await open()
    }
    session.acpSessionId = readSessionId(created) ?? input.providerSessionId ?? input.sessionId
    return created
  }

  /** 丢弃一个会话及其进程，下次执行会重新 spawn 并按需建立新会话。 */
  private abandonSession(sessionKey: string, session: AcpSession, reason = 'session closed'): void {
    if (this.sessions.get(sessionKey) === session) this.sessions.delete(sessionKey)
    this.processes.delete(session.rpc)
    session.pendingExitReason ??= reason
    session.rpc.dispose()
    session.notifyExit(reason)
  }

  /** 关闭一个 DSH 会话持有的 ACP 进程；供只在个别回合临时借用 Provider 进程的适配器使用。 */
  closeSession(sessionKey: string): void {
    const session = this.sessions.get(sessionKey)
    if (session !== undefined) this.abandonSession(sessionKey, session, 'session closed')
  }

  async interrupt(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.acpSessionId === '') return
    await session.rpc.request('session/cancel', { sessionId: session.acpSessionId }, { killOnAbort: false }).catch(() => undefined)
  }

  dispose(): void {
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    for (const session of sessions) {
      this.processes.delete(session.rpc)
      session.pendingExitReason ??= 'driver disposed'
      session.rpc.dispose()
      session.notifyExit('driver disposed')
    }
    for (const rpc of this.processes) rpc.dispose()
    this.processes.clear()
    this.cachedBinary = null
  }

  private async getSession(input: CodingNsCliTurnInput, command: string, args: readonly string[]): Promise<AcpSession> {
    const argsKey = JSON.stringify([args, connectorToken(input.sessionId), cuaToken(input.sessionId), scheduleToken(input.sessionId)])
    const previous = this.sessions.get(input.sessionId)
    const teamToken = teamBridgeToken(input.sessionId)
    if (previous !== undefined && previous.cwd === input.cwd && previous.argsKey === argsKey && previous.teamToken === teamToken && !previous.rpc.isClosed) {
      previous.currentInput = input
      return previous
    }
    if (previous !== undefined) this.abandonSession(input.sessionId, previous, 'session replaced')
    // 会话级注入必须在每次创建 ACP 进程时重新计算：桥接端点、令牌和父会话身份
    // 都是运行时状态，不能在驱动构造时静态捕获。runtimeEnv 先于专用注入合并，
    // 让桥接身份始终由 Host 掌握，避免调用方覆盖 CODINGNS_* 变量。
    const sessionEnvironment = {
      ...this.sessionEnvironment,
      ...(input.runtimeEnv ?? {}),
      ...this.sessionEnvironmentForInput(input),
    }
    const rpc = new JsonRpcProcess({
      command, args, cwd: input.cwd, env: sessionEnvironment, spawn: this.runSpawn,
      ...(this.resolveWindowsCommand ? { shell: false, explicitWindowsShell: isWindowsBatchCommand(command) } : {}),
    })
    const runtimeId = randomUUID()
    let exitReported = false
    const notifyExit = (reason: string): void => {
      if (exitReported) return
      exitReported = true
      this.onProcessExit?.(input.sessionId, runtimeId, reason)
    }
    const state: AcpSession = {
      runtimeId,
      notifyExit,
      teamToken,
      rpc,
      cwd: input.cwd,
      argsKey,
      acpSessionId: '',
      currentInput: input,
      permissions: new Map(),
      questions: new Map(),
      autoResolvedPermissions: new Set(),
      replayedToolCallIds: new Set(),
    }
    this.processes.add(rpc)
    this.sessions.set(input.sessionId, state)
    this.onProcessStart?.(input.sessionId, runtimeId)
    rpc.addExitListener((error) => {
      this.processes.delete(rpc)
      if (this.sessions.get(input.sessionId)?.rpc === rpc) this.sessions.delete(input.sessionId)
      state.notifyExit(state.pendingExitReason ?? (error.message || 'process exited'))
    })
    // ACP 标准权限请求必须等待 DSH 原生审批；未知扩展请求仍快速取消，避免
    // Provider 因没有对应能力而永久挂起。
    rpc.setServerRequestHandler((message) => {
      const elicitation = this.readQuestionRequest(message)
      if (elicitation !== null) {
        state.questions.set(elicitation.requestId, elicitation)
        return new Promise<never>(() => undefined)
      }
      if (message.method === 'elicitation/create') return { action: 'cancel' }
      const permission = readAcpPermissionRequest(message, this.permissionOptions)
      if (permission === null || message.id === undefined || message.id === null) {
        return { outcome: { outcome: 'cancelled' } }
      }
      const activeInput = state.currentInput
      const decision = this.decidePermission?.(message, activeInput)
      if (decision !== undefined || (this.permissionOptions === 'once' && activeInput.signal?.aborted)) {
        state.autoResolvedPermissions.add(permission.requestId)
        return acpPermissionOutcome(decision === 'allow' ? permission.allowOptionId : decision === 'reject' ? permission.rejectOptionId : undefined)
      }
      state.permissions.set(permission.requestId, {
        rpcId: message.id,
        allowOptionId: permission.allowOptionId,
        rejectOptionId: permission.rejectOptionId,
        ...(this.permissionOptions === 'once' ? { signal: activeInput.signal } : {}),
      })
      return new Promise<never>(() => undefined)
    })
    try {
      await this.initialize(rpc, input.signal)
      if (this.authenticate !== undefined) await this.authenticate(rpc, input)
      return state
    } catch (error) {
      this.abandonSession(input.sessionId, state, 'process initialization failed')
      throw error
    }
  }

  private async initialize(rpc: JsonRpcProcess, signal?: AbortSignal): Promise<void> {
    await rpc.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'codingns4dsh', version: '0.1.1' },
      clientCapabilities: ACP_FORM_CLIENT_CAPABILITIES,
    }, { signal, killOnAbort: false })
    rpc.notify('initialized', {})
  }

  /**
   * 恢复会话并吞掉 Provider 重放的历史通知（见 `loadReplayGuard`）。
   * 未开启保护时与直接 `loadOrCreate` 完全一致。
   */
  private async loadWithReplayGuard(session: AcpSession, input: CodingNsCliTurnInput): Promise<unknown> {
    const guard = this.loadReplayGuard
    if (guard === undefined) return this.loadOrCreate(session.rpc, input)
    let lastActivity = Date.now()
    const removeListener = session.rpc.addNotificationListener((message) => {
      lastActivity = Date.now()
      const toolCallId = acpUpdateToolCallId(message)
      if (toolCallId !== undefined) session.replayedToolCallIds.add(toolCallId)
    })
    try {
      const loaded = await this.loadOrCreate(session.rpc, input)
      // 重放没有结束标记：响应之后通知仍在涌入，必须等它静默下来再放行 prompt。
      lastActivity = Math.max(lastActivity, Date.now())
      const deadline = Date.now() + guard.maxMs
      while (Date.now() - lastActivity < guard.quietMs && Date.now() < deadline && input.signal?.aborted !== true) {
        const remaining = Math.min(guard.quietMs - (Date.now() - lastActivity), deadline - Date.now())
        await new Promise<void>((resolve) => { setTimeout(resolve, Math.max(1, remaining)) })
      }
      return loaded
    } finally {
      removeListener()
    }
  }

  private async loadOrCreate(rpc: JsonRpcProcess, input: CodingNsCliTurnInput): Promise<unknown> {
    if (input.providerSessionId) {
      // 恢复失败必须把真实错误交给 Host，不能静默新建会话重放用户请求。
      // 新会话会丢失原上下文，也会把“会话损坏”伪装成一次成功的空白对话。
      return rpc.request('session/load', {
        sessionId: input.providerSessionId,
        cwd: input.cwd ?? process.cwd(),
        mcpServers: acpBridgeMcpServers(input.sessionId, this.descriptor.id, input.messages),
      }, { signal: input.signal, killOnAbort: false })
    }
    return rpc.request('session/new', {
      cwd: input.cwd ?? process.cwd(),
      mcpServers: acpBridgeMcpServers(input.sessionId, this.descriptor.id, input.messages),
    }, { signal: input.signal, killOnAbort: false })
  }
}

/** ACP 标准的 auth_required（-32000）；各 Provider 的文案不同，所以按消息识别。 */
export function isAcpAuthenticationRequired(error: unknown): boolean {
  return error instanceof JsonRpcRequestError && /authentication required|auth_required/iu.test(error.message)
}

/** 读取 `session/update` 通知里的工具调用 ID；不是工具通知时返回 undefined。 */
function acpUpdateToolCallId(message: JsonRpcMessage): string | undefined {
  if (message.method !== 'session/update') return undefined
  const params = isRecord(message.params) ? message.params : undefined
  const update = params !== undefined && isRecord(params.update) ? params.update : undefined
  if (update === undefined) return undefined
  return firstToolText(update.toolCallId, update.tool_call_id)
}

function acpMessageToChunk(
  message: JsonRpcMessage,
  cancelled: boolean,
  readQuestionRequest: (message: JsonRpcMessage) => AcpPendingQuestionRequest | null,
  autoResolvedPermissions?: Set<string>,
  permissionOptions?: AcpCliDriverOptions['permissionOptions'],
): CodingNsAgentEvent | null {
  const params = isRecord(message.params) ? message.params : message
  const update = isRecord(params.update) ? params.update : params
  const rawType = update.sessionUpdate ?? update.type ?? message.method
  const type = typeof rawType === 'string' ? rawType.toLowerCase() : ''
  const text = acpText(update.delta ?? update.text ?? update.content ?? update.message)
  const content = isRecord(update.content) ? update.content : undefined
  const messageId = firstToolText(update.messageId, update.message_id, update.itemId, update.item_id, content?.messageId, content?.message_id, content?.id)
  const withMessageId = messageId === undefined ? {} : { messageId }
  const elicitation = readQuestionRequest(message)
  if (elicitation !== null) return { type: 'question-request', requestId: elicitation.requestId, questions: elicitation.questions }
  const permission = readAcpPermissionRequest(message, permissionOptions)
  if (permission !== null) {
    if (autoResolvedPermissions?.delete(permission.requestId) === true) return null
    return {
      type: 'permission-request',
      requestId: permission.requestId,
      kind: permission.kind,
      ...(permission.toolName === undefined ? {} : { toolName: permission.toolName }),
      ...(permission.callId === undefined ? {} : { callId: permission.callId }),
      ...(permission.detail === undefined ? {} : { detail: permission.detail }),
    }
  }
  const reasoning = reasoningText(update)
  if (reasoning !== null) return { type: 'reasoning-delta', text: reasoning, ...withMessageId }
  if (type.includes('thought') || type.includes('reason')) return text === null ? null : { type: 'reasoning-delta', text, ...withMessageId }
  if (type.includes('agent_message') || type.includes('message_chunk') || type === 'text' || type.includes('text_delta')) return text === null ? null : { type: 'text-delta', text, ...withMessageId }
  if (type.includes('tool') || type.includes('command')) return toolChunk(update, type)
  if (type === 'usage_update' || type === 'usage-update') {
    const used = nonNegativeNumber(update.used ?? update.contextTokens ?? update.context_tokens)
    const size = positiveNumber(update.size ?? update.contextWindow ?? update.context_window)
    if (used === undefined && size === undefined) return null
    return usageEvent({
      inputTokens: 0,
      outputTokens: 0,
      ...(used === undefined ? {} : { contextTokens: used }),
      ...(size === undefined ? {} : { contextWindow: size }),
      ...(used === undefined || size === undefined ? {} : { contextUsageRatio: Math.min(1, used / size) }),
    })
  }
  const usage = usageChunk(isRecord(update.usage) ? update.usage : update)
  if (usage?.type === 'usage') return usage
  if (type.includes('error') || type.includes('failed')) {
    const failure = failureFromRecord(update)
    return { type: 'finish', reason: cancelled ? 'cancel' : 'error', ...(cancelled || failure === undefined ? {} : { failure }) }
  }
  if (type.includes('turn_completed') || type.includes('turn_complete') || type === 'completed' || type === 'done' || type === 'prompt_end') return { type: 'finish', reason: cancelled ? 'cancel' : 'stop' }
  return null
}

type AcpUsageEvent = Extract<CodingNsAgentEvent, { type: 'usage' }>

function usageEvent(value: unknown): AcpUsageEvent | null {
  const usage = usageChunk(value)
  return usage?.type === 'usage' ? usage : null
}

function acpResponseUsage(value: unknown): AcpUsageEvent | null {
  if (!isRecord(value)) return null
  const metadata = isRecord(value._meta) ? value._meta : undefined
  return usageEvent(metadata?.usage ?? value.usage)
}

function mergeAcpUsageContext(usage: AcpUsageEvent, previous: AcpUsageEvent | null): AcpUsageEvent {
  if (previous === null) return usage
  const contextWindow = usage.contextWindow ?? previous.contextWindow
  const contextTokens = usage.contextTokens ?? previous.contextTokens
  return {
    ...usage,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(usage.contextUsageRatio !== undefined || contextWindow === undefined || contextTokens === undefined
      ? {}
      : { contextUsageRatio: Number(Math.min(1, contextTokens / contextWindow).toFixed(6)) }),
  }
}

function isContextOnlyUsage(usage: AcpUsageEvent): boolean {
  return usage.inputTokens === 0
    && usage.outputTokens === 0
    && (usage.contextWindow !== undefined || usage.contextTokens !== undefined || usage.contextUsageRatio !== undefined)
}

/** 已投影逐请求样本的四桶累计。 */
interface AcpEmittedUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/**
 * 用 ACP 终态累计减去已投影的逐请求样本。
 *
 * transcript 读取可能漏掉最后一次请求（CLI 还没落盘、文件被轮转）；差额补样本只在
 * 当前 step 还没有样本时投影，避免覆盖已经计入的增量。没有差额时返回 null。
 */
function subtractAcpUsage(usage: AcpUsageEvent, emitted: AcpEmittedUsage): AcpUsageEvent | null {
  const inputTokens = Math.max(0, usage.inputTokens - emitted.inputTokens)
  const outputTokens = Math.max(0, usage.outputTokens - emitted.outputTokens)
  const cacheReadTokens = usage.cacheReadTokens === undefined
    ? undefined
    : Math.max(0, usage.cacheReadTokens - emitted.cacheReadTokens)
  const cacheWriteTokens = usage.cacheWriteTokens === undefined
    ? undefined
    : Math.max(0, usage.cacheWriteTokens - emitted.cacheWriteTokens)
  if (inputTokens === 0 && outputTokens === 0 && (cacheReadTokens ?? 0) === 0 && (cacheWriteTokens ?? 0) === 0) return null
  return {
    type: 'usage',
    inputTokens,
    outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

/** 读取 ACP v1/v2 标准权限请求；未知扩展字段不会被当成权限。 */
function readAcpPermissionRequest(message: JsonRpcMessage, permissionOptions?: AcpCliDriverOptions['permissionOptions']): {
  readonly requestId: string
  readonly kind: string
  readonly toolName?: string
  readonly callId?: string
  readonly detail?: string
  readonly allowOptionId: string | undefined
  readonly rejectOptionId: string | undefined
} | null {
  const method = typeof message.method === 'string' ? message.method.toLowerCase() : ''
  const params = isRecord(message.params) ? message.params : {}
  // ACP v1 的可回传权限只有 server request；session/update 中同名扩展没有
  // 可验证的响应方法，不能把它投影成可回传的 DSH 权限事件。
  if (method !== 'session/request_permission') return null
  const requestId = message.id ?? params.requestId ?? params.request_id ?? params.id
  if (typeof requestId !== 'string' && typeof requestId !== 'number') return null
  const tool = isRecord(params.toolCall) ? params.toolCall : isRecord(params.tool_call) ? params.tool_call : {}
  const toolName = firstToolText(tool.title, tool.name, tool.toolName, params.toolName, params.tool_name)
  const callId = firstToolText(tool.toolCallId, tool.tool_call_id, tool.callId, tool.call_id, params.callId, params.call_id)
  const rawInput = isRecord(tool.rawInput) ? tool.rawInput : {}
  const detail = firstToolText(params.detail, params.reason, params.message, tool.detail,
    permissionOptions === 'once' ? firstToolText(rawInput.CommandLine, rawInput.command) : undefined)
  const kind = firstToolText(params.kind, params.permissionKind, tool.kind) ?? toolName ?? 'unknown'
  const options = Array.isArray(params.options) ? params.options : []
  const ids = options.flatMap((option) => {
    if (!isRecord(option)) return []
    const id = firstToolText(option.optionId, option.option_id, option.id)
    if (id === undefined) return []
    const optionKind = firstToolText(option.kind, option.type)?.toLowerCase() ?? ''
    return [{ id, kind: optionKind }]
  })
  return {
    requestId: String(requestId), kind,
    ...(toolName === undefined ? {} : { toolName }),
    ...(callId === undefined ? {} : { callId }),
    ...(detail === undefined ? {} : { detail }),
    allowOptionId: permissionOptions === 'once' ? ids.find(option => option.kind === 'allow_once')?.id
      : ids.find(option => /allow|approve|accept/u.test(option.kind))?.id ?? ids[0]?.id ?? 'allow-once',
    rejectOptionId: permissionOptions === 'once' ? ids.find(option => option.kind === 'reject_once')?.id
      : ids.find(option => /reject|deny|decline|cancel/u.test(option.kind))?.id ?? ids[1]?.id ?? 'reject-once',
  }
}

function acpPermissionOutcome(optionId: string | undefined) {
  return { outcome: optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } }
}

function toolChunk(update: Record<string, any>, type: string): CodingNsAgentEvent | null {
  const tool = isToolRecord(update.toolCall) ? update.toolCall : isToolRecord(update.tool_call) ? update.tool_call : update
  const name = firstToolText(tool.name, tool.toolName, tool.tool_name, tool.title, update.name, update.toolName, update.title)
  const callId = firstToolText(tool.callId, tool.call_id, tool.toolCallId, tool.tool_call_id, tool.id, update.toolCallId, update.tool_call_id, update.id)
  if (!name && !callId) return null
  const input = serializeToolValue(tool.rawInput ?? tool.input ?? tool.arguments ?? tool.args ?? tool.parameters ?? update.rawInput)
  const output = serializeToolValue(tool.rawOutput ?? tool.output ?? tool.result ?? update.rawOutput ?? update.content)
  const error = serializeToolValue(tool.error ?? update.error)
  const fallback = error !== undefined || type.includes('error') || type.includes('fail') ? 'failed' : output !== undefined || type.includes('result') || type.includes('complete') ? 'completed' : 'running'
  return {
    type: 'tool-event', toolName: name ?? 'tool', ...acpToolStatusFields(tool.status ?? tool.state ?? update.status, type, fallback),
    ...(callId ? { callId } : {}), ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output, outputMode: type.includes('delta') ? 'delta' as const : 'snapshot' as const } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

function readSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const id = firstToolText(value.sessionId, value.session_id, value.id)
  if (id) return id
  if (isRecord(value.session)) return firstToolText(value.session.sessionId, value.session.id) ?? undefined
  return undefined
}

function promptReason(value: unknown): 'stop' | 'cancel' | 'error' {
  if (!isRecord(value) || typeof value.stopReason !== 'string') return 'stop'
  const reason = value.stopReason.toLowerCase()
  return reason === 'cancelled' || reason === 'canceled' ? 'cancel' : reason === 'error' || reason === 'failed' ? 'error' : 'stop'
}

function failureFromUnknown(error: unknown): { message: string; code?: string } {
  if (error instanceof Error) return { message: error.message }
  return { message: 'Provider ACP 请求失败' }
}

function failureFromRecord(value: Record<string, any>): { message: string; code?: string } | undefined {
  const error = isRecord(value.error) ? value.error : value
  const message = firstToolText(error.message, error.errorMessage, error.error_message, error.detail, error.reason)
  if (!message) return undefined
  const code = firstToolText(error.code, error.errorCode, error.error_code)
  return code ? { message, code } : { message }
}

function acpText(value: unknown): string | null {
  if (typeof value === 'string') return value === '' ? null : value
  if (Array.isArray(value)) {
    const text = value.map((item) => acpText(item) ?? '').join('')
    return text === '' ? null : text
  }
  if (isRecord(value)) {
    for (const key of ['text', 'delta', 'content', 'message']) {
      const nested = acpText(value[key])
      if (nested !== null) return nested
    }
  }
  return null
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function readStandardQuestionRequest(message: JsonRpcMessage): AcpPendingQuestionRequest | null {
  const request = readAcpElicitationRequest(message)
  if (request === null) return null
  return {
    requestId: request.requestId,
    rpcId: request.rpcId,
    questions: request.questions,
    respond: (response) => acpElicitationResponse(request, response),
  }
}
