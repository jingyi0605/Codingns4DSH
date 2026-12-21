import assert from 'node:assert/strict'
import test from 'node:test'
import {
  InMemoryPeerHostCredentialStore,
  InMemoryPeerHostRecordStore,
  PeerHostStore,
} from '../data/build/dist/host/modules/peer-host/peer-host-store.js'
import { PeerHostHandshakeService } from '../data/build/dist/host/modules/peer-host/peer-host-handshake.js'
import {
  PEER_HOST_ACCEPTED_PLUGIN_IDS,
  PEER_HOST_LEGACY_PLUGIN_ID,
  PEER_HOST_PLUGIN_PACKAGE_NAME,
} from '../data/build/dist/shared/contracts/peer-host.js'

/**
 * 新旧版本跨机混跑矩阵。
 *
 * - 旧版主机：已发布的 0.3.0-rc.5，握手只上报旧 ID，校验是严格相等（不认新包名）。
 * - 新版主机：上报旧 ID 并附带 packageName，校验认新旧两个名字。
 * - 版本规则不变：发起连接的一方版本必须不低于对端，所以旧 → 新是 version_mismatch。
 */
const OLD_VERSION = '0.3.0-rc.5'
const NEW_VERSION = '0.3.0-rc.6'

type HostKind = 'old' | 'new'

function wirePayload(kind: HostKind) {
  return {
    productId: 'CodingNS',
    pluginId: PEER_HOST_LEGACY_PLUGIN_ID,
    ...(kind === 'new' ? { packageName: PEER_HOST_PLUGIN_PACKAGE_NAME } : {}),
    pluginVersion: kind === 'new' ? NEW_VERSION : OLD_VERSION,
    dshVersion: '0.3.0-rc.4',
    apiCompatibility: 'peer-host-v1',
    fingerprint: 'sha256:peer',
    capabilities: ['peer-host.handshake'],
  }
}

async function connect(from: HostKind, payload: Record<string, unknown>) {
  const credentials = new InMemoryPeerHostCredentialStore()
  const store = new PeerHostStore('user-1', new InMemoryPeerHostRecordStore(), credentials, () => 100, () => 'peer-1')
  await store.create({ displayName: '对端', route: { kind: 'lan', baseUrl: 'http://127.0.0.1:13080', normalizedOrigin: '' } })
  const service = new PeerHostHandshakeService(store, credentials, {
    productId: 'CodingNS',
    pluginId: PEER_HOST_LEGACY_PLUGIN_ID,
    // 旧版主机没有白名单字段，只做严格相等。
    ...(from === 'new' ? { acceptedPluginIds: PEER_HOST_ACCEPTED_PLUGIN_IDS } : {}),
    pluginVersion: from === 'new' ? NEW_VERSION : OLD_VERSION,
    apiCompatibility: 'peer-host-v1',
    isDshVersionSupported: () => true,
    fetchImpl: async () => new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } }),
    now: () => 200,
  })
  return service.check('peer-1')
}

test('旧 → 旧：ready', async () => {
  assert.equal((await connect('old', wirePayload('old'))).status, 'ready')
})

test('新 → 旧：ready（新版上报旧 ID，握手时也认旧 ID）', async () => {
  assert.equal((await connect('new', wirePayload('old'))).status, 'ready')
})

test('新 → 新：ready', async () => {
  const record = await connect('new', wirePayload('new'))
  assert.equal(record.status, 'ready')
  assert.equal(record.pluginId, PEER_HOST_LEGACY_PLUGIN_ID)
})

test('旧 → 新：包名校验通过，被版本规则拒绝为 version_mismatch（不是 plugin_missing）', async () => {
  const record = await connect('old', wirePayload('new'))
  assert.equal(record.status, 'version_mismatch')
  assert.equal(record.lastErrorCode, 'PEER_HOST_VERSION_MISMATCH')
})

test('新版主机只在 packageName 或 pluginId 命中白名单时放行', async () => {
  const onlyNewId = await connect('new', { ...wirePayload('new'), pluginId: PEER_HOST_PLUGIN_PACKAGE_NAME, packageName: undefined })
  assert.equal(onlyNewId.status, 'ready')
  const viaPackageName = await connect('new', { ...wirePayload('new'), pluginId: null })
  assert.equal(viaPackageName.status, 'ready')
  const unrelated = await connect('new', { ...wirePayload('new'), pluginId: '@someone/else', packageName: '@someone/else' })
  assert.equal(unrelated.status, 'plugin_missing')
})

test('旧版主机不认新包名作为 pluginId（所以新版对外必须继续上报旧 ID）', async () => {
  const record = await connect('old', { ...wirePayload('new'), pluginId: PEER_HOST_PLUGIN_PACKAGE_NAME, pluginVersion: OLD_VERSION })
  assert.equal(record.status, 'plugin_missing')
})
