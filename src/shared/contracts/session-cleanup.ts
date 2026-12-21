import type { CodingNsCliSessionRecord } from './cli-adapter.js'

export const SESSION_CLEANUP_RPC_ENDPOINTS = [
  'sessionCleanup/list',
  'sessionCleanup/previewTrash',
  'sessionCleanup/trash',
  'sessionCleanup/listTrash',
  'sessionCleanup/restore',
  'sessionCleanup/purge',
  'sessionCleanup/startTrash',
  'sessionCleanup/startRestore',
  'sessionCleanup/startPurge',
  'sessionCleanup/listJobs',
  'sessionCleanup/cancelJob',
  'sessionCleanup/clearFinishedJobs',
  'sessionCleanup/evictMemory',
] as const

export const SESSION_CLEANUP_WORKSPACE_NONE = '__none__'

export type SessionCleanupArchiveFilter = 'all' | 'archived' | 'active'

export type SessionCleanupArchiveTimeSource = 'recorded' | 'estimated' | null

export type SessionCleanupExternalSupport =
  | 'none'
  | 'trash'
  | 'cli-on-purge'
  | 'unsupported'

export type SessionCleanupErrorCode =
  | 'SESSION_CLEANUP_FORBIDDEN'
  | 'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED'
  | 'SESSION_CLEANUP_UNKNOWN_ACTION'
  | 'SESSION_CLEANUP_INVALID_REQUEST'
  | 'SESSION_CLEANUP_INVALID_TRASH_ID'
  | 'SESSION_CLEANUP_BACKEND_UNSUPPORTED'
  | 'SESSION_CLEANUP_ACTIVE_SKIPPED'
  | 'SESSION_CLEANUP_PATH_UNSAFE'
  | 'SESSION_CLEANUP_NOT_FOUND'
  | 'SESSION_CLEANUP_RESTORE_CONFLICT'
  | 'SESSION_CLEANUP_EXTERNAL_FAILED'
  | 'SESSION_CLEANUP_ATTACHMENT_GC_ABORTED'
  | 'SESSION_CLEANUP_FAILED'

export class SessionCleanupError extends Error {
  constructor(
    readonly code: SessionCleanupErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'SessionCleanupError'
  }
}

export interface SessionCleanupListRequest {
  readonly workspaceId?: string
  readonly archiveFilter?: SessionCleanupArchiveFilter
  readonly archivedBefore?: number
  readonly archivedAfter?: number
  readonly adapterId?: string
  readonly query?: string
}

export interface SessionCleanupWorkspaceOption {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly sessionCount: number
}

export interface SessionCleanupAdapterOption {
  readonly id: string
  readonly name: string
  readonly count: number
}

export interface SessionCleanupItem {
  readonly sessionId: string
  readonly title: string
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly adapterId: string
  readonly adapterName: string
  readonly providerSessionId: string | null
  readonly archived: boolean
  readonly archivedAt: number | null
  readonly archivedAtSource: SessionCleanupArchiveTimeSource
  readonly pinned: boolean
  readonly createdAt: number
  readonly updatedAt: number
  readonly subagentCount: number
  readonly dshBytes: number
  readonly externalSupport: SessionCleanupExternalSupport
  readonly externalReason?: string
  readonly externalBytes: number | null
  readonly active: boolean
  readonly activeReasons: readonly string[]
  readonly memoryResident?: boolean
  readonly memoryResidentOnly?: boolean
  readonly canEvictMemory?: boolean
  readonly canQueueRestartDeletion: boolean
}

export interface SessionCleanupTrashSummary {
  readonly count: number
  readonly totalBytes: number
}

export interface SessionCleanupListResult {
  readonly backendSupported: boolean
  readonly backendReason?: string
  readonly workspaces: readonly SessionCleanupWorkspaceOption[]
  readonly adapters: readonly SessionCleanupAdapterOption[]
  readonly items: readonly SessionCleanupItem[]
  readonly totalCount: number
  readonly trashSummary: SessionCleanupTrashSummary
}

export interface SessionCleanupPreviewTrashRequest {
  readonly sessionIds: readonly string[]
  readonly includeExternal: boolean
}

export interface SessionCleanupPreviewItem {
  readonly sessionId: string
  readonly title: string
  readonly adapterId: string
  readonly subagentCount: number
  readonly dshBytes: number
  readonly externalSupport: SessionCleanupExternalSupport
  readonly externalAction: 'move-to-trash' | 'cli-on-purge' | 'dsh-only' | 'missing' | 'none'
  readonly externalReason?: string
  readonly externalBytes: number
  readonly attachmentCount: number
  readonly attachmentBytes: number
  readonly active: boolean
  readonly activeReasons: readonly string[]
  readonly memoryResidentOnly?: boolean
  readonly canEvictMemory?: boolean
  readonly canQueueRestartDeletion: boolean
}

