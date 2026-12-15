import { spawnSync } from 'node:child_process'
import type {
  CodingNsCliAdapterId,
  CodingNsCliModel,
  CodingNsCliModelCatalog,
  CodingNsCliServiceTier,
  CodingNsCliSessionConfig,
} from '../../shared/contracts/cli-adapter.js'
import type {
  CliSubscriptionResetOutcome,
  MagpieQuota,
  MagpieQuotaCheckin,
  MagpieQuotaWindow,
  MagpieRouteUsage,
  MagpieSessionUsage,
  MagpieUsageSnapshot,
  MagpieUsageTotals,
} from '../../shared/contracts/subscription.js'
import type {
  MagpieDashboardPeriod,
  MagpieDashboardAvailabilityIssue,
  MagpieDashboardStreamChunk,
  MagpieDashboardStreamPart,
  MagpieDashboardQuota,
  MagpieContextPoint,
  MagpieContextSession,
  MagpieQuotaHistory,
  MagpieUsageDashboard,
  MagpieUsageGroup,
  MagpieUsageMetrics,
  MagpieUsageRequest,
  MagpieUsageRequestPage,
  MagpieUsageSeriesPoint,
  MagpieUsageSession,
  MagpieProviderManagementRecord,
} from '../../shared/contracts/magpie-management.js'
import { commandEnvironment, resolveCommandPath, runAsyncCommand, WINDOWS, withCommandSignal } from './process-utils.js'
import { parseMagpieWebProviders } from './magpie-management.js'
import { collapseMagpieQuotaWindows, type MagpieRawQuotaWindow } from './magpie-quota-windows.js'
import { parseMagpieContextResponse } from './magpie-context.js'
import type { MagpieWebService } from './magpie-web.js'
import { claudeModelDisplayName } from './model-catalog.js'

const MAGPIE_CATALOG_TTL_MS = 60_000
const MAGPIE_MODEL_METADATA_TTL_MS = 60_000
const MAGPIE_FAILURE_CACHE_TTL_MS = 5_000
const MAX_MAGPIE_MODEL_METADATA_CACHE_ENTRIES = 4
const MAGPIE_MINIMUM_CLI_VERSION = [0, 1, 1295] as const
const MAGPIE_CLI_TIMEOUT_MS = 10_000
const MAGPIE_HTTP_TIMEOUT_MS = 3_000
const MAGPIE_DASHBOARD_CACHE_TTL_MS = 15_000
const MAGPIE_PROVIDER_CATALOG_TTL_MS = 15_000
const MAX_MAGPIE_CLI_OUTPUT_BYTES = 512 * 1024
const MAX_MAGPIE_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_MAGPIE_ICON_FETCHES = 64
const MAX_MAGPIE_MODELS = 10_000
const MAX_MAGPIE_SESSION_SCAN_ROWS = 10_000
const MAX_MAGPIE_SESSION_IDENTITIES = 16
const MAX_MODEL_TOKEN_LIMIT = 1_000_000_000
const MAGPIE_MODEL_ID_PATTERN = '[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._:/-]*)+'

const MAGPIE_AGENT_BY_ADAPTER: Readonly<Record<string, string>> = {
  'claude-code': 'claude',
  codex: 'codex',
  'command-code': 'commandcode',
  kimi: 'kimi',
  gemini: 'gemini',
  pi: 'pi',
  opencode: 'opencode',
  grok: 'grok',
  mcode: 'minimax-code',
  zcode: 'zcode',
  codebuddy: 'codebuddy',
  workbuddy: 'workbuddy',
  'cursor-cli': 'cursor',
  qoder: 'qoder',
  'qoder-cn': 'qoder-cn',
  antigravity: 'agy',
  dsh: 'dsh',
}

// The DSH catalog uses `dsh`, while its gateway requests are recorded under
// the public client identity `codingns4dsh` in Magpie usage and trace data.
const MAGPIE_USAGE_AGENT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  dsh: ['dsh', 'codingns4dsh'],
  // Command Code ACP identifies its client as `codingns4dsh` in Magpie's
  // usage ledger, while its verified model catalog uses `commandcode`.
  commandcode: ['commandcode', 'codingns4dsh'],
}

/** A safe, non-sensitive title associated with a DSH session identity. */
export interface MagpieSessionNameBinding {
  readonly dshSessionId: string
  readonly providerSessionId?: string
  readonly adapterId: CodingNsCliAdapterId
  readonly name?: string
}

/** Magpie's agent IDs are verified from the matching catalog output. */
export type MagpieAgent = string

interface MagpieModelCatalog {
  readonly models: ReadonlySet<string>
  /** Display labels from the exact Magpie CLI rows, keyed by model ID. */
  readonly displayNames: ReadonlyMap<string, string>
  /** Unique normalized CLI labels; duplicate labels are intentionally omitted. */
  readonly names: ReadonlyMap<string, string>
  /** Origin only; requests are restricted to the local loopback gateway. */
  readonly gatewayOrigin: string | null
}

interface CatalogCacheEntry {
  readonly catalog: MagpieModelCatalog | null
  readonly unavailableIssue: Extract<MagpieDashboardAvailabilityIssue, 'cli-unavailable' | 'cli-version-unsupported' | 'model-catalog-unavailable'> | null
  readonly loadedAt: number
}

export interface MagpieModelMetadata {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly contextWindow?: number
  readonly maxInputTokens?: number
  readonly maxOutputTokens?: number
  readonly inputModalities?: readonly string[]
  readonly outputModalities?: readonly string[]
  readonly reasoningSupported?: boolean
  readonly efforts?: readonly string[]
  readonly serviceTiers?: readonly CodingNsCliServiceTier[]
  readonly capabilities?: readonly string[]
  readonly ownedBy?: string
}

interface ModelMetadataCacheEntry {
  readonly origin: string
  readonly catalogFingerprint: string
  readonly models: ReadonlyMap<string, MagpieModelMetadata> | null
  readonly loadedAt: number
}

interface MagpieSessionRouteRecord {
  readonly route: MagpieRouteUsage
  readonly provider: string
}

interface MagpieSessionLedgerUsage {
  readonly usage: MagpieSessionUsage
  readonly response: { readonly ok: true; readonly value: unknown }
}

interface MagpieSessionLedgerResponse {
  readonly sessionId: string
  readonly response: { readonly ok: true; readonly value: unknown } | { readonly ok: false }
}

export interface MagpieUsageServiceOptions {
  /** Test seam for the bounded `magpie models <agent>` command. */
  readonly readModels?: (agent: MagpieAgent, signal?: AbortSignal) => Promise<string | null>
  readonly readVersion?: (signal?: AbortSignal) => Promise<string | null>
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly timeoutMs?: number
  /** Shared authenticated Web process for the full management dashboard. */
  readonly webApi?: Pick<MagpieWebService, 'requestJson'> & Partial<Pick<MagpieWebService, 'requestAssetDataUrl'>>
  /** Shared catalog CLI work is cancelled when its owning Host feature stops, not by one RPC caller. */
  readonly lifetimeSignal?: AbortSignal
  /** Records per-part dashboard timings without exposing them to the Client. */
  readonly onDashboardTiming?: (timing: MagpieDashboardTiming) => void
}

export interface MagpieDashboardTiming {
  readonly part: MagpieDashboardStreamPart | 'quota-logos'
  readonly elapsedMs: number
}

export interface MagpieUsageRequestOptions {
  readonly period: MagpieDashboardPeriod
  readonly offset: number
  readonly limit: number
  readonly sessionId?: string
  readonly sessionIds?: readonly string[]
  readonly sessionAgent?: string
}

export interface MagpieContextRequestOptions {
  readonly agents: readonly string[]
  readonly sessionIds: readonly string[]
  readonly days?: number
}

export type MagpieAccountPolicy = 'week' | 'expiring' | 'credits'

export interface MagpieAccountPolicyMutationResult {
  readonly user: string
  readonly policy: MagpieAccountPolicy
  readonly enabled: boolean
}

/** Reads usage from the authenticated local Magpie Web API and exact-matches session identity. */
export class MagpieUsageService {
  private readonly readModels: NonNullable<MagpieUsageServiceOptions['readModels']>
  private readonly readVersion: NonNullable<MagpieUsageServiceOptions['readVersion']>
  private readonly request: typeof fetch
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly lifetimeSignal: AbortSignal | undefined
  private readonly webApi: MagpieUsageServiceOptions['webApi']
  private readonly onDashboardTiming: ((timing: MagpieDashboardTiming) => void) | undefined
  /** Agent CLI verification remains isolated; model metadata below is Gateway-wide and shared. */
  private readonly catalogs = new Map<MagpieAgent, CatalogCacheEntry>()
  private readonly catalogLoads = new Map<MagpieAgent, Promise<MagpieModelCatalog | null>>()
  /** `/v1/models` is Gateway-wide, so adapters with the same model set share one normalized response. */
  private readonly modelMetadata = new Map<string, ModelMetadataCacheEntry>()
  private readonly modelMetadataLoads = new Map<string, Promise<ReadonlyMap<string, MagpieModelMetadata> | null>>()
  private versionCheck: { readonly supported: boolean; readonly executableAvailable: boolean; readonly checkedAt: number } | undefined
  private versionLoad: Promise<boolean> | undefined
  private readonly dashboardCache = new Map<MagpieDashboardPeriod, { readonly dashboard: MagpieUsageDashboard; readonly loadedAt: number }>()
  private readonly dashboardRefreshes = new Map<MagpieDashboardPeriod, Promise<MagpieUsageDashboard>>()
  private readonly quotaLogoCache = new Map<string, string | null>()
  private providerCatalog: { readonly records: readonly MagpieProviderManagementRecord[]; readonly loadedAt: number } | undefined

  constructor(options: MagpieUsageServiceOptions = {}) {
    this.readModels = options.readModels ?? readMagpieModels
    // An injected catalog reader represents the whole fake CLI boundary in
    // unit tests; tests that exercise version handling inject readVersion too.
    this.readVersion = options.readVersion ?? (options.readModels === undefined
      ? readMagpieVersion
      : async () => 'magpie 0.1.1295')
    this.request = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? MAGPIE_HTTP_TIMEOUT_MS
    this.lifetimeSignal = options.lifetimeSignal
    this.webApi = options.webApi
    this.onDashboardTiming = options.onDashboardTiming
  }

  async read(
    session: Pick<CodingNsCliSessionConfig, 'adapterId' | 'modelId' | 'providerSessionId'>,
    signal?: AbortSignal,
    includeRoute = false,
    dshSessionId?: string,
    options: { readonly allowPendingSession?: boolean } = {},
  ): Promise<MagpieUsageSnapshot | null> {
    signal?.throwIfAborted()
    const agent = magpieAgentForAdapter(session.adapterId)
    const requestedModelId = cleanText(session.modelId)
    if (agent === null || requestedModelId === null) return null

    const providerSessionId = cleanText(session.providerSessionId)
    const nativeSessionId = cleanText(dshSessionId)
    // Native DSH, AGY and Command Code requests can be indexed by the DSH
    // session identity. Keep the provider-session fallback for older ledgers
    // and for callers that do not have the native ID yet.
    const sessionId = agent === 'dsh'
      ? nativeSessionId ?? providerSessionId
      : agent === 'agy' || agent === 'commandcode'
        ? providerSessionId
      : providerSessionId !== null && providerSessionId !== nativeSessionId ? providerSessionId : null
    // Current AGY, Codex and Command Code gateway requests can carry the
    // Host's native session tag. Codex may use it only after the caller
    // confirms Magpie.
    const nativeTagged = agent === 'dsh' || agent === 'agy' || agent === 'commandcode'
      || agent === 'codex' && options.allowPendingSession === true
    const magpieSessionId = nativeTagged ? nativeSessionId ?? sessionId : sessionId
    // Older gateways can still index the same session by its provider ID.
    const fallbackSessionId = nativeTagged
      && nativeSessionId !== null && providerSessionId !== null && nativeSessionId !== providerSessionId
      ? providerSessionId
      : null
    if (magpieSessionId === null && !options.allowPendingSession) return null
    return this.readFromWeb(agent, requestedModelId, sessionId, magpieSessionId, fallbackSessionId, signal, includeRoute, options.allowPendingSession === true)
  }

  /**
   * Mark Magpie models and enrich their public metadata. The marker is
   * transient catalog data used by model-list UIs, not session provenance.
   */
  async enrichModelCatalog(adapterId: CodingNsCliAdapterId, catalog: CodingNsCliModelCatalog | Promise<CodingNsCliModelCatalog>, signal?: AbortSignal): Promise<CodingNsCliModelCatalog> {
    const agent = magpieAgentForAdapter(adapterId)
    const [resolvedCatalog, agentCatalog] = await Promise.all([
      Promise.resolve(catalog),
      agent === null ? Promise.resolve(null) : this.loadCatalog(agent, signal),
    ])
    if (agent === null || agentCatalog === null) return resolvedCatalog
    const hasMatch = resolvedCatalog.groups.some((group) => group.models.some((model) =>
      resolveCatalogModelId(agent, model.id, agentCatalog, model.name) !== null))
    const exposeMissingCodexModels = adapterId === 'codex'
    if (!hasMatch && !exposeMissingCodexModels) return resolvedCatalog
    const metadata = await this.loadModelMetadata(agentCatalog, signal)

    let changed = false
    let groups = resolvedCatalog.groups.map((group) => {
      let groupChanged = false
      const models = group.models.map((model) => {
        const id = resolveCatalogModelId(agent, model.id, agentCatalog, model.name)
        if (id === null) return model
        const record = metadata?.get(id)
        const mergedModel = record === undefined
          ? model.source === 'magpie' ? model : { ...model, source: 'magpie' as const }
          : mergeMagpieModelMetadata(model, record)
        const name = agent === 'claude' ? claudeModelDisplayName(model.id, mergedModel.name) : mergedModel.name
        const metadataModel = name === mergedModel.name ? mergedModel : { ...mergedModel, name }
        const providerId = providerFromModel(id)
        const enriched = providerId === null || metadataModel.magpieProviderId === providerId
          ? metadataModel : { ...metadataModel, magpieProviderId: providerId }
        if (enriched === model) return model
        groupChanged = true
        return enriched
      })
      if (!groupChanged) return group
      changed = true
      return { ...group, models }
    })

    if (exposeMissingCodexModels) {
      const existingModelIds = new Set(groups.flatMap((group) => group.models.map((model) => model.id)))
      const missingModels = [...agentCatalog.models]
        .filter((id) => !existingModelIds.has(id))
        .map((id): CodingNsCliModel => {
          const record = metadata?.get(id)
          const providerId = providerFromModel(id)
          const model: CodingNsCliModel = {
            id,
            name: record?.name ?? agentCatalog.displayNames.get(id) ?? id,
            efforts: record?.efforts ?? [],
            source: 'magpie',
            ...(providerId === null ? {} : { magpieProviderId: providerId }),
          }
          return record === undefined ? model : mergeMagpieModelMetadata(model, record)
        })
      if (missingModels.length > 0) {
        const codexGroupIndex = groups.findIndex((group) => group.id === 'codex')
        const targetIndex = codexGroupIndex >= 0 ? codexGroupIndex : groups.length > 0 ? 0 : -1
        if (targetIndex >= 0) {
          groups = groups.map((group, index) => index === targetIndex
            ? { ...group, models: [...group.models, ...missingModels] }
            : group)
        } else {
          groups = [{ id: 'codex', name: 'Codex', models: missingModels }]
        }
        changed = true
      }
    }
    return changed ? { ...resolvedCatalog, groups } : resolvedCatalog
  }

