import type { CodingNsNativeSessionBridge } from '../native-session-bridge.js'
import { createRoleSnapshot, formatRoleInstructions } from '../../shared/contracts/agent-role.js'
import type { AgentRoleService } from '../roles/service.js'
import { dispatchNativeSubagent, isNativeSubagentSession, nativeSubagentEventCursor, nativeSubagentFailureNeedsReview, nativeSubagentFailureReviewFields, nativeSubagentParentSessionId, parentSubagentReport, readNativeSubagentLifecycle, reviewNativeSubagentFailure, sendNativeSubagentMessage, sendNativeSubagentParentMessage, trackNativeSubagentFollowup, waitNativeSubagentLifecycle, type NativeParentAgent } from '../cli-adapters/native-subagent-dispatch.js'
import { delegationFollowupError, getDelegationAttachmentContext, getDelegationTarget, getSingleDelegationTarget, hasDelegationAuthorization, isDelegationTargetAllowed, watchDelegationTurn } from '../cli-adapters/delegation-authorization.js'
import { getNativeSubagents } from '../cli-adapters/native-subagent-holder.js'
import { enqueueTeamSubagentSelection, EXTERNAL_SUBAGENT_IDS, hasNativeSubagentStart, isExternalSubagentId, looksLikeModelId } from '../cli-adapters/native-team-subagent.js'
import { getAdapterRegistry } from '../cli-adapters/registry-holder.js'
import { getSubagentBridge } from './bridge-holder.js'
import type { SubagentBridgeDispatchRequest, SubagentBridgeDispatchResult } from './bridge-server.js'

/** DSH Agent 注册表的最小结构；测试可注入替身。 */
export interface BridgeAgentRegistry {
  readonly get?: ((id: string) => unknown) | undefined
  readonly list?: (() => readonly unknown[]) | undefined
}

export interface SubagentBridgeDispatchDeps {
  readonly agents?: BridgeAgentRegistry | undefined
  readonly nativeSessions?: CodingNsNativeSessionBridge | undefined
  readonly agentRoles?: AgentRoleService | (() => AgentRoleService | undefined) | undefined
}

/**
 * 把一次外部 CLI 的子代理请求落地为 DSH 原生可续子会话。
 *
 * 适配器缺省取当前会话绑定；显式 agent 参数允许子代理换用其他外部 Agent。
 * 创建阶段使用排队守卫，保证并行批次按顺序创建而不是互相拒绝。
 */
