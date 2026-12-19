import { toCliProviderId } from '../../shared/cli-provider-route.js'
import { isUnattendedFullAccessPermission } from '../../shared/native-approval-modes.js'
import type {
  CodingNsAgentEvent,
  CodingNsAgentGoal,
  CodingNsAgentPlanItem,
  CodingNsAgentQuestion,
  CodingNsAgentQuestionResponse,
  CodingNsAgentPermissionResponse,
  CodingNsCliPermissionState,
} from '../../shared/contracts/cli-adapter.js'
import type { CodingNsNativeApprovalOutcome, CodingNsNativeImageAttachmentRef, CodingNsNativeSessionBridge, CodingNsNativeUsageSample } from '../native-session-bridge.js'
import { CodingNsDshToolHistoryProjector } from './dsh-tool-history.js'
import {
  CodingNsAgentEventNormalizer,
  type CodingNsNormalizedAgentEvent,
} from './stream-normalizer.js'
import type { CodingNsDshExternalToolMarker } from './dsh-tool-history.js'
import { SESSION_TRANSLATION_SEGMENT_LIMIT, type SessionTranslationService } from '../features/session-translation-service.js'
import type { SessionTranslationRecord } from '../../shared/contracts/session-translation.js'
import { readSessionTranslationDiagnostics, readSessionTranslationMetrics } from '../../shared/contracts/session-translation.js'
import { translationFailure } from '../features/session-translation-runtime.js'

export interface CodingNsDshMessageProjectorOptions {
  readonly adapterId: string
  readonly sessionId: string
  readonly modelId?: string
  readonly permission?: CodingNsCliPermissionState
  /** Read the session's live effective permission so a mid-turn upgrade to full access applies to subsequent approval requests. */
  readonly resolveLivePermission?: () => CodingNsCliPermissionState | undefined
  readonly nativeSessions?: CodingNsNativeSessionBridge
  readonly onGoal?: (goal: CodingNsAgentGoal | null, providerSessionId: string) => void
  readonly signal?: AbortSignal
  readonly respondPermission?: (response: CodingNsAgentPermissionResponse) => Promise<void> | void
  readonly respondQuestion?: (response: CodingNsAgentQuestionResponse) => Promise<void> | void
  /** 输出翻译只作用于 reasoning/text，工具、命令和路径永远走原文。 */
  readonly translation?: SessionTranslationService
  /** 会话模型选择器中的“翻译对话”状态；缺省按未开启处理。 */
  readonly translationEnabled?: boolean
  /** Warm structured question translations before the native question UI is opened. */
  readonly prefetchQuestionTranslation?: (questions: readonly CodingNsAgentQuestion[]) => void
}

/** DSH `llm/stream` 接受的最小结构；具体协议只允许在本文件构造。 */
export type CodingNsDshStreamChunk = Readonly<Record<string, unknown>>

/**
 * 把驱动的 Provider 口径 usage 映射成 DSH `TokenUsage` 的互斥桶口径。
 *
 * DSH 约定 `inputTokens` 只含未缓存输入，计费输入 = inputTokens + 缓存读写，而
 * 驱动层已经用 `usageChunk` 按各 Provider 的字段语义折算出 `uncachedInputTokens`
 * （Codex、Command Code 的 inputTokens 含缓存命中，Anthropic 风格的 input 不含）。
 * 这里必须以该字段为准；直接把驱动事件里的 `inputTokens` 当成未缓存输入写进 DSH，
 * 会让 token-meter 把缓存读取重复计入分母：缓存命中率被腰斩，上下文占用翻倍。
 */
function toDshTokenUsage(event: Extract<CodingNsAgentEvent, { type: 'usage' }>, useContextFallback = false): {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly totalTokens?: number
} {
  // 没有缓存分桶时 `inputTokens` 本身就是全部输入，也就是未缓存输入。
  const providerInputTokens = event.uncachedInputTokens ?? event.inputTokens
  // Qoder 当前把 input/output token 桶返回为 0，但同时提供真实的上下文占用。
  // DSH token-meter 只读取标准 inputTokens 桶，因此仅在非 surface 样本中用
  // contextTokens 建立占用分子；正式 assistant usage 仍保留 Provider 原值。
  const inputTokens = useContextFallback
    && providerInputTokens === 0
    && event.outputTokens === 0
    && event.cacheReadTokens === undefined
    && event.cacheWriteTokens === undefined
    && event.contextTokens !== undefined
    ? event.contextTokens
    : providerInputTokens
  return {
    inputTokens: Math.max(0, inputTokens),
    outputTokens: event.outputTokens,
    ...(event.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.cacheReadTokens }),
    ...(event.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.cacheWriteTokens }),
    ...(event.totalTokens === undefined ? {} : { totalTokens: event.totalTokens }),
  }
}

