import { randomUUID } from 'node:crypto'
import type { TeamAgent } from '../../dsh-capabilities/host/agent-team-adapter.js'
import { sessionIdOf } from '../../dsh-capabilities/host/agent-team-adapter.js'
import {
  AGENT_ROLE_TOOL_NAMES,
  AGENT_ROLE_TOOL_SCHEMAS,
  ROLE_UPDATE_APPROVAL_TIMEOUT_MS,
  ROLE_UPDATE_REASON_MAX_CHARS,
  computeRoleUpdateChanges,
  isValidRoleSlug,
  type AgentRole,
  type AgentRoleToolResult,
  type RoleApprovalChangedEvent,
  type RoleUpdateApprovalRequest,
  type RoleUpdateApprovalResolveRequest,
  type RoleUpdateApprovalResolveResult,
  type RoleUpdateFieldDiff,
  type SaveAgentRoleInput,
} from '../../shared/contracts/agent-role.js'
import type { AgentRoleBridgeAccess, AgentRoleBridgeRequest } from '../cli-bridge/agent-role-bridge-holder.js'
import { CodingNsRpcError } from '../rpc-table.js'
import type { AgentRoleService } from './service.js'
import { validateRoleInput } from './store.js'

const NATIVE_ROLE_TOOL_TIMEOUT_MS = 260_000

const UPDATABLE_FIELDS = [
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

type RoleApprovalResolution =
  | { readonly outcome: 'approved'; readonly role: AgentRole }
  | { readonly outcome: 'rejected'; readonly note?: string }
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'expired' }
  | { readonly outcome: 'save_error'; readonly errorCode: string; readonly message: string }

interface PendingApprovalEntry {
  readonly request: RoleUpdateApprovalRequest
  readonly saveInput: SaveAgentRoleInput
  readonly resolveWaiter: (resolution: RoleApprovalResolution) => void
  readonly cleanup: () => void
}

export interface RoleUpdateApprovalCoordinatorOptions {
  readonly timeoutMs?: number
  readonly onChanged?: (event: RoleApprovalChangedEvent) => void
}

/**
 * Host-owned approval gate for Agent-initiated role configuration updates.
 *
 * Every mutation pauses here until the user explicitly approves or rejects it in the
 * confirmation popup. Neither session auto-approval presets nor external CLI adapter
 * flags can bypass this gate.
 */
export class RoleUpdateApprovalCoordinator {
  private readonly service: AgentRoleService
  private readonly timeoutMs: number
  private readonly onChanged: ((event: RoleApprovalChangedEvent) => void) | undefined
  private readonly pending = new Map<string, PendingApprovalEntry>()
  private readonly revisionWaiters = new Set<() => void>()
  private revision = 1
  private disposed = false

  constructor(service: AgentRoleService, options: RoleUpdateApprovalCoordinatorOptions = {}) {
    this.service = service
    this.timeoutMs = options.timeoutMs ?? ROLE_UPDATE_APPROVAL_TIMEOUT_MS
    this.onChanged = options.onChanged
  }

  get currentRevision(): number {
    return this.revision
  }

  listPending(): readonly RoleUpdateApprovalRequest[] {
    return [...this.pending.values()].map((entry) => entry.request)
  }

