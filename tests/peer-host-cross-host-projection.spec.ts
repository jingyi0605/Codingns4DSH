import assert from 'node:assert/strict'
import test from 'node:test'
import { createVirtualSessionId, createVirtualWorkspaceId } from '../src/shared/contracts/peer-host.js'
import type { CrossHostSessionBinding } from '../src/shared/contracts/cross-host-agent.js'
import { createPeerHostNativeProjection } from '../src/client/peer-host-native-projection.js'
import { installPeerHostNativeStoreProjection } from '../src/client/peer-host-native-store-projection.js'
import { resetCrossHostClientStores, setCrossHostBindings } from '../src/client/cross-host-bindings-store.js'

test('installPeerHostNativeStoreProjection projects cross-host sessions under target Workspace W and hides scratch workspaces + anchor sessions', () => {
  resetCrossHostClientStores()
  const listeners = new Set<() => void>()
  const baseSnapshot = {
    items: [
      {
        workspaceId: 'ws-local',
        path: '/local/app',
        title: 'Local App',
        sessionIds: ['local-normal', 'anchor-local'],
      },
      {
        workspaceId: 'scratch-local-1',
        path: '/tmp/scratch-1',
        title: 'CodingNS Cross-Host Scratch',
        sessionIds: ['local-cross-sess'],
      },
    ],
    archivedSessionIds: ['anchor-local'],
  }

  const workspaceListStore = {
    getSnapshot: () => baseSnapshot,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
  const fakeUiContext = {
    get(name: string) {
      if (name === 'workspaces') return { list: workspaceListStore }
      return undefined
    },
  } as never

  const projection = createPeerHostNativeProjection()
  projection.setAggregate([
    {
      hostId: 'local',
      targetHostId: null,
      hostLabel: 'Local',
      availability: 'ready',
      errorCode: null,
      workspaces: [],
    },
    {
      hostId: 'local',
      targetHostId: 'peer-1',
      hostLabel: 'Peer 1',
      availability: 'ready',
      errorCode: null,
      workspaces: [
        {
          key: 'peer-1:ws-p1',
          hostId: 'local',
          targetHostId: 'peer-1',
          workspaceId: 'ws-p1',
          displayName: 'Remote App',
          path: '/srv/remote-app',
          hostLabel: 'Peer 1',
          availability: 'ready',
          sessions: [
            {
              scope: { hostId: 'local', targetHostId: 'peer-1', workspaceId: 'ws-p1', sessionId: 'p1-normal', scopeGeneration: 0 },
              title: 'Remote Normal',
              status: 'idle',
              updatedAt: 100,
              blank: false,
            },
          ],
          archivedSessions: [
            {
              scope: { hostId: 'local', targetHostId: 'peer-1', workspaceId: 'ws-p1', sessionId: 'anchor-p1', scopeGeneration: 0 },
              title: '',
              status: 'idle',
              updatedAt: 50,
              blank: true,
            },
          ],
        },
      ],
    },
  ])

  const dispose = installPeerHostNativeStoreProjection({ uiContext: fakeUiContext, projection })
  try {
    const bindings: readonly CrossHostSessionBinding[] = [
      // Peer 1 workspace + Local Agent
      {
        bindingId: 'b-1',
        agentHostId: 'local',
        agentSessionId: 'local-cross-sess',
        agentScratchWorkspaceId: 'scratch-local-1',
        agentScratchCwd: '/tmp/scratch-1',
        uiSessionId: 'local-cross-sess',
        workspaceHostId: 'peer-1',
        workspaceId: 'ws-p1',
        workspacePath: '/srv/remote-app',
        workspacePlatform: 'linux',
        workspaceAnchorSessionId: 'anchor-p1',
        createdAt: 1,
        updatedAt: 1,
      },
      // Local workspace + Peer 2 Agent
      {
        bindingId: 'b-2',
        agentHostId: 'peer-2',
        agentSessionId: 'p2-cross-sess',
        agentScratchWorkspaceId: 'scratch-p2-1',
        agentScratchCwd: '/tmp/scratch-2',
        uiSessionId: createVirtualSessionId('peer-2', 'p2-cross-sess'),
        workspaceHostId: 'local',
        workspaceId: 'ws-local',
        workspacePath: '/local/app',
        workspacePlatform: 'darwin',
        workspaceAnchorSessionId: 'anchor-local',
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    setCrossHostBindings(bindings)

    const merged = workspaceListStore.getSnapshot() as {
      items: Array<{ workspaceId: string; sessionIds: string[] }>
      archivedSessionIds: string[]
    }

    // Internal scratch workspace is hidden!
    assert.equal(merged.items.some((item) => item.workspaceId === 'scratch-local-1'), false)

    // Local workspace has local-normal + Peer 2 cross-host session, and hides anchor-local!
    const localWs = merged.items.find((item) => item.workspaceId === 'ws-local')
    assert.ok(localWs !== undefined)
    assert.deepEqual(localWs.sessionIds, ['local-normal', createVirtualSessionId('peer-2', 'p2-cross-sess')])

    // Remote Peer 1 workspace has p1-normal + Local Agent cross-host session, and hides anchor-p1!
    const remoteWs = merged.items.find((item) => item.workspaceId === createVirtualWorkspaceId('peer-1', 'ws-p1'))
    assert.ok(remoteWs !== undefined)
    assert.ok(remoteWs.sessionIds.includes(createVirtualSessionId('peer-1', 'p1-normal')))
    assert.ok(remoteWs.sessionIds.includes('local-cross-sess'))
    assert.equal(remoteWs.sessionIds.includes(createVirtualSessionId('peer-1', 'anchor-p1')), false)

    // Archived list hides anchor sessions
    assert.equal(merged.archivedSessionIds.includes('anchor-local'), false)
    assert.equal(merged.archivedSessionIds.includes(createVirtualSessionId('peer-1', 'anchor-p1')), false)
  } finally {
    dispose()
    resetCrossHostClientStores()
  }
})
