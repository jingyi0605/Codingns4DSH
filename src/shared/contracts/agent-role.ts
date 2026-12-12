import type { NativeLlmModel } from './llm-chat.js'
import { BUILTIN_ROLE_AVATAR_ASSETS } from '../builtin-role-avatar-svgs.js'

export const ROLE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u

export const ROLE_ACCENT_COLORS = ['stone', 'rose', 'mist', 'sage', 'amber', 'aqua'] as const
export type RoleAccentColor = typeof ROLE_ACCENT_COLORS[number]

export const BUILTIN_ROLE_PORTRAIT_AVATAR_IDS = [
  'portrait-engineer',
  'portrait-architect',
  'portrait-pm',
  'portrait-designer',
  'portrait-scientist',
  'portrait-writer',
  'portrait-executive',
  'portrait-legal',
  'portrait-analyst',
  'portrait-scholar',
  'portrait-marketer',
  'portrait-mentor',
] as const

export const BUILTIN_ROLE_EMBLEM_AVATAR_IDS = [
  'lead',
  'reviewer',
  'researcher',
  'architect',
  'frontend',
  'backend',
  'debugger',
  'tester',
  'security',
  'ops',
  'data',
  'writer',
  'pm',
  'designer',
  'analyst',
  'legal',
  'advisor',
  'scholar',
  'translator',
  'marketer',
  'educator',
  'planner',
  'support',
  'creative',
] as const

export const BUILTIN_ROLE_AVATAR_IDS = [
  ...BUILTIN_ROLE_PORTRAIT_AVATAR_IDS,
  ...BUILTIN_ROLE_EMBLEM_AVATAR_IDS,
] as const

export type BuiltinRoleAvatarId = typeof BUILTIN_ROLE_AVATAR_IDS[number]
export type BuiltinRoleAvatar = `builtin:${BuiltinRoleAvatarId}`
export type CustomRoleAvatar = `custom:${string}`
export type RoleAvatar = BuiltinRoleAvatar | CustomRoleAvatar

export const ROLE_AVATAR_FILENAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp|svg)$/u
export const ROLE_AVATAR_MAX_BYTES = 8 * 1024 * 1024
export const ROLE_SVG_AVATAR_MAX_BYTES = 64 * 1024
export const ROLE_NAME_MAX_CHARS = 80
export const ROLE_DESCRIPTION_MAX_CHARS = 500
export const ROLE_INSTRUCTIONS_MAX_CHARS = 100_000
export const ROLE_MODEL_MAX_CHARS = 512
export const ROLE_UPDATE_REASON_MAX_CHARS = 500
export const ROLE_UPDATE_APPROVAL_TIMEOUT_MS = 240_000

export const AGENT_ROLE_TOOL_NAMES = {
  LIST: 'agent_role_list',
  GET: 'agent_role_get',
  UPDATE: 'agent_role_update',
} as const

export type AgentRoleToolName = typeof AGENT_ROLE_TOOL_NAMES[keyof typeof AGENT_ROLE_TOOL_NAMES]

export const ALL_AGENT_ROLE_TOOL_NAMES: readonly AgentRoleToolName[] = [
  AGENT_ROLE_TOOL_NAMES.LIST,
  AGENT_ROLE_TOOL_NAMES.GET,
  AGENT_ROLE_TOOL_NAMES.UPDATE,
] as const

export function isAgentRoleToolName(value: unknown): value is AgentRoleToolName {
  return typeof value === 'string' && (ALL_AGENT_ROLE_TOOL_NAMES as readonly string[]).includes(value)
}

export interface AgentRoleToolSchema {
  readonly name: AgentRoleToolName
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
}

