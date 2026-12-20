import assert from 'node:assert/strict'
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CROSS_HOST_CAPABILITY_ID,
  CROSS_HOST_ERROR_CODES,
  PEER_WORKSPACE_TOOL_NAMES,
} from '../src/shared/contracts/cross-host-agent.js'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import {
  InMemoryPeerHostRecordStore,
  PeerHostStore,
  type PeerHostCredentialStore,
  type PeerHostTokenRecord,
} from '../src/host/modules/peer-host/peer-host-store.js'
import { CrossHostBindingStore } from '../src/host/modules/peer-host/cross-host-binding-store.js'
import { WorkspaceAnchorStore } from '../src/host/modules/peer-host/workspace-anchor-store.js'
import { CrossHostAgentRuntime } from '../src/host/modules/peer-host/cross-host-agent-runtime.js'
import { PeerWorkspaceToolExecutor } from '../src/host/modules/peer-host/peer-workspace-tool-executor.js'
import { CrossHostCoordinator } from '../src/host/modules/peer-host/cross-host-coordinator.js'
import type { DshNativeDispatch } from '../src/host/modules/peer-host/peer-host-native-dispatch.js'

function createFakeNativeDispatch(prefix: string): DshNativeDispatch {
  let seq = 0
  const live = new Set<string>()
  return {
    async rpc(method, payload) {
      if (method === 'session/list') return { items: [...live].map((sessionId) => ({ sessionId })) }
      if (method === 'cli/session/adapter-map') return [...live].map((sessionId) => ({ sessionId, adapterId: 'antigravity' }))
      if (method === 'workspace/create') {
        throw new Error('Cross-host agent session creation must not register scratch workspaces in DSH workspaceRegistry')
      }
      if (method === 'session/create') {
        // 与 DSH 0.3.0 一致：workspaceId 与 cwd 只能传其一。
        const request = ((payload as { args?: { request?: Record<string, unknown> } }).args?.request) ?? {}
        if (request.workspaceId !== undefined && request.cwd !== undefined) {
          throw new Error('session.create accepts workspaceId or cwd, not both')
        }
        seq += 1
        const sessionId = `${prefix}-sess-${seq}`
        live.add(sessionId)
        return { sessionId }
      }
      if (method === 'workspace/archiveSession') return { archived: true }
      throw new Error(`unexpected method: ${method}`)
    },
    async stream() { throw new Error('unexpected stream') },
  }
}

