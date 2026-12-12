import { tmpdir } from 'node:os'
import type { NativeLlmTextAdapter } from '../../dsh-capabilities/host/llm-text-adapter.js'
import {
  ROLE_ACCENT_PALETTE,
  ROLE_AVATAR_IMAGE_ADAPTER_IDS,
  isRoleAccentColor,
  isRoleAvatarImageAdapterId,
  roleAvatarUrl,
  type RoleAccentColor,
  type RoleAvatarGenerateRequest,
  type RoleAvatarGenerateResult,
} from '../../shared/contracts/agent-role.js'
import type {
  CodingNsAgentEvent,
  CodingNsAgentImageArtifact,
  CodingNsCliTurnInput,
} from '../../shared/contracts/cli-adapter.js'
import { isSessionTranslationAdapter } from '../../shared/contracts/session-translation.js'
import type { NativeLlmModel } from '../../shared/contracts/llm-chat.js'
import { imageArtifactPathsFromValue, readCodingNsImageArtifact } from '../image-artifact-store.js'
import { CodingNsRpcError } from '../rpc-table.js'
import type { RoleStore } from './store.js'

/** Minimal adapter execution boundary for generating raster avatars through installed CLI adapters. */
export interface RoleAvatarAdapterRunner {
  getAdapterDisplayName(adapterId: string): string | undefined
  executeEphemeralTurn(
    adapterId: string,
    input: Omit<CodingNsCliTurnInput, 'sessionId'> & { readonly sessionId?: string },
  ): AsyncIterable<CodingNsAgentEvent>
}

const ADAPTER_IMAGE_TIMEOUT_MS = 120_000
const LLM_SVG_TIMEOUT_MS = 45_000

/**
 * Generates an AI role avatar either via an image-capable CLI adapter (raster PNG/JPG/WebP)
 * or via the Host's native `llm.text` model (sanitized 128x128 vector SVG).
 */
export async function generateRoleAvatar(
  adapter: NativeLlmTextAdapter | undefined,
  store: RoleStore,
  request: RoleAvatarGenerateRequest,
  signal: AbortSignal,
  adapterRunner?: RoleAvatarAdapterRunner,
): Promise<RoleAvatarGenerateResult> {
  const requestedAdapterId = request.adapterId?.trim() ?? ''
  if (requestedAdapterId !== '' && requestedAdapterId !== 'llm') {
    return generateRoleAvatarWithAdapter(adapterRunner, store, request, requestedAdapterId, signal)
  }
  return generateRoleAvatarWithLlmSvg(adapter, store, request, signal)
}

