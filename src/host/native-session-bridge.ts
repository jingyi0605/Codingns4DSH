import { externalTurnMessage, type CodingNsBackgroundTurn } from './cli-adapters/background-turn.js'
import { randomUUID } from 'node:crypto'
import { createSessionActivator, type SessionActivationController } from '../dsh-capabilities/host/session-activation-adapter.js'
import { resolveHostModelCatalogReader } from '../dsh-capabilities/host/model-catalog-adapter.js'
import { readNativeSessionModelSelection } from '../dsh-capabilities/host/session-model-selection-adapter.js'
import { requestInteractiveSessionApproval, supportsInteractiveSessionApproval } from '../dsh-capabilities/host/workspace-approval-adapter.js'
import { createDshCapabilityRegistry } from '../dsh-capabilities/routes.js'
import { readCodingNsImageArtifact } from './image-artifact-store.js'
import type { Context } from '@deepseek-ai/cordis'
import { debugWarn } from '../shared/debug.js'
import { readNativeAttachmentStore } from '../dsh-capabilities/host/attachment-store-adapter.js'
import { readNativeAttachments } from '../shared/attachments.js'
import { ZCODE_WORKFLOW_APPROVAL_QUESTION_ID } from '../shared/contracts/zcode-workflow.js'
import type {
  CodingNsAgentEvent,
  CodingNsAgentPlanItem,
  CodingNsAgentQuestion,
  CodingNsAgentQuestionResponse,
  CodingNsAgentImageArtifact,
} from '../shared/contracts/cli-adapter.js'

/**
 * DSH Host 原生会话服务的最小运行时面。
 *
 * 这里故意不直接依赖 dsh-session 或 dsh-api-session-controller：插件的
 * package.json 只锁定 DSH 兼容版本，某些精简 Host 可能没有装载完整会话服务。
 * 运行时探测可以让这类 Host 继续使用 Codingns4DSH，而完整 DSH 则优先走原生 API。
 */
export interface CodingNsNativeSessionStore {
  get(sessionId: string): unknown
  list(): readonly unknown[]
  flush?(session: unknown): Promise<boolean> | Promise<void> | boolean | void
}

/** 插件可安全写入的 DSH Session generation；未来 generation 必须先有专用 adapter。 */
export type CodingNsNativeSessionFormat = 3 | 4 | 'unknown' | 'unsupported'

/** Current DSH model route exposed through the live Agent controller. */
export interface CodingNsNativeModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 公共 CLI 投影层写入 DSH 的工具调用，不包含任何 Provider 私有字段。 */
export interface CodingNsNativeToolCall {
  readonly callId: string
  readonly name: string
  readonly arguments: string
  /** 外部适配器 ID；旧调用方缺省时保持通用来源标记。 */
  readonly adapterId?: string
}

/** 一次工具调用在 DSH Session 中的稳定位置。 */
export interface CodingNsNativeToolCallHandle {
  readonly sessionId: string
  readonly turn: number
  readonly step: number
  readonly callId: string
  readonly callSeq: number
}

/** 公共 CLI 投影层写入 DSH 的工具结果。 */
export interface CodingNsNativeToolResult {
  readonly output: string
  readonly images?: readonly CodingNsNativeImageAttachmentRef[]
  readonly isError: boolean
  readonly error?: string
  readonly meta?: unknown
}

/** 外部 Agent 工具在 DSH Session 中的只读时间线标记。 */
export interface CodingNsNativeExternalToolEvent {
  readonly phase: 'start' | 'update'
  readonly callId: string
  readonly name: string
  readonly arguments: string
  readonly status: 'running' | 'completed' | 'failed'
  readonly output?: string
  readonly error?: string
  readonly adapterId?: string
}

export type CodingNsNativeApprovalOutcome = 'allowed-once' | 'rejected' | 'policy-rejected' | 'cancelled' | 'unavailable'

type CreateWorkflowApproval = 'offer-session' | 'session-granted'
type CreateWorkflowApprovalOutcome = CodingNsNativeApprovalOutcome | 'allowed-for-session'

/** 公共消息投影层交给 DSH 原生权限服务的请求。 */
export interface CodingNsNativeApprovalRequest {
  readonly requestId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
  readonly interactive?: true
}

/** 公共消息投影层交给 DSH 原生问题服务的请求。 */
export interface CodingNsNativeQuestionRequest {
  readonly requestId: string
  readonly questions: readonly CodingNsAgentQuestion[]
  readonly signal?: AbortSignal
}

/** DSH 附件服务返回的图片引用；字段与 ImageAttachmentRef 保持结构兼容。 */
export interface CodingNsNativeImageAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

/** 外部 Agent 已确认的模型路由上下文容量，用于 DSH token-meter 的上下文占用投影。 */
export interface CodingNsNativeRequestContext {
  readonly provider: string
  readonly model: string
  readonly contextWindow?: number
  /** Provider usage 明确确认的容量；路由占位上下文不应覆盖它。 */
  readonly confirmed?: boolean
  /** 容量来源；catalog 只用于首个 usage 前的已知模型提示，不锁定后续 Provider usage。 */
  readonly source?: 'provider' | 'catalog'
}

/**
 * 外部 Provider 已报告的用量采样；写入 assistant/attempt，不加入模型可见 surface。
 *
 * 记录进 DSH 会话后必须使用 DSH 的互斥桶口径：`inputTokens` 只含未缓存输入，
 * 计费输入 = inputTokens + 缓存读写。调用方（公共投影层）负责从 Provider 口径折算。
 */
export interface CodingNsNativeUsageSample {
  readonly codexPerformance?: import('../shared/codex-performance.js').CodexRequestPerformance
  readonly requestPerformance?: import('../shared/request-performance.js').RequestPerformanceBatch
  readonly contextObservation?: Pick<Extract<CodingNsAgentEvent, { type: 'usage-observation' }>, 'contextModelId' | 'contextWindow' | 'contextTokens'>
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  /** 未缓存输入的显式副本；与互斥桶口径的 inputTokens 取值相同，仅作兼容保留。 */
  readonly uncachedInputTokens?: number
  readonly totalTokens?: number
  readonly cacheHitRate?: number
  /** Provider 报告的额度消耗，保留原始单位，不折算为 token。 */
  readonly providerCredits?: number
  readonly contextWindow?: number
  readonly contextTokens?: number
  readonly contextUsageRatio?: number
}

/** 公共消息投影层传递的 Provider 上下文压缩活动。 */
export type CodingNsNativeCompactionEvent = Extract<CodingNsAgentEvent, { type: 'context-compaction' }> & { readonly sourceCommandId?: string }

export interface CodingNsNativeSessionController extends SessionActivationController {
  modelCatalog?(): Promise<unknown>
  create?(request: { readonly sessionId?: string; readonly cwd?: string }): Promise<{ readonly sessionId: string }>
  fork?(request: { readonly sessionId: string; readonly atSeq?: number; readonly allowMigration?: boolean }): Promise<{ readonly sessionId: string }>
  list?(request?: unknown, signal?: AbortSignal): Promise<{ readonly items: readonly unknown[] }>
}

/** DSH 工作区控制器负责改变原生侧栏中的会话可见性。 */
export interface CodingNsNativeWorkspaceController {
  archiveSession?(request: { readonly sessionId: string }): Promise<unknown> | unknown
  unarchiveSession?(request: { readonly sessionId: string }): Promise<unknown> | unknown
}

