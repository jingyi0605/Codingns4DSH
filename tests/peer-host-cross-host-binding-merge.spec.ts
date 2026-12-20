import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CrossHostCoordinator, normalizePeerBinding } from '../src/host/modules/peer-host/cross-host-coordinator.js'
import { CrossHostBindingStore } from '../src/host/modules/peer-host/cross-host-binding-store.js'
import { WorkspaceAnchorStore } from '../src/host/modules/peer-host/workspace-anchor-store.js'
import { CrossHostAgentRuntime } from '../src/host/modules/peer-host/cross-host-agent-runtime.js'
import { PeerWorkspaceToolExecutor } from '../src/host/modules/peer-host/peer-workspace-tool-executor.js'
import {
  InMemoryPeerHostRecordStore,
  PeerHostStore,
  type PeerHostCredentialStore,
  type PeerHostTokenRecord,
} from '../src/host/modules/peer-host/peer-host-store.js'
import { CROSS_HOST_CAPABILITY_ID, type CrossHostSessionBinding } from '../src/shared/contracts/cross-host-agent.js'
import { createVirtualSessionId, createVirtualWorkspaceId } from '../src/shared/contracts/peer-host.js'
import { createPeerHostPageTransport } from '../src/client/features/peer-host.js'
import { createPeerHostNativeProjection } from '../src/client/peer-host-native-projection.js'
import {
  resetCrossHostClientStores,
  setCrossHostBindings,
  setCrossHostLocalHiddenResources,
} from '../src/client/cross-host-bindings-store.js'

const binding: CrossHostSessionBinding = {
  bindingId: 'binding-1',
  agentHostId: 'local',
  agentSessionId: 'session-mac-1',
  agentScratchWorkspaceId: 'scratch-1',
  agentScratchCwd: '/tmp/scratch-1',
  uiSessionId: 'session-mac-1',
  workspaceHostId: 'peer-win',
  workspaceId: 'workspace-win',
  workspacePath: 'C:\\Code\\atrust-manager',
  workspacePlatform: 'win32',
  workspaceAnchorSessionId: 'anchor-win',
  createdAt: 1,
  updatedAt: 2,
}

test('normalizing a peer binding preserves the workspace and derives the local UI session ID', () => {
  const normalized = normalizePeerBinding({ ...binding, workspaceHostId: 'local' }, 'peer-mac', 'peer-win')
  assert.equal(normalized.agentHostId, 'peer-mac')
  assert.equal(normalized.workspaceHostId, 'peer-mac')
  assert.equal(normalized.uiSessionId, createVirtualSessionId('peer-mac', 'session-mac-1'))
})

test('a peer binding whose agent is the current Host becomes a direct local session', () => {
  const normalized = normalizePeerBinding({ ...binding, agentHostId: 'peer-mac', workspaceHostId: 'local' }, 'peer-win', 'peer-mac')
  assert.equal(normalized.agentHostId, 'local')
  assert.equal(normalized.workspaceHostId, 'peer-win')
  assert.equal(normalized.uiSessionId, 'session-mac-1')
})

test('a peer-relative alias is local when its agent session exists on the current Host', () => {
  const normalized = normalizePeerBinding(
    { ...binding, agentHostId: 'peer-mac-alias', workspaceHostId: 'local' },
    'peer-win',
    'local-host',
    {
      knownPeerHostIds: new Set(['peer-win']),
      localAgentSessionIds: new Set(['session-mac-1']),
    },
  )
  assert.equal(normalized.agentHostId, 'local')
  assert.equal(normalized.workspaceHostId, 'peer-win')
  assert.equal(normalized.uiSessionId, 'session-mac-1')
})

test('a peer-relative workspace host alias normalizes to local when the workspace exists on the current Host', () => {
  const normalized = normalizePeerBinding(
    { ...binding, agentHostId: 'local', workspaceHostId: 'peer-win-alias-on-mac' },
    'peer-mac',
    'local-host',
    {
      knownPeerHostIds: new Set(['peer-mac']),
      isLocalWorkspace: (workspaceId) => workspaceId === 'workspace-win',
    },
  )
  assert.equal(normalized.agentHostId, 'peer-mac')
  assert.equal(normalized.workspaceHostId, 'local')
  assert.equal(normalized.uiSessionId, createVirtualSessionId('peer-mac', 'session-mac-1'))
})

