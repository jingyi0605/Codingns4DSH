import type { CodingNsCliAdapterDescriptor } from '../../shared/contracts/cli-adapter.js'
import {
  hasDisplayableSubscriptionUsage,
  type CliSubscriptionOverviewAdapterResult,
  type CliSubscriptionOverviewCandidate,
  type CliSubscriptionOverviewCandidatesResult,
  type CliSubscriptionOverviewEntry,
  type CliSubscriptionOverviewSnapshot,
  type CliSubscriptionUsage,
} from '../../shared/contracts/subscription.js'

const DEFAULT_CACHE_TTL_MS = 60_000

const ADAPTER_OVERVIEW_ORDER: readonly string[] = [
  'codex',
  'claude-code',
  'antigravity',
  'grok',
  'zcode',
  'kimi',
  'qoder',
  'qoder-cn',
  'codebuddy',
  'workbuddy',
  'command-code',
  'opencode',
  'dsh',
]

const ADAPTER_ORDER_INDEX = new Map<string, number>(
  ADAPTER_OVERVIEW_ORDER.map((id, index) => [id, index]),
)

export type SubscriptionOverviewCandidate = CliSubscriptionOverviewCandidate

export interface SubscriptionOverviewServiceOptions {
  readonly readCatalog: () => Promise<readonly CodingNsCliAdapterDescriptor[]>
  readonly readSubscription: (adapterId: string, options?: { readonly refresh?: boolean }) => Promise<CliSubscriptionUsage | null>
  readonly cacheTtlMs?: number | (() => number)
  readonly now?: () => number
}

interface AdapterCacheRecord {
  readonly expiresAt: number
  readonly result: CliSubscriptionOverviewAdapterResult
}

interface AdapterInFlightRecord {
  readonly force: boolean
  readonly promise: Promise<CliSubscriptionOverviewAdapterResult>
}

/**
 * Parallel multi-adapter subscription quota aggregator for the Environment card.
 *
 * Maintains independent per-adapter caching and in-flight deduplication so the
 * Client can refresh adapters incrementally without blocking on the slowest one
 * or discarding healthy cached rows on transient errors.
 */
export class SubscriptionOverviewService {
  private readonly readCatalog: () => Promise<readonly CodingNsCliAdapterDescriptor[]>
  private readonly readSubscription: (adapterId: string, options?: { readonly refresh?: boolean }) => Promise<CliSubscriptionUsage | null>
  private readonly resolveCacheTtlMs: () => number
  private readonly now: () => number
  private readonly adapterCache = new Map<string, AdapterCacheRecord>()
  private readonly adapterInFlight = new Map<string, AdapterInFlightRecord>()

  constructor(options: SubscriptionOverviewServiceOptions) {
    this.readCatalog = options.readCatalog
    this.readSubscription = options.readSubscription
    const configuredTtl = options.cacheTtlMs
    this.resolveCacheTtlMs = typeof configuredTtl === 'function'
      ? configuredTtl
      : () => configuredTtl ?? DEFAULT_CACHE_TTL_MS
    this.now = options.now ?? Date.now
  }

  invalidate(): void {
    this.adapterCache.clear()
  }

  async listCandidates(): Promise<CliSubscriptionOverviewCandidatesResult> {
    return { candidates: await this.resolveCandidates() }
  }

  async readAdapter(
    rawAdapterId: string,
    options: { readonly refresh?: boolean; readonly adapterName?: string } = {},
  ): Promise<CliSubscriptionOverviewAdapterResult> {
    const adapterId = rawAdapterId === 'codebuddy-cn' ? 'codebuddy' : rawAdapterId.trim()
    const refresh = options.refresh === true
    const nowMs = this.now()

    if (!refresh) {
      const cached = this.adapterCache.get(adapterId)
      if (cached !== undefined && nowMs < cached.expiresAt) {
        return cached.result
      }
    }

    const existing = this.adapterInFlight.get(adapterId)
    if (existing !== undefined && (!refresh || existing.force)) {
      return existing.promise
    }

    const request = this.fetchSingleAdapter(adapterId, options.adapterName, refresh)
    this.adapterInFlight.set(adapterId, { force: refresh, promise: request })
    try {
      return await request
    } finally {
      if (this.adapterInFlight.get(adapterId)?.promise === request) {
        this.adapterInFlight.delete(adapterId)
      }
    }
  }