  waitForChange(options: {
    readonly sinceRevision?: number
    readonly waitMs?: number
    readonly signal?: AbortSignal
  } = {}): Promise<{ readonly requests: readonly RoleUpdateApprovalRequest[]; readonly revision: number }> {
    const sinceRevision = typeof options.sinceRevision === 'number' && Number.isFinite(options.sinceRevision)
      ? Math.trunc(options.sinceRevision)
      : undefined
    const waitMs = Math.max(100, Math.min(25_000, typeof options.waitMs === 'number' && Number.isFinite(options.waitMs) ? Math.trunc(options.waitMs) : 25_000))
    if (this.disposed || options.signal?.aborted || sinceRevision === undefined || sinceRevision !== this.revision) {
      return Promise.resolve({ requests: this.listPending(), revision: this.revision })
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.revisionWaiters.delete(finish)
        options.signal?.removeEventListener('abort', finish)
        resolve({ requests: this.listPending(), revision: this.revision })
      }
      const timer = setTimeout(finish, waitMs)
      timer.unref?.()
      this.revisionWaiters.add(finish)
      options.signal?.addEventListener('abort', finish, { once: true })
    })
  }

  requestApproval(input: {
    readonly sessionId?: string
    readonly adapterId?: string
    readonly reason?: string
    readonly before: AgentRole
    readonly after: AgentRole
    readonly changes: readonly RoleUpdateFieldDiff[]
    readonly saveInput: SaveAgentRoleInput
    readonly signal?: AbortSignal
  }): Promise<RoleApprovalResolution> {
    if (this.disposed || input.signal?.aborted) {
      return Promise.resolve({ outcome: 'cancelled' })
    }
    const requestId = randomUUID()
    const now = Date.now()
    const request: RoleUpdateApprovalRequest = {
      requestId,
      slug: input.before.slug,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.adapterId ? { adapterId: input.adapterId } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      before: input.before,
      after: input.after,
      changes: input.changes,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.timeoutMs).toISOString(),
    }

    return new Promise<RoleApprovalResolution>((resolve) => {
      let settled = false
      const settle = (
        resolution: RoleApprovalResolution,
        emitOutcome?: 'approved' | 'rejected' | 'cancelled' | 'expired',
      ): void => {
        if (settled) return
        settled = true
        entry.cleanup()
        this.pending.delete(requestId)
        if (emitOutcome !== undefined) {
          this.emitChanged({ type: 'resolved', requestId, outcome: emitOutcome })
        }
        resolve(resolution)
      }

      const onAbort = (): void => {
        settle({ outcome: 'cancelled' }, 'cancelled')
      }
      const timer = setTimeout(() => {
        settle({ outcome: 'expired' }, 'expired')
      }, this.timeoutMs)
      timer.unref?.()

      if (input.signal !== undefined) {
        input.signal.addEventListener('abort', onAbort, { once: true })
      }

      const entry: PendingApprovalEntry = {
        request,
        saveInput: input.saveInput,
        resolveWaiter: (resolution) => {
          const outcome = resolution.outcome === 'save_error' ? 'cancelled' : resolution.outcome
          settle(resolution, outcome)
        },
        cleanup: () => {
          clearTimeout(timer)
          if (input.signal !== undefined) {
            input.signal.removeEventListener('abort', onAbort)
          }
        },
      }

      this.pending.set(requestId, entry)
      this.emitChanged({ type: 'requested', requestId, request })
    })
  }

  async resolve(input: RoleUpdateApprovalResolveRequest): Promise<RoleUpdateApprovalResolveResult> {
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    const decision = input.decision
    if (requestId === '' || (decision !== 'approve' && decision !== 'reject')) {
      throw new CodingNsRpcError('ROLE_APPROVAL_INVALID_REQUEST', 'requestId and valid decision ("approve" or "reject") are required.')
    }
    const entry = this.pending.get(requestId)
    if (entry === undefined) {
      return { resolved: false, status: 'not_found' }
    }
    // Remove immediately to prevent duplicate approve/reject races while persisting.
    entry.cleanup()
    this.pending.delete(requestId)

    if (decision === 'reject') {
      const note = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim().slice(0, ROLE_UPDATE_REASON_MAX_CHARS) : undefined
      entry.resolveWaiter({ outcome: 'rejected', ...(note ? { note } : {}) })
      return { resolved: true, status: 'rejected' }
    }

    const latest = await this.service.get(entry.request.slug)
    if (latest === null) {
      const message = `Role "${entry.request.slug}" no longer exists.`
      entry.resolveWaiter({ outcome: 'save_error', errorCode: 'ROLE_NOT_FOUND', message })
      throw new CodingNsRpcError('ROLE_NOT_FOUND', message)
    }
    if (latest.updatedAt !== entry.request.before.updatedAt) {
      const message = `Role "${entry.request.slug}" was modified while waiting for approval. Please re-read it before proposing another update.`
      entry.resolveWaiter({ outcome: 'save_error', errorCode: 'ROLE_UPDATE_CONFLICT', message })
      throw new CodingNsRpcError('ROLE_UPDATE_CONFLICT', message)
    }

    try {
      const saved = await this.service.save(entry.saveInput)
      entry.resolveWaiter({ outcome: 'approved', role: saved.role })
      return { resolved: true, status: 'approved', role: saved.role }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to save approved role update.'
      entry.resolveWaiter({ outcome: 'save_error', errorCode: 'ROLE_SAVE_FAILED', message })
      throw error instanceof CodingNsRpcError
        ? error
        : new CodingNsRpcError('ROLE_SAVE_FAILED', message)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const entry of [...this.pending.values()]) {
      entry.resolveWaiter({ outcome: 'cancelled' })
    }
    this.pending.clear()
    for (const wake of [...this.revisionWaiters]) wake()
    this.revisionWaiters.clear()
  }

  private emitChanged(event: RoleApprovalChangedEvent): void {
    this.revision += 1
    for (const wake of [...this.revisionWaiters]) wake()
    try {
      this.onChanged?.(event)
    } catch {
      // Listener errors must never break approval state transitions.
    }
  }
}

