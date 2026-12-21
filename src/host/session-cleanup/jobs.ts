import { randomBytes } from 'node:crypto'
import {
  SessionCleanupError,
  type SessionCleanupAttachmentGcReport,
  type SessionCleanupClearFinishedJobsResult,
  type SessionCleanupJobItemEntry,
  type SessionCleanupJobKind,
  type SessionCleanupJobPhase,
  type SessionCleanupJobStatus,
  type SessionCleanupJobView,
  type SessionCleanupListJobsResult,
  type SessionCleanupPurgeItemResult,
  type SessionCleanupPurgeResult,
  type SessionCleanupRestoreItemResult,
  type SessionCleanupRestoreResult,
  type SessionCleanupStartPurgeRequest,
  type SessionCleanupStartRestoreRequest,
  type SessionCleanupStartTrashRequest,
  type SessionCleanupTrashItemResult,
  type SessionCleanupTrashResult,
  type SessionCleanupTrashSummary,
} from '../../shared/contracts/session-cleanup.js'

const MAX_JOBS_PER_CALLER = 50
const MAX_ITEMS_PER_JOB = 500

export interface SessionCleanupTrashProgressHooks {
  readonly titles?: Readonly<Record<string, string>>
  readonly shouldStop?: () => boolean
  readonly onItemStart?: (sessionId: string, title: string) => void
  readonly onItemComplete?: (item: SessionCleanupTrashItemResult) => void
}

export interface SessionCleanupRestoreProgressHooks {
  readonly titles?: Readonly<Record<string, string>>
  readonly shouldStop?: () => boolean
  readonly onItemStart?: (trashId: string, title: string) => void
  readonly onItemComplete?: (item: SessionCleanupRestoreItemResult) => void
}

export interface SessionCleanupPurgeProgressHooks {
  readonly titles?: Readonly<Record<string, string>>
  readonly shouldStop?: () => boolean
  readonly onTargetsResolved?: (total: number) => void
  readonly onItemStart?: (trashId: string, title: string) => void
  readonly onItemComplete?: (item: SessionCleanupPurgeItemResult) => void
  readonly onPhaseChange?: (phase: 'processing' | 'attachment-gc') => void
}

export interface SessionCleanupJobExecutor {
  trash(
    callerKey: string,
    request: SessionCleanupStartTrashRequest,
    signal?: AbortSignal,
    progress?: SessionCleanupTrashProgressHooks,
  ): Promise<SessionCleanupTrashResult>
  restore(
    callerKey: string,
    request: SessionCleanupStartRestoreRequest,
    signal?: AbortSignal,
    progress?: SessionCleanupRestoreProgressHooks,
  ): Promise<SessionCleanupRestoreResult>
  purge(
    callerKey: string,
    request: SessionCleanupStartPurgeRequest,
    signal?: AbortSignal,
    progress?: SessionCleanupPurgeProgressHooks,
  ): Promise<SessionCleanupPurgeResult>
  getTrashSummary(callerKey: string): Promise<SessionCleanupTrashSummary>
}

interface MutableJob {
  readonly jobId: string
  readonly callerKey: string
  readonly kind: SessionCleanupJobKind
  status: SessionCleanupJobStatus
  phase: SessionCleanupJobPhase
  readonly createdAt: number
  startedAt: number | null
  finishedAt: number | null
  total: number
  completed: number
  succeeded: number
  skipped: number
  failed: number
  freedBytes: number
  currentItemId: string | null
  currentItemTitle: string | null
  cancelRequested: boolean
  readonly includeExternal?: boolean
  readonly emptyAll?: boolean
  error?: string
  attachmentGc?: SessionCleanupAttachmentGcReport
  readonly removedSessionIds: string[]
  readonly items: SessionCleanupJobItemEntry[]
  readonly run: () => Promise<void>
}

export class SessionCleanupJobManager {
  private readonly jobsById = new Map<string, MutableJob>()
  private readonly callerJobIds = new Map<string, string[]>()
  private readonly queue: MutableJob[] = []
  private readonly idleWaiters: Array<() => void> = []
  private pumping = false
  private disposed = false

  constructor(
    private readonly executor: SessionCleanupJobExecutor,
    private readonly now: () => number = Date.now,
  ) {}

