export interface SessionPromptAssembly {
  readonly sections: readonly {
    readonly name: string
    readonly text: string
    readonly order?: number
    readonly interpolate?: boolean
    readonly [key: string]: unknown
  }[]
  readonly tools?: readonly { readonly name: string; readonly description?: string; readonly parameters?: unknown; readonly [key: string]: unknown }[]
  readonly [key: string]: unknown
}

export interface SessionPromptScope {
  readonly sessionId: string
  readonly subagent: boolean
  readonly literals: readonly string[]
  readonly signal?: AbortSignal
}

export interface SessionPromptInstallOptions {
  readonly includeSubagents?: boolean
}

export interface SessionPromptAdapter {
  install(
    transform: (assembly: SessionPromptAssembly, scope: SessionPromptScope) => Promise<SessionPromptAssembly>,
    options?: SessionPromptInstallOptions,
  ): () => void
}

type PromptService = {
  assemble?: (context?: unknown) => Promise<SessionPromptAssembly>
}

type HostContext = { on?(name: string, listener: (...args: any[]) => unknown, options: { global: boolean; prepend: boolean }): unknown; get?(name: string): unknown; systemPrompt?: unknown }

export function supportsSessionPromptAssembly(value: unknown): boolean {
  const ctx = value as HostContext | undefined
  const prompt = (ctx?.get?.('systemPrompt') ?? ctx?.systemPrompt) as { assemble?: unknown } | undefined
  return typeof ctx?.on === 'function' && typeof prompt?.assemble === 'function'
}

/** Keep DSH's agent identity and scope shape inside the versioned boundary. */
export function sessionPromptScope(agent: any, signal?: AbortSignal): SessionPromptScope {
  const header = agent?.session?.header
  return {
    sessionId: typeof agent?.id === 'string' ? agent.id : typeof header?.id === 'string' ? header.id : '',
    subagent: header?.origin === 'subagent' || header?.delegationDepth > 0 || agent?.options?.subagentDepth > 0,
    literals: [header?.cwd, agent?.cwd].filter((value): value is string => typeof value === 'string' && value !== ''),
    ...(signal === undefined ? {} : { signal }),
  }
}

export function createSessionPromptAdapter(value: unknown): SessionPromptAdapter {
  const ctx = value as HostContext
  return {
    install(transform, options) {
      const includeSubagents = options?.includeSubagents === true
      const prompt = (ctx.get?.('systemPrompt') ?? ctx.systemPrompt) as PromptService | undefined
      const original = prompt?.assemble
      if (typeof original !== 'function' || prompt === undefined) return () => undefined
      const transformedByWaterfall = new WeakMap<object, boolean>()
      const disposeWaterfall = ctx.on?.('system-prompt/assemble', async (_assembly: unknown, context: any, next: () => Promise<SessionPromptAssembly>) => {
        const assembly = await next()
        const scope = sessionPromptScope(context?.agent, context?.signal)
        if (scope.sessionId === '' || (!includeSubagents && scope.subagent) || !Array.isArray(assembly?.sections)) return assembly
        const hasTools = Array.isArray(assembly.tools)
        const input = hasTools ? assembly : { ...assembly, tools: [] }
        const transformed = await transform(input, scope)
        if (context !== null && typeof context === 'object') transformedByWaterfall.set(context, hasTools)
        const normalizedSections = Array.isArray(transformed?.sections)
          ? normalizePromptSections(transformed.sections)
          : transformed?.sections
        const withSections = normalizedSections === transformed?.sections
          ? transformed
          : { ...transformed, sections: normalizedSections }
        if (!hasTools && withSections !== null && typeof withSections === 'object' && Object.hasOwn(withSections, 'tools')) {
          const { tools: _syntheticTools, ...rest } = withSections
          return rest as SessionPromptAssembly
        }
        return withSections
      }, { global: true, prepend: true })
      const wrapped = async function (this: unknown, context?: any): Promise<SessionPromptAssembly> {
        const assembly = await original.call(this, context)
        const scope = sessionPromptScope(context?.agent, context?.signal)
        const hasWaterfallResult = context !== null && typeof context === 'object' && transformedByWaterfall.has(context)
        const waterfallHadTools = hasWaterfallResult ? transformedByWaterfall.get(context) === true : false
        if (hasWaterfallResult) transformedByWaterfall.delete(context)
        if (waterfallHadTools || scope.sessionId === '' || (!includeSubagents && scope.subagent) || !Array.isArray(assembly?.sections) || !Array.isArray(assembly.tools)) return assembly
        const transformed = await transform({ ...assembly, sections: [], tools: assembly.tools }, scope)
        return { ...assembly, tools: transformed.tools ?? [] }
      }
      try {
        prompt.assemble = wrapped
      } catch {
        return typeof disposeWaterfall === 'function' ? disposeWaterfall as () => void : () => undefined
      }
      return () => {
        prompt.assemble = original
        if (typeof disposeWaterfall === 'function') disposeWaterfall()
      }
    },
  }
}

const DEFAULT_APPENDED_SECTION_ORDER = 9000
const APPENDED_SECTION_ORDER_STEP = 10

/**
 * DSH 0.3+ writes each section's `order` directly into `system/message` source metadata
 * and rejects `undefined` as non-JSON-serializable. Assign a finite numeric order to any
 * plugin-appended section that omitted it.
 */
function normalizePromptSections(
  sections: SessionPromptAssembly['sections'],
): SessionPromptAssembly['sections'] {
  if (!sections.some((section) => typeof section.order !== 'number' || !Number.isFinite(section.order))) {
    return sections
  }
  let maxOrder: number | undefined
  for (const section of sections) {
    if (typeof section.order === 'number' && Number.isFinite(section.order)) {
      maxOrder = maxOrder === undefined ? section.order : Math.max(maxOrder, section.order)
    }
  }
  let nextOrder = maxOrder === undefined ? DEFAULT_APPENDED_SECTION_ORDER : maxOrder + APPENDED_SECTION_ORDER_STEP
  return sections.map((section) => {
    if (typeof section.order === 'number' && Number.isFinite(section.order)) return section
    const assigned = nextOrder
    nextOrder += APPENDED_SECTION_ORDER_STEP
    return { ...section, order: assigned }
  })
}