export const AGENT_ROLE_TOOL_SCHEMAS: readonly AgentRoleToolSchema[] = [
  {
    name: AGENT_ROLE_TOOL_NAMES.LIST,
    description: 'List all configured Codingns4DSH custom Agent roles (slug, name, description, avatar, accentColor, adapter/model presets, updatedAt). Read-only.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: AGENT_ROLE_TOOL_NAMES.GET,
    description: 'Read the full configuration and Markdown instructions of one Codingns4DSH custom Agent role by slug. Always inspect the current role before calling agent_role_update.',
    parameters: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description: 'Existing role slug (e.g. "lead", "reviewer", "researcher").',
        },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  },
  {
    name: AGENT_ROLE_TOOL_NAMES.UPDATE,
    description: 'Propose an update to an existing Codingns4DSH custom Agent role by slug. Only supply fields that should change (pass empty string "" on optional model fields to clear them). Every update opens a confirmation popup for the user to inspect the diff and explicitly approve or reject before saving. If rejected or cancelled, stop and report back without retrying.',
    parameters: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description: 'Existing role slug to update.',
        },
        name: {
          type: 'string',
          description: 'Updated display name.',
        },
        description: {
          type: 'string',
          description: 'Updated short description shown on role cards and @Role delegation summaries.',
        },
        avatar: {
          type: 'string',
          description: 'Updated avatar identifier ("builtin:<id>" or "custom:<filename>").',
        },
        accentColor: {
          type: 'string',
          enum: [...ROLE_ACCENT_COLORS],
          description: 'Updated badge accent color.',
        },
        adapterId: {
          type: 'string',
          description: 'Updated default adapter ID (e.g. "dsh", "codex", "claude-code").',
        },
        providerId: {
          type: 'string',
          description: 'Updated default provider ID, or empty string "" to clear.',
        },
        modelId: {
          type: 'string',
          description: 'Updated default model ID, or empty string "" to clear.',
        },
        effortId: {
          type: 'string',
          description: 'Updated reasoning effort ID, or empty string "" to clear.',
        },
        serviceTierId: {
          type: 'string',
          description: 'Updated service tier ID, or empty string "" to clear.',
        },
        instructions: {
          type: 'string',
          description: 'Updated full Markdown role instructions body (without YAML frontmatter).',
        },
        reason: {
          type: 'string',
          description: 'Short explanation shown in the user confirmation popup describing why this role is being updated.',
        },
      },
      required: ['slug'],
      additionalProperties: false,
    },
  },
] as const

export const ROLE_AVATAR_HTTP_PATH = '/api/codingns/roles/avatar'

/** External CLI adapters whose drivers emit `image-artifact` events for AI avatar generation. */
export const ROLE_AVATAR_IMAGE_ADAPTER_IDS = [
  'doubao',
  'codex',
  'grok',
  'antigravity',
  'claude-code',
] as const

export type RoleAvatarImageAdapterId = typeof ROLE_AVATAR_IMAGE_ADAPTER_IDS[number]

export const ROLE_ACCENT_PALETTE: Readonly<Record<RoleAccentColor, {
  readonly bg: string
  readonly border: string
  readonly accent: string
  readonly accentEnd: string
  readonly pillBg: string
  readonly pillText: string
}>> = {
  stone: { bg: '#f5f3ff', border: '#ddd6fe', accent: '#7c3aed', accentEnd: '#6366f1', pillBg: '#ede9fe', pillText: '#5b21b6' },
  rose: { bg: '#fff1f2', border: '#fecdd3', accent: '#e11d48', accentEnd: '#ec4899', pillBg: '#ffe4e6', pillText: '#be123c' },
  mist: { bg: '#eff6ff', border: '#bfdbfe', accent: '#2563eb', accentEnd: '#4f46e5', pillBg: '#dbeafe', pillText: '#1d4ed8' },
  sage: { bg: '#ecfdf5', border: '#a7f3d0', accent: '#059669', accentEnd: '#10b981', pillBg: '#d1fae5', pillText: '#047857' },
  amber: { bg: '#fffbeb', border: '#fde68a', accent: '#d97706', accentEnd: '#f59e0b', pillBg: '#fef3c7', pillText: '#b45309' },
  aqua: { bg: '#ecfeff', border: '#a5f3fc', accent: '#0891b2', accentEnd: '#0d9488', pillBg: '#cffafe', pillText: '#0e7490' },
}

/** Immutable visual identity frozen onto a session when bound to a Role. */
export interface SessionRoleSnapshot {
  readonly slug: string
  readonly name: string
  readonly avatar: RoleAvatar
  readonly accentColor: RoleAccentColor
}

/** Declarative global Role configuration persisted as `<slug>.md`. */
export interface AgentRole extends SessionRoleSnapshot {
  readonly description: string
  readonly adapterId: string
  readonly providerId?: string
  readonly modelId?: string
  readonly effortId?: string
  readonly serviceTierId?: string
  readonly instructions: string
  readonly updatedAt: string
}