export async function dispatchBridgeSubagent(
  request: SubagentBridgeDispatchRequest,
  deps: SubagentBridgeDispatchDeps,
): Promise<SubagentBridgeDispatchResult> {
  const native = getNativeSubagents()
  if (!hasNativeSubagentStart(native)) {
    return bridgeFailure('The native DSH subagent capability is unavailable; the Host does not provide continuable child sessions.')
  }
  if (deps.nativeSessions === undefined) {
    return bridgeFailure('The native DSH session bridge is unavailable.')
  }
  const parentAgent = findAgentBySession(deps.agents, request.sessionId)
  if (parentAgent === undefined) {
    return bridgeFailure(`No DSH Agent was found for session ${request.sessionId}.`)
  }
  // 桥接环境已经用 request.sessionId 绑定了调用方身份；不能改用 Agent 对象的
  // 可变 header/id，否则子 Agent 创建期间的对象复用会把主会话误认成子会话。
  const parentId = request.sessionId.trim()
  if (parentId === '') return bridgeFailure('The subagent bridge is missing the current session id.')
  const action = request.action ?? 'start'
  const ownParentTarget = isNativeSubagentSession(deps.nativeSessions, parentId)
    ? nativeSubagentParentSessionId(deps.nativeSessions, parentId)
    : undefined
  if (action === 'start' && ownParentTarget !== undefined) {
    return bridgeFailure('Nested subagents are not allowed in this session; a child session can only use send to report to its parent.')
  }
  if (action === 'read' || action === 'wait') {
    const childSessionId = request.childSessionId?.trim() ?? ''
    const lifecycle = action === 'read'
      ? readNativeSubagentLifecycle(childSessionId, deps.nativeSessions)
      : await waitNativeSubagentLifecycle(childSessionId, request.timeoutMs, deps.nativeSessions)
    if (lifecycle === undefined || lifecycle.parentSessionId !== parentId) return bridgeFailure(`DELEGATE_CHILD_NOT_FOUND: no child session was found under the parent session: ${childSessionId}`)
    const reviewed = parentSubagentReport(reviewNativeSubagentFailure(childSessionId) ?? lifecycle)
    return { ok: reviewed.status === 'completed', completed: reviewed.completed, status: reviewed.status, text: reviewed.text ?? 'The subagent has not produced a text result yet.', childSessionId: reviewed.childSessionId, ...(reviewed.error === undefined ? {} : { error: reviewed.error }), ...nativeSubagentFailureReviewFields(reviewed) }
  }
  if (action === 'send') {
    const requestedTargetId = request.childSessionId?.trim() ?? ''
    const parentTarget = ownParentTarget
    const message = (request.message ?? request.prompt).trim()
    // 外部 CLI 子会话也可以把完整报告回传给自己的父会话。目标缺省时，或
    // 显式传入登记的 parentSessionId 时，走受控的父消息注入，不把父会话当成 child 查找。
    if (parentTarget !== undefined && (requestedTargetId === '' || requestedTargetId === parentTarget)) {
      const sent = sendNativeSubagentParentMessage(deps.nativeSessions, parentId, message)
      return sent.ok
        ? { ok: true, completed: false, status: 'running', text: 'The subagent report was sent to the parent session.', parentSessionId: sent.parentSessionId ?? parentTarget }
        : bridgeFailure(sent.error ?? 'Failed to send the report to the parent session.')
    }
    const childSessionId = requestedTargetId
    const lifecycle = readNativeSubagentLifecycle(childSessionId, deps.nativeSessions)
    if (lifecycle === undefined || lifecycle.parentSessionId !== parentId) return bridgeFailure(`DELEGATE_CHILD_NOT_FOUND: no child session was found under the parent session: ${childSessionId}`)
    const assignmentError = delegationFollowupError(parentId, childSessionId, request.assignmentId)
    if (assignmentError) return bridgeFailure(assignmentError)
    const reviewed = reviewNativeSubagentFailure(childSessionId) ?? lifecycle
    const cursor = nativeSubagentEventCursor(deps.nativeSessions, childSessionId)
    const sent = await sendNativeSubagentMessage(native, { parentAgent, parentId, childSessionId, message })
    if (!sent.ok) return { ok: false, completed: false, status: 'failed', text: sent.error ?? 'Failed to send the message to the subagent.', childSessionId, error: sent.error ?? 'Failed to send the message to the subagent.', ...nativeSubagentFailureReviewFields(reviewed) }
    trackNativeSubagentFollowup(deps.nativeSessions, childSessionId, cursor, sent.messageId)
    return { ok: true, completed: false, status: 'running', text: 'The follow-up message was sent to the subagent.', childSessionId, ...(sent.messageId === undefined ? {} : { messageId: sent.messageId }) }
  }
  const hasTurnAuthorization = hasDelegationAuthorization(parentId)
  const sessionAdapterId = resolveSessionAdapter(request.sessionId)
  const sessionDelegatedTargets = !hasTurnAuthorization
    ? (getAdapterRegistry()?.getDelegatedTargets?.(parentId) ?? [])
    : []
  const enforceSessionTargets = !hasTurnAuthorization && sessionAdapterId === 'antigravity' && sessionDelegatedTargets.length > 0
  const authorizedTarget = hasTurnAuthorization
    ? getSingleDelegationTarget(parentId, request.assignmentId)
    : sessionDelegatedTargets.length === 1
      ? sessionDelegatedTargets[0]
      : undefined
  const requestedRoleSlug = request.role?.trim() || (request.agent?.trim() ? undefined : authorizedTarget?.roleSlug)
  const resolveAgentRoles = () => (typeof deps.agentRoles === 'function' ? deps.agentRoles() : deps.agentRoles)
  const agentRoles = resolveAgentRoles()
  const fetchedRole = requestedRoleSlug === undefined
    ? undefined
    : (agentRoles?.getCached(requestedRoleSlug) ?? await agentRoles?.get(requestedRoleSlug) ?? undefined)
  const resolvedRole = resolveAgentRoles() === undefined ? undefined : fetchedRole
  if (requestedRoleSlug !== undefined && resolvedRole === undefined) {
    return bridgeFailure(`ROLE_NOT_FOUND: custom role "${requestedRoleSlug}" was not found.`)
  }
  const roleSnapshot = resolvedRole === undefined ? undefined : createRoleSnapshot(resolvedRole)
  const requestedAgent = request.agent?.trim() ?? ''
  const fallbackAdapterId = (resolvedRole?.adapterId ?? authorizedTarget?.adapterId ?? sessionAdapterId ?? '').trim()
  const adapterId = isExternalSubagentId(requestedAgent) ? requestedAgent : fallbackAdapterId
  let inferredModelId: string | undefined
  if (requestedAgent !== '' && !isExternalSubagentId(requestedAgent)) {
    if (!looksLikeModelId(requestedAgent) || request.model?.trim()) {
      return bridgeFailure(`Invalid agent "${requestedAgent}". agent must be an adapter ID (${EXTERNAL_SUBAGENT_IDS.join(', ')}); put model IDs in model.`)
    }
    inferredModelId = requestedAgent
  }
  if (!isExternalSubagentId(adapterId)) {
    return bridgeFailure(`No supported adapter could be inferred for model "${requestedAgent || request.model || '(unspecified)'}". Pass agent as one of ${EXTERNAL_SUBAGENT_IDS.join(', ')}.`)
  }
  const turnWatcher = watchDelegationTurn(parentId)
  try {
    const registry = getAdapterRegistry()
    if (registry !== undefined) {
      // dsh 是 DSH 自带的内置 Agent，不在外部 CLI Registry 中登记驱动。
      const adapter = adapterId === 'dsh'
        ? { installed: true, enabled: true }
        : (await registry.catalogForUse([adapterId])).find((item) => item.id === adapterId)
      if (adapter === undefined || !adapter.installed || !adapter.enabled) {
        return bridgeFailure(`${adapterId} is not installed or enabled.`)
      }
    }
    if (turnWatcher.signal.aborted
      || !isDelegationTargetAllowed(parentId, adapterId)
      || (enforceSessionTargets && !sessionDelegatedTargets.some((target) => target.adapterId === adapterId))) {
      return bridgeFailure(`DELEGATE_TARGET_NOT_ALLOWED: this conversation is not authorized to use ${adapterId}`)
    }
    const dependencyStates = (request.dependsOn ?? []).map((id) => readNativeSubagentLifecycle(id, deps.nativeSessions))
    if (dependencyStates.some((state) => state === undefined || state.parentSessionId !== parentId || state.status !== 'completed')) {
      const failedDependency = dependencyStates.find((state) => state !== undefined && nativeSubagentFailureNeedsReview(state))
      return bridgeFailure(failedDependency === undefined
        ? 'DELEGATE_DEPENDENCY_NOT_READY: a prerequisite child session is not completed; call wait/read first.'
        : 'DELEGATE_DEPENDENCY_FAILED_REVIEW_REQUIRED: a prerequisite subagent failed; call read/wait to inspect it before recreating or taking it over.')
    }
    const rememberedTarget = sessionDelegatedTargets.find((target) => (
      target.adapterId === adapterId && target.roleSlug === requestedRoleSlug
    ))
    const sameRoleAdapter = resolvedRole !== undefined && resolvedRole.adapterId === adapterId
    const explicitModelId = request.model?.trim() || inferredModelId
    const target = getDelegationTarget(parentId, adapterId, requestedRoleSlug)
    const roleModelId = sameRoleAdapter ? resolvedRole.modelId : undefined
    const roleServiceTierId = target?.serviceTierId ?? (sameRoleAdapter ? resolvedRole.serviceTierId : undefined)
    const modelId = target?.modelId
      ?? (enforceSessionTargets
        ? (rememberedTarget?.modelId ?? explicitModelId ?? roleModelId)
        : (explicitModelId ?? roleModelId ?? rememberedTarget?.modelId))
    const effortId = target?.effortId ?? (sameRoleAdapter ? resolvedRole.effortId : undefined)
      ?? (rememberedTarget?.modelId === modelId ? rememberedTarget?.effortId : undefined)
    const delegation = getDelegationAttachmentContext(parentId, adapterId)
    const effectivePrompt = adapterId === 'dsh' && resolvedRole !== undefined && resolvedRole.instructions.trim() !== ''
      ? `${formatRoleInstructions(resolvedRole)}\n\n${request.prompt}`
      : request.prompt
    const result = await dispatchNativeSubagent(native, deps.nativeSessions, {
      adapterId,
      assignmentId: request.assignmentId,
      roleSlug: requestedRoleSlug,
      prompt: effectivePrompt,
      parentAgent,
      parentId,
      turnWatcher,
      delegation,
      modelId,
      effortId,
      // 外部 CLI 的桥接调用由调用方决定是否后台运行。MCP/Command Code 入口
      // 会显式传 true，避免工具调用被迫等待子会话首轮完成；保留缺省同步语义
      // 兼容 Host 内部直接调用 dispatchBridgeSubagent 的旧消费者。
      background: request.runInBackground === true,
      select: (action) => enqueueTeamSubagentSelection(parentId, adapterId, modelId, action, {
        ...(effortId === undefined ? {} : { effortId }),
        ...(roleServiceTierId === undefined ? {} : { serviceTierId: roleServiceTierId }),
        ...(resolvedRole === undefined ? {} : { roleSlug: resolvedRole.slug }),
        ...(roleSnapshot === undefined ? {} : { roleSnapshot }),
      }),
    })
    if (result.ok && adapterId === 'dsh' && resolvedRole !== undefined && result.childSessionId) {
      getAdapterRegistry()?.setSession(result.childSessionId, {
        adapterId: 'dsh',
        parentSessionId: parentId,
        origin: 'subagent',
        ...(sameRoleAdapter && resolvedRole.providerId ? { providerId: resolvedRole.providerId } : {}),
        ...(modelId ? { modelId } : {}),
        ...(effortId ? { effortId } : {}),
        roleSlug: resolvedRole.slug,
        ...(roleSnapshot === undefined ? {} : { roleSnapshot }),
        roleInstructionsDelivered: true,
      }, { rememberPreference: false, inheritSelection: false })
    }
    // 成功的转投必须登记重定向：CLI 侧收到的是 `tool_hook_blocked`，驱动只有命中
    // 这条记录才会把它投影成桥接返回的运行/完成态。不登记时成功派发也会显示为失败。
    if (result.ok && request.toolCallId !== undefined && request.toolCallId !== '') {
      try {
        getSubagentBridge()?.recordRedirect(request.sessionId, request.toolCallId, {
          childSessionId: result.childSessionId,
          ok: true,
          completed: result.completed,
          status: result.status,
          toolCalls: result.toolCalls,
        })
      } catch { /* 桥接句柄缺失只影响工具态显示，不能改变派发结果 */ }
    }
    const lifecycle = readNativeSubagentLifecycle(result.childSessionId)
    return {
      ok: result.ok,
      completed: result.completed,
      status: result.status,
      text: result.text,
      childSessionId: result.childSessionId,
      toolCalls: result.toolCalls,
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(lifecycle === undefined ? {} : nativeSubagentFailureReviewFields(lifecycle)),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return bridgeFailure(message || 'Subagent dispatch failed without a specific error.')
  } finally {
    turnWatcher.dispose()
  }
}

function bridgeFailure(error: string): SubagentBridgeDispatchResult {
  const message = error.trim() || 'Subagent dispatch failed without a specific error.'
  return { ok: false, completed: false, status: 'failed', text: message, error: message }
}

function resolveSessionAdapter(sessionId: string): string | undefined {
  try {
    return getAdapterRegistry()?.getSession(sessionId).adapterId
  } catch {
    return undefined
  }
}

function findAgentBySession(agents: BridgeAgentRegistry | undefined, sessionId: string): NativeParentAgent | undefined {
  if (agents === undefined) return undefined
  let fallbackAgent: NativeParentAgent | undefined
  if (sessionId !== '' && typeof agents.get === 'function') {
    const direct = agents.get(sessionId)
    if (direct !== undefined) {
      const candidate = direct as NativeParentAgent
      if (agentSessionId(candidate) === sessionId) return candidate
      if (fallbackAgent === undefined && candidate.id !== undefined) fallbackAgent = candidate
    }
  }
  for (const value of agents.list?.() ?? []) {
    const candidate = value as NativeParentAgent
    if (agentSessionId(candidate) === sessionId) return candidate
    if (fallbackAgent === undefined && candidate.id === sessionId) fallbackAgent = candidate
  }
  return fallbackAgent
}

function agentSessionId(agent: NativeParentAgent): string | undefined {
  const session = readUnknown(agent, 'session')
  const header = readUnknown(session, 'header')
  const headerId = readUnknown(header, 'id')
  if (typeof headerId === 'string' && headerId.trim() !== '') return headerId.trim()
  const sessionId = readUnknown(session, 'id')
  return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : undefined
}

function readUnknown(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}
