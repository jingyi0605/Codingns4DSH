import type { AggregateHostResult, PeerHostClientRecord, PeerHostDiagnosticSnapshot, PeerHostRoute, PeerHostWebSocketEndpoint } from '../shared/contracts/peer-host.js'
import type {
  CrossHostAgentHostOption,
  CrossHostEndpointId,
  CrossHostLocalHiddenResources,
  CrossHostSessionBinding,
} from '../shared/contracts/cross-host-agent.js'
import type { DshHostStatus } from '../shared/contracts/host-status.js'
import { CODINGNS_RPC_CHANNEL } from '../shared/contracts/transport.js'
import type { CodingNsRpcClient } from './features/types.js'
import { requestPeerHostAggregateRefresh } from './peer-host-aggregate-refresh.js'

export interface PeerHostCreateRequest {
  readonly displayName: string
  readonly route: PeerHostRoute
  readonly color?: string | null
}

export interface PeerHostUpdateRequest {
  readonly peerHostId: string
  readonly displayName?: string
  readonly route?: PeerHostRoute
  readonly color?: string | null
  /**
   * 一次性保存的目标账号密码。
   *
   * 只在本次调用中传输；Host 用它完成握手与登录后加密保存，客户端不留副本。
   * 省略表示保持已有登录态不变。
   */
  readonly username?: string
  readonly password?: string
}

/** 远端 Host 已登记的工作区候选；供"添加工作区"选择器使用，不含会话正文。 */
export interface PeerHostRemoteWorkspaceCandidate {
  readonly workspaceId: string
  readonly displayName: string
  readonly path: string
  readonly sessionCount: number
}

export interface PeerHostCredentialStatus {
  readonly peerHostId: string
  readonly hasSavedCredential: boolean
}

export interface PeerHostLoginRequest {
  readonly peerHostId: string
  readonly username: string
  readonly password: string
}

export interface PeerHostWorkspaceOrder {
  readonly orderedWorkspaceIds: readonly string[]
  readonly persistedWorkspaceIds: readonly string[]
}

export interface PeerHostManagementApi {
  list(signal?: AbortSignal): Promise<readonly PeerHostClientRecord[]>
  create(input: PeerHostCreateRequest): Promise<PeerHostClientRecord>
  update(input: PeerHostUpdateRequest): Promise<PeerHostClientRecord>
  remove(peerHostId: string): Promise<void>
  enable(peerHostId: string): Promise<PeerHostClientRecord>
  disable(peerHostId: string): Promise<PeerHostClientRecord>
  check(peerHostId: string): Promise<PeerHostClientRecord>
  reconnect(peerHostId: string): Promise<PeerHostClientRecord>
  status(peerHostId: string): Promise<DshHostStatus>
  login(input: PeerHostLoginRequest): Promise<{ readonly peerHostId: string; readonly status: string; readonly expiresAt: number | null }>
  logout(peerHostId: string): Promise<{ readonly peerHostId: string; readonly status: string; readonly expiresAt: number | null }>
  credentialStatus(peerHostId: string): Promise<PeerHostCredentialStatus>
  workspaceCandidates(peerHostId: string): Promise<readonly PeerHostRemoteWorkspaceCandidate[]>
  setWorkspaceVisibility(peerHostId: string, workspaceId: string, visible: boolean): Promise<PeerHostClientRecord>
  dismissDisconnectedWorkspace(peerHostId: string, workspaceId: string): Promise<void>
  webSocketEndpoint(): Promise<PeerHostWebSocketEndpoint | null>
  aggregate(signal?: AbortSignal): Promise<readonly AggregateHostResult[]>
  workspaceOrder(signal?: AbortSignal): Promise<PeerHostWorkspaceOrder>
  moveWorkspace(virtualWorkspaceId: string, beforeVirtualWorkspaceId: string | null): Promise<readonly string[]>
  diagnostics(): Promise<readonly PeerHostDiagnosticSnapshot[]>
  listCrossHostBindings(signal?: AbortSignal): Promise<readonly CrossHostSessionBinding[]>
  listCrossHostState?(signal?: AbortSignal): Promise<{
    readonly bindings: readonly CrossHostSessionBinding[]
    readonly localHidden?: CrossHostLocalHiddenResources
    readonly localHostId?: string
  }>
  listAgentHosts(signal?: AbortSignal): Promise<readonly CrossHostAgentHostOption[]>
  createCrossHostSession(input: {
    readonly workspaceHostId: CrossHostEndpointId
    readonly workspaceId: string
    readonly agentHostId: CrossHostEndpointId
    readonly discardBlankSessionId?: string
    readonly existingAgentSessionId?: string
  }): Promise<CrossHostSessionBinding>
  deleteCrossHostBinding(input: { readonly bindingId?: string; readonly uiSessionId?: string }): Promise<{ readonly removed: boolean }>
  /** 新建会话时把执行主机切回工作区所在主机：在工作区上新建普通空白会话，并解除原空白跨 Host 会话的绑定。 */
  createWorkspaceSession(input: {
    readonly workspaceHostId: CrossHostEndpointId
    readonly workspaceId: string
    readonly discardCrossHostUiSessionId?: string
  }): Promise<{ readonly uiSessionId: string }>
}