  async updateAccountPolicy(input: unknown, signal?: AbortSignal): Promise<MagpieAccountPolicyMutationResult> {
    const update = readMagpieAccountPolicyUpdate(input)
    const path = update.policy === 'credits' ? '/api/settings/codex-credits' : '/api/settings/codex-auto-reset'
    const body = update.policy === 'credits'
      ? { user: update.user, on: update.enabled }
      : { user: update.user, on: update.enabled, when: update.policy }
    const result = await this.requestWebJson(path, { method: 'POST', body }, signal)
    if (!result.ok) throw new Error('Magpie account policy update failed')
    const settings = parseMagpieAccountPolicies(result.value)
    if (settings === null || !magpieAccountPolicyMatches(settings, update)) {
      throw new Error('Magpie account policy update could not be verified')
    }
    return update
  }

  async resetCodexAccount(input: unknown, signal?: AbortSignal): Promise<{ readonly outcome: CliSubscriptionResetOutcome }> {
    const user = readMagpieAccountUser(input)
    const result = await this.requestWebJson('/api/usage/codex-reset', {
      method: 'POST',
      body: { user },
    }, signal)
    if (!result.ok) throw new Error('Magpie Codex reset failed')
    return { outcome: normalizeMagpieResetOutcome(result.value) }
  }

  /** Return an exact, CLI-confirmed Magpie model record for trusted Host use. */
  async readModelMetadata(adapterId: CodingNsCliAdapterId, modelId: string, signal?: AbortSignal): Promise<MagpieModelMetadata | null> {
    signal?.throwIfAborted()
    const agent = magpieAgentForAdapter(adapterId)
    const requestedModelId = cleanText(modelId)
    if (agent === null || requestedModelId === null) return null
    const catalog = await this.loadCatalog(agent, signal)
    if (catalog === null) return null
    const id = resolveCatalogModelId(agent, requestedModelId, catalog, requestedModelId)
    if (id === null) return null
    const metadata = await this.loadModelMetadata(catalog, signal)
    return metadata?.get(id) ?? null
  }

  /** Read one exact, sanitized context session from Magpie's internal Web API. */
  async readContext(options: MagpieContextRequestOptions, signal?: AbortSignal): Promise<MagpieContextSession | null> {
    signal?.throwIfAborted()
    const days = options.days === undefined ? 7 : Math.max(1, Math.min(30, Math.trunc(options.days)))
    const response = await this.readWebJson(`/api/context?days=${days}`, signal)
    // A successful null clears the client's snapshot. A failed poll must retain it.
    if (!response.ok) throw new Error('Magpie context request failed')
    const knownCachePoints = new Set<MagpieContextPoint>()
    const context = parseMagpieContextResponse(response.value, { ...options, onCacheKnown: point => knownCachePoints.add(point) })
    if (context === null || !context.points.some(point => point.cacheTokens === 0)) return context
    // Context and ledger IDs can belong to different sequences. Only hide zero
    // cache values when an exact request or the session supplies unknown evidence.
    const requests = await this.readWebJson(`/api/usage/requests?period=all&offset=0&limit=100&q=${encodeURIComponent(context.key)}`, signal)
    const rows = requests.ok ? readMagpieRequestRows(requests.value) : null
    const root = requests.ok ? asRecord(requests.value) : null
    const data = asRecord(root?.data)
    const total = safeCount(root?.total) ?? safeCount(data?.total)
    const complete = rows !== null && rows.length < 100 && root?.hasMore !== true && data?.hasMore !== true
      && (total === null || total <= rows.length)
    const gatewayRows = (rows ?? []).filter(row => {
      const record = asRecord(row)
      return record !== null && isGatewayRequestRow(record)
    })
    const matching = gatewayRows.flatMap(row => {
      const record = asRecord(row)
      const request = parseMagpieRequestRows([row], context.key, context.agent)[0]
      return record === null || request === undefined ? [] : [{
        request, cacheUnknown: requestCacheUnknown(record), cacheReadTokens: safeCount(record.cache_read),
      }]
    })
    const zeroCacheRows = matching.filter(row => row.cacheReadTokens === 0)
    const sessionCacheUnknown = complete && matching.some(row => row.cacheUnknown)
      && (matching.every(row => row.cacheUnknown) || (zeroCacheRows.length > 0 && zeroCacheRows.every(row => row.cacheUnknown)))
    const points = context.points.map(point => {
      if (point.cacheTokens !== 0 || knownCachePoints.has(point)) return point
      const byTime = point.time === null ? [] : matching.filter(row => row.request.time === point.time)
      const candidates = byTime.length > 0 ? byTime : matching.filter(row => row.request.routeId === point.id
        && (row.request.time === null || point.time === null || row.request.time === point.time))
      // Conflicting rows at the same timestamp are ambiguous; keep the original zero.
      const cacheUnknown = candidates.length === 0 ? sessionCacheUnknown : candidates.every(row => row.cacheUnknown)
      return cacheUnknown ? { ...point, cacheTokens: null } : point
    })
    const cacheTokens = points.some(point => point.cacheTokens === null) ? null : points.reduce((sum, point) => sum + (point.cacheTokens ?? 0), 0)
    const tokens = points.reduce((sum, point) => sum + point.tokens, 0)
    return { ...context, points, cacheTokens, cacheRate: cacheTokens === null || tokens === 0 ? null : Math.min(1, cacheTokens / tokens) }
  }

  /** Read bounded, graph-ready usage and quota data through authenticated Magpie Web. */
  async readDashboard(period: MagpieDashboardPeriod, signal?: AbortSignal, force = false): Promise<MagpieUsageDashboard> {
    signal?.throwIfAborted()
    const cached = this.dashboardCache.get(period)
    if (!force && cached !== undefined) {
      if (this.now() - cached.loadedAt >= MAGPIE_DASHBOARD_CACHE_TTL_MS) {
        void this.refreshDashboard(period).catch(() => undefined)
      }
      return cached.dashboard
    }
    return this.refreshDashboard(period, signal, force)
  }

  /** Stream cumulative dashboard snapshots as each independent Web API part is ready. */
  async *readDashboardStream(period: MagpieDashboardPeriod, signal?: AbortSignal, force = false): AsyncIterable<MagpieDashboardStreamChunk> {
    signal?.throwIfAborted()
    const cached = this.dashboardCache.get(period)
    if (!force && cached !== undefined) {
      const stale = this.now() - cached.loadedAt >= MAGPIE_DASHBOARD_CACHE_TTL_MS
      yield { part: 'cache', dashboard: cached.dashboard, stale }
      if (!stale) return
    }
    let latest: MagpieUsageDashboard | undefined
    for await (const chunk of this.readDashboardNetwork(period, signal)) {
      latest = chunk.dashboard
      yield chunk
    }
    if (latest !== undefined) this.dashboardCache.set(period, { dashboard: latest, loadedAt: this.now() })
  }

  private async refreshDashboard(period: MagpieDashboardPeriod, signal?: AbortSignal, force = false): Promise<MagpieUsageDashboard> {
    const pending = this.dashboardRefreshes.get(period)
    if (!force && pending !== undefined) return awaitWithSignal(pending, signal)
    let request: Promise<MagpieUsageDashboard> | null = null
    const task = (async (): Promise<MagpieUsageDashboard> => {
      let latest: MagpieUsageDashboard | undefined
      for await (const chunk of this.readDashboardNetwork(period, signal)) latest = chunk.dashboard
      if (latest === undefined) throw new Error('Magpie dashboard returned no snapshot')
      if (request !== null && this.dashboardRefreshes.get(period) === request) this.dashboardCache.set(period, { dashboard: latest, loadedAt: this.now() })
      return latest
    })().finally(() => {
      if (request !== null && this.dashboardRefreshes.get(period) === request) this.dashboardRefreshes.delete(period)
    })
    request = task
    this.dashboardRefreshes.set(period, request)
    return awaitWithSignal(request, signal)
  }

  private async *readDashboardNetwork(period: MagpieDashboardPeriod, signal?: AbortSignal): AsyncIterable<MagpieDashboardStreamChunk> {
    const capturedAt = new Date(this.now()).toISOString()
    let dashboard = emptyMagpieDashboard(period, capturedAt)
    let quotas: readonly MagpieDashboardQuota[] | null = null
    let logoLoad: Promise<readonly MagpieDashboardQuota[]> | undefined
    let settingsRead = false
    const results = new Map<MagpieDashboardStreamPart, Promise<{ readonly part: MagpieDashboardStreamPart; readonly value: unknown; readonly ok: boolean }>>([
      ['usage', this.timedDashboardRead('usage', () => this.readWebJson(`/api/usage?period=${magpieWebPeriod(period)}`, signal))],
      ['quotas', this.timedDashboardRead('quotas', () => this.readWebJson('/api/usage/quotas', signal))],
      ['settings', this.timedDashboardRead('settings', () => this.readWebJson('/api/settings', signal))],
      ['history', this.timedDashboardRead('history', () => this.readWebJson('/api/usage/quotas/history?days=30', signal))],
    ])
    const completed = new Map<MagpieDashboardStreamPart, boolean>()
    let policies: MagpieAccountPolicies | null = null
    while (results.size > 0) {
      const result = await Promise.race(results.values())
      results.delete(result.part)
      const response = asRecord(result.value)
      const partOk = result.ok && response?.ok === true
      const partValue = partOk ? response.value : undefined
      if (result.part !== 'settings') completed.set(result.part, partOk)
      if (result.part === 'usage') {
        const parsed = partOk ? parseMagpieDashboardUsage(partValue) : null
        dashboard = {
          ...dashboard,
          usageStatus: parsed === null ? 'unavailable' : 'available',
          aggregate: parsed?.aggregate ?? null,
          series: parsed?.series ?? [],
          agents: parsed?.agents ?? [],
          providers: parsed?.providers ?? [],
          models: parsed?.models ?? [],
          accounts: parsed?.accounts ?? [],
          sessions: parsed?.sessions ?? [],
          sessionCount: parsed?.sessionCount ?? null,
        }
      } else if (result.part === 'quotas') {
        const parsedQuotas = partOk ? parseMagpieQuotaCards(partValue) : null
        quotas = parsedQuotas === null ? null : applyMagpieDashboardAccountPolicies(parsedQuotas, policies)
        dashboard = { ...dashboard, quotaStatus: quotas === null ? 'unavailable' : 'available', quotas: quotas ?? [] }
        if (quotas !== null && settingsRead) logoLoad = this.timedDashboardRead('quota-logos', () => this.attachQuotaLogos(quotas!, signal)).then((logoResult) => logoResult.value)
      } else if (result.part === 'settings') {
        settingsRead = true
        policies = partOk ? parseMagpieAccountPolicies(partValue) : null
        if (quotas !== null && policies !== null) {
          quotas = applyMagpieDashboardAccountPolicies(quotas, policies)
          dashboard = { ...dashboard, quotas }
        }
        if (quotas !== null) logoLoad = this.timedDashboardRead('quota-logos', () => this.attachQuotaLogos(quotas!, signal)).then((logoResult) => logoResult.value)
      } else {
        const parsed = partOk ? parseMagpieQuotaHistory(partValue) : null
        dashboard = { ...dashboard, quotaHistoryStatus: parsed === null ? 'unavailable' : 'available', quotaHistory: parsed ?? [] }
      }
      yield { part: result.part, dashboard, stale: false }
    }
    dashboard = { ...dashboard, availabilityIssue: [...completed.values()].every((ok) => !ok) ? 'web-api-unavailable' : null }
    yield { part: 'complete', dashboard, stale: false }
    if (logoLoad !== undefined) {
      dashboard = { ...dashboard, quotas: await logoLoad }
      yield { part: 'logos', dashboard, stale: false }
    }
  }

  private async timedDashboardRead<T>(part: MagpieDashboardStreamPart | 'quota-logos', read: () => Promise<T>): Promise<{ readonly part: MagpieDashboardStreamPart; readonly value: T; readonly ok: boolean }> {
    const started = this.now()
    try {
      return { part: part === 'quota-logos' ? 'logos' : part, value: await read(), ok: true }
    } finally {
      this.onDashboardTiming?.({ part, elapsedMs: Math.max(0, this.now() - started) })
    }
  }

