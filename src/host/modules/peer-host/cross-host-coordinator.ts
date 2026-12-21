import { randomUUID } from 'node:crypto'
import {
  CROSS_HOST_CAPABILITY_ID,
  CROSS_HOST_ERROR_CODES,
  isPeerWorkspaceToolName,
  type CrossHostAgentHostOption,
  type CrossHostEndpointId,
  type CrossHostLocalHiddenResources,
  type CrossHostRelayMode,
  type CrossHostSessionBinding,
  type CrossHostWorkspacePlatform,
  type PeerWorkspaceToolName,
  type PeerWorkspaceToolRelayCall,
  type PeerWorkspaceToolResult,
} from '../../../shared/contracts/cross-host-agent.js'
import { createVirtualSessionId, type HostScope, type PeerHostRecord } from '../../../shared/contracts/peer-host.js'
import { CodingNsRpcError } from '../../rpc-table.js'
import type { PeerHostHttpProxyService } from './host-api-proxy-service.js'
import type { DshNativeDispatch } from './peer-host-native-dispatch.js'
import { readNativeRpcEnvelope } from './peer-host-native-transport.js'
import type { PeerHostStore } from './peer-host-store.js'
import type { CrossHostBindingStore } from './cross-host-binding-store.js'
import type { CrossHostAgentRuntime } from './cross-host-agent-runtime.js'
import type { WorkspaceAnchorStore, EnsureWorkspaceAnchorResult } from './workspace-anchor-store.js'
import type { PeerWorkspaceToolExecutor } from './peer-workspace-tool-executor.js'
import { HubToolRelayManager } from './hub-tool-relay-manager.js'

export interface CrossHostCoordinatorOptions {
  readonly localHostId: string
  readonly localDshVersion?: string
  readonly localHostLabel?: string
  readonly store: PeerHostStore
  readonly httpProxy: Pick<PeerHostHttpProxyService, 'request'>
  readonly bindingStore: CrossHostBindingStore
  readonly anchorStore: WorkspaceAnchorStore
  readonly agentRuntime: CrossHostAgentRuntime
  readonly toolExecutor: PeerWorkspaceToolExecutor
  readonly resolveLocalWorkspaceRoot: (workspaceId: string) => string | null | undefined
  readonly readLocalAdapterMap?: (signal?: AbortSignal) => Promise<unknown>
  readonly dshNativeDispatch?: DshNativeDispatch
  readonly now?: () => number
  readonly relayPullWaitMs?: number
  readonly relayBackoffDelaysMs?: readonly number[]
}

/**
 * Orchestrates N-to-M Cross-Host Agent Invocation across Hub, Workspace Host W, and Agent Host A.
 */
export class CrossHostCoordinator {
  readonly relayManager: HubToolRelayManager
  private readonly now: () => number

