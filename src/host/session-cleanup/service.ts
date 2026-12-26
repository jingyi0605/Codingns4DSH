import { rm } from 'node:fs/promises'
import { readAttachmentCleanupAdapter } from '../../dsh-capabilities/host/attachment-cleanup-adapter.js'
import {
  isMemoryResidencyOnlyReasons,
  readLiveSessionEvictionAdapter,
} from '../../dsh-capabilities/host/live-session-eviction-adapter.js'
import {
  readImmediateDeletionAdapter,
  readPersistenceLocationAdapter,
  readRestartReplayAdapter,
  readSearchIndexReconcileAdapter,
  readService,
  readSessionSearchReconcileAdapter,
  readWorkspaceCleanupAdapter,
  shouldSkipSearchIndexReconcile,
  shouldSkipSessionSearchReconcile,
  type DshSessionPersistenceSnapshotLike,
  type DshWriteLeaseHandle,
} from '../../dsh-capabilities/host/session-deletion-adapter.js'
import type { CodingNsCliSessionRecord } from '../../shared/contracts/cli-adapter.js'
import {
  SessionCleanupError,
  validateTrashId,
  type SessionCleanupAttachmentGcReport,
  type SessionCleanupEvictMemoryItemResult,
  type SessionCleanupEvictMemoryRequest,
  type SessionCleanupEvictMemoryResult,
  type SessionCleanupListRequest,
  type SessionCleanupListResult,
  type SessionCleanupListTrashResult,
  type SessionCleanupPreviewItem,
  type SessionCleanupPreviewTrashRequest,
  type SessionCleanupPreviewTrashResult,
  type SessionCleanupPurgeItemResult,
  type SessionCleanupPurgeRequest,
  type SessionCleanupPurgeResult,
  type SessionCleanupRestoreItemResult,
  type SessionCleanupRestoreRequest,
  type SessionCleanupRestoreResult,
  type SessionCleanupTrashItemResult,
  type SessionCleanupTrashRequest,
  type SessionCleanupTrashResult,
  type SessionTrashAttachmentRef,
  type SessionTrashExternalManifest,
  type SessionTrashManifest,
} from '../../shared/contracts/session-cleanup.js'
import { SessionDeletionError, validateLocalSessionId } from '../../shared/contracts/session-deletion.js'
import { readCliSessionRecordsFromFile, removeCliSessionRecordsFromFile, resolveCliSessionsFilePath, upsertCliSessionRecordToFile } from '../cli-adapters/session-store.js'
import { inspectSessionActivityAndLineage, type ScheduleTaskLike } from '../session-deletion/activity-inspector.js'
import type { SessionAdmissionReservation } from '../session-deletion/admission-guard.js'
import { executeDerivedCleanup, inspectAvailableCleanupPlan } from '../session-deletion/cleanup.js'
import { acquireSharedSessionCoordinator, type AcquiredSessionCoordinator } from '../session-deletion/shared-guard.js'
import { locateAndVerifyTarget, type VerifiedTargetLocation } from '../session-deletion/target-locator.js'
import { ArchiveTimestampTracker } from './archive-timestamps.js'
import { extractUserAttachmentsFromSessionDir, gcOrphanedUserAttachments } from './attachments.js'
import { adapterDisplayName, buildSessionCleanupCatalog } from './catalog.js'
import { evictIdleSessionTree } from './live-eviction.js'
import {
  measurePathBytes,
  movePathsToTrashWithRollback,
  restorePathsFromTrashWithRollback,
} from './external/fs-utils.js'
import { ExternalSessionCleanupRegistry, normalizeCleanupAdapterId } from './external/registry.js'
import type { ExternalCleanupEnv } from './external/types.js'
import {
  SessionCleanupJobManager,
  type SessionCleanupPurgeProgressHooks,
  type SessionCleanupRestoreProgressHooks,
  type SessionCleanupTrashProgressHooks,
} from './jobs.js'
import { generateTrashId, SessionTrashStore, toTrashEntryView } from './trash-store.js'

const DEFAULT_RESERVATION_TIMEOUT_MS = 3_000

export interface SessionCleanupServiceOptions {
  readonly dshContext: unknown
  readonly stateDirectory: string
  readonly readCliSessions?: () => Promise<readonly CodingNsCliSessionRecord[]>
  readonly onSessionRemoved?: (sessionId: string) => Promise<void> | void
  readonly onCliSessionRestored?: (record: CodingNsCliSessionRecord) => Promise<void> | void
  readonly emitNativeRemoved?: (sessionId: string) => void
  readonly externalEnv?: ExternalCleanupEnv
  readonly externalRegistry?: ExternalSessionCleanupRegistry
  readonly archiveTimestamps?: ArchiveTimestampTracker
  readonly reservationTimeoutMs?: number
  readonly now?: () => number
}

export class SessionCleanupService {
  readonly archiveTimestamps: ArchiveTimestampTracker
  readonly trashStore: SessionTrashStore
  readonly externalRegistry: ExternalSessionCleanupRegistry
  readonly jobs: SessionCleanupJobManager
  private readonly ownsArchiveTimestamps: boolean
  private coordinator: AcquiredSessionCoordinator | undefined
  private readonly now: () => number
  private readonly reservationTimeoutMs: number
  private readonly externalEnv: ExternalCleanupEnv
  private initialized = false
  private disposed = false

  constructor(private readonly options: SessionCleanupServiceOptions) {
    this.now = options.now ?? Date.now
    this.reservationTimeoutMs = options.reservationTimeoutMs ?? DEFAULT_RESERVATION_TIMEOUT_MS
    this.externalEnv = options.externalEnv ?? {}
    this.ownsArchiveTimestamps = options.archiveTimestamps === undefined
    this.archiveTimestamps = options.archiveTimestamps ?? new ArchiveTimestampTracker({
      stateDirectory: options.stateDirectory,
      dshContext: options.dshContext,
      now: this.now,
    })
    this.trashStore = new SessionTrashStore(options.stateDirectory)
    this.externalRegistry = options.externalRegistry ?? new ExternalSessionCleanupRegistry()
    this.jobs = new SessionCleanupJobManager(
      {
        trash: (callerKey, req, sig, progress) => this.trash(callerKey, req, sig, progress),
        restore: (callerKey, req, sig, progress) => this.restore(callerKey, req, sig, progress),
        purge: (callerKey, req, sig, progress) => this.purge(callerKey, req, sig, progress),
        getTrashSummary: (callerKey) => this.trashStore.summary(callerKey),
      },
      this.now,
    )
  }

  initialize(): void {
    if (this.initialized || this.disposed) return
    this.initialized = true
    const location = readPersistenceLocationAdapter(this.options.dshContext)
    this.coordinator = acquireSharedSessionCoordinator(location?.persistence)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.jobs.dispose()
    if (this.ownsArchiveTimestamps) this.archiveTimestamps.dispose()
    this.coordinator?.release()
    this.coordinator = undefined
  }

