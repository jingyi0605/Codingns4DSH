import { execFile as execFileCallback } from 'node:child_process'
import { cpus, freemem, totalmem } from 'node:os'
import { promisify } from 'node:util'
import { readService } from '../../dsh-capabilities/host/session-deletion-adapter.js'
import type { FeatureModule } from '../../shared/contracts/feature.js'
import type {
  DshHostStatus,
  HostLiveSessionMemorySummary,
  HostSessionMemoryDiagnostics,
} from '../../shared/contracts/host-status.js'
import type { CodingNsHostServices } from './types.js'

const execFile = promisify(execFileCallback)
const MAX_VM_STAT_BYTES = 256 * 1024
const VM_STAT_TIMEOUT_MS = 5_000
const TOP_LIVE_SESSION_LIMIT = 5
const EVENT_SAMPLE_COUNT = 32
const ESTIMATE_MAX_DEPTH = 6
const ESTIMATE_MAX_NODES = 256

/** 暴露 Host 资源采样；状态保留在模块内，不写入设置和磁盘。 */
export function createHostStatusFeature(): FeatureModule<CodingNsHostServices> {
  let previous: CpuSample | undefined
  return {
    descriptor: {
      name: 'hostStatus',
      version: '0.1.2',
      enabledByDefault: true,
      dependencies: [],
      runtime: 'host',
    },
    start(context) {
      context.resources.add(context.services.rpc.register('host', async (action) => {
        if (action !== 'status') throw new Error(`未知 Host RPC: host/${action}`)
        const current = readCpuSample()
        const cpuPercent = previous === undefined ? 0 : cpuUsage(previous, current)
        previous = current
        const memory = await readHostMemory()
        const processMemory = readProcessMemory()
        const sessionHandles = context.services.sessionHandleEviction?.getDiagnostics()
        const sessionMemory = readSessionMemoryDiagnostics(context.services.dshContext)
        const value: DshHostStatus = {
          cpuPercent,
          memoryPercent: memory.totalBytes > 0 ? (memory.usedBytes / memory.totalBytes) * 100 : 0,
          memoryUsedBytes: memory.usedBytes,
          memoryTotalBytes: memory.totalBytes,
          sampledAt: Date.now(),
          processMemory,
          ...(sessionHandles === undefined ? {} : { sessionHandles }),
          ...(sessionMemory === undefined ? {} : { sessionMemory }),
        }
        return value
      }))
    },
  }
}

interface CpuSample { idle: number; total: number }

/** 内存采样结果；平台差异只在采集层消化，契约保持字节数。 */
export interface HostMemorySample { usedBytes: number; totalBytes: number }

export interface HostProcessMemorySample {
  rssBytes: number
  heapTotalBytes: number
  heapUsedBytes: number
  externalBytes: number
  arrayBuffersBytes: number
}

export function readProcessMemory(): HostProcessMemorySample {
  const usage = process.memoryUsage()
  return {
    rssBytes: usage.rss,
    heapTotalBytes: usage.heapTotal,
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
  }
}

/**
 * Sample live session retention and projection-cache counts without cloning event logs.
 *
 * Returns undefined when none of the underlying DSH services are mounted so minimal
 * host contexts keep the legacy payload shape unchanged.
 */
export function readSessionMemoryDiagnostics(dshContext: unknown): HostSessionMemoryDiagnostics | undefined {
  if (!isObject(dshContext)) return undefined
  const liveSessions = readLiveSessions(dshContext)
  const liveAgentCount = readLiveAgentCount(dshContext)
  const projectionCacheEntries = readProjectionCacheEntryCount(dshContext)
  if (liveSessions === undefined && liveAgentCount === undefined && projectionCacheEntries === undefined) {
    return undefined
  }

  let liveTotalEventCount = 0
  const candidates: Array<{
    readonly session: Record<string, unknown>
    readonly sessionId: string
    readonly eventCount: number
    readonly isSubagent: boolean
  }> = []

  for (const raw of liveSessions ?? []) {
    if (!isObject(raw)) continue
    const sessionId = readSessionId(raw)
    if (sessionId === undefined) continue
    const eventCount = readLiveSessionEventCount(raw)
    liveTotalEventCount += eventCount
    candidates.push({
      session: raw,
      sessionId,
      eventCount,
      isSubagent: readSessionOrigin(raw) === 'subagent',
    })
  }

  candidates.sort((left, right) => right.eventCount - left.eventCount || left.sessionId.localeCompare(right.sessionId))
  const topLiveSessions: HostLiveSessionMemorySummary[] = candidates
    .slice(0, TOP_LIVE_SESSION_LIMIT)
    .map((candidate) => ({
      sessionId: candidate.sessionId,
      eventCount: candidate.eventCount,
      estimatedBytes: estimateLiveSessionBytes(candidate.session, candidate.eventCount),
      ...(candidate.isSubagent ? { isSubagent: true } : {}),
    }))

  return {
    liveSessionCount: candidates.length,
    ...(liveAgentCount === undefined ? {} : { liveAgentCount }),
    liveTotalEventCount,
    topLiveSessions,
    ...(projectionCacheEntries === undefined ? {} : { projectionCacheEntries }),
  }
}