  /** Read one bounded Web API ledger page and exact-match session identities on Host. */
  async readRequestPage(options: MagpieUsageRequestOptions, signal?: AbortSignal): Promise<MagpieUsageRequestPage | null> {
    signal?.throwIfAborted()
    if (!isMagpieDashboardPeriod(options.period)
      || !Number.isSafeInteger(options.offset) || options.offset < 0 || options.offset > 1_000_000
      || !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) return null
    const sessionId = options.sessionId === undefined ? null : cleanText(options.sessionId)
    const sessionIds = options.sessionIds === undefined
      ? []
      : options.sessionIds.map(cleanText)
    const sessionAgent = options.sessionAgent === undefined ? null : cleanText(options.sessionAgent)
    if ((options.sessionId !== undefined && sessionId === null)
      || sessionIds.some((value): value is null => value === null)
      || sessionIds.length > MAX_MAGPIE_SESSION_IDENTITIES
      || (options.sessionAgent !== undefined && (sessionAgent === null || !isMagpieAgentId(sessionAgent)))
      || ((sessionId === null) !== (sessionAgent === null))
      || (sessionIds.length > 0 && sessionId === null)) return null
    const requestedSessionIds = sessionId === null
      ? []
      : [...new Set([sessionId, ...sessionIds.filter((value): value is string => value !== null)])]
    if (requestedSessionIds.length > MAX_MAGPIE_SESSION_IDENTITIES) return null
    // Usage summaries are returned separately from the request ledger. This keeps
    // the cards complete without preloading rows that belong to later pages.
    const aggregatePromise = this.readRequestAggregate(options.period, sessionAgent, requestedSessionIds, signal)

    const readCandidatePage = async (offset: number, limit: number, querySessionId: string | null): Promise<{ readonly rows: readonly unknown[]; readonly total: number | null } | null> => {
      const query = new URLSearchParams({ period: magpieWebPeriod(options.period), limit: String(limit), offset: String(offset) })
      if (querySessionId !== null) query.set('q', querySessionId)
      const response = await this.readWebJson(`/api/usage/requests?${query.toString()}`, signal)
      if (!response.ok) return null
      const root = asRecord(response.value)
      const data = asRecord(root?.data)
      const rows = readMagpieRequestRows(response.value)
      if (rows === null) return null
      return { rows, total: safeCount(root?.total) ?? safeCount(data?.total) }
    }

    if (sessionId === null) {
      const page = await readCandidatePage(options.offset, options.limit, null)
      if (page === null) return null
      const providerRecords = page.rows.some((row) => routeText(asRecord(row)?.agent) === 'codex')
        ? await this.readProviderCatalog(signal)
        : []
      const items = parseMagpieRequestRows(page.rows, null, null, providerRecords)
      return {
        period: options.period,
        offset: options.offset,
        limit: options.limit,
        total: page.total,
        hasMore: page.total === null ? page.rows.length >= options.limit : options.offset + page.rows.length < page.total,
        sessionId,
        sessionAgent,
        aggregate: await aggregatePromise,
        items: items.slice(0, options.limit),
      }
    }

    // Magpie's `q` is a free-text candidate search, not an exact session filter.
    // Fetch candidates from the beginning and apply the exact filter before paging;
    // otherwise unrelated rows can consume the requested page and hide valid rows.
    //
    // Scanning stops one match past the requested page: enough to fill it and to prove
    // whether another page exists. `total` therefore stays `null` while the identity's
    // candidate window is not exhausted; the page that reads the window's end reports
    // the exact count. Aggregated DSH sessions scan every contributing identity so one
    // provider conversation cannot hide another.
    const candidateLimit = 100
    const requestedEnd = options.offset + options.limit
    const rawRowsByKey = new Map<string, unknown>()
    let fullyScanned = true
    const perIdentityScanLimit = Math.floor(MAX_MAGPIE_SESSION_SCAN_ROWS / requestedSessionIds.length)
    const acceptedAgents = MAGPIE_USAGE_AGENT_ALIASES[sessionAgent!] ?? [sessionAgent!]
    const acceptedSessionIds = new Set(requestedSessionIds)
    const matchesIn = (): number => [...rawRowsByKey.values()].reduce<number>((count, row) => {
      const record = asRecord(row)
      if (record === null) return count
      if (!acceptedSessionIds.has(cleanText(record.session) ?? '') && !acceptedSessionIds.has(cleanText(record.native_session) ?? '')) return count
      return acceptedAgents.includes(cleanText(record.agent) ?? '') ? count + 1 : count
    }, 0)
    for (const querySessionId of requestedSessionIds) {
      let candidateOffset = 0
      let reachedEnd = false
      while (!reachedEnd && candidateOffset < perIdentityScanLimit) {
        const pageLimit = Math.min(candidateLimit, perIdentityScanLimit - candidateOffset)
        const page = await readCandidatePage(candidateOffset, pageLimit, querySessionId)
        if (page === null) return null
        for (const row of page.rows) {
          const key = magpieRequestRowKey(row)
          if (!rawRowsByKey.has(key)) rawRowsByKey.set(key, row)
        }
        const pageLength = page.rows.length
        const nextOffset = candidateOffset + pageLength
        reachedEnd = pageLength === 0
          || nextOffset <= candidateOffset
          || (page.total === null ? pageLength < pageLimit : nextOffset >= page.total)
        candidateOffset = nextOffset
        // Enough rows for this page plus one more: no need to read the rest of the window.
        if (!reachedEnd && matchesIn() > requestedEnd) break
      }
      if (!reachedEnd) fullyScanned = false
    }
    const rawRows = [...rawRowsByKey.values()]
    const providerRecords = rawRows.some((row) => routeText(asRecord(row)?.agent) === 'codex')
      ? await this.readProviderCatalog(signal)
      : []
    const matching = parseMagpieRequestRows(rawRows, sessionId, sessionAgent, providerRecords, requestedSessionIds)
    const total = fullyScanned ? matching.length : null
    return {
      period: options.period,
      offset: options.offset,
      limit: options.limit,
      total,
      hasMore: !fullyScanned || matching.length > requestedEnd,
      sessionId,
      sessionAgent,
      aggregate: await aggregatePromise,
      items: matching.slice(options.offset, requestedEnd),
    }
  }

  private async readRequestAggregate(
    period: MagpieDashboardPeriod,
    sessionAgent: string | null,
    sessionIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<MagpieUsageMetrics | null> {
    const response = await this.readWebJson(`/api/usage?period=${magpieWebPeriod(period)}`, signal)
    if (!response.ok) return null
    const root = usageRecord(response.value)
    if (root === null) return null
    if (sessionIds.length === 0) return readMagpieUsageMetrics(root)
    const sessions = root.sessions
    if (!Array.isArray(sessions) || sessionAgent === null) return null
    const acceptedAgents = MAGPIE_USAGE_AGENT_ALIASES[sessionAgent] ?? [sessionAgent]
    const acceptedIds = new Set(sessionIds)
    let aggregate: MagpieUsageMetrics | null = null
    for (const item of sessions) {
      const record = asRecord(item)
      if (record === null || !acceptedIds.has(usageSessionId(record) ?? '')
        || !acceptedAgents.includes(cleanText(record.agent) ?? '')) continue
      aggregate = aggregate === null
        ? readMagpieUsageMetrics(record)
        : sumMagpieUsageMetrics(aggregate, readMagpieUsageMetrics(record))
    }
    return aggregate
  }

  private async readFromWeb(
    agent: MagpieAgent,
    modelId: string,
    sessionId: string | null,
    magpieSessionId: string | null,
    fallbackSessionId: string | null,
    signal: AbortSignal | undefined,
    includeRoute: boolean,
    allowPendingSession: boolean,
  ): Promise<MagpieUsageSnapshot | null> {
    const capturedAt = new Date(this.now()).toISOString()
    const [usageResult, sessionResult, quotaResult, settingsResult] = await Promise.all([
      this.readWebJson('/api/usage?period=today', signal),
      this.readWebJson('/api/usage?period=all', signal),
      this.readWebJson('/api/usage/quotas', signal),
      agent === 'codex' ? this.readWebJson('/api/settings', signal) : Promise.resolve({ ok: false as const }),
    ])
    const aggregate = usageResult.ok ? readTotals(usageResult.value) : null
    const primarySession = sessionResult.ok && magpieSessionId !== null
      ? readSession(sessionResult.value, agent, magpieSessionId)
      : null
    const fallbackSession = primarySession === null && sessionResult.ok && fallbackSessionId !== null
      ? readSession(sessionResult.value, agent, fallbackSessionId)
      : null
    // Magpie's all-time summary can omit a session already present today.
    // Preserve that exact daily match with its scope, rather than hiding it.
    const todaySession = primarySession === null && fallbackSession === null && allowPendingSession && usageResult.ok
      ? (magpieSessionId === null ? null : readSession(usageResult.value, agent, magpieSessionId))
        ?? (fallbackSessionId === null ? null : readSession(usageResult.value, agent, fallbackSessionId))
      : null
    const summarySession = primarySession ?? fallbackSession ?? todaySession
    // Some AGY/third-party Magpie routes write the exact request ledger row
    // but omit the corresponding `usage.sessions` summary row. Recover only
    // from exact bounded request identities; never infer from aggregate totals.
    const ledgerSession = summarySession === null && agent === 'agy'
      ? await this.readSessionUsageFromRequests(agent, [magpieSessionId, fallbackSessionId], signal)
      : null
    const sessionUsage = summarySession ?? ledgerSession?.usage ?? null
    const resolvedSessionId = sessionUsage?.id ?? magpieSessionId
    if (sessionUsage === null && (!allowPendingSession || aggregate === null)) return null
    const needsSessionCache = sessionUsage !== null
      && (sessionUsage.cacheReadTokens === null || sessionUsage.cacheWriteTokens === null)
      && sessionUsage.cacheUnknownTokens === undefined
      && sessionUsage.cacheUnknownCalls === undefined
    const routeSessionIds = [...new Set([resolvedSessionId, ...(agent === 'agy' ? [fallbackSessionId] : [])]
      .filter((value): value is string => value !== null && value.length <= 128))]
    const canReadSessionLedger = sessionUsage !== null && routeSessionIds.length > 0 && includeRoute
    const seededRouteResponses = ledgerSession === null
      ? []
      : [{ sessionId: ledgerSession.usage.id, response: ledgerSession.response }]
    const seededIds = new Set(seededRouteResponses.map((item) => item.sessionId))
    const queriedRouteResponses = canReadSessionLedger
      ? await this.readSessionLedgerResponses(routeSessionIds.filter((id) => !seededIds.has(id)), signal)
      : []
    const routeHistoryResponses = [...seededRouteResponses, ...queriedRouteResponses]
    const routeRows = routeHistoryResponses.flatMap((item) => {
      if (!item.response.ok) return []
      return readMagpieRequestRows(item.response.value) ?? []
    })
    const routeHistoryValid = routeHistoryResponses.some((item) => {
      if (!item.response.ok) return false
      return readMagpieRequestRows(item.response.value) !== null
    }) && routeRows.length <= 500
    const routeHistoryValue = { rows: routeRows }
    const sessionUsageWithCache = sessionUsage === null || resolvedSessionId === null || !needsSessionCache || !routeHistoryValid
      ? sessionUsage
      : mergeSessionCacheFromRequests(sessionUsage, routeHistoryValue, agent, resolvedSessionId, routeSessionIds)
    const providerRecords = agent === 'codex' && routeHistoryValid
      && routeRows.some((row) => routeText(asRecord(row)?.agent) === 'codex')
      ? await this.readProviderCatalog(signal)
      : []
    let routeHistory = includeRoute && routeHistoryValid && resolvedSessionId !== null
      ? readSessionRouteHistory(routeHistoryValue, agent, resolvedSessionId, providerRecords, routeSessionIds)
      : []
    const allQuotas = quotaResult.ok
      ? applyMagpieAccountPolicies(parseMagpieQuotas(quotaResult.value), settingsResult.ok ? settingsResult.value : null)
      : null
    const selectedProvider = providerFromModelId(modelId, agent)
    const latest = routeHistory[0]
    const needsCodexAccount = latest === undefined
      ? selectedProvider === null || selectedProvider === 'codex'
      : latest.provider === 'codex' && latest.route.providerAccount == null
    if (canReadSessionLedger && resolvedSessionId !== null && needsCodexAccount
      && (allQuotas?.filter((quota) => quota.provider === 'codex').length ?? 0) > 1) {
      const responses = await this.readSessionLedgerResponses(routeSessionIds, signal, 'codex')
      const codexHistory = responses.flatMap(({ response }) => response.ok
        ? readSessionRouteHistory(response.value, agent, resolvedSessionId, [], routeSessionIds)
          .filter((record) => record.provider === 'codex')
        : [])
      const knownRouteIds = new Set(codexHistory
        .filter(({ route }) => route.routeId != null && route.providerAccount != null)
        .map(({ route }) => route.routeId))
      routeHistory = [...routeHistory.filter(({ provider, route }) => provider !== 'codex'
        || route.providerAccount != null || !knownRouteIds.has(route.routeId)), ...codexHistory].sort(compareSessionRoutes)
    }
    const route = routeHistory[0]?.route ?? null
    const routeStatus = route !== null
      ? 'available' as const
      : sessionUsageWithCache === null || resolvedSessionId === null
        ? 'session-unavailable' as const
        : !includeRoute
          ? 'not-requested' as const
          : !canReadSessionLedger || !routeHistoryValid
            ? 'unavailable' as const
            : 'no-route' as const
    const routeProviders = [...new Set([
      providerFromRoute(route),
      ...routeHistory.map((record) => record.provider),
    ].filter((provider): provider is string => provider !== null))]
    const upstreamProviders = sessionUsageWithCache === null ? [] : routeProviders.length > 0
      ? routeProviders
      : [selectedProvider].filter((provider): provider is string => provider !== null)
    const upstreamProvider = upstreamProviders[0] ?? null
    const sessionQuotas = allQuotas === null
      ? []
      : filterSessionQuotas(allQuotas, upstreamProviders, routeHistory)
    const matchingQuotas = markSessionAccounts(sessionQuotas, routeHistory)
    const quotas = allQuotas === null ? [] : await this.attachQuotaLogos(matchingQuotas, signal)
    // 同厂商的其它账号单独下发：客户端分组展示，但绝不参与本会话余量。
    const siblingQuotas = allQuotas === null
      ? []
      : await this.attachQuotaLogos(markSessionAccounts(otherProviderAccounts(allQuotas, upstreamProviders, sessionQuotas), []), signal)

    return {
      agent,
      modelId,
      capturedAt,
      usageStatus: aggregate === null ? 'unavailable' : 'available',
      aggregate,
      sessionId: sessionId ?? (sessionUsageWithCache === null ? null : resolvedSessionId),
      ...(resolvedSessionId === null ? {} : { requestSessionId: resolvedSessionId }),
      session: sessionUsageWithCache,
      ...(todaySession === null ? {} : { sessionPeriod: 'today' as const }),
      routeStatus,
      route,
      upstreamProvider,
      upstreamProviders,
      quotaStatus: allQuotas === null ? 'unavailable' : upstreamProviders.length === 0 ? 'provider-unavailable' : 'available',
      quotas,
      ...(siblingQuotas.length === 0 ? {} : { providerAccounts: siblingQuotas }),
    }
  }

  private async readSessionUsageFromRequests(
    agent: MagpieAgent,
    sessionIds: readonly (string | null)[],
    signal?: AbortSignal,
  ): Promise<MagpieSessionLedgerUsage | null> {
    const responses = await this.readSessionLedgerResponses(sessionIds, signal)
    for (const candidate of responses) {
      if (!candidate.response.ok) continue
      const usage = readSessionUsageFromRequestRows(candidate.response.value, agent, candidate.sessionId)
      if (usage !== null) return { usage, response: candidate.response }
    }
    return null
  }

  private async readSessionLedgerResponses(
    sessionIds: readonly (string | null)[],
    signal?: AbortSignal,
    provider?: 'codex',
  ): Promise<readonly MagpieSessionLedgerResponse[]> {
    const candidates = [...new Set(sessionIds.filter((value): value is string => value !== null))]
    const providerFilter = provider === undefined ? '' : `&provider=${provider}`
    return Promise.all(candidates.map(async (sessionId) => ({
      sessionId,
      response: await this.readWebJson(`/api/usage/requests?period=all&offset=0&limit=100&q=${encodeURIComponent(sessionId)}${providerFilter}`, signal),
    })))
  }

  private async attachQuotaLogos<T extends { readonly icon?: string }>(quotas: readonly T[], signal?: AbortSignal): Promise<readonly (T & { readonly logoDataUrl?: string })[]> {
    const requestAssetDataUrl = this.webApi?.requestAssetDataUrl
    if (typeof requestAssetDataUrl !== 'function') return quotas
    const icons = [...new Set(quotas
      .map((quota) => quota.icon)
      .filter((icon): icon is string => icon !== undefined))].slice(0, MAX_MAGPIE_ICON_FETCHES)
    if (icons.length === 0) return quotas
    const logos = new Map<string, string | null>()
    await Promise.all(icons.map(async (icon) => {
      const cached = this.quotaLogoCache.get(icon)
      const logo = cached === undefined ? await this.readMagpieLogoDataUrl(icon, signal) : cached
      if (cached === undefined) this.quotaLogoCache.set(icon, logo)
      logos.set(icon, logo)
    }))
    return quotas.map((quota) => {
      const logoDataUrl = quota.icon === undefined ? null : logos.get(quota.icon) ?? null
      return logoDataUrl === null ? quota : { ...quota, logoDataUrl }
    })
  }

  private async readMagpieLogoDataUrl(icon: string, signal?: AbortSignal): Promise<string | null> {
    const requestAssetDataUrl = this.webApi?.requestAssetDataUrl
    if (typeof requestAssetDataUrl !== 'function') return null
    for (const path of magpieIconAssetPaths(icon)) {
      try {
        const value = await requestAssetDataUrl.call(this.webApi, path, signal === undefined ? {} : { signal })
        if (value !== null && value !== '') return value
      } catch {
        signal?.throwIfAborted()
      }
    }
    return null
  }

  private async loadCatalog(agent: MagpieAgent, signal?: AbortSignal): Promise<MagpieModelCatalog | null> {
    const cached = this.catalogs.get(agent)
    const cacheTtl = cached?.catalog === null ? MAGPIE_FAILURE_CACHE_TTL_MS : MAGPIE_CATALOG_TTL_MS
    if (cached !== undefined && this.now() - cached.loadedAt < cacheTtl) {
      return awaitWithSignal(Promise.resolve(cached.catalog), signal)
    }
    const pending = this.catalogLoads.get(agent)
    if (pending !== undefined) return awaitWithSignal(pending, signal)

    const request = Promise.resolve().then(async () => {
      // These checks are independent. Do not make every cold model-catalog
      // request wait for the version subprocess before starting Magpie's
      // model-list subprocess.
      const supportedRequest = this.supportedCli(this.lifetimeSignal)
      const catalogRequest = this.hasFreshUnsupportedVersion()
        ? Promise.resolve(null)
        : Promise.resolve().then(() => this.readModels(agent, this.lifetimeSignal))
          .then((output) => output === null ? null : parseMagpieModelOutput(output, agent))
          .catch(() => null)
      const [supported, catalog] = await Promise.all([supportedRequest, catalogRequest])
      const result = supported ? catalog : null
      const unavailableIssue = result !== null
        ? null
        : !supported
          ? this.versionCheck?.executableAvailable === true ? 'cli-version-unsupported' : 'cli-unavailable'
          : 'model-catalog-unavailable'
      this.catalogs.set(agent, { catalog: result, unavailableIssue, loadedAt: this.now() })
      return result
    })
      .catch(() => null)
      .finally(() => { if (this.catalogLoads.get(agent) === request) this.catalogLoads.delete(agent) })
    this.catalogLoads.set(agent, request)
    return awaitWithSignal(request, signal)
  }

  private async loadModelMetadata(catalog: MagpieModelCatalog, signal?: AbortSignal): Promise<ReadonlyMap<string, MagpieModelMetadata> | null> {
    signal?.throwIfAborted()
    if (catalog.gatewayOrigin === null) return null
    const catalogFingerprint = [...catalog.models].sort().join('\u0000')
    const loadKey = `${catalog.gatewayOrigin}\u0000${catalogFingerprint}`
    const cached = this.modelMetadata.get(loadKey)
    if (cached !== undefined
      && cached.origin === catalog.gatewayOrigin
      && cached.catalogFingerprint === catalogFingerprint
      && this.now() - cached.loadedAt < (cached.models === null ? MAGPIE_FAILURE_CACHE_TTL_MS : MAGPIE_MODEL_METADATA_TTL_MS)) {
      return awaitWithSignal(Promise.resolve(cached.models), signal)
    }

    const pending = this.modelMetadataLoads.get(loadKey)
    if (pending !== undefined) return awaitWithSignal(pending, signal)

    const request = this.readGatewayJson(catalog.gatewayOrigin, '/v1/models', this.lifetimeSignal)
      .then((response) => response.ok ? parseMagpieModelMetadata(response.value) : null)
      .then((models) => {
        this.modelMetadata.delete(loadKey)
        this.modelMetadata.set(loadKey, {
          origin: catalog.gatewayOrigin!,
          catalogFingerprint,
          models,
          loadedAt: this.now(),
        })
        while (this.modelMetadata.size > MAX_MAGPIE_MODEL_METADATA_CACHE_ENTRIES) {
          const oldest = this.modelMetadata.keys().next().value as string | undefined
          if (oldest === undefined) break
          this.modelMetadata.delete(oldest)
        }
        return models
      })
      .catch(() => null)
      .finally(() => { if (this.modelMetadataLoads.get(loadKey) === request) this.modelMetadataLoads.delete(loadKey) })
    this.modelMetadataLoads.set(loadKey, request)
    return awaitWithSignal(request, signal)
  }

  private async supportedCli(signal?: AbortSignal): Promise<boolean> {
    if (this.versionCheck !== undefined && this.now() - this.versionCheck.checkedAt < MAGPIE_CATALOG_TTL_MS) {
      return awaitWithSignal(Promise.resolve(this.versionCheck.supported), signal)
    }
    if (this.versionLoad !== undefined) return awaitWithSignal(this.versionLoad, signal)
    const load = this.readVersion(this.lifetimeSignal)
      .then((value) => {
        const supported = parseMagpieCliVersion(value)
        this.versionCheck = { supported, executableAvailable: value !== null, checkedAt: this.now() }
        return supported
      })
      .catch(() => {
        this.versionCheck = { supported: false, executableAvailable: false, checkedAt: this.now() }
        return false
      })
      .finally(() => { if (this.versionLoad === load) this.versionLoad = undefined })
    this.versionLoad = load
    return awaitWithSignal(load, signal)
  }

  private hasFreshUnsupportedVersion(): boolean {
    return this.versionCheck !== undefined
      && !this.versionCheck.supported
      && this.now() - this.versionCheck.checkedAt < MAGPIE_CATALOG_TTL_MS
  }

  private async readGatewayJson(origin: string, path: string, signal?: AbortSignal): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
    const abort = AbortSignal.timeout(this.timeoutMs)
    const requestSignal = signal === undefined ? abort : AbortSignal.any([signal, abort])
    try {
      const response = await this.request(new URL(path, origin), {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer magpie' },
        redirect: 'error',
        cache: 'no-store',
        signal: requestSignal,
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return { ok: false }
      }
      const value = await readBoundedJson(response)
      if (value === null) await response.body?.cancel().catch(() => undefined)
      return value === null ? { ok: false } : { ok: true, value }
    } catch {
      return { ok: false }
    }
  }

  private async readWebJson(path: string, signal?: AbortSignal): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
    if (this.webApi === undefined) return { ok: false }
    try {
      return { ok: true, value: await this.webApi.requestJson(path, signal === undefined ? {} : { signal }) }
    } catch {
      signal?.throwIfAborted()
      return { ok: false }
    }
  }

