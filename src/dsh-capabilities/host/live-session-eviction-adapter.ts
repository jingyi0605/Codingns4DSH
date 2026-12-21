import { readService } from './session-deletion-adapter.js'

const MEMORY_RESIDENCY_ONLY_REASONS = new Set<string>([
  'live-session',
  'live-agent',
  'live-writer',
  'active-writer',
])

export type DshLiveSessionEvictionStatus =
  | 'evicted'
  | 'not-resident'
  | 'blocked'
  | 'unsupported'
  | 'failed'

export interface DshLiveSessionEvictionResult {
  readonly status: DshLiveSessionEvictionStatus
  readonly reason?: string
}

export interface DshLiveSessionEvictionOptions {
  /**
   * When true, snapshot the session's list summary before disposal and re-emit
   * `api-session/added` as a cold (persisted, non-live) summary after disposal so
   * the session stays visible in DSH's sidebar / archived list without requiring
   * a full reload. Set to false when evicting immediately prior to Trash/deletion.
   */
  readonly preserveInSessionList?: boolean
}

export interface DshLiveSessionEvictionAdapter {
  canEvict(sessionId: string): boolean
  evict(sessionId: string, options?: DshLiveSessionEvictionOptions): Promise<DshLiveSessionEvictionResult>
}

interface LiveSessionsLike {
  get?(id: string): unknown
}

interface LiveAgentLike {
  readonly status?: string
  readonly session?: unknown
}

interface LiveAgentsLike {
  get?(id: string): LiveAgentLike | undefined
}

interface LiveJobsLike {
  list?(sessionId?: string): readonly { readonly owner?: string; readonly status?: string }[]
}

interface CordisFiberLike {
  readonly _disposables?: Iterable<unknown>
}

interface CordisRuntimeLike {
  readonly fibers?: Iterable<CordisFiberLike>
}

interface CordisRegistryLike {
  values(): Iterable<CordisRuntimeLike>
}

interface SessionControllerListStateLike {
  summaryFor?(session: unknown): Record<string, unknown> | undefined
}

interface SessionControllerLike {
  readonly listState?: SessionControllerListStateLike
}

/**
 * Return true iff every active reason represents pure in-memory residency (a live
 * Session/Agent object or its idle write handle) with no running turn, background
 * job, schedule, active subagent, or recent external write. Unknown reasons fail
 * closed and return false.
 */
export function isMemoryResidencyOnlyReasons(reasons: readonly string[]): boolean {
  if (reasons.length === 0) return false
  return reasons.every((reason) => MEMORY_RESIDENCY_ONLY_REASONS.has(reason))
}

/**
 * Return true if any reason indicates that the session is currently resident in
 * the Host process memory.
 */
export function hasMemoryResidencyReason(reasons: readonly string[]): boolean {
  return reasons.some((reason) => MEMORY_RESIDENCY_ONLY_REASONS.has(reason))
}

export function supportsLiveSessionEviction(dshContext: unknown): boolean {
  return readLiveSessionEvictionAdapter(dshContext) !== undefined
}

/**
 * Structural adapter over DSH's Cordis runtime (`ctx.registry` + `agentLoop.lifecycle(<id>)`
 * effect disposer). Keeps all DSH/Cordis internals isolated inside `src/dsh-capabilities/`.
 */