export interface SaveAgentRoleInput {
  readonly slug?: string
  readonly name: string
  readonly description: string
  readonly avatar: RoleAvatar
  readonly accentColor: RoleAccentColor
  readonly adapterId: string
  readonly providerId?: string
  readonly modelId?: string
  readonly effortId?: string
  readonly serviceTierId?: string
  readonly instructions: string
}

export interface RoleFileDiagnostic {
  readonly file: string
  readonly reason: string
}

export interface RolesListResult {
  readonly roles: readonly AgentRole[]
  readonly diagnostics: readonly RoleFileDiagnostic[]
  readonly directory: string
  readonly revision: number
}

export interface RolesGetResult {
  readonly role: AgentRole | null
}

export interface RolesSaveResult {
  readonly role: AgentRole
  readonly revision: number
}

export interface RolesDeleteResult {
  readonly deleted: boolean
  readonly revision: number
}

export interface RoleAvatarUploadRequest {
  readonly filename: string
  readonly dataBase64: string
}

export interface RoleAvatarUploadResult {
  readonly avatar: CustomRoleAvatar
  readonly url: string
}

export interface RoleAvatarGenerateRequest {
  readonly name: string
  readonly description?: string
  readonly accentColor?: RoleAccentColor
  readonly stylePrompt?: string
  /** Optional explicit prompt sent to the selected image-generation engine. */
  readonly prompt?: string
  /** Omit or `'llm'` for fast native SVG generation; pass an image-capable adapter ID to generate via CLI adapter. */
  readonly adapterId?: string
  /** Optional model override when generating via a CLI adapter. */
  readonly modelId?: string
  readonly model?: NativeLlmModel
}

export interface RoleAvatarGenerateResult {
  readonly avatar: CustomRoleAvatar
  readonly url: string
  readonly model: NativeLlmModel
  readonly adapterId?: string
  readonly source?: 'llm-svg' | 'adapter-image'
}

export interface RoleInstructionsGenerateRequest {
  readonly name: string
  readonly description?: string
  readonly adapterId?: string
  readonly existingInstructions?: string
  readonly locale?: string
  readonly model?: NativeLlmModel
}

export interface RoleInstructionsGenerateResult {
  readonly instructions: string
  readonly model: NativeLlmModel
}

export type RoleUpdateFieldName =
  | 'name'
  | 'description'
  | 'avatar'
  | 'accentColor'
  | 'adapterId'
  | 'providerId'
  | 'modelId'
  | 'effortId'
  | 'serviceTierId'
  | 'instructions'

export interface RoleUpdateFieldDiff {
  readonly field: RoleUpdateFieldName
  readonly before: string
  readonly after: string
}

export interface RoleUpdateApprovalRequest {
  readonly requestId: string
  readonly slug: string
  readonly sessionId?: string
  readonly adapterId?: string
  readonly reason?: string
  readonly before: AgentRole
  readonly after: AgentRole
  readonly changes: readonly RoleUpdateFieldDiff[]
  readonly createdAt: string
  readonly expiresAt: string
}

export type RoleUpdateApprovalDecision = 'approve' | 'reject'

export interface RoleUpdateApprovalPendingResult {
  readonly requests: readonly RoleUpdateApprovalRequest[]
  readonly revision: number
}

export interface RoleUpdateApprovalWatchRequest {
  readonly sinceRevision?: number
  readonly waitMs?: number
}

export interface RoleUpdateApprovalResolveRequest {
  readonly requestId: string
  readonly decision: RoleUpdateApprovalDecision
  readonly note?: string
}

export interface RoleUpdateApprovalResolveResult {
  readonly resolved: boolean
  readonly status: 'approved' | 'rejected' | 'not_found'
  readonly role?: AgentRole
}

export interface RoleApprovalChangedEvent {
  readonly type: 'requested' | 'resolved'
  readonly requestId: string
  readonly request?: RoleUpdateApprovalRequest
  readonly outcome?: 'approved' | 'rejected' | 'cancelled' | 'expired'
}

export interface AgentRoleToolResult {
  readonly ok: boolean
  readonly errorCode?: string
  readonly message?: string
  readonly [key: string]: unknown
}

const ROLE_DIFF_FIELDS: readonly RoleUpdateFieldName[] = [
  'name',
  'description',
  'avatar',
  'accentColor',
  'adapterId',
  'providerId',
  'modelId',
  'effortId',
  'serviceTierId',
  'instructions',
] as const