/**
 * 所有外部 Agent 共用的 DSH 消息投影器。
 *
 * 驱动只产生 CodingNsAgentEvent。本类统一完成快照去重、通道索引、工具历史、
 * 原生权限/问题交互、usage 和终态映射，调用方不再按 Provider 或消息类型分支。
 */
export class CodingNsDshMessageProjector {
  private readonly normalizer = new CodingNsAgentEventNormalizer()
  private readonly toolHistory: CodingNsDshToolHistoryProjector
  private reasoningIndex: number | undefined = 0
  private textIndex: number | undefined = 1
  private nextBlockIndex = 2
  private reasoningText = ''
  private textText = ''
  /** Decide buffering once per block so settings changes cannot split its deltas. */
  private readonly translatedBlocks = new Set<number>()
  private finished = false
  /** 只要收到正文、工具、usage 或交互事件，就说明 Provider 确实产出了结果。 */
  private receivedProviderEvent = false
  private ownerTurn: number | undefined
  private lastPlanKey: string | undefined

  constructor(private readonly options: CodingNsDshMessageProjectorOptions) {
    this.ownerTurn = options.nativeSessions?.activeTurn?.(options.sessionId) ?? undefined
    this.toolHistory = new CodingNsDshToolHistoryProjector(
      options.nativeSessions,
      options.sessionId,
      options.adapterId,
      options.signal,
      items => this.writePlan(items),
    )
  }

  private writePlan(items: readonly CodingNsAgentPlanItem[]): void {
    if (this.finished || this.options.signal?.aborted) return
    const key = JSON.stringify(items.map(item => [item.content, item.status]))
    if (key === this.lastPlanKey) return
    if (this.ownerTurn === undefined) {
      this.ownerTurn = this.options.nativeSessions?.activeTurn?.(this.options.sessionId) ?? undefined
    }
    const appended = this.options.nativeSessions?.appendPlan?.(this.options.sessionId, items, this.ownerTurn)
    if (appended === true) this.lastPlanKey = key
  }

  get isFinished(): boolean {
    return this.finished
  }

  async push(event: CodingNsAgentEvent): Promise<readonly CodingNsDshStreamChunk[]> {
    if (this.finished) return []
    if (event.type === 'usage-observation') {
      this.recordUsageSample(event)
      return []
    }
    if (event.type !== 'session-binding' && event.type !== 'finish') {
      this.receivedProviderEvent = true
    }
    if (event.type === 'usage') this.recordUsageSample(event)
    const projected: CodingNsDshStreamChunk[] = []
    for (const normalized of this.normalizer.push(event)) {
      projected.push(...await this.project(normalized))
      if (this.finished) break
    }
    return projected
  }

  /** Provider 未发送 finish 时补齐 usage 和正常终态。 */
  async complete(reason: 'stop' | 'cancel' = 'stop'): Promise<readonly CodingNsDshStreamChunk[]> {
    if (this.finished) return []
    if (reason === 'stop' && !this.receivedProviderEvent) {
      return this.fail('CODINGNS_PROVIDER_EMPTY_RESPONSE: Provider 未返回任何有效事件。')
    }
    const projected = await this.flushUsage()
    projected.push(...await this.project({ type: 'finish', reason }))
    return projected
  }

  /** 把执行异常也交给同一投影层，确保错误正文和终态结构一致。 */
  async fail(message: string, cancelled = false): Promise<readonly CodingNsDshStreamChunk[]> {
    if (this.finished) return []
    const projected = await this.flushUsage()
    const reason = cancelled ? 'cancel' : 'error'
    if (!cancelled) {
      projected.push(...await this.project({ type: 'text-delta', text: formatExecutionFailure(this.options.adapterId, message) }))
    }
    projected.push(...await this.project({ type: 'finish', reason }, message))
    return projected
  }

  private async flushUsage(): Promise<CodingNsDshStreamChunk[]> {
    const projected: CodingNsDshStreamChunk[] = []
    for (const event of this.normalizer.flush()) projected.push(...await this.project(event))
    return projected
  }