  async startTrash(
    callerKey: string,
    request: SessionCleanupStartTrashRequest,
  ): Promise<SessionCleanupJobView> {
    this.ensureActive()
    const sessionIds = deduplicateIds(request?.sessionIds)
    if (sessionIds.length === 0) {
      throw new SessionCleanupError('SESSION_CLEANUP_INVALID_REQUEST', 'At least one session ID is required')
    }
    const includeExternal = request?.includeExternal !== false
    const titles = sanitizeTitleMap(request?.titles)
    const job = this.createJob({
      callerKey,
      kind: 'trash',
      total: sessionIds.length,
      includeExternal,
      run: async () => {
        await this.executor.trash(
          callerKey,
          { sessionIds, includeExternal, ...(titles === undefined ? {} : { titles }) },
          undefined,
          {
            ...(titles === undefined ? {} : { titles }),
            shouldStop: () => job.cancelRequested || this.disposed,
            onItemStart: (sessionId, title) => {
              job.phase = 'processing'
              job.currentItemId = sessionId
              job.currentItemTitle = title
            },
            onItemComplete: (item) => {
              job.completed += 1
              const freed = (item.freedDshBytes ?? 0) + (item.freedExternalBytes ?? 0)
              job.freedBytes += freed
              if (item.status === 'trashed') {
                job.succeeded += 1
                job.removedSessionIds.push(item.sessionId)
              } else if (item.status === 'skipped-active') {
                job.skipped += 1
              } else {
                job.failed += 1
              }
              appendJobItem(job.items, {
                id: item.sessionId,
                sessionId: item.sessionId,
                title: item.title,
                status: item.status,
                ...(item.code === undefined ? {} : { code: item.code }),
                ...(item.message === undefined ? {} : { message: item.message }),
                ...(item.activeReasons === undefined ? {} : { activeReasons: item.activeReasons }),
                ...(item.canQueueRestartDeletion === undefined ? {} : { canQueueRestartDeletion: item.canQueueRestartDeletion }),
                ...(freed > 0 ? { freedBytes: freed } : {}),
              })
            },
          },
        )
      },
    })
    return this.enqueue(job)
  }

  async startRestore(
    callerKey: string,
    request: SessionCleanupStartRestoreRequest,
  ): Promise<SessionCleanupJobView> {
    this.ensureActive()
    const trashIds = deduplicateIds(request?.trashIds)
    if (trashIds.length === 0) {
      throw new SessionCleanupError('SESSION_CLEANUP_INVALID_REQUEST', 'At least one trash ID is required')
    }
    const titles = sanitizeTitleMap(request?.titles)
    const job = this.createJob({
      callerKey,
      kind: 'restore',
      total: trashIds.length,
      run: async () => {
        await this.executor.restore(
          callerKey,
          { trashIds, ...(titles === undefined ? {} : { titles }) },
          undefined,
          {
            ...(titles === undefined ? {} : { titles }),
            shouldStop: () => job.cancelRequested || this.disposed,
            onItemStart: (trashId, title) => {
              job.phase = 'processing'
              job.currentItemId = trashId
              job.currentItemTitle = title
            },
            onItemComplete: (item) => {
              job.completed += 1
              if (item.status === 'restored') job.succeeded += 1
              else job.failed += 1
              appendJobItem(job.items, {
                id: item.trashId,
                sessionId: item.rootSessionId,
                title: item.title,
                status: item.status,
                ...(item.code === undefined ? {} : { code: item.code }),
                ...(item.message === undefined ? {} : { message: item.message }),
              })
            },
          },
        )
      },
    })
    return this.enqueue(job)
  }

  async startPurge(
    callerKey: string,
    request: SessionCleanupStartPurgeRequest,
  ): Promise<SessionCleanupJobView> {
    this.ensureActive()
    const emptyAll = request?.emptyAll === true
    const trashIds = emptyAll ? [] : deduplicateIds(request?.trashIds)
    if (!emptyAll && trashIds.length === 0) {
      throw new SessionCleanupError('SESSION_CLEANUP_INVALID_REQUEST', 'Either emptyAll or at least one trash ID is required')
    }
    const titles = sanitizeTitleMap(request?.titles)
    const initialTotal = emptyAll ? (await this.executor.getTrashSummary(callerKey)).count : trashIds.length
    const job = this.createJob({
      callerKey,
      kind: 'purge',
      total: initialTotal,
      emptyAll,
      run: async () => {
        const result = await this.executor.purge(
          callerKey,
          {
            ...(emptyAll ? { emptyAll: true } : { trashIds }),
            ...(titles === undefined ? {} : { titles }),
          },
          undefined,
          {
            ...(titles === undefined ? {} : { titles }),
            shouldStop: () => job.cancelRequested || this.disposed,
            onTargetsResolved: (total) => {
              job.total = total
            },
            onItemStart: (trashId, title) => {
              job.phase = 'processing'
              job.currentItemId = trashId
              job.currentItemTitle = title
            },
            onItemComplete: (item) => {
              job.completed += 1
              job.freedBytes += item.freedBytes
              if (item.status === 'purged') job.succeeded += 1
              else job.failed += 1
              appendJobItem(job.items, {
                id: item.trashId,
                sessionId: item.rootSessionId,
                title: item.title,
                status: item.status,
                ...(item.code === undefined ? {} : { code: item.code }),
                ...(item.message === undefined ? {} : { message: item.message }),
                ...(item.freedBytes > 0 ? { freedBytes: item.freedBytes } : {}),
              })
            },
            onPhaseChange: (phase) => {
              job.phase = phase
              if (phase === 'attachment-gc') {
                job.currentItemId = null
                job.currentItemTitle = null
              }
            },
          },
        )
        job.attachmentGc = result.attachmentGc
        job.freedBytes = result.totalFreedBytes
      },
    })
    return this.enqueue(job)
  }