export interface SessionCleanupPreviewTrashResult {
  readonly items: readonly SessionCleanupPreviewItem[]
  readonly totalSessions: number
  readonly totalSubagents: number
  readonly totalDshBytes: number
  readonly totalExternalBytes: number
  readonly totalAttachmentBytes: number
  readonly attachmentCount: number
  readonly skippedActiveCount: number
  readonly autoEvictCount?: number
}

export interface SessionCleanupTrashRequest {
  readonly sessionIds: readonly string[]
  readonly includeExternal: boolean
}

export type SessionCleanupTrashItemStatus =
  | 'trashed'
  | 'skipped-active'
  | 'unsupported'
  | 'failed'

export interface SessionCleanupTrashItemResult {
  readonly sessionId: string
  readonly title: string
  readonly status: SessionCleanupTrashItemStatus
  readonly trashId?: string
  readonly code?: string
  readonly message?: string
  readonly activeReasons?: readonly string[]
  readonly canQueueRestartDeletion?: boolean
  readonly externalStatus?: 'moved' | 'cli-pending' | 'dsh-only' | 'missing' | 'skipped' | 'failed' | 'none'
  readonly externalMessage?: string
  readonly freedDshBytes?: number
  readonly freedExternalBytes?: number
  readonly attachmentCount?: number
}

export interface SessionCleanupTrashResult {
  readonly results: readonly SessionCleanupTrashItemResult[]
  readonly trashedCount: number
  readonly skippedActiveCount: number
  readonly failedCount: number
  readonly trashSummary: SessionCleanupTrashSummary
}

export interface SessionTrashAttachmentRef {
  readonly attachmentId: string
  readonly kind: 'image' | 'file'
  readonly name?: string
  readonly bytes?: number
}

export interface SessionTrashMovedItem {
  readonly sessionId?: string
  readonly fromPath: string
  readonly entryName: string
  readonly bytes: number
  readonly kind: 'dir' | 'file'
}

export interface SessionTrashSqlValue {
  readonly i?: number
  readonly r?: number
  readonly s?: string
  readonly b?: string
}

export interface SessionTrashCodexCatalogRow {
  readonly dbPath: string
  readonly cols: readonly string[]
  readonly vals: readonly SessionTrashSqlValue[]
}

export interface SessionTrashExternalManifest {
  readonly adapterId: string
  readonly providerSessionId: string
  readonly mode: 'moved' | 'cli-pending' | 'dsh-only' | 'missing' | 'skipped'
  readonly reason?: string
  readonly movedItems: readonly SessionTrashMovedItem[]
  readonly bytes: number
  readonly codexCatalogRows?: readonly SessionTrashCodexCatalogRow[]
  readonly grokSearchBackupFile?: string
  readonly grokSearchDbPath?: string
  readonly cliDeleteTarget?: {
    readonly command: 'opencode'
    readonly providerSessionId: string
  }
}

export interface SessionTrashWorkspaceSnapshot {
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly archived: boolean
  readonly archivedAt: number | null
  readonly pinned: boolean
}

export interface SessionTrashManifest {
  readonly version: 1
  readonly trashId: string
  readonly trashedAt: number
  readonly callerKey: string
  readonly rootSessionId: string
  readonly title: string
  readonly adapterId: string
  readonly adapterName: string
  readonly workspace: SessionTrashWorkspaceSnapshot
  readonly dshItems: readonly SessionTrashMovedItem[]
  readonly dshBytes: number
  readonly cliSessionRecord: CodingNsCliSessionRecord | null
  readonly userAttachments: readonly SessionTrashAttachmentRef[]
  readonly external: SessionTrashExternalManifest | null
}

export interface SessionTrashEntryView {
  readonly trashId: string
  readonly trashedAt: number
  readonly rootSessionId: string
  readonly title: string
  readonly adapterId: string
  readonly adapterName: string
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly archived: boolean
  readonly subagentCount: number
  readonly dshBytes: number
  readonly externalBytes: number
  readonly externalMode: 'moved' | 'cli-pending' | 'dsh-only' | 'missing' | 'skipped' | 'none'
  readonly externalReason?: string
  readonly attachmentCount: number
  readonly attachmentBytes: number
}

export interface SessionCleanupListTrashResult {
  readonly items: readonly SessionTrashEntryView[]
  readonly totalBytes: number
  readonly corruptedCount: number
}

export interface SessionCleanupRestoreRequest {
  readonly trashIds: readonly string[]
}

export interface SessionCleanupRestoreItemResult {
  readonly trashId: string
  readonly rootSessionId: string
  readonly title: string
  readonly status: 'restored' | 'conflict' | 'failed'
  readonly workspaceFallback?: boolean
  readonly code?: string
  readonly message?: string
  readonly warnings?: readonly string[]
}

export interface SessionCleanupRestoreResult {
  readonly results: readonly SessionCleanupRestoreItemResult[]
  readonly restoredCount: number
  readonly failedCount: number
  readonly trashSummary: SessionCleanupTrashSummary
}