  private ensureCoordinator(): AcquiredSessionCoordinator {
    if (this.coordinator === undefined) this.initialize()
    return this.coordinator!
  }

  private async loadCliRecords(): Promise<readonly CodingNsCliSessionRecord[]> {
    if (this.options.readCliSessions !== undefined) {
      return this.options.readCliSessions()
    }
    return readCliSessionRecordsFromFile(resolveCliSessionsFilePath(this.options.stateDirectory))
  }

  async list(
    callerKey: string,
    request: SessionCleanupListRequest = {},
    signal?: AbortSignal,
  ): Promise<SessionCleanupListResult> {
    const coordinator = this.ensureCoordinator()
    const [cliRecords, trashSummary] = await Promise.all([
      this.loadCliRecords(),
      this.trashStore.summary(callerKey),
    ])
    return buildSessionCleanupCatalog({
      dshContext: this.options.dshContext,
      request,
      archiveTimestamps: this.archiveTimestamps,
      externalRegistry: this.externalRegistry,
      cliRecords,
      trashSummary,
      admissionGuard: coordinator.guard,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  async previewTrash(
    callerKey: string,
    request: SessionCleanupPreviewTrashRequest,
    signal?: AbortSignal,
  ): Promise<SessionCleanupPreviewTrashResult> {
    const coordinator = this.ensureCoordinator()
    const sessionIds = deduplicateIds(request?.sessionIds)
    const includeExternal = request?.includeExternal !== false
    const catalog = await this.list(callerKey, {}, signal)
    const itemMap = new Map(catalog.items.map((item) => [item.sessionId, item]))
    const cliRecords = await this.loadCliRecords()
    const cliById = new Map(cliRecords.map((r) => [r.dshSessionId, r]))
    const location = readPersistenceLocationAdapter(this.options.dshContext)
    const preloadedSnapshots = location !== undefined && catalog.backendSupported
      ? await location.persistence.list(signal === undefined ? undefined : { signal }).catch(() => undefined)
      : undefined
    const preloadedScheduleItems = await this.loadActiveScheduleItems()
    const evictionAdapter = readLiveSessionEvictionAdapter(this.options.dshContext)

    const items: SessionCleanupPreviewItem[] = []
    let totalSubagents = 0
    let totalDshBytes = 0
    let totalExternalBytes = 0
    let skippedActiveCount = 0
    let autoEvictCount = 0
    const attachmentSizes = new Map<string, number>()

    for (let index = 0; index < sessionIds.length; index += 1) {
      if (index > 0) await yieldToEventLoop()
      signal?.throwIfAborted()
      const rawId = sessionIds[index]!
      const sessionId = validateLocalSessionId(rawId)
      const catalogItem = itemMap.get(sessionId)
      const title = catalogItem?.title ?? sessionId
      const adapterId = catalogItem?.adapterId ?? normalizeCleanupAdapterId(cliById.get(sessionId)?.adapterId ?? 'dsh')
      const cliRecord = cliById.get(sessionId)
      let active = catalogItem?.active ?? false
      const activeReasons = new Set<string>(catalogItem?.activeReasons ?? [])
      let dshBytes = catalogItem?.dshBytes ?? 0
      let subagentCount = catalogItem?.subagentCount ?? 0
      let attachmentCount = 0
      let attachmentBytes = 0

      if (location !== undefined && catalog.backendSupported) {
        try {
          const verified = await locateAndVerifyTarget({
            persistence: location.persistence,
            root: location.root,
            sessionId,
            stateDir: this.options.stateDirectory,
            ...(signal === undefined ? {} : { signal }),
          })
          const inspection = await inspectSessionActivityAndLineage({
            sessionId,
            header: verified.header,
            persistence: location.persistence,
            dshContext: this.options.dshContext,
            admissionGuard: coordinator.guard,
            ...(preloadedSnapshots === undefined ? {} : { persistedSnapshots: preloadedSnapshots }),
            ...(preloadedScheduleItems === undefined ? {} : { activeScheduleItems: preloadedScheduleItems }),
            ...(signal === undefined ? {} : { signal }),
          })
          for (const r of inspection.activeReasons) activeReasons.add(r)
          if (inspection.activeReasons.length > 0 || inspection.activityUnverified) active = true
          subagentCount = inspection.descendantSubagentIds.length
          dshBytes = await measurePathBytes(verified.sessionDir)

          const refs = new Map<string, SessionTrashAttachmentRef>()
          for (const ref of await extractUserAttachmentsFromSessionDir(verified.sessionDir, signal)) {
            refs.set(ref.attachmentId, ref)
          }
          for (const childId of inspection.descendantSubagentIds) {
            try {
              const verifiedChild = await locateAndVerifyTarget({
                persistence: location.persistence,
                root: location.root,
                sessionId: childId,
                stateDir: this.options.stateDirectory,
                ...(signal === undefined ? {} : { signal }),
              })
              dshBytes += await measurePathBytes(verifiedChild.sessionDir)
              for (const ref of await extractUserAttachmentsFromSessionDir(verifiedChild.sessionDir, signal)) {
                refs.set(ref.attachmentId, ref)
              }
            } catch {
              // Unmaterialized child marks session active during actual trash.
            }
          }
          attachmentCount = refs.size
          for (const ref of refs.values()) {
            const b = ref.bytes ?? 0
            attachmentBytes += b
            if (!attachmentSizes.has(ref.attachmentId)) attachmentSizes.set(ref.attachmentId, b)
          }
        } catch {
          // Keep lightweight catalog metrics if full verification cannot run during preview.
        }
      }

      let externalSupport = catalogItem?.externalSupport ?? 'none'
      let externalAction: SessionCleanupPreviewItem['externalAction'] = 'none'
      let externalReason = catalogItem?.externalReason
      let externalBytes = 0

      if (includeExternal && adapterId !== 'dsh' && cliRecord?.providerSessionId) {
        const handler = this.externalRegistry.get(adapterId)
        if (handler === undefined) {
          externalSupport = 'unsupported'
          externalAction = 'dsh-only'
          externalReason = `No native cleanup handler registered for "${adapterId}"`
        } else {
          const inspected = await handler.inspect(
            {
              adapterId,
              providerSessionId: cliRecord.providerSessionId,
              ...(cliRecord.rawStoreRef === undefined ? {} : { rawStoreRef: cliRecord.rawStoreRef }),
              ...(cliRecord.cwd === undefined ? {} : { cwd: cliRecord.cwd }),
            },
            { now: this.now(), env: this.externalEnv, ...(signal === undefined ? {} : { signal }) },
          )
          externalSupport = inspected.support
          externalAction = inspected.action
          externalReason = inspected.reason
          externalBytes = inspected.bytes
          if (inspected.active) {
            active = true
            for (const r of inspected.activeReasons) activeReasons.add(r)
          }
        }
      }

      const reasonsList = [...activeReasons]
      const memoryResidentOnly = isMemoryResidencyOnlyReasons(reasonsList)
      const canEvictMemory = active
        && memoryResidentOnly
        && evictionAdapter !== undefined
        && catalog.backendSupported
        && (catalogItem?.canEvictMemory ?? evictionAdapter.canEvict(sessionId))

      const canQueueRestartDeletion = active
        && catalog.backendSupported
        && readRestartReplayAdapter(this.options.dshContext) !== undefined
        && coordinator.guard.isInstalled

      if (active) {
        if (canEvictMemory) autoEvictCount += 1
        else skippedActiveCount += 1
      }
      totalSubagents += subagentCount
      totalDshBytes += dshBytes
      totalExternalBytes += externalBytes

      items.push({
        sessionId,
        title,
        adapterId,
        subagentCount,
        dshBytes,
        externalSupport,
        externalAction,
        ...(externalReason === undefined ? {} : { externalReason }),
        externalBytes,
        attachmentCount,
        attachmentBytes,
        active,
        activeReasons: reasonsList,
        memoryResidentOnly,
        canEvictMemory,
        canQueueRestartDeletion,
      })
    }

    let totalAttachmentBytes = 0
    for (const b of attachmentSizes.values()) totalAttachmentBytes += b

    return {
      items,
      totalSessions: items.length,
      totalSubagents,
      totalDshBytes,
      totalExternalBytes,
      totalAttachmentBytes,
      attachmentCount: attachmentSizes.size,
      skippedActiveCount,
      autoEvictCount,
    }
  }

  async trash(
    callerKey: string,
    request: SessionCleanupTrashRequest,
    signal?: AbortSignal,
    progress?: SessionCleanupTrashProgressHooks,
  ): Promise<SessionCleanupTrashResult> {
    const coordinator = this.ensureCoordinator()
    const sessionIds = deduplicateIds(request?.sessionIds)
    const includeExternal = request?.includeExternal !== false
    const cliRecords = await this.loadCliRecords()
    const cliById = new Map(cliRecords.map((r) => [r.dshSessionId, r]))
    const results: SessionCleanupTrashItemResult[] = []

    const location = readPersistenceLocationAdapter(this.options.dshContext)
    let persistedSnapshotsMap: Map<string, DshSessionPersistenceSnapshotLike> | undefined
    if (location !== undefined) {
      try {
        const listed = await location.persistence.list(signal === undefined ? undefined : { signal })
        persistedSnapshotsMap = new Map(listed.map((snap) => [snap.header.id, snap]))
      } catch {
        persistedSnapshotsMap = undefined
      }
    }
    const activeScheduleItems = await this.loadActiveScheduleItems()
    const removedCliSessionIds = new Set<string>()

    let trashedCount = 0
    let skippedActiveCount = 0
    let failedCount = 0

    try {
      for (let index = 0; index < sessionIds.length; index += 1) {
        if (index > 0) await yieldToEventLoop()
        signal?.throwIfAborted()
        if (progress?.shouldStop?.()) break
        const rawId = sessionIds[index]!
        const rawKey = String(rawId)
        const hintTitle = progress?.titles?.[rawKey] ?? cliById.get(rawKey)?.title?.trim() ?? rawKey
        progress?.onItemStart?.(rawKey, hintTitle)
        let sessionId: string
        try {
          sessionId = validateLocalSessionId(rawId)
        } catch (error) {
          failedCount += 1
          const outcome: SessionCleanupTrashItemResult = {
            sessionId: rawKey,
            title: hintTitle,
            status: 'failed',
            code: error instanceof SessionDeletionError ? error.code : 'SESSION_CLEANUP_INVALID_REQUEST',
            message: error instanceof Error ? error.message : String(error),
          }
          results.push(outcome)
          progress?.onItemComplete?.(outcome)
          continue
        }

        const outcome = await coordinator.serialize(sessionId, () =>
          this.trashSingleSession({
            callerKey,
            sessionId,
            includeExternal,
            cliRecord: cliById.get(sessionId) ?? null,
            cliById,
            removedCliSessionIds,
            ...(persistedSnapshotsMap === undefined ? {} : { persistedSnapshotsMap }),
            ...(activeScheduleItems === undefined ? {} : { activeScheduleItems }),
            fallbackTitle: hintTitle,
            coordinator,
            ...(signal === undefined ? {} : { signal }),
          }),
        )

        if (outcome.status === 'trashed') trashedCount += 1
        else if (outcome.status === 'skipped-active') skippedActiveCount += 1
        else failedCount += 1
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
      }
    } finally {
      if (removedCliSessionIds.size > 0) {
        await removeCliSessionRecordsFromFile(
          resolveCliSessionsFilePath(this.options.stateDirectory),
          removedCliSessionIds,
        ).catch(() => 0)
      }
    }

    // Reconcile SQLite search index at most once after the batch (only if already open).
    if (trashedCount > 0 && !progress?.shouldStop?.() && !signal?.aborted) {
      await yieldToEventLoop()
      const trashedSessionIds = results
        .filter((item) => item.status === 'trashed')
        .map((item) => item.sessionId)
      await this.reconcileSearchIndexOnceAfterBatch(trashedSessionIds, signal)
    }

    return {
      results,
      trashedCount,
      skippedActiveCount,
      failedCount,
      trashSummary: await this.trashStore.summary(callerKey),
    }
  }

  async listTrash(callerKey: string): Promise<SessionCleanupListTrashResult> {
    const { manifests, corruptedCount } = await this.trashStore.listManifests(callerKey)
    const items = manifests.map(toTrashEntryView)
    const totalBytes = items.reduce((sum, item) => sum + item.dshBytes + item.externalBytes, 0)
    return { items, totalBytes, corruptedCount }
  }

  async restore(
    callerKey: string,
    request: SessionCleanupRestoreRequest,
    signal?: AbortSignal,
    progress?: SessionCleanupRestoreProgressHooks,
  ): Promise<SessionCleanupRestoreResult> {
    const coordinator = this.ensureCoordinator()
    const trashIds = deduplicateIds(request?.trashIds)
    const results: SessionCleanupRestoreItemResult[] = []
    let restoredCount = 0
    let failedCount = 0

    for (let index = 0; index < trashIds.length; index += 1) {
      if (index > 0) await yieldToEventLoop()
      signal?.throwIfAborted()
      if (progress?.shouldStop?.()) break
      const rawTrashId = trashIds[index]!
      const rawKey = String(rawTrashId)
      const hintTitle = progress?.titles?.[rawKey] ?? rawKey
      progress?.onItemStart?.(rawKey, hintTitle)
      let trashId: string
      try {
        trashId = validateTrashId(rawTrashId)
      } catch (error) {
        failedCount += 1
        const outcome: SessionCleanupRestoreItemResult = {
          trashId: rawKey,
          rootSessionId: '',
          title: hintTitle,
          status: 'failed',
          code: 'SESSION_CLEANUP_INVALID_TRASH_ID',
          message: error instanceof Error ? error.message : String(error),
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
        continue
      }

      const manifest = await this.trashStore.readManifest(trashId)
      if (manifest === undefined) {
        failedCount += 1
        const outcome: SessionCleanupRestoreItemResult = {
          trashId,
          rootSessionId: '',
          title: hintTitle,
          status: 'failed',
          code: 'SESSION_CLEANUP_NOT_FOUND',
          message: `Trash entry "${trashId}" was not found or its manifest is damaged`,
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
        continue
      }
      progress?.onItemStart?.(trashId, manifest.title)
      if (manifest.callerKey !== callerKey) {
        failedCount += 1
        const outcome: SessionCleanupRestoreItemResult = {
          trashId,
          rootSessionId: manifest.rootSessionId,
          title: manifest.title,
          status: 'failed',
          code: 'SESSION_CLEANUP_FORBIDDEN',
          message: 'Trash entry belongs to another caller',
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
        continue
      }

      const outcome = await coordinator.serialize(manifest.rootSessionId, () =>
        this.restoreSingleEntry(manifest, signal),
      )
      if (outcome.status === 'restored') restoredCount += 1
      else failedCount += 1
      results.push(outcome)
      progress?.onItemComplete?.(outcome)
    }

    return {
      results,
      restoredCount,
      failedCount,
      trashSummary: await this.trashStore.summary(callerKey),
    }
  }

  async purge(
    callerKey: string,
    request: SessionCleanupPurgeRequest,
    signal?: AbortSignal,
    progress?: SessionCleanupPurgeProgressHooks,
  ): Promise<SessionCleanupPurgeResult> {
    const { manifests: allOwned } = await this.trashStore.listManifests(callerKey)
    const ownedById = new Map(allOwned.map((m) => [m.trashId, m]))
    const targetIds = request?.emptyAll === true
      ? allOwned.map((m) => m.trashId)
      : deduplicateIds(request?.trashIds ?? [])
    progress?.onTargetsResolved?.(targetIds.length)

    const results: SessionCleanupPurgeItemResult[] = []
    const purgedIds = new Set<string>()
    const candidateAttachmentIds: string[] = []
    let purgedCount = 0
    let failedCount = 0
    let totalFreedBytes = 0

    for (let index = 0; index < targetIds.length; index += 1) {
      if (index > 0) await yieldToEventLoop()
      signal?.throwIfAborted()
      if (progress?.shouldStop?.()) break
      const rawTrashId = targetIds[index]!
      const rawKey = String(rawTrashId)
      const hintTitle = ownedById.get(rawKey)?.title ?? progress?.titles?.[rawKey] ?? rawKey
      progress?.onItemStart?.(rawKey, hintTitle)
      let trashId: string
      try {
        trashId = validateTrashId(rawTrashId)
      } catch (error) {
        failedCount += 1
        const outcome: SessionCleanupPurgeItemResult = {
          trashId: rawKey,
          rootSessionId: '',
          title: hintTitle,
          status: 'failed',
          freedBytes: 0,
          code: 'SESSION_CLEANUP_INVALID_TRASH_ID',
          message: error instanceof Error ? error.message : String(error),
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
        continue
      }

      const manifest = await this.trashStore.readManifest(trashId)
      if (manifest === undefined) {
        failedCount += 1
        const outcome: SessionCleanupPurgeItemResult = {
          trashId,
          rootSessionId: '',
          title: hintTitle,
          status: 'failed',
          freedBytes: 0,
          code: 'SESSION_CLEANUP_NOT_FOUND',
          message: `Trash entry "${trashId}" was not found`,
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
        continue
      }
      progress?.onItemStart?.(trashId, manifest.title)
      if (manifest.callerKey !== callerKey) {
        failedCount += 1
        const outcome: SessionCleanupPurgeItemResult = {
          trashId,
          rootSessionId: manifest.rootSessionId,
          title: manifest.title,
          status: 'failed',
          freedBytes: 0,
          code: 'SESSION_CLEANUP_FORBIDDEN',
          message: 'Trash entry belongs to another caller',
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
        continue
      }

      let externalCliDeleted: boolean | undefined
      let externalCliWarning: string | undefined
      if (manifest.external?.mode === 'cli-pending' && manifest.external.cliDeleteTarget !== undefined) {
        const handler = this.externalRegistry.get(manifest.external.adapterId)
        if (handler?.purgePermanent !== undefined) {
          const outcome = await handler.purgePermanent({
            manifest: manifest.external,
            env: this.externalEnv,
            ...(signal === undefined ? {} : { signal }),
          })
          externalCliDeleted = outcome.deleted
          externalCliWarning = outcome.warning
        }
      }

      try {
        const entryDir = this.trashStore.entryDir(trashId)
        const diskBytes = await measurePathBytes(entryDir)
        await this.trashStore.removeEntry(trashId)
        purgedIds.add(trashId)
        purgedCount += 1
        totalFreedBytes += diskBytes
        for (const att of manifest.userAttachments) {
          candidateAttachmentIds.push(att.attachmentId)
        }
        const outcome: SessionCleanupPurgeItemResult = {
          trashId,
          rootSessionId: manifest.rootSessionId,
          title: manifest.title,
          status: 'purged',
          freedBytes: diskBytes,
          ...(externalCliDeleted === undefined ? {} : { externalCliDeleted }),
          ...(externalCliWarning === undefined ? {} : { externalCliWarning }),
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
      } catch (error) {
        failedCount += 1
        const outcome: SessionCleanupPurgeItemResult = {
          trashId,
          rootSessionId: manifest.rootSessionId,
          title: manifest.title,
          status: 'failed',
          freedBytes: 0,
          code: error instanceof SessionCleanupError ? error.code : 'SESSION_CLEANUP_FAILED',
          message: error instanceof Error ? error.message : String(error),
        }
        results.push(outcome)
        progress?.onItemComplete?.(outcome)
      }
    }

    // Run a SINGLE global zero-reference attachment GC pass across surviving sessions and remaining trash.
    if (candidateAttachmentIds.length > 0) {
      progress?.onPhaseChange?.('attachment-gc')
    }
    const attachmentGc = await this.runAttachmentGcPass(candidateAttachmentIds, purgedIds, signal)
    totalFreedBytes += attachmentGc.freedBytes

    return {
      results,
      purgedCount,
      failedCount,
      totalFreedBytes,
      attachmentGc,
      trashSummary: await this.trashStore.summary(callerKey),
    }
  }

  private async runAttachmentGcPass(
    candidateAttachmentIds: readonly string[],
    purgedIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<SessionCleanupAttachmentGcReport> {
    const empty: SessionCleanupAttachmentGcReport = {
      scannedSessions: 0,
      candidateAttachments: 0,
      removedObjects: 0,
      freedBytes: 0,
      skippedShared: 0,
      aborted: false,
      warnings: [],
    }
    if (candidateAttachmentIds.length === 0) return empty
    const attachmentAdapter = readAttachmentCleanupAdapter(this.options.dshContext)
    const persistenceLocation = readPersistenceLocationAdapter(this.options.dshContext)
    if (attachmentAdapter === undefined || persistenceLocation === undefined) {
      return {
        ...empty,
        candidateAttachments: new Set(candidateAttachmentIds).size,
        warnings: ['Attachment storage adapter or persistence root is unavailable; skipped attachment object GC'],
      }
    }

    // Protect any attachments still referenced by remaining trash entries (from any caller).
    const { manifests: remainingTrash } = await this.trashStore.listManifests()
    const remainingTrashIds = new Set<string>()
    for (const manifest of remainingTrash) {
      if (purgedIds.has(manifest.trashId)) continue
      for (const att of manifest.userAttachments) {
        remainingTrashIds.add(att.attachmentId)
      }
    }

    return gcOrphanedUserAttachments({
      adapter: attachmentAdapter,
      persistenceRoot: persistenceLocation.root,
      candidateAttachmentIds,
      remainingTrashAttachmentIds: remainingTrashIds,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  private async loadActiveScheduleItems(): Promise<readonly ScheduleTaskLike[] | undefined> {
    const schedule = readService(this.options.dshContext, 'schedule') as {
      list?(request?: { readonly active?: boolean }): Promise<{ readonly items?: readonly ScheduleTaskLike[] }> | { readonly items?: readonly ScheduleTaskLike[] }
    } | undefined
    if (schedule === undefined || typeof schedule.list !== 'function') return undefined
    try {
      const listed = await schedule.list({ active: true })
      return Array.isArray(listed?.items) ? listed.items : []
    } catch {
      return undefined
    }
  }

  private async reconcileSearchIndexOnceAfterBatch(
    trashedSessionIds: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<void> {
    const exec = signal === undefined ? undefined : { signal }
    const sessionQuery = readSearchIndexReconcileAdapter(this.options.dshContext)
    if (sessionQuery !== undefined && !shouldSkipSearchIndexReconcile(sessionQuery)) {
      try {
        await sessionQuery.searchSessions(
          { query: 'a', sessionFilters: [{ kind: 'id', values: ['__codingns_batch_reconcile__'] }] },
          exec,
        )
      } catch {
        // Best-effort post-batch reconciliation; DSH also reconciles lazily on user search.
      }
    }
    const sessionSearch = readSessionSearchReconcileAdapter(this.options.dshContext)
    if (sessionSearch !== undefined && !shouldSkipSessionSearchReconcile(sessionSearch)) {
      for (const sessionId of trashedSessionIds) {
        if (signal?.aborted) break
        try {
          await sessionSearch.searchSession({ sessionId, query: 'a', limit: 1 }, exec)
        } catch {
          // Expected SESSION_SEARCH_SESSION_NOT_FOUND after eviction; ignore best-effort failures.
        }
      }
    }
  }

  private async trashSingleSession(input: {
    readonly callerKey: string
    readonly sessionId: string
    readonly includeExternal: boolean
    readonly cliRecord: CodingNsCliSessionRecord | null
    readonly cliById?: ReadonlyMap<string, CodingNsCliSessionRecord>
    readonly removedCliSessionIds?: Set<string>
    readonly persistedSnapshotsMap?: Map<string, DshSessionPersistenceSnapshotLike>
    readonly activeScheduleItems?: readonly ScheduleTaskLike[]
    readonly fallbackTitle?: string
    readonly coordinator: AcquiredSessionCoordinator
    readonly signal?: AbortSignal
  }): Promise<SessionCleanupTrashItemResult> {
    const {
      callerKey,
      sessionId,
      includeExternal,
      cliRecord,
      cliById,
      removedCliSessionIds,
      persistedSnapshotsMap,
      activeScheduleItems,
      fallbackTitle,
      coordinator,
      signal,
    } = input
    const location = readPersistenceLocationAdapter(this.options.dshContext)
    const immediateAdapter = readImmediateDeletionAdapter(this.options.dshContext)
    const restartAdapter = readRestartReplayAdapter(this.options.dshContext)
    const resolvedFallbackTitle = cliRecord?.title?.trim() || fallbackTitle?.trim() || sessionId

    if (location === undefined) {
      return {
        sessionId,
        title: resolvedFallbackTitle,
        status: 'unsupported',
        code: 'SESSION_CLEANUP_BACKEND_UNSUPPORTED',
        message: 'Session persistence location capability is unavailable on this Host',
      }
    }

    let verifiedRoot: VerifiedTargetLocation
    try {
      verifiedRoot = await locateAndVerifyTarget({
        persistence: location.persistence,
        root: location.root,
        sessionId,
        stateDir: this.options.stateDirectory,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      const code = error instanceof SessionDeletionError ? error.code : 'SESSION_CLEANUP_FAILED'
      return {
        sessionId,
        title: resolvedFallbackTitle,
        status: code === 'SESSION_DELETION_UNSUPPORTED_BACKEND' ? 'unsupported' : 'failed',
        code,
        message: error instanceof Error ? error.message : String(error),
      }
    }

    const preloadedSnapshots = persistedSnapshotsMap === undefined ? undefined : [...persistedSnapshotsMap.values()]
    let inspection = await inspectSessionActivityAndLineage({
      sessionId,
      header: verifiedRoot.header,
      persistence: location.persistence,
      dshContext: this.options.dshContext,
      admissionGuard: coordinator.guard,
      ...(preloadedSnapshots === undefined ? {} : { persistedSnapshots: preloadedSnapshots }),
      ...(activeScheduleItems === undefined ? {} : { activeScheduleItems }),
      ...(signal === undefined ? {} : { signal }),
    })

    const title = resolvedFallbackTitle
    if (inspection.subagentStatus === 'is-subagent-with-parent') {
      return {
        sessionId,
        title,
        status: 'unsupported',
        code: inspection.blockingReasonCode ?? 'SESSION_DELETION_SUBAGENT_WITH_PARENT',
        message: inspection.blockingMessage ?? 'Subagent sessions cannot be cleaned independently while their parent exists',
      }
    }

    // If the session is only resident in memory (no running turn/job/schedule/subagent),
    // safely evict it from Host memory before moving to Trash so no Host restart is needed.
    if (
      !inspection.activityUnverified
      && inspection.activeReasons.length > 0
      && isMemoryResidencyOnlyReasons(inspection.activeReasons)
      && readLiveSessionEvictionAdapter(this.options.dshContext) !== undefined
    ) {
      const eviction = await evictIdleSessionTree({
        sessionId,
        header: verifiedRoot.header,
        dshContext: this.options.dshContext,
        persistence: location.persistence,
        admissionGuard: coordinator.guard,
        ...(preloadedSnapshots === undefined ? {} : { persistedSnapshots: preloadedSnapshots }),
        ...(activeScheduleItems === undefined ? {} : { activeScheduleItems }),
        preserveInSessionList: false,
        ...(signal === undefined ? {} : { signal }),
      })
      if (eviction.status === 'evicted' || eviction.status === 'not-resident') {
        inspection = await inspectSessionActivityAndLineage({
          sessionId,
          header: verifiedRoot.header,
          persistence: location.persistence,
          dshContext: this.options.dshContext,
          admissionGuard: coordinator.guard,
          ...(preloadedSnapshots === undefined ? {} : { persistedSnapshots: preloadedSnapshots }),
          ...(activeScheduleItems === undefined ? {} : { activeScheduleItems }),
          ...(signal === undefined ? {} : { signal }),
        })
      }
    }

    if (inspection.activityUnverified || inspection.activeReasons.length > 0) {
      return {
        sessionId,
        title,
        status: 'skipped-active',
        code: 'SESSION_CLEANUP_ACTIVE_SKIPPED',
        message: 'Session is currently held by runtime activity and was skipped',
        activeReasons: inspection.activeReasons,
        canQueueRestartDeletion: restartAdapter !== undefined && coordinator.guard.isInstalled,
      }
    }

    if (immediateAdapter === undefined || !coordinator.guard.isInstalled) {
      return {
        sessionId,
        title,
        status: 'unsupported',
        code: 'SESSION_DELETION_EXCLUSION_UNAVAILABLE',
        message: 'Cannot prove exclusive session access on this Host deployment',
      }
    }

    // Verify all cascade descendant subagent sessions before acquiring locks.
    const verifiedTargets: VerifiedTargetLocation[] = []
    for (const childId of inspection.descendantSubagentIds) {
      try {
        verifiedTargets.push(await locateAndVerifyTarget({
          persistence: location.persistence,
          root: location.root,
          sessionId: childId,
          stateDir: this.options.stateDirectory,
          ...(signal === undefined ? {} : { signal }),
        }))
      } catch (error) {
        if (error instanceof SessionDeletionError && (error.code === 'SESSION_DELETION_UNMATERIALIZED' || error.code === 'SESSION_DELETION_NOT_FOUND')) {
          return {
            sessionId,
            title,
            status: 'skipped-active',
            code: 'SESSION_DELETION_ACTIVE_SUBAGENT',
            message: 'A child subagent session is not yet materialized and may still be active',
            activeReasons: ['active-subagent'],
            canQueueRestartDeletion: restartAdapter !== undefined && coordinator.guard.isInstalled,
          }
        }
        return {
          sessionId,
          title,
          status: 'failed',
          code: error instanceof SessionDeletionError ? error.code : 'SESSION_CLEANUP_FAILED',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }
    verifiedTargets.push(verifiedRoot)

    const adapterId = normalizeCleanupAdapterId(cliRecord?.adapterId ?? 'dsh')
    const externalHandler = includeExternal && adapterId !== 'dsh' && cliRecord?.providerSessionId
      ? this.externalRegistry.get(adapterId)
      : undefined

    // Acquire admission reservations + cross-process write leases for every target session.
    const reservations: SessionAdmissionReservation[] = []
    const leases: DshWriteLeaseHandle[] = []
    const trashId = generateTrashId(this.now())
    const entryDir = this.trashStore.entryDir(trashId)
    const dshTrashDir = this.trashStore.dshDir(trashId)
    const externalTrashDir = this.trashStore.externalDir(trashId)

    try {
      for (const target of verifiedTargets) {
        reservations.push(await coordinator.guard.acquireReservation(target.sessionId, this.reservationTimeoutMs))
      }
      // Re-verify no runtime activity appeared before reservation took effect.
      const recheck = await inspectSessionActivityAndLineage({
        sessionId,
        header: verifiedRoot.header,
        persistence: location.persistence,
        dshContext: this.options.dshContext,
        admissionGuard: coordinator.guard,
        ...(preloadedSnapshots === undefined ? {} : { persistedSnapshots: preloadedSnapshots }),
        ...(activeScheduleItems === undefined ? {} : { activeScheduleItems }),
        ...(signal === undefined ? {} : { signal }),
      })
      if (recheck.activityUnverified || recheck.activeReasons.length > 0) {
        return {
          sessionId,
          title,
          status: 'skipped-active',
          code: 'SESSION_CLEANUP_ACTIVE_SKIPPED',
          message: 'Session became active before exclusive lock was acquired',
          activeReasons: recheck.activeReasons,
          canQueueRestartDeletion: restartAdapter !== undefined && coordinator.guard.isInstalled,
        }
      }
      for (const target of verifiedTargets) {
        if (typeof location.persistence.acquireWriteLease === 'function') {
          leases.push(await location.persistence.acquireWriteLease(target.header))
        }
      }

      // Extract user-sent attachments BEFORE moving files (not deleted until purge).
      const attachmentsById = new Map<string, SessionTrashAttachmentRef>()
      for (const target of verifiedTargets) {
        const refs = await extractUserAttachmentsFromSessionDir(target.sessionDir, signal)
        for (const ref of refs) {
          if (!attachmentsById.has(ref.attachmentId)) attachmentsById.set(ref.attachmentId, ref)
        }
      }

      // Snapshot workspace/archive/pin metadata for lossless restore.
      const workspaceRegistry = readWorkspaceCleanupAdapter(this.options.dshContext)
      const owningWorkspace = workspaceRegistry?.list().find((w) => w.sessionIds.includes(sessionId))
      const archived = workspaceRegistry?.archivedSessionIds?.includes(sessionId) ?? false
      const pinned = workspaceRegistry?.pinnedSessionIds?.includes(sessionId) ?? false
      const archivedAt = archived ? (this.archiveTimestamps.get(sessionId) ?? null) : null

      // Step A: Move external agent native session (Tier 1) or mark pending (Tier 2) or dsh-only (Tier 3).
      let externalManifest: SessionTrashExternalManifest | null = null
      if (includeExternal && adapterId !== 'dsh' && cliRecord?.providerSessionId) {
        if (externalHandler === undefined) {
          externalManifest = {
            adapterId,
            providerSessionId: cliRecord.providerSessionId,
            mode: 'dsh-only',
            reason: `External adapter "${adapterId}" has no native cleanup handler; only the DSH session was removed`,
            movedItems: [],
            bytes: 0,
          }
        } else {
          externalManifest = await externalHandler.moveToTrash({
            target: {
              adapterId,
              providerSessionId: cliRecord.providerSessionId,
              ...(cliRecord.rawStoreRef === undefined ? {} : { rawStoreRef: cliRecord.rawStoreRef }),
              ...(cliRecord.cwd === undefined ? {} : { cwd: cliRecord.cwd }),
            },
            externalTrashDir,
            trashEntryDir: entryDir,
            now: this.now(),
            env: this.externalEnv,
            ...(signal === undefined ? {} : { signal }),
          })
        }
      } else if (!includeExternal && adapterId !== 'dsh' && cliRecord?.providerSessionId) {
        externalManifest = {
          adapterId,
          providerSessionId: cliRecord.providerSessionId,
          mode: 'skipped',
          reason: 'User chose to keep external agent native session files',
          movedItems: [],
          bytes: 0,
        }
      }

      // Step B: Move DSH session directories (children + root) into trash/dsh with rollback.
      const sessionIdByPath = new Map(verifiedTargets.map((t) => [t.sessionDir, t.sessionId]))
      let dshMoved
      try {
        dshMoved = await movePathsToTrashWithRollback(
          verifiedTargets.map((t) => t.sessionDir),
          dshTrashDir,
          sessionIdByPath,
        )
      } catch (error) {
        if (externalManifest !== null && externalHandler !== undefined) {
          await externalHandler.restoreFromTrash({
            manifest: externalManifest,
            externalTrashDir,
            trashEntryDir: entryDir,
            env: this.externalEnv,
          }).catch(() => undefined)
        }
        await rm(entryDir, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }

      const dshBytes = dshMoved.reduce((sum, item) => sum + item.bytes, 0)
      const manifest: SessionTrashManifest = {
        version: 1,
        trashId,
        trashedAt: this.now(),
        callerKey,
        rootSessionId: sessionId,
        title,
        adapterId,
        adapterName: adapterDisplayName(adapterId),
        workspace: {
          workspaceId: owningWorkspace?.id ?? null,
          workspaceTitle: owningWorkspace?.title ?? null,
          archived,
          archivedAt,
          pinned,
        },
        dshItems: dshMoved,
        dshBytes,
        cliSessionRecord: cliRecord,
        userAttachments: [...attachmentsById.values()],
        external: externalManifest,
      }
      await this.trashStore.writeManifest(manifest)

      // Step C: Execute derived cleanup for every moved session (workspace, projection cache, spill).
      // Search-index reconciliation is deferred to a single post-batch pass to avoid O(N^2) SQLite stalls.
      for (const target of verifiedTargets) {
        persistedSnapshotsMap?.delete(target.sessionId)
        const plan = inspectAvailableCleanupPlan({ sessionId: target.sessionId, dshContext: this.options.dshContext })
        const batchItems = plan.items.filter((item) => item !== 'search-index')
        await executeDerivedCleanup({
          sessionId: target.sessionId,
          items: batchItems,
          persistence: location.persistence,
          dshContext: this.options.dshContext,
          onSessionRemoved: async (sid) => {
            if (cliById === undefined || cliById.has(sid)) {
              if (removedCliSessionIds !== undefined) {
                removedCliSessionIds.add(sid)
              } else {
                await removeCliSessionRecordsFromFile(resolveCliSessionsFilePath(this.options.stateDirectory), new Set([sid])).catch(() => 0)
              }
            }
            this.archiveTimestamps.remove(sid)
            await this.options.onSessionRemoved?.(sid)
          },
          ...(signal === undefined ? {} : { signal }),
        }).catch(() => undefined)
        this.options.emitNativeRemoved?.(target.sessionId)
      }

      return {
        sessionId,
        title,
        status: 'trashed',
        trashId,
        externalStatus: externalManifest?.mode ?? 'none',
        ...(externalManifest?.reason === undefined ? {} : { externalMessage: externalManifest.reason }),
        freedDshBytes: dshBytes,
        freedExternalBytes: externalManifest?.bytes ?? 0,
        attachmentCount: attachmentsById.size,
      }
    } catch (error) {
      if (error instanceof SessionCleanupError && error.code === 'SESSION_CLEANUP_ACTIVE_SKIPPED') {
        return {
          sessionId,
          title,
          status: 'skipped-active',
          code: error.code,
          message: error.message,
          activeReasons: ['external-recently-modified'],
          canQueueRestartDeletion: false,
        }
      }
      return {
        sessionId,
        title,
        status: 'failed',
        code: error instanceof SessionCleanupError || error instanceof SessionDeletionError ? error.code : 'SESSION_CLEANUP_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
    } finally {
      for (const lease of leases.reverse()) {
        await lease.release().catch(() => undefined)
      }
      for (const reservation of reservations.reverse()) {
        reservation.release()
      }
    }
  }

  private async restoreSingleEntry(
    manifest: SessionTrashManifest,
    signal?: AbortSignal,
  ): Promise<SessionCleanupRestoreItemResult> {
    const entryDir = this.trashStore.entryDir(manifest.trashId)
    const dshTrashDir = this.trashStore.dshDir(manifest.trashId)
    const externalTrashDir = this.trashStore.externalDir(manifest.trashId)
    const warnings: string[] = []

    // Step 1: Restore DSH session directories (validates zero conflicts before moving).
    try {
      await restorePathsFromTrashWithRollback(manifest.dshItems, dshTrashDir)
    } catch (error) {
      const isConflict = error instanceof SessionCleanupError && error.code === 'SESSION_CLEANUP_RESTORE_CONFLICT'
      return {
        trashId: manifest.trashId,
        rootSessionId: manifest.rootSessionId,
        title: manifest.title,
        status: isConflict ? 'conflict' : 'failed',
        code: error instanceof SessionCleanupError ? error.code : 'SESSION_CLEANUP_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
    }

    // Step 2: Restore external agent files + SQLite index rows; rollback DSH dirs on failure.
    if (manifest.external !== null && manifest.external.mode === 'moved') {
      const handler = this.externalRegistry.get(manifest.external.adapterId)
      if (handler !== undefined) {
        try {
          await handler.restoreFromTrash({
            manifest: manifest.external,
            externalTrashDir,
            trashEntryDir: entryDir,
            env: this.externalEnv,
            ...(signal === undefined ? {} : { signal }),
          })
        } catch (error) {
          // Rollback DSH session directories back to trash to keep state consistent.
          await movePathsToTrashWithRollback(
            manifest.dshItems.map((item) => item.fromPath),
            dshTrashDir,
          ).catch(() => undefined)
          const isConflict = error instanceof SessionCleanupError && error.code === 'SESSION_CLEANUP_RESTORE_CONFLICT'
          return {
            trashId: manifest.trashId,
            rootSessionId: manifest.rootSessionId,
            title: manifest.title,
            status: isConflict ? 'conflict' : 'failed',
            code: error instanceof SessionCleanupError ? error.code : 'SESSION_CLEANUP_EXTERNAL_FAILED',
            message: error instanceof Error ? error.message : String(error),
          }
        }
      } else {
        warnings.push(`External handler "${manifest.external.adapterId}" is unavailable; external files were not restored`)
      }
    }

    // Step 3: Re-attach to workspace & restore archive/pin/cli-sessions metadata.
    let workspaceFallback = false
    const workspaceRegistry = readWorkspaceCleanupAdapter(this.options.dshContext)
    if (workspaceRegistry !== undefined) {
      const workspaces = workspaceRegistry.list()
      let targetWs = manifest.workspace.workspaceId !== null
        ? workspaces.find((w) => w.id === manifest.workspace.workspaceId)
        : undefined
      if (targetWs === undefined && manifest.workspace.workspaceId !== null) {
        workspaceFallback = true
        targetWs = (workspaceRegistry.defaultWorkspaceId !== undefined
          ? workspaces.find((w) => w.id === workspaceRegistry.defaultWorkspaceId)
          : undefined) ?? workspaces[0]
        if (targetWs !== undefined) {
          warnings.push(`Original workspace "${manifest.workspace.workspaceTitle ?? manifest.workspace.workspaceId}" no longer exists; restored into "${targetWs.title}"`)
        }
      }
      if (targetWs !== undefined && typeof targetWs.attachSession === 'function') {
        try {
          await targetWs.attachSession(manifest.rootSessionId)
        } catch (error) {
          warnings.push(`Failed to re-attach session to workspace: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (manifest.workspace.archived && typeof workspaceRegistry.archiveSession === 'function') {
        try {
          await workspaceRegistry.archiveSession(manifest.rootSessionId)
          if (manifest.workspace.archivedAt !== null) {
            this.archiveTimestamps.record(manifest.rootSessionId, manifest.workspace.archivedAt, { overwrite: true })
          }
        } catch (error) {
          warnings.push(`Failed to restore archived state: ${error instanceof Error ? error.message : String(error)}`)
        }
      } else if (manifest.workspace.pinned && typeof workspaceRegistry.pinSession === 'function') {
        try {
          await workspaceRegistry.pinSession(manifest.rootSessionId)
        } catch (error) {
          warnings.push(`Failed to restore pinned state: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    if (manifest.cliSessionRecord !== null) {
      try {
        await upsertCliSessionRecordToFile(
          resolveCliSessionsFilePath(this.options.stateDirectory),
          manifest.cliSessionRecord,
        )
        await this.options.onCliSessionRestored?.(manifest.cliSessionRecord)
      } catch (error) {
        warnings.push(`Failed to restore external adapter binding: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    await this.trashStore.removeEntry(manifest.trashId).catch((error) => {
      warnings.push(`Session restored, but removing trash metadata failed: ${error instanceof Error ? error.message : String(error)}`)
    })

    return {
      trashId: manifest.trashId,
      rootSessionId: manifest.rootSessionId,
      title: manifest.title,
      status: 'restored',
      ...(workspaceFallback ? { workspaceFallback: true } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  async evictMemory(
    _callerKey: string,
    request: SessionCleanupEvictMemoryRequest = {},
    signal?: AbortSignal,
  ): Promise<SessionCleanupEvictMemoryResult> {
    signal?.throwIfAborted()
    const coordinator = this.ensureCoordinator()
    const adapter = readLiveSessionEvictionAdapter(this.options.dshContext)
    const location = readPersistenceLocationAdapter(this.options.dshContext)
    if (adapter === undefined || location === undefined) {
      return {
        supported: false,
        results: [],
        evictedCount: 0,
        skippedRunningCount: 0,
        notResidentCount: 0,
        failedCount: 0,
      }
    }

    const preloadedSnapshots = await location.persistence.list(signal === undefined ? undefined : { signal })
    const snapshotById = new Map(preloadedSnapshots.map((snap) => [snap.header.id, snap]))
    const activeScheduleItems = await this.loadActiveScheduleItems()

    let targetIds: string[]
    if (Array.isArray(request.sessionIds) && request.sessionIds.length > 0) {
      targetIds = deduplicateIds(request.sessionIds).map((id) => validateLocalSessionId(id))
    } else {
      const workspaceRegistry = readWorkspaceCleanupAdapter(this.options.dshContext)
      const archivedSet = new Set(workspaceRegistry?.archivedSessionIds ?? [])
      const liveSessions = readService(this.options.dshContext, 'sessions') as { get?(id: string): unknown } | undefined
      const liveAgents = readService(this.options.dshContext, 'agents') as { get?(id: string): unknown } | undefined
      targetIds = []
      for (const snap of preloadedSnapshots) {
        const id = snap.header.id
        if (snap.header.origin === 'subagent') continue
        if (request.archivedOnly === true && !archivedSet.has(id)) continue
        const isResident = liveSessions?.get?.(id) !== undefined
          || liveAgents?.get?.(id) !== undefined
          || coordinator.guard.hasActiveWriter(id)
        if (isResident) targetIds.push(id)
      }
    }

    const results: SessionCleanupEvictMemoryItemResult[] = []
    let evictedCount = 0
    let skippedRunningCount = 0
    let notResidentCount = 0
    let failedCount = 0

    for (let index = 0; index < targetIds.length; index += 1) {
      if (index > 0) await yieldToEventLoop()
      signal?.throwIfAborted()
      const sessionId = targetIds[index]!
      const snap = snapshotById.get(sessionId)
      const itemResult = await evictIdleSessionTree({
        sessionId,
        ...(snap === undefined ? {} : { header: snap.header }),
        dshContext: this.options.dshContext,
        persistence: location.persistence,
        admissionGuard: coordinator.guard,
        persistedSnapshots: preloadedSnapshots,
        ...(activeScheduleItems === undefined ? {} : { activeScheduleItems }),
        preserveInSessionList: true,
        ...(signal === undefined ? {} : { signal }),
      })
      results.push(itemResult)
      if (itemResult.status === 'evicted') evictedCount += 1
      else if (itemResult.status === 'skipped-running') skippedRunningCount += 1
      else if (itemResult.status === 'not-resident') notResidentCount += 1
      else failedCount += 1
    }

    return {
      supported: true,
      results,
      evictedCount,
      skippedRunningCount,
      notResidentCount,
      failedCount,
    }
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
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
