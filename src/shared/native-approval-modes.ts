import type { CodingNsCliPermissionState, CodingNsCliSandboxMode, CodingNsCliSessionConfig, CodingNsNativeApprovalMode } from './contracts/cli-adapter.js'

const CODEX: readonly CodingNsNativeApprovalMode[] = ['manual', 'auto-review', 'read-only', 'full-access-confirm', 'full-access']
const CLAUDE: readonly CodingNsNativeApprovalMode[] = ['full-access-confirm']
const ZCODE: readonly CodingNsNativeApprovalMode[] = ['manual', 'auto-review', 'read-only', 'accept-edits', 'full-access']
const ANTIGRAVITY: readonly CodingNsNativeApprovalMode[] = ['manual', 'accept-edits', 'read-only', 'full-access']

export function nativeApprovalModes(adapterId: string): readonly CodingNsNativeApprovalMode[] {
  return adapterId === 'codex' ? CODEX : adapterId === 'claude-code' ? CLAUDE : adapterId === 'zcode' ? ZCODE : adapterId === 'antigravity' ? ANTIGRAVITY : []
}

export function isNativeApprovalMode(adapterId: string, value: unknown): value is CodingNsNativeApprovalMode {
  const modes = nativeApprovalModes(adapterId)
  return typeof value === 'string' && modes.length > 0 && (value === 'inherit' || modes.includes(value as CodingNsNativeApprovalMode))
}

export function resolveNativeApprovalMode(adapterId: string, value: CodingNsNativeApprovalMode | undefined): CodingNsNativeApprovalMode | undefined {
  const modes = nativeApprovalModes(adapterId)
  if (modes.length === 0) return undefined
  return value !== undefined && modes.includes(value) ? value : 'manual'
}

export function isUnattendedFullAccessPermission(permission: CodingNsCliPermissionState | undefined): boolean {
  return permission?.sandboxMode === 'danger-full-access' && permission.approvalPolicy === 'never'
}

/** Map a parent's resolved effective permission onto a child adapter's native approval mode. */
export function deriveChildNativeApprovalMode(
  childAdapterId: string,
  parentPermission: CodingNsCliPermissionState | undefined,
): CodingNsNativeApprovalMode | undefined {
  const supported = nativeApprovalModes(childAdapterId)
  if (supported.length === 0 || parentPermission === undefined) return undefined
  if (parentPermission.nativeApprovalMode !== undefined && supported.includes(parentPermission.nativeApprovalMode)) {
    return parentPermission.nativeApprovalMode
  }
  if (isUnattendedFullAccessPermission(parentPermission)) {
    return supported.includes('full-access') ? 'full-access' : undefined
  }
  if (parentPermission.sandboxMode === 'danger-full-access' && parentPermission.approvalPolicy === 'ask') {
    if (supported.includes('full-access-confirm')) return 'full-access-confirm'
    return supported.includes('manual') ? 'manual' : undefined
  }
  if (parentPermission.sandboxMode === 'read-only' || parentPermission.nativeApprovalMode === 'read-only') {
    return supported.includes('read-only') ? 'read-only' : undefined
  }
  if (parentPermission.sandboxMode === 'workspace-write' && parentPermission.approvalPolicy === 'never') {
    return supported.includes('accept-edits') ? 'accept-edits' : undefined
  }
  if (parentPermission.sandboxMode === 'workspace-write' && parentPermission.approvalPolicy === 'ask') {
    return supported.includes('manual') ? 'manual' : undefined
  }
  return undefined
}

/** Map a CodingNS effective permission to the matching DSH native permission preset without escalating ask to never. */
export function deriveDshPermissionPreset(
  permission: CodingNsCliPermissionState | undefined,
): CodingNsCliSandboxMode | undefined {
  if (permission === undefined) return undefined
  if (isUnattendedFullAccessPermission(permission)) return 'danger-full-access'
  if (permission.sandboxMode === 'read-only' || permission.nativeApprovalMode === 'read-only') return 'read-only'
  if (permission.sandboxMode === 'workspace-write') return 'workspace-write'
  return undefined
}

export function resolveNativeApprovalPermission(config: CodingNsCliSessionConfig, inherited: CodingNsCliPermissionState | undefined): CodingNsCliPermissionState | undefined {
  // An upgrade or model-only edit is not consent to replace an existing sandbox.
  if (config.adapterId !== 'antigravity' && (config.nativeApprovalMode === undefined || !nativeApprovalModes(config.adapterId).includes(config.nativeApprovalMode))) return inherited
  const requestedMode = config.adapterId === 'antigravity' && config.nativeApprovalMode === undefined && config.origin === 'subagent'
    ? deriveChildNativeApprovalMode('antigravity', inherited)
    : config.nativeApprovalMode
  const mode = resolveNativeApprovalMode(config.adapterId, requestedMode)
  if (mode === undefined) return inherited
  if (config.adapterId === 'antigravity' && mode !== 'full-access') {
    // AGY plan 是执行模式而非操作系统只读沙箱，accept-edits 也仍会审查命令。
    return { approvalPolicy: 'ask', nativeApprovalMode: mode }
  }
  if (mode === 'read-only') return { sandboxMode: 'read-only', approvalPolicy: 'ask', nativeApprovalMode: mode }
  if (mode === 'full-access-confirm') return { sandboxMode: 'danger-full-access', approvalPolicy: 'ask', nativeApprovalMode: mode }
  if (mode === 'full-access') return { sandboxMode: 'danger-full-access', approvalPolicy: 'never', nativeApprovalMode: mode }
  // ZCode 自主模式由原生 guarded 执行风险策略，不宣称存在文件系统沙箱。
  return { ...(config.adapterId === 'codex' ? { sandboxMode: 'workspace-write' as const } : {}), approvalPolicy: 'ask', nativeApprovalMode: mode }
}