async function generateRoleAvatarWithAdapter(
  runner: RoleAvatarAdapterRunner | undefined,
  store: RoleStore,
  request: RoleAvatarGenerateRequest,
  adapterId: string,
  signal: AbortSignal,
): Promise<RoleAvatarGenerateResult> {
  if (!isRoleAvatarImageAdapterId(adapterId)) {
    throw new CodingNsRpcError(
      'ROLE_AVATAR_ADAPTER_UNSUPPORTED',
      `Adapter "${adapterId}" does not support image avatar generation. Supported adapters: ${ROLE_AVATAR_IMAGE_ADAPTER_IDS.join(', ')}.`,
    )
  }
  if (runner === undefined) {
    throw new CodingNsRpcError(
      'ROLE_AVATAR_ADAPTER_UNAVAILABLE',
      'CLI adapter runtime is unavailable for image avatar generation.',
    )
  }
  const prompt = buildAdapterAvatarPrompt(request)
  if (prompt === '') {
    throw new CodingNsRpcError('ROLE_AVATAR_INVALID_REQUEST', 'Provide a role name or image prompt before generating an avatar.')
  }

  const displayName = runner.getAdapterDisplayName(adapterId) ?? adapterId
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(ADAPTER_IMAGE_TIMEOUT_MS)])
  let capturedArtifact: CodingNsAgentImageArtifact | undefined
  let errorMessage: string | undefined
  const textSnippets: string[] = []

  try {
    const modelId = request.modelId?.trim()
    for await (const event of runner.executeEphemeralTurn(adapterId, {
      prompt,
      messages: [{ role: 'user', content: prompt }],
      cwd: tmpdir(),
      permission: { sandboxMode: 'workspace-write', approvalPolicy: 'never' },
      signal: attempt,
      ...(modelId ? { modelId } : {}),
    })) {
      if (event.type === 'image-artifact') {
        capturedArtifact = event
        break
      }
      if (event.type === 'tool-event') {
        if (event.outputImages !== undefined && event.outputImages.length > 0) {
          capturedArtifact = event.outputImages[0]
          break
        }
        if (typeof event.output === 'string' && event.output.trim() !== '') {
          const paths = imageArtifactPathsFromValue(event.output)
          if (paths.length > 0) {
            capturedArtifact = { type: 'image-artifact', path: paths[0]! }
            break
          }
        }
        if (event.error) {
          errorMessage = event.error
        }
      } else if (event.type === 'text-delta' && event.text) {
        textSnippets.push(event.text)
      } else if (event.type === 'text-snapshot' && event.text) {
        textSnippets.push(event.text)
      } else if (event.type === 'finish' && event.failure?.message) {
        errorMessage = event.failure.message
      }
    }
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof CodingNsRpcError) throw error
    throw new CodingNsRpcError(
      'ROLE_AVATAR_GENERATION_FAILED',
      `${displayName} image generation failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (capturedArtifact === undefined) {
    const combinedText = textSnippets.join('')
    const fallbackPaths = imageArtifactPathsFromValue(combinedText)
    if (fallbackPaths.length > 0) {
      capturedArtifact = { type: 'image-artifact', path: fallbackPaths[0]! }
    }
  }

  if (capturedArtifact === undefined) {
    const detail = errorMessage || summarizeSnippet(textSnippets.join(''))
    throw new CodingNsRpcError(
      'ROLE_AVATAR_NO_IMAGE_RETURNED',
      detail
        ? `${displayName} did not return an image (${detail}).`
        : `${displayName} completed without returning an image artifact.`,
    )
  }

  let imageBytes: Awaited<ReturnType<typeof readCodingNsImageArtifact>>
  try {
    imageBytes = await readCodingNsImageArtifact(capturedArtifact)
  } catch (error) {
    throw new CodingNsRpcError(
      'ROLE_AVATAR_INVALID_IMAGE',
      error instanceof Error ? error.message : 'Generated image artifact could not be read.',
    )
  }

  const extension = extensionForMediaType(imageBytes.mediaType)
  const filename = imageBytes.name || `avatar.${extension}`
  try {
    const avatar = await store.saveUploadedAvatar(filename, Buffer.from(imageBytes.data))
    const modelId = request.modelId?.trim() || adapterId
    return {
      avatar,
      url: roleAvatarUrl(avatar),
      model: { provider: adapterId, model: modelId, label: displayName },
      adapterId,
      source: 'adapter-image',
    }
  } catch (error) {
    throw new CodingNsRpcError(
      'ROLE_AVATAR_INVALID_IMAGE',
      error instanceof Error ? error.message : 'Generated avatar could not be persisted.',
    )
  }
}

async function generateRoleAvatarWithLlmSvg(
  adapter: NativeLlmTextAdapter | undefined,
  store: RoleStore,
  request: RoleAvatarGenerateRequest,
  signal: AbortSignal,
): Promise<RoleAvatarGenerateResult> {
  if (adapter === undefined) {
    throw new CodingNsRpcError(
      'ROLE_AVATAR_LLM_UNAVAILABLE',
      'Native text model capability (llm.text) is unavailable for AI avatar generation.',
    )
  }
  const name = request.name?.trim() ?? ''
  if (name === '' && !(request.prompt?.trim())) {
    throw new CodingNsRpcError('ROLE_AVATAR_INVALID_REQUEST', 'Provide a role name before generating an avatar.')
  }
  const accentColor: RoleAccentColor = isRoleAccentColor(request.accentColor) ? request.accentColor : 'mist'
  const palette = ROLE_ACCENT_PALETTE[accentColor]
  const model = await resolveGenerationModel(adapter, request.model, signal)
  const system = [
    'You are an icon designer generating a single square vector avatar in pure SVG.',
    'Output ONLY raw <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">...</svg> markup with no prose, explanation, or markdown fences.',
    'Design rules:',
    '- Rounded square background (<rect width="128" height="128" rx="32" .../>) using a rich, harmonious studio gradient derived from the requested palette.',
    '- Create a refined, iconic geometric character or emblem representing the role, legible at both 18px and 72px.',
    '- Use ONLY these static SVG tags: svg, g, defs, linearGradient, radialGradient, stop, clipPath, path, circle, ellipse, rect, polygon, polyline, line.',
    '- NEVER include <text>, <script>, <style>, <foreignObject>, <image>, <use>, animations, event handlers, or external URLs.',
    '- Keep total SVG under 8 KB and under 45 elements.',
  ].join('\n')

  const extraDirection = request.prompt?.trim() || request.stylePrompt?.trim() || ''
  const userPrompt = [
    name ? `Role name: ${name}` : '',
    request.description?.trim() ? `Role description: ${request.description.trim()}` : '',
    `Accent color palette (${accentColor}): background=${palette.bg}, gradient=${palette.accent} -> ${palette.accentEnd}, deep=${palette.pillText}`,
    extraDirection ? `Additional visual direction: ${extraDirection}` : '',
  ].filter(Boolean).join('\n')

  const attempt = AbortSignal.any([signal, AbortSignal.timeout(LLM_SVG_TIMEOUT_MS)])
  let output: string
  try {
    const completionOptions = await adapter.completionOptions?.(model, attempt)
    output = await adapter.reply(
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
      'ROLE_AVATAR_GENERATION_FAILED',
      `AI avatar generation failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  try {
    const avatar = await store.saveGeneratedSvgAvatar(output)
    return { avatar, url: roleAvatarUrl(avatar), model, source: 'llm-svg' }
  } catch (error) {
    throw new CodingNsRpcError(
      'ROLE_AVATAR_SVG_INVALID',
      error instanceof Error ? error.message : 'Generated avatar did not pass SVG safety validation.',
    )
  }
}

