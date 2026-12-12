import type { NativeLlmTextAdapter } from '../../dsh-capabilities/host/llm-text-adapter.js'
import {
  ROLE_INSTRUCTIONS_MAX_CHARS,
  type RoleInstructionsGenerateRequest,
  type RoleInstructionsGenerateResult,
} from '../../shared/contracts/agent-role.js'
import { isSessionTranslationAdapter } from '../../shared/contracts/session-translation.js'
import type { NativeLlmModel } from '../../shared/contracts/llm-chat.js'
import { CodingNsRpcError } from '../rpc-table.js'

/**
 * Generates or refines Markdown role instructions using DSH's configured native `llm.text` model.
 */
export async function generateRoleInstructions(
  adapter: NativeLlmTextAdapter | undefined,
  request: RoleInstructionsGenerateRequest,
  signal: AbortSignal,
): Promise<RoleInstructionsGenerateResult> {
  if (adapter === undefined) {
    throw new CodingNsRpcError(
      'ROLE_INSTRUCTIONS_LLM_UNAVAILABLE',
      'Native text model capability (llm.text) is unavailable for AI instruction generation.',
    )
  }
  const name = request.name?.trim() ?? ''
  if (name === '') {
    throw new CodingNsRpcError('ROLE_INSTRUCTIONS_INVALID_REQUEST', 'Provide a role name before generating instructions.')
  }
  const existing = request.existingInstructions?.trim() ?? ''
  const isPolish = existing !== ''
  const isZh = (request.locale ?? 'zh').trim().toLowerCase().startsWith('zh')
  const model = await resolveGenerationModel(adapter, request.model, signal)

  const system = [
    isZh
      ? '你是一名资深的 AI Agent 提示词架构师，负责编写清晰、精炼、可直接执行的 Markdown 角色指令。'
      : 'You are an expert AI Agent prompt architect writing concise, concrete, actionable Markdown role instructions.',
    isZh
      ? '只输出最终的 Markdown 指令正文，不要包含 YAML frontmatter、开场白、解释或最外层代码块围栏。'
      : 'Output ONLY the final Markdown instructions body with no YAML frontmatter, preamble, commentary, or outer code fences.',
    isPolish
      ? (isZh
          ? '用户已提供一份指令草稿：保留原有核心意图与业务约束，优化结构、去除歧义并强化可执行性与验收标准。'
          : 'The user supplied an existing draft: preserve its core intent and rules while tightening structure, removing ambiguity, and sharpening verification criteria.')
      : (isZh
          ? '按以下清晰结构组织：一级标题（角色名称）、核心职责、工作流程、执行边界与输出/验收标准；总长度控制在 250–650 字以内，避免空话。'
          : 'Organize cleanly with: H1 role heading, core responsibilities, workflow, boundaries, and output/verification standards; keep it focused and concise (150–400 words).'),
  ].join('\n')

  const userPrompt = [
    `${isZh ? '角色名称' : 'Role Name'}: ${name}`,
    request.description?.trim() ? `${isZh ? '角色简介' : 'Description'}: ${request.description.trim()}` : '',
    request.adapterId?.trim() ? `${isZh ? '目标 Agent' : 'Target Agent'}: ${request.adapterId.trim()}` : '',
    isPolish ? `\n${isZh ? '现有指令草稿' : 'Existing Draft'}:\n${existing}` : '',
  ].filter(Boolean).join('\n')

  const attempt = AbortSignal.any([signal, AbortSignal.timeout(45_000)])
  let raw: string
  try {
    const completionOptions = await adapter.completionOptions?.(model, attempt)
    raw = await adapter.reply(
      model,
      system,
      [{ role: 'user', text: userPrompt }],
      attempt,
      () => undefined,
      {
        maxTokens: 2048,
        ...(completionOptions?.reasoningEffort === undefined ? {} : { reasoningEffort: completionOptions.reasoningEffort }),
      },
    )
  } catch (error) {
    if (signal.aborted) throw error
    throw new CodingNsRpcError(
      'ROLE_INSTRUCTIONS_GENERATION_FAILED',
      `AI instruction generation failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const cleaned = raw
    .trim()
    .replace(/^```(?:markdown|md)?\s*\n/iu, '')
    .replace(/\n```\s*$/u, '')
    .trim()
  if (cleaned === '' || cleaned.includes('\0') || cleaned.length > ROLE_INSTRUCTIONS_MAX_CHARS) {
    throw new CodingNsRpcError('ROLE_INSTRUCTIONS_GENERATION_FAILED', 'Model returned invalid role instructions.')
  }
  return { instructions: cleaned, model }
}

async function resolveGenerationModel(
  adapter: NativeLlmTextAdapter,
  requested: NativeLlmModel | undefined,
  signal: AbortSignal,
): Promise<NativeLlmModel> {
  if (requested !== undefined && requested.provider.trim() !== '' && requested.model.trim() !== '') {
    return {
      provider: requested.provider.trim(),
      model: requested.model.trim(),
      label: requested.label?.trim() || `${requested.provider.trim()} / ${requested.model.trim()}`,
    }
  }
  const catalog = await adapter.catalog()
  signal.throwIfAborted()
  const candidate = catalog.default !== null && !isSessionTranslationAdapter(catalog.default.provider)
    ? catalog.default
    : catalog.models.find((item) => !isSessionTranslationAdapter(item.provider))
  if (candidate === undefined) {
    throw new CodingNsRpcError(
      'ROLE_INSTRUCTIONS_LLM_UNAVAILABLE',
      'No native model is configured in DSH for AI instruction generation.',
    )
  }
  return candidate
}
