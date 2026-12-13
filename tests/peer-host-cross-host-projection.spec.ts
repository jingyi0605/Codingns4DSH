import assert from 'node:assert/strict'
import test from 'node:test'
import { createVirtualSessionId, createVirtualWorkspaceId } from '../src/shared/contracts/peer-host.js'
import type { CrossHostSessionBinding } from '../src/shared/contracts/cross-host-agent.js'
import { createPeerHostNativeProjection } from '../src/client/peer-host-native-projection.js'
import { installPeerHostNativeStoreProjection } from '../src/client/peer-host-native-store-projection.js'
import { createPeerHostPageTransport } from '../src/client/features/peer-host.js'
import {
  isCrossHostBlankSession,
  resetCrossHostClientStores,
  rewriteCrossHostAgentSessionDirectory,
  rewriteCrossHostWorkspacePayload,
  setCrossHostBindings,
  setCrossHostLocalHiddenResources,
  upsertCrossHostBinding,
} from '../src/client/cross-host-bindings-store.js'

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

test('cross-host transport synthesizes blank:true for newly created sessions, routes cli/catalog to PeerHost, and isolates local session/create', async () => {
  resetCrossHostClientStores()
  const originalFetch = globalThis.fetch
  const fetchCalls: Array<{ readonly url: string; readonly method: string; readonly payload: unknown }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { method?: string; payload?: unknown } : {}
    fetchCalls.push({ url, method: parsed.method ?? '', payload: parsed.payload })
    if (url.endsWith('/api/session/list')) {
      return new Response(JSON.stringify({ result: { ok: true, value: { items: [] } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/codingns/peerHost/request')) {
      const req = parsed.payload as { path?: string; body?: string }
      if (req.path === '/api/codingns/cli/catalog') {
        const inner = JSON.parse(req.body ?? '{}') as { payload?: { sessionId?: string } }
        return new Response(JSON.stringify({
          result: {
            ok: true,
            value: {
              status: 200,
              body: JSON.stringify({
                result: {
                  ok: true,
                  value: [{ id: 'claude-code', name: `Peer Claude (${inner.payload?.sessionId ?? ''})`, installed: true, enabled: true, version: '1.0', command: 'claude' }],
                },
              }),
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    if (url.endsWith('/codingns/peerHost/native')) {
      return new Response(JSON.stringify({ result: { ok: true, value: { accepted: true } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/api/session/create')) {
      return new Response(JSON.stringify({ result: { ok: true, value: { sessionId: 'fresh-local-session' } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ result: { ok: true, value: {} } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const transport = createPeerHostPageTransport()
  try {
    const existingBinding: CrossHostSessionBinding = {
      bindingId: 'b-existing',
      agentHostId: 'peer-1',
      agentSessionId: 'p1-existing',
      agentScratchWorkspaceId: 'scratch-old',
      agentScratchCwd: '/tmp/scratch-old',
      uiSessionId: createVirtualSessionId('peer-1', 'p1-existing'),
      workspaceHostId: 'local',
      workspaceId: 'ws-local',
      workspacePath: '/local/app',
      workspacePlatform: 'darwin',
      workspaceAnchorSessionId: 'anchor-local',
      createdAt: 1,
      updatedAt: 1,
    }
    const freshBinding: CrossHostSessionBinding = {
      bindingId: 'b-fresh',
      agentHostId: 'peer-1',
      agentSessionId: 'p1-fresh',
      agentScratchWorkspaceId: 'scratch-fresh',
      agentScratchCwd: '/tmp/scratch-fresh',
      uiSessionId: createVirtualSessionId('peer-1', 'p1-fresh'),
      workspaceHostId: 'local',
      workspaceId: 'ws-local',
      workspacePath: '/local/app',
      workspacePlatform: 'darwin',
      workspaceAnchorSessionId: 'anchor-local',
      createdAt: 2,
      updatedAt: 2,
    }

    setCrossHostBindings([existingBinding])
    upsertCrossHostBinding(freshBinding, { blank: true })

    // 1. Fresh cross-host session is synthesized with blank:true; pre-existing binding stays blank:false.
    const list1 = await transport.hooks.rpc!<{ ok: boolean; value: { items: Array<{ sessionId: string; blank: boolean }> } }>({
      method: 'session/list',
      payload: { channel: '/api', payload: {} },
    })
    assert.equal(list1.ok, true)
    assert.equal(list1.value.items.find((item) => item.sessionId === freshBinding.uiSessionId)?.blank, true)
    assert.equal(list1.value.items.find((item) => item.sessionId === existingBinding.uiSessionId)?.blank, false)

    // 2. cli/catalog with the virtual cross-host sessionId routes to peer-1 with rewritten agentSessionId.
    const catalog = await transport.hooks.rpc!<{ ok: boolean; value: Array<{ id: string; name: string }> }>({
      method: 'cli/catalog',
      payload: { channel: '/codingns', payload: { sessionId: freshBinding.uiSessionId } },
    })
    assert.equal(catalog.ok, true)
    assert.equal(catalog.value[0]?.name, 'Peer Claude (p1-fresh)')
    assert.equal(transport.matchesScope({ sessionId: freshBinding.uiSessionId }, 'cli/catalog'), true)

    // 3. Local session/create carrying a blank cross-host sessionId candidate stays local (never hijacked/rejected).
    assert.equal(
      transport.matchesScope({ args: { request: { workspaceId: 'ws-local', sessionId: freshBinding.uiSessionId } } }, 'session/create'),
      false,
    )
    const createdLocal = await transport.hooks.rpc!<{ ok: boolean; value: { sessionId: string } }>({
      method: 'session/create',
      payload: { channel: '/api', payload: { args: { request: { workspaceId: 'ws-local', sessionId: freshBinding.uiSessionId } } } },
    })
    assert.equal(createdLocal.ok, true)
    assert.equal(createdLocal.value.sessionId, 'fresh-local-session')

    // 4. Sending session/prompt clears provisional blank state for subsequent session/list refreshes.
    assert.equal(isCrossHostBlankSession(freshBinding.uiSessionId), true)
    await transport.hooks.rpc!({
      method: 'session/prompt',
      payload: { channel: '/api', payload: { args: { sessionId: freshBinding.uiSessionId, prompt: 'hi' } } },
    })
    assert.equal(isCrossHostBlankSession(freshBinding.uiSessionId), false)
    const list2 = await transport.hooks.rpc!<{ ok: boolean; value: { items: Array<{ sessionId: string; blank: boolean }> } }>({
      method: 'session/list',
      payload: { channel: '/api', payload: {} },
    })
    assert.equal(list2.value.items.find((item) => item.sessionId === freshBinding.uiSessionId)?.blank, false)

    // 5. Agent-Plane directory metadata (Windows backslash/forward-slash scratch cwd) rewrites to bound workspacePath.
    const winBinding: CrossHostSessionBinding = {
      ...freshBinding,
      agentScratchCwd: 'C:\\Users\\jackson\\.config\\codingns4dsh\\cross-host-cwd\\b-fresh',
      workspacePath: '/Volumes/MacData/Users/jackson/Code/TEST',
    }
    const rewrittenPage = rewriteCrossHostAgentSessionDirectory({
      header: { id: winBinding.uiSessionId, cwd: 'C:\\Users\\jackson\\.config\\codingns4dsh\\cross-host-cwd\\b-fresh' },
      projections: {
        asOfSeq: 2,
        values: {
          workingDirectory: 'c:/Users/jackson/.config/codingns4dsh/cross-host-cwd/b-fresh/',
          title: '对话测试',
        },
      },
      patch: { key: 'workingDirectory', value: 'C:\\Users\\jackson\\.config\\codingns4dsh\\cross-host-cwd\\b-fresh' },
    }, winBinding) as {
      header: { cwd: string }
      projections: { values: { workingDirectory: string; title: string } }
      patch: { key: string; value: string }
    }
    assert.equal(rewrittenPage.header.cwd, '/Volumes/MacData/Users/jackson/Code/TEST')
    assert.equal(rewrittenPage.projections.values.workingDirectory, '/Volumes/MacData/Users/jackson/Code/TEST')
    assert.equal(rewrittenPage.projections.values.title, '对话测试')
    assert.equal(rewrittenPage.patch.value, '/Volumes/MacData/Users/jackson/Code/TEST')

    const rewrittenWsReq = rewriteCrossHostWorkspacePayload({
      args: { sessionId: winBinding.uiSessionId, path: 'C:\\Users\\jackson\\.config\\codingns4dsh\\cross-host-cwd\\b-fresh' },
    }, winBinding) as { args: { sessionId: string; path: string } }
    assert.equal(rewrittenWsReq.args.sessionId, winBinding.workspaceAnchorSessionId)
    assert.equal(rewrittenWsReq.args.path, '/Volumes/MacData/Users/jackson/Code/TEST')
  } finally {
    transport.dispose()
    globalThis.fetch = originalFetch
    resetCrossHostClientStores()
  }
})

test('PeerHost local UI hides hosted hub-relay sessions & legacy scratch workspaces by path, and Hub hydrates live binding metadata', async () => {
  resetCrossHostClientStores()
  const listeners = new Set<() => void>()
  const workspaceListStore = {
    getSnapshot: () => ({
      items: [
        { workspaceId: 'ws-normal', path: 'C:\\Code\\GCAC', title: 'GCAC', sessionIds: ['normal-1'] },
        {
          workspaceId: 'ws-legacy-uuid',
          path: 'c:/Users/jackson/.config/codingns4dsh/stage0-020/cross-host-cwd/61d79e2c',
          title: '61d79e2c',
          sessionIds: ['hosted-relay-sess'],
        },
      ],
      archivedSessionIds: ['local-anchor-sess'],
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const fakeUiContext = {
    get: (name: string) => (name === 'workspaces' ? { list: workspaceListStore } : undefined),
  } as unknown as Parameters<typeof installPeerHostNativeStoreProjection>[0]['uiContext']
  const projection = createPeerHostNativeProjection()
  const dispose = installPeerHostNativeStoreProjection({ uiContext: fakeUiContext, projection })

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({
    result: {
      ok: true,
      value: {
        items: [
          { sessionId: 'normal-1', cwd: 'C:\\Code\\GCAC', blank: false },
          { sessionId: 'hosted-relay-sess', cwd: 'C:\\Users\\jackson\\.config\\codingns4dsh\\stage0-020\\cross-host-cwd\\61d79e2c', blank: false },
          { sessionId: 'local-anchor-sess', cwd: 'C:\\Code\\GCAC', blank: true },
        ],
      },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch

  const transport = createPeerHostPageTransport(projection)
  try {
    // 1. Even with zero Hub bindings, PeerHost hides its hosted hub-relay sessions and legacy scratch workspace paths.
    setCrossHostLocalHiddenResources({
      sessionIds: ['hosted-relay-sess', 'local-anchor-sess'],
      workspaceIds: [],
      workspacePaths: ['C:\\Users\\jackson\\.config\\codingns4dsh\\stage0-020\\cross-host-cwd\\61d79e2c'],
    })
    const mergedWorkspaces = workspaceListStore.getSnapshot() as {
      items: Array<{ workspaceId: string }>
      archivedSessionIds: string[]
    }
    assert.deepEqual(mergedWorkspaces.items.map((w) => w.workspaceId), ['ws-normal'])
    assert.deepEqual(mergedWorkspaces.archivedSessionIds, [])

    const listOnPeer = await transport.hooks.rpc!<{ ok: boolean; value: { items: Array<{ sessionId: string }> } }>({
      method: 'session/list',
      payload: { channel: '/api', payload: {} },
    })
    assert.deepEqual(listOnPeer.value.items.map((s) => s.sessionId), ['normal-1'])

    // 2. On Hub, hydrated cross-host binding metadata populates title, updatedAt, and running instead of hardcoded nulls.
    const hydratedBinding: CrossHostSessionBinding = {
      bindingId: 'b-hydrated',
      agentHostId: 'peer-win',
      agentSessionId: 'win-sess-1',
      agentScratchWorkspaceId: '',
      agentScratchCwd: 'C:\\scratch\\b-hydrated',
      uiSessionId: createVirtualSessionId('peer-win', 'win-sess-1'),
      workspaceHostId: 'local',
      workspaceId: 'ws-normal',
      workspacePath: '/Volumes/MacData/Users/jackson/Code/TEST',
      workspacePlatform: 'darwin',
      workspaceAnchorSessionId: 'local-anchor-sess',
      sessionTitle: '列出当前目录文件',
      sessionUpdatedAt: 1_797_095_000_000,
      sessionRunning: true,
      sessionBlank: false,
      sessionAdapterId: 'codex',
      createdAt: 1,
      updatedAt: 1,
    }
    setCrossHostBindings([hydratedBinding])
    transport.setCrossHostBindings([hydratedBinding])
    const listOnHub = await transport.hooks.rpc!<{
      ok: boolean
      value: { items: Array<{ sessionId: string; updatedAt: number; running: boolean; blank: boolean; projections?: { values?: { title?: string | null } } }> }
    }>({
      method: 'session/list',
      payload: { channel: '/api', payload: {} },
    })
    const synth = listOnHub.value.items.find((item) => item.sessionId === hydratedBinding.uiSessionId)
    assert.ok(synth !== undefined)
    assert.equal(synth.projections?.values?.title, '列出当前目录文件')
    assert.equal(synth.updatedAt, 1_797_095_000_000)
    assert.equal(synth.running, true)
    assert.equal(synth.blank, false)
  } finally {
    transport.dispose()
    dispose()
    globalThis.fetch = originalFetch
    resetCrossHostClientStores()
  }
})

test('installPeerHostNativeStoreProjection notifies pre-existing ClientWorkspaceModel subscribers on cross-host reload hydration', async () => {
  resetCrossHostClientStores()
  const baseSnapshot = {
    items: [
      { workspaceId: 'ws-local', path: '/Volumes/MacData/Users/jackson/Code/TEST', title: 'TEST', sessionIds: ['local-1'] },
    ],
    archivedSessionIds: [],
  }
  const listeners = new Set<() => void>()
  let invalidateCount = 0
  const modelLikeStore = {
    listeners,
    getSnapshot: () => baseSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    invalidate: () => {
      invalidateCount += 1
      for (const listener of [...listeners]) listener()
    },
  }

  // Simulate dsh-client-ui-workspace subscribing BEFORE codingns4dsh mounts peerHostFeature.
  let preExistingCalls = 0
  let preExistingSeenSessionIds: string[] = []
  modelLikeStore.subscribe(() => {
    preExistingCalls += 1
    const snap = modelLikeStore.getSnapshot() as { items: Array<{ workspaceId: string; sessionIds: string[] }> }
    preExistingSeenSessionIds = snap.items[0]?.sessionIds ?? []
  })

  // Simulate workspaces becoming available via uiContext.inject(['workspaces'], ...).
  let injectCallback: ((scope: unknown) => void) | undefined
  let workspacesReady = false
  const delayedUiContext = {
    get: (name: string) => (workspacesReady && name === 'workspaces' ? { list: modelLikeStore } : undefined),
    inject: (deps: readonly string[], cb: (scope: unknown) => void) => {
      assert.deepEqual(deps, ['workspaces'])
      injectCallback = cb
      return { dispose: () => { injectCallback = undefined } }
    },
  } as unknown as Parameters<typeof installPeerHostNativeStoreProjection>[0]['uiContext']

  const projection = createPeerHostNativeProjection()
  const dispose = installPeerHostNativeStoreProjection({ uiContext: delayedUiContext, projection })
  try {
    workspacesReady = true
    assert.ok(injectCallback !== undefined)
    injectCallback!(delayedUiContext)

    let postInstallCalls = 0
    const unsubPost = modelLikeStore.subscribe(() => {
      postInstallCalls += 1
    })

    const binding: CrossHostSessionBinding = {
      bindingId: 'b-reload',
      agentHostId: 'peer-win',
      agentSessionId: 'win-sess-reload',
      agentScratchWorkspaceId: '',
      agentScratchCwd: 'C:\\scratch\\b-reload',
      uiSessionId: createVirtualSessionId('peer-win', 'win-sess-reload'),
      workspaceHostId: 'local',
      workspaceId: 'ws-local',
      workspacePath: '/Volumes/MacData/Users/jackson/Code/TEST',
      workspacePlatform: 'darwin',
      workspaceAnchorSessionId: 'anchor-local',
      createdAt: 1,
      updatedAt: 1,
    }
    setCrossHostBindings([binding])

    assert.equal(invalidateCount, 1)
    assert.equal(preExistingCalls, 1)
    assert.equal(postInstallCalls, 1)
    assert.deepEqual(preExistingSeenSessionIds, ['local-1', binding.uiSessionId])
    unsubPost()
  } finally {
    dispose()
    resetCrossHostClientStores()
  }
})

test('cross-host transport filters ghost virtual IDs from local session/list, matches address payloads, and routes permissionPresets/set with localHostId', async () => {
  resetCrossHostClientStores()
  const originalFetch = globalThis.fetch
  const nativeCalls: Array<{ method: string; scope: { hostId: string; targetHostId: string | null } }> = []
  const binding: CrossHostSessionBinding = {
    bindingId: 'b-ghost-fix',
    agentHostId: 'peer-win',
    agentSessionId: 'win-sess-99',
    agentScratchWorkspaceId: '',
    agentScratchCwd: 'C:\\Users\\jackson\\.config\\codingns4dsh\\stage0-020\\cross-host-cwd\\b-ghost-fix',
    uiSessionId: createVirtualSessionId('peer-win', 'win-sess-99'),
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: '/Volumes/MacData/Users/jackson/Code/TEST',
    workspacePlatform: 'darwin',
    workspaceAnchorSessionId: 'anchor-local',
    sessionTitle: '对话测试',
    sessionUpdatedAt: 1_797_099_000_000,
    sessionRunning: false,
    sessionBlank: false,
    sessionAdapterId: 'codex',
    createdAt: 1,
    updatedAt: 1,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { payload?: Record<string, unknown> } : {}
    if (url.endsWith('/api/session/list')) {
      return new Response(JSON.stringify({
        result: {
          ok: true,
          value: {
            items: [
              // Simulate a stale leaked ghost session in local DSH store with wrong cwd & no title.
              {
                sessionId: binding.uiSessionId,
                updatedAt: 100,
                agentAvailable: false,
                running: false,
                blank: false,
                cwd: '/Volumes/MacData/Users/jackson/Code/CodingNS/data/dsh-codingns',
              },
              { sessionId: 'real-local-1', updatedAt: 200, agentAvailable: true, running: false, blank: false, cwd: '/Volumes/MacData/Users/jackson/Code/TEST' },
            ],
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/codingns/peerHost/native')) {
      nativeCalls.push({
        method: String(body.payload?.method ?? ''),
        scope: body.payload?.scope as { hostId: string; targetHostId: string | null },
      })
      return new Response(JSON.stringify({ result: { ok: true, value: { ok: true } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ result: { ok: true, value: {} } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const transport = createPeerHostPageTransport()
  try {
    setCrossHostBindings([binding])
    transport.setCrossHostBindings([binding], 'local-host')

    // 1. Ghost local virtual-ID entry is filtered out and replaced by synthesized binding metadata.
    const listRes = await transport.hooks.rpc!<{
      ok: boolean
      value: { items: Array<{ sessionId: string; cwd?: string; agentAvailable?: boolean; projections?: { values?: { title?: string | null } } }> }
    }>({
      method: 'session/list',
      payload: { channel: '/api', payload: {} },
    })
    const entry = listRes.value.items.find((item) => item.sessionId === binding.uiSessionId)
    assert.ok(entry !== undefined)
    assert.equal(entry.agentAvailable, true)
    assert.equal(entry.cwd, '/Volumes/MacData/Users/jackson/Code/TEST')
    assert.equal(entry.projections?.values?.title, '对话测试')

    // 2. DSH 0.3.0-rc.1 `session/follow` payload using `{ args: { request: { address: { sessionId } } } }` matches binding.
    assert.equal(
      transport.matchesScope({ args: { request: { address: { sessionId: binding.uiSessionId } } } }, 'session/follow'),
      true,
    )

    // 3. `permissionPresets/set` routes to PeerHost with real `local-host` hostId before aggregate() runs.
    const permPayload = { args: { request: { sessionId: binding.uiSessionId, preset: 'danger-full-access' } } }
    assert.equal(transport.matchesScope(permPayload, 'permissionPresets/set'), true)
    const permRes = await transport.hooks.rpc!<{ ok: boolean }>({
      method: 'permissionPresets/set',
      payload: { channel: '/api', payload: permPayload },
    })
    assert.equal(permRes.ok, true)
    assert.equal(nativeCalls.length, 1)
    assert.equal(nativeCalls[0]?.method, 'permissionPresets/set')
    assert.equal(nativeCalls[0]?.scope.hostId, 'local-host')
    assert.equal(nativeCalls[0]?.scope.targetHostId, 'peer-win')
  } finally {
    transport.dispose()
    globalThis.fetch = originalFetch
    resetCrossHostClientStores()
  }
})

test('W=peer A=local reconciles pre-seeded ProjectionStore workingDirectory and routes workspace plane with real localHostId', async () => {
  resetCrossHostClientStores()
  const originalFetch = globalThis.fetch
  const nativeCalls: Array<{ method: string; scope: { hostId: string; targetHostId: string | null } }> = []
  const binding: CrossHostSessionBinding = {
    bindingId: '5f194d06-5d1d-4821-b46a-077f0c9f8ff1',
    agentHostId: 'local',
    agentSessionId: 'session-local-w-peer',
    agentScratchWorkspaceId: '',
    agentScratchCwd: '/Volumes/MacData/Users/jackson/.config/codingns4dsh/stage0-020/cross-host-cwd/5f194d06-5d1d-4821-b46a-077f0c9f8ff1',
    uiSessionId: 'session-local-w-peer',
    workspaceHostId: 'peer-win',
    workspaceId: 'ws-win-atrust',
    workspacePath: 'C:\\Code\\atrust-manager',
    workspacePlatform: 'win32',
    workspaceAnchorSessionId: 'anchor-win-1',
    createdAt: 1,
    updatedAt: 1,
  }

  // Simulate DSH's SessionManager.projectionStores seeded by session/control BEFORE bindings hydrate.
  const rows = new Map<string, { kind: string; value: unknown; seq: number }>([
    ['workingDirectory', { kind: 'sequenced', value: binding.agentScratchCwd, seq: 5 }],
  ])
  const changedKeys: string[] = []
  const projectionStores = new Map([[binding.uiSessionId, { rows, changed: (k: string) => changedKeys.push(k) }]])
  const wsListeners = new Set<() => void>()
  const fakeUiContext = {
    get: (name: string) => {
      if (name === 'workspaces') {
        return {
          list: {
            listeners: wsListeners,
            getSnapshot: () => ({ items: [], archivedSessionIds: [] }),
            subscribe: (fn: () => void) => { wsListeners.add(fn); return () => wsListeners.delete(fn) },
            invalidate: () => { for (const fn of wsListeners) fn() },
          },
        }
      }
      if (name === 'sessions') return { manager: { projectionStores } }
      return undefined
    },
  } as unknown as Parameters<typeof installPeerHostNativeStoreProjection>[0]['uiContext']

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { payload?: Record<string, unknown> } : {}
    if (url.endsWith('/api/session/list')) {
      return new Response(JSON.stringify({
        result: {
          ok: true,
          value: {
            items: [
              {
                sessionId: binding.uiSessionId,
                cwd: binding.agentScratchCwd,
                projections: {
                  kind: 'sequenced',
                  asOfSeq: 5,
                  values: { workingDirectory: binding.agentScratchCwd, title: 'W2M test' },
                },
              },
            ],
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/codingns/peerHost/native')) {
      nativeCalls.push({
        method: String(body.payload?.method ?? ''),
        scope: body.payload?.scope as { hostId: string; targetHostId: string | null },
      })
      return new Response(JSON.stringify({ result: { ok: true, value: { entries: [] } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ result: { ok: true, value: {} } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const projection = createPeerHostNativeProjection()
  const disposeProjection = installPeerHostNativeStoreProjection({ uiContext: fakeUiContext, projection })
  const transport = createPeerHostPageTransport(projection)
  try {
    // 1. Before bindings hydrate, session/list strips scratch workingDirectory so ProjectionStore isn't poisoned.
    const unhydrated = await transport.hooks.rpc!<{
      ok: boolean
      value: { items: Array<{ sessionId: string; projections?: { values?: Record<string, unknown> } }> }
    }>({ method: 'session/list', payload: { channel: '/api', payload: {} } })
    assert.equal(unhydrated.value.items[0]?.projections?.values?.workingDirectory, undefined)
    assert.equal(unhydrated.value.items[0]?.projections?.values?.title, 'W2M test')

    // 2. Once bindings hydrate, pre-seeded ProjectionStore workingDirectory is reconciled in-place at seq 5.
    setCrossHostBindings([binding])
    transport.setCrossHostBindings([binding], 'local-host')
    assert.deepEqual(rows.get('workingDirectory'), { kind: 'sequenced', value: 'C:\\Code\\atrust-manager', seq: 5 })
    assert.deepEqual(changedKeys, ['workingDirectory'])

    // 3. Workspace-Plane RPC (`workspaceFiles/list`) uses real `local-host` hostId before aggregate() runs.
    const filesRes = await transport.hooks.rpc!<{ ok: boolean }>({
      method: 'workspaceFiles/list',
      payload: { channel: '/api', payload: { args: { workspaceFileScopeId: binding.uiSessionId, path: '.' } } },
    })
    assert.equal(filesRes.ok, true)
    assert.equal(nativeCalls.length, 1)
    assert.equal(nativeCalls[0]?.method, 'workspaceFiles/list')
    assert.equal(nativeCalls[0]?.scope.hostId, 'local-host')
    assert.equal(nativeCalls[0]?.scope.targetHostId, 'peer-win')
  } finally {
    transport.dispose()
    disposeProjection()
    globalThis.fetch = originalFetch
    resetCrossHostClientStores()
  }
})

test('orphaned cross-host-cwd scratch workspaces are always hidden from the sidebar even without active bindings', () => {
  resetCrossHostClientStores()
  const projection = createPeerHostNativeProjection()
  const baseSnapshot = {
    items: [
      { workspaceId: 'ws-orphan', title: 'fe80ec5c-184d-4fa2-8b7f-32e1e921b9e4', path: 'C:\\Users\\jackson\\.config\\codingns4dsh\\stage0-020\\cross-host-cwd\\fe80ec5c-184d-4fa2-8b7f-32e1e921b9e4', sessionIds: [] },
      { workspaceId: 'ws-real', title: 'atrust-manager', path: 'C:\\Code\\atrust-manager', sessionIds: ['s-1'] },
    ],
    archivedSessionIds: [],
  }
  const store = {
    listeners: new Set<() => void>(),
    getSnapshot() { return baseSnapshot },
    subscribe(listener: () => void) {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }
  const fakeUiContext = {
    get(name: string) { return name === 'workspaces' ? { list: store } : undefined },
  }
  const dispose = installPeerHostNativeStoreProjection({ uiContext: fakeUiContext, projection })
  try {
    const merged = store.getSnapshot() as { items: Array<{ workspaceId: string }> }
    assert.deepEqual(merged.items.map((w) => w.workspaceId), ['ws-real'])
  } finally {
    dispose()
    resetCrossHostClientStores()
  }
})