export function readLiveSessionEvictionAdapter(dshContext: unknown): DshLiveSessionEvictionAdapter | undefined {
  if (!isObject(dshContext)) return undefined
  const sessions = readService(dshContext, 'sessions') as LiveSessionsLike | undefined
  if (!isObject(sessions) || typeof sessions.get !== 'function') return undefined
  const registry = readCordisRegistry(dshContext)
  if (registry === undefined) return undefined

  const agents = readService(dshContext, 'agents') as LiveAgentsLike | undefined
  const jobs = (readService(dshContext, 'jobs') ?? readService(dshContext, 'jobRegistry')) as LiveJobsLike | undefined

  return {
    canEvict(sessionId: string): boolean {
      const trimmed = sessionId.trim()
      if (trimmed === '') return false
      const liveSession = safeGetSession(sessions, trimmed)
      const liveAgent = safeGetAgent(agents, trimmed)
      if (liveSession === undefined && liveAgent === undefined) return false
      if (liveAgent !== undefined && isBusyAgentStatus(liveAgent.status)) return false
      return findLifecycleDisposer(dshContext, registry, trimmed) !== undefined
    },

    async evict(
      sessionId: string,
      options: DshLiveSessionEvictionOptions = {},
    ): Promise<DshLiveSessionEvictionResult> {
      const trimmed = sessionId.trim()
      if (trimmed === '') return { status: 'failed', reason: 'invalid-session-id' }

      const liveSession = safeGetSession(sessions, trimmed)
      const liveAgent = safeGetAgent(agents, trimmed)
      if (liveSession === undefined && liveAgent === undefined) {
        return { status: 'not-resident' }
      }

      if (liveAgent !== undefined && isBusyAgentStatus(liveAgent.status)) {
        return { status: 'blocked', reason: 'active-turn' }
      }

      if (hasRunningJob(jobs, trimmed)) {
        return { status: 'blocked', reason: 'active-job' }
      }

      const waterfallActivity = await readWaterfallActivity(dshContext, trimmed)
      if (waterfallActivity !== undefined) {
        return { status: 'blocked', reason: waterfallActivity }
      }

      const disposer = findLifecycleDisposer(dshContext, registry, trimmed)
      if (disposer === undefined) {
        return { status: 'unsupported', reason: 'lifecycle-effect-not-found' }
      }

      const coldSummary = options.preserveInSessionList === true && liveSession !== undefined
        ? buildColdSummary(dshContext, liveSession)
        : undefined

      try {
        await disposer()
      } catch (error) {
        return {
          status: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        }
      }

      const stillInSessions = safeGetSession(sessions, trimmed) !== undefined
      const stillInAgents = safeGetAgent(agents, trimmed) !== undefined
      if (stillInSessions || stillInAgents) {
        return { status: 'failed', reason: 'still-resident-after-dispose' }
      }

      if (coldSummary !== undefined) {
        reannounceColdSessionSummary(dshContext, coldSummary)
      }

      return { status: 'evicted' }
    },
  }
}

function readCordisRegistry(dshContext: Record<string, unknown>): CordisRegistryLike | undefined {
  const registry = safeReadProp(dshContext, 'registry')
  if (isObject(registry) && typeof registry.values === 'function') {
    return registry as unknown as CordisRegistryLike
  }
  return undefined
}

function findLifecycleDisposer(
  dshContext: Record<string, unknown>,
  registry: CordisRegistryLike,
  sessionId: string,
): (() => unknown) | undefined {
  const targetLabel = `agentLoop.lifecycle(${sessionId})`
  const knownEffectSymbol = readCordisEffectSymbol(dshContext)

  let runtimes: Iterable<CordisRuntimeLike>
  try {
    runtimes = registry.values()
  } catch {
    return undefined
  }

  for (const runtime of runtimes) {
    if (!isObject(runtime)) continue
    const fibers = safeReadProp(runtime, 'fibers')
    if (!isIterable(fibers)) continue
    for (const fiber of fibers) {
      if (!isObject(fiber)) continue
      const disposables = safeReadProp(fiber, '_disposables')
      if (!isIterable(disposables)) continue
      for (const disposable of disposables) {
        if (typeof disposable !== 'function') continue
        const label = readEffectLabel(disposable, knownEffectSymbol)
        if (label === targetLabel) {
          return disposable as () => unknown
        }
      }
    }
  }
  return undefined
}

function readCordisEffectSymbol(dshContext: Record<string, unknown>): symbol | undefined {
  const ctor = safeReadProp(dshContext, 'constructor')
  if (typeof ctor !== 'function') return undefined
  const sym = safeReadProp(ctor as unknown as Record<string, unknown>, 'effect')
  return typeof sym === 'symbol' ? sym : undefined
}