  async listJobs(callerKey: string): Promise<SessionCleanupListJobsResult> {
    const jobs = this.getCallerJobs(callerKey)
    const activeCount = jobs.filter(isActiveStatus).length
    const trashSummary = await this.executor.getTrashSummary(callerKey)
    return {
      jobs,
      activeCount,
      trashSummary,
    }
  }

  cancelJob(callerKey: string, jobId: string): SessionCleanupJobView {
    const job = this.jobsById.get(jobId)
    if (job === undefined) {
      throw new SessionCleanupError('SESSION_CLEANUP_NOT_FOUND', `Cleanup job "${jobId}" was not found`)
    }
    if (job.callerKey !== callerKey) {
      throw new SessionCleanupError('SESSION_CLEANUP_FORBIDDEN', 'Cleanup job belongs to another caller')
    }
    if (job.status === 'queued') {
      job.cancelRequested = true
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = this.now()
      job.currentItemId = null
      job.currentItemTitle = null
    } else if (job.status === 'running') {
      job.cancelRequested = true
    }
    return toJobView(job)
  }

  clearFinishedJobs(callerKey: string): SessionCleanupClearFinishedJobsResult {
    const ids = this.callerJobIds.get(callerKey)
    if (ids === undefined || ids.length === 0) {
      return { removedCount: 0, jobs: [] }
    }
    const kept: string[] = []
    let removedCount = 0
    for (const id of ids) {
      const job = this.jobsById.get(id)
      if (job === undefined) continue
      if (isActiveStatus(job)) {
        kept.push(id)
      } else {
        this.jobsById.delete(id)
        removedCount += 1
      }
    }
    this.callerJobIds.set(callerKey, kept)
    return {
      removedCount,
      jobs: this.getCallerJobs(callerKey),
    }
  }

