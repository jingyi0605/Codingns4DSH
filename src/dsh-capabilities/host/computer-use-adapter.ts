const CUA_PROMPT_SECTION_NAME = 'computer-use:dsh-cua'
const CUA_SKILL_NAME = 'computer-use'
const CUA_SKILL_PROVIDER = 'dsh-cua'
const PROGRAM_TOOL_NAME = 'cua_run_code'
const PTC_RUN_CODE_NAME = 'run_code'
const ESCALATION_FIELDS = ['sandbox_permissions', 'justification'] as const

interface ToolDefinition {
  readonly name: string
  readonly description?: string
  readonly parameters?: unknown
}

interface ContentBlock {
  readonly type: string
  readonly text?: string
  readonly attachment?: unknown
}

interface ToolExecutionResult {
  readonly isError: boolean
  readonly error?: { readonly message?: string }
  readonly content: readonly ContentBlock[]
}

interface ToolExecutionBatch {
  readonly results?: readonly { readonly result?: ToolExecutionResult }[]
  readonly additionalContexts?: readonly { readonly content?: readonly ContentBlock[] }[]
}

interface ToolRuntime {
  getAll(agent: object): readonly ToolDefinition[]
  execute(input: unknown): Promise<ToolExecutionBatch>
}

interface AgentRegistry {
  get(id: string): object | undefined
  withInitiator?<T>(agent: object, run: () => Promise<T>): Promise<T>
}

interface SystemPromptService {
  assemble(input: { readonly scope: object }): Promise<{ readonly sections?: readonly { readonly name?: string; readonly text?: string }[] }>
}

interface AttachmentService {
  readImage(attachment: unknown, signal?: AbortSignal): Promise<{ readonly data: Uint8Array | ArrayBuffer; readonly ref?: { readonly mediaType?: string }; readonly mediaType?: string }>
  readImageRequest?(attachment: unknown, target: unknown, signal?: AbortSignal): Promise<{ readonly data: Uint8Array | ArrayBuffer; readonly mediaType?: string }>
}

interface CuaProgramsService {
  release?(agent: object): Promise<void>
  releaseInputs?(agent: object): Promise<void>
  screenshotRequestTarget?(image: unknown): unknown
}

interface PtcRuntimeService {
  release?(agent: object): Promise<void>
}

interface SkillRegistryService {
  get?(name: string, options?: { readonly scope?: object }): Promise<{ readonly provider?: string; readonly content?: string } | undefined>
}

interface ContextReader {
  get?(name: string): unknown
}

export type CuaContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }

export interface CuaExecutionResult {
  readonly ok: boolean
  readonly content: readonly CuaContentBlock[]
}

export interface CuaProgramTool {
  readonly name: typeof PROGRAM_TOOL_NAME | typeof PTC_RUN_CODE_NAME
  readonly mode: 'standalone' | 'ptc'
  readonly definition: object
}

export interface ExternalComputerUseAdapter {
  agent(sessionId: string): object | undefined
  resolveProgramTool(agent: object, declarations: unknown): Promise<CuaProgramTool | undefined>
  readApiReference(agent: object): Promise<CuaExecutionResult>
  runCode(agent: object, tool: CuaProgramTool, args: Record<string, unknown>, signal: AbortSignal): Promise<CuaExecutionResult>
  reset(agent: object, tool: CuaProgramTool): Promise<CuaExecutionResult>
}

