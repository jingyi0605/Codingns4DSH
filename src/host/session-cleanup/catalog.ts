import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  hasMemoryResidencyReason,
  isMemoryResidencyOnlyReasons,
  readLiveSessionEvictionAdapter,
} from '../../dsh-capabilities/host/live-session-eviction-adapter.js'
import {
  readPersistenceLocationAdapter,
  readRestartReplayAdapter,
  readService,
  readWorkspaceCleanupAdapter,
  readWorkspaceEntityMainDirectory,
  type DshSessionHeaderLike,
  type DshSessionPersistenceSnapshotLike,
} from '../../dsh-capabilities/host/session-deletion-adapter.js'
import type { CodingNsCliSessionRecord } from '../../shared/contracts/cli-adapter.js'
import {
  SESSION_CLEANUP_WORKSPACE_NONE,
  type SessionCleanupAdapterOption,
  type SessionCleanupItem,
  type SessionCleanupListRequest,
  type SessionCleanupListResult,
  type SessionCleanupTrashSummary,
  type SessionCleanupWorkspaceOption,
} from '../../shared/contracts/session-cleanup.js'
import { parseVirtualSessionId } from '../../shared/contracts/peer-host.js'
import type { SessionAdmissionGuard } from '../session-deletion/admission-guard.js'
import type { ArchiveTimestampTracker } from './archive-timestamps.js'
import { measurePathBytes } from './external/fs-utils.js'
import {
  ExternalSessionCleanupRegistry,
  normalizeCleanupAdapterId,
} from './external/registry.js'

const ADAPTER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  dsh: 'DSH Native',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  grok: 'Grok Build',
  pi: 'Pi Agent',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  kimi: 'Kimi CLI',
  'command-code': 'Command Code',
  codebuddy: 'CodeBuddy',
  workbuddy: 'WorkBuddy',
  'cursor-cli': 'Cursor CLI',
  'kiro-cli': 'Kiro CLI',
  qoder: 'Qoder',
  'qoder-cn': 'Qoder CN',
  mcode: 'MiniMax Code',
  zcode: 'ZCode',
  doubao: 'Doubao App',
}

export function adapterDisplayName(adapterId: string): string {
  const normalized = normalizeCleanupAdapterId(adapterId)
  return ADAPTER_DISPLAY_NAMES[normalized] ?? normalized
}

export interface BuildCatalogInput {
  readonly dshContext: unknown
  readonly request: SessionCleanupListRequest
  readonly archiveTimestamps: ArchiveTimestampTracker
  readonly externalRegistry: ExternalSessionCleanupRegistry
  readonly cliRecords: readonly CodingNsCliSessionRecord[]
  readonly trashSummary: SessionCleanupTrashSummary
  readonly admissionGuard?: SessionAdmissionGuard
  readonly signal?: AbortSignal
}