  /** Provider 的 usage 到达时立即给 token-meter 一个非 surface 采样点。
   *
   * DSH 规范要求正式 usage 仍随 assistant/message 在 finish 前结算，因此这里不
   * 提前向 LLM 流发送第二个 usage，只写入 assistant/attempt 供上下文计量投影使用。
   */
  private recordUsageSample(event: Extract<CodingNsAgentEvent, { type: 'usage' | 'usage-observation' }>): void {
    const billing = event.type === 'usage' ? event : undefined
    // assistant/attempt 同样是 DSH 会话记录，usage 必须按 DSH 的互斥桶口径落盘。
    const usage: CodingNsNativeUsageSample = {
      ...(billing?.codexPerformance === undefined ? {} : { codexPerformance: billing.codexPerformance }),
      ...(event.requestPerformance === undefined ? {} : { requestPerformance: event.requestPerformance }),
      ...(event.type !== 'usage-observation' ? {} : { contextObservation: {
        ...(event.contextModelId === undefined ? {} : { contextModelId: event.contextModelId }),
        ...(event.contextWindow === undefined ? {} : { contextWindow: event.contextWindow }),
        ...(event.contextTokens === undefined ? {} : { contextTokens: event.contextTokens }),
      } }),
      ...(billing === undefined ? { inputTokens: 0, outputTokens: 0 }
        : toDshTokenUsage(billing, this.options.adapterId === 'qoder' || this.options.adapterId === 'qoder-cn')),
      ...(billing?.cacheHitRate === undefined ? {} : { cacheHitRate: billing.cacheHitRate }),
      ...(billing?.providerCredits === undefined ? {} : { providerCredits: billing.providerCredits }),
      ...(event.contextWindow === undefined ? {} : { contextWindow: event.contextWindow }),
      ...(event.contextTokens === undefined ? {} : { contextTokens: event.contextTokens }),
      ...(event.contextUsageRatio === undefined ? {} : { contextUsageRatio: event.contextUsageRatio }),
    }
    if (event.contextWindow !== undefined) {
      this.options.nativeSessions?.appendRequestContext?.(this.options.sessionId, {
        provider: toCliProviderId(this.options.adapterId),
        model: event.contextModelId ?? this.options.modelId ?? this.options.adapterId,
        contextWindow: event.contextWindow,
        confirmed: true,
      })
    }
    this.options.nativeSessions?.appendUsageSample?.(this.options.sessionId, usage)
  }

  private async project(
    event: CodingNsNormalizedAgentEvent,
    failureMessage?: string,
  ): Promise<readonly CodingNsDshStreamChunk[]> {
    switch (event.type) {
      case 'reasoning-delta':
        if (event.text === '') return []
        return this.appendDelta('reasoning', event.text)
      case 'text-delta':
        // OpenCode 在思考或工具边界前后可能发送一个只含空白的正文增量。
        // 这类增量没有可见内容，却会被 DSH 当成独立 text block 持久化，
        // 最终在会话里渲染成异常空白行。只有当前正文块还没有可见文本时
        // 才丢弃它；正文已经开始后仍保留空格和换行，避免破坏正常排版。
        // 过滤限定在 OpenCode，其他 Provider 的首字符空格仍按原协议传递。
        if (event.text === '' || this.options.adapterId === 'opencode' && isStandaloneWhitespace(event.text) && this.textText === '') return []
        return this.appendDelta('text', event.text)
      case 'message-boundary':
        if (event.discardPrevious && event.channel === 'text' && this.textIndex !== undefined && this.textText !== '') {
          const index = this.textIndex
          this.textIndex = undefined
          this.textText = ''
          return this.translatedBlocks.delete(index) ? [] : [{ type: 'block-end', index, block: { type: 'text', text: '' } }]
        }
        return this.closeMessageBlock(event.channel)
      case 'step-boundary':
        // step 边界由 DSH 原生 turn/step 事件表达，不再伪造 Markdown 文本。
        // 伪造的空文本会被 Chat 渲染成额外的空白块，导致相邻 step 间距异常。
        return []
      case 'tool-event': {
        const images: CodingNsNativeImageAttachmentRef[] = []
        for (const image of event.outputImages ?? []) {
          const attachment = await this.options.nativeSessions?.admitImageArtifact?.(image)
          if (attachment === null || attachment === undefined) continue
          this.options.nativeSessions?.registerImageReference?.(this.options.sessionId, attachment)
          images.push(attachment)
        }
        return this.externalToolChunk(this.toolHistory.observe(event, images))
      }
      case 'image-artifact':
        return this.externalImageChunk(event)
      case 'permission-request':
        return this.requestPermission(event)
      case 'question-request':
        await this.requestQuestions(event)
        return []
      case 'usage':
        return [{ type: 'usage', usage: toDshTokenUsage(event) }]
      case 'session-binding':
        return []
      case 'goal-update':
        if (!this.finished && !this.options.signal?.aborted) this.options.onGoal?.(event.goal, event.providerSessionId)
        return []
      case 'plan-update':
        this.writePlan(event.items)
        return []
      case 'context-compaction':
        this.options.nativeSessions?.appendCompactionEvent?.(this.options.sessionId, {
          ...event,
          provider: event.provider ?? this.options.adapterId,
          model: event.model ?? this.options.modelId ?? this.options.adapterId,
        })
        return []
      case 'finish':
        const closed = [
          ...(await this.closeMessageBlock('reasoning')),
          ...(await this.closeMessageBlock('text')),
        ]
        this.finished = true
        const actualFailure = failureMessage ?? event.failure?.message
        this.toolHistory.finalize(event.reason, actualFailure)
        closed.push({ type: 'finish', reason: toDshFinishReason(event.reason, actualFailure, event.failure?.code) })
        return closed
      default:
        return assertNeverNormalizedEvent(event)
    }
  }