export class AgentRoleToolExecutor implements AgentRoleBridgeAccess {
  private readonly service: AgentRoleService
  private readonly approvals: RoleUpdateApprovalCoordinator

  constructor(service: AgentRoleService, approvals: RoleUpdateApprovalCoordinator) {
    this.service = service
    this.approvals = approvals
  }

  async execute(request: AgentRoleBridgeRequest): Promise<AgentRoleToolResult> {
    switch (request.toolName) {
      case AGENT_ROLE_TOOL_NAMES.LIST:
        return this.executeList()
      case AGENT_ROLE_TOOL_NAMES.GET:
        return this.executeGet(request.args)
      case AGENT_ROLE_TOOL_NAMES.UPDATE:
        return this.executeUpdate(request)
      default:
        return { ok: false, errorCode: 'ROLE_TOOL_UNKNOWN', message: `Unknown agent role tool: ${String(request.toolName)}` }
    }
  }

  private async executeList(): Promise<AgentRoleToolResult> {
    const listed = await this.service.list()
    return {
      ok: true,
      count: listed.roles.length,
      roles: listed.roles.map((role) => ({
        slug: role.slug,
        name: role.name,
        description: role.description,
        avatar: role.avatar,
        accentColor: role.accentColor,
        adapterId: role.adapterId,
        ...(role.providerId ? { providerId: role.providerId } : {}),
        ...(role.modelId ? { modelId: role.modelId } : {}),
        ...(role.effortId ? { effortId: role.effortId } : {}),
        ...(role.serviceTierId ? { serviceTierId: role.serviceTierId } : {}),
        updatedAt: role.updatedAt,
      })),
    }
  }

  private async executeGet(args: Record<string, unknown>): Promise<AgentRoleToolResult> {
    const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
    if (!isValidRoleSlug(slug)) {
      return { ok: false, errorCode: 'ROLE_INVALID_SLUG', message: 'A valid role slug is required.' }
    }
    const role = await this.service.get(slug)
    if (role === null) {
      return { ok: false, errorCode: 'ROLE_NOT_FOUND', message: `Role "${slug}" does not exist.` }
    }
    return { ok: true, role }
  }

  private async executeUpdate(request: AgentRoleBridgeRequest): Promise<AgentRoleToolResult> {
    const args = request.args
    const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
    if (!isValidRoleSlug(slug)) {
      return { ok: false, errorCode: 'ROLE_INVALID_SLUG', message: 'A valid existing role slug is required.' }
    }
    const existing = await this.service.get(slug)
    if (existing === null) {
      return { ok: false, errorCode: 'ROLE_NOT_FOUND', message: `Role "${slug}" does not exist. Only existing roles can be updated.` }
    }

    const hasAnyUpdate = UPDATABLE_FIELDS.some((field) => args[field] !== undefined)
    if (!hasAnyUpdate) {
      return { ok: false, errorCode: 'ROLE_UPDATE_EMPTY', message: 'Provide at least one role field to update.' }
    }

    let saveInput: SaveAgentRoleInput
    let candidate: AgentRole
    try {
      saveInput = mergeRolePatch(existing, args)
      candidate = validateRoleInput(existing.slug, saveInput)
    } catch (error) {
      return {
        ok: false,
        errorCode: 'ROLE_INVALID_INPUT',
        message: error instanceof Error ? error.message : 'Invalid role update parameters.',
      }
    }

    const changes = computeRoleUpdateChanges(existing, candidate)
    if (changes.length === 0) {
      return {
        ok: true,
        unchanged: true,
        role: existing,
        changes: [],
        message: 'No effective changes detected for this role.',
      }
    }

    const rawReason = typeof args.reason === 'string' ? args.reason.trim() : ''
    if (rawReason.length > ROLE_UPDATE_REASON_MAX_CHARS) {
      return {
        ok: false,
        errorCode: 'ROLE_INVALID_INPUT',
        message: `Update reason must be at most ${ROLE_UPDATE_REASON_MAX_CHARS} characters.`,
      }
    }

    const resolution = await this.approvals.requestApproval({
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.adapterId ? { adapterId: request.adapterId } : {}),
      ...(rawReason !== '' ? { reason: rawReason } : {}),
      before: existing,
      after: candidate,
      changes,
      saveInput,
      ...(request.signal ? { signal: request.signal } : {}),
    })