  waitForIdle(): Promise<void> {
    if (!this.pumping && this.queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve)
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const job of this.jobsById.values()) {
      if (job.status === 'queued') {
        job.cancelRequested = true
        job.status = 'cancelled'
        job.phase = 'done'
        job.finishedAt = this.now()
      } else if (job.status === 'running') {
        job.cancelRequested = true
      }
    }
    this.queue.length = 0
  }

  private ensureActive(): void {
    if (this.disposed) {
      throw new SessionCleanupError('SESSION_CLEANUP_FAILED', 'Session cleanup service has been disposed')
    }
  }

  private createJob(input: {
    readonly callerKey: string
    readonly kind: SessionCleanupJobKind
    readonly total: number
    readonly includeExternal?: boolean
    readonly emptyAll?: boolean
    readonly run: () => Promise<void>
  }): MutableJob {
    const now = this.now()
    const jobId = `job-${now.toString(36)}-${randomBytes(4).toString('hex')}`
    return {
      jobId,
      callerKey: input.callerKey,
      kind: input.kind,
      status: 'queued',
      phase: 'queued',
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      total: input.total,
      completed: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      freedBytes: 0,
      currentItemId: null,
      currentItemTitle: null,
      cancelRequested: false,
      ...(input.includeExternal === undefined ? {} : { includeExternal: input.includeExternal }),
      ...(input.emptyAll === undefined ? {} : { emptyAll: input.emptyAll }),
      removedSessionIds: [],
      items: [],
      run: input.run,
    }
  }

  private enqueue(job: MutableJob): SessionCleanupJobView {
    this.jobsById.set(job.jobId, job)
    const ids = this.callerJobIds.get(job.callerKey) ?? []
    ids.unshift(job.jobId)
    this.trimCallerHistory(ids)
    this.callerJobIds.set(job.callerKey, ids)
    this.queue.push(job)
    this.schedulePump()
    return toJobView(job)
  }

  private trimCallerHistory(ids: string[]): void {
    if (ids.length <= MAX_JOBS_PER_CALLER) return
    for (let i = ids.length - 1; i >= 0 && ids.length > MAX_JOBS_PER_CALLER; i -= 1) {
      const candidateId = ids[i]!
      const job = this.jobsById.get(candidateId)
      if (job !== undefined && isActiveStatus(job)) continue
      ids.splice(i, 1)
      this.jobsById.delete(candidateId)
    }
  }

  private getCallerJobs(callerKey: string): SessionCleanupJobView[] {
    const ids = this.callerJobIds.get(callerKey) ?? []
    const views: SessionCleanupJobView[] = []
    for (const id of ids) {
      const job = this.jobsById.get(id)
      if (job !== undefined) views.push(toJobView(job))
    }
    return views
  }

  private schedulePump(): void {
    if (this.pumping) return
    this.pumping = true
    setImmediate(() => {
      void this.pumpQueue()
    })
  }

  private async pumpQueue(): Promise<void> {
    try {
      while (!this.disposed && this.queue.length > 0) {
        const job = this.queue.shift()!
        if (job.status === 'cancelled' || job.cancelRequested) {
          if (job.finishedAt === null) job.finishedAt = this.now()
          job.status = 'cancelled'
          job.phase = 'done'
          continue
        }
        job.status = 'running'
        job.phase = 'processing'
        job.startedAt = this.now()
        try {
          await job.run()
          job.currentItemId = null
          job.currentItemTitle = null
          job.phase = 'done'
          job.finishedAt = this.now()
          if (job.cancelRequested || this.disposed) {
            job.status = 'cancelled'
          } else if (job.failed > 0) {
            job.status = 'completed_with_errors'
          } else {
            job.status = 'completed'
          }
        } catch (error) {
          job.currentItemId = null
          job.currentItemTitle = null
          job.phase = 'done'
          job.finishedAt = this.now()
          if (job.cancelRequested || this.disposed) {
            job.status = 'cancelled'
          } else {
            job.status = 'failed'
            job.error = error instanceof Error ? error.message : String(error)
          }
        }
        if (!this.disposed && this.queue.length > 0) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve)
          })
        }
      }
    } finally {
      this.pumping = false
      if (this.queue.length > 0 && !this.disposed) {
        this.schedulePump()
      } else {
        while (this.idleWaiters.length > 0) {
          this.idleWaiters.shift()?.()
        }
      }
    }
  }
}

function isActiveStatus(job: { readonly status: SessionCleanupJobStatus }): boolean {
  return job.status === 'queued' || job.status === 'running'
}

function toJobView(job: MutableJob): SessionCleanupJobView {
  return {
    jobId: job.jobId,
    kind: job.kind,
    status: job.status,
    phase: job.phase,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    total: job.total,
    completed: job.completed,
    succeeded: job.succeeded,
    skipped: job.skipped,
    failed: job.failed,
    freedBytes: job.freedBytes,
    currentItemId: job.currentItemId,
    currentItemTitle: job.currentItemTitle,
    cancelRequested: job.cancelRequested,
    ...(job.includeExternal === undefined ? {} : { includeExternal: job.includeExternal }),
    ...(job.emptyAll === undefined ? {} : { emptyAll: job.emptyAll }),
    ...(job.error === undefined ? {} : { error: job.error }),
    ...(job.attachmentGc === undefined ? {} : { attachmentGc: job.attachmentGc }),
    removedSessionIds: [...job.removedSessionIds],
    items: [...job.items],
  }
}

function appendJobItem(items: SessionCleanupJobItemEntry[], entry: SessionCleanupJobItemEntry): void {
  items.push(entry)
  if (items.length <= MAX_ITEMS_PER_JOB) return
  const removableIndex = items.findIndex(
    (item) => item.status === 'trashed' || item.status === 'restored' || item.status === 'purged',
  )
  if (removableIndex >= 0) items.splice(removableIndex, 1)
  else items.shift()
}

function sanitizeTitleMap(value: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') continue
    const trimmed = v.trim()
    if (trimmed === '') continue
    out[k] = trimmed
    count += 1
  }
  return count > 0 ? out : undefined
}

function deduplicateIds(values: readonly string[] | undefined): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    if (seen.has(raw)) continue
    seen.add(raw)
    out.push(raw)
  }
  return out
}