/** Compute field-level diffs between the current role and a validated candidate update. */
export function computeRoleUpdateChanges(
  before: AgentRole,
  after: AgentRole,
): readonly RoleUpdateFieldDiff[] {
  const diffs: RoleUpdateFieldDiff[] = []
  for (const field of ROLE_DIFF_FIELDS) {
    const prev = before[field] ?? ''
    const next = after[field] ?? ''
    if (prev !== next) {
      diffs.push({ field, before: prev, after: next })
    }
  }
  return diffs
}

export function isValidRoleSlug(value: unknown): value is string {
  return typeof value === 'string' && ROLE_SLUG_PATTERN.test(value)
}

export function isRoleAccentColor(value: unknown): value is RoleAccentColor {
  return typeof value === 'string' && (ROLE_ACCENT_COLORS as readonly string[]).includes(value)
}

export function isBuiltinRoleAvatar(value: unknown): value is BuiltinRoleAvatar {
  if (typeof value !== 'string' || !value.startsWith('builtin:')) return false
  const id = value.slice('builtin:'.length)
  return (BUILTIN_ROLE_AVATAR_IDS as readonly string[]).includes(id)
}

export function isCustomRoleAvatar(value: unknown): value is CustomRoleAvatar {
  if (typeof value !== 'string' || !value.startsWith('custom:')) return false
  const filename = value.slice('custom:'.length)
  return ROLE_AVATAR_FILENAME_PATTERN.test(filename)
}

export function isRoleAvatar(value: unknown): value is RoleAvatar {
  return isBuiltinRoleAvatar(value) || isCustomRoleAvatar(value)
}

export function isRoleAvatarImageAdapterId(value: unknown): value is RoleAvatarImageAdapterId {
  return typeof value === 'string' && (ROLE_AVATAR_IMAGE_ADAPTER_IDS as readonly string[]).includes(value)
}

export function isValidRoleModel(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= ROLE_MODEL_MAX_CHARS
    && !/\p{Cc}/u.test(value)
}

export function roleAvatarUrl(avatar: RoleAvatar): string {
  if (isBuiltinRoleAvatar(avatar)) {
    const id = avatar.slice('builtin:'.length) as BuiltinRoleAvatarId
    const asset = BUILTIN_ROLE_AVATAR_ASSETS[id]
    if (asset !== undefined) {
      return asset.dataUrl
    }
  }
  return `${ROLE_AVATAR_HTTP_PATH}?avatar=${encodeURIComponent(avatar)}`
}

export function createRoleSnapshot(role: Pick<AgentRole, 'slug' | 'name' | 'avatar' | 'accentColor'>): SessionRoleSnapshot {
  return {
    slug: role.slug,
    name: role.name.trim(),
    avatar: role.avatar,
    accentColor: role.accentColor,
  }
}

export function parseSessionRoleSnapshot(value: unknown): SessionRoleSnapshot | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (!isValidRoleSlug(record.slug)) return undefined
  if (typeof record.name !== 'string' || record.name.trim() === '') return undefined
  if (!isRoleAvatar(record.avatar)) return undefined
  if (!isRoleAccentColor(record.accentColor)) return undefined
  return {
    slug: record.slug,
    name: record.name.trim(),
    avatar: record.avatar,
    accentColor: record.accentColor,
  }
}

export function sameRoleSnapshot(
  left: SessionRoleSnapshot | undefined,
  right: SessionRoleSnapshot | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.slug === right.slug
    && left.name === right.name
    && left.avatar === right.avatar
    && left.accentColor === right.accentColor
}

/** Format role instructions into a structured, unambiguous prompt block. */
export function formatRoleInstructions(role: Pick<AgentRole, 'slug' | 'name' | 'instructions'>): string {
  const escapedName = role.name
    .trim()
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
  return `<codingns_role slug="${role.slug}" name="${escapedName}">\n${role.instructions.trim()}\n</codingns_role>`
}

/** Generate a safe slug from a role display name when the caller does not provide one. */
export function deriveRoleSlug(name: string, existingSlugs: ReadonlySet<string> = new Set()): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
  const base = ascii !== '' && ROLE_SLUG_PATTERN.test(ascii) ? ascii : 'role'
  if (!existingSlugs.has(base)) return base
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base.slice(0, 56)}-${suffix}`
    if (!existingSlugs.has(candidate)) return candidate
  }
  return `${base.slice(0, 48)}-${Date.now().toString(36)}`
}