  async read(options: { readonly refresh?: boolean } = {}): Promise<CliSubscriptionOverviewSnapshot> {
    const refresh = options.refresh === true
    const candidates = await this.resolveCandidates()
    const results = await Promise.all(
      candidates.map((candidate) => this.readAdapter(candidate.id, { refresh, adapterName: candidate.name })),
    )
    const entries: CliSubscriptionOverviewEntry[] = []
    for (const item of results) {
      if (item.status === 'ok' && item.entry !== null) {
        entries.push(item.entry)
      }
    }
    return {
      entries,
      capturedAt: new Date(this.now()).toISOString(),
    }
  }

  private async fetchSingleAdapter(
    adapterId: string,
    adapterName?: string,
    refresh: boolean = false,
  ): Promise<CliSubscriptionOverviewAdapterResult> {
    try {
      const usage = await this.readSubscription(adapterId, refresh ? { refresh: true } : undefined)
      const nowMs = this.now()
      const capturedAt = new Date(nowMs).toISOString()
      const result: CliSubscriptionOverviewAdapterResult = hasDisplayableSubscriptionUsage(usage)
        ? {
            adapterId,
            status: 'ok',
            entry: {
              adapterId,
              adapterName: adapterName?.trim() || (adapterId === 'dsh' ? 'DeepSeek Harness' : adapterId),
              usage,
            },
            capturedAt,
          }
        : {
            adapterId,
            status: 'empty',
            entry: null,
            capturedAt,
          }
      // Only cache positive snapshots: upstream readers return null on transient 429/timeout
      // errors as well, so caching 'empty' would prolong rate-limit recovery.
      if (result.status === 'ok') {
        this.adapterCache.set(adapterId, {
          expiresAt: nowMs + Math.max(0, this.resolveCacheTtlMs()),
          result,
        })
      }
      return result
    } catch {
      return {
        adapterId,
        status: 'error',
        entry: null,
        capturedAt: new Date(this.now()).toISOString(),
      }
    }
  }

  private async resolveCandidates(): Promise<readonly SubscriptionOverviewCandidate[]> {
    let adapters: readonly CodingNsCliAdapterDescriptor[] = []
    try {
      adapters = await this.readCatalog()
    } catch {
      adapters = []
    }
    const seen = new Set<string>()
    const candidates: SubscriptionOverviewCandidate[] = []
    for (const adapter of adapters) {
      if (!adapter.enabled || !adapter.installed) continue
      const normalizedId = adapter.id === 'codebuddy-cn' ? 'codebuddy' : adapter.id
      if (normalizedId === '' || seen.has(normalizedId)) continue
      seen.add(normalizedId)
      candidates.push({ id: normalizedId, name: adapter.name || normalizedId })
    }
    if (!seen.has('dsh')) {
      seen.add('dsh')
      candidates.push({ id: 'dsh', name: 'DeepSeek Harness' })
    }
    candidates.sort(compareCandidates)
    return candidates
  }
}

function compareCandidates(left: SubscriptionOverviewCandidate, right: SubscriptionOverviewCandidate): number {
  const leftOrder = ADAPTER_ORDER_INDEX.get(left.id) ?? Number.MAX_SAFE_INTEGER
  const rightOrder = ADAPTER_ORDER_INDEX.get(right.id) ?? Number.MAX_SAFE_INTEGER
  if (leftOrder !== rightOrder) return leftOrder - rightOrder
  return left.id.localeCompare(right.id)
}
