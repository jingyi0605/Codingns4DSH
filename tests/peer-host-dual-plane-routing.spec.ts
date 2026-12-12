import assert from 'node:assert/strict'
import test from 'node:test'
import type { AggregateHostResult } from '../src/shared/contracts/peer-host.js'
import { createVirtualSessionId, createVirtualWorkspaceId } from '../src/shared/contracts/peer-host.js'
import type { CrossHostSessionBinding } from '../src/shared/contracts/cross-host-agent.js'
import { createPeerHostPageTransport } from '../src/client/features/peer-host.js'
import { createPeerHostNativeProjection } from '../src/client/peer-host-native-projection.js'
import { resetCrossHostClientStores } from '../src/client/cross-host-bindings-store.js'

test('dual-plane routing separates Agent Plane (A) and Workspace Plane (W) across all 3 N-to-M topologies and refuses local fallback when W is offline', async () => {
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method?: string; payload?: Record<string, unknown> }
    calls.push({ url, method: parsed.method ?? '', body: (parsed.payload ?? {}) as Record<string, unknown> })

    if (parsed.method === 'peerHost/native') {
      const p = parsed.payload as { method: string; payload: Record<string, unknown>; scope: { targetHostId: string; sessionId: string } }
      return Response.json({
        type: 'server-response',
        rpcId: 'r',
        result: {
          ok: true,
          value: {
            routedHost: p.scope.targetHostId,
            receivedMethod: p.method,
            receivedPayload: p.payload,
            agentId: createVirtualSessionId(p.scope.targetHostId, p.scope.sessionId),
          },
        },
      })
    }
    if (parsed.method === 'peerHost/request') {
      const p = parsed.payload as { peerHostId: string; path: string; body: string }
      const inner = JSON.parse(p.body) as { method: string; payload: Record<string, unknown> }
      return Response.json({
        type: 'server-response',
        rpcId: 'r',
        result: {
          ok: true,
          value: {
            status: 200,
            headers: [['content-type', 'application/json']],
            body: JSON.stringify({
              type: 'server-response',
              rpcId: 'inner',
              result: {
                ok: true,
                value: {
                  routedHost: p.peerHostId,
                  path: p.path,
                  innerPayload: inner.payload,
                },
              },
            }),
          },
        },
      })
    }
    // Local host response
    return Response.json({
      type: 'server-response',
      rpcId: 'r',
      result: {
        ok: true,
        value: {
          routedHost: 'local',
          receivedMethod: parsed.method,
          receivedPayload: parsed.payload,
          sessionId: (parsed.payload as { args?: { workspaceFileScopeId?: string } })?.args?.workspaceFileScopeId ?? 'anchor-local',
        },
      },
    })
  }) as typeof fetch

  resetCrossHostClientStores()
  const projection = createPeerHostNativeProjection()
  const transport = createPeerHostPageTransport(projection)

  try {
    const aggregate: readonly AggregateHostResult[] = [
      {
        hostId: 'local',
        targetHostId: null,
        hostLabel: 'Local',
        availability: 'ready',
        errorCode: null,
        workspaces: [{
          key: 'local:ws-local',
          hostId: 'local',
          targetHostId: null,
          workspaceId: 'ws-local',
          displayName: 'Local App',
          path: '/local/app',
          hostLabel: 'Local',
          availability: 'ready',
          sessions: [],
        }],
      },
      {
        hostId: 'local',
        targetHostId: 'peer-1',
        hostLabel: 'Peer 1',
        availability: 'ready',
        errorCode: null,
        workspaces: [{
          key: 'peer-1:ws-p1',
          hostId: 'local',
          targetHostId: 'peer-1',
          workspaceId: 'ws-p1',
          displayName: 'Peer 1 Repo',
          path: '/srv/p1',
          hostLabel: 'Peer 1',
          availability: 'ready',
          sessions: [],
        }],
      },
      {
        hostId: 'local',
        targetHostId: 'peer-2',
        hostLabel: 'Peer 2',
        availability: 'ready',
        errorCode: null,
        workspaces: [{
          key: 'peer-2:ws-p2',
          hostId: 'local',
          targetHostId: 'peer-2',
          workspaceId: 'ws-p2',
          displayName: 'Peer 2 Repo',
          path: '/srv/p2',
          hostLabel: 'Peer 2',
          availability: 'ready',
          sessions: [],
        }],
      },
    ]
    transport.setAggregate(aggregate)

    const bindPeerWLocalA: CrossHostSessionBinding = {
      bindingId: 'b-p1-local',
      agentHostId: 'local',
      agentSessionId: 'local-sess-1',
      agentScratchWorkspaceId: 'scratch-local-1',
      agentScratchCwd: '/tmp/s1',
      uiSessionId: 'local-sess-1',
      workspaceHostId: 'peer-1',
      workspaceId: 'ws-p1',
      workspacePath: '/srv/p1',
      workspacePlatform: 'linux',
      workspaceAnchorSessionId: 'anchor-p1',
      createdAt: 1,
      updatedAt: 1,
    }
    const bindLocalWPeerA: CrossHostSessionBinding = {
      bindingId: 'b-local-p2',
      agentHostId: 'peer-2',
      agentSessionId: 'p2-sess-1',
      agentScratchWorkspaceId: 'scratch-p2-1',
      agentScratchCwd: '/tmp/s2',
      uiSessionId: createVirtualSessionId('peer-2', 'p2-sess-1'),
      workspaceHostId: 'local',
      workspaceId: 'ws-local',
      workspacePath: '/local/app',
      workspacePlatform: 'darwin',
      workspaceAnchorSessionId: 'anchor-local',
      createdAt: 1,
      updatedAt: 1,
    }
    const bindPeer1WPeer2A: CrossHostSessionBinding = {
      bindingId: 'b-p1-p2',
      agentHostId: 'peer-2',
      agentSessionId: 'p2-sess-2',
      agentScratchWorkspaceId: 'scratch-p2-2',
      agentScratchCwd: '/tmp/s3',
      uiSessionId: createVirtualSessionId('peer-2', 'p2-sess-2'),
      workspaceHostId: 'peer-1',
      workspaceId: 'ws-p1',
      workspacePath: '/srv/p1',
      workspacePlatform: 'linux',
      workspaceAnchorSessionId: 'anchor-p1',
      createdAt: 1,
      updatedAt: 1,
    }
    transport.setCrossHostBindings([bindPeerWLocalA, bindLocalWPeerA, bindPeer1WPeer2A])

    // --- Topology 1: Peer 1 Workspace + Local Agent ---
    // Agent Plane -> Local Host
    assert.equal(transport.matchesScope({ args: { sessionId: 'local-sess-1' } }, 'session/prompt'), false)
    const t1Prompt = await transport.hooks.rpc!({
      method: 'session/prompt',
      payload: { channel: '/api', payload: { args: { sessionId: 'local-sess-1', text: 'hi' } } },
    }) as { ok: boolean; value: { routedHost: string } }
    assert.equal(t1Prompt.ok, true)
    assert.equal(t1Prompt.value.routedHost, 'local')

    // Workspace Plane (Files & Terminal & Debug) -> Peer 1 with anchor rewrite & response restoration!
    assert.equal(transport.matchesScope({ args: { agentId: 'local-sess-1' } }, 'codingnsTerminal/environment'), true)
    const t1Term = await transport.hooks.rpc!({
      method: 'codingnsTerminal/environment',
      payload: { channel: '/api', payload: { args: { agentId: 'local-sess-1' } } },
    }) as { ok: boolean; value: { routedHost: string; agentId: string; receivedPayload: { args: { agentId: string } } } }
    assert.equal(t1Term.ok, true)
    assert.equal(t1Term.value.routedHost, 'peer-1')
    const lastWireTerm = calls.at(-1)!.body as { payload: { args: { agentId: string } } }
    assert.equal(lastWireTerm.payload.args.agentId, createVirtualSessionId('peer-1', 'anchor-p1'))
    assert.equal(t1Term.value.agentId, 'local-sess-1')

    const t1Debug = await transport.hooks.rpc!({
      method: 'debug/runtime/list',
      payload: { channel: '/codingns', payload: { workspaceId: createVirtualWorkspaceId('peer-1', 'ws-p1'), sessionId: 'local-sess-1', generation: 1 } },
    }) as { ok: boolean; value: { routedHost: string; innerPayload: { workspaceId: string; sessionId: string } } }
    assert.equal(t1Debug.ok, true)
    assert.equal(t1Debug.value.routedHost, 'peer-1')
    const lastWireDebug = JSON.parse(String((calls.at(-1)!.body as { body: string }).body)) as { payload: { workspaceId: string; sessionId: string } }
    assert.equal(lastWireDebug.payload.workspaceId, 'ws-p1')
    assert.equal(lastWireDebug.payload.sessionId, 'anchor-p1')
    assert.equal(t1Debug.value.innerPayload.sessionId, 'local-sess-1')

    // --- Topology 2: Local Workspace + Peer 2 Agent ---
    // Agent Plane -> Peer 2
    assert.equal(transport.matchesScope({ args: { sessionId: bindLocalWPeerA.uiSessionId } }, 'session/prompt'), true)
    const t2Prompt = await transport.hooks.rpc!({
      method: 'session/prompt',
      payload: { channel: '/api', payload: { args: { sessionId: bindLocalWPeerA.uiSessionId, text: 'hello' } } },
    }) as { ok: boolean; value: { routedHost: string } }
    assert.equal(t2Prompt.ok, true)
    assert.equal(t2Prompt.value.routedHost, 'peer-2')

    // Workspace Plane -> Local Host (rewriting virtual session ID -> anchor-local, and restoring on response!)
    assert.equal(transport.matchesScope({ args: { workspaceFileScopeId: bindLocalWPeerA.uiSessionId } }, 'workspaceFiles/read'), true)
    const t2File = await transport.hooks.rpc!({
      method: 'workspaceFiles/read',
      payload: { channel: '/api', payload: { args: { workspaceFileScopeId: bindLocalWPeerA.uiSessionId, path: 'README.md' } } },
    }) as { ok: boolean; value: { routedHost: string; sessionId: string; receivedPayload: { args: { workspaceFileScopeId: string } } } }
    assert.equal(t2File.ok, true)
    assert.equal(t2File.value.routedHost, 'local')
    const lastWireFile = calls.at(-1)!.body as { args: { workspaceFileScopeId: string } }
    assert.equal(lastWireFile.args.workspaceFileScopeId, 'anchor-local')
    assert.equal(t2File.value.sessionId, bindLocalWPeerA.uiSessionId)

    // --- Topology 3: Peer 1 Workspace + Peer 2 Agent ---
    const t3Prompt = await transport.hooks.rpc!({
      method: 'session/prompt',
      payload: { channel: '/api', payload: { args: { sessionId: bindPeer1WPeer2A.uiSessionId } } },
    }) as { ok: boolean; value: { routedHost: string } }
    assert.equal(t3Prompt.value.routedHost, 'peer-2')

    const t3File = await transport.hooks.rpc!({
      method: 'workspaceFiles/read',
      payload: { channel: '/api', payload: { args: { workspaceFileScopeId: bindPeer1WPeer2A.uiSessionId, path: 'a.ts' } } },
    }) as { ok: boolean; value: { routedHost: string } }
    assert.equal(t3File.value.routedHost, 'peer-1')

    // --- Offline Workspace Host W must NOT fall back to local ---
    transport.setAggregate([aggregate[0]!, aggregate[2]!]) // peer-1 disappears!
    const offlineFile = await transport.hooks.rpc!({
      method: 'workspaceFiles/read',
      payload: { channel: '/api', payload: { args: { workspaceFileScopeId: 'local-sess-1', path: 'a.ts' } } },
    }) as { ok: boolean; error?: { code?: string } }
    assert.equal(offlineFile.ok, false)
    assert.equal(offlineFile.error?.code, 'PEER_HOST_UNREACHABLE')
  } finally {
    transport.dispose()
    resetCrossHostClientStores()
    globalThis.fetch = originalFetch
  }
})