export interface SessionCleanupPurgeRequest {
  readonly trashIds?: readonly string[]
  readonly emptyAll?: boolean
}

export interface SessionCleanupPurgeItemResult {
  readonly trashId: string
  readonly rootSessionId: string
  readonly title: string
  readonly status: 'purged' | 'failed'
  readonly freedBytes: number
  readonly externalCliDeleted?: boolean
  readonly externalCliWarning?: string
  readonly code?: string
  readonly message?: string
}

export interface SessionCleanupAttachmentGcReport {
  readonly scannedSessions: number
  readonly candidateAttachments: number
  readonly removedObjects: number
  readonly freedBytes: number
  readonly skippedShared: number
  readonly aborted: boolean
  readonly warnings: readonly string[]
}

export interface SessionCleanupPurgeResult {
  readonly results: readonly SessionCleanupPurgeItemResult[]
  readonly purgedCount: number
  readonly failedCount: number
  readonly totalFreedBytes: number
  readonly attachmentGc: SessionCleanupAttachmentGcReport
  readonly trashSummary: SessionCleanupTrashSummary
}

export type SessionCleanupJobKind = 'trash' | 'restore' | 'purge'

export type SessionCleanupJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'completed_with_errors'
  | 'cancelled'
  | 'failed'

export type SessionCleanupJobPhase =
  | 'queued'
  | 'processing'
  | 'attachment-gc'
  | 'done'

export interface SessionCleanupJobItemEntry {
  readonly id: string
  readonly sessionId: string
  readonly title: string
  readonly status:
    | 'trashed'
    | 'restored'
    | 'purged'
    | 'skipped-active'
    | 'conflict'
    | 'unsupported'
    | 'failed'
  readonly code?: string
  readonly message?: string
  readonly activeReasons?: readonly string[]
  readonly canQueueRestartDeletion?: boolean
  readonly freedBytes?: number
}

export interface SessionCleanupJobView {
  readonly jobId: string
  readonly kind: SessionCleanupJobKind
  readonly status: SessionCleanupJobStatus
  readonly phase: SessionCleanupJobPhase
  readonly createdAt: number
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly total: number
  readonly completed: number
  readonly succeeded: number
  readonly skipped: number
  readonly failed: number
  readonly freedBytes: number
  readonly currentItemId: string | null
  readonly currentItemTitle: string | null
  readonly cancelRequested: boolean
  readonly includeExternal?: boolean
  readonly emptyAll?: boolean
  readonly error?: string
  readonly attachmentGc?: SessionCleanupAttachmentGcReport
  readonly removedSessionIds: readonly string[]
  readonly items: readonly SessionCleanupJobItemEntry[]
}

export interface SessionCleanupStartTrashRequest extends SessionCleanupTrashRequest {
  readonly titles?: Readonly<Record<string, string>>
}

export interface SessionCleanupStartRestoreRequest extends SessionCleanupRestoreRequest {
  readonly titles?: Readonly<Record<string, string>>
}

export interface SessionCleanupStartPurgeRequest extends SessionCleanupPurgeRequest {
  readonly titles?: Readonly<Record<string, string>>
}

export interface SessionCleanupListJobsResult {
  readonly jobs: readonly SessionCleanupJobView[]
  readonly activeCount: number
  readonly trashSummary: SessionCleanupTrashSummary
}

export interface SessionCleanupCancelJobRequest {
  readonly jobId: string
}

export interface SessionCleanupClearFinishedJobsResult {
  readonly removedCount: number
  readonly jobs: readonly SessionCleanupJobView[]
}

export interface SessionCleanupEvictMemoryRequest {
  readonly sessionIds?: readonly string[]
  readonly archivedOnly?: boolean
}

export type SessionCleanupEvictMemoryItemStatus =
  | 'evicted'
  | 'not-resident'
  | 'skipped-running'
  | 'unsupported'
  | 'failed'

export interface SessionCleanupEvictMemoryItemResult {
  readonly sessionId: string
  readonly status: SessionCleanupEvictMemoryItemStatus
  readonly activeReasons?: readonly string[]
  readonly message?: string
}

export interface SessionCleanupEvictMemoryResult {
  readonly supported: boolean
  readonly results: readonly SessionCleanupEvictMemoryItemResult[]
  readonly evictedCount: number
  readonly skippedRunningCount: number
  readonly notResidentCount: number
  readonly failedCount: number
}

const TRASH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

export function validateTrashId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new SessionCleanupError('SESSION_CLEANUP_INVALID_TRASH_ID', 'Trash ID must be a string')
  }
  const trimmed = value.trim()
  if (
    trimmed !== value
    || trimmed === '.'
    || trimmed === '..'
    || !TRASH_ID_PATTERN.test(trimmed)
  ) {
    throw new SessionCleanupError('SESSION_CLEANUP_INVALID_TRASH_ID', `Invalid trash ID: "${value}"`)
  }
  return trimmed
}
