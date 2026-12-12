import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CROSS_HOST_ERROR_CODES,
  PEER_WORKSPACE_TOOL_NAMES,
  type CrossHostSessionBinding,
} from '../src/shared/contracts/cross-host-agent.js'
import { CrossHostBindingStore } from '../src/host/modules/peer-host/cross-host-binding-store.js'
import { CrossHostAgentRuntime } from '../src/host/modules/peer-host/cross-host-agent-runtime.js'
import { HubToolRelayManager } from '../src/host/modules/peer-host/hub-tool-relay-manager.js'
import { PeerWorkspaceToolExecutor } from '../src/host/modules/peer-host/peer-workspace-tool-executor.js'

test('HubToolRelayManager relays concurrent out-of-order tool calls for Local<-PeerA and PeerW<-PeerA with zero reverse ports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-relay-test-'))
  const localWs = join(dir, 'local-ws')
  const peerWs = join(dir, 'peer-ws')
  await mkdir(localWs, { recursive: true })
  await mkdir(peerWs, { recursive: true })
  await writeFile(join(localWs, 'a.txt'), 'alpha', 'utf8')
  await writeFile(join(localWs, 'b.txt'), 'beta', 'utf8')
  await writeFile(join(peerWs, 'remote.txt'), 'from-peer-w', 'utf8')

  const bindingStore = new CrossHostBindingStore(join(dir, 'bindings.json'))
  const agentRuntime = new CrossHostAgentRuntime(join(dir, 'peer-a-state'), Date.now, {
    pickupTimeoutMs: 2_000,
    executionTimeoutMs: 5_000,
  })
  const localExecutor = new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: (id) => (id === 'ws-local' ? localWs : null) })
  const peerWExecutor = new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: (id) => (id === 'ws-peer-w' ? peerWs : null) })

  const bindingLocal: CrossHostSessionBinding = {
    bindingId: 'bind-local-a',
    agentHostId: 'peer-a',
    agentSessionId: 'sess-a1',
    agentScratchWorkspaceId: 'scratch-1',
    agentScratchCwd: join(dir, 's1'),
    uiSessionId: 'codingns:peer-host:v1:session:peer-a:sess-a1',
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: localWs,
    workspacePlatform: 'darwin',
    workspaceAnchorSessionId: 'anchor-local',
    createdAt: 1,
    updatedAt: 1,
  }
  const bindingPeerW: CrossHostSessionBinding = {
    bindingId: 'bind-peerw-a',
    agentHostId: 'peer-a',
    agentSessionId: 'sess-a2',
    agentScratchWorkspaceId: 'scratch-2',
    agentScratchCwd: join(dir, 's2'),
    uiSessionId: 'codingns:peer-host:v1:session:peer-a:sess-a2',
    workspaceHostId: 'peer-w',
    workspaceId: 'ws-peer-w',
    workspacePath: peerWs,
    workspacePlatform: 'linux',
    workspaceAnchorSessionId: 'anchor-peerw',
    createdAt: 1,
    updatedAt: 1,
  }

  await agentRuntime.registerSession({
    bindingId: bindingLocal.bindingId,
    workspaceHostId: 'local',
    workspaceHostLabel: 'Local',
    workspaceId: 'ws-local',
    workspacePath: localWs,
    workspacePlatform: 'darwin',
    relayMode: 'hub-relay',
    existingSessionId: 'sess-a1',
  })
  await agentRuntime.registerSession({
    bindingId: bindingPeerW.bindingId,
    workspaceHostId: 'peer-w',
    workspaceHostLabel: 'Peer W',
    workspaceId: 'ws-peer-w',
    workspacePath: peerWs,
    workspacePlatform: 'linux',
    relayMode: 'hub-relay',
    existingSessionId: 'sess-a2',
  })

  const relay = new HubToolRelayManager({
    bindingStore,
    pullWaitMs: 500,
    backoffDelaysMs: [20, 40],
    pullFromAgentHost: (_agentHostId, bindingIds, waitMs, signal) =>
      agentRuntime.broker.pull(bindingIds, waitMs, signal),
    replyToAgentHost: async (_agentHostId, callId, bindingId, result) => {
      agentRuntime.broker.deliverReply(callId, bindingId, result)
    },
    executeOnWorkspaceHost: async (binding, toolName, args, signal) => {
      // Simulate out-of-order completion: a.txt slower than b.txt
      if (args.path === 'a.txt') await new Promise((r) => setTimeout(r, 40))
      const executor = binding.workspaceHostId === 'local' ? localExecutor : peerWExecutor
      return executor.execute({ workspaceId: binding.workspaceId, toolName, args, ...(signal === undefined ? {} : { signal }) })
    },
  })

  try {
    // No bindings yet -> idle
    assert.equal(relay.getState('peer-a'), 'idle')

    await bindingStore.put(bindingLocal)
    await bindingStore.put(bindingPeerW)
    assert.equal(relay.getState('peer-a'), 'polling')

    // Fire 3 concurrent calls across BOTH bindings simultaneously!
    const [resA, resB, resRemote] = await Promise.all([
      agentRuntime.executeToolForSession({ sessionId: 'sess-a1', toolName: PEER_WORKSPACE_TOOL_NAMES.READ, args: { path: 'a.txt' } }),
      agentRuntime.executeToolForSession({ sessionId: 'sess-a1', toolName: PEER_WORKSPACE_TOOL_NAMES.READ, args: { path: 'b.txt' } }),
      agentRuntime.executeToolForSession({ sessionId: 'sess-a2', toolName: PEER_WORKSPACE_TOOL_NAMES.READ, args: { path: 'remote.txt' } }),
    ])

    assert.equal(resA.ok, true)
    assert.equal(resA.data?.content, 'alpha')
    assert.equal(resB.ok, true)
    assert.equal(resB.data?.content, 'beta')
    assert.equal(resRemote.ok, true)
    assert.equal(resRemote.data?.content, 'from-peer-w')

    // Remove all bindings -> relay stops back to idle!
    await bindingStore.removeByBindingId(bindingLocal.bindingId)
    await bindingStore.removeByBindingId(bindingPeerW.bindingId)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(relay.getState('peer-a'), 'idle')
  } finally {
    relay.dispose()
    agentRuntime.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('PeerToolRelayBroker fails fast on Hub pickup timeout and AbortSignal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-relay-timeout-'))
  const runtime = new CrossHostAgentRuntime(dir, Date.now, {
    pickupTimeoutMs: 250,
    executionTimeoutMs: 5_000,
  })
  try {
    await runtime.registerSession({
      bindingId: 'bind-offline',
      workspaceHostId: 'local',
      workspaceHostLabel: 'Local',
      workspaceId: 'ws-1',
      workspacePath: '/repo',
      workspacePlatform: 'linux',
      relayMode: 'hub-relay',
      existingSessionId: 'sess-offline',
    })

    // No Hub pulling -> fails fast with TOOL_BRIDGE_UNAVAILABLE
    const unavailable = await runtime.executeToolForSession({
      sessionId: 'sess-offline',
      toolName: PEER_WORKSPACE_TOOL_NAMES.INFO,
      args: {},
    })
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.errorCode, CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE)

    // Aborted before pickup -> TOOL_ABORTED
    const abortController = new AbortController()
    setTimeout(() => abortController.abort(), 50)
    const aborted = await runtime.executeToolForSession({
      sessionId: 'sess-offline',
      toolName: PEER_WORKSPACE_TOOL_NAMES.INFO,
      args: {},
      signal: abortController.signal,
    })
    assert.equal(aborted.ok, false)
    assert.equal(aborted.errorCode, CROSS_HOST_ERROR_CODES.TOOL_ABORTED)
  } finally {
    runtime.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