test('CrossHostCoordinator orchestrates all 3 N-to-M topologies, persists bindings, cleans up scratch cwd, and rejects legacy hosts', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'codingns-cross-host-life-'))
  const localWsDir = join(baseDir, 'local-repo')
  const peer1WsDir = join(baseDir, 'peer1-repo')
  await mkdir(localWsDir, { recursive: true })
  await mkdir(peer1WsDir, { recursive: true })
  await writeFile(join(localWsDir, 'hello.txt'), 'from-local', 'utf8')
  await writeFile(join(peer1WsDir, 'hello.txt'), 'from-peer1', 'utf8')

  const creds = new Map<string, PeerHostTokenRecord>()
  const credStore: PeerHostCredentialStore = {
    async read(id) { return creds.get(id) ?? null },
    async write(id, v) { creds.set(id, v) },
    async clear(id) { creds.delete(id) },
  }
  const store = new PeerHostStore('local', new InMemoryPeerHostRecordStore(), credStore)
  const peer1 = await store.create({
    displayName: 'Peer One',
    route: { kind: 'lan', baseUrl: 'http://10.0.0.1:4100', normalizedOrigin: 'http://10.0.0.1:4100' },
  })
  await store.updateHandshake(peer1.id, {
    status: 'ready', pluginId: '@jingyi0605/codingns4dsh', pluginVersion: '0.2.3', dshVersion: '0.2.3',
    apiCompatibility: 'peer-host-v1', fingerprint: 'fp-1', capabilities: [CROSS_HOST_CAPABILITY_ID],
    lastCheckedAt: Date.now(), lastErrorCode: null,
  })
  const peer2 = await store.create({
    displayName: 'Peer Two',
    route: { kind: 'lan', baseUrl: 'http://10.0.0.2:4100', normalizedOrigin: 'http://10.0.0.2:4100' },
  })
  await store.updateHandshake(peer2.id, {
    status: 'ready', pluginId: '@jingyi0605/codingns4dsh', pluginVersion: '0.2.3', dshVersion: '0.2.3',
    apiCompatibility: 'peer-host-v1', fingerprint: 'fp-2', capabilities: [CROSS_HOST_CAPABILITY_ID],
    lastCheckedAt: Date.now(), lastErrorCode: null,
  })
  const legacyPeer = await store.create({
    displayName: 'Legacy Peer',
    route: { kind: 'lan', baseUrl: 'http://10.0.0.3:4100', normalizedOrigin: 'http://10.0.0.3:4100' },
  })
  await store.updateHandshake(legacyPeer.id, {
    status: 'ready', pluginId: '@jingyi0605/codingns4dsh', pluginVersion: '0.2.0', dshVersion: '0.2.2',
    apiCompatibility: 'peer-host-v1', fingerprint: 'fp-3', capabilities: ['peer-host.store'],
    lastCheckedAt: Date.now(), lastErrorCode: null,
  })

  // Simulated Peer1 & Peer2 host runtimes
  const peer1Executor = new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: (id) => (id === 'p1-ws' ? peer1WsDir : null), hostLabel: 'Peer One' })
  const peer1Anchors = new WorkspaceAnchorStore(join(baseDir, 'peer1-anchors.json'))
  const peer2Runtime = new CrossHostAgentRuntime(join(baseDir, 'peer2-state'))
  const peer1Native = createFakeNativeDispatch('p1')
  const peer2Native = createFakeNativeDispatch('p2')

  const httpProxy = {
    async request(peerHostId: string, req: { readonly path: string; readonly body?: string }) {
      const envelope = JSON.parse(req.body ?? '{}') as { method: string; payload: Record<string, unknown> }
      const wrap = (value: unknown) => ({
        status: 200,
        headers: [] as [string, string][],
        body: JSON.stringify({ type: 'server-response', rpcId: 'test', result: { ok: true, value } }),
      })
      if (peerHostId === peer1.id && envelope.method === 'peerHost/ensureWorkspaceAnchor') {
        const anchor = await peer1Anchors.ensureAnchor({
          workspaceId: String(envelope.payload.workspaceId),
          resolveWorkspaceRoot: (id) => (id === 'p1-ws' ? peer1WsDir : null),
          nativeDispatch: peer1Native,
        })
        return wrap(anchor)
      }
      if (peerHostId === peer1.id && envelope.method === 'peerHost/workspaceTool') {
        const res = await peer1Executor.execute({
          workspaceId: String(envelope.payload.workspaceId),
          toolName: String(envelope.payload.toolName),
          args: (envelope.payload.args as Record<string, unknown>) ?? {},
        })
        return wrap(res)
      }
      if (peerHostId === peer2.id && envelope.method === 'peerHost/registerCrossHostSession') {
        const meta = await peer2Runtime.registerSession({
          ...(envelope.payload as Parameters<CrossHostAgentRuntime['registerSession']>[0]),
          nativeDispatch: peer2Native,
        })
        return wrap({ agentSessionId: meta.sessionId, scratchWorkspaceId: meta.scratchWorkspaceId, scratchCwd: meta.scratchCwd })
      }
      if (peerHostId === peer2.id && envelope.method === 'peerHost/unregisterCrossHostSession') {
        return wrap({ unregistered: await peer2Runtime.unregisterSession(envelope.payload as { bindingId?: string }) })
      }
      if (peerHostId === peer2.id && envelope.method === 'peerHost/toolRelayPull') {
        return wrap({ calls: [] })
      }
      return wrap({})
    },
  }

  const bindingStore = new CrossHostBindingStore(join(baseDir, 'hub-bindings.json'))
  const localAnchors = new WorkspaceAnchorStore(join(baseDir, 'hub-anchors.json'))
  const localAgentRuntime = new CrossHostAgentRuntime(join(baseDir, 'hub-state'))
  const localExecutor = new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: (id) => (id === 'local-ws' ? localWsDir : null), hostLabel: 'Local' })

  const coordinator = new CrossHostCoordinator({
    localHostId: 'local',
    localDshVersion: '0.2.3',
    store,
    httpProxy,
    bindingStore,
    anchorStore: localAnchors,
    agentRuntime: localAgentRuntime,
    toolExecutor: localExecutor,
    resolveLocalWorkspaceRoot: (id) => (id === 'local-ws' ? localWsDir : null),
    dshNativeDispatch: createFakeNativeDispatch('hub'),
    relayPullWaitMs: 50,
  })

  try {
    await coordinator.initialize()

    // Legacy peer rejected with CROSS_HOST_UNSUPPORTED
    await assert.rejects(
      () => coordinator.createCrossHostSession({ workspaceHostId: legacyPeer.id, workspaceId: 'x', agentHostId: 'local' }),
      (err: { code?: string }) => err.code === CROSS_HOST_ERROR_CODES.UNSUPPORTED,
    )

    // Case 1: Peer1 Workspace -> Local Agent (hub-direct)
    const b1 = await coordinator.createCrossHostSession({
      workspaceHostId: peer1.id,
      workspaceId: 'p1-ws',
      agentHostId: 'local',
    })
    assert.equal(b1.uiSessionId, b1.agentSessionId)
    assert.equal(b1.workspaceHostId, peer1.id)
    assert.equal(b1.agentHostId, 'local')
    await access(join(b1.agentScratchCwd, '.codingns-remote-workspace.txt'))

    const b1Live = (await coordinator.listBindings()).find((item) => item.bindingId === b1.bindingId)
    assert.equal(b1Live?.sessionAdapterId, 'antigravity')

    // Local Agent directly executes peer_workspace_read on Peer1!
    const directRead = await localAgentRuntime.executeToolForSession({
      sessionId: b1.agentSessionId,
      toolName: PEER_WORKSPACE_TOOL_NAMES.READ,
      args: { path: 'hello.txt' },
    })
    assert.equal(directRead.ok, true)
    assert.equal(directRead.data?.content, 'from-peer1')

    // Case 2: Local Workspace -> Peer2 Agent (hub-relay)
    const b2 = await coordinator.createCrossHostSession({
      workspaceHostId: 'local',
      workspaceId: 'local-ws',
      agentHostId: peer2.id,
    })
    assert.equal(b2.uiSessionId, createVirtualSessionId(peer2.id, b2.agentSessionId))
    assert.equal(b2.workspaceHostId, 'local')
    assert.equal(b2.agentHostId, peer2.id)

    // Case 3: Peer1 Workspace -> Peer2 Agent (hub-relay)
    const b3 = await coordinator.createCrossHostSession({
      workspaceHostId: peer1.id,
      workspaceId: 'p1-ws',
      agentHostId: peer2.id,
    })
    assert.equal(b3.workspaceHostId, peer1.id)
    assert.equal(b3.agentHostId, peer2.id)

    // Reload binding store from disk
    const reloaded = new CrossHostBindingStore(join(baseDir, 'hub-bindings.json'))
    assert.equal((await reloaded.list()).length, 3)

    // Delete binding b1 cleans up local scratch cwd
    const deleted = await coordinator.deleteCrossHostBinding({ bindingId: b1.bindingId })
    assert.equal(deleted.removed, true)
    await assert.rejects(() => access(b1.agentScratchCwd))
    assert.equal(localAgentRuntime.getBySessionId(b1.agentSessionId), undefined)

    // listLocalHiddenResources hides local anchor sessions and locally hosted hub-relay agent sessions.
    const hubHidden = await coordinator.listLocalHiddenResources()
    assert.ok(hubHidden.sessionIds.includes(b2.workspaceAnchorSessionId))

    const peer2Coordinator = new CrossHostCoordinator({
      localHostId: peer2.id,
      store,
      httpProxy,
      bindingStore: new CrossHostBindingStore(join(baseDir, 'p2-bindings.json')),
      anchorStore: new WorkspaceAnchorStore(join(baseDir, 'p2-anchors.json')),
      agentRuntime: peer2Runtime,
      toolExecutor: localExecutor,
      resolveLocalWorkspaceRoot: () => null,
    })
    try {
      const peer2Hidden = await peer2Coordinator.listLocalHiddenResources()
      assert.ok(peer2Hidden.sessionIds.includes(b2.agentSessionId))
      assert.ok(peer2Hidden.workspacePaths.includes(b2.agentScratchCwd))
    } finally {
      peer2Coordinator.dispose()
    }

    // listBindings enriches remote bindings with live session title/updatedAt/running/adapterId when PeerHost answers.
    const enrichedCoordinator = new CrossHostCoordinator({
      localHostId: 'local',
      store,
      httpProxy: {
        async request(peerHostId, req) {
          if (peerHostId === peer2.id && req.path === '/api/codingns/peerHost/nativeLocal') {
            return {
              status: 200,
              headers: [],
              body: JSON.stringify({
                result: {
                  ok: true,
                  value: {
                    items: [{
                      sessionId: b2.agentSessionId,
                      updatedAt: 999_999,
                      running: true,
                      blank: false,
                      projections: { kind: 'cached', asOfSeq: 5, values: { title: 'Remote Codex Session' } },
                    }],
                  },
                },
              }),
            }
          }
          if (peerHostId === peer2.id && req.path === '/api/codingns/cli/session/adapter-map') {
            return {
              status: 200,
              headers: [],
              body: JSON.stringify({
                result: {
                  ok: true,
                  value: [{ sessionId: b2.agentSessionId, adapterId: 'codex' }],
                },
              }),
            }
          }
          return httpProxy.request(peerHostId, req)
        },
      },
      bindingStore,
      anchorStore: localAnchors,
      agentRuntime: localAgentRuntime,
      toolExecutor: localExecutor,
      resolveLocalWorkspaceRoot: (id) => (id === 'local-ws' ? localWsDir : null),
    })
    try {
      const enriched = await enrichedCoordinator.listBindings()
      const b2Live = enriched.find((item) => item.bindingId === b2.bindingId)
      assert.equal(b2Live?.sessionTitle, 'Remote Codex Session')
      assert.equal(b2Live?.sessionUpdatedAt, 999_999)
      assert.equal(b2Live?.sessionRunning, true)
      assert.equal(b2Live?.sessionAdapterId, 'codex')
    } finally {
      enrichedCoordinator.dispose()
    }
  } finally {
    coordinator.dispose()
    peer2Runtime.dispose()
    await rm(baseDir, { recursive: true, force: true })
  }
})

