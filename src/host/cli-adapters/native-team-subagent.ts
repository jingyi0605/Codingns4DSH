import { getAdapterRegistry } from './registry-holder.js'
import { supportsFlatSubagentActivation } from '../../dsh-capabilities/host/subagent-activation-adapter.js'
import type { DshSubagentStartService } from '../../dsh-capabilities/host/subagent-activation-adapter.js'
export { hasNativeSubagentStart, startNativeSubagent, type NativeSubagentStart, type NativeSubagentStartSpec } from '../../dsh-capabilities/host/subagent-activation-adapter.js'
import { DELEGATION_TARGET_IDS } from '../../shared/delegation-targets.js'
import { toCliProviderId } from '../../shared/cli-provider-route.js'
import { deriveChildNativeApprovalMode } from '../../shared/native-approval-modes.js'
import type { SessionRoleSnapshot } from '../../shared/contracts/agent-role.js'
import type { CodingNsHostServices } from '../features/types.js'
import { resolveEffectiveSessionPermission } from './session-permission.js'

/** 委派目标在 DSH 原生 Subagent Provider 中使用的稳定标识（包含 `antigravity` 等外部驱动及内置 `dsh`）。 */
export const EXTERNAL_SUBAGENT_IDS = DELEGATION_TARGET_IDS

export function isExternalSubagentId(value: unknown): value is typeof EXTERNAL_SUBAGENT_IDS[number] {
  return typeof value === 'string' && EXTERNAL_SUBAGENT_IDS.includes(value as typeof EXTERNAL_SUBAGENT_IDS[number])
}

/**
 * Models can be provider-specific and therefore cannot be allowlisted here.
 * This conservative shape check is only used to turn an accidentally supplied
 * model into a useful routing error or a compatibility path; adapter IDs
 * always take precedence.
 */
export function looksLikeModelId(value: string): boolean {
  return value.includes('/') || /\d/u.test(value) || /^(?:auto|gpt|claude|gemini|deepseek|glm|qwen|kimi|sonnet|opus|haiku|o\d)/iu.test(value)
}

export function externalTeamProvider(adapterId: string): string {
  // DSH 原生的进程内 spawn 后端默认注册名就是 `spawn`。`dsh` 目标直接复用
  // 这个 Provider，不能注册一个 `codingns-external-dsh` 的空壳，否则会把
  // 子会话错误地路由到外部 CLI 桥接层。
  if (adapterId === 'dsh') return 'spawn'
  return `codingns-external-${adapterId}`
}

const EXTERNAL_PROVIDER_PREFIX = 'codingns-external-'

/** 从 DSH Subagent Provider 名称反解外部适配器 ID；非本插件注册的返回 undefined。 */
export function parseExternalTeamProvider(provider: unknown): string | undefined {
  if (typeof provider !== 'string' || !provider.startsWith(EXTERNAL_PROVIDER_PREFIX)) return undefined
  const adapterId = provider.slice(EXTERNAL_PROVIDER_PREFIX.length)
  return adapterId !== 'dsh' && isExternalSubagentId(adapterId) ? adapterId : undefined
}

interface NativeParent {
  readonly id: string
  readonly session?: { readonly header?: { readonly id?: string } }
}

interface SubagentStartInfo {
  readonly id?: string
  readonly provider?: string
  readonly parentSessionId?: string
  readonly local?: boolean
}

export interface NativeSubagentService extends DshSubagentStartService {
  getProvider?(name: string): unknown
  registerProvider(provider: {
    readonly name: string
    readonly capabilities: Record<string, boolean>
    readonly inheritsParentContext: boolean
    /** DSH >=0.3.0-alpha.1 通过该声明启用本地可续子会话，不再调用 prepareContinuable。 */
    readonly continuable: true
    start(request: unknown): never
    /** 兼容 DSH 0.2.x（<=0.2.3-alpha.4）；0.3.0 起由 subagent/start 生命周期完成绑定。 */
    prepareContinuable(request: { readonly sessionId: string; readonly parent: NativeParent; readonly signal: AbortSignal }): Promise<Record<string, never>>
  }): unknown
  /** DSH 0.2 可续子会话的后续消息入口；sender 必须是精确的父 Agent。 */
  sendMessage?(sender: unknown, targetId: string, content: readonly { readonly type: 'text'; readonly text: string }[], options?: { readonly signal?: AbortSignal }): Promise<string> | string
}

interface PendingSelection {
  readonly modelId?: string
  readonly effortId?: string
  readonly serviceTierId?: string
  readonly teamId?: string
  readonly roleSlug?: string
  readonly roleSnapshot?: SessionRoleSnapshot
}
const pendingSelections = new Map<string, PendingSelection>()
const registeredServices = new WeakMap<object, () => void>()

function selectionKey(parentId: string, adapterId: string): string {
  return `${parentId}\u0000${adapterId}`
}

