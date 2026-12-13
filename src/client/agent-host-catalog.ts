import { useSyncExternalStore } from 'react'
import type { CodingNsCliAdapterDescriptor } from '../shared/contracts/cli-adapter.js'
import type { AgentRole } from '../shared/contracts/agent-role.js'
import type { CrossHostEndpointId } from '../shared/contracts/cross-host-agent.js'
import { parseVirtualSessionId } from '../shared/contracts/peer-host.js'
import { adapterCatalogWithDsh, callCliRpc } from './cli-catalog.js'
import { createCliSettingsRpc } from './cli-settings-rpc.js'
import { getCrossHostBinding } from './cross-host-bindings-store.js'
import type { CodingNsRpcClient } from './features/types.js'
import type { CodingNsLocale } from './locale.js'

/**
 * Agent 下拉按主机缓存的 Agent 与角色列表。
 *
 * 顶部横滑切换执行主机时，列表要立刻换成目标主机的内容，不能等新会话建好再显示“正在加载”。
 * 所以打开下拉时按主机 ID 预读每台可用主机的 Agent 目录与角色（不依赖当前会话），
 * 同一主机同时只发一次请求，没有定时刷新。本机角色仍由 `roles/store.ts` 的全局缓存负责。
 */
export interface HostCatalogSnapshot {
  /** null 表示这台主机的 Agent 目录还没读到。 */
  readonly agents: readonly CodingNsCliAdapterDescriptor[] | null
  /** null 表示这台主机的角色还没读到；本机始终为 null，由本机角色缓存提供。 */
  readonly roles: readonly AgentRole[] | null
  /** 最近一次读这台主机的角色失败（常见原因是对端 CodingNS 版本较旧，还没有角色接口）。 */
  readonly rolesUnavailable: boolean
}

const EMPTY: HostCatalogSnapshot = Object.freeze({ agents: null, roles: null, rolesUnavailable: false })
let snapshots: ReadonlyMap<string, HostCatalogSnapshot> = new Map()
const inFlight = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshots(): ReadonlyMap<string, HostCatalogSnapshot> {
  return snapshots
}

function publish(hostId: string, patch: Partial<HostCatalogSnapshot>): void {
  const next = new Map(snapshots)
  next.set(hostId, { ...(snapshots.get(hostId) ?? EMPTY), ...patch })
  snapshots = next
  for (const listener of [...listeners]) listener()
}

/** 当前会话的 Agent 跑在哪台主机：跨 Host 绑定优先，其次是虚拟会话 ID 里的主机。 */
export function agentHostIdForSession(sessionId: string | undefined): CrossHostEndpointId {
  if (sessionId === undefined) return 'local'
  return getCrossHostBinding(sessionId)?.agentHostId ?? parseVirtualSessionId(sessionId)?.hostId ?? 'local'
}

export function getHostCatalog(hostId: CrossHostEndpointId): HostCatalogSnapshot {
  return snapshots.get(hostId) ?? EMPTY
}

/** 会话自己的目录订阅读到新目录时顺手写进缓存，切回这台主机时直接可用。 */
export function rememberHostAgents(hostId: CrossHostEndpointId, agents: readonly CodingNsCliAdapterDescriptor[]): void {
  if (snapshots.get(hostId)?.agents === agents) return
  publish(hostId, { agents })
}

/**
 * 读取一台主机的 Agent 目录和角色。读取失败保留上次结果；角色读不到时（例如旧版 Peerhost 不认识 `cli/roles`）
 * 记下 `rolesUnavailable`，下拉里提示用户，而不是悄悄显示成没有角色。每次展开下拉都会重新读一次。
 */
export function prefetchHostCatalog(rpc: CodingNsRpcClient, hostId: CrossHostEndpointId, locale?: CodingNsLocale): Promise<void> {
  const pending = inFlight.get(hostId)
  if (pending !== undefined) return pending
  const hostRpc = createCliSettingsRpc(rpc, hostId === 'local' ? null : hostId, locale)
  const signal = (): AbortSignal => AbortSignal.timeout(10_000)
  const agents = callCliRpc<readonly CodingNsCliAdapterDescriptor[]>(hostRpc, 'catalog', {}, signal())
    .then((value) => { publish(hostId, { agents: adapterCatalogWithDsh(value) }) })
    .catch(() => undefined)
  const localeId = locale?.getSnapshot().active
  const roles = hostId === 'local'
    ? Promise.resolve()
    : callCliRpc<{ readonly roles?: unknown }>(hostRpc, 'roles', localeId === undefined ? {} : { locale: localeId }, signal())
      .then((value) => { publish(hostId, { roles: Array.isArray(value?.roles) ? value.roles as AgentRole[] : [], rolesUnavailable: false }) })
      .catch(() => { publish(hostId, { roles: snapshots.get(hostId)?.roles ?? [], rolesUnavailable: true }) })
  const task = Promise.all([agents, roles])
    .then(() => undefined)
    .finally(() => { if (inFlight.get(hostId) === task) inFlight.delete(hostId) })
  inFlight.set(hostId, task)
  return task
}

/** 测试与 Host 重连时清空缓存。 */
export function clearHostCatalogCache(): void {
  snapshots = new Map()
  inFlight.clear()
  for (const listener of [...listeners]) listener()
}

export function useHostCatalog(hostId: CrossHostEndpointId): HostCatalogSnapshot {
  const all = useSyncExternalStore(subscribe, getSnapshots, getSnapshots)
  return all.get(hostId) ?? EMPTY
}