test('createWorkspaceSession 在工作区所在主机新建普通会话，并解除原空白跨 Host 会话的绑定', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'codingns-cross-host-ws-session-'))
  const creds = new Map<string, PeerHostTokenRecord>()
  const store = new PeerHostStore('local', new InMemoryPeerHostRecordStore(), {
    async read(id) { return creds.get(id) ?? null },
    async write(id, v) { creds.set(id, v) },
    async clear(id) { creds.delete(id) },
  })
  const peer1 = await store.create({
    displayName: 'Peer One',
    route: { kind: 'lan', baseUrl: 'http://10.0.0.1:4100', normalizedOrigin: 'http://10.0.0.1:4100' },
  })
  const peer1Native = createFakeNativeDispatch('p1')
  const proxied: { readonly peerHostId: string; readonly method: string; readonly payload: Record<string, unknown> }[] = []
  const httpProxy = {
    async request(peerHostId: string, req: { readonly path: string; readonly body?: string }) {
      const envelope = JSON.parse(req.body ?? '{}') as { method: string; payload: Record<string, unknown> }
      proxied.push({ peerHostId, method: envelope.method, payload: envelope.payload })
      let value: unknown = {}
      if (peerHostId === peer1.id && envelope.method === 'peerHost/nativeLocal') {
        value = await peer1Native.rpc(String(envelope.payload.method), envelope.payload.payload)
      }
      return {
        status: 200,
        headers: [] as [string, string][],
        body: JSON.stringify({ type: 'server-response', rpcId: 'test', result: { ok: true, value } }),
      }
    },
  }
  const bindingStore = new CrossHostBindingStore(join(baseDir, 'hub-bindings.json'))
  const coordinator = new CrossHostCoordinator({
    localHostId: 'local',
    localDshVersion: '0.2.3',
    store,
    httpProxy,
    bindingStore,
    anchorStore: new WorkspaceAnchorStore(join(baseDir, 'hub-anchors.json')),
    agentRuntime: new CrossHostAgentRuntime(join(baseDir, 'hub-state')),
    toolExecutor: new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: () => null, hostLabel: 'Local' }),
    resolveLocalWorkspaceRoot: () => null,
    dshNativeDispatch: createFakeNativeDispatch('hub'),
    relayPullWaitMs: 50,
  })

  try {
    await coordinator.initialize()
    const crossUiSessionId = createVirtualSessionId(peer1.id, 'agent-sess')
    await bindingStore.put({
      bindingId: 'b-blank',
      agentHostId: peer1.id,
      agentSessionId: 'agent-sess',
      agentScratchWorkspaceId: 'scratch',
      agentScratchCwd: join(baseDir, 'scratch'),
      uiSessionId: crossUiSessionId,
      workspaceHostId: 'local',
      workspaceId: 'local-ws',
      workspacePath: '/srv/app',
      workspacePlatform: 'linux',
      workspaceAnchorSessionId: 'anchor',
      createdAt: 1,
      updatedAt: 1,
    })

    // 工作区在本机：直接在本机新建普通会话，原空白跨 Host 会话解除绑定并通知 Agent 主机注销。
    const local = await coordinator.createWorkspaceSession({
      workspaceHostId: 'local',
      workspaceId: 'local-ws',
      discardCrossHostUiSessionId: crossUiSessionId,
    })
    assert.equal(local.uiSessionId, 'hub-sess-1')
    assert.deepEqual(await bindingStore.list(), [])
    assert.ok(proxied.some((item) => item.peerHostId === peer1.id
      && item.method === 'peerHost/unregisterCrossHostSession'
      && item.payload.bindingId === 'b-blank'))

    // 工作区在 Peerhost：通过 nativeLocal 在对端新建会话，返回虚拟会话 ID。
    const remote = await coordinator.createWorkspaceSession({ workspaceHostId: peer1.id, workspaceId: 'p1-ws' })
    assert.equal(remote.uiSessionId, createVirtualSessionId(peer1.id, 'p1-sess-1'))
    const createCall = proxied.find((item) => item.method === 'peerHost/nativeLocal')
    assert.equal(createCall?.payload.method, 'session/create')
    assert.deepEqual(createCall?.payload.payload, { args: { request: { workspaceId: 'p1-ws' } } })

    await assert.rejects(
      () => coordinator.createWorkspaceSession({ workspaceHostId: 'local', workspaceId: '  ' }),
      (err: { code?: string }) => err.code === 'CODINGNS_RPC_INVALID',
    )
  } finally {
    coordinator.dispose()
    await rm(baseDir, { recursive: true, force: true })
  }
})