export function createExternalComputerUseAdapter(
  agents: unknown,
  tools: unknown,
  systemPrompt: unknown,
  attachments: unknown,
  context?: unknown,
): ExternalComputerUseAdapter | undefined {
  const registry = agents as Partial<AgentRegistry> | undefined
  const runtime = tools as Partial<ToolRuntime> | undefined
  const prompt = systemPrompt as Partial<SystemPromptService> | undefined
  const store = attachments as Partial<AttachmentService> | undefined
  if (typeof registry?.get !== 'function'
    || typeof runtime?.getAll !== 'function'
    || typeof runtime.execute !== 'function'
    || typeof prompt?.assemble !== 'function'
    || typeof store?.readImage !== 'function') {
    return undefined
  }
  const reader = context as ContextReader | undefined
  const readContextService = <T>(name: string): T | undefined => {
    if (typeof reader !== 'object' || reader === null) return undefined
    if (typeof reader.get === 'function') {
      try {
        const value = reader.get(name)
        if (value !== undefined) return value as T
      } catch {
        // Ignore Cordis missing-inject throws and fall back to plain property lookup.
      }
    }
    try {
      return Reflect.get(reader, name) as T | undefined
    } catch {
      return undefined
    }
  }
  const cuaPrograms = (): CuaProgramsService | undefined => readContextService<CuaProgramsService>('cuaPrograms')
  const ptcRuntime = (): PtcRuntimeService | undefined => readContextService<PtcRuntimeService>('ptcRuntime')
  const skills = (): SkillRegistryService | undefined => readContextService<SkillRegistryService>('skills')

  const readPromptSection = async (agent: object): Promise<string | undefined> => {
    const assembled = await prompt.assemble!({ scope: agent })
    const section = assembled?.sections?.find(entry => entry.name === CUA_PROMPT_SECTION_NAME)
    return typeof section?.text === 'string' && section.text.trim() !== '' ? section.text.trim() : undefined
  }

  return {
    agent: id => registry.get!(id),
    async resolveProgramTool(agent, declarations) {
      const declaredNames = declaredToolNames(declarations)
      if (!declaredNames.size) return undefined
      const liveTools = runtime.getAll!(agent)
      if (declaredNames.has(PROGRAM_TOOL_NAME)) {
        const definition = liveTools.find(entry => entry.name === PROGRAM_TOOL_NAME)
        if (definition !== undefined) return { name: PROGRAM_TOOL_NAME, mode: 'standalone', definition }
      }
      if (declaredNames.has(PTC_RUN_CODE_NAME)) {
        const definition = liveTools.find(entry => entry.name === PTC_RUN_CODE_NAME)
        if (definition !== undefined && await readPromptSection(agent) !== undefined) {
          return { name: PTC_RUN_CODE_NAME, mode: 'ptc', definition }
        }
      }
      return undefined
    },
    async readApiReference(agent) {
      const promptText = await readPromptSection(agent)
      if (promptText === undefined) {
        return textFailure('DSH Computer Use is not active for this session. Enable Computer Use in DSH plugin settings or switch out of Chat preset.')
      }
      if (!isProgressiveDisclosureStub(promptText)) {
        return { ok: true, content: [{ type: 'text', text: `## cua API reference\n\n${promptText}` }] }
      }
      // DSH >=0.4.0-alpha.2 discloses the full CUA API reference and platform rules via the `computer-use` runtime skill.
      const skillRegistry = skills()
      if (typeof skillRegistry?.get === 'function') {
        try {
          const definition = await skillRegistry.get(CUA_SKILL_NAME, { scope: agent })
          if (definition?.provider === CUA_SKILL_PROVIDER && typeof definition.content === 'string' && definition.content.trim() !== '') {
            return { ok: true, content: [{ type: 'text', text: `## cua API reference\n\n${definition.content.trim()}` }] }
          }
        } catch {
          // Fall through to explicit failure below so external Agents do not receive an uncallable native skill() stub.
        }
      }
      return textFailure('DSH Computer Use API reference is disclosed via the runtime computer-use skill, which could not be loaded for this session.')
    },
    async runCode(agent, tool, args, signal) {
      signal.throwIfAborted()
      const escalation = ESCALATION_FIELDS.filter(field => field in args)
      if (escalation.length > 0) {
        return textFailure(`Program sandbox escalation is not available through the external Agent bridge: remove ${escalation.join(' and ')}.`)
      }
      // Verify the exact tool registration is still live on this agent.
      const current = runtime.getAll!(agent).find(entry => entry.name === tool.name && entry === tool.definition)
      if (current === undefined) {
        return textFailure('DSH Computer Use tool changed or became unavailable for this session.')
      }
      const programs = cuaPrograms()
      let cleanup: Promise<void> | undefined
      const releaseInputs = (): Promise<void> => {
        cleanup ??= programs?.releaseInputs?.(agent)?.catch(() => undefined) ?? Promise.resolve()
        return cleanup
      }
      const onAbort = (): void => { void releaseInputs() }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        const executeCall = () => runtime.execute!({
          agent,
          calls: [{ type: 'tool-call', id: globalThis.crypto.randomUUID(), name: tool.name, arguments: JSON.stringify(args) }],
          signal,
          toolStep: { agent, declarations: [current], declares: (entry: object) => entry === current },
        })
        const batch = typeof registry.withInitiator === 'function'
          ? await registry.withInitiator(agent, executeCall)
          : await executeCall()
        const outcome = batch.results?.[0]?.result
        if (!outcome) throw new Error(`Missing ${tool.name} execution result`)
        const blocks = [
          ...(outcome.content ?? []),
          ...(batch.additionalContexts ?? []).flatMap(message => message.content ?? []),
        ]
        const projected = await projectBlocks(blocks, outcome.isError, outcome.error?.message, store as AttachmentService, programs, signal)
        if (!outcome.isError) signal.throwIfAborted()
        await cleanup
        return { ok: !outcome.isError, content: projected }
      } catch (error) {
        await releaseInputs()
        throw error
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },
    async reset(agent, tool) {
      const programs = cuaPrograms()
      if (tool.mode === 'standalone') {
        if (typeof programs?.release !== 'function') {
          return textFailure('DSH Computer Use program runtime is unavailable to reset.')
        }
        await programs.release(agent)
      } else {
        const ptc = ptcRuntime()
        if (typeof ptc?.release !== 'function') {
          return textFailure('DSH PTC program runtime is unavailable to reset.')
        }
        await ptc.release(agent)
        await programs?.releaseInputs?.(agent)
      }
      return {
        ok: true,
        content: [{ type: 'text', text: 'Computer Use program environment reset. Application access grants are preserved.' }],
      }
    },
  }
}