  private async requestWebJson(
    path: string,
    options: { readonly method: 'POST'; readonly body: unknown },
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
    if (this.webApi === undefined) return { ok: false }
    try {
      return {
        ok: true,
        value: await this.webApi.requestJson(path, signal === undefined ? options : { ...options, signal }),
      }
    } catch {
      signal?.throwIfAborted()
      return { ok: false }
    }
  }

  /** Provider management data is the canonical source when a usage row mislabels its upstream. */
  private async readProviderCatalog(signal?: AbortSignal): Promise<readonly MagpieProviderManagementRecord[]> {
    const cached = this.providerCatalog
    if (cached !== undefined && this.now() - cached.loadedAt < MAGPIE_PROVIDER_CATALOG_TTL_MS) return cached.records
    const response = await this.readWebJson('/api/providers', signal)
    const parsed = response.ok ? parseMagpieWebProviders(response.value) : null
    const records = parsed?.records ?? []
    if (parsed !== null) this.providerCatalog = { records, loadedAt: this.now() }
    return records
  }
}

function awaitWithSignal<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return task
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort)
    const onAbort = (): void => {
      cleanup()
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      (value) => { cleanup(); resolve(value) },
      (error: unknown) => { cleanup(); reject(error) },
    )
  })
}

/** Strict parser for the human-readable Magpie catalog; unknown formats fail closed. */
export function parseMagpieModelOutput(output: string, agent: MagpieAgent): MagpieModelCatalog | null {
  if (!isMagpieAgentId(agent) || Buffer.byteLength(output, 'utf8') > MAX_MAGPIE_CLI_OUTPUT_BYTES) return null
  const models = new Set<string>()
  const displayNames = new Map<string, string>()
  const nameCandidates = new Map<string, string[]>()
  const gatewayUrls: string[] = []
  const lines = output.split(/\r?\n/u)
  const expectedFooter = `${agent} is shown every provider's models`
  const hasExpectedAgentFooter = lines.some((line) => {
    const footer = line.trim()
    return footer === expectedFooter || footer.startsWith(`${expectedFooter} ·`)
  })
  for (const line of lines) {
    const text = line.trim()
    const columns = text.split(/\s{2,}/u)
    const model = columns[0]
    const label = columns[1]?.trim()
    if (model !== undefined
      && new RegExp(`^${MAGPIE_MODEL_ID_PATTERN}$`, 'u').test(model)
      && model.length <= 512 && models.size < 10_000) {
      models.add(model)
      const displayName = label === undefined || !safeMetadataText(label, 200)
        ? null
        : label.trim().replace(/\s+/gu, ' ')
      if (displayName !== null && !displayNames.has(model)) displayNames.set(model, displayName)
      const name = displayName === null ? null : normalizeMagpieModelName(displayName)
      if (name !== null) {
        const candidates = nameCandidates.get(name) ?? []
        if (!candidates.includes(model)) candidates.push(model)
        nameCandidates.set(name, candidates)
      }
    }
    const url = text.match(/https?:\/\/[^\s]+/u)?.[0]?.replace(/[),.;]+$/u, '')
    if (url !== undefined && gatewayUrls.length < 4) gatewayUrls.push(url)
  }
  if (!hasExpectedAgentFooter || models.size === 0 || gatewayUrls.length !== 1) return null
  const origins = [...new Set(gatewayUrls.map(normalizeLoopbackGatewayOrigin).filter((origin): origin is string => origin !== null))]
  if (origins.length !== 1) return null
  const names = new Map<string, string>()
  for (const [name, candidates] of nameCandidates) {
    if (candidates.length === 1) names.set(name, candidates[0]!)
  }
  return { models, displayNames, names, gatewayOrigin: origins[0]! }
}

/** Parse a bounded OpenAI-compatible `/v1/models` response into a safe allowlist. */
export function parseMagpieModelMetadata(value: unknown): ReadonlyMap<string, MagpieModelMetadata> | null {
  const root = asRecord(value)
  const rows = Array.isArray(value) ? value : Array.isArray(root?.data) ? root.data : null
  if (rows === null || rows.length === 0 || rows.length > MAX_MAGPIE_MODELS) return null
  const models = new Map<string, MagpieModelMetadata>()
  for (const row of rows) {
    const record = asRecord(row)
    const id = cleanModelId(record?.id)
    if (record === null || id === null || models.has(id)) return null
    const modalities = asRecord(record.modalities)
    const reasoningLevels = readReasoningLevels(record)
    const serviceTiers = readMagpieServiceTiers(record.service_tiers)
    const capabilities = readStringList(record.capabilities, 64, 128)
    const metadata: MagpieModelMetadata = {
      id,
      ...optionalText(record.magpie_label ?? record.display_name ?? record.name, 200, 'name'),
      ...optionalText(record.description, 2_000, 'description'),
      ...optionalPositiveLimit(record.context_window ?? record.context_length, 'contextWindow'),
      ...optionalPositiveLimit(record.max_input_tokens, 'maxInputTokens'),
      ...optionalPositiveLimit(record.max_output_tokens ?? record.max_completion_tokens, 'maxOutputTokens'),
      ...optionalStringList(modalities?.input ?? record.input_modalities, 16, 64, 'inputModalities'),
      ...optionalStringList(modalities?.output ?? record.output_modalities, 16, 64, 'outputModalities'),
      ...(typeof record.reasoning === 'boolean' ? { reasoningSupported: record.reasoning } : {}),
      ...(reasoningLevels === undefined ? {} : { efforts: reasoningLevels }),
      ...(serviceTiers === undefined ? {} : { serviceTiers }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...optionalText(record.owned_by, 200, 'ownedBy'),
    }
    if (metadata.reasoningSupported === false && metadata.efforts === undefined) {
      models.set(id, { ...metadata, efforts: [] })
    } else {
      models.set(id, metadata)
    }
  }
  return models
}

function mergeMagpieModelMetadata(model: CodingNsCliModel, metadata: MagpieModelMetadata): CodingNsCliModel {
  return {
    ...model,
    source: 'magpie',
    ...(metadata.name === undefined ? {} : { name: metadata.name }),
    ...(metadata.description === undefined ? {} : { description: metadata.description }),
    ...(metadata.contextWindow === undefined ? {} : { contextWindow: metadata.contextWindow }),
    ...(metadata.maxInputTokens === undefined ? {} : { maxInputTokens: metadata.maxInputTokens }),
    ...(metadata.maxOutputTokens === undefined ? {} : { maxOutputTokens: metadata.maxOutputTokens }),
    ...(metadata.inputModalities === undefined ? {} : { inputModalities: metadata.inputModalities }),
    ...(metadata.outputModalities === undefined ? {} : { outputModalities: metadata.outputModalities }),
    ...(metadata.reasoningSupported === undefined ? {} : { reasoningSupported: metadata.reasoningSupported }),
    ...(metadata.reasoningSupported === false ? { efforts: [] } : metadata.efforts === undefined ? {} : { efforts: metadata.efforts }),
    ...(metadata.serviceTiers === undefined ? {} : { serviceTiers: metadata.serviceTiers }),
    ...(metadata.capabilities === undefined ? {} : { capabilities: metadata.capabilities }),
    ...(metadata.ownedBy === undefined ? {} : { ownedBy: metadata.ownedBy }),
  }
}

function readReasoningLevels(record: Record<string, unknown>): readonly string[] | undefined {
  for (const key of ['reasoning_levels', 'supported_reasoning_levels']) {
    if (!(key in record)) continue
    const value = record[key]
    if (!Array.isArray(value)) return undefined
    const levels = value.flatMap((item) => {
      const level = typeof item === 'string'
        ? item
        : asRecord(item)?.effort ?? asRecord(item)?.reasoning_effort ?? asRecord(item)?.id
      return typeof level === 'string' && isSafeModelToken(level, 64) ? [level.trim()] : []
    })
    return [...new Set(levels)]
  }
  return undefined
}

function readMagpieServiceTiers(value: unknown): readonly CodingNsCliServiceTier[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 32) return undefined
  const tiers = value.flatMap((item) => {
    const record = asRecord(item)
    if (record === null) return []
    const id = typeof record.id === 'string' && isSafeModelToken(record.id, 64) ? record.id.trim() : ''
    if (id === '') return []
    const name = typeof record.name === 'string' && safeMetadataText(record.name, 128) ? record.name.trim() : id
    const description = typeof record.description === 'string' && safeMetadataText(record.description, 512) ? record.description.trim() : undefined
    return [{ id, name, ...(description === undefined ? {} : { description }) }]
  })
  return tiers
}