  private appendDelta(channel: 'reasoning' | 'text', text: string): readonly CodingNsDshStreamChunk[] {
    const opened = channel === 'reasoning' ? this.reasoningText === '' : this.textText === ''
    const index = this.openBlock(channel)
    if (channel === 'reasoning') this.reasoningText += text
    else this.textText += text
    const delta = { type: `${channel}-delta`, index, text }
    if (opened && this.options.translation?.shouldTranslate(this.options.adapterId, channel === 'reasoning' ? 'reasoning' : 'assistant', this.options.translationEnabled) === true) {
      this.translatedBlocks.add(index)
    }
    if (this.translatedBlocks.has(index)) return []
    return opened ? [{ type: 'block-start', index, blockType: channel }, delta] : [delta]
  }

  private openBlock(channel: 'reasoning' | 'text'): number {
    const current = channel === 'reasoning' ? this.reasoningIndex : this.textIndex
    if (current !== undefined) return current
    const index = this.nextBlockIndex
    this.nextBlockIndex += 1
    if (channel === 'reasoning') this.reasoningIndex = index
    else this.textIndex = index
    return index
  }

  private async closeMessageBlock(channel: 'reasoning' | 'text'): Promise<readonly CodingNsDshStreamChunk[]> {
    if (channel === 'reasoning') {
      if (this.reasoningText === '') return []
      const index = this.reasoningIndex
      if (index === undefined) return []
      const original = this.reasoningText
      this.reasoningText = ''
      this.reasoningIndex = undefined
      if (!this.translatedBlocks.delete(index)) {
        return [{ type: 'block-end', index, block: { type: 'reasoning', text: original } }]
      }
      return this.translatedBlock('reasoning', index, original)
    }
    if (this.textText === '') return []
    const index = this.textIndex
    if (index === undefined) return []
    const original = this.textText
    this.textText = ''
    this.textIndex = undefined
    if (!this.translatedBlocks.delete(index)) {
      return [{ type: 'block-end', index, block: { type: 'text', text: original } }]
    }
    return this.translatedBlock('text', index, original)
  }