export async function buildSessionCleanupCatalog(
  input: BuildCatalogInput,
): Promise<SessionCleanupListResult> {
  const { dshContext, request, archiveTimestamps, externalRegistry, cliRecords, trashSummary, admissionGuard, signal } = input
  signal?.throwIfAborted()

  const location = readPersistenceLocationAdapter(dshContext)
  if (location === undefined) {
    return {
      backendSupported: false,
      backendReason: 'Session persistence location capability is unavailable on this Host',
      workspaces: [],
      adapters: [],
      items: [],
      totalCount: 0,
      trashSummary,
    }
  }

  const snapshots = await location.persistence.list(signal === undefined ? undefined : { signal })
  const byId = new Map<string, DshSessionPersistenceSnapshotLike>()
  let hasNonJsonl = false
  for (const snap of snapshots) {
    const id = snap.header?.id
    if (typeof id !== 'string' || id.trim() === '' || parseVirtualSessionId(id) !== null) continue
    if (snap.location !== undefined && snap.location.kind !== 'jsonl') {
      hasNonJsonl = true
    }
    byId.set(id, snap)
  }

  // Group subagent sessions under their local root ancestor.
  const childrenByRoot = new Map<string, DshSessionPersistenceSnapshotLike[]>()
  const childSessionIds = new Set<string>()
  for (const snap of byId.values()) {
    const header = snap.header
    if (header.origin !== 'subagent' && !(typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) {
      continue
    }
    const rootId = resolveRootAncestorId(header, byId)
    if (rootId !== undefined && rootId !== header.id) {
      childSessionIds.add(header.id)
      const list = childrenByRoot.get(rootId) ?? []
      list.push(snap)
      childrenByRoot.set(rootId, list)
    }
  }

  // Workspace accounting & archive/pin sets.
  const workspaceRegistry = readWorkspaceCleanupAdapter(dshContext)
  const workspacesRaw = workspaceRegistry?.list() ?? []
  const workspaceBySessionId = new Map<string, { readonly id: string; readonly title: string; readonly path: string }>()
  for (const ws of workspacesRaw) {
    const wsPath = readWorkspaceEntityMainDirectory(workspaceRegistry, ws)
    for (const sid of ws.sessionIds) {
      if (!workspaceBySessionId.has(sid)) {
        workspaceBySessionId.set(sid, { id: ws.id, title: ws.title, path: wsPath })
      }
    }
  }
  const archivedSet = new Set(workspaceRegistry?.archivedSessionIds ?? [])
  const pinnedSet = new Set(workspaceRegistry?.pinnedSessionIds ?? [])

  const cliBySessionId = new Map<string, CodingNsCliSessionRecord>()
  for (const record of cliRecords) {
    cliBySessionId.set(record.dshSessionId, record)
  }

  // Fast runtime activity lookup (O(1) in-memory checks).
  const liveSessions = readService(dshContext, 'sessions') as { get?(id: string): unknown } | undefined
  const liveAgents = readService(dshContext, 'agents') as {
    get?(id: string): { readonly status?: string } | undefined
    list?(): readonly { readonly id?: string; readonly status?: string; readonly session?: { readonly id?: string } }[]
  } | undefined
  const liveJobs = readService(dshContext, 'jobs') as { list?(sessionId?: string): readonly { readonly status?: string }[] } | undefined
  const evictionAdapter = readLiveSessionEvictionAdapter(dshContext)
  const restartSupported = readRestartReplayAdapter(dshContext) !== undefined && (admissionGuard?.isInstalled ?? false)

  const allRootItems: SessionCleanupItem[] = []
  const workspaceCounts = new Map<string, number>()
  const adapterCounts = new Map<string, number>()
  let processedRoots = 0

  for (const snap of byId.values()) {
    signal?.throwIfAborted()
    const sessionId = snap.header.id
    if (childSessionIds.has(sessionId)) continue
    processedRoots += 1
    if ((processedRoots & 15) === 0) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve)
      })
      signal?.throwIfAborted()
    }

    const descendants = childrenByRoot.get(sessionId) ?? []
    const cliRecord = cliBySessionId.get(sessionId)
    const adapterId = normalizeCleanupAdapterId(cliRecord?.adapterId ?? 'dsh')
    const adapterName = adapterDisplayName(adapterId)
    const providerSessionId = cliRecord?.providerSessionId?.trim() || null

    const ws = workspaceBySessionId.get(sessionId)
    const workspaceId = ws?.id ?? null
    const workspaceTitle = ws?.title ?? null

    const title = readFastSessionTitle(dshContext, sessionId, snap.header, cliRecord, liveSessions) ?? sessionId
    const createdAt = typeof snap.header.createdAt === 'number' && Number.isFinite(snap.header.createdAt)
      ? snap.header.createdAt
      : 0
    const updatedAt = await resolveSessionUpdatedAt(snap, cliRecord, createdAt)

    const archived = archivedSet.has(sessionId)
    const pinned = pinnedSet.has(sessionId)
    const recordedArchivedAt = archived ? archiveTimestamps.get(sessionId) : undefined
    const archivedAt = archived ? (recordedArchivedAt ?? updatedAt) : null
    const archivedAtSource = archived
      ? (recordedArchivedAt !== undefined ? 'recorded' : 'estimated')
      : null

    const dshBytes = await estimateDshBytes(snap, descendants)

    const externalInfo = adapterId === 'dsh' || providerSessionId === null
      ? { support: 'none' as const, reason: undefined }
      : externalRegistry.supportFor(adapterId)

    const descendantIds = descendants.map((d) => d.header.id)
    const activeReasons = collectFastActiveReasons({
      sessionId,
      descendantIds,
      liveSessions,
      liveAgents,
      liveJobs,
      admissionGuard,
    })
    const active = activeReasons.length > 0
    const memoryResident = hasMemoryResidencyReason(activeReasons)
    const memoryResidentOnly = isMemoryResidencyOnlyReasons(activeReasons)
    const canEvictMemory = memoryResidentOnly
      && evictionAdapter !== undefined
      && [sessionId, ...descendantIds].every(
        (id) => (liveSessions?.get?.(id) === undefined && liveAgents?.get?.(id) === undefined)
          || evictionAdapter.canEvict(id),
      )

    allRootItems.push({
      sessionId,
      title,
      workspaceId,
      workspaceTitle,
      adapterId,
      adapterName,
      providerSessionId,
      archived,
      archivedAt,
      archivedAtSource,
      pinned,
      createdAt,
      updatedAt,
      subagentCount: descendants.length,
      dshBytes,
      externalSupport: externalInfo.support,
      ...(externalInfo.reason === undefined ? {} : { externalReason: externalInfo.reason }),
      externalBytes: null,
      active,
      activeReasons,
      memoryResident,
      memoryResidentOnly,
      canEvictMemory,
      canQueueRestartDeletion: active && restartSupported && !hasNonJsonl,
    })

    const wsKey = workspaceId ?? SESSION_CLEANUP_WORKSPACE_NONE
    workspaceCounts.set(wsKey, (workspaceCounts.get(wsKey) ?? 0) + 1)
    adapterCounts.set(adapterId, (adapterCounts.get(adapterId) ?? 0) + 1)
  }

  // Apply user filters.
  const filtered = allRootItems.filter((item) => matchesFilter(item, request))
  filtered.sort((left, right) => {
    const rightTime = right.archivedAt ?? right.updatedAt
    const leftTime = left.archivedAt ?? left.updatedAt
    if (rightTime !== leftTime) return rightTime - leftTime
    return left.sessionId.localeCompare(right.sessionId)
  })

  const workspaceOptions: SessionCleanupWorkspaceOption[] = workspacesRaw.map((ws) => ({
    id: ws.id,
    title: ws.title,
    path: readWorkspaceEntityMainDirectory(workspaceRegistry, ws),
    sessionCount: workspaceCounts.get(ws.id) ?? 0,
  }))
  const adapterOptions: SessionCleanupAdapterOption[] = [...adapterCounts.entries()]
    .map(([id, count]) => ({ id, name: adapterDisplayName(id), count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))

  return {
    backendSupported: !hasNonJsonl,
    ...(hasNonJsonl
      ? { backendReason: 'Non-JSONL session persistence backend (such as experimental SQLite) is detected; batch cleanup is read-only for safety' }
      : {}),
    workspaces: workspaceOptions,
    adapters: adapterOptions,
    items: filtered,
    totalCount: allRootItems.length,
    trashSummary,
  }
}