function optionalText<Key extends string>(value: unknown, maxLength: number, key: Key): Partial<Record<Key, string>> {
  return typeof value === 'string' && safeMetadataText(value, maxLength) ? { [key]: value.trim() } as Record<Key, string> : {}
}

function optionalPositiveLimit<Key extends string>(value: unknown, key: Key): Partial<Record<Key, number>> {
  const parsed = positiveModelTokenLimit(value)
  return parsed === undefined ? {} : { [key]: parsed } as Record<Key, number>
}

function optionalStringList<Key extends string>(value: unknown, maxItems: number, maxLength: number, key: Key): Partial<Record<Key, readonly string[]>> {
  const parsed = readStringList(value, maxItems, maxLength)
  return parsed === undefined ? {} : { [key]: parsed } as Record<Key, readonly string[]>
}

function readStringList(value: unknown, maxItems: number, maxLength: number): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined
  const items = value.flatMap((item) => typeof item === 'string' && isSafeModelToken(item, maxLength) ? [item.trim()] : [])
  return [...new Set(items)]
}

function cleanModelId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  return id.length <= 512 && new RegExp(`^${MAGPIE_MODEL_ID_PATTERN}$`, 'u').test(id) ? id : null
}

function positiveModelTokenLimit(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= MAX_MODEL_TOKEN_LIMIT
    ? value
    : undefined
}

function safeMetadataText(value: string, maxLength: number): boolean {
  const text = value.trim()
  return text !== '' && text.length <= maxLength && !/[\u0000-\u001f\u007f]/u.test(text)
}

function isSafeModelToken(value: string, maxLength: number): boolean {
  const text = value.trim()
  return text !== '' && text.length <= maxLength && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(text)
}

/** Fail closed until the human-readable catalog format is known to match. */
export function parseMagpieCliVersion(output: string | null): boolean {
  if (output === null || Buffer.byteLength(output, 'utf8') > 256) return false
  const match = output.trim().match(/^magpie\s+(\d+)\.(\d+)\.(\d+)$/u)
  if (match === null) return false
  const version = match.slice(1).map(Number)
  for (let index = 0; index < MAGPIE_MINIMUM_CLI_VERSION.length; index += 1) {
    if (version[index] !== MAGPIE_MINIMUM_CLI_VERSION[index]) {
      return version[index]! > MAGPIE_MINIMUM_CLI_VERSION[index]!
    }
  }
  return true
}

async function readMagpieModels(agent: MagpieAgent, signal?: AbortSignal): Promise<string | null> {
  const result = await runMagpieCommand(['models', agent], signal)
  return result?.status === 0 ? result.stdout : null
}

async function readMagpieVersion(signal?: AbortSignal): Promise<string | null> {
  const result = await runMagpieCommand(['--version'], signal)
  return result?.status === 0 ? result.stdout : null
}

async function runMagpieCommand(args: readonly string[], signal?: AbortSignal): Promise<{ readonly status: number | null; readonly stdout: string } | null> {
  const command = await resolveCommandPath('magpie')
  if (command === null) return null
  const environment = commandEnvironment(command)
  // An inherited flag must not silently hide account-backed catalog entries;
  // this integration reads the complete Magpie catalog but never writes it.
  delete environment.MAGPIE_NO_ACCOUNTS
  const run = (): Promise<{ readonly status: number | null; readonly stdout: string }> => runAsyncCommand(spawnSync, command, args, {
    timeout: MAGPIE_CLI_TIMEOUT_MS,
    maxBuffer: MAX_MAGPIE_CLI_OUTPUT_BYTES,
    shell: WINDOWS && /\.(?:cmd|bat)$/iu.test(command),
    env: {
      ...environment,
      // Account-backed providers are part of Magpie's model catalog. Filtering
      // them out makes the CLI catalog disagree with /v1/models and hides valid
      // models such as the WorkBuddy-backed Auto entries.
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
  }).then((result) => ({
    status: result.status,
    stdout: Buffer.byteLength(result.stdout, 'utf8') <= MAX_MAGPIE_CLI_OUTPUT_BYTES ? result.stdout : '',
  }))
  try {
    return signal === undefined ? await run() : await withCommandSignal(signal, run)
  } catch {
    return null
  }
}

/**
 * Magpie IDs normally match adapter IDs. Keep naming differences explicit;
 * it is used for exact Agent identity matching in Magpie usage records.
 */
export function magpieAgentForAdapter(adapterId: CodingNsCliAdapterId): MagpieAgent | null {
  const agent = MAGPIE_AGENT_BY_ADAPTER[adapterId]
  return agent !== undefined && isMagpieAgentId(agent) ? agent : null
}

/** Return the exact Magpie Agent identities accepted for one adapter. */
export function magpieUsageAgentAliases(adapterId: CodingNsCliAdapterId): readonly string[] {
  const agent = magpieAgentForAdapter(adapterId)
  return agent === null ? [] : MAGPIE_USAGE_AGENT_ALIASES[agent] ?? [agent]
}

/**
 * Enrich dashboard session rows only after an exact `(Agent, session ID)` match.
 * Provider session IDs and DSH IDs are both candidates because Command Code and
 * native DSH use different identities across Magpie versions.
 */
export function attachMagpieSessionNames(
  dashboard: MagpieUsageDashboard,
  bindings: readonly MagpieSessionNameBinding[],
): MagpieUsageDashboard {
  if (!Array.isArray(dashboard.sessions)) return dashboard
  const owners = new Map<string, MagpieSessionOwner>()
  const ambiguous = new Set<string>()
  const ownerByGroup = new Map<string, MagpieSessionOwner>()
  for (const binding of bindings) {
    const dshSessionId = cleanText(binding.dshSessionId)
    const name = cleanSessionName(binding.name)
    if (dshSessionId === null) continue
    // Magpie versions may record either the provider conversation ID or the
    // DSH ID; both exact identities represent the same DSH session.
    const providerSessionId = cleanText(binding.providerSessionId)
    const ids = new Set([dshSessionId, providerSessionId].filter((value): value is string => value !== null))
    const groupKey = `dsh\u0000${dshSessionId}`
    const owner: MagpieSessionOwner = ownerByGroup.get(groupKey) ?? {
      groupKey,
      dshSessionId,
      agent: magpieAgentForAdapter(binding.adapterId) ?? binding.adapterId,
      name,
      ids: [...new Set(ids)],
    }
    if (ownerByGroup.has(groupKey)) {
      ownerByGroup.set(groupKey, {
        ...owner,
        name: owner.name === null || name === null || owner.name === name ? owner.name ?? name : null,
        ids: [...new Set([...owner.ids, ...ids])],
      })
    } else {
      ownerByGroup.set(groupKey, owner)
    }
    const currentOwner = ownerByGroup.get(groupKey)!
    for (const agent of magpieUsageAgentAliases(binding.adapterId)) {
      for (const id of ids) {
        const key = `${agent}\u0000${id}`
        if (ambiguous.has(key)) continue
        const previous = owners.get(key)
        if (previous !== undefined && previous.groupKey !== groupKey) {
          owners.delete(key)
          ambiguous.add(key)
        } else {
          owners.set(key, currentOwner)
        }
      }
    }
  }
  for (const [key, owner] of owners) {
    const currentOwner = ownerByGroup.get(owner.groupKey)
    if (currentOwner !== undefined) owners.set(key, currentOwner)
  }
  const grouped = new Map<string, { session: MagpieUsageSession; ids: Set<string> }>()
  for (const row of dashboard.sessions) {
    const aliasKey = `${row.agent}\u0000${row.id}`
    const owner = ambiguous.has(aliasKey) ? undefined : owners.get(aliasKey)
    const groupKey = owner?.groupKey ?? `raw\u0000${row.agent}\u0000${row.id}`
    const current = grouped.get(groupKey)
    if (current === undefined) {
      const ids = new Set(owner?.ids ?? [row.id])
      ids.add(row.id)
      const session: MagpieUsageSession = owner === undefined
        ? row
        : {
            ...row,
            id: owner.dshSessionId,
            agent: owner.agent,
            ...(owner.name === null ? {} : { dshSessionName: owner.name }),
            sessionIds: [...ids],
          }
      grouped.set(groupKey, { session, ids })
      continue
    }
    for (const id of owner?.ids ?? [row.id]) current.ids.add(id)
    current.ids.add(row.id)
    current.session = mergeMagpieUsageSessions(current.session, row, owner)
  }
  const sessions = [...grouped.values()].map(({ session, ids }) => {
    if (ids.size <= 1 && session.sessionIds === undefined) return session
    return { ...session, sessionIds: [...ids] }
  })
  if (sessions.length === dashboard.sessions.length && sessions.every((session, index) => session === dashboard.sessions[index])) return dashboard
  return { ...dashboard, sessions }
}

interface MagpieSessionOwner {
  readonly groupKey: string
  readonly dshSessionId: string
  readonly agent: string
  readonly name: string | null
  readonly ids: readonly string[]
}

function mergeMagpieUsageSessions(
  current: MagpieUsageSession,
  row: MagpieUsageSession,
  owner: MagpieSessionOwner | undefined,
): MagpieUsageSession {
  return {
    ...current,
    ...sumMagpieUsageMetrics(current, row),
    id: owner?.dshSessionId ?? current.id,
    agent: owner?.agent ?? current.agent,
    ...(current.dshSessionName === undefined && owner?.name !== null && owner?.name !== undefined
      ? { dshSessionName: owner.name }
      : {}),
  }
}

function sumMagpieUsageMetrics(left: MagpieUsageMetrics, right: MagpieUsageMetrics): MagpieUsageMetrics {
  return {
    calls: sumMagpieUsageMetric(left.calls, right.calls),
    errors: sumMagpieUsageMetric(left.errors, right.errors),
    retried: sumMagpieUsageMetric(left.retried, right.retried),
    inputTokens: sumMagpieUsageMetric(left.inputTokens, right.inputTokens),
    outputTokens: sumMagpieUsageMetric(left.outputTokens, right.outputTokens),
    cacheReadTokens: sumMagpieUsageMetric(left.cacheReadTokens, right.cacheReadTokens),
    cacheWriteTokens: sumMagpieUsageMetric(left.cacheWriteTokens, right.cacheWriteTokens),
    reasoningTokens: sumMagpieUsageMetric(left.reasoningTokens, right.reasoningTokens),
    cost: sumMagpieUsageMetric(left.cost, right.cost),
    unpriced: sumMagpieUsageMetric(left.unpriced, right.unpriced),
    credits: sumMagpieUsageMetric(left.credits, right.credits),
    credited: sumMagpieUsageMetric(left.credited, right.credited),
    timed: sumMagpieUsageMetric(left.timed, right.timed),
    ttftMs: sumMagpieUsageMetric(left.ttftMs, right.ttftMs),
    decodeMs: sumMagpieUsageMetric(left.decodeMs, right.decodeMs),
    decodeTokens: sumMagpieUsageMetric(left.decodeTokens, right.decodeTokens),
    decodeCount: sumMagpieUsageMetric(left.decodeCount, right.decodeCount),
  }
}

function sumMagpieUsageMetric(left: number | null, right: number | null): number | null {
  return left === null && right === null ? null : (left ?? 0) + (right ?? 0)
}

function isMagpieAgentId(value: string): boolean {
  return value.length <= 64 && /^[a-z0-9][a-z0-9-]*$/u.test(value)
}

function normalizeLoopbackGatewayOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    const hostname = url.hostname.toLowerCase()
    if (url.protocol !== 'http:'
      || (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]' && hostname !== '::1')
      || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
      || url.pathname.replace(/\/$/u, '') !== '/v1') return null
    return url.origin
  } catch {
    return null
  }
}

async function readBoundedJson(response: Response): Promise<unknown | null> {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > MAX_MAGPIE_RESPONSE_BYTES) return null
  const reader = response.body?.getReader()
  if (reader === undefined) return null
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_MAGPIE_RESPONSE_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch {
    return null
  }
}

function readTotals(value: unknown): MagpieUsageTotals | null {
  const record = usageRecord(value)
  if (record === null) return null
  const calls = safeCount(record.calls)
  const errors = safeCount(record.errors)
  const inputTokens = safeCount(record.input)
  const outputTokens = safeCount(record.output)
  const rawCacheReadTokens = safeCount(record.cache_read)
  const rawCacheWriteTokens = safeCount(record.cache_write)
  const rawCacheUnknownTokens = record.cache_unknown === true ? null : safeCount(record.cache_unknown)
  const cacheUnknownCalls = safeCount(record.cache_unknown_calls)
  const cacheUnknown = rawCacheUnknownTokens !== null
    ? rawCacheUnknownTokens > 0
    : record.cache_unknown === true || (cacheUnknownCalls ?? 0) > 0
  const knownPromptTokens = inputTokens === null || rawCacheReadTokens === null || rawCacheWriteTokens === null || rawCacheUnknownTokens === null
    ? null
    : inputTokens + rawCacheReadTokens + rawCacheWriteTokens - rawCacheUnknownTokens
  // A mixed aggregate still has a valid cache breakdown for its counted calls.
  // Hide the zero placeholders only when every call is uncounted or the
  // upstream did not provide enough information to identify the counted part.
  const cacheBreakdownKnown = !cacheUnknown || (knownPromptTokens !== null && knownPromptTokens > 0)
  const cacheReadTokens = cacheBreakdownKnown ? rawCacheReadTokens : null
  const cacheWriteTokens = cacheBreakdownKnown ? rawCacheWriteTokens : null
  const costUsd = safeCost(record.cost)
  if ([calls, errors, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd].every((item) => item === null)) return null
  return {
    calls, errors, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd,
    ...(record.cache_unknown === undefined && record.cache_unknown_calls === undefined
      ? {}
      : { cacheUnknownTokens: rawCacheUnknownTokens, cacheUnknownCalls }),
  }
}

function readSession(value: unknown, agent: MagpieAgent, sessionId: string): MagpieSessionUsage | null {
  const sessions = usageRecord(value)?.sessions
  if (!Array.isArray(sessions)) return null
  const usageAgents = MAGPIE_USAGE_AGENT_ALIASES[agent] ?? [agent]
  const row = sessions.find((item) => {
    const record = asRecord(item)
    const usageAgent = cleanText(record?.agent)
    return usageSessionId(record) === sessionId && usageAgent !== null && usageAgents.includes(usageAgent)
  })
  const record = asRecord(row)
  const totals = readTotals(record)
  const usageAgent = cleanText(record?.agent)
  return record !== null && usageAgent !== null && totals !== null ? { id: sessionId, agent: usageAgent, ...totals } : null
}

