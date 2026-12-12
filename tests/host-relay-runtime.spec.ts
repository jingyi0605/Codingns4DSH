import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { RTCPeerConnection } from 'werift'
import {
  FileHostDtlsIdentityStore,
  createWeriftPeerConnectionFactory,
  formatHostDtlsFingerprint,
  startHostRelayRuntime,
  type HostDtlsIdentityMaterial,
} from '../data/build/dist/host/index.js'
import {
  DATA_CHANNEL_FRAGMENT_HEADER_BYTES,
  DATA_CHANNEL_FRAGMENT_PAYLOAD_BYTES,
  DATA_CHANNEL_MAX_MESSAGE_BYTES,
} from '../data/build/dist/transport/index.js'

const identity: HostDtlsIdentityMaterial = {
  privateKeyPem: 'private-key',
  certPem: 'certificate',
  signatureHash: { signature: 3, hash: 4 },
  fingerprint: 'sha-256 AA:BB:CC',
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: '2026-09-23T00:00:00.000Z',
}

test('Host DTLS identity 文件存储可写入并恢复完整材料', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codingns4dsh-'))
  const path = join(directory, 'identity.json')
  const store = new FileHostDtlsIdentityStore(path)
  assert.equal(await store.read(), null)
  await store.write(identity)
  assert.deepEqual(await store.read(), identity)
  const raw = await readFile(path, 'utf8')
  assert.match(raw, /private-key/u)
})

test('Host DTLS fingerprint 统一为 sha-256 大写冒号格式', () => {
  assert.equal(formatHostDtlsFingerprint({
    getFingerprints: () => [{ algorithm: 'SHA-256', value: 'aa:1:b' }],
  }), 'sha-256 AA:01:0B')
})

test('Host answerer 宣告的 SCTP 单消息上限容得下 Carrier 整分片', async () => {
  // 浏览器按对端 SDP 里的 max-message-size 限制 RTCDataChannel.send()。werift 默认
  // 只宣告 64 KiB，会让中继页面发送超过 64 KiB 的消息（设置写入、附件）直接抛错。
  const client = new RTCPeerConnection({ iceServers: [] })
  client.createDataChannel('codingns-tunnel')
  await client.setLocalDescription(await client.createOffer())
  const host = createWeriftPeerConnectionFactory()({
    iceServers: [],
    iceTransportPolicy: 'all',
  })
  try {
    await host.setRemoteDescription({
      type: 'offer',
      sdp: client.localDescription?.sdp ?? '',
    })
    const answer = await host.createAnswer()
    const advertised = (answer.sdp ?? '').match(/a=max-message-size:(\d+)/u)?.[1]
    assert.equal(Number(advertised), DATA_CHANNEL_MAX_MESSAGE_BYTES)
    assert.ok(Number(advertised) >= DATA_CHANNEL_FRAGMENT_PAYLOAD_BYTES + DATA_CHANNEL_FRAGMENT_HEADER_BYTES)
  } finally {
    await client.close()
    host.close()
  }
})

interface FakeSignalingSocket {
  readyState: number
  send(data: string): void
  close(): void
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
  /** 模拟中转服务侧断开信令。 */
  drop(): void
}

function createFakeSignaling(): { sockets: FakeSignalingSocket[]; factory: () => Promise<FakeSignalingSocket> } {
  const sockets: FakeSignalingSocket[] = []
  const factory = async (): Promise<FakeSignalingSocket> => {
    const listeners = new Map<string, Set<(event: Event) => void>>()
    const emit = (type: string, event: Event): void => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
    }
    const socket: FakeSignalingSocket = {
      readyState: 1,
      send() { /* 心跳与 answer 不需要回应 */ },
      close() {
        if (socket.readyState === 3) return
        socket.readyState = 3
        emit('close', new Event('close'))
      },
      addEventListener(type, listener) {
        const current = listeners.get(type) ?? new Set()
        current.add(listener)
        listeners.set(type, current)
        if (type === 'message') queueMicrotask(() => listener(new MessageEvent('message', { data: JSON.stringify({ type: 'registered', role: 'host', bindingId: 'binding-1', sessionId: null }) })))
      },
      removeEventListener(type, listener) { listeners.get(type)?.delete(listener) },
      drop() { socket.close() },
    }
    sockets.push(socket)
    return socket
  }
  return { sockets, factory }
}

function relayTicket() {
  return {
    ticket: 'host-ticket',
    // 票据远未过期：断线后必须靠信令 close 触发重连，而不是等换票计时器。
    expiresAt: '2099-01-01T00:00:00.000Z',
    signalingBaseUrl: 'https://relay.example.com/base',
    iceServers: [],
    iceTransportPolicy: 'all' as const,
    hostDtlsFingerprint: identity.fingerprint,
    bindingId: 'binding-1',
    tunnelDomain: 'binding-1.example.com',
    trafficRemainingBytes: '0',
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('Host Relay 信令中途断开后按退避自动换票重连，并如实上报在线状态', async () => {
  const { sockets, factory } = createFakeSignaling()
  let ticketCalls = 0
  let failNext = 1
  const runtime = await startHostRelayRuntime({
    controlClient: { createSignalingTicket: async () => { throw new Error('unused') } },
    createTicket: async () => {
      ticketCalls += 1
      if (ticketCalls > 1 && failNext > 0) {
        failNext -= 1
        throw new Error('control api temporarily unavailable')
      }
      return relayTicket()
    },
    accessToken: 'access',
    bindingId: 'binding-1',
    hostId: 'relay-reconnect-test',
    dtlsStore: { read: async () => identity, write: async () => undefined },
    signalingSocketFactory: factory as never,
    reconnectInitialDelayMs: 10,
    reconnectMaxDelayMs: 40,
  })
  try {
    assert.equal(runtime.online, true)
    sockets[0]!.drop()
    assert.equal(runtime.online, false)
    // 第一次换票失败，退避后第二次成功。
    await waitFor(() => runtime.online)
    assert.equal(ticketCalls, 3)
    assert.equal(sockets.length, 2)
    assert.equal(runtime.acceptor.signaling, sockets[1])
  } finally {
    await runtime.close()
  }
  assert.equal(runtime.online, false)
})

test('Host Relay reconnectNow 跳过退避立刻重连，换票失败时返回 false', async () => {
  const { sockets, factory } = createFakeSignaling()
  let ticketCalls = 0
  let ticketAvailable = true
  const runtime = await startHostRelayRuntime({
    controlClient: { createSignalingTicket: async () => { throw new Error('unused') } },
    createTicket: async () => {
      ticketCalls += 1
      if (!ticketAvailable) throw new Error('control api unavailable')
      return relayTicket()
    },
    accessToken: 'access',
    bindingId: 'binding-1',
    hostId: 'relay-reconnect-now-test',
    dtlsStore: { read: async () => identity, write: async () => undefined },
    signalingSocketFactory: factory as never,
    // 后台退避足够长，保证测试里的重连只可能来自 reconnectNow。
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
  })
  try {
    assert.equal(await runtime.reconnectNow(), true)
    assert.equal(ticketCalls, 1)

    ticketAvailable = false
    sockets[0]!.drop()
    assert.equal(await runtime.reconnectNow(), false)
    assert.equal(runtime.online, false)

    ticketAvailable = true
    assert.equal(await runtime.reconnectNow(), true)
    assert.equal(runtime.online, true)
    assert.equal(sockets.length, 2)
  } finally {
    await runtime.close()
  }
})
