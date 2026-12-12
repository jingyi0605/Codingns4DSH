import type { NativeLlmTextAdapter } from '../../dsh-capabilities/host/llm-text-adapter.js'
import {
  roleAvatarUrl,
  type AgentRole,
  type RoleAvatarGenerateRequest,
  type RoleAvatarGenerateResult,
  type RoleInstructionsGenerateRequest,
  type RoleInstructionsGenerateResult,
  type RoleAvatarUploadRequest,
  type RoleAvatarUploadResult,
  type RolesDeleteResult,
  type RolesListResult,
  type RolesSaveResult,
  type SaveAgentRoleInput,
} from '../../shared/contracts/agent-role.js'
import { CodingNsRpcError } from '../rpc-table.js'
import { generateRoleAvatar, type RoleAvatarAdapterRunner } from './avatar-generator.js'
import { generateRoleInstructions } from './instructions-generator.js'
import { RoleStore, type RoleStoreOptions } from './store.js'

export interface AgentRoleServiceOptions extends RoleStoreOptions {
  readonly llmText?: () => NativeLlmTextAdapter | undefined
  readonly avatarAdapterRunner?: () => RoleAvatarAdapterRunner | undefined
}

/**
 * Host-owned Custom Agent Role service.
 *
 * Maintains an in-memory map synchronized with `RoleStore` so hot-path consumers
 * (like `session.prompt-assembly` and `delegation-mention-rewrite`) can resolve
 * roles synchronously without redundant disk I/O.
 */
export class AgentRoleService {
  readonly store: RoleStore
  private readonly llmText: () => NativeLlmTextAdapter | undefined
  private readonly avatarAdapterRunner: () => RoleAvatarAdapterRunner | undefined
  private readonly cache = new Map<string, AgentRole>()
  private cacheLoaded = false

  constructor(options: AgentRoleServiceOptions = {}) {
    this.store = new RoleStore(options)
    this.llmText = options.llmText ?? (() => undefined)
    this.avatarAdapterRunner = options.avatarAdapterRunner ?? (() => undefined)
  }

  /** Fast synchronous lookup for hot paths after `list()` or `refresh()` has run. */
  getCached(slug: string): AgentRole | undefined {
    return this.cache.get(slug.trim())
  }

  listCached(): readonly AgentRole[] {
    return [...this.cache.values()]
  }

  async refresh(locale?: string): Promise<RolesListResult> {
    const result = await this.store.list(locale)
    this.cache.clear()
    for (const role of result.roles) {
      this.cache.set(role.slug, role)
    }
    this.cacheLoaded = true
    return result
  }

  async list(locale?: string): Promise<RolesListResult> {
    return this.refresh(locale)
  }

  async get(slug: string): Promise<AgentRole | null> {
    if (!this.cacheLoaded) {
      await this.refresh()
    }
    const role = await this.store.get(slug)
    if (role === null) {
      this.cache.delete(slug.trim())
      return null
    }
    this.cache.set(role.slug, role)
    return role
  }

  async save(input: SaveAgentRoleInput): Promise<RolesSaveResult> {
    try {
      const saved = await this.store.save(input)
      this.cache.set(saved.role.slug, saved.role)
      return saved
    } catch (error) {
      throw new CodingNsRpcError(
        'ROLE_INVALID_INPUT',
        error instanceof Error ? error.message : 'Invalid role configuration.',
      )
    }
  }

  async delete(slug: string): Promise<RolesDeleteResult> {
    const result = await this.store.delete(slug)
    if (result.deleted) {
      this.cache.delete(slug.trim())
    }
    return result
  }

  async uploadAvatar(request: RoleAvatarUploadRequest): Promise<RoleAvatarUploadResult> {
    const filename = typeof request.filename === 'string' ? request.filename.trim() : ''
    const dataBase64 = typeof request.dataBase64 === 'string' ? request.dataBase64.trim() : ''
    if (dataBase64 === '') {
      throw new CodingNsRpcError('ROLE_AVATAR_INVALID_REQUEST', 'Avatar upload payload cannot be empty.')
    }
    const cleaned = dataBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/iu, '')
    const bytes = Buffer.from(cleaned, 'base64')
    try {
      const avatar = await this.store.saveUploadedAvatar(filename, bytes)
      return { avatar, url: roleAvatarUrl(avatar) }
    } catch (error) {
      throw new CodingNsRpcError(
        'ROLE_AVATAR_INVALID_IMAGE',
        error instanceof Error ? error.message : 'Invalid avatar image upload.',
      )
    }
  }

  async generateAvatar(
    request: RoleAvatarGenerateRequest,
    signal: AbortSignal,
  ): Promise<RoleAvatarGenerateResult> {
    return generateRoleAvatar(this.llmText(), this.store, request, signal, this.avatarAdapterRunner())
  }

  async generateInstructions(
    request: RoleInstructionsGenerateRequest,
    signal: AbortSignal,
  ): Promise<RoleInstructionsGenerateResult> {
    return generateRoleInstructions(this.llmText(), request, signal)
  }
}