/** DSH Agent 工具不是并发安全的，同一父会话同一 Provider 只允许一个预留。 */
export async function withTeamSubagentSelection<T>(parentId: string, adapterId: string, modelId: string | undefined, action: () => Promise<T>): Promise<T> {
  const key = selectionKey(parentId, adapterId)
  if (pendingSelections.has(key)) throw new Error('同一 Agent 的子代理创建正在进行中')
  pendingSelections.set(key, modelId === undefined ? {} : { modelId })
  try { return await action() } finally { pendingSelections.delete(key) }
}

const creationChains = new Map<string, Promise<unknown>>()

/**
 * 创建阶段的排队版本：保留“同一父会话同一 Provider 一次只创建一条”的并发约束，
 * 但把并行批次排成队列而不是直接拒绝。桥接拦截外部 CLI 的并行子代理时使用。
 */
export function enqueueTeamSubagentSelection<T>(parentId: string, adapterId: string, modelId: string | undefined, action: () => Promise<T>, options: Omit<PendingSelection, 'modelId'> = {}): Promise<T> {
  const key = selectionKey(parentId, adapterId)
  const run = async (): Promise<T> => {
    if (pendingSelections.has(key)) throw new Error('同一 Agent 的子代理创建正在进行中')
    pendingSelections.set(key, { ...options, ...(modelId === undefined ? {} : { modelId }) })
    try { return await action() } finally { pendingSelections.delete(key) }
  }
  const previous = creationChains.get(key) ?? Promise.resolve()
  const next = previous.then(run, run)
  const settled = next.then(() => undefined, () => undefined)
  creationChains.set(key, settled)
  void settled.then(() => {
    if (creationChains.get(key) === settled) creationChains.delete(key)
  })
  return next
}

function bindExternalSubagentSession(input: {
  readonly adapterId: string
  readonly childSessionId: string
  readonly parentId: string
  readonly parentSession?: { readonly header?: { readonly id?: string } } | undefined
  readonly dshContext?: CodingNsHostServices['dshContext'] | undefined
}): boolean {
  const registry = getAdapterRegistry()
  if (registry === undefined) return false
  // DSH Agent 的 `id` 与会话头 id 在某些宿主实现中不是同一个值；派发
  // 选择键使用会话 id，Provider 准备阶段优先读 Agent id。两者都查，避免
  // 用户明确选择的模型在创建子会话时静默退回适配器默认模型。
  const headerParentId = input.parentSession?.header?.id?.trim()
  const selected = pendingSelections.get(selectionKey(input.parentId, input.adapterId))
    ?? (headerParentId === undefined || headerParentId === ''
      ? undefined
      : pendingSelections.get(selectionKey(headerParentId, input.adapterId)))
  const parentSessionId = headerParentId || input.parentId
  const parentPermission = resolveEffectiveSessionPermission(input.dshContext, registry, parentSessionId, input.parentSession)
  const inheritedApprovalMode = deriveChildNativeApprovalMode(input.adapterId, parentPermission)
  registry.setSession(input.childSessionId, {
    adapterId: input.adapterId,
    parentSessionId,
    origin: 'subagent',
    ...(inheritedApprovalMode === undefined ? {} : { nativeApprovalMode: inheritedApprovalMode }),
    ...(selected?.modelId === undefined ? {} : { modelId: selected.modelId }),
    ...(selected?.teamId && input.adapterId === 'mcode' ? { effortId: 'default' } : selected?.effortId === undefined ? {} : { effortId: selected.effortId }),
    ...(selected?.serviceTierId === undefined ? {} : { serviceTierId: selected.serviceTierId }),
    ...(selected?.teamId === undefined ? {} : { teamId: selected.teamId, teamMemberId: input.childSessionId }),
    ...(selected?.roleSlug === undefined ? {} : { roleSlug: selected.roleSlug }),
    ...(selected?.roleSnapshot === undefined ? {} : { roleSnapshot: selected.roleSnapshot }),
  }, { rememberPreference: false, inheritSelection: false })
  return true
}

function readParentSession(
  dshContext: CodingNsHostServices['dshContext'],
  parentSessionId: string,
): { readonly header?: { readonly id?: string } } | undefined {
  if (dshContext === undefined || typeof dshContext.get !== 'function') return undefined
  const sessions = dshContext.get('sessions') as { get?(id: string): { readonly header?: { readonly id?: string } } | undefined } | undefined
  const fromSessions = typeof sessions?.get === 'function' ? sessions.get(parentSessionId) : undefined
  if (fromSessions !== undefined) return fromSessions
  const agents = dshContext.get('agents') as { get?(id: string): { readonly session?: { readonly header?: { readonly id?: string } } } | undefined } | undefined
  return typeof agents?.get === 'function' ? agents.get(parentSessionId)?.session : undefined
}