function readSessionUsageFromRequestRows(value: unknown, agent: MagpieAgent, sessionId: string): MagpieSessionUsage | null {
  const rows = readMagpieRequestRows(value)
  if (rows === null) return null
  const usageAgents = MAGPIE_USAGE_AGENT_ALIASES[agent] ?? [agent]
  const matching = rows.flatMap((item) => {
    const record = asRecord(item)
    const rowAgent = cleanText(record?.agent)
    const rowSession = cleanText(record?.session)
    const nativeSession = cleanText(record?.native_session)
    return record !== null
      && isGatewayRequestRow(record)
      && rowAgent !== null
      && usageAgents.includes(rowAgent)
      && (rowSession === sessionId || nativeSession === sessionId)
      ? [record]
      : []
  })
  if (matching.length === 0) return null
  const usageAgent = cleanText(matching[0]?.agent)
  if (usageAgent === null) return null
  const unknownCacheRows = matching.filter(requestCacheUnknown)
  return {
    id: sessionId,
    agent: usageAgent,
    calls: matching.length,
    errors: countRequestErrors(matching),
    inputTokens: sumRequestNumbers(matching, ['in', 'input', 'input_tokens'], safeCount),
    outputTokens: sumRequestNumbers(matching, ['out', 'output', 'output_tokens'], safeCount),
    cacheReadTokens: sumRequestCacheBucket(matching, ['cache_read', 'cacheReadTokens', 'cache_read_tokens']),
    cacheWriteTokens: sumRequestCacheBucket(matching, ['cache_write', 'cacheWriteTokens', 'cache_write_tokens']),
    ...(unknownCacheRows.length === 0 ? {} : {
      cacheUnknownTokens: sumRequestNumbers(unknownCacheRows, ['cache_unknown', 'in', 'input', 'input_tokens'], safeCount),
      cacheUnknownCalls: unknownCacheRows.length,
    }),
    costUsd: sumRequestNumbers(matching, ['cost'], safeCost),
  }
}

function countRequestErrors(rows: readonly Record<string, unknown>[]): number | null {
  let reported = false
  let errors = 0
  for (const row of rows) {
    const status = row.status
    if (typeof status === 'number' && Number.isInteger(status)) {
      reported = true
      if (status >= 400) errors += 1
      continue
    }
    if (typeof status === 'string' && /^[1-5][0-9][0-9]$/u.test(status.trim())) {
      reported = true
      if (Number(status) >= 400) errors += 1
    }
  }
  return reported ? errors : null
}

function sumRequestNumbers<T>(
  rows: readonly Record<string, unknown>[],
  keys: readonly string[],
  read: (value: unknown) => T | null,
): number | null {
  let found = false
  let total = 0
  for (const row of rows) {
    const value = keys.map((key) => read(row[key])).find((item): item is T => item !== null)
    if (typeof value === 'number') {
      found = true
      total += value
    }
  }
  return found ? total : null
}

/**
 * Magpie also rebuilds request rows from an agent's own session logs
 * (`source: "log"`, provider `session-unknown`, no served model). They carry
 * the agent's conversation ID but never passed through the gateway, so they
 * are not routing or usage evidence and must not become a route, a provider or
 * a session total.
 */
function isGatewayRequestRow(record: Record<string, unknown>): boolean {
  return cleanText(record.source) !== 'log' && cleanText(record.provider) !== 'session-unknown'
}

/** Accept the bounded request envelopes used by different Magpie Web builds. */
function readMagpieRequestRows(value: unknown): readonly unknown[] | null {
  if (Array.isArray(value)) return value.length <= 500 ? value : null
  const root = asRecord(value)
  const data = asRecord(root?.data)
  const rows = Array.isArray(root?.rows)
    ? root.rows
    : Array.isArray(data?.rows)
      ? data.rows
      : Array.isArray(root?.data)
        ? root.data
        : null
  return rows !== null && rows.length <= 500 ? rows : null
}

function mergeSessionCacheFromRequests(
  session: MagpieSessionUsage,
  value: unknown,
  agent: MagpieAgent,
  sessionId: string,
  sessionIds: readonly string[] = [sessionId],
): MagpieSessionUsage {
  const breakdown = readSessionCacheFromRequests(value, agent, sessionId, session.calls, sessionIds)
  if (breakdown === null) return session
  return {
    ...session,
    ...(session.cacheReadTokens === null && breakdown.cacheReadTokens !== null
      ? { cacheReadTokens: breakdown.cacheReadTokens }
      : {}),
    ...(session.cacheWriteTokens === null && breakdown.cacheWriteTokens !== null
      ? { cacheWriteTokens: breakdown.cacheWriteTokens }
      : {}),
  }
}

function readSessionCacheFromRequests(
  value: unknown,
  agent: MagpieAgent,
  sessionId: string,
  expectedCalls: number | null,
  sessionIds: readonly string[] = [sessionId],
): { readonly cacheReadTokens: number | null; readonly cacheWriteTokens: number | null } | null {
  const rows = readMagpieRequestRows(value)
  if (rows === null) return null
  const usageAgents = MAGPIE_USAGE_AGENT_ALIASES[agent] ?? [agent]
  const acceptedSessionIds = new Set(sessionIds)
  const matching = rows.flatMap((item) => {
    const record = asRecord(item)
    const rowAgent = cleanText(record?.agent)
    const rowSession = cleanText(record?.session)
    const nativeSession = cleanText(record?.native_session)
    return record !== null && isGatewayRequestRow(record) && rowAgent !== null && usageAgents.includes(rowAgent)
      && (acceptedSessionIds.has(rowSession ?? '') || acceptedSessionIds.has(nativeSession ?? ''))
      ? [record]
      : []
  })
  if (matching.length === 0 || (expectedCalls !== null && matching.length < expectedCalls)) return null
  return {
    cacheReadTokens: sumRequestCacheBucket(matching, ['cache_read', 'cacheReadTokens', 'cache_read_tokens']),
    cacheWriteTokens: sumRequestCacheBucket(matching, ['cache_write', 'cacheWriteTokens', 'cache_write_tokens']),
  }
}

function sumRequestCacheBucket(rows: readonly Record<string, unknown>[], keys: readonly string[]): number | null {
  let total: number | null = null
  for (const row of rows) {
    if (requestCacheUnknown(row)) continue
    const value = keys.map((key) => safeCount(row[key])).find((item): item is number => item !== null)
    if (value === undefined) return null
    total = (total ?? 0) + value
  }
  return total
}

function requestCacheUnknown(record: Record<string, unknown>): boolean {
  return record.cache_unknown === true || (safeCount(record.cache_unknown) ?? 0) > 0
    || (safeCount(record.cache_unknown_calls) ?? 0) > 0
}

/** Magpie 0.1.14xx can wrap usage payloads in `data`; older versions do not. */
function usageRecord(value: unknown): Record<string, unknown> | null {
  const record = asRecord(value)
  const data = asRecord(record?.data)
  return data ?? record
}

function usageSessionId(record: Record<string, unknown> | null): string | null {
  return cleanText(record?.id) ?? cleanText(record?.session) ?? cleanText(record?.native_session)
}

/** Read the durable request ledger when Magpie's short in-memory trace has expired. */
function readSessionRouteHistory(
  value: unknown,
  agent: MagpieAgent,
  sessionId: string,
  providerRecords: readonly MagpieProviderManagementRecord[] = [],
  sessionIds: readonly string[] = [sessionId],
): readonly MagpieSessionRouteRecord[] {
  const rows = readMagpieRequestRows(value)
  if (rows === null) return []
  const usageAgents = MAGPIE_USAGE_AGENT_ALIASES[agent] ?? [agent]
  const acceptedSessionIds = new Set(sessionIds)
  return rows.slice(0, 100).flatMap((item) => {
    const record = asRecord(item)
    const rowAgent = cleanText(record?.agent)
    const session = cleanText(record?.session)
    const nativeSession = cleanText(record?.native_session)
    if (record === null || !isGatewayRequestRow(record) || rowAgent === null || !usageAgents.includes(rowAgent)
      || (!acceptedSessionIds.has(session ?? '') && !acceptedSessionIds.has(nativeSession ?? ''))) return []
    const provider = normalizeMagpieRequestProvider(record, providerRecords)
    if (provider === null) return []

    const requested = routeText(record.req)
    const model = routeText(record.model)
    const served = routeText(record.served)
    const status = routeStatusText(record.status)
    const rowModel = model === null
      ? null
      : model.startsWith(`${provider}/`) ? model : `${provider}/${model}`
    const group = routeText(record.group) ?? (requested?.startsWith('group/') ? requested.slice('group/'.length) : null)
    const route: MagpieRouteUsage = {
      asked: requested,
      group,
      rule: readRule(record.rule),
      model: rowModel,
      effort: routeText(record.effort),
      tries: [],
      done: true,
      status,
      served,
      routeId: safeRouteId(record.route_id),
      time: routeText(record.t),
      providerAccount: routeText(record.providerAccount),
    }
    return [{ route, provider }]
  }).sort(compareSessionRoutes)
}

function compareSessionRoutes(left: MagpieSessionRouteRecord, right: MagpieSessionRouteRecord): number {
  return routeTime(right.route.time) - routeTime(left.route.time)
    || (right.route.routeId ?? 0) - (left.route.routeId ?? 0)
}