  private async translatedBlock(channel: 'reasoning' | 'text', index: number, original: string): Promise<readonly CodingNsDshStreamChunk[]> {
    if (original.length > SESSION_TRANSLATION_SEGMENT_LIMIT && this.options.translation?.translateOutputBatches !== undefined) {
      try {
        const batched = await this.options.translation.translateOutputBatches(
          this.options.adapterId,
          channel === 'reasoning' ? 'reasoning' : 'assistant',
          original,
          this.options.signal,
          this.options.translationEnabled,
        )
        if (batched !== null && batched.batches.length > 1) {
          const record = {
            original: batched.record.original,
            translated: batched.record.translated,
            ...(batched.record.sourceLanguage === undefined ? {} : { sourceLanguage: batched.record.sourceLanguage }),
            targetLanguage: batched.record.targetLanguage,
            outputKind: channel === 'reasoning' ? 'reasoning' as const : 'assistant' as const,
            bilingual: batched.record.bilingual,
            ...(batched.record.alreadyTargetLanguage === true ? { alreadyTargetLanguage: true } : {}),
            ...(batched.record.model === undefined ? {} : { model: batched.record.model }),
            ...readSessionTranslationDiagnostics(batched.record),
            ...readSessionTranslationMetrics(batched.record),
            ...(batched.record.failed === true ? { failed: true } : {}),
          }
          return [
            { type: 'block-start', index, blockType: channel },
            ...batched.batches.map(batch => ({ type: `${channel}-delta`, index, text: batch.translated })),
            { type: 'block-end', index, block: { type: channel, text: original, codingnsTranslation: record }, codingnsTranslation: record },
          ]
        }
        if (batched !== null) return this.translatedRecordBlock(channel, index, original, batched.record)
      } catch (error) {
        return this.failedTranslationBlock(channel, index, original, error)
      }
    }

    let translation: SessionTranslationRecord | null | undefined
    try {
      translation = await this.options.translation?.translateOutput(this.options.adapterId, channel === 'reasoning' ? 'reasoning' : 'assistant', original, this.options.signal, this.options.translationEnabled)
    } catch (error) {
      return this.failedTranslationBlock(channel, index, original, error)
    }
    return this.translatedRecordBlock(channel, index, original, translation)
  }

  private translatedRecordBlock(
    channel: 'reasoning' | 'text',
    index: number,
    original: string,
    translation: SessionTranslationRecord | null | undefined,
  ): readonly CodingNsDshStreamChunk[] {
    const record = translation === null || translation === undefined ? undefined : {
      original: translation.original,
      translated: translation.translated,
      ...(translation.sourceLanguage === undefined ? {} : { sourceLanguage: translation.sourceLanguage }),
      targetLanguage: translation.targetLanguage,
      outputKind: channel === 'reasoning' ? 'reasoning' as const : 'assistant' as const,
      bilingual: translation.bilingual,
      ...(translation.alreadyTargetLanguage === true ? { alreadyTargetLanguage: true } : {}),
      ...(translation.model === undefined ? {} : { model: translation.model }),
      ...readSessionTranslationDiagnostics(translation),
      ...readSessionTranslationMetrics(translation),
      ...(translation.failed === true ? { failed: true } : {}),
    }
    // Keep the Provider original in DSH history. The client-side translation renderer
    // reads `codingnsTranslation.translated` for the visible localized text.
    return [
      { type: 'block-start', index, blockType: channel, ...(record === undefined ? {} : { codingnsTranslation: record }) },
      { type: `${channel}-delta`, index, text: original, ...(record === undefined ? {} : { codingnsTranslation: record }) },
      { type: 'block-end', index, block: { type: channel, text: original, ...(record === undefined ? {} : { codingnsTranslation: record }) }, ...(record === undefined ? {} : { codingnsTranslation: record }) },
    ]
  }

  private failedTranslationBlock(
    channel: 'reasoning' | 'text',
    index: number,
    original: string,
    error: unknown,
  ): readonly CodingNsDshStreamChunk[] {
    // Translation is a side channel; on failure preserve the Provider original and
    // finish the current block with a classified diagnostic.
    const failedRecord = {
      original,
      translated: original,
      targetLanguage: this.options.translation?.outputLanguage ?? 'zh',
      outputKind: channel === 'reasoning' ? 'reasoning' as const : 'assistant' as const,
      bilingual: false,
      failed: true,
      failure: translationFailure(error, this.options.signal),
    }
    return [
      { type: 'block-start', index, blockType: channel, codingnsTranslation: failedRecord },
      { type: `${channel}-delta`, index, text: original, codingnsTranslation: failedRecord },
      { type: 'block-end', index, block: { type: channel, text: original, codingnsTranslation: failedRecord }, codingnsTranslation: failedRecord },
    ]
  }

  private externalToolChunk(marker: CodingNsDshExternalToolMarker | null): readonly CodingNsDshStreamChunk[] {
    if (marker === null) return []
    const index = this.nextBlockIndex
    this.nextBlockIndex += 1
    return [
      { type: 'block-start', index, blockType: 'reasoning' },
      {
        type: 'reasoning-delta',
        index,
        // 空 delta 会被 DSH 的流式聚合器丢弃，空格能保留 live-chunk 但不会显示思考正文。
        text: ' ',
        codingnsExternalTool: marker,
      },
      { type: 'block-end', index, block: { type: 'reasoning', text: ' ' } },
    ]
  }

