import type {
  CodingNsCliApprovalPolicy,
  CodingNsCliPermissionState,
  CodingNsCliSandboxMode,
  CodingNsCliSessionConfig,
} from '../../shared/contracts/cli-adapter.js'
import { deriveDshPermissionPreset, resolveNativeApprovalPermission } from '../../shared/native-approval-modes.js'
import type { CodingNsHostServices } from '../features/types.js'

export interface SessionPermissionRegistry {
  getSession(sessionId: string): CodingNsCliSessionConfig
}

/**
 * 读取 DSH 会话当前生效的权限状态。
 *
 * 三个服务各自负责一部分事实，必须与 DSH 执行侧同源：
 * - `sandboxPolicy.resolve()` 给出含部署默认的生效模式；
 * - `approval.overrideOf()` 只返回会话覆盖值，缺省时用服务自身配置的默认策略补齐；
 * - `permissionPresets.current()` 只用于诊断。
 *
 * 任一服务缺失或结构不符时留空对应字段：驱动必须区分“还没读到”和“已确认无限制”，
 * 绝不能把探测失败当成 danger-full-access。
 */
export function resolveSessionPermission(
  dshContext: CodingNsHostServices['dshContext'],
  sessionId: string,
): CodingNsCliPermissionState | undefined {
  if (dshContext === undefined || sessionId.trim() === '') return undefined
  const session = nativeSessionFor(dshContext, sessionId)
  if (session === undefined) return undefined
  return resolveSessionPermissionFromSession(dshContext, session)
}

export function resolveSessionPermissionFromSession(
  dshContext: CodingNsHostServices['dshContext'],
  session: unknown,
): CodingNsCliPermissionState | undefined {
  if (dshContext === undefined || session === undefined || session === null) return undefined
  const sandboxMode = readSandboxMode(dshContext, session)
  const approvalPolicy = readApprovalPolicy(dshContext, session)
  const preset = readPermissionPreset(dshContext, session)
  if (sandboxMode === undefined && approvalPolicy === undefined && preset === undefined) return undefined
  return {
    ...(sandboxMode === undefined ? {} : { sandboxMode }),
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
    ...(preset === undefined ? {} : { preset }),
  }
}

/** Resolve a session's effective permission by combining its CodingNS nativeApprovalMode with DSH permission services. */
export function resolveEffectiveSessionPermission(
  dshContext: CodingNsHostServices['dshContext'],
  registry: SessionPermissionRegistry | undefined,
  sessionId: string,
  sessionOverride?: unknown,
): CodingNsCliPermissionState | undefined {
  const id = sessionId.trim()
  let config: CodingNsCliSessionConfig | undefined
  if (id !== '' && registry !== undefined) {
    try {
      config = registry.getSession(id)
    } catch {
      config = undefined
    }
  }
  const dshPermission = sessionOverride !== undefined && sessionOverride !== null
    ? resolveSessionPermissionFromSession(dshContext, sessionOverride)
    : id === '' ? undefined : resolveSessionPermission(dshContext, id)
  if (config === undefined || config.adapterId === 'dsh') return dshPermission
  return resolveNativeApprovalPermission(config, dshPermission)
}

/**
 * DSH 的 `agents` 注册表持有 Agent，而权限服务以 Agent 的 Session 为读取键。
 * 优先按 `agents.get(sessionId)` 查找；部分宿主实现里 Agent id 与 Session header id 不同，
 * 未精确命中时回退扫描 `agents.list()`。
 */
export function nativeSessionFor(
  dshContext: NonNullable<CodingNsHostServices['dshContext']>,
  sessionId: string,
): unknown {
  const id = sessionId.trim()
  if (id === '') return undefined
  try {
    const agents = dshContext.get('agents') as Record<string, unknown> | undefined
    let fallbackSession: unknown
    const get = agents?.get
    if (typeof get === 'function') {
      const direct = asRecord(get.call(agents, id))
      if (direct?.session !== undefined) {
        if (agentSessionId(direct) === id) return direct.session
        fallbackSession = direct.session
      }
    }
    const list = agents?.list
    if (typeof list === 'function') {
      const entries = list.call(agents)
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          const candidate = asRecord(entry)
          if (candidate?.session === undefined) continue
          if (agentSessionId(candidate) === id) return candidate.session
          if (fallbackSession === undefined && candidate.id === id) fallbackSession = candidate.session
        }
      }
    }
    return fallbackSession
  } catch {
    return undefined
  }
}

/**
 * 当父会话通过 CodingNS 原生审批模式（而非 DSH `permissionPresets`）控制权限时，
 * DSH 自身的 `inheritsParentContext` 无法感知父会话的覆盖值。在新建子会话尚未开始回合前，
 * 将父会话的等效预设同步到子会话的 DSH `permissionPresets`，覆盖 `dsh` 原生子代理和依赖
 * DSH 预设的外部适配器，同时不覆盖已运行过的子会话（防止重启恢复时冲掉用户手动修改）。
 */