function routeTime(value: string | null | undefined): number {
  if (value === null || value === undefined) return 0
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

/**
 * 选出本会话确实使用过的上游账号配额。
 *
 * 归属必须严格：请求历史里没有出现的账号不能算作本会话的配额。
 *
 * - 账号维度能对上：只留命中的账号。
 * - 上游不提供账号名（Codex 这类量贩账号没有 `user`），无从按账号筛选：保留该厂商
 *   全部候选。过去这里返回空数组，`quotaStatus` 仍是 `available`，界面就只剩下
 *   "上游没有报告配额窗口"的空态 —— 明明识别出了 `glorinfo-api-platform`，却看不到
 *   它的额度。
 * - 有账号记录但一条都不匹配：返回空，宁可显示"没有可用配额"也不能把别的账号的额度
 *   说成本会话的。
 */
function filterSessionQuotas(
  quotas: readonly MagpieQuota[],
  providers: readonly string[],
  history: readonly MagpieSessionRouteRecord[],
): readonly MagpieQuota[] {
  return providers.flatMap((provider) => {
    const candidates = quotas.filter((quota) => quota.provider === provider)
    const accounts = new Set(history.flatMap((record) => record.provider === provider && record.route.providerAccount != null
      ? [quotaAccountKey(provider, record.route.providerAccount)]
      : []))
    if (accounts.size === 0) return candidates
    const matched = candidates.filter((quota) => quota.user !== null && accounts.has(quotaAccountKey(provider, quota.user)))
    return matched.length > 0 ? matched : candidates.filter((quota) => quota.user === null)
  })
}

/**
 * 与本会话同一厂商、但本会话没用过的其它账号。
 *
 * 单独返回而不是并进 `quotas`：客户端用它们做"同厂商账号分组"的补充展示，
 * 但这些账号的额度绝不参与本会话余量判断。顺序沿用上游。
 */
function otherProviderAccounts(
  quotas: readonly MagpieQuota[],
  providers: readonly string[],
  sessionQuotas: readonly MagpieQuota[],
): readonly MagpieQuota[] {
  const claimed = new Set(sessionQuotas.map((quota) => `${quota.provider}\u0000${quota.user ?? ''}`))
  return providers.flatMap((provider) => quotas
    .filter((quota) => quota.provider === provider)
    .filter((quota) => quota.user !== null && !claimed.has(`${quota.provider}\u0000${quota.user}`)))
}

function markSessionAccounts(
  quotas: readonly MagpieQuota[],
  history: readonly MagpieSessionRouteRecord[],
): readonly MagpieQuota[] {
  const latestAccounts = new Map<string, string | null>()
  for (const { provider, route } of history) {
    if (!latestAccounts.has(provider)) latestAccounts.set(provider, route.providerAccount ?? null)
  }
  const matches = new Map<string, MagpieQuota | null>()
  for (const quota of quotas) {
    const account = latestAccounts.get(quota.provider)
    if (account == null || quota.user === null
      || quotaAccountKey(quota.provider, account) !== quotaAccountKey(quota.provider, quota.user)) continue
    matches.set(quota.provider, matches.has(quota.provider) ? null : quota)
  }
  return quotas.map((quota) => {
    if (matches.get(quota.provider) === quota) return { ...quota, active: true }
    return quota.active === true ? { ...quota, active: false } : quota
  })
}

function quotaAccountKey(provider: string, user: string): string {
  return provider === 'codex' ? user.toLowerCase() : user
}

function safeRouteId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/** Parse the bounded `/v1/magpie/quotas` envelope without exposing raw provider records. */
export function parseMagpieQuotas(value: unknown): readonly MagpieQuota[] | null {
  const root = asRecord(value)
  const rows = Array.isArray(value) ? value : Array.isArray(root?.data) ? root.data : null
  if (rows === null || rows.length > 512) return null
  const quotas: MagpieQuota[] = []
  for (const row of rows) {
    const record = asRecord(row)
    const provider = routeText(record?.provider)
    const name = routeText(record?.name)
    if (record === null || provider === null || name === null) return null
    const windowsValue = record.windows
    if (!Array.isArray(windowsValue) || windowsValue.length > 64) return null
    const rawWindows = windowsValue.flatMap((item): readonly MagpieRawQuotaWindow<MagpieQuotaWindow>[] => {
      const window = asRecord(item)
      const windowName = routeText(window?.name)
      if (window === null || windowName === null) return []
      const parsed = readQuotaWindow(window, windowName)
      return [{
        window: parsed,
        pool: routeText(window.pool ?? window.Pool),
        family: routeText(window.family ?? window.Family),
        usedPercent: parsed.usedPercent,
        remainingPercent: parsed.remainingPercent,
      }]
    })
    if (rawWindows.length !== windowsValue.length) return null
    const windows = collapseMagpieQuotaWindows(rawWindows, (window, nextName) => ({ ...window, name: nextName }))
    quotas.push({
      provider,
      name,
      ...optionalQuotaIcon(record.icon),
      kind: routeText(record.kind),
      user: routeText(record.user),
      plan: routeText(record.plan),
      alias: routeText(record.alias),
      balance: routeText(record.balance),
      readAt: routeText(record.readAt),
      windows,
      ...sessionQuotaDaily(record),
      ...readQuotaAccountMeta(record),
    })
  }
  return quotas
}

interface MagpieAccountPolicies {
  readonly autoResetUsers: ReadonlySet<string>
  readonly autoResetOnly: ReadonlyMap<string, 'week' | 'expiring'>
  readonly noCreditsUsers: ReadonlySet<string>
}

function parseMagpieAccountPolicies(value: unknown): MagpieAccountPolicies | null {
  const root = asRecord(value)
  if (root === null) return null
  const autoResetUsers = readLowercaseSet(root.codexAutoReset, 500)
  const noCreditsUsers = readLowercaseSet(root.codexNoCredits, 500)
  const autoResetOnly = new Map<string, 'week' | 'expiring'>()
  const only = asRecord(root.codexAutoResetOnly)
  if (only !== null) {
    for (const [user, value] of Object.entries(only).slice(0, 500)) {
      if (value === 'week' || value === 'expiring') autoResetOnly.set(user.toLocaleLowerCase(), value)
    }
  }
  if (autoResetUsers === null || noCreditsUsers === null) return null
  return { autoResetUsers, autoResetOnly, noCreditsUsers }
}

function applyMagpieAccountPolicies<T extends MagpieQuota | MagpieDashboardQuota>(
  quotas: readonly T[] | null,
  settingsValue: unknown,
): readonly T[] | null {
  if (quotas === null) return null
  const settings = parseMagpieAccountPolicies(settingsValue)
  if (settings === null) return quotas
  return quotas.map((quota) => {
    if (quota.provider.toLocaleLowerCase() !== 'codex' || quota.user === null) return quota
    const user = quota.user.toLocaleLowerCase()
    const enabled = settings.autoResetUsers.has(user)
    const only = settings.autoResetOnly.get(user)
    return {
      ...quota,
      autoReset: {
        week: enabled && only !== 'expiring',
        expiring: enabled && only !== 'week',
      },
      useCredits: !settings.noCreditsUsers.has(user),
    }
  })
}

function applyMagpieDashboardAccountPolicies(
  quotas: readonly MagpieDashboardQuota[],
  settings: MagpieAccountPolicies | null,
): readonly MagpieDashboardQuota[] {
  return quotas.map((quota) => {
    if (quota.provider.toLocaleLowerCase() !== 'codex' || quota.user === null) return quota
    if (settings === null) return { ...quota, policyStatus: 'unavailable' }
    const user = quota.user.toLocaleLowerCase()
    const enabled = settings.autoResetUsers.has(user)
    const only = settings.autoResetOnly.get(user)
    return {
      ...quota,
      autoReset: {
        week: enabled && only !== 'expiring',
        expiring: enabled && only !== 'week',
      },
      useCredits: !settings.noCreditsUsers.has(user),
      policyStatus: 'available',
    }
  })
}

function readLowercaseSet(value: unknown, maxItems: number): ReadonlySet<string> | null {
  if (value === undefined) return new Set()
  if (!Array.isArray(value) || value.length > maxItems) return null
  const values = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  return values.length === value.length
    ? new Set(values.map((item) => item.trim().toLocaleLowerCase()))
    : null
}

function readMagpieAccountUser(value: unknown): string {
  const record = asRecord(value)
  const user = typeof record?.user === 'string' ? record.user.trim() : ''
  if (user === '' || user.length > 180) throw new TypeError('Magpie account user is invalid')
  return user
}

function readMagpieAccountPolicyUpdate(value: unknown): MagpieAccountPolicyMutationResult {
  const record = asRecord(value)
  const user = readMagpieAccountUser(value)
  const policy = record?.policy
  if (policy !== 'week' && policy !== 'expiring' && policy !== 'credits') {
    throw new TypeError('Magpie account policy is invalid')
  }
  if (typeof record?.enabled !== 'boolean') throw new TypeError('Magpie account policy state is invalid')
  return { user, policy, enabled: record.enabled }
}

function magpieAccountPolicyMatches(settings: MagpieAccountPolicies, update: MagpieAccountPolicyMutationResult): boolean {
  const user = update.user.toLocaleLowerCase()
  if (update.policy === 'credits') return settings.noCreditsUsers.has(user) !== update.enabled
  const enabled = settings.autoResetUsers.has(user)
  const only = settings.autoResetOnly.get(user)
  const current = update.policy === 'week'
    ? enabled && only !== 'expiring'
    : enabled && only !== 'week'
  return current === update.enabled
}

function normalizeMagpieResetOutcome(value: unknown): CliSubscriptionResetOutcome {
  const record = asRecord(value)
  const outcome = record?.code ?? record?.outcome
  if (outcome === 'reset' || outcome === 'alreadyRedeemed' || outcome === 'nothingToReset' || outcome === 'noCredit') {
    return outcome
  }
  throw new Error('Magpie returned an unknown reset result')
}

/** Normalize the live aggregate and per-dimension usage response. */
export function parseMagpieDashboardUsage(value: unknown): {
  readonly aggregate: MagpieUsageMetrics
  readonly series: readonly MagpieUsageSeriesPoint[]
  readonly agents: readonly MagpieUsageGroup[]
  readonly providers: readonly MagpieUsageGroup[]
  readonly models: readonly MagpieUsageGroup[]
  readonly accounts: readonly MagpieUsageGroup[]
  readonly sessions: readonly MagpieUsageSession[]
  readonly sessionCount: number | null
} | null {
  const root = asRecord(value)
  if (root === null) return null
  const hasMetrics = ['calls', 'errors', 'input', 'output', 'cache_read', 'cache_write', 'cost'].some((key) => key in root)
  if (!hasMetrics && !Array.isArray(root.series) && !Array.isArray(root.sessions)) return null
  const series = readMagpieSeries(root.series)
  const agents = readMagpieUsageGroups(root.agents, 'agent')
  const providers = readMagpieUsageGroups(root.providerKeys ?? root.providers, 'provider')
  const models = readMagpieUsageGroups(root.models, 'model')
  const accounts = readMagpieUsageGroups(root.accounts, 'account')
  const sessions = readMagpieUsageSessions(root.sessions)
  if (series === null || agents === null || providers === null || models === null || accounts === null || sessions === null) return null
  return {
    aggregate: readMagpieUsageMetrics(root),
    series,
    agents,
    providers,
    models,
    accounts,
    sessions,
    sessionCount: safeCount(root.sessionCount),
  }
}

/** Normalize quota cards while preserving nullable values and bounded history. */
export function parseMagpieQuotaCards(value: unknown): readonly MagpieDashboardQuota[] | null {
  const root = asRecord(value)
  const rows = Array.isArray(value) ? value : Array.isArray(root?.data) ? root.data : null
  if (rows === null || rows.length > 512) return null
  const quotas: MagpieDashboardQuota[] = []
  for (const row of rows) {
    const record = asRecord(row)
    const provider = routeText(record?.provider)
    const name = routeText(record?.name)
    if (record === null || provider === null || name === null
      || !Array.isArray(record.windows) || record.windows.length > 64) return null
    const rawWindows = record.windows.flatMap((item): readonly MagpieRawQuotaWindow<MagpieDashboardQuota['windows'][number]>[] => {
      const window = asRecord(item)
      const windowName = routeText(window?.name)
      if (window === null || windowName === null) return []
      const usedPercent = quotaUsedPercent(window)
      const remainingPercent = quotaRemainingPercent(window)
      return [{
        window: {
          name: windowName,
          usedPercent,
          remainingPercent,
          resetsAt: routeText(window.resetsAt),
          display: routeText(window.display),
          amount: safeDecimal(window.amount),
          limit: safeDecimal(window.limit),
          unit: routeText(window.unit),
          holdsWhy: routeText(window.holdsWhy),
          runsOutAt: routeText(window.runsOutAt),
          runsOut: safeDecimal(window.runsOut),
        },
        pool: routeText(window.pool ?? window.Pool),
        family: routeText(window.family ?? window.Family),
        usedPercent,
        remainingPercent,
      }]
    })
    if (rawWindows.length !== record.windows.length) return null
    const windows = collapseMagpieQuotaWindows(rawWindows, (window, nextName) => ({ ...window, name: nextName }))
    const dailyRecord = record.daily === undefined ? null : asRecord(record.daily)
    const dailyPoints = dailyRecord === null ? [] : dailyRecord.days
    if (dailyRecord !== null && (!Array.isArray(dailyPoints) || dailyPoints.length > 366)) return null
    const days: { readonly day: string; readonly used: number | null }[] = (Array.isArray(dailyPoints) ? dailyPoints : []).flatMap((item) => {
      const point = asRecord(item)
      const day = routeText(point?.day)
      if (point === null || day === null) return []
      const used = safeDecimal(point.used)
      return [{ day, used }]
    })
    if (days.length !== (Array.isArray(dailyPoints) ? dailyPoints.length : 0)) return null
    quotas.push({
      provider,
      name,
      ...optionalQuotaIcon(record.icon),
      kind: routeText(record.kind),
      user: routeText(record.user),
      plan: routeText(record.plan),
      alias: routeText(record.alias),
      balance: routeText(record.balance),
      readAt: routeText(record.readAt),
      windows,
      daily: { since: routeText(dailyRecord?.since), days },
      ...readQuotaAccountMeta(record),
    })
  }
  return quotas
}

export function parseMagpieQuotaHistory(value: unknown): readonly MagpieQuotaHistory[] | null {
  const root = asRecord(value)
  const rows = Array.isArray(value) ? value : Array.isArray(root?.data) ? root.data : null
  if (rows === null || rows.length > 512) return null
  const history: MagpieQuotaHistory[] = []
  for (const row of rows) {
    const record = asRecord(row)
    const provider = routeText(record?.provider)
    if (record === null || provider === null || !Array.isArray(record.lines) || record.lines.length > 64) return null
    const lines = record.lines.flatMap((item) => {
      const line = asRecord(item)
      const name = routeText(line?.name)
      if (line === null || name === null || !Array.isArray(line.points) || line.points.length > 2_000) return []
      const points = line.points.flatMap((pointValue) => {
        const point = asRecord(pointValue)
        const at = routeText(point?.at)
        return point === null || at === null ? [] : [{
          at,
          left: safeDecimal(point.left),
          start: routeText(point.start),
          resetsAt: routeText(point.resetsAt),
        }]
      })
      if (points.length !== line.points.length) return []
      return [{ name, points }]
    })
    if (lines.length !== record.lines.length) return null
    history.push({ provider, user: routeText(record.user), lines })
  }
  return history
}

function readMagpieUsageMetrics(record: Record<string, unknown>): MagpieUsageMetrics {
  const totals = readTotals(record)
  return {
    calls: safeCount(record.calls),
    errors: safeCount(record.errors),
    retried: safeCount(record.retried),
    inputTokens: safeCount(record.input),
    outputTokens: safeCount(record.output),
    cacheReadTokens: totals?.cacheReadTokens ?? null,
    cacheWriteTokens: totals?.cacheWriteTokens ?? null,
    reasoningTokens: safeCount(record.reasoning),
    cost: safeDecimal(record.cost),
    unpriced: safeDecimal(record.unpriced),
    credits: safeDecimal(record.credits),
    credited: safeDecimal(record.credited),
    timed: safeCount(record.timed),
    ttftMs: safeDecimal(record.ttft_ms),
    decodeMs: safeDecimal(record.decode_ms),
    decodeTokens: safeCount(record.decode_out),
    decodeCount: safeCount(record.decode_n),
  }
}

function readMagpieSeries(value: unknown): readonly MagpieUsageSeriesPoint[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 2_000) return null
  return value.flatMap((item) => {
    const record = asRecord(item)
    return record === null ? [] : [{
      time: routeText(record.time),
      label: routeText(record.label),
      ...readMagpieUsageMetrics(record),
    }]
  })
}

function readMagpieUsageGroups(value: unknown, dimension: 'agent' | 'provider' | 'model' | 'account'): readonly MagpieUsageGroup[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 2_000) return null
  const idKeys: Readonly<Record<typeof dimension, readonly string[]>> = {
    agent: ['id', 'agent'],
    provider: ['provider', 'id'],
    model: ['model', 'id'],
    account: ['account', 'id'],
  }
  const groups = value.flatMap((item) => {
    const record = asRecord(item)
    if (record === null) return []
    const id = firstRouteText(record, idKeys[dimension])
    if (id === null) return []
    return [{
      id,
      name: routeText(record.name),
      provider: routeText(record.provider),
      model: routeText(record.model),
      account: routeText(record.account),
      agent: routeText(record.agent ?? record.id),
      ...readMagpieUsageMetrics(record),
    }]
  })
  if (dimension !== 'provider') return groups
  const byProvider = new Map<string, MagpieUsageGroup>()
  for (const group of groups) {
    const current = byProvider.get(group.id)
    if (current === undefined) {
      byProvider.set(group.id, group)
      continue
    }
    byProvider.set(group.id, {
      ...current,
      calls: sumNullable(current.calls, group.calls),
      errors: sumNullable(current.errors, group.errors),
      retried: sumNullable(current.retried, group.retried),
      inputTokens: sumNullable(current.inputTokens, group.inputTokens),
      outputTokens: sumNullable(current.outputTokens, group.outputTokens),
      cacheReadTokens: sumNullable(current.cacheReadTokens, group.cacheReadTokens),
      cacheWriteTokens: sumNullable(current.cacheWriteTokens, group.cacheWriteTokens),
      reasoningTokens: sumNullable(current.reasoningTokens, group.reasoningTokens),
      cost: sumNullable(current.cost, group.cost),
      unpriced: sumNullable(current.unpriced, group.unpriced),
      credits: sumNullable(current.credits, group.credits),
      credited: sumNullable(current.credited, group.credited),
      timed: sumNullable(current.timed, group.timed),
      ttftMs: null,
      decodeMs: null,
      decodeTokens: sumNullable(current.decodeTokens, group.decodeTokens),
      decodeCount: sumNullable(current.decodeCount, group.decodeCount),
    })
  }
  return [...byProvider.values()]
}

function readMagpieUsageSessions(value: unknown): readonly MagpieUsageSession[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 2_000) return null
  return value.flatMap((item) => {
    const record = asRecord(item)
    const id = cleanText(record?.id)
    const agent = cleanText(record?.agent)
    return record === null || id === null || agent === null ? [] : [{ id, agent, ...readMagpieUsageMetrics(record) }]
  })
}

function parseMagpieRequestRows(
  rows: readonly unknown[],
  sessionId: string | null,
  sessionAgent: string | null,
  providerRecords: readonly MagpieProviderManagementRecord[] = [],
  sessionIds: readonly string[] = sessionId === null ? [] : [sessionId],
): readonly MagpieUsageRequest[] {
  const acceptedAgents = sessionAgent === null ? null : MAGPIE_USAGE_AGENT_ALIASES[sessionAgent] ?? [sessionAgent]
  const acceptedSessionIds = new Set(sessionIds)
  return rows.flatMap((row) => {
    const record = asRecord(row)
    if (record === null) return []
    const candidateSession = cleanText(record.session)
    const nativeSession = cleanText(record.native_session)
    const agent = cleanText(record.agent)
    if (sessionId !== null
      && (!acceptedSessionIds.has(candidateSession ?? '') && !acceptedSessionIds.has(nativeSession ?? '')
        || agent === null || acceptedAgents === null || !acceptedAgents.includes(agent))) return []
    const item = parseMagpieRequest(record, providerRecords)
    return item === null ? [] : [sessionId === null ? item : { ...item, sessionId }]
  })
}