function readLiveSessions(dshContext: unknown): readonly unknown[] | undefined {
  const sessions = readService(dshContext, 'sessions')
  if (!isObject(sessions) || typeof sessions.list !== 'function') return undefined
  try {
    const listed: unknown = (sessions.list as () => unknown)()
    return Array.isArray(listed) ? listed : undefined
  } catch {
    return undefined
  }
}

function readLiveAgentCount(dshContext: unknown): number | undefined {
  const agents = readService(dshContext, 'agents')
  if (!isObject(agents) || typeof agents.list !== 'function') return undefined
  try {
    const listed: unknown = (agents.list as () => unknown)()
    return Array.isArray(listed) ? listed.length : undefined
  } catch {
    return undefined
  }
}

function readProjectionCacheEntryCount(dshContext: unknown): number | undefined {
  const storageDomain = readService(dshContext, 'storageDomain')
  if (isObject(storageDomain) && typeof storageDomain.get === 'function') {
    try {
      const domain = (storageDomain.get as (name: string) => unknown)('session_projcache')
      if (isObject(domain) && typeof domain.table === 'function') {
        const table = (domain.table as (name: string) => unknown)('sessions')
        if (isObject(table) && typeof table.size === 'number' && Number.isFinite(table.size) && table.size >= 0) {
          return Math.floor(table.size)
        }
      }
    } catch {
      // Closed or unmounted domain: fall through to service inspection.
    }
  }
  const cache = readService(dshContext, 'sessionProjectionCache')
  if (isObject(cache) && isObject(cache.table) && typeof cache.table.size === 'number' && Number.isFinite(cache.table.size) && cache.table.size >= 0) {
    return Math.floor(cache.table.size)
  }
  return undefined
}

function readSessionId(session: Record<string, unknown>): string | undefined {
  const direct = safeRead(session, 'id')
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const header = safeRead(session, 'header')
  if (isObject(header)) {
    const headerId = safeRead(header, 'id')
    if (typeof headerId === 'string' && headerId.trim() !== '') return headerId.trim()
  }
  return undefined
}

function readSessionOrigin(session: Record<string, unknown>): string | undefined {
  const header = safeRead(session, 'header')
  if (!isObject(header)) return undefined
  const origin = safeRead(header, 'origin')
  return typeof origin === 'string' ? origin : undefined
}

function readLiveSessionEventCount(session: Record<string, unknown>): number {
  const seq = safeRead(session, 'seq')
  if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) return Math.floor(seq)
  const log = safeRead(session, 'log')
  if (Array.isArray(log)) return log.length
  return 0
}

/**
 * Estimate a live session's JSON-equivalent payload bytes by sampling evenly spaced events.
 * Uses direct index access (`log[i]` or `eventAt(i)`) and never calls `snapshotEvents()`.
 */
function estimateLiveSessionBytes(session: Record<string, unknown>, eventCount: number): number {
  if (eventCount <= 0) return 0
  const log = safeRead(session, 'log')
  const logArray = Array.isArray(log) ? log : undefined
  const eventAt = typeof safeRead(session, 'eventAt') === 'function'
    ? safeRead(session, 'eventAt') as (index: number) => unknown
    : undefined
  if (logArray === undefined && eventAt === undefined) return 0

  const sampleCount = Math.min(eventCount, EVENT_SAMPLE_COUNT)
  let sampledBytes = 0
  let validSamples = 0
  for (let i = 0; i < sampleCount; i += 1) {
    const index = sampleCount === eventCount
      ? i
      : Math.min(eventCount - 1, Math.floor((i * eventCount) / sampleCount))
    let event: unknown
    try {
      event = logArray !== undefined ? logArray[index] : eventAt?.call(session, index)
    } catch {
      continue
    }
    if (event === undefined) continue
    sampledBytes += estimateValueBytes(event, 0, { remaining: ESTIMATE_MAX_NODES })
    validSamples += 1
  }
  if (validSamples === 0) return 0
  return Math.round((sampledBytes / validSamples) * eventCount)
}