test('CrossHostCoordinator.listBindings merges peer bindings symmetrically, hydrates local adapters, and drops unroutable third-party peers', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'codingns-binding-merge-'))
  try {
    const creds = new Map<string, PeerHostTokenRecord>()
    const credStore: PeerHostCredentialStore = {
      async read(id) { return creds.get(id) ?? null },
      async write(id, value) { creds.set(id, value) },
      async clear(id) { creds.delete(id) },
    }
    const store = new PeerHostStore('local-host', new InMemoryPeerHostRecordStore(), credStore)
    const winPeer = await store.create({
      displayName: 'Win',
      route: { kind: 'lan', baseUrl: 'http://10.255.0.85:17892', normalizedOrigin: 'http://10.255.0.85:17892' },
    })
    await store.updateHandshake(winPeer.id, {
      status: 'ready',
      pluginId: '@jingyi0605/codingns4dsh',
      pluginVersion: '0.3.0-beta.1',
      dshVersion: '0.3.0-rc.1',
      apiCompatibility: 'peer-host-v1',
      fingerprint: 'fp-win',
      capabilities: [CROSS_HOST_CAPABILITY_ID],
      lastCheckedAt: Date.now(),
      lastErrorCode: null,
    })

    const bindingStore = new CrossHostBindingStore(join(baseDir, 'bindings.json'))
    await bindingStore.put({
      ...binding,
      bindingId: 'mac-initiated',
      agentHostId: 'local',
      agentSessionId: 'session-mac-direct',
      uiSessionId: 'session-mac-direct',
      workspaceHostId: winPeer.id,
      workspaceId: 'workspace-win',
    })

    const peerBindingsFromWin: readonly CrossHostSessionBinding[] = [
      {
        ...binding,
        bindingId: 'win-initiated-agy',
        agentHostId: 'win-peer-id-for-mac',
        agentSessionId: 'session-mac-relay-agy',
        uiSessionId: createVirtualSessionId('win-peer-id-for-mac', 'session-mac-relay-agy'),
        workspaceHostId: 'local',
        workspaceId: 'workspace-win',
      },
      {
        ...binding,
        bindingId: 'win-initiated-for-mac-workspace',
        agentHostId: 'local',
        agentSessionId: 'session-win-local',
        uiSessionId: 'session-win-local',
        workspaceHostId: 'win-peer-id-for-mac',
        workspaceId: 'workspace-mac-local',
        workspacePath: '/Users/test/TEST',
        workspacePlatform: 'darwin',
        workspaceAnchorSessionId: 'anchor-mac',
      },
      {
        ...binding,
        bindingId: 'win-to-unknown-third-host',
        agentHostId: 'local',
        agentSessionId: 'session-win-third',
        uiSessionId: 'session-win-third',
        workspaceHostId: 'peer-linux-unknown',
        workspaceId: 'workspace-linux',
        workspacePath: '/srv/linux',
        workspacePlatform: 'linux',
        workspaceAnchorSessionId: 'anchor-linux',
      },
    ]

    const coordinator = new CrossHostCoordinator({
      localHostId: 'local-host',
      localHostLabel: 'Mac',
      store,
      httpProxy: {
        async request(peerHostId, req) {
          assert.equal(peerHostId, winPeer.id)
          assert.equal(req.path, '/api/codingns/peerHost/listCrossHostBindings')
          return {
            status: 200,
            body: JSON.stringify({ result: { ok: true, value: { bindings: peerBindingsFromWin } } }),
          }
        },
      } as never,
      bindingStore,
      anchorStore: new WorkspaceAnchorStore(join(baseDir, 'anchors.json')),
      agentRuntime: new CrossHostAgentRuntime(baseDir),
      toolExecutor: new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: () => null, hostLabel: 'Mac' }),
      resolveLocalWorkspaceRoot: (workspaceId) => workspaceId === 'workspace-mac-local' ? '/Users/test/TEST' : null,
      readLocalAdapterMap: async () => [
        { sessionId: 'session-mac-direct', adapterId: 'dsh' },
        { sessionId: 'session-mac-relay-agy', adapterId: 'antigravity' },
      ],
      dshNativeDispatch: {
        async rpc(method) {
          if (method === 'session/list') {
            return {
              items: [
                { sessionId: 'session-mac-direct', updatedAt: 100, blank: false, projections: { values: { title: 'Mac direct' } } },
                { sessionId: 'session-mac-relay-agy', updatedAt: 200, blank: false, projections: { values: { title: '列出当前目录文件' } } },
              ],
            }
          }
          throw new Error(`unexpected method: ${method}`)
        },
        async stream() { throw new Error('unexpected stream') },
      },
    })

    const merged = await coordinator.listBindings(undefined, true)
    assert.equal(merged.length, 3)

    const direct = merged.find((item) => item.bindingId === 'mac-initiated')
    assert.equal(direct?.sessionAdapterId, 'dsh')
    assert.equal(direct?.sessionTitle, 'Mac direct')

    const relayAgy = merged.find((item) => item.bindingId === 'win-initiated-agy')
    assert.equal(relayAgy?.agentHostId, 'local')
    assert.equal(relayAgy?.workspaceHostId, winPeer.id)
    assert.equal(relayAgy?.uiSessionId, 'session-mac-relay-agy')
    assert.equal(relayAgy?.sessionAdapterId, 'antigravity')
    assert.equal(relayAgy?.sessionTitle, '列出当前目录文件')

    const forMacWs = merged.find((item) => item.bindingId === 'win-initiated-for-mac-workspace')
    assert.equal(forMacWs?.agentHostId, winPeer.id)
    assert.equal(forMacWs?.workspaceHostId, 'local')
    assert.equal(forMacWs?.uiSessionId, createVirtualSessionId(winPeer.id, 'session-win-local'))

    assert.equal(merged.find((item) => item.bindingId === 'win-to-unknown-third-host'), undefined)
    coordinator.dispose()
  } finally {
    await rm(baseDir, { recursive: true, force: true })
  }
})

