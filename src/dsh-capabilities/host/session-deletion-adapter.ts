import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'

export interface DshWriteLeaseHandle {
  release(): Promise<void>
}

export interface DshPersistenceLocationAdapter {
  readonly persistence: DshSessionPersistenceLike
  readonly root: string
}

export interface DshSessionPersistenceSnapshotLike {
  readonly header: DshSessionHeaderLike
  readonly formatStatus?: 'current' | 'migration-required'
  readonly revision: string
  readonly eventCount?: number
  readonly sizeBytes?: number
  readonly location?: { readonly kind: string; readonly path: string }
}

export interface DshSessionHeaderLike {
  readonly version: number
  readonly id: string
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: string
  readonly isSeeded: boolean
  readonly origin?: 'subagent' | 'side' | 'rewind'
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

export interface DshSessionPersistenceLike {
  readonly root: string
  readonly compression?: 'zstd' | 'none'
  stat(id: string, options?: { readonly signal?: AbortSignal }): Promise<DshSessionPersistenceSnapshotLike | undefined>
  list(options?: { readonly signal?: AbortSignal }): Promise<readonly DshSessionPersistenceSnapshotLike[]>
  open(id: string, access: 'read' | 'write', options?: { readonly signal?: AbortSignal }): Promise<unknown>
  create(header: unknown, options?: unknown): Promise<unknown>
  hasPendingSession?(id: string): boolean
  acquireWriteLease?(header: DshSessionHeaderLike): Promise<DshWriteLeaseHandle>
}

export interface DshWorkspaceEntityLike {
  readonly id: string
  readonly path?: string
  readonly defaultEnvironmentId?: string
  readonly title: string
  readonly sessionIds: readonly string[]
  detachSession(sessionId: string): Promise<void>
  attachSession?(sessionId: string): Promise<void>
}

export interface DshWorkspaceRegistryLike {
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
  readonly defaultWorkspaceId?: string
  readonly environments?: {
    mainDirectory?(id: string): string | undefined
  }
  list(): readonly DshWorkspaceEntityLike[]
  archiveSession?(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: string): Promise<void>
  pinSession?(sessionId: string): Promise<void>
  unpinSession(sessionId: string): Promise<void>
}

/** Resolve a workspace's main directory on both DSH 0.4.0+ (`environments.mainDirectory`) and 0.3.x (`ws.path`). */
export function readWorkspaceEntityMainDirectory(
  registry: DshWorkspaceRegistryLike | undefined,
  workspace: DshWorkspaceEntityLike,
): string {
  const envId = workspace.defaultEnvironmentId
  if (typeof envId === 'string' && envId.trim() !== '' && typeof registry?.environments?.mainDirectory === 'function') {
    try {
      const dir = registry.environments.mainDirectory(envId.trim())
      if (typeof dir === 'string' && dir.trim() !== '') return dir.trim()
    } catch {
      // Fall back to legacy path field if environment lookup fails.
    }
  }
  return typeof workspace.path === 'string' ? workspace.path : ''
}

export interface DshProjectionCacheTableLike {
  get?(key: string): unknown
  has?(key: string): boolean
  delete(key: string): Promise<boolean>
}

export interface DshStorageDomainFacilityLike {
  get(name: string): { table?(name: string): DshProjectionCacheTableLike | undefined } | undefined
}

export interface DshSpillStoreLike {
  readonly root: string
}

export interface DshSessionQueryLike {
  searchEvents(request: { readonly sessionId: string; readonly query: string }, exec?: { readonly signal?: AbortSignal }): Promise<unknown>
  searchSessions(
    request: {
      readonly query: string
      readonly sessionFilters?: readonly { readonly kind: 'id'; readonly values: readonly string[] }[]
    },
    exec?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly items: readonly unknown[] }>
}

export interface DshSessionSearchLike {
  capabilities?(): { readonly enabled?: boolean }
  searchSession(
    query: { readonly sessionId: string; readonly query: string; readonly limit?: number },
    options?: { readonly signal?: AbortSignal },
  ): Promise<unknown>
}

export interface DshImmediateDeletionAdapter extends DshPersistenceLocationAdapter {
  readonly crossProcessLockSupported: boolean
  readonly exclusiveDeploymentVerified: boolean
}

export interface DshRestartReplayAdapter extends DshImmediateDeletionAdapter {}

export function supportsPersistenceLocation(context: unknown): boolean {
  return readPersistenceLocationAdapter(context) !== undefined
}

export function readPersistenceLocationAdapter(context: unknown): DshPersistenceLocationAdapter | undefined {
  const persistence = readService(context, 'sessionPersistence')
  if (!isObject(persistence)) return undefined
  if (
    typeof persistence.root !== 'string'
    || persistence.root.trim() === ''
    || typeof persistence.stat !== 'function'
    || typeof persistence.list !== 'function'
    || typeof persistence.open !== 'function'
    || typeof persistence.create !== 'function'
  ) {
    return undefined
  }
  return {
    persistence: persistence as unknown as DshSessionPersistenceLike,
    root: persistence.root,
  }
}

export function supportsImmediateSessionDeletion(context: unknown): boolean {
  return readImmediateDeletionAdapter(context) !== undefined
}

export function readImmediateDeletionAdapter(context: unknown): DshImmediateDeletionAdapter | undefined {
  const base = readPersistenceLocationAdapter(context)
  if (base === undefined) return undefined
  const crossProcessLockSupported = typeof base.persistence.acquireWriteLease === 'function'
  const exclusiveDeploymentVerified = readExclusiveDeploymentVerified(context)
  if (!crossProcessLockSupported && !exclusiveDeploymentVerified) return undefined
  return {
    ...base,
    crossProcessLockSupported,
    exclusiveDeploymentVerified,
  }
}

export function supportsRestartSessionDeletionReplay(context: unknown): boolean {
  return readRestartReplayAdapter(context) !== undefined
}

export function readRestartReplayAdapter(context: unknown): DshRestartReplayAdapter | undefined {
  return readImmediateDeletionAdapter(context)
}

export function supportsWorkspaceDeletionCleanup(context: unknown): boolean {
  return readWorkspaceCleanupAdapter(context) !== undefined
}

export function readWorkspaceCleanupAdapter(context: unknown): DshWorkspaceRegistryLike | undefined {
  const registry = readService(context, 'workspaceRegistry')
  if (!isObject(registry)) return undefined
  if (
    typeof registry.list !== 'function'
    || typeof registry.unarchiveSession !== 'function'
    || typeof registry.unpinSession !== 'function'
  ) {
    return undefined
  }
  return registry as unknown as DshWorkspaceRegistryLike
}

export function supportsProjectionDeletionCleanup(context: unknown): boolean {
  return readProjectionCleanupAdapter(context) !== undefined
}

export function readProjectionCleanupAdapter(context: unknown): DshStorageDomainFacilityLike | undefined {
  const storageDomain = readService(context, 'storageDomain')
  if (!isObject(storageDomain) || typeof storageDomain.get !== 'function') return undefined
  return storageDomain as unknown as DshStorageDomainFacilityLike
}

export function supportsSpillDeletionCleanup(context: unknown): boolean {
  return readSpillCleanupAdapter(context) !== undefined
}

export function readSpillCleanupAdapter(context: unknown): DshSpillStoreLike | undefined {
  const spillStore = readService(context, 'spillStore')
  if (!isObject(spillStore) || typeof spillStore.root !== 'string' || spillStore.root.trim() === '') return undefined
  return spillStore as unknown as DshSpillStoreLike
}

export function spillSessionDirName(sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
  return `session-${hash}`
}

export function supportsSearchIndexReconciliation(context: unknown): boolean {
  return readSearchIndexReconcileAdapter(context) !== undefined
    || readSessionSearchReconcileAdapter(context) !== undefined
}

export function readSearchIndexReconcileAdapter(context: unknown): DshSessionQueryLike | undefined {
  const sessionQuery = readService(context, 'sessionQuery')
  if (!isObject(sessionQuery)) return undefined
  if (typeof sessionQuery.searchEvents !== 'function' || typeof sessionQuery.searchSessions !== 'function') {
    return undefined
  }
  return sessionQuery as unknown as DshSessionQueryLike
}

export function readSessionSearchReconcileAdapter(context: unknown): DshSessionSearchLike | undefined {
  const sessionSearch = readService(context, 'sessionSearch')
  if (!isObject(sessionSearch)) return undefined
  if (typeof sessionSearch.searchSession !== 'function') return undefined
  return sessionSearch as unknown as DshSessionSearchLike
}

export function shouldSkipSessionSearchReconcile(sessionSearch: DshSessionSearchLike): boolean {
  if (typeof sessionSearch.capabilities !== 'function') return false
  try {
    return sessionSearch.capabilities()?.enabled === false
  } catch {
    return false
  }
}

/**
 * Determine whether calling `searchEvents`/`searchSessions` for deletion reconciliation
 * can be skipped safely without missing any indexed entry.
 *
 * When `dsh-session-query-sqlite` is configured with `openAt: 'never'`, or with
 * `openAt: 'first-search'` while its SQLite index has never been opened (and does not
 * exist on disk), invoking a search query solely to verify a deleted session would open
 * SQLite and decompress/clone every persisted session into memory for no reason.
 */
export function shouldSkipSearchIndexReconcile(sessionQuery: unknown): boolean {
  if (!isObject(sessionQuery)) return false
  const config = safeReadProp(sessionQuery, 'config')
  if (!isObject(config)) return false
  const openAt = safeReadProp(config, 'openAt')
  if (openAt === 'never') return true
  if (openAt !== 'first-search') return false
  const hasOpened = safeReadProp(sessionQuery, '_db') !== undefined || safeReadProp(sessionQuery, '_ready') !== undefined
  if (hasOpened) return false
  const dbPath = safeReadProp(config, 'path')
  if (dbPath === ':memory:') return true
  if (typeof dbPath === 'string' && dbPath.trim() !== '') {
    try {
      return !existsSync(dbPath)
    } catch {
      return false
    }
  }
  return false
}

function safeReadProp(target: Record<string, unknown>, key: string): unknown {
  try {
    return Reflect.get(target, key)
  } catch {
    return undefined
  }
}

export function readExclusiveDeploymentVerified(context: unknown): boolean {
  const explicit = readService(context, 'codingnsExclusiveDeployment')
  return explicit === true
}

export function readService(context: unknown, name: string): unknown {
  if (!isObject(context)) return undefined
  const getter = Reflect.get(context, 'get')
  if (typeof getter === 'function') {
    try {
      const value = getter.call(context, name)
      if (value !== undefined) return value
    } catch {
      // Fall through to plain property lookup for test fakes.
    }
  }
  try {
    return Reflect.get(context, name)
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
