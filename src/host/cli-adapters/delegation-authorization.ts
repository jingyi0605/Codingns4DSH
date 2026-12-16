import type { NativeAttachment } from '../../shared/attachments.js'
import { delegationAssignmentLines, type DelegationAssignmentTarget } from '../../shared/delegation-instruction.js'

export interface DelegationAuthorizationTarget extends DelegationAssignmentTarget {
  readonly modelId?: string
  readonly effortId?: string
  readonly serviceTierId?: string
}

export interface DelegationAttachmentContext {
  readonly attachments: readonly NativeAttachment[]
  readonly signal: AbortSignal
}

interface DelegationAuthorization extends DelegationAttachmentContext {
  readonly targets: ReadonlySet<string>
  readonly orderedTargets: readonly DelegationAuthorizationTarget[]
  readonly childAssignments: Map<string, string>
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
  const normalized = new Set<string>()
  const orderedTargets: DelegationAuthorizationTarget[] = []
  for (const target of targets) {
    const adapterId = typeof target === 'string' ? target.trim() : target.adapterId.trim()
    if (adapterId === '') continue
    const modelId = typeof target === 'string' ? undefined : target.modelId?.trim() || undefined
    const roleSlug = typeof target === 'string' ? undefined : target.roleSlug?.trim() || undefined
    const effortId = typeof target === 'string' ? undefined : target.effortId?.trim() || undefined
    const serviceTierId = typeof target === 'string' ? undefined : target.serviceTierId?.trim() || undefined
    normalized.add(adapterId)
    const entry: DelegationAuthorizationTarget = {
      adapterId,
      ...(typeof target !== 'string' && target.assignmentIds?.length ? { assignmentIds: [...target.assignmentIds] } : {}),
      ...(modelId === undefined ? {} : { modelId }),
      ...(roleSlug === undefined ? {} : { roleSlug }),
      ...(effortId === undefined ? {} : { effortId }),
      ...(serviceTierId === undefined ? {} : { serviceTierId }),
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
  const authorization = { targets: normalized, orderedTargets, childAssignments: new Map<string, string>(), attachments, signal: lifetime.signal, release }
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

/** Keep the model and effort together when several roles use the same adapter. */
export function getDelegationTarget(sessionId: string, adapterId: string, roleSlug?: string): DelegationAuthorizationTarget | undefined {
  return authorizations.get(sessionId.trim())?.orderedTargets.find(target =>
    target.adapterId === adapterId.trim() && target.roleSlug === roleSlug)
}

/** Keep the handoff tied to real child completion, independent of start order. */
export function delegationHandoff(
  sessionId: string,
  selection: { assignmentId: string } | { childId: string },
  isCompleted: (childId: string) => boolean,
): string | undefined {
  const turn = authorizations.get(sessionId.trim())
  if (!turn?.childAssignments.size) return undefined
  const id = 'childId' in selection ? turn.childAssignments.get(selection.childId) : selection.assignmentId.trim()
  if (!id) return undefined
  const children = [...turn.childAssignments].filter(([, assignment]) => assignment === id)
  if (!children.length || !children.every(([child]) => isCompleted(child))) return undefined
  const remaining = delegationAssignmentLines(turn.orderedTargets, new Set(turn.childAssignments.values()))
  if (!remaining.length) return undefined
  const childId = children[children.length - 1]![0]
  return `Children for ${id} completed. Still unstarted: ${remaining.join(', ')}. Use those assignments for their work. For follow-up within ${id}, use action=send assignment_id="${id}" child_session_id="${childId}".`
}

/** Capture this turn before awaiting creation so a late child cannot bind to the next turn. */
export function authorizeDelegationStart(sessionId: string, adapterId: string, roleSlug?: string, assignmentId?: string): ((childId: string) => void) | undefined {
  const turn = authorizations.get(sessionId.trim())
  const id = assignmentId?.trim()
  if (!id && !turn?.orderedTargets.some(target => target.assignmentIds?.length)) return undefined
  if (turn && id && getDelegationTarget(sessionId, adapterId, roleSlug)?.assignmentIds?.includes(id)) {
    return childId => { turn.childAssignments.set(childId, id) }
  }
  const choices = delegationAssignmentLines(turn?.orderedTargets ?? [])
  throw new Error(choices.length
    ? `DELEGATE_ASSIGNMENT_MISMATCH: No child started. Retry with the assignment_id and exact target for this work: ${choices.join(', ')}.`
    : 'DELEGATE_ASSIGNMENT_EXPIRED: No child started. This assignment_id is not active in the current turn.')
}

export function delegationFollowupError(sessionId: string, childId: string, assignmentId?: string): string | undefined {
  const turn = authorizations.get(sessionId.trim())
  const id = assignmentId?.trim()
  if (!id && !turn?.orderedTargets.some(target => target.assignmentIds?.length)) return undefined
  if (id && turn?.childAssignments.get(childId) === id) return undefined
  return 'DELEGATE_ASSIGNMENT_MISMATCH: Send requires the assignment_id and child session from the same assignment in this turn.'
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
export function getSingleDelegationTarget(sessionId: string, assignmentId?: string): DelegationAuthorizationTarget | undefined {
  const ordered = authorizations.get(sessionId.trim())?.orderedTargets
  if (assignmentId) return ordered?.find(target => target.assignmentIds?.includes(assignmentId.trim()))
  if (ordered === undefined || ordered.length !== 1) return undefined
  return ordered[0]
}