export interface CodingNsNativeSessionBridge {
  /** Queue existing output through the native inbox. */
  enqueueExternalTurn?(turn: CodingNsBackgroundTurn): boolean
  readonly available: boolean
  /** 当前 Host 是否提供可接收 Session 事件的事件总线。 */
  readonly supportsEvents: boolean
  readonly store: CodingNsNativeSessionStore | undefined
  readonly controller: CodingNsNativeSessionController | undefined
  readonly workspaceController?: CodingNsNativeWorkspaceController
  /** 获取已经进入 DSH 原生 SessionStore 的会话。 */
  get(sessionId: string): unknown | undefined
  /** 读取 live Agent 的当前 route；v4 does not expose it on Session itself. */
  modelSelection?(sessionId: string): CodingNsNativeModelSelection | undefined
  /** 读取 Session header generation，用于阻止未来格式被旧投影器误写。 */
  formatVersion?(sessionId: string): CodingNsNativeSessionFormat
  /** 获取当前 Host 已装载的原生会话；失败时返回空数组。 */
  list(): readonly unknown[]
  /** 调用 DSH 原生 session/list；无 Controller 时回退到本地 SessionStore。 */
  listRemote(signal?: AbortSignal): Promise<readonly unknown[]>
  /** 创建或采用一个 DSH 原生会话。 */
  ensure(sessionId: string, cwd?: string): Promise<string | null>
  /** 等待 DSH 原生持久化监听器完成当前会话的检查点。 */
  flush(sessionId: string): Promise<void>
  /**
   * 只追加已由外部 Agent 执行的工具历史，不经过 DSH Agent Loop。
   * 返回 null 表示会话或活动 step 不可用，调用方应安静降级。
   */
  appendToolCall?(sessionId: string, call: CodingNsNativeToolCall): CodingNsNativeToolCallHandle | null
  /** 追加与 appendToolCall 配对的只读结果；不会再次执行工具。 */
  appendToolResult?(handle: CodingNsNativeToolCallHandle, result: CodingNsNativeToolResult): boolean
  /** 兼容旧调用方；内部仍转换为 DSH 原生 tool/call 与 tool/result。 */
  appendExternalToolEvent?(sessionId: string, event: CodingNsNativeExternalToolEvent): boolean
  /** 写入当前原生步骤的路由上下文元数据，不携带凭据或消息正文。 */
  appendRequestContext?(sessionId: string, context: CodingNsNativeRequestContext): boolean
  /** 在当前步骤即时记录外部 Provider 用量；该事件不进入模型可见 surface。 */
  appendUsageSample?(sessionId: string, usage: CodingNsNativeUsageSample): boolean
  /** 将 Provider 压缩生命周期写入 DSH 原生 compaction 事件；不可用时安静降级。 */
  appendCompactionEvent?(sessionId: string, event: CodingNsNativeCompactionEvent): boolean
  /** Read the current open turn number for turn-scoped event writes; null when idle. */
  activeTurn?(sessionId: string): number | null
  /** 保存外部 Agent 的全量步骤快照，供 DSH 的 todos 投影实时更新。 */
  appendPlan?(sessionId: string, items: readonly CodingNsAgentPlanItem[], expectedTurn?: number): boolean
  /** Queue user turns while native maintenance holds the Agent idle. */
  runMaintenance?<T>(sessionId: string, job: (signal: AbortSignal) => Promise<T>): Promise<T>
  /** 判断指定会话是否真的具备下一步注入能力。 */
  canInjectNextStep?(sessionId: string): boolean
  /** 在当前 Agent turn 的下一个合法 step 注入插件上下文，不唤醒空闲 Agent。 */
  injectNextStep?(sessionId: string, summary?: string, purpose?: 'subagent-settlement'): boolean
  /** 向指定原生会话投递完整用户消息；用于子代理把报告回传父会话。 */
  injectMessage?(sessionId: string, message: string): boolean
  /** 使用 DSH 原生 approval 组件请求一次权限决定；服务不可用时拒绝。 */
  requestApproval?(sessionId: string, request: CodingNsNativeApprovalRequest): Promise<CodingNsNativeApprovalOutcome>
  /** Check whether full-access-confirm can run without retaining a policy override. */
  supportsInteractiveApproval?(sessionId: string): boolean
  requestCreateWorkflowApproval?(sessionId: string, request: CodingNsNativeApprovalRequest,
    choice: CreateWorkflowApproval): Promise<CreateWorkflowApprovalOutcome>
  /** 使用 DSH 原生 userQuestions 组件提问；服务不可用或取消时返回 null。 */
  askQuestions?(sessionId: string, request: CodingNsNativeQuestionRequest): Promise<CodingNsAgentQuestionResponse | null>
  /** 将 Host 上的 Provider 图片转成 DSH 持久化附件；失败时返回 null 让投影层降级。 */
  admitImageArtifact?(artifact: CodingNsAgentImageArtifact): Promise<CodingNsNativeImageAttachmentRef | null>
  /** Register a streamed image before message settlement so DSH can authorize its Session-scoped read. */
  registerImageReference?(sessionId: string, attachment: CodingNsNativeImageAttachmentRef): boolean
  /** 从 DSH 原生侧栏归档会话；控制器不可用时返回 false。 */
  archive?(sessionId: string): Promise<boolean>
  /** 恢复 DSH 原生侧栏中的归档会话；控制器不可用时返回 false。 */
  unarchive?(sessionId: string): Promise<boolean>
  /** 订阅 DSH 的原生事件流；返回值用于在功能停用时移除监听器。 */
  subscribe(handlers: {
    readonly onEvent?: (session: unknown, event: unknown) => void
    readonly onFlush?: (session: unknown) => void | Promise<void>
  }): () => void
}