export function syncChildDshPermissionPreset(
  dshContext: CodingNsHostServices['dshContext'],
  registry: SessionPermissionRegistry | undefined,
  childSession: unknown,
  parentSessionId: string,
  parentSessionOverride?: unknown,
): boolean {
  const parentId = parentSessionId.trim()
  if (dshContext === undefined || childSession === undefined || childSession === null || parentId === '') return false
  if (hasRecordedTurn(childSession)) return false
  let parentConfig: CodingNsCliSessionConfig | undefined
  if (registry !== undefined) {
    try {
      parentConfig = registry.getSession(parentId)
    } catch {
      parentConfig = undefined
    }
  }
  if (parentConfig === undefined || parentConfig.adapterId === 'dsh') return false
  const hasNativeOverride = parentConfig.nativeApprovalMode !== undefined && parentConfig.nativeApprovalMode !== 'inherit'
  if (!hasNativeOverride && parentConfig.adapterId !== 'antigravity') return false
  const parentPermission = resolveEffectiveSessionPermission(dshContext, registry, parentId, parentSessionOverride)
  const targetPreset = deriveDshPermissionPreset(parentPermission)
  return applyDshPermissionPreset(dshContext, childSession, targetPreset)
}

/** Apply a DSH native permission preset to a session when it differs from the current preset. */
export function applyDshPermissionPreset(
  dshContext: CodingNsHostServices['dshContext'],
  session: unknown,
  targetPreset: CodingNsCliSandboxMode | undefined,
): boolean {
  if (dshContext === undefined || session === undefined || session === null || targetPreset === undefined) return false
  try {
    const presets = asRecord(dshContext.get('permissionPresets'))
    if (typeof presets?.set !== 'function') return false
    if (readPermissionPreset(dshContext, session) === targetPreset) return false
    presets.set(session, targetPreset)
    return true
  } catch {
    return false
  }
}

export function readPermissionPreset(
  dshContext: NonNullable<CodingNsHostServices['dshContext']>,
  session: unknown,
): string | undefined {
  try {
    const service = dshContext.get('permissionPresets') as Record<string, unknown> | undefined
    const current = service?.current
    if (typeof current !== 'function') return undefined
    const preset = current.call(service, session)
    return typeof preset === 'string' && preset.trim() !== '' ? preset.trim() : undefined
  } catch {
    return undefined
  }
}

function readSandboxMode(
  dshContext: NonNullable<CodingNsHostServices['dshContext']>,
  session: unknown,
): CodingNsCliSandboxMode | undefined {
  try {
    const service = dshContext.get('sandboxPolicy') as Record<string, unknown> | undefined
    const resolvePolicy = service?.resolve
    if (typeof resolvePolicy !== 'function') return undefined
    const policy = resolvePolicy.call(service, { session })
    const mode: unknown = asRecord(policy)?.mode
    return isSandboxMode(mode) ? mode : undefined
  } catch {
    return undefined
  }
}

function readApprovalPolicy(
  dshContext: NonNullable<CodingNsHostServices['dshContext']>,
  session: unknown,
): CodingNsCliApprovalPolicy | undefined {
  try {
    const service = dshContext.get('approval') as Record<string, unknown> | undefined
    const overrideOf = service?.overrideOf
    const override = typeof overrideOf === 'function' ? overrideOf.call(service, session) : undefined
    if (isApprovalPolicy(override)) return override
    const configured = asRecord(service?.config)?.policy
    return isApprovalPolicy(configured) ? configured : 'ask'
  } catch {
    return undefined
  }
}

function hasRecordedTurn(session: unknown): boolean {
  const record = asRecord(session)
  const snapshot = record?.snapshotEvents
  if (typeof snapshot !== 'function') return false
  try {
    const events = snapshot.call(session)
    if (!Array.isArray(events)) return false
    return events.some((event) => {
      const type = asRecord(event)?.type
      return type === 'turn/start' || type === 'step/start'
    })
  } catch {
    return false
  }
}

function agentSessionId(agent: Record<string, unknown>): string | undefined {
  const session = asRecord(agent.session)
  const header = asRecord(session?.header)
  const headerId = typeof header?.id === 'string' ? header.id.trim() : ''
  if (headerId !== '') return headerId
  const sessionId = typeof session?.id === 'string' ? session.id.trim() : ''
  return sessionId !== '' ? sessionId : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isSandboxMode(value: unknown): value is CodingNsCliSandboxMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

function isApprovalPolicy(value: unknown): value is CodingNsCliApprovalPolicy {
  return value === 'ask' || value === 'never'
}
