import type { NativeAttachment } from '../../shared/attachments.js'

export interface DelegationAuthorizationTarget {
  readonly adapterId: string
  readonly modelId?: string
  readonly roleSlug?: string
  readonly effortId?: string
  readonly serviceTierId?: string
}

export interface DelegationAttachmentContext {
  readonly attachments: readonly NativeAttachment[]
  readonly signal: AbortSignal
}

interface DelegationAuthorization extends DelegationAttachmentContext {
  readonly targets: ReadonlyMap<string, string | undefined>
  readonly roleTargets: ReadonlyMap<string, DelegationAuthorizationTarget>
  readonly orderedTargets: readonly DelegationAuthorizationTarget[]
  release(): void
}

const authorizations = new Map<string, DelegationAuthorization>()
const turnWatchers = new Map<string, Set<AbortController>>()
const authorizationChanged = 'DELEGATE_AUTHORIZATION_CHANGED: the parent turn ended or changed delegation authorization'

export interface DelegationTurnWatcher {
  readonly signal: AbortSignal
  dispose(): void
}

/** Capture the current turn until admission. Clearing this session invalidates every outstanding watcher. */
export function watchDelegationTurn(sessionId: string): DelegationTurnWatcher {
  const id = sessionId.trim()
  const controller = new AbortController()
  const watchers = turnWatchers.get(id) ?? new Set<AbortController>()
  watchers.add(controller)
  turnWatchers.set(id, watchers)
  return {
    signal: controller.signal,
    dispose() {
      watchers.delete(controller)
      if (watchers.size === 0 && turnWatchers.get(id) === watchers) turnWatchers.delete(id)
    },
  }
}

function abortTurnWatchers(id: string, reason?: unknown): void {
  const watchers = turnWatchers.get(id)
  if (watchers === undefined) return
  turnWatchers.delete(id)
  const abortReason = reason ?? new Error(authorizationChanged)
  for (const watcher of watchers) watcher.abort(abortReason)
  watchers.clear()
}

export function getDelegationAuthorizationCounts(): { readonly authorizations: number; readonly watchedSessions: number } {
  return { authorizations: authorizations.size, watchedSessions: turnWatchers.size }
}

/** 记录一次父会话提交中由 carrier 明确授权的目标 Agent。 */
export function setDelegationAuthorization(
  sessionId: string,
  targets: readonly (string | DelegationAuthorizationTarget)[],
  attachments: readonly NativeAttachment[] = [],
  signal?: AbortSignal,
): () => void {
  const id = sessionId.trim()
  if (id === '' || signal?.aborted) return () => {}
  const normalized = new Map<string, string | undefined>()
  const roleTargets = new Map<string, DelegationAuthorizationTarget>()
  const orderedTargets: DelegationAuthorizationTarget[] = []
  for (const target of targets) {
    const adapterId = typeof target === 'string' ? target.trim() : target.adapterId.trim()
    if (adapterId === '') continue
    const modelId = typeof target === 'string' ? undefined : target.modelId?.trim() || undefined
    const roleSlug = typeof target === 'string' ? undefined : target.roleSlug?.trim() || undefined
    const effortId = typeof target === 'string' ? undefined : target.effortId?.trim() || undefined
    const serviceTierId = typeof target === 'string' ? undefined : target.serviceTierId?.trim() || undefined
    if (!normalized.has(adapterId)) normalized.set(adapterId, modelId)
    const entry: DelegationAuthorizationTarget = {
      adapterId,
      ...(modelId === undefined ? {} : { modelId }),
      ...(roleSlug === undefined ? {} : { roleSlug }),
      ...(effortId === undefined ? {} : { effortId }),
      ...(serviceTierId === undefined ? {} : { serviceTierId }),
    }
    if (roleSlug !== undefined && !roleTargets.has(roleSlug)) {
      roleTargets.set(roleSlug, entry)
    }
    if (!orderedTargets.some((item) => item.adapterId === entry.adapterId && item.roleSlug === entry.roleSlug)) {
      orderedTargets.push(entry)
    }
  }
  clearDelegationAuthorization(id)
  if (normalized.size === 0) return () => {}
  const lifetime = new AbortController()
  const release = (): void => {
    if (authorizations.get(id) !== authorization) return
    authorizations.delete(id)
    signal?.removeEventListener('abort', release)
    const reason = signal?.reason ?? new Error(authorizationChanged)
    abortTurnWatchers(id, reason)
    lifetime.abort(reason)
  }
  const authorization = { targets: normalized, roleTargets, orderedTargets, attachments, signal: lifetime.signal, release }
  authorizations.set(id, authorization)
  signal?.addEventListener('abort', release, { once: true })
  return release
}

export function clearDelegationAuthorization(sessionId: string): void {
  const id = sessionId.trim()
  if (id === '') return
  const authorization = authorizations.get(id)
  if (authorization === undefined) abortTurnWatchers(id)
  else authorization.release()
}

export function clearDelegationAuthorizations(): void {
  for (const authorization of authorizations.values()) authorization.release()
  for (const id of turnWatchers.keys()) abortTurnWatchers(id)
}

export function hasDelegationAuthorization(sessionId: string): boolean {
  return authorizations.has(sessionId.trim())
}

export function isDelegationTargetAllowed(sessionId: string, adapterId: string): boolean {
  const targets = authorizations.get(sessionId.trim())?.targets
  return targets === undefined || targets.has(adapterId.trim())
}

/** 读取 carrier 明确授权的模型；旧 v1 或未授权模型时返回 undefined。 */
export function getDelegationModel(sessionId: string, adapterId: string): string | undefined {
  return authorizations.get(sessionId.trim())?.targets.get(adapterId.trim())
}

export function getDelegationEffort(sessionId: string, adapterId: string): string | undefined {
  return authorizations.get(sessionId.trim())?.orderedTargets.find(target =>
    target.adapterId === adapterId.trim() && target.roleSlug === undefined)?.effortId
}

export function getDelegationAttachmentContext(sessionId: string, adapterId: string): DelegationAttachmentContext | undefined {
  const authorization = authorizations.get(sessionId.trim())
  return authorization?.targets.has(adapterId.trim()) && authorization.attachments.length > 0 ? authorization : undefined
}

/**
 * 当本轮只授权了一个委派目标时返回默认目标。
 *
 * Command Code 的内建 `agent` 工具不会携带 CodingNS 的 `agent` 字段；此时如果
 * 直接回退到父会话适配器，就会把“选择 Claude Code”的任务错误地再次创建成
 * Command Code。多个目标时不猜测，仍要求模型显式传入目标。
 */
export function getDelegationRoleTarget(sessionId: string, roleSlug: string): DelegationAuthorizationTarget | undefined {
  return authorizations.get(sessionId.trim())?.roleTargets.get(roleSlug.trim())
}

export function getSingleDelegationTarget(sessionId: string): DelegationAuthorizationTarget | undefined {
  const ordered = authorizations.get(sessionId.trim())?.orderedTargets
  if (ordered === undefined || ordered.length !== 1) return undefined
  return ordered[0]
}
