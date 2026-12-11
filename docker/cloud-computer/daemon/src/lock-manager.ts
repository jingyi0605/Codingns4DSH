import { randomUUID } from 'node:crypto'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_LOCK_TTL_MS,
  CLOUD_COMPUTER_USER_HEARTBEAT_TIMEOUT_MS,
  DaemonHttpError,
  type SessionLockActorType,
  type SessionLockMode,
  type SessionLockState,
} from './contracts.js'

export type ActiveOperationKind =
  | 'desktop'
  | 'browser'
  | 'terminal_exec'
  | 'pty'
  | 'file'

export interface ActiveOperationRecord {
  readonly id: string
  readonly kind: ActiveOperationKind
  readonly holderId: string
  readonly abort: () => Promise<void> | void
}

export interface LockActionInput {
  readonly sessionId: string
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly mode: 'acquire' | 'renew' | 'takeover'
  readonly expectedRevision?: number
  readonly activity?: boolean
}

export interface LockReleaseInput {
  readonly sessionId: string
  readonly actorId: string
  readonly expectedRevision?: number
}

export interface WriteAccessInput {
  readonly sessionId: string
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
}

export interface LockManagerOptions {
  readonly lockTtlMs?: number
  readonly userHeartbeatTimeoutMs?: number
  readonly now?: () => number
  readonly onLockChanged?: (sessionId: string, lock: SessionLockState) => void
}

interface InternalLockEntry {
  mode: SessionLockMode
  holderId: string | null
  holderLabel: string | null
  revision: number
  acquiredAtMs: number | null
  lastActivityAtMs: number | null
  lastHeartbeatAtMs: number | null
  expiresAtMs: number | null
  activeOps: Map<string, ActiveOperationRecord>
}

export function normalizeHolderId(actorType: SessionLockActorType, actorId: string): string {
  const prefix = `${actorType}:`
  return actorId.startsWith(prefix) ? actorId : `${prefix}${actorId}`
}

export class LockManager {
  private readonly lockTtlMs: number
  private readonly userHeartbeatTimeoutMs: number
  private readonly now: () => number
  private readonly onLockChanged?: (sessionId: string, lock: SessionLockState) => void
  private readonly entries = new Map<string, InternalLockEntry>()

  constructor(options: LockManagerOptions = {}) {
    this.lockTtlMs = options.lockTtlMs ?? CLOUD_COMPUTER_LOCK_TTL_MS
    this.userHeartbeatTimeoutMs =
      options.userHeartbeatTimeoutMs ?? CLOUD_COMPUTER_USER_HEARTBEAT_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    if (options.onLockChanged !== undefined) {
      this.onLockChanged = options.onLockChanged
    }
  }

  getLock(sessionId: string): SessionLockState {
    const entry = this.getOrCreateEntry(sessionId)
    this.pruneIfExpired(sessionId, entry)
    return this.toPublicState(entry)
  }