function estimateValueBytes(value: unknown, depth: number, budget: { remaining: number }): number {
  if (value === null || value === undefined) return 4
  const kind = typeof value
  if (kind === 'string') return (value as string).length + 2
  if (kind === 'number' || kind === 'boolean') return 8
  if (kind !== 'object') return 0
  if (depth >= ESTIMATE_MAX_DEPTH || budget.remaining <= 0) return 32
  budget.remaining -= 1
  if (Array.isArray(value)) {
    let total = 2
    const step = value.length > 32 ? Math.ceil(value.length / 32) : 1
    let visited = 0
    for (let i = 0; i < value.length && budget.remaining > 0; i += step) {
      total += estimateValueBytes(value[i], depth + 1, budget)
      visited += 1
    }
    if (step > 1 && visited > 0) return Math.round((total / visited) * value.length)
    return total
  }
  let total = 2
  const keys = Object.keys(value as Record<string, unknown>)
  for (const key of keys) {
    if (budget.remaining <= 0) break
    total += key.length + 3 + estimateValueBytes((value as Record<string, unknown>)[key], depth + 1, budget)
  }
  return total
}

function safeRead(target: Record<string, unknown>, key: string): unknown {
  try {
    return target[key]
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 采样依赖；默认读取真实主机，测试可注入固定输出。 */
export interface HostMemorySources {
  readonly platform?: NodeJS.Platform
  readonly readVmStat?: () => Promise<string | null>
  readonly totalBytes?: () => number
  readonly freeBytes?: () => number
}

/**
 * 读取主机已用内存。
 *
 * macOS 的 `os.freemem()` 只返回完全空闲页，不包含可回收的 inactive、
 * speculative 与 purgeable 页，直接用 `totalmem - freemem` 会把缓存算成
 * 占用（常见 99%）。darwin 因此按活动监视器口径读取 `vm_stat`：已用内存 =
 * (匿名页 - 可清除页) + 联动页 + 压缩页。其余平台保持 `totalmem - freemem`。
 */
export async function readHostMemory(sources: HostMemorySources = {}): Promise<HostMemorySample> {
  const totalBytes = (sources.totalBytes ?? totalmem)()
  if ((sources.platform ?? process.platform) === 'darwin') {
    const usedBytes = parseMacosVmStat(await (sources.readVmStat ?? readMacosVmStat)() ?? '')
    if (usedBytes !== null) {
      return { usedBytes: Math.min(totalBytes, Math.max(0, usedBytes)), totalBytes }
    }
  }
  return { usedBytes: Math.max(0, totalBytes - (sources.freeBytes ?? freemem)()), totalBytes }
}

async function readMacosVmStat(): Promise<string | null> {
  try {
    const { stdout } = await execFile('vm_stat', [], {
      encoding: 'utf8',
      timeout: VM_STAT_TIMEOUT_MS,
      maxBuffer: MAX_VM_STAT_BYTES,
    })
    return stdout
  } catch {
    return null
  }
}

/**
 * 解析 `vm_stat` 输出为已用字节数；缺少任一计数器时返回 null，交给调用方回退。
 */
export function parseMacosVmStat(output: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/u.exec(output)?.[1])
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null
  const pages = (label: string): number | null => {
    const value = Number(new RegExp(`${label}:\\s+(\\d+)`, 'u').exec(output)?.[1])
    return Number.isFinite(value) ? value : null
  }
  const anonymous = pages('Anonymous pages')
  const purgeable = pages('Pages purgeable')
  const wired = pages('Pages wired down')
  const compressed = pages('Pages occupied by compressor')
  if (anonymous === null || purgeable === null || wired === null || compressed === null) return null
  return (Math.max(0, anonymous - purgeable) + wired + compressed) * pageSize
}

function readCpuSample(): CpuSample {
  let idle = 0
  let total = 0
  for (const cpu of cpus()) {
    idle += cpu.times.idle
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq
  }
  return { idle, total }
}

function cpuUsage(previous: CpuSample, current: CpuSample): number {
  const idleDelta = Math.max(0, current.idle - previous.idle)
  const totalDelta = Math.max(0, current.total - previous.total)
  if (totalDelta === 0) return 0
  return clamp((1 - idleDelta / totalDelta) * 100)
}

function clamp(value: number): number {
  return Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0))
}

export { cpuUsage, readCpuSample }