test('切换主机时丢弃旧空白会话、通知对端注销都在后台进行，不拖慢新会话返回', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'codingns-cross-host-cleanup-'))
  const localWsDir = join(baseDir, 'local-repo')
  await mkdir(localWsDir, { recursive: true })
  const creds = new Map<string, PeerHostTokenRecord>()
  const store = new PeerHostStore('local', new InMemoryPeerHostRecordStore(), {
    async read(id) { return creds.get(id) ?? null },
    async write(id, v) { creds.set(id, v) },
    async clear(id) { creds.delete(id) },
  })
  const peer1 = await store.create({
    displayName: 'Peer One',
    route: { kind: 'lan', baseUrl: 'http://10.0.0.1:4100', normalizedOrigin: 'http://10.0.0.1:4100' },
  })
  await store.updateHandshake(peer1.id, {
    status: 'ready', pluginId: '@jingyi0605/codingns4dsh', pluginVersion: '0.2.3', dshVersion: '0.2.3',
    apiCompatibility: 'peer-host-v1', fingerprint: 'fp-1', capabilities: [CROSS_HOST_CAPABILITY_ID],
    lastCheckedAt: Date.now(), lastErrorCode: null,
  })
  // 清理请求一直不返回，模拟网络慢或对端卡住。
  const never = new Promise<never>(() => undefined)
  const cleanupCalls: string[] = []
  const hubNative = createFakeNativeDispatch('hub')
  const slowArchiveNative: DshNativeDispatch = {
    async rpc(method, payload, signal) {
      const request = (payload as { args?: { request?: { sessionId?: string } } }).args?.request
      if (method === 'workspace/archiveSession' && request?.sessionId === 'old-blank') {
        cleanupCalls.push(method)
        return never
      }
      return hubNative.rpc(method, payload, signal)
    },
    stream: hubNative.stream,
  }
  let peerSeq = 0
  const httpProxy = {
    async request(_peerHostId: string, req: { readonly path: string; readonly body?: string }) {
      const envelope = JSON.parse(req.body ?? '{}') as { method: string; payload: Record<string, unknown> }
      if (envelope.method === 'peerHost/unregisterCrossHostSession') {
        cleanupCalls.push(envelope.method)
        return never
      }
      peerSeq += 1
      const value = envelope.method === 'peerHost/registerCrossHostSession'
        ? { agentSessionId: `p1-sess-${peerSeq}`, scratchWorkspaceId: '', scratchCwd: '/tmp/p1-scratch' }
        : {}
      return {
        status: 200,
        headers: [] as [string, string][],
        body: JSON.stringify({ type: 'server-response', rpcId: 'test', result: { ok: true, value } }),
      }
    },
  }
  const bindingStore = new CrossHostBindingStore(join(baseDir, 'hub-bindings.json'))
  const coordinator = new CrossHostCoordinator({
    localHostId: 'local',
    localDshVersion: '0.2.3',
    store,
    httpProxy,
    bindingStore,
    anchorStore: new WorkspaceAnchorStore(join(baseDir, 'hub-anchors.json')),
    agentRuntime: new CrossHostAgentRuntime(join(baseDir, 'hub-state')),
    toolExecutor: new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: () => null, hostLabel: 'Local' }),
    resolveLocalWorkspaceRoot: (id) => (id === 'local-ws' ? localWsDir : null),
    dshNativeDispatch: slowArchiveNative,
    relayPullWaitMs: 50,
  })

  try {
    await coordinator.initialize()
    const timeout = <T>(promise: Promise<T>): Promise<T> => Promise.race([
      promise,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error('waited for best-effort cleanup')), 2_000)),
    ])

    const binding = await timeout(coordinator.createCrossHostSession({
      workspaceHostId: 'local',
      workspaceId: 'local-ws',
      agentHostId: peer1.id,
      discardBlankSessionId: 'old-blank',
    }))
    assert.equal(binding.agentHostId, peer1.id)

    const back = await timeout(coordinator.createWorkspaceSession({
      workspaceHostId: 'local',
      workspaceId: 'local-ws',
      discardCrossHostUiSessionId: binding.uiSessionId,
    }))
    assert.match(back.uiSessionId, /^hub-sess-/u)
    // 本机绑定已经删掉；注销请求已经发出，只是没等它返回。
    assert.deepEqual(await bindingStore.list(), [])
    assert.deepEqual(cleanupCalls, ['workspace/archiveSession', 'peerHost/unregisterCrossHostSession'])
  } finally {
    coordinator.dispose()
    await rm(baseDir, { recursive: true, force: true })
  }
})