function magpieRequestRowKey(value: unknown): string {
  const record = asRecord(value)
  const routeId = safeRouteId(record?.route_id)
  return routeId === null ? JSON.stringify(record) : `route:${routeId}`
}

function parseMagpieRequest(record: Record<string, unknown>, providerRecords: readonly MagpieProviderManagementRecord[] = []): MagpieUsageRequest | null {
  const agent = routeText(record.agent)
  const provider = normalizeMagpieRequestProvider(record, providerRecords)
  const requestedModel = routeText(record.req)
  const servedModel = routeText(record.served)
  const group = requestedModel?.startsWith('group/') === true ? requestedModel.slice('group/'.length) : null
  return {
    routeId: safeRouteId(record.route_id),
    time: routeText(record.t),
    agent,
    provider,
    account: normalizeMagpieRequestAccount(record, provider, providerRecords),
    requestedModel,
    servedModel,
    group,
    effort: routeText(record.effort),
    inputTokens: safeCount(record.in),
    outputTokens: safeCount(record.out),
    cacheReadTokens: requestCacheUnknown(record) ? null : safeCount(record.cache_read),
    cacheWriteTokens: requestCacheUnknown(record) ? null : safeCount(record.cache_write),
    reasoningTokens: safeCount(record.reasoning),
    cost: safeDecimal(record.cost),
    priced: typeof record.priced === 'boolean' ? record.priced : null,
    status: routeStatusText(record.status),
    durationMs: safeDecimal(record.ms),
    ttftMs: safeDecimal(record.ttft_ms),
    firstTextMs: safeDecimal(record.first_text_ms),
    firstReasoningMs: safeDecimal(record.first_reasoning_ms),
    flowMs: safeDecimal(record.flow_ms),
    sessionId: cleanText(record.session) ?? cleanText(record.native_session),
  }
}

/** Session-filtered rows can omit the account label; use only the matching provider's safe catalog label. */
function normalizeMagpieRequestAccount(
  record: Record<string, unknown>,
  provider: string | null,
  providerRecords: readonly MagpieProviderManagementRecord[],
): string | null {
  const account = routeText(record.providerAccount)
  if (account !== null || provider === null) return account
  const matches = providerRecords.filter((item) => item.id === provider)
  return matches.length === 1 ? matches[0]!.account : null
}

/**
 * Magpie's usage ledger can retain a stale provider id after an Agent provider
 * is renamed. Reconcile only Codex rows against the read-only provider catalog;
 * arbitrary provider ids must remain untouched when the evidence is ambiguous.
 */
function normalizeMagpieRequestProvider(
  record: Record<string, unknown>,
  providerRecords: readonly MagpieProviderManagementRecord[],
): string | null {
  const provider = routeText(record.provider)
  if (provider === null || routeText(record.agent)?.toLocaleLowerCase() !== 'codex') return provider
  const codexProviders = providerRecords.filter((item) => item.accountAgent?.toLocaleLowerCase() === 'codex')
  if (codexProviders.length === 0 || codexProviders.some((candidate) => candidate.id === provider)) return provider
  const modelValues = [record.model, record.served, record.req]
    .map(routeText)
    .filter((value): value is string => value !== null)
  const matches = codexProviders.filter((candidate) => candidate.models.some((model) =>
    modelValues.some((value) => magpieModelMatchesProvider(value, model.id, candidate.id))))
  if (matches.length === 1) return matches[0]!.id
  return codexProviders.length === 1 ? codexProviders[0]!.id : provider
}

function magpieModelMatchesProvider(value: string, modelId: string, providerId: string): boolean {
  if (value === modelId) return true
  const prefix = `${providerId}/`
  return modelId.startsWith(prefix) && value === modelId.slice(prefix.length)
}

function firstRouteText(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = routeText(record[key])
    if (value !== null) return value
  }
  return null
}

function sumNullable(left: number | null, right: number | null): number | null {
  return left === null && right === null ? null : (left ?? 0) + (right ?? 0)
}

function isMagpieDashboardPeriod(value: unknown): value is MagpieDashboardPeriod {
  return value === 'today' || value === 'week' || value === 'month' || value === 'all'
}

function magpieWebPeriod(period: MagpieDashboardPeriod): 'today' | '7d' | '30d' | 'all' {
  switch (period) {
    case 'today': return 'today'
    case 'week': return '7d'
    case 'month': return '30d'
    case 'all': return 'all'
  }
}

function emptyMagpieDashboard(period: MagpieDashboardPeriod, capturedAt: string): MagpieUsageDashboard {
  return {
    period,
    capturedAt,
    availabilityIssue: null,
    usageStatus: 'unavailable',
    aggregate: null,
    series: [],
    agents: [],
    providers: [],
    models: [],
    accounts: [],
    sessions: [],
    sessionCount: null,
    quotaStatus: 'unavailable',
    quotas: [],
    quotaHistoryStatus: 'unavailable',
    quotaHistory: [],
  }
}

/**
 * 窗口使用的百分比。
 *
 * Magpie 的 `used` 始终是 0–100 的百分比（见其 `auth.usage` 契约），但 `remaining`
 * 不一定：同一份数据里既有 `remaining: 96` 这种百分比，也有 `remaining: 86.57`
 * 配 `amount: 322.25 / limit: 2400` 这种"剩余量"。凡是带 `limit`（或 `amount`）的窗口，
 * `remaining` 一律按数量解释，不能直接当成 0–100 的百分比，否则 WorkBuddy 的
 * `322 / 2400` 会被读成"剩余 86.57%"，和 `display` 里的数量对不上。
 */
function quotaUsedPercent(record: Record<string, unknown>): number | null {
  if (isBalanceOnlyWindow(record)) return null
  return safePercent(record.used)
}

/**
 * A window that only reports a wallet balance (TokenRhythm: `balance: 16.76`, `unit: CNY`).
 *
 * Magpie still fills in a placeholder `used: 0 / remaining: 100` for it, but without a
 * `limit` there is nothing to be a share of. Reading that placeholder as a percentage
 * turns the balance into a full "100%" ring and hides the money. Accounts that report a
 * plain top-level balance (aicode) have no window at all, which is why they were fine.
 */
function isBalanceOnlyWindow(record: Record<string, unknown>): boolean {
  return safeDecimal(record.balance) !== null
    && safeDecimal(record.limit) === null
    && safeDecimal(record.amount) === null
}

function quotaRemainingPercent(record: Record<string, unknown>): number | null {
  if (isBalanceOnlyWindow(record)) return null
  const counted = safeDecimal(record.limit) !== null || safeDecimal(record.amount) !== null
  if (counted) {
    const used = quotaUsedPercent(record)
    return used === null ? null : 100 - used
  }
  return safePercent(record.remaining)
}

function readQuotaWindow(record: Record<string, unknown>, name: string): MagpieQuotaWindow {
  return {
    name,
    usedPercent: quotaUsedPercent(record),
    remainingPercent: quotaRemainingPercent(record),
    resetsAt: routeText(record.resetsAt),
    display: routeText(record.display),
    amount: safeDecimal(record.amount),
    limit: safeDecimal(record.limit),
    unit: routeText(record.unit),
    holdsWhy: routeText(record.holdsWhy),
    startsAt: routeText(record.startsAt),
    runsOut: safeDecimal(record.runsOut),
    runsOutAt: routeText(record.runsOutAt),
  }
}

/**
 * Read the daily check-in result of providers that have one (WorkBuddy, Trae, MiniMax).
 *
 * `outcome` stays an upstream string: the client only localizes the outcomes it knows, so a
 * new vendor state never gets presented as a successful check-in.
 */
function readQuotaCheckin(value: unknown): MagpieQuotaCheckin | null {
  const record = asRecord(value)
  if (record === null) return null
  const checkin: MagpieQuotaCheckin = {
    day: routeText(record.day),
    at: routeText(record.at),
    outcome: routeText(record.outcome),
    credit: safeDecimal(record.credit),
    streak: safeCount(record.streak),
  }
  return Object.values(checkin).every((item) => item === null) ? null : checkin
}

function readQuotaDaily(value: unknown): MagpieQuota['daily'] {
  const record = asRecord(value)
  if (record === null) return undefined
  const points = record.days
  if (!Array.isArray(points) || points.length > 366) return undefined
  const days = points.flatMap((item) => {
    const point = asRecord(item)
    const day = routeText(point?.day)
    return point === null || day === null ? [] : [{ day, used: safeDecimal(point.used) }]
  })
  if (days.length !== points.length) return undefined
  return { since: routeText(record.since), days }
}

/**
 * Read a provider's remaining reset cards without exposing the vendor's raw record.
 *
 * `count` 缺失与 0 不同：上游在 0 张时会省略整个对象，因此这里只在对象存在时才返回，
 * 客户端把缺失显示为"未知"而不是"没有可用重置卡"。
 */
function readQuotaResets(value: unknown): NonNullable<MagpieQuota['resets']> | null {
  const record = asRecord(value)
  if (record === null) return null
  const eachPoints = record.each
  const each = Array.isArray(eachPoints)
    ? eachPoints.flatMap((item) => {
        const point = asRecord(item)
        if (point === null) return []
        return [{ window: routeText(point.window), until: routeText(point.until) }]
      }).slice(0, 64)
    : []
  return {
    count: safeCount(record.count),
    until: routeText(record.until),
    each,
    byWindow: record.byWindow === true,
    fiveHour: safeCount(record.fiveHour),
    weekly: safeCount(record.weekly),
  }
}

/** 会话级配额卡只带上 `daily`；上游缺字段时整个属性不出现。 */
function sessionQuotaDaily(record: Record<string, unknown>): { readonly daily?: NonNullable<MagpieQuota['daily']> } {
  const daily = readQuotaDaily(record.daily)
  return daily === undefined ? {} : { daily }
}

/**
 * 两个解析器共用的账号级字段。
 *
 * 单独声明而不是直接复用 `Partial<MagpieQuota>`：仪表盘的 `daily` 是带 `since` 的对象，
 * 会话级是同一结构，但用 `Partial` 会把两边的 `daily` 合并成联合类型，导致赋值处无法收敛。
 */
type QuotaAccountMeta = Pick<MagpieQuota, 'active' | 'checkin' | 'checkins' | 'error' | 'until' | 'renew' | 'resets' | 'credits'>

/**
 * Read the account-level fields shared by both quota parsers.
 *
 * `/api/usage/quotas` (session popover) and the dashboard read the same rows; keeping these
 * fields in one place stops the two views drifting apart. Absent values stay `undefined` so
 * older Magpie builds keep working.
 */
function readQuotaAccountMeta(record: Record<string, unknown>): QuotaAccountMeta {
  const checkin = readQuotaCheckin(record.checkin)
  const resets = readQuotaResets(record.resets)
  return {
    ...(typeof record.active === 'boolean' ? { active: record.active } : {}),
    ...(checkin === null ? {} : { checkin }),
    ...(record.checkins === true ? { checkins: true } : {}),
    error: routeText(record.error),
    until: routeText(record.until),
    renew: routeText(record.renew),
    ...(resets === null ? {} : { resets }),
    credits: routeText(record.credits),
  }
}

function optionalQuotaIcon(value: unknown): { readonly icon?: string } {
  const icon = routeText(value)
  if (icon === null) return {}
  if (/^file:[A-Za-z0-9][A-Za-z0-9._~-]{0,255}$/u.test(icon)) return { icon }
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(icon) ? { icon } : {}
}

function magpieIconAssetPaths(icon: string): readonly string[] {
  if (/^file:[A-Za-z0-9][A-Za-z0-9._~-]{0,255}$/u.test(icon)) {
    return [`/api/icons/${encodeURIComponent(icon.slice('file:'.length))}`]
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(icon)) return []
  return [`/icons/${icon}.svg`, `/icons/${icon}.png`]
}

function providerFromRoute(route: MagpieRouteUsage | null): string | null {
  if (route === null) return null
  const models = [route.model, route.served, ...route.tries.map((attempt) => attempt.model)]
  for (const model of models) {
    const provider = providerFromModel(model)
    if (provider !== null) return provider
  }
  return null
}

function providerFromModelId(modelId: string, agent: MagpieAgent): string | null {
  const normalized = stripMagpieProviderPrefix(agent, modelId)
  return providerFromModel(normalized)
}

function providerFromModel(value: string | null): string | null {
  if (value === null) return null
  const slash = value.indexOf('/')
  if (slash <= 0) return null
  const provider = value.slice(0, slash)
  return provider === 'group' || provider === 'auto'
    ? null
    : /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(provider) ? provider : null
}

function readRule(value: unknown): string | null {
  const text = routeText(value)
  if (text !== null) return text
  const record = asRecord(value)
  return routeText(record?.name) ?? routeText(record?.id)
}

function routeStatusText(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return String(value)
  const text = routeText(value)
  return text !== null && /^[A-Za-z0-9_-]{1,32}$/u.test(text) ? text : null
}

function routeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/[\u0000-\u001f\u007f]/gu, '').slice(0, 240)
  return text === '' ? null : text
}

function safePercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null
}

function safeDecimal(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' || text.length > 512 || /[\u0000-\u001f\u007f]/u.test(text) ? null : text
}

function cleanSessionName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/[\u0000-\u001f\u007f]/gu, '').slice(0, 240)
  return text === '' ? null : text
}

/** Pi, Command Code and AGY store Magpie selections with a local `magpie/` provider prefix. */
function resolveCatalogModelId(agent: MagpieAgent, requestedModelId: string, catalog: MagpieModelCatalog | null, modelName?: string): string | null {
  if (catalog === null) return null
  const catalogModelId = catalogModelIdForRequested(agent, requestedModelId)
  if (catalogModelId !== null && catalog.models.has(catalogModelId)) return catalogModelId
  // AGY exposes explicit magpie/provider/model IDs alongside its native models.
  // A shared display name does not make a native Gemini selection a Magpie route.
  if (agent === 'agy') return null
  const normalizedName = normalizeMagpieModelName(modelName)
  return normalizedName === null ? null : catalog.names.get(normalizedName) ?? null
}

function catalogModelIdForRequested(agent: MagpieAgent, requestedModelId: string): string | null {
  const normalized = stripMagpieProviderPrefix(agent, requestedModelId)
  // Claude appends this context-window marker to model IDs returned by its
  // initialize protocol; Magpie's verified catalog keeps the canonical ID.
  return agent === 'claude' ? normalized.replace(/\[1m\]$/u, '') : normalized
}

function stripMagpieProviderPrefix(agent: MagpieAgent, modelId: string): string {
  return (agent === 'commandcode' || agent === 'pi' || agent === 'agy') && modelId.startsWith('magpie/')
    ? modelId.slice('magpie/'.length)
    : modelId
}

function normalizeMagpieModelName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US')
  return name === '' || name.length > 200 ? null : name
}

function safeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function safeCost(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}