  constructor(private readonly options: CrossHostCoordinatorOptions) {
    this.now = options.now ?? Date.now

    // Wire `hub-direct` local agent execution directly to Workspace Host W.
    this.options.agentRuntime.setDirectExecutor(async (meta, toolName, args, signal) => {
      const binding = await this.options.bindingStore.getByBindingId(meta.bindingId)
      if (binding === null) {
        return {
          ok: false,
          errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
          message: 'Cross-host session binding no longer exists.',
        }
      }
      return this.executeOnWorkspaceHost(binding, toolName, args, signal)
    })

    this.relayManager = new HubToolRelayManager({
      bindingStore: options.bindingStore,
      pullFromAgentHost: (agentHostId, bindingIds, waitMs, signal) =>
        this.callPeerHostRpc<readonly PeerWorkspaceToolRelayCall[]>(
          agentHostId,
          'peerHost/toolRelayPull',
          { bindingIds, waitMs },
          signal,
        ).then((res) => {
          const calls = asRecord(res)?.calls
          return Array.isArray(calls) ? calls as readonly PeerWorkspaceToolRelayCall[] : []
        }),
      replyToAgentHost: async (agentHostId, callId, bindingId, result, signal) => {
        await this.callPeerHostRpc(
          agentHostId,
          'peerHost/toolRelayReply',
          { callId, bindingId, result },
          signal,
        )
      },
      executeOnWorkspaceHost: (binding, toolName, args, signal) =>
        this.executeOnWorkspaceHost(binding, toolName, args, signal),
      ...(options.relayPullWaitMs === undefined ? {} : { pullWaitMs: options.relayPullWaitMs }),
      ...(options.relayBackoffDelaysMs === undefined ? {} : { backoffDelaysMs: options.relayBackoffDelaysMs }),
    })
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.options.bindingStore.load(),
      this.options.anchorStore.load(),
      this.options.agentRuntime.load(),
    ])
    this.relayManager.reconcile()
  }

  dispose(): void {
    this.relayManager.dispose()
    this.options.agentRuntime.setDirectExecutor(undefined)
    this.options.agentRuntime.dispose()
  }

  async listBindings(signal?: AbortSignal, includePeerHosts = false): Promise<readonly CrossHostSessionBinding[]> {
    const bindings = await this.options.bindingStore.list()
    const localMetadata = includePeerHosts || bindings.some((binding) => binding.agentHostId === 'local')
      ? await this.fetchLocalSessionMetadata(signal)
      : new Map<string, RemoteSessionMetadata>()
    const hydrated = await this.hydrateBindings(bindings, signal, localMetadata)
    if (!includePeerHosts) return hydrated

    const peers = (await this.options.store.list())
      .filter((peer) => peer.status !== 'disabled' && peer.status !== 'identity_changed')
    await Promise.all([
      this.options.agentRuntime.load(),
      this.options.anchorStore.load(),
    ])
    const knownPeerHostIds = new Set(peers.map((peer) => peer.id))
    const localAgentSessionIds = new Set<string>([
      ...localMetadata.keys(),
      ...this.options.agentRuntime.listSessions().map((meta) => meta.sessionId),
    ])
    const localAnchorSessionIds = new Set<string>(this.options.anchorStore.listAnchorSessionIds())
    const isLocalWorkspace = (workspaceId: string): boolean => {
      const root = this.options.resolveLocalWorkspaceRoot(workspaceId)
      return typeof root === 'string' && root.trim() !== ''
    }
    const remoteBindings = await Promise.all(peers.map(async (peer) => {
      try {
        const timeout = AbortSignal.timeout(2_500)
        const peerSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
        const response = await this.callPeerHostRpc<{ readonly bindings?: readonly unknown[] }>(
          peer.id,
          'peerHost/listCrossHostBindings',
          { includePeers: false },
          peerSignal,
        )
        if (!Array.isArray(response?.bindings)) return []
        return response.bindings.flatMap((raw) => {
          const binding = readCrossHostBinding(raw)
          if (binding === null) return []
          const normalized = normalizePeerBinding(binding, peer.id, this.options.localHostId, {
            knownPeerHostIds,
            localAgentSessionIds,
            localAnchorSessionIds,
            isLocalWorkspace,
          })
          const agentRoutable = normalized.agentHostId === 'local' || knownPeerHostIds.has(normalized.agentHostId)
          const workspaceRoutable = normalized.workspaceHostId === 'local' || knownPeerHostIds.has(normalized.workspaceHostId)
          if (!agentRoutable || !workspaceRoutable) return []
          return [normalized.agentHostId === 'local' ? applySessionMetadata(normalized, localMetadata.get(normalized.agentSessionId)) : normalized]
        })
      } catch {
        // The local bindings remain useful when a peer is temporarily unavailable.
        return []
      }
    }))
    const merged = [...hydrated, ...remoteBindings.flat()]
    const seen = new Set<string>()
    return merged.filter((binding) => {
      const key = `${binding.bindingId}\0${binding.uiSessionId}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  private async hydrateBindings(
    bindings: readonly CrossHostSessionBinding[],
    signal?: AbortSignal,
    localMetadataOverride?: Map<string, RemoteSessionMetadata>,
  ): Promise<readonly CrossHostSessionBinding[]> {
    if (bindings.length === 0) return bindings
    const remoteAgentHosts = [...new Set(bindings.filter((b) => b.agentHostId !== 'local').map((b) => b.agentHostId))]

    const metadataByHost = new Map<string, Map<string, RemoteSessionMetadata>>()
    await Promise.all(remoteAgentHosts.map(async (agentHostId) => {
      const meta = await this.fetchRemoteSessionMetadata(agentHostId, signal)
      if (meta.size > 0) metadataByHost.set(agentHostId, meta)
    }))
    const localMetadata = localMetadataOverride
      ?? (bindings.some((binding) => binding.agentHostId === 'local')
        ? await this.fetchLocalSessionMetadata(signal)
        : new Map<string, RemoteSessionMetadata>())
    if (metadataByHost.size === 0 && localMetadata.size === 0) return bindings

    return bindings.map((binding) => {
      const live = binding.agentHostId === 'local'
        ? localMetadata.get(binding.agentSessionId)
        : metadataByHost.get(binding.agentHostId)?.get(binding.agentSessionId)
      return applySessionMetadata(binding, live)
    })
  }

  private async fetchLocalSessionMetadata(signal?: AbortSignal): Promise<Map<string, RemoteSessionMetadata>> {
    if (this.options.dshNativeDispatch === undefined && this.options.readLocalAdapterMap === undefined) return new Map()
    try {
      // `session/list` does not consistently include the adapter selected for a
      // session.  The persisted CLI adapter index is authoritative for this
      // relationship, just as it is when the same Host is queried remotely.
      // Read both snapshots together so local-agent bindings keep their AGY (or
      // other external Agent) identity when projected by a peer Host.
      const [value, adapterValue] = await Promise.all([
        this.options.dshNativeDispatch === undefined
          ? Promise.resolve(undefined)
          : this.options.dshNativeDispatch.rpc('session/list', { args: { _request: {} } }, signal).catch(() => undefined),
        this.options.readLocalAdapterMap !== undefined
          ? this.options.readLocalAdapterMap(signal).catch(() => undefined)
          : this.options.dshNativeDispatch === undefined
            ? Promise.resolve(undefined)
            : this.options.dshNativeDispatch.rpc('cli/session/adapter-map', {}, signal).catch(() => undefined),
      ])
      const items = asRecord(value)?.items
      return readSessionMetadata(items, readAdapterMap(adapterValue))
    } catch {
      return new Map()
    }
  }

  /**
   * Return locally hosted cross-host helper resources (hub-relay agent sessions,
   * workspace anchor sessions, and legacy scratch workspaces) so this Host's own UI
   * keeps them hidden from its sidebar.
   */
  async listLocalHiddenResources(): Promise<CrossHostLocalHiddenResources> {
    await Promise.all([
      this.options.agentRuntime.load(),
      this.options.anchorStore.load(),
    ])
    const sessionIds = new Set<string>(this.options.anchorStore.listAnchorSessionIds())
    const workspaceIds = new Set<string>()
    const workspacePaths = new Set<string>()
    for (const meta of this.options.agentRuntime.listSessions()) {
      if (meta.relayMode === 'hub-relay') sessionIds.add(meta.sessionId)
      if (meta.scratchWorkspaceId.trim() !== '') workspaceIds.add(meta.scratchWorkspaceId.trim())
      if (meta.scratchCwd.trim() !== '') workspacePaths.add(meta.scratchCwd.trim())
    }
    return {
      sessionIds: [...sessionIds],
      workspaceIds: [...workspaceIds],
      workspacePaths: [...workspacePaths],
    }
  }

  async listAgentHosts(): Promise<readonly CrossHostAgentHostOption[]> {
    const records = await this.options.store.list()
    const localOption: CrossHostAgentHostOption = {
      hostId: 'local',
      displayName: this.options.localHostLabel ?? 'Local Host',
      color: null,
      status: 'ready',
      supportsCrossHost: true,
      ...(this.options.localDshVersion === undefined ? {} : { dshVersion: this.options.localDshVersion }),
    }
    const peerOptions: CrossHostAgentHostOption[] = records
      .filter((record) => record.status !== 'disabled')
      .map((record) => ({
        hostId: record.id,
        displayName: record.displayName,
        color: record.color ?? null,
        status: record.status,
        supportsCrossHost: supportsCrossHostCapability(record),
        dshVersion: record.dshVersion,
      }))
    return [localOption, ...peerOptions]
  }

  async createCrossHostSession(input: {
    readonly workspaceHostId: CrossHostEndpointId
    readonly workspaceId: string
    readonly agentHostId: CrossHostEndpointId
    readonly discardBlankSessionId?: string
    readonly existingAgentSessionId?: string
    readonly signal?: AbortSignal
  }): Promise<CrossHostSessionBinding> {
    const workspaceHostId = normalizeHostId(input.workspaceHostId)
    const agentHostId = normalizeHostId(input.agentHostId)
    const workspaceId = input.workspaceId.trim()
    if (workspaceId === '') throw new CodingNsRpcError('CODINGNS_RPC_INVALID', 'workspaceId cannot be empty')
    if (workspaceHostId === agentHostId) {
      throw new CodingNsRpcError('CODINGNS_RPC_INVALID', 'Cross-host session requires agentHostId to differ from workspaceHostId')
    }

    const workspaceHostRecord = workspaceHostId === 'local' ? null : await this.requireCrossHostPeer(workspaceHostId)
    if (agentHostId !== 'local') await this.requireCrossHostPeer(agentHostId)

    // 1. Ensure anchor session and authoritative workspace metadata on Workspace Host W.
    const anchor = workspaceHostId === 'local'
      ? await this.handleEnsureWorkspaceAnchor({ workspaceId, ...(input.signal === undefined ? {} : { signal: input.signal }) })
      : await this.callPeerHostRpc<EnsureWorkspaceAnchorResult>(
          workspaceHostId,
          'peerHost/ensureWorkspaceAnchor',
          { workspaceId },
          input.signal,
        )

    const bindingId = randomUUID()
    const workspaceHostLabel = workspaceHostRecord?.displayName ?? this.options.localHostLabel ?? 'Local Host'
    const relayMode: CrossHostRelayMode = agentHostId === 'local' ? 'hub-direct' : 'hub-relay'

    // 2. Register isolated cross-host session on Agent Host A.
    const registered = agentHostId === 'local'
      ? await this.handleRegisterCrossHostSession({
          bindingId,
          workspaceHostId,
          workspaceHostLabel,
          workspaceId: anchor.workspaceId,
          workspacePath: anchor.workspacePath,
          workspacePlatform: anchor.platform,
          relayMode,
          ...(input.existingAgentSessionId === undefined ? {} : { existingSessionId: input.existingAgentSessionId }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      : await this.callPeerHostRpc<{
          readonly agentSessionId: string
          readonly scratchWorkspaceId: string
          readonly scratchCwd: string
        }>(
          agentHostId,
          'peerHost/registerCrossHostSession',
          {
            bindingId,
            workspaceHostId,
            workspaceHostLabel,
            workspaceId: anchor.workspaceId,
            workspacePath: anchor.workspacePath,
            workspacePlatform: anchor.platform,
            relayMode,
            ...(input.existingAgentSessionId === undefined ? {} : { existingSessionId: input.existingAgentSessionId }),
          },
          input.signal,
        )

    const uiSessionId = agentHostId === 'local'
      ? registered.agentSessionId
      : createVirtualSessionId(agentHostId, registered.agentSessionId)

    const now = this.now()
    const binding: CrossHostSessionBinding = {
      bindingId,
      agentHostId,
      agentSessionId: registered.agentSessionId,
      agentScratchWorkspaceId: registered.scratchWorkspaceId,
      agentScratchCwd: registered.scratchCwd,
      uiSessionId,
      workspaceHostId,
      workspaceId: anchor.workspaceId,
      workspacePath: anchor.workspacePath,
      workspacePlatform: anchor.platform,
      workspaceAnchorSessionId: anchor.workspaceAnchorSessionId,
      createdAt: now,
      updatedAt: now,
    }
    await this.options.bindingStore.put(binding)

    // 丢弃切换前的空白会话只是收尾清理，失败也不影响新会话；不让用户等它完成。
    // 不传请求的 signal：响应返回后请求就结束了，清理不能跟着被取消。
    if (input.discardBlankSessionId !== undefined && input.discardBlankSessionId.trim() !== '') {
      void this.discardBlankSessionBestEffort(workspaceHostId, anchor.workspaceId, input.discardBlankSessionId.trim())
    }

    return binding
  }

  /**
   * 在工作区所在主机上新建一个普通空白会话（Agent 就在工作区主机上运行，不是跨 Host 会话）。
   *
   * 新建会话时用户把执行主机从 Peerhost 滑回工作区主机，走的就是这里：跨 Host 会话不允许
   * Agent 与工作区在同一台主机，只能换成普通会话。原来的空白跨 Host 会话一并解除绑定。
   */
  async createWorkspaceSession(input: {
    readonly workspaceHostId: CrossHostEndpointId
    readonly workspaceId: string
    readonly discardCrossHostUiSessionId?: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly uiSessionId: string }> {
    const workspaceHostId = normalizeHostId(input.workspaceHostId)
    const workspaceId = input.workspaceId.trim()
    if (workspaceId === '') throw new CodingNsRpcError('CODINGNS_RPC_INVALID', 'workspaceId cannot be empty')
    // DSH 0.3.0 起 session/create 只接受 workspaceId 或 cwd 其一，和工作区锚点会话的建法一致。
    const payload = { args: { request: { workspaceId } } }
    let created: unknown
    if (workspaceHostId === 'local') {
      if (this.options.dshNativeDispatch === undefined) throw new CodingNsRpcError('CODINGNS_RPC_UNSUPPORTED', 'DSH native dispatch is unavailable on this Host')
      created = await this.options.dshNativeDispatch.rpc('session/create', payload, input.signal)
    } else {
      const scope: HostScope = { hostId: this.options.localHostId, targetHostId: workspaceHostId, workspaceId, sessionId: null, scopeGeneration: 0 }
      const response = await this.options.httpProxy.request(workspaceHostId, {
        scope,
        path: '/api/codingns/peerHost/nativeLocal',
        method: 'POST',
        body: JSON.stringify({
          rpcId: `workspace-session-${randomUUID()}`,
          method: 'peerHost/nativeLocal',
          payload: { method: 'session/create', scope, payload },
        }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      created = readNativeRpcEnvelope(response.body)
    }
    const record = typeof created === 'object' && created !== null ? created as Record<string, unknown> : {}
    const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim() !== ''
      ? record.sessionId.trim()
      : typeof record.id === 'string' && record.id.trim() !== '' ? record.id.trim() : null
    if (sessionId === null) throw new CodingNsRpcError('PEER_HOST_SESSION_CREATE_FAILED', 'DSH session/create did not return a sessionId')
    const discard = input.discardCrossHostUiSessionId?.trim()
    if (discard !== undefined && discard !== '') {
      // 本机的绑定记录先删掉；通知 Agent 主机注销原会话要走一次网络，放到后台，不让用户等。
      const removed = await this.options.bindingStore.removeByUiSessionId(discard).catch(() => null)
      if (removed !== null) void this.releaseRemovedBinding(removed).catch(() => undefined)
    }
    return { uiSessionId: workspaceHostId === 'local' ? sessionId : createVirtualSessionId(workspaceHostId, sessionId) }
  }

  async deleteCrossHostBinding(input: {
    readonly bindingId?: string
    readonly uiSessionId?: string
  }): Promise<{ readonly removed: boolean }> {
    const removed = input.bindingId
      ? await this.options.bindingStore.removeByBindingId(input.bindingId)
      : input.uiSessionId
        ? await this.options.bindingStore.removeByUiSessionId(input.uiSessionId)
        : null
    if (removed === null) return { removed: false }
    await this.releaseRemovedBinding(removed)
    return { removed: true }
  }

  /** 绑定记录删掉后，让 Agent 主机注销对应的会话。 */
  private async releaseRemovedBinding(removed: CrossHostSessionBinding): Promise<void> {
    if (removed.agentHostId === 'local') {
      await this.options.agentRuntime.unregisterSession({ bindingId: removed.bindingId, sessionId: removed.agentSessionId })
      return
    }
    await this.callPeerHostRpc(
      removed.agentHostId,
      'peerHost/unregisterCrossHostSession',
      { bindingId: removed.bindingId, sessionId: removed.agentSessionId },
    ).catch(() => undefined)
  }

  async handlePeerHostRemovedOrDisabled(peerHostId: string): Promise<void> {
    this.relayManager.stopHost(peerHostId)
    const removed = await this.options.bindingStore.removeByHost(peerHostId)
    for (const binding of removed) {
      if (binding.agentHostId === 'local') {
        await this.options.agentRuntime.unregisterSession({ bindingId: binding.bindingId, sessionId: binding.agentSessionId }).catch(() => undefined)
      }
    }
  }

  async executeOnWorkspaceHost(
    binding: CrossHostSessionBinding,
    toolName: PeerWorkspaceToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PeerWorkspaceToolResult> {
    if (binding.workspaceHostId === 'local') {
      return this.options.toolExecutor.execute({
        workspaceId: binding.workspaceId,
        toolName,
        args,
        ...(signal === undefined ? {} : { signal }),
      })
    }
    try {
      const response = await this.callPeerHostRpc<PeerWorkspaceToolResult>(
        binding.workspaceHostId,
        'peerHost/workspaceTool',
        { workspaceId: binding.workspaceId, toolName, args },
        signal,
      )
      if (typeof response?.ok === 'boolean') return response
      return {
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
        message: 'Workspace Host returned an invalid tool response.',
      }
    } catch (error) {
      const code = (error as { code?: unknown }).code
      return {
        ok: false,
        errorCode: typeof code === 'string' && code !== '' ? code : CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  // --- Host-local endpoint handlers (callable both locally and via PeerHost HTTP proxy) ---

  async handleEnsureWorkspaceAnchor(input: {
    readonly workspaceId: string
    readonly signal?: AbortSignal
  }): Promise<EnsureWorkspaceAnchorResult> {
    return this.options.anchorStore.ensureAnchor({
      workspaceId: input.workspaceId,
      resolveWorkspaceRoot: this.options.resolveLocalWorkspaceRoot,
      nativeDispatch: this.options.dshNativeDispatch,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
  }

  async handleWorkspaceTool(input: {
    readonly workspaceId: string
    readonly toolName: string
    readonly args: Record<string, unknown>
    readonly signal?: AbortSignal
  }): Promise<PeerWorkspaceToolResult> {
    if (!isPeerWorkspaceToolName(input.toolName)) {
      return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: `Unsupported workspace tool: ${input.toolName}` }
    }
    return this.options.toolExecutor.execute(input)
  }

  async handleRegisterCrossHostSession(input: {
    readonly bindingId: string
    readonly workspaceHostId: string
    readonly workspaceHostLabel: string
    readonly workspaceId: string
    readonly workspacePath: string
    readonly workspacePlatform: CrossHostWorkspacePlatform
    readonly relayMode: CrossHostRelayMode
    readonly existingSessionId?: string
    readonly signal?: AbortSignal
  }): Promise<{
    readonly agentSessionId: string
    readonly scratchWorkspaceId: string
    readonly scratchCwd: string
  }> {
    const meta = await this.options.agentRuntime.registerSession({
      ...input,
      ...(this.options.dshNativeDispatch === undefined ? {} : { nativeDispatch: this.options.dshNativeDispatch }),
    })
    return {
      agentSessionId: meta.sessionId,
      scratchWorkspaceId: meta.scratchWorkspaceId,
      scratchCwd: meta.scratchCwd,
    }
  }

  async handleUnregisterCrossHostSession(input: {
    readonly bindingId?: string
    readonly sessionId?: string
  }): Promise<{ readonly unregistered: boolean }> {
    const unregistered = await this.options.agentRuntime.unregisterSession(input)
    return { unregistered }
  }

  async handleToolRelayPull(input: {
    readonly bindingIds: readonly string[]
    readonly waitMs?: number
    readonly signal?: AbortSignal
  }): Promise<{ readonly calls: readonly PeerWorkspaceToolRelayCall[] }> {
    const calls = await this.options.agentRuntime.broker.pull(input.bindingIds, input.waitMs, input.signal)
    return { calls }
  }

  handleToolRelayReply(input: {
    readonly callId: string
    readonly bindingId: string
    readonly result: PeerWorkspaceToolResult
  }): { readonly delivered: boolean } {
    const delivered = this.options.agentRuntime.broker.deliverReply(input.callId, input.bindingId, input.result)
    return { delivered }
  }

  private async requireCrossHostPeer(peerHostId: string): Promise<PeerHostRecord> {
    const record = await this.options.store.get(peerHostId)
    if (record === null) {
      throw new CodingNsRpcError('PEER_HOST_NOT_FOUND', `PeerHost not found: ${peerHostId}`)
    }
    if (record.status === 'disabled') {
      throw new CodingNsRpcError('PEER_HOST_NOT_READY', `PeerHost is disabled: ${record.displayName}`)
    }
    if (!supportsCrossHostCapability(record)) {
      throw new CodingNsRpcError(
        CROSS_HOST_ERROR_CODES.UNSUPPORTED,
        `PeerHost "${record.displayName}" does not advertise ${CROSS_HOST_CAPABILITY_ID}. Please upgrade DSH More Agents on that host.`,
      )
    }
    return record
  }

  private async callPeerHostRpc<T>(
    peerHostId: string,
    method: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const scope: HostScope = {
      hostId: this.options.localHostId,
      targetHostId: peerHostId,
      workspaceId: '__cross_host__',
      sessionId: null,
      scopeGeneration: 0,
    }
    const response = await this.options.httpProxy.request(peerHostId, {
      scope,
      path: `/api/codingns/${method}`,
      method: 'POST',
      body: JSON.stringify({ rpcId: `cross-host-${randomUUID()}`, method, payload }),
      ...(signal === undefined ? {} : { signal }),
    })
    return readNativeRpcEnvelope(response.body) as T
  }

  private async fetchRemoteSessionMetadata(
    agentHostId: string,
    signal?: AbortSignal,
  ): Promise<Map<string, RemoteSessionMetadata>> {
    const record = await this.options.store.get(agentHostId).catch(() => null)
    if (record === null || record.status === 'disabled') return new Map()
    const scope: HostScope = {
      hostId: this.options.localHostId,
      targetHostId: agentHostId,
      workspaceId: '__cross_host__',
      sessionId: null,
      scopeGeneration: 0,
    }
    const timeout = AbortSignal.timeout(2_500)
    const callSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const [listRes, adapterRes] = await Promise.all([
      this.options.httpProxy.request(agentHostId, {
        scope,
        path: '/api/codingns/peerHost/nativeLocal',
        method: 'POST',
        body: JSON.stringify({
          rpcId: `cross-host-meta-list-${randomUUID()}`,
          method: 'peerHost/nativeLocal',
          payload: { method: 'session/list', scope, payload: { args: { _request: {} } } },
        }),
        signal: callSignal,
      }).then((res) => readNativeRpcEnvelope(res.body)).catch(() => undefined),
      this.options.httpProxy.request(agentHostId, {
        scope,
        path: '/api/codingns/cli/session/adapter-map',
        method: 'POST',
        body: JSON.stringify({
          rpcId: `cross-host-meta-adapters-${randomUUID()}`,
          method: 'cli/session/adapter-map',
          payload: {},
        }),
        signal: callSignal,
      }).then((res) => readNativeRpcEnvelope(res.body)).catch(() => undefined),
    ])

    return readSessionMetadata(asRecord(listRes)?.items, readAdapterMap(adapterRes))
  }

  private async discardBlankSessionBestEffort(
    workspaceHostId: CrossHostEndpointId,
    workspaceId: string,
    blankSessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      if (workspaceHostId === 'local') {
        await this.options.dshNativeDispatch?.rpc('workspace/archiveSession', {
          args: { request: { workspaceId, sessionId: blankSessionId } },
        }, signal)
      } else {
        const scope: HostScope = {
          hostId: this.options.localHostId,
          targetHostId: workspaceHostId,
          workspaceId,
          sessionId: blankSessionId,
          scopeGeneration: 0,
        }
        await this.options.httpProxy.request(workspaceHostId, {
          scope,
          path: '/api/codingns/peerHost/nativeLocal',
          method: 'POST',
          body: JSON.stringify({
            rpcId: `discard-blank-${randomUUID()}`,
            method: 'peerHost/nativeLocal',
            payload: {
              method: 'workspace/archiveSession',
              scope,
              payload: { args: { request: { workspaceId, sessionId: blankSessionId } } },
            },
          }),
          ...(signal === undefined ? {} : { signal }),
        })
      }
    } catch {
      // Discarding the previous empty session is best-effort.
    }
  }
}

interface RemoteSessionMetadata {
  readonly title?: string | null
  readonly updatedAt?: number
  readonly running?: boolean
  readonly blank?: boolean
  readonly adapterId?: string
}

function readSessionMetadata(
  items: unknown,
  adapterBySession: ReadonlyMap<string, string> = new Map(),
): Map<string, RemoteSessionMetadata> {
  const result = new Map<string, RemoteSessionMetadata>()
  if (Array.isArray(items)) {
    for (const raw of items) {
      const item = asRecord(raw)
      const sessionId = typeof item?.sessionId === 'string' ? item.sessionId : typeof item?.id === 'string' ? item.id : ''
      if (sessionId === '') continue
      const projectionsValues = asRecord(asRecord(item?.projections)?.values)
      const projectionValues = asRecord(item?.projectionValues)
      const rawTitle = projectionsValues?.title ?? projectionValues?.title ?? item?.displayTitle ?? item?.title
      const title = typeof rawTitle === 'string' ? rawTitle : rawTitle === null ? null : undefined
      const updatedAt = typeof item?.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : undefined
      const running = typeof item?.running === 'boolean' ? item.running : undefined
      const blank = typeof item?.blank === 'boolean' ? item.blank : undefined
      const adapterId = adapterBySession.get(sessionId)
      result.set(sessionId, {
        ...(title === undefined ? {} : { title }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
        ...(running === undefined ? {} : { running }),
        ...(blank === undefined ? {} : { blank }),
        ...(adapterId === undefined ? {} : { adapterId }),
      })
    }
  } else {
    for (const [sessionId, adapterId] of adapterBySession) result.set(sessionId, { adapterId })
  }
  return result
}

function readAdapterMap(value: unknown): Map<string, string> {
  const result = new Map<string, string>()
  if (!Array.isArray(value)) return result
  for (const raw of value) {
    const row = asRecord(raw)
    const sessionId = typeof row?.sessionId === 'string' ? row.sessionId : ''
    const adapterId = typeof row?.adapterId === 'string' ? row.adapterId : ''
    if (sessionId !== '' && adapterId !== '') result.set(sessionId, adapterId)
  }
  return result
}

/** Read only the routing metadata needed to merge a peer's binding snapshot. */
function readCrossHostBinding(value: unknown): CrossHostSessionBinding | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const text = (key: string): string | null => typeof record[key] === 'string' && (record[key] as string).trim() !== '' ? (record[key] as string).trim() : null
  const number = (key: string): number | null => typeof record[key] === 'number' && Number.isFinite(record[key]) ? record[key] as number : null
  const bindingId = text('bindingId')
  const agentHostId = text('agentHostId')
  const agentSessionId = text('agentSessionId')
  const agentScratchWorkspaceId = typeof record.agentScratchWorkspaceId === 'string' ? record.agentScratchWorkspaceId : null
  const agentScratchCwd = typeof record.agentScratchCwd === 'string' ? record.agentScratchCwd : null
  const uiSessionId = text('uiSessionId')
  const workspaceHostId = text('workspaceHostId')
  const workspaceId = text('workspaceId')
  const workspacePath = typeof record.workspacePath === 'string' ? record.workspacePath : null
  const workspacePlatform = text('workspacePlatform')
  const workspaceAnchorSessionId = text('workspaceAnchorSessionId')
  const createdAt = number('createdAt')
  const updatedAt = number('updatedAt')
  if (
    bindingId === null || agentHostId === null || agentSessionId === null
    || agentScratchWorkspaceId === null || agentScratchCwd === null || uiSessionId === null
    || workspaceHostId === null || workspaceId === null || workspacePath === null
    || workspacePlatform === null || workspaceAnchorSessionId === null
    || createdAt === null || updatedAt === null
  ) return null
  return {
    bindingId,
    agentHostId,
    agentSessionId,
    agentScratchWorkspaceId,
    agentScratchCwd,
    uiSessionId,
    workspaceHostId,
    workspaceId,
    workspacePath,
    workspacePlatform: workspacePlatform as CrossHostWorkspacePlatform,
    workspaceAnchorSessionId,
    ...(typeof record.archived === 'boolean' ? { archived: record.archived } : {}),
    ...(typeof record.sessionTitle === 'string' || record.sessionTitle === null ? { sessionTitle: record.sessionTitle } : {}),
    ...(typeof record.sessionUpdatedAt === 'number' && Number.isFinite(record.sessionUpdatedAt) ? { sessionUpdatedAt: record.sessionUpdatedAt } : {}),
    ...(typeof record.sessionRunning === 'boolean' ? { sessionRunning: record.sessionRunning } : {}),
    ...(typeof record.sessionBlank === 'boolean' ? { sessionBlank: record.sessionBlank } : {}),
    ...(typeof record.sessionAdapterId === 'string' ? { sessionAdapterId: record.sessionAdapterId } : {}),
    createdAt,
    updatedAt,
  }
}

function applySessionMetadata(
  binding: CrossHostSessionBinding,
  live: RemoteSessionMetadata | undefined,
): CrossHostSessionBinding {
  if (live === undefined) return binding
  return {
    ...binding,
    ...(live.title === undefined ? {} : { sessionTitle: live.title }),
    ...(live.updatedAt === undefined ? {} : { sessionUpdatedAt: live.updatedAt }),
    ...(live.running === undefined ? {} : { sessionRunning: live.running }),
    ...(live.blank === undefined ? {} : { sessionBlank: live.blank }),
    ...(live.adapterId === undefined ? {} : { sessionAdapterId: live.adapterId }),
  }
}

/** Convert a peer-relative binding into the current Host's local/remote convention. */
export function normalizePeerBinding(
  binding: CrossHostSessionBinding,
  peerHostId: string,
  localHostId: string,
  options: {
    readonly knownPeerHostIds?: ReadonlySet<string>
    readonly localAgentSessionIds?: ReadonlySet<string>
    readonly localWorkspaceIds?: ReadonlySet<string>
    readonly localAnchorSessionIds?: ReadonlySet<string>
    readonly isLocalWorkspace?: (workspaceId: string) => boolean
  } = {},
): CrossHostSessionBinding {
  const knownPeerHostIds = options.knownPeerHostIds ?? new Set<string>()
  const localAgentSessionIds = options.localAgentSessionIds ?? new Set<string>()
  // Binding files use the IDs assigned by the Host that owns the binding. When
  // a peer sends back a binding whose Agent session or Workspace lives on this
  // Host, the peer's alias for us differs from our own localHostId / peer IDs.
  // Matching the local session or local workspace/anchor resolves that alias.
  const agentAliasIsLocal = binding.agentHostId !== 'local'
    && binding.agentHostId !== localHostId
    && !knownPeerHostIds.has(binding.agentHostId)
    && localAgentSessionIds.has(binding.agentSessionId)
  const workspaceAliasIsLocal = binding.workspaceHostId !== 'local'
    && binding.workspaceHostId !== localHostId
    && !knownPeerHostIds.has(binding.workspaceHostId)
    && (
      options.localWorkspaceIds?.has(binding.workspaceId) === true
      || options.localAnchorSessionIds?.has(binding.workspaceAnchorSessionId) === true
      || options.isLocalWorkspace?.(binding.workspaceId) === true
    )
  const resolveGlobal = (value: string, aliasIsLocal: boolean): string => {
    if (value === 'local') return peerHostId
    if (aliasIsLocal) return localHostId
    return value
  }
  const agentGlobal = resolveGlobal(binding.agentHostId, agentAliasIsLocal)
  const workspaceGlobal = resolveGlobal(binding.workspaceHostId, workspaceAliasIsLocal)
  return {
    ...binding,
    agentHostId: agentGlobal === localHostId ? 'local' : agentGlobal,
    workspaceHostId: workspaceGlobal === localHostId ? 'local' : workspaceGlobal,
    uiSessionId: agentGlobal === localHostId
      ? binding.agentSessionId
      : createVirtualSessionId(agentGlobal, binding.agentSessionId),
  }
}

export function supportsCrossHostCapability(record: PeerHostRecord): boolean {
  return Array.isArray(record.capabilities) && record.capabilities.includes(CROSS_HOST_CAPABILITY_ID)
}

function normalizeHostId(value: string): CrossHostEndpointId {
  const trimmed = value.trim()
  if (trimmed === '') throw new CodingNsRpcError('CODINGNS_RPC_INVALID', 'Host ID cannot be empty')
  return trimmed === 'local' ? 'local' : trimmed
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}
