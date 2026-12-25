import type { Context } from '@deepseek-ai/cordis'
import type { AggregateWorkspaceSource, PeerHostWorkspaceSessionSummarySource } from './peer-host-aggregate-service.js'
import { readWorkspaceEntityPath } from '../../workspace-root.js'

export interface DshNativeSummaryFilter {
  readonly isHiddenSession?: (sessionId: string) => boolean
  readonly isHiddenWorkspace?: (workspaceId: string) => boolean
}

export interface DshNativeSummaryOptions {
  /** 本机 session/list 摘要缓存时长；成员指纹未变化时复用，减少断线 5s 探活期间反复扫描持久化目录。 */
  readonly cacheTtlMs?: number
  readonly now?: () => number
}

const DEFAULT_SESSION_LIST_CACHE_TTL_MS = 120_000

/** 从 DSH 原生服务结构探测 workspace/session 摘要；不依赖 DSH 私有 TypeScript 类型。 */
export function createDshNativeSummarySource(
  ctx: Context | undefined,
  sessions: { listRemote(signal?: AbortSignal): Promise<readonly unknown[]>; list(): readonly unknown[] } | undefined,
  filter?: DshNativeSummaryFilter,
  options?: DshNativeSummaryOptions,
): PeerHostWorkspaceSessionSummarySource {
  const workspaceRegistry = readService(ctx, 'workspaceRegistry')
  const sessionList = sessions?.listRemote !== undefined ? sessions.listRemote.bind(sessions) : undefined
  const available = workspaceRegistry !== undefined || sessionList !== undefined
  if (!available) {
    return {
      capabilityId: 'peer-host.native-workspace-session-summary',
      available: false,
      reason: 'DSH 未提供 workspaceRegistry 或 sessionController/listRemote',
      async load() { return [] },
    }
  }
  const cacheTtlMs = Math.max(0, options?.cacheTtlMs ?? DEFAULT_SESSION_LIST_CACHE_TTL_MS)
  const now = options?.now ?? Date.now
  let cachedSessions: { readonly value: readonly unknown[]; readonly fingerprint: string; readonly expiresAt: number } | undefined
  let inFlight: {
    readonly fingerprint: string
    readonly controller: AbortController
    readonly promise: Promise<readonly unknown[]>
    waiters: number
  } | undefined

  const loadSessions = async (fingerprint: string, hasKnownSessions: boolean, signal?: AbortSignal): Promise<readonly unknown[]> => {
    signal?.throwIfAborted()
    if (sessionList === undefined) return readLiveList(sessions)
    const timestamp = now()
    if (
      cacheTtlMs > 0
      && cachedSessions !== undefined
      && cachedSessions.fingerprint === fingerprint
      && timestamp < cachedSessions.expiresAt
    ) {
      return cachedSessions.value
    }
    if (inFlight === undefined || inFlight.fingerprint !== fingerprint) {
      const controller = new AbortController()
      let started: Promise<readonly unknown[]>
      try {
        started = Promise.resolve(sessionList(controller.signal))
      } catch (error) {
        started = Promise.reject(error)
      }
      const current = {
        fingerprint,
        controller,
        waiters: 0,
        promise: started
          .then((value) => {
            if (inFlight === current && cacheTtlMs > 0 && (value.length > 0 || !hasKnownSessions)) {
              cachedSessions = { value, fingerprint, expiresAt: now() + cacheTtlMs }
            }
            return value
          })
          .finally(() => {
            if (inFlight === current) inFlight = undefined
          }),
      }
      // 所有等待方提前取消时，底层 promise 仍可能因 abort 拒绝；挂空 catch 避免未处理拒绝告警。
      void current.promise.catch(() => undefined)
      inFlight = current
    }
    const active = inFlight
    active.waiters += 1
    return waitWithSignal(active.promise, signal, (aborted) => {
      active.waiters -= 1
      if (aborted && active.waiters === 0) {
        if (inFlight === active) inFlight = undefined
        active.controller.abort(signal?.reason)
      }
    })
  }

  return {
    capabilityId: 'peer-host.native-workspace-session-summary',
    available: true,
    async load(signal) {
      signal?.throwIfAborted()
      const workspaces = readList(workspaceRegistry)
      const liveSessions = readLiveList(sessions)
      const membership = buildMembershipFingerprint(workspaceRegistry, workspaces, liveSessions)
      const sessionsValue = await loadSessions(membership.fingerprint, membership.hasKnownSessions, signal)
      // 始终用最新内存态 workspaces 与 filter 重新投影，确保隐藏规则与工作区名称即时生效。
      return buildSummary(readList(workspaceRegistry), sessionsValue, filter, workspaceRegistry)
    },
  }
}