    switch (resolution.outcome) {
      case 'approved':
        return {
          ok: true,
          approved: true,
          role: resolution.role,
          changes,
        }
      case 'rejected':
        return {
          ok: false,
          errorCode: 'ROLE_UPDATE_REJECTED',
          message: resolution.note
            ? `User rejected the role update: ${resolution.note}`
            : 'User rejected the role update request in the confirmation popup.',
        }
      case 'expired':
        return {
          ok: false,
          errorCode: 'ROLE_UPDATE_TIMEOUT',
          message: 'Role update confirmation popup timed out waiting for user approval.',
        }
      case 'cancelled':
        return {
          ok: false,
          errorCode: 'ROLE_UPDATE_CANCELLED',
          message: 'Role update request was cancelled before user confirmation.',
        }
      case 'save_error':
        return {
          ok: false,
          errorCode: resolution.errorCode,
          message: resolution.message,
        }
    }
  }
}

/** Build native DSH tool definitions backed by `AgentRoleToolExecutor`. */
export function createNativeAgentRoleTools(executor: Pick<AgentRoleToolExecutor, 'execute'>): readonly Record<string, unknown>[] {
  return AGENT_ROLE_TOOL_SCHEMAS.map((schema) => ({
    name: schema.name,
    description: schema.description,
    parameters: schema.parameters,
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, result: unknown) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    timeoutMs: NATIVE_ROLE_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => schema.name !== AGENT_ROLE_TOOL_NAMES.UPDATE,
    async execute(input: unknown, exec: { readonly agent?: TeamAgent; readonly signal?: AbortSignal }) {
      const sessionId = exec.agent ? sessionIdOf(exec.agent) : ''
      const args = typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
      return executor.execute({
        sessionId,
        adapterId: 'dsh',
        toolName: schema.name,
        args,
        ...(exec.signal ? { signal: exec.signal } : {}),
      })
    },
  }))
}

function mergeRolePatch(existing: AgentRole, args: Record<string, unknown>): SaveAgentRoleInput {
  const stringField = (key: 'name' | 'description' | 'avatar' | 'accentColor' | 'adapterId' | 'instructions', fallback: string): string => {
    const raw = args[key]
    if (raw === undefined) return fallback
    if (typeof raw !== 'string') {
      throw new Error(`Role field "${key}" must be a string.`)
    }
    return raw
  }
  const optionalField = (key: 'providerId' | 'modelId' | 'effortId' | 'serviceTierId', fallback: string | undefined): string | undefined => {
    const raw = args[key]
    if (raw === undefined) return fallback
    if (typeof raw !== 'string') {
      throw new Error(`Role field "${key}" must be a string.`)
    }
    return raw.trim() === '' ? undefined : raw
  }

  const providerId = optionalField('providerId', existing.providerId)
  const modelId = optionalField('modelId', existing.modelId)
  const effortId = optionalField('effortId', existing.effortId)
  const serviceTierId = optionalField('serviceTierId', existing.serviceTierId)

  return {
    slug: existing.slug,
    name: stringField('name', existing.name),
    description: stringField('description', existing.description),
    avatar: stringField('avatar', existing.avatar) as AgentRole['avatar'],
    accentColor: stringField('accentColor', existing.accentColor) as AgentRole['accentColor'],
    adapterId: stringField('adapterId', existing.adapterId),
    ...(providerId === undefined ? {} : { providerId }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(effortId === undefined ? {} : { effortId }),
    ...(serviceTierId === undefined ? {} : { serviceTierId }),
    instructions: stringField('instructions', existing.instructions),
  }
}
