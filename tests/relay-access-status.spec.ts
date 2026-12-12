import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RELAY_HOST_ACCESS_LABEL_KEYS,
  relayErrorMessageKey,
  resolveRelayHostAccess,
} from '../data/build/dist/client/features/relay-access-status.js'
import { resolveCodingNsTranslator } from '../data/build/dist/client/locale.js'

test('本机接入状态以 Host 运行时为准：在线、正在恢复、未接入', () => {
  assert.equal(resolveRelayHostAccess({ device: { dshDeviceId: 'd1' }, online: true }), 'online')
  assert.equal(resolveRelayHostAccess({ device: { dshDeviceId: 'd1' }, online: false }), 'recovering')
  assert.equal(resolveRelayHostAccess({ device: null, online: false }), 'offline')
})

test('中转错误换成用户能看懂的文案键，无法识别时保留原文', () => {
  const rpcError = (message: string, code: string) => Object.assign(new Error(message), { code })
  assert.equal(relayErrorMessageKey(rpcError('Control API 请求失败 (401)', 'CodingNsControlApiError'), 'login'), 'relay.error.badCredentials')
  assert.equal(relayErrorMessageKey(rpcError('Control API 请求失败 (401)', 'CodingNsControlApiError'), 'session'), 'relay.error.sessionExpired')
  assert.equal(relayErrorMessageKey(rpcError('Control API 请求失败 (503)', 'CodingNsControlApiError'), 'session'), 'relay.error.serverError')
  assert.equal(relayErrorMessageKey(rpcError('Control API 请求失败 (429)', 'CodingNsControlApiError'), 'login'), 'relay.error.tooManyRequests')
  assert.equal(relayErrorMessageKey(rpcError('fetch failed', 'TypeError'), 'login'), 'relay.error.unreachable')
  assert.equal(relayErrorMessageKey(rpcError('本机与中转服务的连接正在恢复，请稍后重试', 'DSH_DEVICE_OFFLINE'), 'session'), 'relay.error.hostOffline')
  assert.equal(relayErrorMessageKey(rpcError('Codingns4DSH 尚未登录', 'CODINGNS_RPC_UNAUTHENTICATED'), 'session'), 'relay.error.sessionExpired')
  assert.equal(relayErrorMessageKey(rpcError('Control API 请求失败 (409)', 'HOST_LABEL_TAKEN'), 'session'), null)
  assert.equal(relayErrorMessageKey('plain failure', 'session'), null)
})

test('中转接入状态与错误文案都有中文译文（中英键一致性由 i18n:check 保证）', () => {
  const keys = [
    'relay.hostAccess', 'relay.hostAccessChecking', 'relay.reconnect', 'relay.reconnecting', 'relay.reconnectSuccess', 'relay.reconnectFailed',
    'relay.error.badCredentials', 'relay.error.sessionExpired', 'relay.error.unreachable', 'relay.error.serverError',
    'relay.error.tooManyRequests', 'relay.error.hostOffline',
    ...Object.values(RELAY_HOST_ACCESS_LABEL_KEYS),
  ]
  const t = resolveCodingNsTranslator()
  for (const key of keys) assert.notEqual(t(key), key, `缺少 ${key}`)
  assert.equal(t('relay.hostAccess', { value: t('relay.hostAccessOnline') }), '本机接入：在线，可通过中转访问')
})