function buildAdapterAvatarPrompt(request: RoleAvatarGenerateRequest): string {
  const customPrompt = request.prompt?.trim() ?? ''
  if (customPrompt !== '') return customPrompt
  const name = request.name?.trim() ?? ''
  if (name === '') return ''
  const accentColor: RoleAccentColor = isRoleAccentColor(request.accentColor) ? request.accentColor : 'mist'
  const palette = ROLE_ACCENT_PALETTE[accentColor]
  const parts = [
    `Generate a refined 1:1 square character portrait avatar for an AI agent role named "${name}".`,
    request.description?.trim() ? `Role focus: ${request.description.trim()}.` : '',
    `Style: modern 3D stylized editorial portrait illustration (clean Apple/Pixar studio avatar aesthetic), head-and-shoulders centered with comfortable headroom, soft studio lighting, flat solid light pastel background matching ${accentColor} (${palette.bg}), no gradients, no borders, no text, and no watermarks.`,
    request.stylePrompt?.trim() ? `Style note: ${request.stylePrompt.trim()}.` : '',
  ]
  return parts.filter(Boolean).join(' ')
}

function extensionForMediaType(mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'): string {
  switch (mediaType) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    default:
      return 'png'
  }
}

function summarizeSnippet(raw: string): string {
  const cleaned = raw.replace(/\s+/gu, ' ').trim()
  if (cleaned === '') return ''
  return cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned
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
      'ROLE_AVATAR_LLM_UNAVAILABLE',
      'No native model is configured in DSH for AI avatar generation.',
    )
  }
  return candidate
}