  /**
   * 图片必须先进入 DSH attachments，再作为原生 image block 结束；流里不携带
   * Provider 的绝对路径，也不让 Client 自己拼接 file:// 或任意文件 URL。
   */
  private async externalImageChunk(
    event: Extract<CodingNsAgentEvent, { type: 'image-artifact' }>,
  ): Promise<readonly CodingNsDshStreamChunk[]> {
    const attachment = await this.options.nativeSessions?.admitImageArtifact?.(event)
    if (attachment === null || attachment === undefined) return []
    this.options.nativeSessions?.registerImageReference?.(this.options.sessionId, attachment)
    const closed = [
      ...(await this.closeMessageBlock('reasoning')),
      ...(await this.closeMessageBlock('text')),
    ]
    const index = this.nextBlockIndex
    this.nextBlockIndex += 1
    return [...closed,
      { type: 'block-start', index, blockType: 'image' },
      { type: 'block-end', index, block: { type: 'image', attachment } },
    ]
  }

  private async requestPermission(event: Extract<CodingNsAgentEvent, { type: 'permission-request' }>): Promise<readonly CodingNsDshStreamChunk[]> {
    const responder = this.options.respondPermission
    if (responder === undefined) throw new Error('外部 Agent 发送了权限请求，但适配器没有权限回复接口')
    let detail = event.detail
    const planReview = event.kind === 'plan' || ['exitplanmode', 'exit_plan_mode'].includes(event.toolName?.toLowerCase() ?? '')
    const workflowApproval = this.options.adapterId === 'zcode' && event.toolName === 'CreateWorkflow'
      ? event.createWorkflowApproval : undefined
    if (!planReview && workflowApproval === undefined && isUnattendedFullAccessPermission(this.options.resolveLivePermission?.())) {
      await responder({ requestId: event.requestId, approved: true, allowForSession: true })
      return []
    }
    if (planReview && detail && this.options.translation?.shouldTranslate(this.options.adapterId, 'assistant', this.options.translationEnabled)) {
      try {
        const record = await this.options.translation.translateOutput(this.options.adapterId, 'assistant', detail, this.options.signal, this.options.translationEnabled)
        if (record !== null && !record.failed) detail = record.translated
      } catch { /* Keep the original plan when translation is unavailable. */ }
    }
    const request = {
      requestId: event.requestId,
      toolName: event.toolName ?? (event.kind || 'external-agent'),
      ...(event.callId ? { callId: event.callId } : {}),
      ...(detail ? { reason: detail } : {}),
      ...(this.options.permission?.nativeApprovalMode === 'full-access-confirm' ? { interactive: true as const } : {}),
      ...(this.options.signal === undefined ? {} : { signal: this.options.signal }),
    }
    const native = this.options.nativeSessions
    const outcome = await (workflowApproval !== undefined && native?.requestCreateWorkflowApproval !== undefined
      ? native.requestCreateWorkflowApproval(this.options.sessionId, request, workflowApproval)
      : native?.requestApproval?.(this.options.sessionId, request)) ?? 'unavailable'
    const allowForSession = outcome === 'allowed-for-session'
    const approved = allowForSession || outcome === 'allowed-once'
    const reason = allowForSession ? undefined : approvalReason(outcome, this.options.permission)
    await responder({ requestId: event.requestId, approved,
      ...(allowForSession ? { allowForSession: true } : {}), ...(reason === undefined ? {} : { reason }) })
    if (outcome === 'policy-rejected' && this.options.adapterId === 'antigravity') {
      return this.fail('DSH 已自动拒绝 agy 的工具请求。请在输入框旁选择 agy 模式后重试。', this.options.signal?.aborted)
    }
    return []
  }