function declaredToolNames(declarations: unknown): Set<string> {
  const names = new Set<string>()
  if (!Array.isArray(declarations)) return names
  for (const item of declarations) {
    if (typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string') {
      names.add(item.name)
    }
  }
  return names
}

async function projectBlocks(
  blocks: readonly ContentBlock[],
  isError: boolean,
  failureMessage: string | undefined,
  attachments: AttachmentService,
  programs: CuaProgramsService | undefined,
  signal: AbortSignal,
): Promise<CuaContentBlock[]> {
  const content: CuaContentBlock[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = isError && failureMessage !== undefined && block.text === `Error: ${failureMessage}`
        ? failureMessage
        : block.text
      if (text !== '') content.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image' && block.attachment !== undefined) {
      const target = programs?.screenshotRequestTarget?.(block.attachment)
      const image = target !== undefined && typeof attachments.readImageRequest === 'function'
        ? await attachments.readImageRequest(block.attachment, target, signal)
        : await attachments.readImage(block.attachment, signal)
      const refMediaType = 'ref' in image && typeof image.ref === 'object' && image.ref !== null && 'mediaType' in image.ref && typeof image.ref.mediaType === 'string'
        ? image.ref.mediaType
        : undefined
      const mediaType = (typeof image.mediaType === 'string' ? image.mediaType : undefined) ?? refMediaType ?? 'image/png'
      content.push({
        type: 'image',
        data: encodeBase64(image.data),
        mimeType: mediaType,
      })
      continue
    }
    content.push({ type: 'text', text: `[${block.type} content omitted]` })
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: isError ? 'DSH rejected the Computer Use call.' : 'Completed without output.' })
  }
  return content
}

// Keep routes.ts browser-bundle safe without importing node:buffer at top level.
function encodeBase64(input: Uint8Array | ArrayBuffer): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const NodeBuffer = (globalThis as { Buffer?: { from(data: Uint8Array): { toString(encoding: 'base64'): string } } }).Buffer
  if (typeof NodeBuffer?.from === 'function') return NodeBuffer.from(bytes).toString('base64')
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return globalThis.btoa(binary)
}

function isProgressiveDisclosureStub(text: string): boolean {
  return /\bNOT in this prompt\b/iu.test(text)
    && /\bskill\s*\(\s*\{\s*name:\s*["']computer-use["']\s*\}\s*\)/iu.test(text)
}

function textFailure(text: string): CuaExecutionResult {
  return { ok: false, content: [{ type: 'text', text }] }
}