/** PeerHost 管理 RPC 封装；客户端不接受目标凭据字段。 */
export function createPeerHostManagementApi(rpc: CodingNsRpcClient): PeerHostManagementApi {
  const call = async <T>(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    let result
    try {
      result = await rpc.call(CODINGNS_RPC_CHANNEL, endpoint, payload, signal)
    } catch (error) {
      signal?.throwIfAborted()
      const message = error instanceof Error ? error.message : String(error)
      if (!/HTTP (?:404|405)\b/u.test(message)) throw error
      result = await rpc.call('/api', `codingns/${endpoint}`, payload, signal)
    }
    signal?.throwIfAborted()
    if (!result.ok) throw new Error(result.error.message)
    return result.value as T
  }
  // 增删改、启停和检测会改变 Agent 候选主机；成功后立即刷新聚合，
  // 不等下一轮轮询，避免已移除的主机继续出现在 Agent 下拉里。
  const mutate = <T>(operation: Promise<T>): Promise<T> => operation.then((value) => {
    try { void Promise.resolve(requestPeerHostAggregateRefresh()).catch(() => undefined) } catch { /* 刷新失败不影响本次操作结果 */ }
    return value
  })
  return {
    list: (signal) => call('peerHost/list', {}, signal),
    create: (input) => mutate(call('peerHost/create', input)),
    update: (input) => mutate(call('peerHost/update', input)),
    remove: (peerHostId) => mutate(call('peerHost/remove', { peerHostId })).then(() => undefined),
    enable: (peerHostId) => mutate(call('peerHost/enable', { peerHostId })),
    disable: (peerHostId) => mutate(call('peerHost/disable', { peerHostId })),
    check: (peerHostId) => mutate(call('peerHost/check', { peerHostId })),
    reconnect: (peerHostId) => mutate(call('peerHost/reconnect', { peerHostId })),
    status: (peerHostId) => call('peerHost/status', { peerHostId }),
    login: (input) => call('peerHost/login', input),
    logout: (peerHostId) => call('peerHost/logout', { peerHostId }),
    credentialStatus: (peerHostId) => call('peerHost/credentialStatus', { peerHostId }),
    workspaceCandidates: (peerHostId) => call('peerHost/workspaceCandidates', { peerHostId }),
    setWorkspaceVisibility: (peerHostId, workspaceId, visible) => call('peerHost/setWorkspaceVisibility', { peerHostId, workspaceId, visible }),
    dismissDisconnectedWorkspace: (peerHostId, workspaceId) => call('peerHost/dismissDisconnectedWorkspace', { peerHostId, workspaceId }).then(() => undefined),
    webSocketEndpoint: () => call('peerHost/wsEndpoint', {}),
    aggregate: (signal) => call('peerHost/aggregate', {}, signal),
    workspaceOrder: (signal) => call('peerHost/workspaceOrder', { action: 'get' }, signal),
    moveWorkspace: (virtualWorkspaceId, beforeVirtualWorkspaceId) => call<{ orderedWorkspaceIds: readonly string[] }>('peerHost/workspaceOrder', {
      action: 'move',
      virtualWorkspaceId,
      beforeVirtualWorkspaceId,
    }).then((result) => result.orderedWorkspaceIds),
    diagnostics: () => call('peerHost/diagnostics', {}),
    listCrossHostBindings: (signal) => call<{ readonly bindings: readonly CrossHostSessionBinding[] }>('peerHost/listCrossHostBindings', { includePeers: true }, signal)
      .then((result) => Array.isArray(result?.bindings) ? result.bindings : []),
    listCrossHostState: (signal) => call<{
      readonly bindings?: readonly CrossHostSessionBinding[]
      readonly localHidden?: CrossHostLocalHiddenResources
      readonly localHostId?: string
    }>('peerHost/listCrossHostBindings', { includePeers: true }, signal).then((result) => ({
      bindings: Array.isArray(result?.bindings) ? result.bindings : [],
      ...(result?.localHidden === undefined ? {} : { localHidden: result.localHidden }),
      ...(typeof result?.localHostId === 'string' && result.localHostId.trim() !== '' ? { localHostId: result.localHostId.trim() } : {}),
    })),
    listAgentHosts: (signal) => call<{ readonly hosts: readonly CrossHostAgentHostOption[] }>('peerHost/agentHosts', {}, signal)
      .then((result) => Array.isArray(result?.hosts) ? result.hosts : []),
    createCrossHostSession: (input) => call<{ readonly binding: CrossHostSessionBinding }>('peerHost/createCrossHostSession', input)
      .then((result) => result.binding),
    deleteCrossHostBinding: (input) => call<{ readonly removed: boolean }>('peerHost/deleteCrossHostBinding', input),
    createWorkspaceSession: (input) => call<{ readonly uiSessionId: string }>('peerHost/createWorkspaceSession', input),
  }
}