function buildSummary(
  workspaces: readonly unknown[],
  sessions: readonly unknown[],
  filter?: DshNativeSummaryFilter,
  workspaceRegistry?: Record<string, unknown>,
): readonly AggregateWorkspaceSource[] {
  const entries = new Map<string, { name: string; path: string; sessions: unknown[] }>()
  for (const raw of workspaces) {
    const value = asRecord(raw)
    const id = readText(value, ['id', 'workspaceId', 'key'])
    if (id === null || filter?.isHiddenWorkspace?.(id) === true) continue
    entries.set(id, {
      name: readText(value, ['displayName', 'name', 'title']) ?? id,
      path: readWorkspaceEntityPath(value, workspaceRegistry) ?? id,
      sessions: [],
    })
  }
  for (const raw of sessions) {
    const value = asRecord(raw)
    const id = readText(value, ['id', 'sessionId', 'key'])
    if (id === null || filter?.isHiddenSession?.(id) === true) continue
    const workspaceId = readText(value, ['workspaceId']) ?? readNestedText(value, ['workspace', 'id']) ?? 'default'
    if (filter?.isHiddenWorkspace?.(workspaceId) === true) continue
    const entry = entries.get(workspaceId) ?? { name: workspaceId === 'default' ? '默认工作区' : workspaceId, path: readText(value, ['cwd']) ?? workspaceId, sessions: [] }
    entry.sessions.push(value)
    entries.set(workspaceId, entry)
  }
  return [...entries.entries()].map(([workspaceId, entry]) => ({
    workspaceId,
    displayName: entry.name,
    path: entry.path,
    sessions: entry.sessions.flatMap((raw) => {
      const value = asRecord(raw)
      const sessionId = readText(value, ['id', 'sessionId', 'key'])
      if (sessionId === null) return []
      return [{
        sessionId,
        title: value?.blank === true ? '' : readText(value, ['title', 'name', 'displayName']) ?? sessionId,
        status: readText(value, ['status', 'state']) ?? 'unknown',
        updatedAt: readTimestamp(value, ['updatedAt', 'updated', 'lastUpdatedAt', 'createdAt']),
        blank: value?.blank === true,
      }]
    }),
  }))
}

function readService(ctx: Context | undefined, name: string): Record<string, unknown> | undefined {
  if (ctx === undefined) return undefined
  try {
    return asRecord(ctx.get(name)) ?? undefined
  } catch {
    return undefined
  }
}

function readList(value: Record<string, unknown> | undefined): readonly unknown[] {
  if (value === undefined || typeof value.list !== 'function') return []
  try {
    const result = value.list()
    return Array.isArray(result) ? result : []
  } catch {
    return []
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function readText(value: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (value === null) return null
  for (const key of keys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}

function readNestedText(value: Record<string, unknown> | null, path: readonly string[]): string | null {
  let current: unknown = value
  for (const key of path) {
    const record = asRecord(current)
    if (record === null) return null
    current = record[key]
  }
  return typeof current === 'string' && current.trim() !== '' ? current.trim() : null
}

function readTimestamp(value: Record<string, unknown> | null, keys: readonly string[]): number {
  if (value !== null) {
    for (const key of keys) {
      const candidate = value[key]
      if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
      if (typeof candidate === 'string') {
        const parsed = Date.parse(candidate)
        if (Number.isFinite(parsed)) return parsed
      }
    }
  }
  return 0
}

function readLiveList(
  sessions: { list(): readonly unknown[] } | undefined,
): readonly unknown[] {
  if (sessions === undefined) return []
  try {
    const result = sessions.list()
    return Array.isArray(result) ? result : []
  } catch {
    return []
  }
}

function readStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const items: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item !== '') items.push(item)
  }
  return items
}

function buildMembershipFingerprint(
  workspaceRegistry: Record<string, unknown> | undefined,
  workspaces: readonly unknown[],
  liveSessions: readonly unknown[],
): { readonly fingerprint: string; readonly hasKnownSessions: boolean } {
  let hasKnownSessions = false
  const workspaceParts: string[] = []
  for (const raw of workspaces) {
    const record = asRecord(raw)
    const id = readText(record, ['id', 'workspaceId', 'key']) ?? ''
    const memberIds = readStringList(record?.sessionIds)
    if (memberIds.length > 0) hasKnownSessions = true
    workspaceParts.push(`${id}=${memberIds.join(',')}`)
  }
  let archivedIds: readonly string[] = []
  try {
    archivedIds = readStringList(workspaceRegistry?.archivedSessionIds)
  } catch {
    archivedIds = []
  }
  const liveIds: string[] = []
  for (const raw of liveSessions) {
    const id = readText(asRecord(raw), ['id', 'sessionId', 'key'])
    if (id !== null) liveIds.push(id)
  }
  if (liveIds.length > 0) hasKnownSessions = true
  return {
    fingerprint: `w:${workspaceParts.join(';')}|a:${archivedIds.join(',')}|l:${liveIds.join(',')}`,
    hasKnownSessions,
  }
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

function waitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onRelease: (aborted: boolean) => void,
): Promise<T> {
  if (signal === undefined) {
    return promise.finally(() => onRelease(false))
  }
  if (signal.aborted) {
    onRelease(true)
    return Promise.reject(abortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    let finished = false
    const release = (aborted: boolean): void => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', handleAbort)
      onRelease(aborted)
    }
    const handleAbort = (): void => {
      release(true)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    promise.then(
      (value) => {
        if (finished) return
        release(false)
        resolve(value)
      },
      (error: unknown) => {
        if (finished) return
        release(false)
        reject(error)
      },
    )
  })
}