  async mutateLock(input: LockActionInput): Promise<SessionLockState> {
    const entry = this.getOrCreateEntry(input.sessionId)
    await this.pruneIfExpiredAsync(input.sessionId, entry)

    if (input.expectedRevision !== undefined && input.expectedRevision !== entry.revision) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH,
        `Lock revision mismatch: expected ${input.expectedRevision}, actual ${entry.revision}`,
        this.toPublicState(entry),
      )
    }

    const fullHolderId = normalizeHolderId(input.actorType, input.actorId)
    const nowMs = this.now()

    if (input.mode === 'takeover') {
      if (input.actorType !== 'user') {
        throw new DaemonHttpError(
          403,
          CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          'Only user viewers can perform takeover',
          this.toPublicState(entry),
        )
      }
      if (entry.mode !== 'idle' && entry.holderId !== fullHolderId) {
        await this.abortActiveOperations(entry, entry.holderId)
      }
      if (entry.holderId !== fullHolderId) {
        entry.revision += 1
        entry.acquiredAtMs = nowMs
      }
      entry.mode = 'user'
      entry.holderId = fullHolderId
      entry.holderLabel = input.actorLabel
      entry.lastHeartbeatAtMs = nowMs
      entry.lastActivityAtMs = nowMs
      this.refreshExpiry(entry, nowMs)
      const state = this.toPublicState(entry)
      this.onLockChanged?.(input.sessionId, state)
      return state
    }

    if (input.mode === 'renew') {
      if (entry.mode === 'idle' || entry.holderId !== fullHolderId) {
        throw new DaemonHttpError(
          409,
          CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
          entry.mode === 'idle'
            ? `Desktop session ${input.sessionId} is idle; lock not held by ${fullHolderId}`
            : `Desktop session ${input.sessionId} is locked by ${entry.holderLabel ?? entry.holderId}`,
          this.toPublicState(entry),
        )
      }
      entry.lastHeartbeatAtMs = nowMs
      if (input.activity === true || entry.mode === 'agent') {
        entry.lastActivityAtMs = nowMs
      }
      this.refreshExpiry(entry, nowMs)
      return this.toPublicState(entry)
    }

    // mode === 'acquire'
    if (entry.mode === 'idle') {
      entry.mode = input.actorType
      entry.holderId = fullHolderId
      entry.holderLabel = input.actorLabel
      entry.revision += 1
      entry.acquiredAtMs = nowMs
      entry.lastHeartbeatAtMs = nowMs
      entry.lastActivityAtMs = nowMs
      this.refreshExpiry(entry, nowMs)
      const state = this.toPublicState(entry)
      this.onLockChanged?.(input.sessionId, state)
      return state
    }

    if (entry.holderId === fullHolderId) {
      entry.lastHeartbeatAtMs = nowMs
      if (input.activity !== false) {
        entry.lastActivityAtMs = nowMs
      }
      this.refreshExpiry(entry, nowMs)
      return this.toPublicState(entry)
    }

    throw new DaemonHttpError(
      409,
      CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
      `Desktop session ${input.sessionId} is locked by ${entry.holderLabel ?? entry.holderId}`,
      this.toPublicState(entry),
    )
  }

  async assertWriteAccess(input: WriteAccessInput): Promise<SessionLockState> {
    const entry = this.getOrCreateEntry(input.sessionId)
    await this.pruneIfExpiredAsync(input.sessionId, entry)

    if (input.expectedRevision !== undefined && input.expectedRevision !== entry.revision) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH,
        `Lock revision mismatch: expected ${input.expectedRevision}, actual ${entry.revision}`,
        this.toPublicState(entry),
      )
    }

    const fullHolderId = normalizeHolderId(input.actorType, input.actorId)
    const nowMs = this.now()

    if (entry.mode === 'idle') {
      if (input.actorType === 'agent') {
        // Auto-acquire exclusive lock for an agent write on an idle session.
        entry.mode = 'agent'
        entry.holderId = fullHolderId
        entry.holderLabel = input.actorLabel
        entry.revision += 1
        entry.acquiredAtMs = nowMs
        entry.lastHeartbeatAtMs = nowMs
        entry.lastActivityAtMs = nowMs
        this.refreshExpiry(entry, nowMs)
        const state = this.toPublicState(entry)
        this.onLockChanged?.(input.sessionId, state)
        return state
      }
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
        `Desktop session ${input.sessionId} is read-only; acquire/takeover lock before writing`,
        this.toPublicState(entry),
      )
    }

    if (entry.holderId !== fullHolderId) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
        `Desktop session ${input.sessionId} is locked by ${entry.holderLabel ?? entry.holderId}`,
        this.toPublicState(entry),
      )
    }

    entry.lastHeartbeatAtMs = nowMs
    entry.lastActivityAtMs = nowMs
    this.refreshExpiry(entry, nowMs)
    return this.toPublicState(entry)
  }

  async release(input: LockReleaseInput): Promise<SessionLockState> {
    const entry = this.getOrCreateEntry(input.sessionId)
    await this.pruneIfExpiredAsync(input.sessionId, entry)

    if (input.expectedRevision !== undefined && input.expectedRevision !== entry.revision) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH,
        `Lock revision mismatch: expected ${input.expectedRevision}, actual ${entry.revision}`,
        this.toPublicState(entry),
      )
    }

    if (entry.mode === 'idle') {
      return this.toPublicState(entry)
    }

    const actorVariants = new Set([
      input.actorId,
      normalizeHolderId('agent', input.actorId),
      normalizeHolderId('user', input.actorId),
    ])
    if (!entry.holderId || !actorVariants.has(entry.holderId)) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
        `Cannot release lock held by ${entry.holderLabel ?? entry.holderId}`,
        this.toPublicState(entry),
      )
    }

    await this.resetToIdle(input.sessionId, entry, entry.holderId)
    return this.toPublicState(entry)
  }

  registerActiveOperation(
    sessionId: string,
    holderId: string,
    kind: ActiveOperationKind,
    abort: () => Promise<void> | void,
  ): () => void {
    const entry = this.getOrCreateEntry(sessionId)
    const id = randomUUID()
    entry.activeOps.set(id, { id, kind, holderId, abort })
    return () => {
      entry.activeOps.delete(id)
    }
  }

  isHolderActive(sessionId: string, actorType: SessionLockActorType, actorId: string): boolean {
    const lock = this.getLock(sessionId)
    return lock.mode === actorType && lock.holderId === normalizeHolderId(actorType, actorId)
  }

  async forceReleaseAll(): Promise<void> {
    for (const [sessionId, entry] of this.entries) {
      await this.abortActiveOperations(entry, null)
      if (entry.mode !== 'idle') {
        entry.mode = 'idle'
        entry.holderId = null
        entry.holderLabel = null
        entry.revision += 1
        entry.acquiredAtMs = null
        entry.lastActivityAtMs = null
        entry.lastHeartbeatAtMs = null
        entry.expiresAtMs = null
        this.onLockChanged?.(sessionId, this.toPublicState(entry))
      }
    }
  }

  deleteSession(sessionId: string): void {
    this.entries.delete(sessionId)
  }

  private getOrCreateEntry(sessionId: string): InternalLockEntry {
    let entry = this.entries.get(sessionId)
    if (!entry) {
      entry = {
        mode: 'idle',
        holderId: null,
        holderLabel: null,
        revision: 0,
        acquiredAtMs: null,
        lastActivityAtMs: null,
        lastHeartbeatAtMs: null,
        expiresAtMs: null,
        activeOps: new Map(),
      }
      this.entries.set(sessionId, entry)
    }
    return entry
  }

  private refreshExpiry(entry: InternalLockEntry, nowMs: number): void {
    if (entry.mode === 'agent') {
      entry.expiresAtMs = nowMs + this.lockTtlMs
      return
    }
    if (entry.mode === 'user') {
      const heartbeatDeadline = (entry.lastHeartbeatAtMs ?? nowMs) + this.userHeartbeatTimeoutMs
      const activityDeadline = (entry.lastActivityAtMs ?? nowMs) + this.lockTtlMs
      entry.expiresAtMs = Math.min(heartbeatDeadline, activityDeadline)
      return
    }
    entry.expiresAtMs = null
  }

  private pruneIfExpired(sessionId: string, entry: InternalLockEntry): void {
    if (entry.mode === 'idle' || entry.expiresAtMs === null) return
    if (this.now() < entry.expiresAtMs) return
    const priorHolder = entry.holderId
    for (const op of entry.activeOps.values()) {
      if (priorHolder === null || op.holderId === priorHolder) {
        try {
          void Promise.resolve(op.abort()).catch(() => undefined)
        } catch {
          // ignore
        }
      }
    }
    entry.activeOps.clear()
    entry.mode = 'idle'
    entry.holderId = null
    entry.holderLabel = null
    entry.revision += 1
    entry.acquiredAtMs = null
    entry.lastActivityAtMs = null
    entry.lastHeartbeatAtMs = null
    entry.expiresAtMs = null
    this.onLockChanged?.(sessionId, this.toPublicState(entry))
  }

  private async pruneIfExpiredAsync(sessionId: string, entry: InternalLockEntry): Promise<void> {
    if (entry.mode === 'idle' || entry.expiresAtMs === null) return
    if (this.now() < entry.expiresAtMs) return
    await this.resetToIdle(sessionId, entry, entry.holderId)
  }

  private async resetToIdle(
    sessionId: string,
    entry: InternalLockEntry,
    holderId: string | null,
  ): Promise<void> {
    await this.abortActiveOperations(entry, holderId)
    entry.mode = 'idle'
    entry.holderId = null
    entry.holderLabel = null
    entry.revision += 1
    entry.acquiredAtMs = null
    entry.lastActivityAtMs = null
    entry.lastHeartbeatAtMs = null
    entry.expiresAtMs = null
    this.onLockChanged?.(sessionId, this.toPublicState(entry))
  }

  private async abortActiveOperations(
    entry: InternalLockEntry,
    targetHolderId: string | null,
  ): Promise<void> {
    const ops = [...entry.activeOps.values()].filter(
      (op) => targetHolderId === null || op.holderId === targetHolderId,
    )
    for (const op of ops) {
      entry.activeOps.delete(op.id)
    }
    await Promise.allSettled(ops.map((op) => Promise.resolve(op.abort())))
  }

  private toPublicState(entry: InternalLockEntry): SessionLockState {
    return {
      mode: entry.mode,
      holderId: entry.holderId,
      holderLabel: entry.holderLabel,
      revision: entry.revision,
      acquiredAt: entry.acquiredAtMs !== null ? new Date(entry.acquiredAtMs).toISOString() : null,
      lastActivityAt:
        entry.lastActivityAtMs !== null ? new Date(entry.lastActivityAtMs).toISOString() : null,
      expiresAt: entry.expiresAtMs !== null ? new Date(entry.expiresAtMs).toISOString() : null,
    }
  }
}