/** 在 Subagent scope 注册外部 Provider；返回值用于 Host 停用时释放注册。 */
export function registerNativeTeamSubagentProviders(
  service: NativeSubagentService,
  options: { readonly dshContext?: CodingNsHostServices['dshContext'] } = {},
): () => void {
  if ((typeof service !== 'object' && typeof service !== 'function')) return () => undefined
  const existing = registeredServices.get(service)
  if (existing !== undefined) return existing
  const disposers: (() => void)[] = []
  const dshContext = options.dshContext as (CodingNsHostServices['dshContext'] & {
    on?(name: string, listener: (info: SubagentStartInfo) => void, options?: { readonly global?: boolean }): () => void
  }) | undefined
  // DSH >=0.3.0-alpha.1 移除 prepareContinuable()，改为在子代理 Agent 创建后、首条消息入队前
  // 同步触发 `subagent/start`。在这里幂等补齐会话绑定，保证外部 CLI 子会话在首轮即走对应驱动。
  if (typeof dshContext?.on === 'function') {
    const stopStart = dshContext.on('subagent/start', (info) => {
      if (info?.local === false || typeof info?.id !== 'string' || info.id.trim() === '') return
      const adapterId = parseExternalTeamProvider(info.provider)
      if (adapterId === undefined) return
      const registry = getAdapterRegistry()
      if (registry === undefined) return
      const parentId = typeof info.parentSessionId === 'string' && info.parentSessionId.trim() !== '' ? info.parentSessionId.trim() : ''
      if (parentId === '') return
      const bound = registry.getSession(info.id).adapterId !== adapterId && bindExternalSubagentSession({
        adapterId,
        childSessionId: info.id,
        parentId,
        parentSession: readParentSession(options.dshContext, parentId),
        dshContext: options.dshContext,
      })
      // RC.2 在 agent/pre-step 前就读取 model.current()。agent/created 又早于
      // subagent/start，必须在首条消息入队前同步更新子 Agent，冷恢复也一样。
      const agents = dshContext.get?.('agents') as {
        get?(id: string): { model?: {
          current?(): { provider?: string; model?: string; reasoningEffort?: string } | undefined
          select?(selection: { provider: string; model: string }): void
        } } | undefined
      } | undefined
      const owner = agents?.get?.(info.id)?.model
      if (typeof owner?.select === 'function') {
        const provider = toCliProviderId(adapterId)
        const model = registry.getSession(info.id).modelId?.trim() || 'provider-default'
        const current = owner.current?.()
        if (current?.provider !== provider || current.model !== model || current.reasoningEffort !== undefined) {
          owner.select({ provider, model })
        }
      }
      if (bound) void registry.flushSessionBindings().catch(() => undefined)
    }, { global: true })
    if (typeof stopStart === 'function') disposers.push(stopStart)
  }
  for (const adapterId of EXTERNAL_SUBAGENT_IDS) {
    // `spawn` 是 DSH 自身安装的 Provider，由 DSH 负责注册和释放。这里仅
    // 注册外部 CLI 的虚拟 Provider，避免重复注册 `dsh` 目标。
    if (adapterId === 'dsh') continue
    const result = service.registerProvider({
      name: externalTeamProvider(adapterId),
      // Unknown false capability flags are ignored by older providers.
      capabilities: { agentOptions: supportsFlatSubagentActivation(service), agentPreset: false, outputSchema: false, depthLimit: true, toolFilter: false, persona: false },
      // DSH >=0.3.0 中 `inheritsParentContext: true` 会把父会话历史直接分叉为子会话 seed；
      // 外部 CLI 子代理要求干净上下文，沙箱与审批策略由 DSH `captureDelegatedPolicyOverrides`
      // 及本插件的 `deriveChildNativeApprovalMode` 独立继承。
      inheritsParentContext: false,
      continuable: true,
      start() { throw new Error('外部 Agent Team 提供方只支持可续聊子代理') },
      async prepareContinuable(request) {
        // DSH 可能把缺省的 signal 原样转发（undefined），这里保持容错。
        request.signal?.throwIfAborted()
        const registry = getAdapterRegistry()
        if (registry === undefined) throw new Error('外部 Agent 适配器尚未就绪')
        const adapter = (await registry.catalogForUse([adapterId])).find((item) => item.id === adapterId)
        request.signal?.throwIfAborted()
        if (adapter === undefined || !adapter.installed || !adapter.enabled) throw new Error(`${adapterId} 未安装或未启用`)
        bindExternalSubagentSession({
          adapterId,
          childSessionId: request.sessionId,
          parentId: request.parent.id,
          parentSession: request.parent.session,
          dshContext: options.dshContext,
        })
        await registry.flushSessionBindings()
        return {}
      },
    })
    if (typeof result === 'function') disposers.push(result as () => void)
    else if (typeof result === 'object' && result !== null && typeof (result as { dispose?: unknown }).dispose === 'function') {
      disposers.push(() => { (result as { dispose(): void }).dispose() })
    }
  }
  const dispose = (): void => {
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* 清理继续执行 */ }
    }
    registeredServices.delete(service)
  }
  registeredServices.set(service, dispose)
  return dispose
}