test('decorateLocalSessionList keeps bound hub-relay sessions when target workspace is visible and hides them when unbound or hidden', () => {
  resetCrossHostClientStores()
  try {
    const projection = createPeerHostNativeProjection()
    const transport = createPeerHostPageTransport(projection)
    const relayBinding: CrossHostSessionBinding = {
      ...binding,
      bindingId: 'win-initiated-agy',
      agentHostId: 'local',
      agentSessionId: 'session-mac-relay-agy',
      agentScratchCwd: '/Users/test/.config/codingns4dsh/stage0-020/cross-host-cwd/win-initiated-agy',
      uiSessionId: 'session-mac-relay-agy',
      workspaceHostId: 'peer-win',
      workspaceId: 'workspace-win',
      workspacePath: 'C:\\Code\\atrust-manager',
      workspaceAnchorSessionId: 'anchor-win',
    }
    setCrossHostLocalHiddenResources({
      sessionIds: ['session-mac-relay-agy', 'session-unbound-relay', 'anchor-local'],
      workspaceIds: [],
      workspacePaths: [],
    })
    setCrossHostBindings([relayBinding])

    projection.setAggregate([
      {
        hostId: 'local-host',
        targetHostId: null,
        hostLabel: 'Mac',
        availability: 'ready',
        errorCode: null,
        workspaces: [],
      },
      {
        hostId: 'local-host',
        targetHostId: 'peer-win',
        hostLabel: 'Win',
        availability: 'ready',
        errorCode: null,
        workspaces: [
          {
            key: 'local-host:workspace-win',
            hostId: 'local-host',
            targetHostId: 'peer-win',
            workspaceId: 'workspace-win',
            displayName: 'atrust-manager',
            path: 'C:\\Code\\atrust-manager',
            hostLabel: 'Win',
            availability: 'ready',
            sessions: [],
          },
        ],
      },
    ])

    const rawSessionList = {
      ok: true,
      value: {
        items: [
          {
            sessionId: 'session-mac-relay-agy',
            cwd: '/Users/test/.config/codingns4dsh/stage0-020/cross-host-cwd/win-initiated-agy',
            updatedAt: 200,
            blank: false,
          },
          { sessionId: 'session-unbound-relay', cwd: '/tmp/scratch', updatedAt: 150, blank: false },
          { sessionId: 'anchor-local', cwd: '/Users/test/TEST', updatedAt: 100, blank: true },
        ],
      },
    }

    const decoratedVisible = transport.decorateLocalSessionList(rawSessionList) as {
      ok: boolean
      value: { items: Array<{ sessionId: string; cwd?: string }> }
    }
    const visibleIds = decoratedVisible.value.items.map((item) => item.sessionId)
    assert.deepEqual(visibleIds, ['session-mac-relay-agy'])
    assert.equal(decoratedVisible.value.items[0]?.cwd, 'C:\\Code\\atrust-manager')

    // When the remote workspace is no longer visible in the sidebar, do not leak its bound session into Unassigned.
    projection.setAggregate([
      {
        hostId: 'local-host',
        targetHostId: null,
        hostLabel: 'Mac',
        availability: 'ready',
        errorCode: null,
        workspaces: [],
      },
      {
        hostId: 'local-host',
        targetHostId: 'peer-win',
        hostLabel: 'Win',
        availability: 'ready',
        errorCode: null,
        workspaces: [],
      },
    ])
    const decoratedHiddenWs = transport.decorateLocalSessionList(rawSessionList) as {
      ok: boolean
      value: { items: Array<{ sessionId: string }> }
    }
    assert.deepEqual(decoratedHiddenWs.value.items.map((item) => item.sessionId), [])
    assert.equal(createVirtualWorkspaceId('peer-win', 'workspace-win'), 'codingns:peer-host:v1:workspace:peer-win:workspace-win')

    transport.dispose()
  } finally {
    resetCrossHostClientStores()
  }
})
