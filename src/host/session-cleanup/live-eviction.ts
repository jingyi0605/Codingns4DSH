import {
  isMemoryResidencyOnlyReasons,
  readLiveSessionEvictionAdapter,
} from '../../dsh-capabilities/host/live-session-eviction-adapter.js'
import {
  readPersistenceLocationAdapter,
  readService,
  readWorkspaceCleanupAdapter,
  type DshSessionHeaderLike,
  type DshSessionPersistenceLike,
  type DshSessionPersistenceSnapshotLike,
} from '../../dsh-capabilities/host/session-deletion-adapter.js'
import type { SessionCleanupEvictMemoryItemResult } from '../../shared/contracts/session-cleanup.js'
import { debugInfo, debugWarn } from '../../shared/debug.js'
import {
  inspectSessionActivityAndLineage,
  type ScheduleTaskLike,
} from '../session-deletion/activity-inspector.js'
import type { SessionAdmissionGuard } from '../session-deletion/admission-guard.js'
import { acquireSharedSessionCoordinator, type AcquiredSessionCoordinator } from '../session-deletion/shared-guard.js'

const DEFAULT_ARCHIVE_EVICT_SETTLE_MS = 1_500
const DEFAULT_ARCHIVE_EVICT_RETRY_MS = 5_000

export interface EvictIdleSessionTreeInput {
  readonly sessionId: string
  readonly dshContext: unknown
  readonly persistence: DshSessionPersistenceLike
  readonly admissionGuard: SessionAdmissionGuard
  readonly header?: DshSessionHeaderLike
  readonly persistedSnapshots?: readonly DshSessionPersistenceSnapshotLike[]
  readonly activeScheduleItems?: readonly ScheduleTaskLike[]
  readonly preserveInSessionList: boolean
  readonly signal?: AbortSignal
}

/**
 * Safely evict an idle, memory-resident session (and any idle descendant subagents)
 * from the Host process memory. Refuses to evict if any real runtime activity
 * (running turn, job, schedule, active subagent, or unverified state) is detected.
 */
export async function evictIdleSessionTree(
  input: EvictIdleSessionTreeInput,
): Promise<SessionCleanupEvictMemoryItemResult> {
  const {
    sessionId,
    dshContext,
    persistence,
    admissionGuard,
    persistedSnapshots,
    activeScheduleItems,
    preserveInSessionList,
    signal,
  } = input
  signal?.throwIfAborted()

  const adapter = readLiveSessionEvictionAdapter(dshContext)
  if (adapter === undefined) {
    return {
      sessionId,
      status: 'unsupported',
      message: 'Live session memory eviction is unavailable on this DSH runtime',
    }
  }

  let header = input.header
  if (header === undefined) {
    const snap = persistedSnapshots?.find((entry) => entry.header.id === sessionId)
      ?? await persistence.stat(sessionId, signal === undefined ? undefined : { signal })
    header = snap?.header
  }
  if (header === undefined) {
    // Fallback: inspect live session header if unmaterialized, though unmaterialized sessions
    // should not be evicted because they have no disk state to reload from.
    return {
      sessionId,
      status: 'skipped-running',
      activeReasons: ['unmaterialized'],
      message: 'Session has no persisted snapshot on disk and cannot be evicted safely',
    }
  }

  const inspection = await inspectSessionActivityAndLineage({
    sessionId,
    header,
    persistence,
    dshContext,
    admissionGuard,
    ...(persistedSnapshots === undefined ? {} : { persistedSnapshots }),
    ...(activeScheduleItems === undefined ? {} : { activeScheduleItems }),
    ...(signal === undefined ? {} : { signal }),
  })

  if (inspection.activityUnverified) {
    return {
      sessionId,
      status: 'skipped-running',
      activeReasons: inspection.unverifiedReasons,
      message: inspection.blockingMessage ?? 'Unable to verify runtime activity before memory eviction',
    }
  }

  if (inspection.activeReasons.length === 0) {
    return {
      sessionId,
      status: 'not-resident',
    }
  }

  if (!isMemoryResidencyOnlyReasons(inspection.activeReasons)) {
    return {
      sessionId,
      status: 'skipped-running',
      activeReasons: inspection.activeReasons,
      message: inspection.blockingMessage ?? 'Session has active runtime work and cannot be evicted',
    }
  }

  // Evict descendant subagent sessions before the root session.
  const targetIds = [...inspection.descendantSubagentIds, sessionId]
  let evictedAny = false
  for (const targetId of targetIds) {
    signal?.throwIfAborted()
    const outcome = await adapter.evict(targetId, { preserveInSessionList })
    if (outcome.status === 'evicted') {
      evictedAny = true
      continue
    }
    if (outcome.status === 'not-resident') {
      continue
    }
    if (outcome.status === 'blocked') {
      return {
        sessionId,
        status: 'skipped-running',
        activeReasons: outcome.reason === undefined ? inspection.activeReasons : [outcome.reason],
        message: `Memory eviction blocked (${outcome.reason ?? 'active'})`,
      }
    }
    if (outcome.status === 'unsupported') {
      return {
        sessionId,
        status: 'unsupported',
        activeReasons: inspection.activeReasons,
        message: outcome.reason ?? 'Lifecycle disposer not found for this session',
      }
    }
    return {
      sessionId,
      status: 'failed',
      activeReasons: inspection.activeReasons,
      message: outcome.reason ?? 'Failed to evict session from memory',
    }
  }

  for (const targetId of targetIds) {
    if (admissionGuard.hasActiveWriter(targetId)) {
      return {
        sessionId,
        status: 'failed',
        activeReasons: ['live-writer'],
        message: 'Session write handle remained open after memory eviction',
      }
    }
  }

  return {
    sessionId,
    status: evictedAny ? 'evicted' : 'not-resident',
  }
}