function readEffectLabel(disposable: Function, knownSymbol: symbol | undefined): string | undefined {
  if (knownSymbol !== undefined) {
    try {
      const meta = (disposable as unknown as Record<PropertyKey, unknown>)[knownSymbol]
      if (isObject(meta) && typeof meta.label === 'string') return meta.label
    } catch {
      // Fall through to symbol scan.
    }
  }
  try {
    for (const sym of Object.getOwnPropertySymbols(disposable)) {
      const meta = (disposable as unknown as Record<PropertyKey, unknown>)[sym]
      if (isObject(meta) && typeof meta.label === 'string') return meta.label
    }
  } catch {
    // Ignore reflection failures on exotic functions.
  }
  return undefined
}

function buildColdSummary(
  dshContext: Record<string, unknown>,
  liveSession: unknown,
): Record<string, unknown> | undefined {
  const controller = readService(dshContext, 'sessionController') as SessionControllerLike | undefined
  if (!isObject(controller)) return undefined
  const listState = safeReadProp(controller, 'listState') as SessionControllerListStateLike | undefined
  if (!isObject(listState) || typeof listState.summaryFor !== 'function') return undefined
  try {
    const summary = listState.summaryFor(liveSession)
    if (!isObject(summary)) return undefined
    return {
      ...summary,
      agentAvailable: false,
      running: false,
    }
  } catch {
    return undefined
  }
}

function reannounceColdSessionSummary(
  dshContext: Record<string, unknown>,
  coldSummary: Record<string, unknown>,
): void {
  const emit = safeReadProp(dshContext, 'emit')
  if (typeof emit !== 'function') return
  try {
    emit.call(dshContext, 'api-session/added', coldSummary)
  } catch {
    // Best-effort UI resync; client also refreshes explicitly when invoked from dialog.
  }
}

function safeGetSession(sessions: LiveSessionsLike, sessionId: string): unknown {
  try {
    return sessions.get?.(sessionId)
  } catch {
    return undefined
  }
}

function safeGetAgent(agents: LiveAgentsLike | undefined, sessionId: string): LiveAgentLike | undefined {
  if (agents === undefined || typeof agents.get !== 'function') return undefined
  try {
    return agents.get(sessionId)
  } catch {
    return undefined
  }
}

function isBusyAgentStatus(status: unknown): boolean {
  return typeof status === 'string' && status !== '' && status !== 'idle' && status !== 'disposed'
}

function hasRunningJob(jobs: LiveJobsLike | undefined, sessionId: string): boolean {
  if (jobs === undefined || typeof jobs.list !== 'function') return false
  try {
    const listed = jobs.list(sessionId)
    return Array.isArray(listed) && listed.some(
      (job) => (job.owner === undefined || job.owner === sessionId)
        && (job.status === 'running' || job.status === 'stopping' || job.status === 'pending'),
    )
  } catch {
    // Fail closed if job inspection throws.
    return true
  }
}

async function readWaterfallActivity(dshContext: Record<string, unknown>, sessionId: string): Promise<string | undefined> {
  const waterfall = readService(dshContext, 'waterfall')
  if (typeof waterfall !== 'function') return undefined
  try {
    const activities = await (waterfall as (
      name: string,
      req: { readonly sessionId: string },
      fallback: () => Promise<unknown[]>,
    ) => Promise<unknown[]>).call(dshContext, 'workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    if (!Array.isArray(activities) || activities.length === 0) return undefined
    for (const item of activities) {
      if (isObject(item) && typeof item.kind === 'string' && item.kind.trim() !== '') {
        return item.kind.trim()
      }
    }
    return 'workspace-activity'
  } catch {
    return 'session-activity-waterfall-failed'
  }
}

function safeReadProp(target: Record<string, unknown>, key: string): unknown {
  try {
    return Reflect.get(target, key)
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return value !== null
    && value !== undefined
    && typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'
}