function matchesFilter(item: SessionCleanupItem, request: SessionCleanupListRequest): boolean {
  if (request.workspaceId !== undefined && request.workspaceId !== '') {
    if (request.workspaceId === SESSION_CLEANUP_WORKSPACE_NONE) {
      if (item.workspaceId !== null) return false
    } else if (item.workspaceId !== request.workspaceId) {
      return false
    }
  }
  if (request.archiveFilter === 'archived' && !item.archived) return false
  if (request.archiveFilter === 'active' && item.archived) return false
  if (request.archivedBefore !== undefined || request.archivedAfter !== undefined) {
    if (!item.archived || item.archivedAt === null) return false
    if (request.archivedBefore !== undefined && item.archivedAt > request.archivedBefore) return false
    if (request.archivedAfter !== undefined && item.archivedAt < request.archivedAfter) return false
  }
  if (request.adapterId !== undefined && request.adapterId !== '' && item.adapterId !== normalizeCleanupAdapterId(request.adapterId)) {
    return false
  }
  const q = request.query?.trim().toLowerCase()
  if (q) {
    const haystack = [
      item.title,
      item.sessionId,
      item.workspaceTitle ?? '',
      item.adapterName,
      item.adapterId,
      item.providerSessionId ?? '',
    ].join(' ').toLowerCase()
    if (!haystack.includes(q)) return false
  }
  return true
}

function resolveRootAncestorId(
  header: DshSessionHeaderLike,
  byId: ReadonlyMap<string, DshSessionPersistenceSnapshotLike>,
): string | undefined {
  let current: DshSessionHeaderLike | undefined = header
  const visited = new Set<string>([header.id])
  let rootId: string | undefined
  for (let depth = 0; depth < 32; depth += 1) {
    const parentId = current?.parentSession
    if (typeof parentId !== 'string' || parentId === '' || visited.has(parentId)) break
    const parentSnap = byId.get(parentId)
    if (parentSnap === undefined) break
    visited.add(parentId)
    rootId = parentId
    current = parentSnap.header
  }
  return rootId
}

function extractTitleText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed !== '' ? trimmed : null
  }
  if (typeof value === 'object' && value !== null && typeof (value as { title?: unknown }).title === 'string') {
    const trimmed = (value as { title: string }).title.trim()
    return trimmed !== '' ? trimmed : null
  }
  return null
}