  private async requestQuestions(event: Extract<CodingNsAgentEvent, { type: 'question-request' }>): Promise<void> {
    this.options.signal?.throwIfAborted()
    const responder = this.options.respondQuestion
    if (responder === undefined) throw new Error('外部 Agent 发送了问题请求，但适配器没有问题回复接口')
    try { this.options.prefetchQuestionTranslation?.(event.questions) } catch { /* Translation is a side channel. */ }
    // Provider 的 question.asked 往往先于工具结果抵达，且工具输入快照可能是空对象。
    // 先用原生问题事件补齐同一个 tool/call 的可审计输入，避免历史里只显示 `{}`。
    if (event.callId !== undefined) {
      this.toolHistory.observe({
        type: 'tool-event',
        toolName: 'question',
        callId: event.callId,
        input: JSON.stringify({ requestId: event.requestId, questions: event.questions }),
        status: 'running',
      })
    }
    const releaseRequest = async (): Promise<void> => {
      try { await responder({ requestId: event.requestId, answers: [] }) } catch { /* Provider 可能已经取消该请求 */ }
    }
    let response: CodingNsAgentQuestionResponse | null
    try {
      response = await this.options.nativeSessions?.askQuestions?.(this.options.sessionId, {
        requestId: event.requestId,
        questions: event.questions,
        ...(this.options.signal === undefined ? {} : { signal: this.options.signal }),
      }) ?? null
    } catch (error) {
      await releaseRequest()
      this.options.signal?.throwIfAborted()
      throw error
    }
    // 提问被取消（用户关闭问题卡 / 中止回合）时，Provider 仍挂在自己的
    // 反向请求上等待回包。必须先回一个“取消”形状的响应，再结束本次投影；
    // 否则 Provider 的 prompt 永远不返回，进程内会话被永久占住，后续回合
    // 会在 Provider 侧的“已有 prompt 在运行”检查处直接失败。
    // 这里区分两种 null：signal 已中止是取消，回包后可继续抛 AbortError；
    // 否则是原生问题组件不可用，仍需回包避免 Provider 悬空等待。
    if (response === null) {
      await releaseRequest()
      // A submitted answer can race with cancellation or adapter reload.
      this.options.signal?.throwIfAborted()
      throw new Error('DSH 原生问题组件不可用或问题已取消')
    }
    // A submitted answer can race with cancellation or adapter reload.
    this.options.signal?.throwIfAborted()
    await responder(response)
    if (event.callId !== undefined) {
      this.toolHistory.observe({
        type: 'tool-event',
        toolName: 'question',
        callId: event.callId,
        output: JSON.stringify({
          requestId: event.requestId,
          answers: response.answers,
          providerAnswers: response.answers.map((answer) => [
            ...answer.selected,
            ...(answer.custom?.trim() ? [answer.custom.trim()] : []),
          ]),
        }),
        outputMode: 'snapshot',
        status: 'completed',
      })
    }
  }
}

function assertNeverNormalizedEvent(value: never): never {
  throw new Error(`未支持的 DSH 事件类型: ${String((value as { readonly type?: unknown }).type ?? 'unknown')}`)
}

function toDshFinishReason(reason: 'stop' | 'cancel' | 'error', failureMessage?: string, failureCode?: string): Record<string, unknown> {
  if (reason === 'cancel') {
    return { kind: 'aborted', failure: { message: failureMessage ?? '外部 Agent 执行已取消', code: 'ABORTED' } }
  }
  if (reason === 'error') {
    return { kind: 'error', failure: { message: failureMessage ?? '外部 Agent 执行失败', code: failureCode ?? 'PROVIDER_ERROR' } }
  }
  return { kind: 'stop' }
}

function approvalReason(
  outcome: CodingNsNativeApprovalOutcome,
  permission?: CodingNsCliPermissionState,
): string | undefined {
  if (outcome === 'policy-rejected' || (outcome === 'rejected' && permission?.approvalPolicy === 'never')) {
    return '当前审批策略为 never，权限请求被策略自动拒绝，未弹出权限面板'
  }
  if (outcome === 'rejected') return '用户拒绝了权限请求'
  if (outcome === 'cancelled') return '权限请求已取消'
  if (outcome === 'unavailable') return 'DSH 原生权限组件不可用'
  return undefined
}

function formatExecutionFailure(adapterId: string, message: string): string {
  const content = `[${adapterId}] ${message}`
  const fence = '~'.repeat(Math.max(3, longestCharacterRun(content, '~') + 1))
  return `\n\n**外部 Agent 执行失败**\n\n${fence}text\n${content}\n${fence}\n`
}

function longestCharacterRun(value: string, character: string): number {
  let longest = 0
  let current = 0
  for (const item of value) {
    current = item === character ? current + 1 : 0
    longest = Math.max(longest, current)
  }
  return longest
}

function isStandaloneWhitespace(value: string): boolean {
  return value.length > 0 && value.trim() === ''
}