export function createCodingNsNativeSessionBridge(ctx: Context, dshVersion?: string): CodingNsNativeSessionBridge {
  // Cordis Context 是运行时代理，直接读取未在 inject 中声明的可选服务会抛错。
  // get() 专门用于无强制依赖的服务探测，精简 Host 缺少服务时会返回 undefined。
  const storeValue: unknown = ctx.get('sessions')
  const controllerValue: unknown = ctx.get('sessionController')
  const workspaceControllerValue: unknown = ctx.get('workspaceController')
  const store = isSessionStore(storeValue) ? storeValue : undefined
  const controller = isSessionController(controllerValue) ? controllerValue : undefined
  const activationController = dshVersion === undefined ? controller
    : createDshCapabilityRegistry(dshVersion, 'host', ctx).getProfile(ctx).capabilities.get('session.activation')?.value as SessionActivationController | undefined
  const workspaceController = isWorkspaceController(workspaceControllerValue) ? workspaceControllerValue : undefined
  const attachments = readNativeAttachmentStore(ctx)
  const currentWorkspaceController = (): CodingNsNativeWorkspaceController | undefined => {
    const value: unknown = ctx.get('workspaceController')
    return isWorkspaceController(value) ? value : undefined
  }
  const on = typeof (ctx as unknown as { on?: unknown }).on === 'function'
    ? (ctx as unknown as { on(name: string, listener: (...args: unknown[]) => unknown,
      options?: { global: boolean; prepend: boolean }): () => unknown }).on.bind(ctx)
    : undefined
  const workflowApprovals = new WeakMap<object, { choice: CreateWorkflowApproval; allowForSession: boolean }>()
  let workflowApprovalHookInstalled = false

  const requestApproval = async (sessionId: string, request: CodingNsNativeApprovalRequest,
    choice?: CreateWorkflowApproval): Promise<CreateWorkflowApprovalOutcome> => {
    const agent = nativeAgent(ctx, sessionId)
    const approval = nativeApproval(ctx)
    if (agent === null || approval === null) return 'unavailable'
    const nativeRequest = {
      agent, toolName: request.toolName,
      ...(request.callId ? { callId: request.callId } : {}),
      ...(request.reason ? { reason: request.reason } : {}),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    }
    const workflow = choice && request.toolName === 'CreateWorkflow' ? { choice, allowForSession: false } : undefined
    if (request.interactive === true) {
      const { agent: _agent, ...input } = nativeRequest
      try {
        const outcome = await requestInteractiveSessionApproval(ctx, sessionId, input)
        return isApprovalOutcome(outcome) ? outcome : 'unavailable'
      } catch {
        return request.signal?.aborted ? 'cancelled' : 'unavailable'
      }
    }
    let policyBlocksApproval = false
    if (isRecord(agent) && agent.session !== undefined) {
      try { policyBlocksApproval = approval.effectivePolicy?.(agent.session) === 'never' } catch { }
    }
    try {
      if (workflow && on) {
        if (!workflowApprovalHookInstalled) {
          // DSH checks its policy and records both audit events around this answerer.
          on('approval/request', async (pending, next) => {
            if (typeof next !== 'function') return 'unavailable'
            const scoped = isRecord(pending) ? workflowApprovals.get(pending) : undefined
            if (scoped === undefined) return next()
            const { agent, reason, signal } = pending as typeof nativeRequest
            if (signal?.aborted) return 'cancelled'
            if (scoped.choice === 'session-granted') return 'allowed-once'
            const questions = nativeUserQuestions(ctx)
            if (questions === null) return next()
            const outcome = await askCreateWorkflowApproval(questions, agent, reason, signal)
            if (outcome === undefined) return next()
            scoped.allowForSession = outcome === 'allowed-for-session'
            return scoped.allowForSession ? 'allowed-once' : outcome
          }, { global: true, prepend: true })
          workflowApprovalHookInstalled = true
        }
        workflowApprovals.set(nativeRequest, workflow)
      }
      const outcome = await approval.request(nativeRequest)
      if (outcome === 'rejected' && policyBlocksApproval) return 'policy-rejected'
      if (workflow && request.signal?.aborted) return 'cancelled'
      if (outcome === 'allowed-once' && workflow?.allowForSession) return 'allowed-for-session'
      return isApprovalOutcome(outcome) ? outcome : 'unavailable'
    } catch {
      return request.signal?.aborted ? 'cancelled' : 'unavailable'
    } finally {
      if (workflow) workflowApprovals.delete(nativeRequest)
    }
  }
  const externalHandles = new Map<string, CodingNsNativeToolCallHandle>()
  const compactionStates = new Map<string, NativeCompactionState>()
  const confirmedContextWindows = new Map<string, number>()
  // Agent.inject() 只是把消息放进队列，新的 DSH step 会在稍后的事件循环中
  // 才创建。此期间 activeStep 仍然指向旧 step，工具追加必须暂缓，否则会把
  // 下一步的工具写进旧 step；step/start 到达后由工具投影器重试。
  const pendingStepTransitions = new Set<string>()
  let injectedStepSequence = 0
  const modernProducerSource = isModernDshVersion(dshVersion)
  // 当前会话的 generation 比运行时版本号更直接：v4 只接受生产者自持的
  // source.kind，旧的 plugin 包装会被准入拒绝；v3 仍由 dsh-compaction 的
  // plugin 判定识别。会话头缺少版本时（精简 Host 或旧夹具）才退回版本号推断。
  const usesProducerOwnedSource = (session: AppendableSession | null): boolean => {
    const format = sessionFormat(session)
    if (format === 4) return true
    if (format === 3) return false
    return modernProducerSource
  }
  const appendNativeToolCall = (sessionId: string, call: CodingNsNativeToolCall): CodingNsNativeToolCallHandle | null => {
    if (on !== undefined && pendingStepTransitions.has(sessionId)) return null
    const session = appendableSession(store?.get(sessionId))
    if (sessionFormat(session) === 'unsupported') return null
    const position = session === null ? null : activeStep(session)
    if (session === null || position === null) return null
    // DSH 的工具生命周期由 assistant/message 先声明，再由 tool/call 开始。
    // 外部 Agent 已经在自身进程执行完请求，这条消息只用于持久化声明，绝不触发 DSH 执行器。
    session.append('assistant/message', {
      turn: position.turn,
      step: position.step,
      message: {
        id: `external-tool-${call.callId}-${position.turn}-${position.step}`,
        role: 'assistant',
        content: [{
          type: 'tool-call',
          id: call.callId,
          name: call.name,
          arguments: call.arguments,
        }],
        source: {
          kind: 'model',
          plugin: 'codingns4dsh',
          provider: call.adapterId?.trim() || 'codingns-external',
          model: call.adapterId?.trim() || 'external-agent',
        },
      },
      stream: [],
    }, { surfaceOp: 'append' })
    const event = session.append('tool/call', {
      turn: position.turn,
      step: position.step,
      callId: call.callId,
      name: call.name,
      arguments: call.arguments,
    })
    const callSeq = eventSeq(event)
    return callSeq === null ? null : { sessionId, ...position, callId: call.callId, callSeq }
  }
  const appendNativeToolResult = (handle: CodingNsNativeToolCallHandle, result: CodingNsNativeToolResult): boolean => {
    const session = appendableSession(store?.get(handle.sessionId))
    if (session === null || sessionFormat(session) === 'unsupported') return false
    const error = result.error?.trim()
    session.append('tool/result', {
      turn: handle.turn,
      step: handle.step,
      message: {
        id: `${handle.callId}-result-${handle.turn}-${handle.step}`,
        role: 'tool',
        toolCallId: handle.callId,
        content: [
          ...(result.output !== '' || !result.images?.length ? [{ type: 'text', text: result.output }] : []),
          ...(result.images ?? []).map(attachment => ({ type: 'image', attachment })),
        ],
        source: { kind: 'tool', callId: handle.callId },
        ...(result.isError ? { isError: true } : {}),
      },
      ...(result.isError
        ? { error: { name: 'ExternalToolError', code: 'EXTERNAL_TOOL_FAILED', ...(error ? { reason: error } : {}) } }
        : {}),
      ...(result.meta === undefined ? {} : { meta: result.meta }),
    }, {
      surfaceOp: 'append',
      sourceEventSeqs: [handle.callSeq],
    })
    return true
  }
  const appendNativeRequestContext = (sessionId: string, context: CodingNsNativeRequestContext): boolean => {
    const session = appendableSession(store?.get(sessionId))
    if (session === null || sessionFormat(session) === 'unsupported' || context.provider.trim() === '' || context.model.trim() === '') return false
    try {
      // request/context 是 token-meter 的容量来源。相同路由重复追加会让
      // 投影先清空旧 pressure，再等待下一条 usage，ContextMeter 因而闪烁。
      // 保留已有容量并跳过等价事件，让用量更新直接落到同一个组件上。
      const previous = latestRequestContext(session)
      const contextKey = `${sessionId}\u0000${context.provider}\u0000${context.model}`
      // 该路由的稳定锚点：进程内确认的 Provider usage 优先，进程重启后从
      // 会话日志里该路由的首个 usage 恢复。Provider 容量会随服务端变化，
      // 路由内以首个 usage 为准；占位值、迟到值和 catalog 提示都不能改写它。
      const anchoredWindow = confirmedContextWindows.get(contextKey)
        ?? routeFirstUsageContextWindow(session, context.provider, context.model)
      if (previous !== null && previous.provider === context.provider && previous.model === context.model) {
        if (context.contextWindow === undefined) {
          // Registry 在一轮开始时只能提供适配器身份：恢复该路由自己的稳定
          // 容量，而不是继承上一条 request/context——相邻记录可能来自其他
          // Provider，容量口径不同（例如 DSH 主模型的通用 1M 占位值）。
          if (anchoredWindow !== undefined && previous.contextWindow !== anchoredWindow) {
            session.append('request/context', {
              provider: context.provider,
              model: context.model,
              contextWindow: anchoredWindow,
            })
          }
          return true
        }
        if (previous.contextWindow === context.contextWindow) {
          if (context.confirmed === true && context.source !== 'catalog') {
            if (anchoredWindow !== undefined && anchoredWindow !== context.contextWindow) {
              // 当前记录与输入一致但与已知锚点冲突：输入是占位或迟到值，
              // 把该路由的容量写回锚点，避免错误值固化。
              session.append('request/context', {
                provider: context.provider,
                model: context.model,
                contextWindow: anchoredWindow,
              })
              return true
            }
            confirmedContextWindows.set(contextKey, context.contextWindow)
          }
          return true
        }
        // 已经确认过的同一路由容量是会话级事实。迟到/全局 usage、新 step 的
        // 占位值以及过期的 catalog 提示都不能覆盖它；与事实一致的修正（例如
        // 占位值覆盖后 Provider usage 再次到达）则允许写回，让 ContextMeter
        // 无需等待下一轮就能恢复正确分母。
        if (anchoredWindow !== undefined && context.contextWindow !== anchoredWindow) {
          if (previous.contextWindow !== anchoredWindow) {
            session.append('request/context', {
              provider: context.provider,
              model: context.model,
              contextWindow: anchoredWindow,
            })
          }
          return true
        }
        if (context.confirmed !== true) return true
        session.append('request/context', {
          provider: context.provider,
          model: context.model,
          contextWindow: context.contextWindow,
        })
        if (context.source !== 'catalog') confirmedContextWindows.set(contextKey, context.contextWindow)
        return true
      }
      // 跨路由时只恢复该路由自己的稳定容量；没有锚点时写入无容量事件，
      // 让 Provider usage 建立第一手容量，而不是借用其他 Provider 的分母。
      const contextWindow = anchoredWindow ?? context.contextWindow
      session.append('request/context', {
        provider: context.provider,
        model: context.model,
        ...(contextWindow === undefined ? {} : { contextWindow }),
      })
      if (context.confirmed === true && context.source !== 'catalog'
        && context.contextWindow !== undefined && context.contextWindow === contextWindow) {
        confirmedContextWindows.set(contextKey, context.contextWindow)
      }
      return true
    } catch {
      return false
    }
  }
  const appendNativeUsageSample = (sessionId: string, usage: CodingNsNativeUsageSample): boolean => {
    const session = appendableSession(store?.get(sessionId))
    const position = session === null ? null : activeStep(session)
    if (session === null || sessionFormat(session) === 'unsupported' || position === null) return false
    try {
      const previousContext = latestRequestContext(session)
      // 进程内已确认的容量优先纠正迟到样本。会话历史里的首个 usage 只适合
      // 在新回合开始前恢复 request/context，不能再反过来改写当前 Provider
      // 刚报告的容量；否则旧会话的 1M 会永久覆盖 OpenCode 当前的 256K。
      const contextKey = previousContext === null
        ? undefined
        : `${sessionId}\u0000${previousContext.provider}\u0000${previousContext.model}`
      const confirmedWindow = contextKey === undefined ? undefined : confirmedContextWindows.get(contextKey)
      const normalizedUsage = confirmedWindow !== undefined
        && usage.contextWindow !== undefined
        && usage.contextWindow !== confirmedWindow
        ? {
            ...usage,
            contextWindow: confirmedWindow,
            ...(usage.contextTokens === undefined ? {} : {
              contextUsageRatio: Number(Math.min(1, usage.contextTokens / confirmedWindow).toFixed(6)),
            }),
          }
        : usage
      if (contextKey !== undefined && usage.contextWindow !== undefined && confirmedWindow === undefined) {
        // Provider usage 是该回合第一手事实。先把旧 request/context 改成当前窗口，
        // 再落 usage，避免旧历史分母继续显示或参与后续压缩判断。
        confirmedContextWindows.set(contextKey, usage.contextWindow)
        if (previousContext?.contextWindow !== usage.contextWindow) {
          session.append('request/context', {
            provider: previousContext!.provider,
            model: previousContext!.model,
            contextWindow: usage.contextWindow,
          })
        }
      }
      session.append('assistant/attempt', {
        turn: position.turn,
        step: position.step,
        stream: [{
          type: 'chunk',
          time: Date.now(),
          chunk: {
            type: 'usage',
            ...(normalizedUsage.codexPerformance === undefined ? {} : { codingnsCodexPerformance: normalizedUsage.codexPerformance }),
            ...(normalizedUsage.requestPerformance === undefined ? {} : { codingnsRequestPerformance: normalizedUsage.requestPerformance }),
            ...(normalizedUsage.contextObservation === undefined ? {} : { codingnsContextObservation: normalizedUsage.contextObservation }),
            usage: compactUsage(normalizedUsage),
          },
        }],
      })
      return true
    } catch {
      return false
    }
  }
  const registerNativeImageReference = (sessionId: string, attachment: CodingNsNativeImageAttachmentRef): boolean => {
    const session = appendableSession(store?.get(sessionId))
    const position = session === null ? null : activeStep(session)
    if (session === null || sessionFormat(session) === 'unsupported' || position === null) return false
    try {
      // DSH authorizes image reads only after finding the ref in a Session event.
      // The streamed assistant message is not durable until its step settles.
      session.append('assistant/attempt', {
        turn: position.turn,
        step: position.step,
        stream: [{
          type: 'chunk',
          time: Date.now(),
          chunk: {
            type: 'block-end',
            index: 0,
            block: { type: 'image', attachment },
          },
        }],
      })
      return true
    } catch {
      return false
    }
  }
  const appendNativeCompactionEvent = (sessionId: string, event: CodingNsNativeCompactionEvent): boolean => {
    const session = appendableSession(store?.get(sessionId))
    if (session === null || sessionFormat(session) === 'unsupported') return false
    try {
      if (event.phase === 'start') {
        const existing = compactionStates.get(sessionId)
        if (existing !== undefined) {
          const turn = activeTurn(session)
          // 同一 turn 内重复的 start 属于同一次压缩的迟到通知，保持幂等。
          if (existing.turn === turn) return event.compactionId === undefined || event.compactionId === existing.compactionId
          // 旧事务属于已经关闭的 turn：DSH 只允许在 owner turn 打开期间写
          // compaction/end，历史日志无法在这里补救。丢弃它的状态，让当前压缩
          // 建立新事务，避免后续 summary/end 继续挂到错误的 turn 上。
          compactionStates.delete(sessionId)
        }
        const compactionId = event.compactionId?.trim() || `codingns-compaction-${randomUUID()}`
        const turn = activeTurn(session)
        const start = session.append('compaction/start', {
          compactionId,
          turn,
          ...(event.sourceCommandId === undefined ? {} : { sourceCommandId: event.sourceCommandId }),
        })
        compactionStates.set(sessionId, {
          compactionId,
          turn,
          startSeq: eventSeq(start),
          sourceCommandId: event.sourceCommandId,
          range: compactionSurfaceRange(session, turn),
          summaryAppended: false,
        })
        return true
      }
      const state = compactionStates.get(sessionId)
      if (state === undefined) return false
      if (event.compactionId !== undefined && event.compactionId !== state.compactionId) return false
      if ((event.phase === 'summary' || event.phase === 'end' && event.summary !== undefined && !event.error) && !state.summaryAppended) {
        const range = state.range
        if (range !== null && matchesCompactionSpan(session.surface?.nodes, range)) {
          const shadowedTokenCount = safeCount(event.shadowedTokenCount)
          const summary = boundCompactionSummary(event.summary, shadowedTokenCount)
          const summaryEvent = session.append('compaction/summary', {
            compactionId: state.compactionId,
            ...(state.sourceCommandId === undefined ? {} : { sourceCommandId: state.sourceCommandId }),
            summary: [{ type: 'text', text: summary }],
            shadowedRange: { start: range.start, end: range.end },
            shadowedSeqs: range.seqs,
            shadowedTokenCount,
            provider: event.provider?.trim() || 'codingns-external',
            model: event.model?.trim() || 'external-agent',
          })
          // DSH 前端的 compaction 节点由紧随 summary 的 checkpoint 替换事件生成。
          // v4 的检查点必须携带同一次 compaction/start 的 compactionId，v3 继续
          // 使用该版本 dsh-compaction 识别的 plugin 标记。
          session.append('user/message', {
            id: `codingns-compaction-${state.compactionId}`,
            role: 'user',
            content: [{ type: 'text', text: summary }],
            source: usesProducerOwnedSource(session)
              ? { kind: 'compact-checkpoint', compactionId: state.compactionId,
                  ...(state.sourceCommandId === undefined ? {} : { sourceCommandId: state.sourceCommandId }) }
              : { kind: 'plugin', plugin: 'compact' },
          }, {
            surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
            sourceEventSeqs: [state.startSeq, eventSeq(summaryEvent), ...range.seqs].filter((seq): seq is number => seq !== null),
          })
          state.summaryAppended = true
        }
        // summary 相位到此结束；end 相位还必须继续写 compaction/end 关闭事务，
        // 否则携带摘要的 end 会让日志残留未闭合 compaction，历史加载时报
        // "turn/end crosses an open compaction"。
        if (event.phase === 'summary') return true
      }
      if (event.phase === 'end') {
        session.append('compaction/end', {
          compactionId: state.compactionId,
          turn: state.turn,
          ...(state.sourceCommandId === undefined ? {} : { sourceCommandId: state.sourceCommandId }),
          ...(event.error?.trim() ? { error: event.error.trim().slice(0, 512) } : !state.summaryAppended ? { error: 'Provider 未返回可投影的压缩摘要。' } : {}),
        })
        compactionStates.delete(sessionId)
      }
      return true
    } catch {
      // 原生服务缺失或版本不支持 compaction 事件时，不能阻断 Provider 回合。
      return false
    }
  }
  const injectNativeNextStep = (sessionId: string, summary = 'The external tool has finished. Continue the current task.', purpose?: 'subagent-settlement'): boolean => {
    const agent = nativeAgent(ctx, sessionId)
    if (agent === null || typeof (agent as { inject?: unknown }).inject !== 'function') {
      // 子代理会话一旦注入失败，DSH 不会发起第二次 llm/stream，子会话就停在当前
      // step 上并以失败结算；这里必须留下可诊断痕迹，否则外部表现只是
      // 「子代理 failed before it finished」，无法区分是能力缺失还是准入被拒。
      debugWarn('codingns4dsh: 无法注入 next-step，子会话将无法继续', {
        sessionId,
        agentFound: agent !== null,
      })
      return false
    }
    // DSH 原生 steer 会把真实用户消息放进同一个 next-step 收件箱。此时再
    // 注入一条插件提示会把两条消息一起交给外部适配器；若提示排在最后，
    // 适配器会误把内部提示当成当前 prompt，用户 steer 就永远到不了 Provider。
    // 这里在同一个同步临界区内检查并复用已有输入，避免“先检查、后注入”之间
    // 被另一个同步调用插入的竞态，也保持 DSH Agent 对收件箱的唯一所有权。
    if (hasPendingNativeNextStep(agent)) return true
    injectedStepSequence += 1
    const boundedSummary = summary.trim().slice(0, 120) || 'The external tool has finished. Continue the current task.'
    const producerOwned = usesProducerOwnedSource(appendableSession(store?.get(sessionId)))
    try {
      if (on !== undefined) pendingStepTransitions.add(sessionId)
      ;(agent as { inject(message: unknown): void }).inject({
        id: `codingns-external-step-${purpose === undefined ? '' : `${purpose}-`}${injectedStepSequence}-${randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text: boundedSummary }],
        source: producerOwned
          ? { kind: 'model-selection', form: 'notice', summary: boundedSummary }
          : { kind: 'plugin', plugin: 'codingns4dsh', form: 'notice', summary: boundedSummary },
      })
      return true
    } catch (error) {
      pendingStepTransitions.delete(sessionId)
      // v4 会话拒绝 `kind: 'plugin'` 来源（"format v4 message requires a
      // producer-owned source kind"）时会走到这里。记录来源形态与真实异常，
      // 才能判断是会话 generation 判定错误还是消息本身不合法。
      debugWarn('codingns4dsh: next-step 注入被拒绝，子会话将无法继续', {
        sessionId,
        producerOwned,
        sessionFormat: sessionFormat(appendableSession(store?.get(sessionId))),
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }
  const canInjectNativeNextStep = (sessionId: string): boolean => {
    const agent = nativeAgent(ctx, sessionId)
    return agent !== null && typeof (agent as { inject?: unknown }).inject === 'function'
  }
  const injectNativeMessage = (sessionId: string, message: string): boolean => {
    const agent = nativeAgent(ctx, sessionId)
    const text = message.trim()
    if (agent === null || text === '') return false
    injectedStepSequence += 1
    const boundedMessage = text.slice(0, 256 * 1024)
    const producerOwned = usesProducerOwnedSource(appendableSession(store?.get(sessionId)))
    const report = {
      id: `codingns-subagent-report-${injectedStepSequence}-${randomUUID()}`,
      role: 'user' as const,
      content: [{ type: 'text' as const, text: boundedMessage }],
      source: producerOwned
        ? { kind: 'model-selection' as const, form: 'subagent-report', summary: boundedMessage.slice(0, 120) }
        : { kind: 'plugin' as const, plugin: 'codingns4dsh', form: 'subagent-report', summary: boundedMessage.slice(0, 120) },
    }
    const native = agent as {
      readonly status?: unknown
      steer?: (message: unknown) => void
      followup?: (message: unknown) => void
      inject?: (message: unknown) => void
    }
    // 报告是父会话真正要处理的输入，必须进入可唤醒的原生 inbox。旧实现
    // 一律调用 inject()，并在 next-step 已有消息时直接返回 false；并行子代理
    // 几乎必然会触发这个条件，于是只有第一个报告能送达。对齐 DSH 原生
    // subagent settlement 语义：运行中的父会话 steer，空闲父会话 followup，
    // 仅在旧宿主没有这两个 API 时退回不可唤醒的 inject。
    const hasPendingStep = hasPendingNativeNextStep(agent)
    const deliver = native.status === 'idle' && !hasPendingStep
      ? native.followup ?? native.steer ?? native.inject
      : native.steer ?? native.followup ?? native.inject
    if (typeof deliver !== 'function') return false
    try {
      if (on !== undefined) pendingStepTransitions.add(sessionId)
      deliver.call(agent, report)
      return true
    } catch (error) {
      pendingStepTransitions.delete(sessionId)
      debugWarn('codingns4dsh: 子代理报告回传被拒绝', {
        sessionId,
        producerOwned,
        sessionFormat: sessionFormat(appendableSession(store?.get(sessionId))),
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  return {
    get available() {
      return store !== undefined || controller !== undefined || currentWorkspaceController() !== undefined
    },
    supportsEvents: on !== undefined,
    store,
    get controller() {
      const current: unknown = ctx.get('sessionController')
      const resolved = isSessionController(current) ? current : controller
      const modelCatalog = resolveHostModelCatalogReader(ctx, resolved)
      if (resolved === undefined) {
        return modelCatalog === undefined ? undefined : { modelCatalog }
      }
      if (typeof resolved.modelCatalog === 'function' || modelCatalog === undefined) return resolved
      return new Proxy(resolved, {
        get(target, property) {
          if (property === 'modelCatalog') return modelCatalog
          const value: unknown = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
    ...(workspaceController === undefined ? {} : { workspaceController }),
    get(sessionId) {
      return store?.get(sessionId)
    },
    modelSelection(sessionId) {
      return readNativeModelSelection(ctx, controller, sessionId, store?.get(sessionId))
    },
    formatVersion(sessionId) {
      return sessionFormat(appendableSession(store?.get(sessionId)))
    },
    list() {
      try { return store?.list() ?? [] } catch { return [] }
    },
    async listRemote(signal) {
      if (controller?.list !== undefined) {
        try { return (await controller.list({}, signal)).items } catch { return [] }
      }
      return this.list()
    },
    ensure: createSessionActivator(store, activationController),
    async flush(sessionId) {
      const session = store?.get(sessionId)
      if (session === undefined || store?.flush === undefined) return
      await store.flush(session)
    },
    appendToolCall(sessionId, call) {
      return appendNativeToolCall(sessionId, call)
    },
    appendToolResult(handle, result) {
      return appendNativeToolResult(handle, result)
    },
    appendRequestContext(sessionId, context) {
      return appendNativeRequestContext(sessionId, context)
    },
    appendUsageSample(sessionId, usage) {
      return appendNativeUsageSample(sessionId, usage)
    },
    registerImageReference(sessionId, attachment) {
      return registerNativeImageReference(sessionId, attachment)
    },
    appendCompactionEvent(sessionId, event) {
      return appendNativeCompactionEvent(sessionId, event)
    },
    activeTurn(sessionId) {
      const session = appendableSession(store?.get(sessionId))
      return session === null || sessionFormat(session) === 'unsupported' ? null : activeTurn(session)
    },
    appendPlan(sessionId, items, expectedTurn) {
      const session = appendableSession(store?.get(sessionId))
      if (session === null || sessionFormat(session) === 'unsupported') return false
      try {
        const turn = activeTurn(session)
        if (turn === null || (expectedTurn !== undefined && turn !== expectedTurn)) return false
        const snapshotKey = planSnapshotKey(items)
        if (latestTodoPlanKey(session) === snapshotKey) return true
        session.append('todo/write', { todos: items })
        return true
      } catch (error) {
        debugWarn('codingns4dsh: DSH 待办事件写入失败', { sessionId, error })
        return false
      }
    },
    runMaintenance<T>(sessionId: string, job: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const agent = nativeAgent(ctx, sessionId)
      if (!isRecord(agent) || typeof agent.runMaintenance !== 'function') throw new Error('CODINGNS_NATIVE_MAINTENANCE_UNAVAILABLE')
      return agent.runMaintenance(job)
    },
    canInjectNextStep(sessionId) {
      return canInjectNativeNextStep(sessionId)
    },
    injectNextStep(sessionId, summary, purpose) {
      return injectNativeNextStep(sessionId, summary, purpose)
    },
    injectMessage(sessionId, message) {
      return injectNativeMessage(sessionId, message)
    },
    enqueueExternalTurn(turn) {
      const agent = nativeAgent(ctx, turn.sessionId) as { followup?: (message: unknown) => void } | null
      if (typeof agent?.followup !== 'function') return false
      try {
        agent.followup(externalTurnMessage(turn))
        return true
      } catch { return false }
    },
    appendExternalToolEvent(sessionId, externalTool) {
      try {
        // 兼容旧调用方；声明 assistant 工具生命周期，但绝不伪造 assistant/attempt 结算。
        const key = `${sessionId}:${externalTool.callId}`
        if (externalTool.phase === 'start') {
          if (externalHandles.has(key)) return true
          const handle = appendNativeToolCall(sessionId, {
            callId: externalTool.callId,
            name: externalTool.name,
            arguments: externalTool.arguments,
            ...(externalTool.adapterId === undefined ? {} : { adapterId: externalTool.adapterId }),
          })
          if (handle === null) return false
          externalHandles.set(key, handle)
          return true
        }
        const handle = externalHandles.get(key)
        if (handle === undefined) return false
        if (externalTool.status === 'running') return true
        const result = appendNativeToolResult(handle, {
          output: externalTool.output ?? externalTool.error ?? '',
          isError: externalTool.status === 'failed',
          ...(externalTool.error ? { error: externalTool.error } : {}),
        })
        if (result) externalHandles.delete(key)
        return result
      } catch {
        return false
      }
    },
    supportsInteractiveApproval(sessionId) {
      return supportsInteractiveSessionApproval(ctx, sessionId)
    },
    async requestApproval(sessionId, request) {
      const outcome = await requestApproval(sessionId, request)
      return outcome === 'allowed-for-session' ? 'allowed-once' : outcome
    },
    requestCreateWorkflowApproval(sessionId, request, choice) {
      return requestApproval(sessionId, request, choice)
    },
    async askQuestions(sessionId, request) {
      const agent = nativeAgent(ctx, sessionId)
      const userQuestions = nativeUserQuestions(ctx)
      if (agent === null || userQuestions === null) return null
      try {
        const answer = await userQuestions.ask({
          agent,
          questions: request.questions,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
        if (!isQuestionAnswer(answer)) return null
        return { requestId: request.requestId, answers: answer.answers }
      } catch {
        return null
      }
    },
    async admitImageArtifact(artifact) {
      if (attachments === undefined) return null
      const admitPromptContent = attachments.admitPromptContent
      if (typeof admitPromptContent !== 'function') return null
      try {
        const image = await readCodingNsImageArtifact(artifact)
        const admitted = readNativeAttachments(await admitPromptContent.call(attachments, [{
          type: 'image',
          mediaType: image.mediaType,
          data: Buffer.from(image.data).toString('base64'),
          ...(image.name === undefined ? {} : { name: image.name }),
        }]))
        const block = admitted.find((value) => value.type === 'image')
        if (block === undefined) return null
        const ref = block.attachment
        const width = ref.width
        const height = ref.height
        if (!isImageMediaType(ref.mediaType) || typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1
          || typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1) return null
        return {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width,
          height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        }
      } catch (error) {
        debugWarn('codingns4dsh: 外部 Agent 图片产物未能登记为 DSH 附件', {
          path: artifact.path,
          error: error instanceof Error ? error.message : String(error),
        })
        return null
      }
    },
    async archive(sessionId) {
      const current = currentWorkspaceController()
      if (sessionId.trim() === '' || current?.archiveSession === undefined) return false
      await current.archiveSession({ sessionId })
      return true
    },
    async unarchive(sessionId) {
      const current = currentWorkspaceController()
      if (sessionId.trim() === '' || current?.unarchiveSession === undefined) return false
      await current.unarchiveSession({ sessionId })
      return true
    },
    subscribe(handlers) {
      const disposers: Array<() => unknown> = []
      if (on !== undefined && handlers.onEvent !== undefined) {
        disposers.push(on('session/event', (session: unknown, event: unknown) => {
          if (isNativeStepStart(event)) {
            for (const sessionId of pendingStepTransitions) {
              if (store?.get(sessionId) === session) pendingStepTransitions.delete(sessionId)
            }
          }
          handlers.onEvent?.(session, event)
        }))
      }
      if (on !== undefined && handlers.onFlush !== undefined) {
        disposers.push(on('session/flush', (session: unknown) => handlers.onFlush?.(session)))
      }
      return () => { for (const dispose of disposers) dispose() }
    },
  }
}

interface AppendableSession {
  /** DSH Session 的持久化头；版本不属于事件日志。 */
  readonly header?: unknown
  snapshotEvents(): readonly unknown[]
  append(type: string, data: unknown, options?: unknown): unknown
  readonly surface?: { readonly nodes?: readonly number[] }
  eventAt?(seq: number): unknown
}

interface NativeCompactionState {
  readonly compactionId: string
  readonly turn: number | null
  readonly startSeq: number | null
  readonly sourceCommandId: string | undefined
  readonly range: CompactionSurfaceRange | null
  summaryAppended: boolean
}

interface RequestContextSnapshot {
  readonly provider: string
  readonly model: string
  readonly contextWindow?: number
}

interface NativeAgentRegistry {
  get(sessionId: string): unknown
}

interface NativeApprovalService {
  request(request: Record<string, unknown>): Promise<unknown>
  effectivePolicy?(session: unknown): unknown
}

interface NativeUserQuestionService {
  ask(request: Record<string, unknown>): Promise<unknown>
}

async function askCreateWorkflowApproval(questions: NativeUserQuestionService, agent: unknown,
  reason: string | undefined, signal: AbortSignal | undefined): Promise<CreateWorkflowApprovalOutcome | undefined> {
  const id = ZCODE_WORKFLOW_APPROVAL_QUESTION_ID
  const approve = '允许一次'
  const always = '本会话内始终允许'
  const reject = '拒绝'
  try {
    const response = await questions.ask({
      agent, ...(signal === undefined ? {} : { signal }),
      questions: [{
        id, question: '允许 ZCode 创建工作流？', detail: reason || 'ZCode 请求创建工作流',
        options: [{ label: approve }, { label: always, description: '当前 ZCode 会话后续创建工作流时不再确认' }, { label: reject }],
        intent: { kind: 'approval', approve, reject, always },
      }],
    })
    if (signal?.aborted) return 'cancelled'
    if (!isQuestionAnswer(response) || response.answers.length !== 1) return 'cancelled'
    const [answer] = response.answers
    if (answer?.id !== id || answer.custom || answer.selected.length !== 1) return 'cancelled'
    if (answer.selected[0] === always) return 'allowed-for-session'
    if (answer.selected[0] === approve) return 'allowed-once'
    return answer.selected[0] === reject ? 'rejected' : 'cancelled'
  } catch (error) {
    if (signal?.aborted) return 'cancelled'
    // These errors occur before a question can be answered. Older hosts retain their one-time panel.
    const code = isRecord(error) ? error.code : undefined
    if (code === 'NO_PROVIDER' || code === 'BAD_INTENT' || code === 'DELEGATED_CALLER') return undefined
    return 'unavailable'
  }
}

function appendableSession(value: unknown): AppendableSession | null {
  if (!isRecord(value)) return null
  if (typeof value.snapshotEvents !== 'function' || typeof value.append !== 'function') return null
  return value as unknown as AppendableSession
}

/**
 * Session V4 的 header 可能直接暴露 version，也可能包在 data 中；旧测试夹具
 * 没有 header 时返回 unknown，继续保持 0.1.x 的兼容行为。对未来 generation
 * 直接停止插件写入，避免把 V4 envelope 当作未知事件追加后破坏 projection。
 */
function sessionFormat(session: AppendableSession | null): CodingNsNativeSessionFormat {
  if (session === null) return 'unknown'
  // DSH 原生 Session 把 generation 放在 header，snapshotEvents() 只返回事件。
  // 先读 header，避免真实 v4 会话因首条事件通常是 permission/preset 而降级到
  // 运行时版本推断，进而把已被 v4 禁止的 plugin source 写入会话。
  const header = isRecord(session.header) ? session.header : undefined
  const headerVersion = header === undefined ? null : finiteInteger(header.version)
  if (headerVersion !== null) return normalizeSessionFormatVersion(headerVersion)
  let events: readonly unknown[]
  try { events = session.snapshotEvents() } catch { return 'unknown' }
  const eventHeader = events[0]
  if (!isRecord(eventHeader)) return 'unknown'
  const data = isRecord(eventHeader.data) ? eventHeader.data : undefined
  const version = finiteInteger(eventHeader.version) ?? (data === undefined ? null : finiteInteger(data.version))
  if (version === null) return 'unknown'
  return normalizeSessionFormatVersion(version)
}

function normalizeSessionFormatVersion(version: number): CodingNsNativeSessionFormat {
  if (version === 3 || version === 4) return version
  return version > 4 ? 'unsupported' : 'unknown'
}

function isNativeStepStart(value: unknown): boolean {
  return isRecord(value) && value.type === 'step/start'
}

function latestRequestContext(session: AppendableSession): RequestContextSnapshot | null {
  let events: readonly unknown[]
  try { events = session.snapshotEvents() } catch { return null }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = events[index]
    const event: Record<string, unknown> | null = isRecord(candidate) ? candidate : null
    if (event?.type !== 'request/context') continue
    const data = isRecord(event.data) ? event.data : null
    if (typeof data?.provider !== 'string' || typeof data.model !== 'string') return null
    return {
      provider: data.provider,
      model: data.model,
      ...(typeof data.contextWindow === 'number' && Number.isFinite(data.contextWindow) && data.contextWindow > 0
        ? { contextWindow: data.contextWindow }
        : {}),
    }
  }
  return null
}

/**
 * 按路由统计首个 usage 的上下文容量：同时依次穿越 request/context 与
 * assistant/attempt，把每条 usage 归属到最近一次声明的路由。窗口在会话内
 * 恒定，首个 usage 是该路由最可信的第一手事实；后续被占位值污染或 Provider
 * 服务端变化产生的不同值都不能视为“新事实”。
 */
function routeFirstUsageContextWindow(session: AppendableSession, provider: string, model: string): number | undefined {
  let events: readonly unknown[]
  try { events = session.snapshotEvents() } catch { return undefined }
  let matchesRoute = false
  for (const candidate of events) {
    const event = isRecord(candidate) ? candidate : null
    if (event?.type === 'request/context') {
      const data = isRecord(event.data) ? event.data : null
      matchesRoute = data?.provider === provider && data.model === model
      continue
    }
    if (event?.type !== 'assistant/attempt' || !matchesRoute) continue
    const data = isRecord(event.data) ? event.data : null
    const stream = Array.isArray(data?.stream) ? data.stream : []
    for (const entry of stream) {
      const chunk = isRecord(entry) && isRecord(entry.chunk) ? entry.chunk : null
      const usage = isRecord(chunk?.usage) ? chunk.usage : null
      const window = usage?.contextWindow
      if (typeof window === 'number' && Number.isFinite(window) && window > 0) return window
    }
  }
  return undefined
}

function activeStep(session: AppendableSession): { turn: number; step: number } | null {
  let events: readonly unknown[]
  try { events = session.snapshotEvents() } catch { return null }
  const closed = new Set<string>()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = events[index]
    const event: Record<string, unknown> | null = isRecord(candidate) ? candidate : null
    const data = isRecord(event?.data) ? event.data : null
    const turn = finiteInteger(data?.turn)
    const step = finiteInteger(data?.step)
    if (turn === null || step === null) continue
    const key = `${turn}:${step}`
    if (event?.type === 'step/end') closed.add(key)
    if (event?.type === 'step/start' && !closed.has(key)) return { turn, step }
  }
  return null
}

function eventSeq(value: unknown): number | null {
  return isRecord(value) ? finiteInteger(value.seq) : null
}

interface CompactionSurfaceRange {
  readonly start: number
  readonly end: number
  readonly seqs: readonly number[]
}

function activeTurn(session: AppendableSession): number | null {
  for (const event of [...session.snapshotEvents()].reverse()) {
    if (!isRecord(event)) continue
    if (event.type === 'turn/end') return null
    if (event.type === 'turn/start') return isRecord(event.data) ? finiteInteger(event.data.turn) : null
  }
  return null
}

function planSnapshotKey(items: readonly CodingNsAgentPlanItem[]): string {
  return JSON.stringify(items.map(item => [item.content, item.status]))
}

function latestTodoPlanKey(session: AppendableSession): string | null {
  let events: readonly unknown[]
  try { events = session.snapshotEvents() } catch { return null }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = isRecord(events[index]) ? events[index] as Record<string, unknown> : null
    if (event?.type !== 'todo/write') continue
    const data = isRecord(event.data) ? event.data : null
    if (!Array.isArray(data?.todos)) return null
    const normalized: CodingNsAgentPlanItem[] = []
    for (const row of data.todos) {
      if (!isRecord(row) || typeof row.content !== 'string' || (row.status !== 'pending' && row.status !== 'in_progress' && row.status !== 'completed')) {
        return null
      }
      normalized.push({ content: row.content, status: row.status })
    }
    return planSnapshotKey(normalized)
  }
  return null
}

function compactionSurfaceRange(session: AppendableSession, turn: number | null): CompactionSurfaceRange | null {
  try {
    const nodes = session.surface?.nodes
    if (nodes === undefined || nodes.length === 0) return null
    const events = session.snapshotEvents()
    let usable = nodes.filter((seq) => {
      const event = session.eventAt?.(seq) ?? events[seq]
      return !(isRecord(event) && event.type === 'system/message')
    })
    // 当前回合刚追加的 user/message 不是历史压缩对象，保留它避免把用户本轮
    // 输入一并替换；旧 assistant/tool 节点仍可作为压缩范围。
    const last = usable.at(-1)
    const lastEvent = last === undefined ? undefined : session.eventAt?.(last) ?? events[last]
    const turnStart = turn === null ? undefined : [...events].reverse().find(candidate =>
      isRecord(candidate) && candidate.type === 'turn/start' && isRecord(candidate.data) && candidate.data.turn === turn)
    if (last !== undefined && isRecord(lastEvent) && lastEvent.type === 'user/message'
      && isRecord(turnStart) && typeof turnStart.seq === 'number' && last > turnStart.seq) usable = usable.slice(0, -1)
    if (usable.length === 0) return null
    const range = { start: usable[0]!, end: usable.at(-1)!, seqs: usable }
    return matchesCompactionSpan(nodes, range) ? range : null
  } catch {
    return null
  }
}

function matchesCompactionSpan(nodes: readonly number[] | undefined, range: CompactionSurfaceRange): boolean {
  if (nodes === undefined) return false
  const start = nodes.indexOf(range.start)
  const end = nodes.indexOf(range.end)
  return start >= 0 && end - start + 1 === range.seqs.length
    && range.seqs.every((seq, index) => nodes[start + index] === seq)
}

/**
 * 检查点正文。
 *
 * 外部 Agent 的压缩事件通常不带摘要正文（Codex 0.158 起只发 item 生命周期），
 * 以前一律退回一句「已压缩较早的上下文。」，看不出压掉了多少。既然同一条事件
 * 已经带着真实的被替换 token 数，就把规模写进检查点；没有可信规模时才用最简
 * 说法，避免把 0 当成事实。
 */
function boundCompactionSummary(summary: string | undefined, shadowedTokenCount: number | undefined): string {
  const text = summary?.trim()
  if (text) return text
  const tokens = safeCount(shadowedTokenCount)
  return tokens > 0
    ? `已压缩较早的上下文（约 ${formatCompactedTokens(tokens)} tokens）。`
    : '已压缩较早的上下文。'
}

function formatCompactedTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

function safeCount(value: number | undefined): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function finiteInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function compactUsage(usage: CodingNsNativeUsageSample): Record<string, number> {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    ...(usage.uncachedInputTokens === undefined ? {} : { uncachedInputTokens: usage.uncachedInputTokens }),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
    ...(usage.cacheHitRate === undefined ? {} : { cacheHitRate: usage.cacheHitRate }),
    ...(usage.providerCredits === undefined ? {} : { providerCredits: usage.providerCredits }),
    ...(usage.contextWindow === undefined ? {} : { contextWindow: usage.contextWindow }),
    ...(usage.contextTokens === undefined ? {} : { contextTokens: usage.contextTokens }),
    ...(usage.contextUsageRatio === undefined ? {} : { contextUsageRatio: usage.contextUsageRatio }),
  }
}

function isSessionStore(value: unknown): value is CodingNsNativeSessionStore {
  return isRecord(value) && typeof value.get === 'function' && typeof value.list === 'function'
}

function isSessionController(value: unknown): value is CodingNsNativeSessionController {
  return isRecord(value) && (typeof value.create === 'function' || typeof value.list === 'function')
}

function isWorkspaceController(value: unknown): value is CodingNsNativeWorkspaceController {
  return isRecord(value) && (typeof value.archiveSession === 'function' || typeof value.unarchiveSession === 'function')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isImageMediaType(value: unknown): value is CodingNsNativeImageAttachmentRef['mediaType'] {
  return value === 'image/png' || value === 'image/jpeg' || value === 'image/webp' || value === 'image/gif'
}

function isModernDshVersion(value: string | undefined): boolean {
  if (value === undefined) return false
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(value.trim())
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return major > 0 || minor > 1 || minor === 1 && patch >= 7
}

function readNativeModelSelection(
  ctx: Context,
  controller: CodingNsNativeSessionController | undefined,
  sessionId: string,
  session: unknown,
): CodingNsNativeModelSelection | undefined {
  // DSH v4 keeps the effective selection on the live Agent. It is deliberately
  // not copied onto Session, so inspecting Session.modelSelection cannot work.
  const agent = nativeAgent(ctx, sessionId)
  if (isRecord(agent) && typeof agent.id === 'string') {
    try {
      const current = readNativeSessionModelSelection(controller, agent as { readonly id: string })
      const selection = normalizeNativeModelSelection(current)
      if (selection !== undefined) return selection
    } catch { /* Optional live-Agent selection is unavailable on older DSH hosts. */ }
  }

  // Once a request has started, the Session request header is a durable
  // fallback even when the Agent has already been disposed or is cold.
  const requestHeader = isRecord(session) ? session.requestHeader : undefined
  if (typeof requestHeader === 'function') {
    try {
      const header = requestHeader.call(session)
      const selection = normalizeNativeModelSelection(isRecord(header) ? header.config : undefined)
      if (selection !== undefined) return selection
    } catch { /* A closed or incompatible Session must not block subscription RPC. */ }
  }
  return undefined
}

function normalizeNativeModelSelection(value: unknown): CodingNsNativeModelSelection | undefined {
  if (!isRecord(value) || typeof value.provider !== 'string' || value.provider.trim() === ''
    || typeof value.model !== 'string' || value.model.trim() === '') return undefined
  return {
    provider: value.provider.trim(),
    model: value.model.trim(),
    ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim() !== ''
      ? { reasoningEffort: value.reasoningEffort.trim() }
      : {}),
  }
}

function nativeAgent(ctx: Context, sessionId: string): unknown | null {
  const value: unknown = ctx.get('agents')
  if (!isRecord(value) || typeof value.get !== 'function') return null
  try { return (value as unknown as NativeAgentRegistry).get(sessionId) ?? null } catch { return null }
}

/** 读取 Agent 当前的 next-step 收件箱；失败时按没有待处理输入降级。 */
function hasPendingNativeNextStep(agent: unknown): boolean {
  if (!isRecord(agent)) return false
  try {
    const inbox = agent.inbox
    return isRecord(inbox) && Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0
  } catch {
    return false
  }
}

function nativeApproval(ctx: Context): NativeApprovalService | null {
  const value: unknown = ctx.get('approval')
  return isRecord(value) && typeof value.request === 'function' ? value as unknown as NativeApprovalService : null
}

function nativeUserQuestions(ctx: Context): NativeUserQuestionService | null {
  const value: unknown = ctx.get('userQuestions')
  return isRecord(value) && typeof value.ask === 'function' ? value as unknown as NativeUserQuestionService : null
}

function isApprovalOutcome(value: unknown): value is Exclude<CodingNsNativeApprovalOutcome, 'policy-rejected'> {
  return value === 'allowed-once' || value === 'rejected' || value === 'cancelled' || value === 'unavailable'
}

function isQuestionAnswer(value: unknown): value is Omit<CodingNsAgentQuestionResponse, 'requestId'> {
  if (!isRecord(value) || !Array.isArray(value.answers)) return false
  return value.answers.every((answer) => isRecord(answer)
    && typeof answer.id === 'string'
    && Array.isArray(answer.selected)
    && answer.selected.every((item) => typeof item === 'string')
    && (answer.custom === undefined || typeof answer.custom === 'string'))
}
