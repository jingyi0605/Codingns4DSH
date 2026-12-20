import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ALL_PEER_WORKSPACE_TOOL_NAMES,
  CROSS_HOST_CAPABILITY_ID,
  PEER_WORKSPACE_TOOL_SCHEMAS,
  buildCrossHostSystemPrompt,
  classifyPeerHostPlane,
  isPeerWorkspaceToolName,
  supportsCrossHostAdapter,
} from '../src/shared/contracts/cross-host-agent.js'
import { DSH_NATIVE_REMOTE_METHODS } from '../src/host/modules/peer-host/peer-host-native-protocol.js'
import { isPeerHostHttpRoute } from '../src/shared/peer-host-http-routes.js'
import {
  InMemoryPeerHostRecordStore,
  PeerHostStore,
  type PeerHostCredentialStore,
  type PeerHostTokenRecord,
} from '../src/host/modules/peer-host/peer-host-store.js'
import { PeerHostHandshakeService } from '../src/host/modules/peer-host/peer-host-handshake.js'

test('every DSH native remote method is explicitly classified into agent, workspace, or shared plane', () => {
  for (const method of DSH_NATIVE_REMOTE_METHODS) {
    const plane = classifyPeerHostPlane('/api', method)
    assert.ok(plane === 'agent' || plane === 'workspace' || plane === 'shared', `Unclassified native method: ${method}`)
  }
  assert.equal(classifyPeerHostPlane('/api', 'workspaceFiles/read'), 'workspace')
  assert.equal(classifyPeerHostPlane('/api', 'codingnsTerminal/create'), 'workspace')
  assert.equal(classifyPeerHostPlane('/api', 'terminal/create'), 'workspace')
  assert.equal(classifyPeerHostPlane('/api', 'session/prompt'), 'agent')
  assert.equal(classifyPeerHostPlane('/api', 'session/follow'), 'agent')
  assert.equal(classifyPeerHostPlane('/api', 'models/catalog'), 'agent')
  assert.equal(classifyPeerHostPlane('/codingns', 'fileManagement/read'), 'workspace')
  assert.equal(classifyPeerHostPlane('/codingns', 'git/status'), 'workspace')
  assert.equal(classifyPeerHostPlane('/codingns', 'debug/profile/launch'), 'workspace')
  assert.equal(classifyPeerHostPlane('/codingns', 'terminal/status'), 'workspace')
  assert.equal(classifyPeerHostPlane('/codingns', 'cli/catalog'), 'agent')
  assert.equal(classifyPeerHostPlane('/api', 'codingns/debug/runtime/list'), 'workspace')
  assert.equal(classifyPeerHostPlane('/api', 'codingns/cli/models'), 'agent')
  assert.equal(classifyPeerHostPlane('/codingns', 'unknown/action'), null)
})

test('cross-host HTTP proxy routes are strictly whitelisted for POST only', () => {
  const allowed = [
    '/api/codingns/peerHost/listCrossHostBindings',
    '/api/codingns/peerHost/ensureWorkspaceAnchor',
    '/api/codingns/peerHost/workspaceTool',
    '/api/codingns/peerHost/registerCrossHostSession',
    '/api/codingns/peerHost/unregisterCrossHostSession',
    '/api/codingns/peerHost/toolRelayPull',
    '/api/codingns/peerHost/toolRelayReply',
  ]
  for (const route of allowed) {
    assert.equal(isPeerHostHttpRoute('POST', route), true, `Expected POST ${route} to be allowed`)
    assert.equal(isPeerHostHttpRoute('GET', route), false, `Expected GET ${route} to be rejected`)
  }
  assert.equal(isPeerHostHttpRoute('POST', '/api/codingns/peerHost/workspaceToolAdmin'), false)
})

test('peer workspace tool schemas match tool names and adapter support rejects doubao', () => {
  assert.equal(PEER_WORKSPACE_TOOL_SCHEMAS.length, ALL_PEER_WORKSPACE_TOOL_NAMES.length)
  for (const schema of PEER_WORKSPACE_TOOL_SCHEMAS) {
    assert.equal(isPeerWorkspaceToolName(schema.name), true)
  }
  assert.equal(isPeerWorkspaceToolName('peer_workspace_unknown'), false)
  assert.equal(supportsCrossHostAdapter('dsh'), true)
  assert.equal(supportsCrossHostAdapter('claude-code'), true)
  assert.equal(supportsCrossHostAdapter('codex'), true)
  assert.equal(supportsCrossHostAdapter('doubao'), false)
  assert.equal(supportsCrossHostAdapter(''), false)

  const prompt = buildCrossHostSystemPrompt({
    workspaceHostLabel: 'Linux Dev Box',
    workspacePath: '/srv/app',
    workspacePlatform: 'linux',
  })
  assert.match(prompt, /Linux Dev Box/)
  assert.match(prompt, /\/srv\/app/)
  assert.match(prompt, /peer_workspace_read/)
})

test('PeerHostHandshakeService persists capabilities including cross-host-agent and preserves compatibility with older hosts', async () => {
  const creds = new Map<string, PeerHostTokenRecord>()
  const credentialStore: PeerHostCredentialStore = {
    async read(id) { return creds.get(id) ?? null },
    async write(id, value) { creds.set(id, value) },
    async clear(id) { creds.delete(id) },
  }
  const store = new PeerHostStore('local-owner', new InMemoryPeerHostRecordStore(), credentialStore)
  const created = await store.create({
    displayName: 'Remote Linux',
    route: { kind: 'lan', baseUrl: 'http://192.168.1.50:4100', normalizedOrigin: 'http://192.168.1.50:4100' },
  })

  let responseCapabilities: readonly string[] = ['peer-host.store', 'peer-host.aggregate', CROSS_HOST_CAPABILITY_ID]
  const handshake = new PeerHostHandshakeService(store, credentialStore, {
    productId: 'CodingNS',
    pluginId: '@jingyi0605/codingns4dsh',
    pluginVersion: '0.2.99',
    apiCompatibility: 'peer-host-v1',
    isDshVersionSupported: () => true,
    fetchImpl: (async () => Response.json({
      productId: 'CodingNS',
      pluginId: '@jingyi0605/codingns4dsh',
      pluginVersion: '0.2.99',
      dshVersion: '0.2.3',
      apiCompatibility: 'peer-host-v1',
      fingerprint: 'fp-remote-1',
      capabilities: responseCapabilities,
    })) as typeof fetch,
  })

  const modern = await handshake.check(created.id)
  assert.equal(modern.status, 'ready')
  assert.deepEqual(modern.capabilities, ['peer-host.store', 'peer-host.aggregate', CROSS_HOST_CAPABILITY_ID])

  responseCapabilities = ['peer-host.store', 'peer-host.aggregate']
  const legacy = await handshake.check(created.id)
  assert.equal(legacy.status, 'ready')
  assert.equal(legacy.capabilities?.includes(CROSS_HOST_CAPABILITY_ID), false)
})
