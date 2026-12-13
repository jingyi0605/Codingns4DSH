import {
  ALL_PEER_WORKSPACE_TOOL_NAMES,
  DSH_LOCAL_WORKSPACE_TOOL_NAMES,
  PEER_WORKSPACE_TOOL_SCHEMAS,
  buildCrossHostSystemPrompt,
  isPeerWorkspaceToolName,
  type CrossHostAgentSessionMeta,
  type PeerWorkspaceToolName,
  type PeerWorkspaceToolResult,
} from '../../../shared/contracts/cross-host-agent.js'
import {
  createSessionPromptAdapter,
  supportsSessionPromptAssembly,
} from '../../../dsh-capabilities/host/session-prompt-adapter.js'

const LOCAL_WORKSPACE_TOOL_SET = new Set<string>(DSH_LOCAL_WORKSPACE_TOOL_NAMES)
const PEER_WORKSPACE_TOOL_SET = new Set<string>(ALL_PEER_WORKSPACE_TOOL_NAMES)
const CROSS_HOST_PROMPT_SECTION_NAME = 'codingns-cross-host-workspace'

export interface CrossHostNativeToolsRuntime {
  readonly getBySessionId: (sessionId: string) => CrossHostAgentSessionMeta | undefined
  readonly executeToolForSession: (input: {
    readonly sessionId: string
    readonly toolName: PeerWorkspaceToolName
    readonly args: Record<string, unknown>
    readonly signal?: AbortSignal
  }) => Promise<PeerWorkspaceToolResult>
}

/**
 * Create DSH native `tools.register` definitions for all 8 `peer_workspace_*` tools.
 */
export function createNativePeerWorkspaceTools(
  runtime: CrossHostNativeToolsRuntime,
): readonly Record<string, unknown>[] {
  return PEER_WORKSPACE_TOOL_SCHEMAS.map((schema) => ({
    name: schema.name,
    description: schema.description,
    parameters: schema.parameters,
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, result: unknown) => [
        { type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) },
      ],
    },
    isConcurrencySafe: () => schema.name !== 'peer_workspace_write' && schema.name !== 'peer_workspace_edit' && schema.name !== 'peer_workspace_exec',
    async execute(args: Record<string, unknown>, exec: { readonly signal?: AbortSignal; readonly agent?: unknown }) {
      const sessionId = readAgentSessionId(exec?.agent)
      if (sessionId === '') {
        throw new Error('Native peer_workspace tool is missing the DSH session identity')
      }
      if (!isPeerWorkspaceToolName(schema.name)) {
        throw new Error(`Unsupported peer workspace tool: ${schema.name}`)
      }
      return runtime.executeToolForSession({
        sessionId,
        toolName: schema.name,
        args: args ?? {},
        ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      })
    },
  }))
}

/**
 * Install native DSH tools and per-session prompt/tool isolation for cross-host sessions.
 *
 * - Cross-host sessions receive `peer_workspace_*` tools + remote workspace instructions,
 *   and have local filesystem/shell tools stripped from `assembly.tools`.
 * - Normal same-host sessions have `peer_workspace_*` stripped from `assembly.tools` and
 *   remain 100% untouched.
 */
export function installCrossHostNativeTools(
  dshContext: unknown,
  runtime: CrossHostNativeToolsRuntime,
): () => void {
  const disposers: Array<() => void> = []

  const ctx = dshContext as
    | {
        readonly inject?: (
          services: readonly string[],
          callback: (scoped: {
            readonly get?: (name: string) => unknown
            readonly tools?: { register(definition: Record<string, unknown>): unknown }
            readonly effect?: (fn: () => unknown, label?: string) => unknown
          }) => unknown,
        ) => { dispose?: () => void } | undefined
      }
    | undefined

  if (ctx && typeof ctx.inject === 'function') {
    const directDisposers: Array<() => void> = []
    let effectBound = false
    const toolsScope = ctx.inject(['tools'], (scoped) => {
      const tools = (scoped.tools ?? scoped.get?.('tools')) as
        | { register(definition: Record<string, unknown>): unknown }
        | undefined
      if (!tools || typeof tools.register !== 'function') return
      const registered: Array<() => void> = []
      for (const tool of createNativePeerWorkspaceTools(runtime)) {
        const dispose = tools.register(tool)
        if (typeof dispose === 'function') {
          registered.push(dispose as () => void)
          directDisposers.push(dispose as () => void)
        }
      }
      if (typeof scoped.effect === 'function') {
        effectBound = true
        scoped.effect(() => () => {
          for (const dispose of registered.splice(0).reverse()) dispose()
        }, 'CodingNS Cross-Host Peer Workspace native tools')
      }
    })
    disposers.push(() => {
      if (toolsScope && typeof toolsScope.dispose === 'function') {
        toolsScope.dispose()
      }
      if (!effectBound) {
        for (const dispose of directDisposers.splice(0).reverse()) dispose()
      }
    })
  }

  if (supportsSessionPromptAssembly(dshContext)) {
    const promptAdapter = createSessionPromptAdapter(dshContext)
    const disposePrompt = promptAdapter.install(async (assembly, scope) => {
      const meta = runtime.getBySessionId(scope.sessionId)
      const currentTools = Array.isArray(assembly.tools) ? assembly.tools : []
      if (meta === undefined) {
        // Same-host session: hide peer_workspace_* tools, preserve everything else verbatim.
        const filteredTools = currentTools.filter((tool) => !PEER_WORKSPACE_TOOL_SET.has(tool.name))
        if (filteredTools.length === currentTools.length) return assembly
        return { ...assembly, tools: filteredTools }
      }

      // Cross-host session: strip local fs/shell tools and append remote workspace guidance.
      const filteredTools = currentTools.filter((tool) => !LOCAL_WORKSPACE_TOOL_SET.has(tool.name))
      const hasSection = assembly.sections.some((section) => section.name === CROSS_HOST_PROMPT_SECTION_NAME)
      const sections = hasSection
        ? assembly.sections
        : [
            ...assembly.sections,
            {
              name: CROSS_HOST_PROMPT_SECTION_NAME,
              order: nextPromptSectionOrder(assembly.sections),
              interpolate: false,
              text: buildCrossHostSystemPrompt(meta),
            },
          ]
      return {
        ...assembly,
        sections,
        tools: filteredTools,
      }
    }, { includeSubagents: true })
    disposers.push(disposePrompt)
  }

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch { /* ignore cleanup error */ }
    }
  }
}

function nextPromptSectionOrder(sections: readonly { readonly order?: unknown }[]): number {
  let maxOrder: number | undefined
  for (const section of sections) {
    if (typeof section.order === 'number' && Number.isFinite(section.order)) {
      maxOrder = maxOrder === undefined ? section.order : Math.max(maxOrder, section.order)
    }
  }
  return maxOrder === undefined ? 9000 : maxOrder + 10
}

function readAgentSessionId(agent: unknown): string {
  if (typeof agent !== 'object' || agent === null) return ''
  const value = agent as {
    readonly id?: unknown
    readonly session?: { readonly header?: { readonly id?: unknown } }
  }
  const headerId = value.session?.header?.id
  if (typeof headerId === 'string' && headerId.trim() !== '') return headerId.trim()
  return typeof value.id === 'string' ? value.id.trim() : ''
}