function readFastSessionTitle(
  dshContext: unknown,
  sessionId: string,
  header: DshSessionHeaderLike,
  cliRecord: CodingNsCliSessionRecord | undefined,
  liveSessions?: { get?(id: string): unknown },
): string | null {
  const sessionTitle = readService(dshContext, 'sessionTitle') as { get?(sessionOrId: unknown): unknown } | undefined
  if (typeof sessionTitle?.get === 'function') {
    const sessions = liveSessions ?? (readService(dshContext, 'sessions') as { get?(id: string): unknown } | undefined)
    const liveSession = sessions?.get?.(sessionId)
    if (liveSession !== undefined) {
      try {
        const liveTitle = extractTitleText(sessionTitle.get(liveSession))
        if (liveTitle !== null) return liveTitle
      } catch { /* ignore */ }
    }
  }
  const sessionProjections = readService(dshContext, 'sessionProjections') as {
    getProjectionsFromCache?(
      header: DshSessionHeaderLike,
      keys?: readonly string[],
      options?: { readonly acceptLowerFormatVersion?: boolean },
    ): { readonly values?: Record<string, unknown> } | undefined
  } | undefined
  if (typeof sessionProjections?.getProjectionsFromCache === 'function') {
    try {
      const cached = sessionProjections.getProjectionsFromCache(header, ['title'])
      const title = extractTitleText(cached?.values?.title)
      if (title !== null) return title
    } catch { /* ignore */ }
    try {
      const legacy = sessionProjections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
      const title = extractTitleText(legacy?.values?.title)
      if (title !== null) return title
    } catch { /* ignore */ }
  }
  const projectionCache = readService(dshContext, 'sessionProjectionCache') as {
    cachedSnapshot?(header: DshSessionHeaderLike, keys?: readonly string[]): { readonly values?: Record<string, unknown> } | undefined
  } | undefined
  if (typeof projectionCache?.cachedSnapshot === 'function') {
    try {
      const cached = projectionCache.cachedSnapshot(header, ['title'])
      const title = extractTitleText(cached?.values?.title)
      if (title !== null) return title
    } catch { /* ignore */ }
  }
  if (typeof sessionTitle?.get === 'function') {
    try {
      const fallbackTitle = extractTitleText(sessionTitle.get(sessionId))
      if (fallbackTitle !== null) return fallbackTitle
    } catch { /* ignore */ }
  }
  if (cliRecord?.title && cliRecord.title.trim() !== '') return cliRecord.title.trim()
  return null
}

async function resolveSessionUpdatedAt(
  snap: DshSessionPersistenceSnapshotLike,
  cliRecord: CodingNsCliSessionRecord | undefined,
  createdAt: number,
): Promise<number> {
  let best = createdAt
  if (snap.location?.path) {
    try {
      const st = await stat(snap.location.path)
      if (st.mtimeMs > best) best = Math.trunc(st.mtimeMs)
    } catch { /* ignore */ }
  }
  if (cliRecord?.updatedAt) {
    const parsed = Date.parse(cliRecord.updatedAt)
    if (Number.isFinite(parsed) && parsed > best) best = parsed
  }
  return best
}

async function estimateDshBytes(
  root: DshSessionPersistenceSnapshotLike,
  descendants: readonly DshSessionPersistenceSnapshotLike[],
): Promise<number> {
  let total = 0
  for (const snap of [root, ...descendants]) {
    if (typeof snap.sizeBytes === 'number' && Number.isFinite(snap.sizeBytes) && snap.sizeBytes >= 0) {
      total += snap.sizeBytes
    } else if (snap.location?.path) {
      total += await measurePathBytes(dirname(snap.location.path)).catch(() => 0)
    }
  }
  return total
}

function collectFastActiveReasons(input: {
  readonly sessionId: string
  readonly descendantIds: readonly string[]
  readonly liveSessions: { get?(id: string): unknown } | undefined
  readonly liveAgents: {
    get?(id: string): { readonly status?: string } | undefined
    list?(): readonly { readonly id?: string; readonly status?: string; readonly session?: { readonly id?: string } }[]
  } | undefined
  readonly liveJobs: { list?(sessionId?: string): readonly { readonly status?: string }[] } | undefined
  readonly admissionGuard: SessionAdmissionGuard | undefined
}): readonly string[] {
  const reasons = new Set<string>()
  const allIds = [input.sessionId, ...input.descendantIds]
  for (const id of allIds) {
    if (input.liveSessions?.get?.(id) !== undefined) {
      reasons.add('live-session')
    }
    const agent = input.liveAgents?.get?.(id)
    if (agent !== undefined && agent.status !== undefined && agent.status !== 'idle' && agent.status !== 'disposed') {
      reasons.add('active-turn')
    }
    if (input.admissionGuard?.hasActiveWriter(id)) {
      reasons.add('active-writer')
    }
    try {
      const jobs = input.liveJobs?.list?.(id) ?? []
      if (jobs.some((j) => j.status === 'running' || j.status === 'pending')) {
        reasons.add('active-job')
      }
    } catch { /* ignore */ }
  }
  return [...reasons]
}
