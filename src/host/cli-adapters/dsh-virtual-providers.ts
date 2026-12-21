import type { CodingNsCliAdapterId } from '../../shared/contracts/cli-adapter.js'
import type { Context } from '@deepseek-ai/cordis'
import { fromCliProviderId, toCliProviderId } from '../../shared/cli-provider-route.js'
import { resolveNativeSessionTitleRequest } from '../../dsh-capabilities/host/session-title-adapter.js'

/**
 * DSH LLM 运行时的最小结构。
 *
 * 外部 CLI 仍然由 `llm/stream` 事件接管，这里只声明 DSH 在 prompt admission
 * 阶段需要的 Provider 和模型能力，避免业务层直接依赖 DSH 版本专属类型。
 */
interface DshVirtualLlmRuntime {
  registerAdapter(
    providers: string[],
    adapter: DshVirtualLlmAdapter,
  ): DshVirtualAdapterRegistration
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: { efforts: readonly { id: string }[] } }>
  stream?(options: Readonly<Record<string, unknown>>): AsyncIterable<unknown>
}

interface DshVirtualAdapterRegistration {
  (): void
  replace?(providers: string[]): void
}

interface DshVirtualLlmAdapter {
  providerInfo(provider: string): { readonly id: string; readonly name: string }
  /** DSH 0.2 在注册路由时会读取该策略；未声明时使用 DSH 默认策略。 */
  providerRetryPolicy(provider: string): undefined
  /** 外部 Agent 的图片计费由其自身用量事件提供，虚拟 Provider 不声明价格。 */
  imageRequestPricing(provider: string, model: string): undefined
  listModels(provider: string): Promise<readonly unknown[]>
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<DshVirtualModelInfo>
  prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    readonly model: DshVirtualModelInfo
    readonly stream: (options: unknown) => AsyncIterable<unknown>
  }>
  stream(options: unknown): AsyncIterable<unknown>
}

interface DshVirtualModelInfo {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly inputModalities: readonly ['text', 'image']
  /** DSH compaction refuses a model switch when the target route declares no context capacity. */
  readonly context: { readonly contextWindow: number }
}

/**
 * Capacity reported when neither Magpie nor the built-in tables know the model.
 *
 * The external CLI owns its own conversation and context compaction, so DSH never
 * sends it the native history. A deliberately large value keeps DSH from
 * summarizing the native history during a model switch because of a guess. It is
 * never written to a session as a confirmed context window.
 */
export const EXTERNAL_AGENT_FALLBACK_CONTEXT_WINDOW = 1_000_000

/** Returns a trusted context window for the exact adapter model, or undefined when unknown. */
export type ExternalContextWindowResolver = (
  adapterId: CodingNsCliAdapterId,
  modelId: string,
  signal?: AbortSignal,
) => Promise<number | undefined> | number | undefined

interface DshVirtualProviderRegistration {
  setProviders(providers: readonly CodingNsCliAdapterId[]): void
  dispose(): void
}

/**
 * 注册外部 CLI 的虚拟 DSH Provider。
 *
 * `resolveModel` 是这里唯一有业务含义的方法：外部 CLI 适配器支持文本和图片。
 * `stream` 理论上不会被调用，因为 Feature 已在 `llm/stream` waterfall 中短路；
 * 若路由失配，主动抛错比静默返回空流更容易定位问题。
 */
export function createDshVirtualProviderRegistration(
  dshContext: Context | undefined,
  resolveContextWindow?: ExternalContextWindowResolver,
): DshVirtualProviderRegistration | undefined {
  const llm = readLlmRuntime(dshContext)
  if (llm === undefined) return undefined

  const adapter: DshVirtualLlmAdapter = {
    providerInfo: (provider) => ({ id: provider, name: `DSH More Agents ${fromCliProviderId(provider) ?? provider}` }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model, signal) => {
      signal?.throwIfAborted()
      const adapterId = fromCliProviderId(provider)
      let contextWindow: number | undefined
      if (adapterId !== undefined && resolveContextWindow !== undefined) {
        try { contextWindow = await resolveContextWindow(adapterId, model, signal) } catch { /* Lookup is best effort; fall back below. */ }
        signal?.throwIfAborted()
      }
      return {
        provider, id: model, name: model, inputModalities: ['text', 'image'],
        context: {
          contextWindow: typeof contextWindow === 'number' && Number.isSafeInteger(contextWindow) && contextWindow > 0
            ? contextWindow
            : EXTERNAL_AGENT_FALLBACK_CONTEXT_WINDOW,
        },
      }
    },
    prepareCall: async (provider, model, signal) => ({
      model: await adapter.resolveModel(provider, model, signal),
      stream: (options) => adapter.stream(options),
    }),
    async *stream(options) {
      if (!isSessionTitleRequest(options) || typeof llm.stream !== 'function') {
        throw new Error('CODINGNS_EXTERNAL_PROVIDER_STREAM_NOT_INTERCEPTED')
      }
      // Native session-title generation targets the session's recorded route, which is
      // a virtual CLI provider for external agents. Reroute it to the configured native
      // DSH default model even when CodingNS's optional title-prompt optimization is off.
      const signal = isAbortSignal(options.signal) ? options.signal : undefined
      signal?.throwIfAborted()
      const routed = await resolveNativeSessionTitleRequest(dshContext, llm, options, signal)
      signal?.throwIfAborted()
      yield* llm.stream(routed)
    },
  }

  let registration: DshVirtualAdapterRegistration | undefined
  let currentProviders: string[] = []

  const setProviders = (providers: readonly CodingNsCliAdapterId[]): void => {
    const nextProviders = [...new Set(providers.filter((provider) => provider.trim() !== '').map(toCliProviderId))]
    if (sameProviders(currentProviders, nextProviders)) return

    if (registration?.replace !== undefined) {
      registration.replace(nextProviders)
      currentProviders = nextProviders
      return
    }

    registration?.()
    registration = undefined
    currentProviders = []
    if (nextProviders.length === 0) return

    registration = llm.registerAdapter(nextProviders, adapter)
    currentProviders = nextProviders
  }

  return {
    setProviders,
    dispose: () => {
      registration?.()
      registration = undefined
      currentProviders = []
    },
  }
}

function readLlmRuntime(dshContext: Context | undefined): DshVirtualLlmRuntime | undefined {
  if (dshContext === undefined) return undefined
  try {
    const candidate = dshContext.get('llm') as Record<string, unknown> | undefined
    if (candidate === undefined || typeof candidate.registerAdapter !== 'function') return undefined
    return candidate as unknown as DshVirtualLlmRuntime
  } catch {
    return undefined
  }
}

function sameProviders(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((provider, index) => provider === right[index])
}

function isSessionTitleRequest(
  value: unknown,
): value is Readonly<Record<string, unknown>> & {
  readonly purpose: 'session-title'
  readonly provider: string
  readonly model: string
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.purpose === 'session-title' && typeof record.provider === 'string' && typeof record.model === 'string'
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null
    && typeof (value as AbortSignal).aborted === 'boolean'
    && typeof (value as AbortSignal).throwIfAborted === 'function'
}