export interface ArchivedSessionAutoEvictorOptions {
  readonly dshContext: unknown
  readonly settleDelayMs?: number
  readonly retryDelayMs?: number
}

/**
 * Automatically evicts archived sessions from Host memory once their activity has
 * settled, while keeping them visible as cold persisted sessions in the UI list.
 */
export class ArchivedSessionAutoEvictor {
  private readonly settleDelayMs: number
  private readonly retryDelayMs: number
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly unsubscribers: Array<() => void> = []
  private coordinator: AcquiredSessionCoordinator | undefined
  private disposed = false

  constructor(private readonly options: ArchivedSessionAutoEvictorOptions) {
    this.settleDelayMs = options.settleDelayMs ?? DEFAULT_ARCHIVE_EVICT_SETTLE_MS
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_ARCHIVE_EVICT_RETRY_MS
    this.attachEvents()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try { unsubscribe() } catch { /* ignore */ }
    }
    this.coordinator?.release()
    this.coordinator = undefined
  }

  private attachEvents(): void {
    const ctx = this.options.dshContext
    if (typeof ctx !== 'object' || ctx === null) return
    const on = Reflect.get(ctx, 'on')
    if (typeof on !== 'function') return

    const subscribe = (event: string, listener: (payload: unknown) => void): void => {
      try {
        const dispose = on.call(ctx, event, listener)
        if (typeof dispose === 'function') this.unsubscribers.push(dispose as () => void)
      } catch (error) {
        debugWarn('codingns4dsh: archived auto-evictor listener registration skipped', {
          event,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    subscribe('workspace/session-archived', (payload) => {
      const sessionId = extractEventSessionId(payload)
      if (sessionId !== undefined) this.schedule(sessionId, this.settleDelayMs, 0)
    })

    subscribe('workspace/session-unarchiving', (payload) => {
      const sessionId = extractEventSessionId(payload)
      if (sessionId !== undefined) this.cancelTimer(sessionId)
    })
  }

  private cancelTimer(sessionId: string): void {
    const existing = this.timers.get(sessionId)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.timers.delete(sessionId)
    }
  }

  private schedule(sessionId: string, delayMs: number, attempt: number): void {
    if (this.disposed) return
    this.cancelTimer(sessionId)
    const timer = setTimeout(() => {
      this.timers.delete(sessionId)
      void this.tryEvict(sessionId, attempt)
    }, delayMs)
    const unref = (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref
    unref?.call(timer)
    this.timers.set(sessionId, timer)
  }

  private async tryEvict(sessionId: string, attempt: number): Promise<void> {
    if (this.disposed) return
    const ctx = this.options.dshContext
    const workspaceRegistry = readWorkspaceCleanupAdapter(ctx)
    if (workspaceRegistry !== undefined && !workspaceRegistry.archivedSessionIds?.includes(sessionId)) {
      return
    }
    if (readLiveSessionEvictionAdapter(ctx) === undefined) return
    const location = readPersistenceLocationAdapter(ctx)
    if (location === undefined) return

    const sessions = readService(ctx, 'sessions') as { get?(id: string): unknown } | undefined
    const agents = readService(ctx, 'agents') as { get?(id: string): unknown } | undefined
    if (sessions?.get?.(sessionId) === undefined && agents?.get?.(sessionId) === undefined) {
      return
    }

    if (this.coordinator === undefined) {
      this.coordinator = acquireSharedSessionCoordinator(location.persistence)
    }

    try {
      const result = await evictIdleSessionTree({
        sessionId,
        dshContext: ctx,
        persistence: location.persistence,
        admissionGuard: this.coordinator.guard,
        preserveInSessionList: true,
      })
      if (result.status === 'evicted') {
        debugInfo('codingns4dsh: auto-evicted archived session from memory', { sessionId })
        return
      }
      if (
        result.status === 'skipped-running'
        && attempt === 0
        && (result.activeReasons?.some((r) => r === 'turn' || r === 'active-turn') ?? false)
      ) {
        // When archived with stopActivity, give an in-flight cancel a brief grace period to settle.
        this.schedule(sessionId, this.retryDelayMs, 1)
      }
    } catch (error) {
      debugWarn('codingns4dsh: archived session auto-eviction failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

function extractEventSessionId(payload: unknown): string | undefined {
  if (typeof payload === 'string' && payload.trim() !== '') return payload.trim()
  if (typeof payload !== 'object' || payload === null) return undefined
  const id = Reflect.get(payload, 'sessionId')
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined
}
