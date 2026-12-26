import assert from 'node:assert/strict'
import test from 'node:test'
import { DshCodingNsTransport } from '../data/build/dist/transport/dsh-transport.js'
import { DshSession } from '../data/build/dist/transport/dsh-session.js'
import { decodeTunnelFrame, encodeTunnelFrame, TUNNEL_PROTOCOL_VERSION } from '../data/build/dist/transport/frame.js'
import { decodeDshEnvelope, encodeDshEnvelope } from '../data/build/dist/transport/dsh-envelope.js'
import type { CodingNsCarrier } from '../data/build/dist/transport/carrier.js'

class FakeCarrier implements CodingNsCarrier {
  state: CodingNsCarrier['state'] = 'open'
  private listeners = new Set<(data: Uint8Array) => void>()
  private closeListeners = new Set<(reason?: string) => void>()
  sent: Uint8Array[] = []
  onSend?: (data: Uint8Array) => void | Promise<void>
  async send(data: Uint8Array): Promise<void> {
    this.sent.push(data)
    await this.onSend?.(data)
  }
  subscribe(listener: (data: Uint8Array) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  onClosed(listener: (reason?: string) => void): () => void { this.closeListeners.add(listener); return () => this.closeListeners.delete(listener) }
  emit(data: Uint8Array): void { for (const listener of this.listeners) listener(data) }
  emitClosed(reason = 'fake carrier closed'): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    for (const listener of [...this.closeListeners]) listener(reason)
  }
  async close(): Promise<void> { this.emitClosed() }
}

test('Tunnel Frame 编解码并拒绝非法版本', () => {
  const encoded = encodeTunnelFrame({ version: TUNNEL_PROTOCOL_VERSION, channel: 'rpc', id: 'x', sequence: 0, kind: 'open', payload: { method: 'ping' } })
  assert.deepEqual(decodeTunnelFrame(encoded).payload, { method: 'ping' })
  assert.throws(() => decodeTunnelFrame(JSON.stringify({ ...JSON.parse(encoded), version: 2 })), /版本不兼容/u)
})

test('DSH Transport 可通过 Fake Carrier 完成 RPC 和 Fetch', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })
  const rpc = transport.rpc<{ ok: boolean }, { method: string }>({ method: 'ping', payload: { method: 'ping' } })
  const rpcFrame = decodeDshEnvelope(carrier.sent[0]!)
  assert.equal(rpcFrame.type, 'stream.open')
  assert.equal(rpcFrame.meta.operation, 'rpc.request')
  carrier.emit(encodeDshEnvelope({ ...rpcFrame, type: 'rpc.response', body: new TextEncoder().encode(JSON.stringify({ ok: true })) }))
  assert.deepEqual(await rpc, { ok: true })

  const fetchPromise = transport.fetch('https://example.test/api', { method: 'GET' })
  const fetchFrame = decodeDshEnvelope(carrier.sent[1]!)
  assert.equal(fetchFrame.type, 'stream.open')
  assert.equal(fetchFrame.meta.operation, 'web.request')
  carrier.emit(encodeDshEnvelope({ ...fetchFrame, type: 'web.response', body: new TextEncoder().encode(JSON.stringify({ status: 200, headers: [['content-type', 'text/plain']], body: 'ok' })) }))
  const response = await fetchPromise
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'ok')
  await transport.close()
})

test('DSH Transport 将文本 WebSocket 流帧还原为字符串', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })
  const stream = transport.openStream<{ type: string }>({ method: 'web.ws.open', payload: {} })
  const openFrame = decodeDshEnvelope(carrier.sent[0]!)
  carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'stream.accepted', meta: { channel: 'web' } }))
  carrier.emit(encodeDshEnvelope({
    ...openFrame,
    type: 'web.ws.data',
    meta: { encoding: 'text' },
    body: new TextEncoder().encode('{"type":"item"}'),
  }))
  const result = await stream[Symbol.asyncIterator]().next()
  assert.deepEqual(result, { done: false, value: '{"type":"item"}' })
  await transport.close()
})

test('Tunnel Frame 拒绝超过注入上限的消息', () => {
  const frame = { version: TUNNEL_PROTOCOL_VERSION, channel: 'rpc' as const, id: 'large', sequence: 0, kind: 'data' as const, payload: 'x'.repeat(200) }
  assert.throws(() => encodeTunnelFrame(frame, { maxBytes: 64 }), /超过大小限制/u)
  assert.throws(() => decodeTunnelFrame(JSON.stringify(frame), { maxBytes: 64 }), /超过大小限制/u)
})

test('Transport 关闭时 pending RPC 和 stream waiter 都收敛', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })
  const rpc = transport.rpc({ method: 'pending', payload: {} })
  const stream = transport.openStream({ method: 'events', payload: {} })
  const next = stream[Symbol.asyncIterator]().next()
  await transport.close()
  await assert.rejects(rpc, /Transport 已关闭/u)
  await assert.rejects(next, /Transport 已关闭/u)
})

test('Carrier 真实关闭会立即失效当前 generation 并收敛 pending RPC', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })
  let generation: number | undefined = transport.getGeneration()?.id
  transport.onGenerationChange((next) => { generation = next?.id })
  const rpc = transport.rpc({ method: 'pending', payload: {} })
  carrier.emitClosed('DataChannel closed')
  assert.equal(generation, undefined)
  await assert.rejects(rpc, /DataChannel closed/u)
  await transport.close()
})

test('generation 更新会拒绝旧请求并隔离旧响应', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })
  const oldRequest = transport.rpc<{ generation: number }>({ method: 'old', payload: {} })
  const oldFrame = decodeDshEnvelope(carrier.sent[0]!)
  transport.updateGeneration({ id: 2, host: { home: '/tmp/new' } })
  await assert.rejects(oldRequest, /generation 已过期/u)

  const newRequest = transport.rpc<{ generation: number }>({ method: 'new', payload: {} })
  const newFrame = decodeDshEnvelope(carrier.sent[1]!)
  assert.match(newFrame.messageId, /^g2_/u)
  carrier.emit(encodeDshEnvelope({ ...oldFrame, type: 'rpc.response', body: new TextEncoder().encode(JSON.stringify({ generation: 1 })) }))
  carrier.emit(encodeDshEnvelope({ ...newFrame, type: 'rpc.response', body: new TextEncoder().encode(JSON.stringify({ generation: 2 })) }))
  assert.deepEqual(await newRequest, { generation: 2 })
  await transport.close()
})

test('Transport 支持注入背压窗口并拒绝不可发送帧', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({
    carrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { canSend: () => false },
  })
  await assert.rejects(transport.rpc({ method: 'blocked', payload: {} }), /背压窗口不足/u)
  assert.equal(carrier.sent.length, 0)
  await transport.close()
})

test('已取消的 stream 不会发送 open 帧', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })
  const controller = new AbortController()
  controller.abort()
  const stream = transport.openStream({ method: 'events', payload: {}, signal: controller.signal })
  const result = await stream[Symbol.asyncIterator]().next()
  assert.deepEqual(result, { done: true, value: undefined })
  assert.equal(carrier.sent.length, 0)
  await transport.close()
})

test('快消费者通过 waiter 持续接收多字节/JSON/二进制并支持快慢模式切换', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({
    carrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { maxQueueBytes: 64 },
  })
  const stream = transport.openStream<unknown>({ method: 'events', payload: {} })
  const iterator = stream[Symbol.asyncIterator]()
  const openFrame = decodeDshEnvelope(carrier.sent[0]!)

  // 1) 活跃 waiter 直投多字节 UTF-8（每条 12 个汉字 = 36 字节）、JSON 与二进制，累计远超 64 字节。
  const expectedDirect: unknown[] = [
    '甲'.repeat(12),
    '乙'.repeat(12),
    { index: 2, label: '丙'.repeat(10) },
    new Uint8Array(40).fill(7),
    '丁'.repeat(30), // 单帧 90 字节 > maxQueueBytes，但直投 waiter 不入队
  ]
  const receivedDirect: unknown[] = []
  for (const item of expectedDirect) {
    const pending = iterator.next()
    if (typeof item === 'string') {
      carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode(item) }))
    } else if (item instanceof Uint8Array) {
      carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: {}, body: item }))
    } else {
      carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: { encoding: 'json' }, body: new TextEncoder().encode(JSON.stringify(item)) }))
    }
    const step = await pending
    assert.equal(step.done, false)
    receivedDirect.push(step.value)
  }
  assert.deepEqual(receivedDirect, expectedDirect)

  // 2) 同一条流切换到突发缓冲 -> 部分消费 -> 再突发 -> 排空 -> 回到 waiter 直投。
  const burst1 = '戊'.repeat(10) // 30 UTF-8 字节
  const burst2 = '己'.repeat(10) // 30 UTF-8 字节（累计 60 <= 64）
  const burst3 = '庚'.repeat(11) // 33 UTF-8 字节（释放 30 后 30 + 33 = 63 <= 64）
  carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode(burst1) }))
  carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode(burst2) }))
  assert.deepEqual(await iterator.next(), { done: false, value: burst1 })
  carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode(burst3) }))
  assert.deepEqual(await iterator.next(), { done: false, value: burst2 })
  assert.deepEqual(await iterator.next(), { done: false, value: burst3 })

  const directAfterDrain = '辛'.repeat(25) // 75 字节，回到 waiter 直投
  const pendingBack = iterator.next()
  carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode(directAfterDrain) }))
  assert.deepEqual(await pendingBack, { done: false, value: directAfterDrain })

  const closing = iterator.next()
  carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'stream.close', meta: {} }))
  assert.deepEqual(await closing, { done: true, value: undefined })
  await transport.close()
})

test('慢消费者按 UTF-8 字节精确扣减并在 web/rpc 通道溢出时仅发送一次带原因的 stream.cancel', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({
    carrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { maxQueueBytes: 100 },
  })
  const controller = new AbortController()
  const { streamId, stream } = transport.openWebStreamWithId<string>('web.ws.open', {}, controller.signal)
  const iterator = stream[Symbol.asyncIterator]()
  const openFrame = decodeDshEnvelope(carrier.sent[0]!)
  assert.equal(openFrame.channel, 'web')
  assert.equal(openFrame.streamId, streamId)
  const emitWebText = (text: string): void => {
    carrier.emit(encodeDshEnvelope({
      ...openFrame,
      type: 'web.ws.data',
      meta: { encoding: 'text' },
      body: new TextEncoder().encode(text),
    }))
  }

  // 多字节 UTF-8：12 汉字 = 36 字节，2 条 = 72 字节，再加 28 字节 ASCII = 100 字节（恰好上限，但字符数仅 52）。
  const chunk1 = '汉'.repeat(12) // 36 bytes
  const chunk2 = '字'.repeat(12) // 36 bytes
  const chunk3 = 'a'.repeat(28) // 28 bytes
  emitWebText(chunk1)
  emitWebText(chunk2)
  emitWebText(chunk3)

  // 只消费 1 条（释放 36 字节），队列内仍剩余 64 字节。
  assert.deepEqual(await iterator.next(), { done: false, value: chunk1 })

  // 再入队 37 字节：64 + 37 = 101 > 100，应触发队列上限并发送恰好 1 条 web 通道取消帧。
  emitWebText('b'.repeat(37))
  await assert.rejects(iterator.next(), /Transport 队列超过上限/u)

  // 溢出后继续调用 return、abort、closeWebStream 和接收远端晚到数据，不应重复发取消帧或重新入队。
  assert.deepEqual(await iterator.return?.(), { done: true, value: undefined })
  controller.abort()
  transport.closeWebStream(streamId)
  emitWebText('late')
  await assert.rejects(iterator.next(), /Transport 队列超过上限/u)

  const webCancels = carrier.sent
    .map((frame) => decodeDshEnvelope(frame))
    .filter((frame) => frame.type === 'stream.cancel' && frame.streamId === streamId)
  assert.equal(webCancels.length, 1)
  assert.equal(webCancels[0]!.channel, 'web')
  assert.equal(webCancels[0]!.meta.reason, 'queue_overflow')

  // 单帧直接超过 maxQueueBytes（且无 waiter）应立即溢出。
  const rpcStream = transport.openStream<Uint8Array>({ method: 'events', payload: {} })
  const rpcIterator = rpcStream[Symbol.asyncIterator]()
  const rpcOpen = decodeDshEnvelope(carrier.sent.at(-1)!)
  carrier.emit(encodeDshEnvelope({ ...rpcOpen, type: 'rpc.data', meta: {}, body: new Uint8Array(101) }))
  await assert.rejects(rpcIterator.next(), /Transport 队列超过上限/u)
  const rpcCancels = carrier.sent
    .map((frame) => decodeDshEnvelope(frame))
    .filter((frame) => frame.type === 'stream.cancel' && frame.streamId === rpcOpen.streamId)
  assert.equal(rpcCancels.length, 1)
  assert.equal(rpcCancels[0]!.channel, 'rpc')
  assert.equal(rpcCancels[0]!.meta.reason, 'queue_overflow')
  await transport.close()
})

test('慢消费者按字节释放空间后可继续入队，并在 stream.close 与 endOfStream 后排空缓冲', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({
    carrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { maxQueueBytes: 100 },
  })
  for (const closeMode of ['stream.close', 'endOfStream'] as const) {
    const stream = transport.openStream<string>({ method: 'events', payload: { closeMode } })
    const iterator = stream[Symbol.asyncIterator]()
    const openFrame = decodeDshEnvelope(carrier.sent.at(-1)!)
    const emitText = (text: string): void => {
      carrier.emit(encodeDshEnvelope({
        ...openFrame,
        type: 'rpc.data',
        meta: { encoding: 'text' },
        body: new TextEncoder().encode(text),
      }))
    }

    emitText('a'.repeat(40))
    emitText('b'.repeat(40))
    assert.deepEqual(await iterator.next(), { done: false, value: 'a'.repeat(40) })

    // 剩余 40 + 新入队 50 = 90 <= 100，随后远端正常关闭，消费者应按序排空剩余两帧。
    emitText('c'.repeat(50))
    if (closeMode === 'stream.close') {
      carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'stream.close', meta: {} }))
    } else {
      carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: {}, flags: { endOfStream: true } }))
    }
    assert.deepEqual(await iterator.next(), { done: false, value: 'b'.repeat(40) })
    assert.deepEqual(await iterator.next(), { done: false, value: 'c'.repeat(50) })
    assert.deepEqual(await iterator.next(), { done: true, value: undefined })
  }
  await transport.close()
})

test('主动 cancel 期间同步回包不会重新入队，且远端关闭后 abort/return 均丢弃未读缓冲', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({
    carrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { maxQueueBytes: 100 },
  })

  // 1) carrier.send 收到 stream.cancel 时同步回送 rpc.data，abort/return 均不得重新入队。
  carrier.onSend = (raw) => {
    const frame = decodeDshEnvelope(raw)
    if (frame.type === 'stream.cancel') {
      carrier.emit(encodeDshEnvelope({
        ...frame,
        type: 'rpc.data',
        meta: { encoding: 'text' },
        body: new TextEncoder().encode('reentrant-echo'),
      }))
    }
  }
  const abortController = new AbortController()
  const abortStream = transport.openStream<string>({ method: 'events', payload: {}, signal: abortController.signal })
  const abortIterator = abortStream[Symbol.asyncIterator]()
  const abortOpen = decodeDshEnvelope(carrier.sent.at(-1)!)
  carrier.emit(encodeDshEnvelope({ ...abortOpen, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode('queued') }))
  abortController.abort()
  assert.deepEqual(await abortIterator.next(), { done: true, value: undefined })

  const returnStream = transport.openStream<string>({ method: 'events', payload: {} })
  const returnIterator = returnStream[Symbol.asyncIterator]()
  const returnOpen = decodeDshEnvelope(carrier.sent.at(-1)!)
  carrier.emit(encodeDshEnvelope({ ...returnOpen, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode('queued-2') }))
  assert.deepEqual(await returnIterator.return?.(), { done: true, value: undefined })
  assert.deepEqual(await returnIterator.next(), { done: true, value: undefined })
  delete carrier.onSend

  // 2) 远端已正常关闭（stream.close 与 endOfStream）但缓冲尚未排空时，abort() 与 return() 均丢弃残留且不发多余取消帧。
  for (const closeMode of ['stream.close', 'endOfStream'] as const) {
    for (const action of ['abort', 'return'] as const) {
      const controller = new AbortController()
      const stream = transport.openStream<string>({ method: 'events', payload: { closeMode, action }, signal: controller.signal })
      const iterator = stream[Symbol.asyncIterator]()
      const openFrame = decodeDshEnvelope(carrier.sent.at(-1)!)
      carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: { encoding: 'text' }, body: new TextEncoder().encode('buffered') }))
      if (closeMode === 'stream.close') {
        carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'stream.close', meta: {} }))
      } else {
        carrier.emit(encodeDshEnvelope({ ...openFrame, type: 'rpc.data', meta: {}, flags: { endOfStream: true } }))
      }
      if (action === 'abort') controller.abort()
      else assert.deepEqual(await iterator.return?.(), { done: true, value: undefined })
      assert.deepEqual(await iterator.next(), { done: true, value: undefined })
      const cancels = carrier.sent
        .map((frame) => decodeDshEnvelope(frame))
        .filter((frame) => frame.type === 'stream.cancel' && frame.streamId === openFrame.streamId)
      assert.equal(cancels.length, 0)
    }
  }
  await transport.close()
})

test('尽力发送的 stream.cancel 异步失败在 carrier 仍 open 时不连坐其他 RPC，carrier 已关闭时仍全局收敛', async () => {
  // 1) carrier 仍为 open：仅 stream.cancel 返回 rejected Promise，并发独立 RPC 不受影响。
  const openCarrier = new FakeCarrier()
  openCarrier.onSend = (raw) => {
    if (decodeDshEnvelope(raw).type === 'stream.cancel') return Promise.reject(new Error('cancel failed'))
    return undefined
  }
  const openTransport = new DshCodingNsTransport({
    carrier: openCarrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { maxQueueBytes: 16 },
  })
  const rpcPromise = openTransport.rpc<{ ok: boolean }>({ method: 'ping', payload: {} })
  const rpcOpen = decodeDshEnvelope(openCarrier.sent[0]!)
  const stream = openTransport.openStream<Uint8Array>({ method: 'events', payload: {} })
  const iterator = stream[Symbol.asyncIterator]()
  const streamOpen = decodeDshEnvelope(openCarrier.sent[1]!)

  openCarrier.emit(encodeDshEnvelope({ ...streamOpen, type: 'rpc.data', meta: {}, body: new Uint8Array(32) }))
  await assert.rejects(iterator.next(), /Transport 队列超过上限/u)
  await new Promise((resolve) => setTimeout(resolve, 0))

  openCarrier.emit(encodeDshEnvelope({ ...rpcOpen, type: 'rpc.response', meta: { encoding: 'json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }))
  assert.deepEqual(await rpcPromise, { ok: true })
  await openTransport.close()

  // 2) carrier 已切换为 closed：异步拒绝仍触发全局收敛。
  const dyingCarrier = new FakeCarrier()
  dyingCarrier.onSend = (raw) => {
    if (decodeDshEnvelope(raw).type === 'stream.cancel') {
      dyingCarrier.state = 'closed'
      return Promise.reject(new Error('channel dead'))
    }
    return undefined
  }
  const dyingTransport = new DshCodingNsTransport({
    carrier: dyingCarrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { maxQueueBytes: 16 },
  })
  const pendingRpc = dyingTransport.rpc({ method: 'ping', payload: {} })
  const dyingStream = dyingTransport.openStream<Uint8Array>({ method: 'events', payload: {} })
  const dyingIterator = dyingStream[Symbol.asyncIterator]()
  const dyingOpen = decodeDshEnvelope(dyingCarrier.sent[1]!)
  dyingCarrier.emit(encodeDshEnvelope({ ...dyingOpen, type: 'rpc.data', meta: {}, body: new Uint8Array(32) }))
  await assert.rejects(dyingIterator.next(), /Transport 队列超过上限/u)
  await assert.rejects(pendingRpc, /channel dead/u)
  await dyingTransport.close()
})

test('maxQueueBytes 拒绝非法值，且 0 上限允许 waiter 直投及零字节/纯元数据帧入队', async () => {
  const carrier = new FakeCarrier()
  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => new DshCodingNsTransport({
      carrier,
      generation: { id: 1, host: { home: '/tmp' } },
      flowControl: { maxQueueBytes: invalid },
    }), RangeError)
  }

  const transport = new DshCodingNsTransport({
    carrier,
    generation: { id: 1, host: { home: '/tmp' } },
    flowControl: { maxQueueBytes: 0 },
  })
  const stream = transport.openStream<unknown>({ method: 'events', payload: {} })
  const iterator = stream[Symbol.asyncIterator]()
  const openFrame = decodeDshEnvelope(carrier.sent[0]!)
  const { body: _openBody, ...baseFrame } = openFrame

  // 零字节 body（解码后无 body）与纯 meta.payload 均按 0 字节计量，在 maxQueueBytes=0 时允许入队。
  carrier.emit(encodeDshEnvelope({ ...baseFrame, type: 'rpc.data', meta: {}, body: new Uint8Array(0) }))
  carrier.emit(encodeDshEnvelope({ ...baseFrame, type: 'rpc.data', meta: { payload: { ping: 1 } } }))
  assert.deepEqual(await iterator.next(), { done: false, value: undefined })
  assert.deepEqual(await iterator.next(), { done: false, value: { ping: 1 } })

  // 活跃 waiter 直投非零字节在 maxQueueBytes=0 时仍允许。
  const pending = iterator.next()
  carrier.emit(encodeDshEnvelope({ ...baseFrame, type: 'rpc.data', meta: {}, body: new Uint8Array([1, 2, 3]) }))
  assert.deepEqual(await pending, { done: false, value: new Uint8Array([1, 2, 3]) })

  // 无 waiter 时哪怕 1 字节也超过 maxQueueBytes=0。
  carrier.emit(encodeDshEnvelope({ ...baseFrame, type: 'rpc.data', meta: {}, body: new Uint8Array([9]) }))
  await assert.rejects(iterator.next(), /Transport 队列超过上限/u)
  await transport.close()
})

test('closeWebStream 在取消帧异步发送失败时仍收敛本地流并清理缓冲', async () => {
  const carrier = new FakeCarrier()
  carrier.onSend = (raw) => {
    if (decodeDshEnvelope(raw).type === 'stream.cancel') return Promise.reject(new Error('cancel send failed'))
    return undefined
  }
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })

  // 1) waiter 等待中的流被 closeWebStream 关闭，即使取消帧发送失败也不得永久挂起。
  const waiting = transport.openWebStreamWithId<string>('web.ws.open', {})
  const waitingIterator = waiting.stream[Symbol.asyncIterator]()
  const pendingNext = waitingIterator.next()
  transport.closeWebStream(waiting.streamId)
  assert.deepEqual(await pendingNext, { done: true, value: undefined })
  // 重复关闭不应再发取消帧。
  transport.closeWebStream(waiting.streamId)
  const waitingCancels = carrier.sent
    .map((frame) => decodeDshEnvelope(frame))
    .filter((frame) => frame.type === 'stream.cancel' && frame.streamId === waiting.streamId)
  assert.equal(waitingCancels.length, 1)

  // 2) 有未读缓冲的流被 closeWebStream 关闭后应丢弃残留缓冲。
  const buffered = transport.openWebStreamWithId<string>('web.ws.open', {})
  const bufferedIterator = buffered.stream[Symbol.asyncIterator]()
  const bufferedOpen = decodeDshEnvelope(carrier.sent.find((raw) => decodeDshEnvelope(raw).streamId === buffered.streamId)!)
  carrier.emit(encodeDshEnvelope({ ...bufferedOpen, type: 'web.ws.data', meta: { encoding: 'text' }, body: new TextEncoder().encode('stale') }))
  transport.closeWebStream(buffered.streamId)
  assert.deepEqual(await bufferedIterator.next(), { done: true, value: undefined })

  // 并发独立 RPC 仍应正常完成（carrier 仍为 open）。
  const rpcPromise = transport.rpc<{ ok: boolean }>({ method: 'ping', payload: {} })
  const rpcOpen = decodeDshEnvelope(carrier.sent.at(-1)!)
  await new Promise((resolve) => setTimeout(resolve, 0))
  carrier.emit(encodeDshEnvelope({ ...rpcOpen, type: 'rpc.response', meta: { encoding: 'json' }, body: new TextEncoder().encode(JSON.stringify({ ok: true })) }))
  assert.deepEqual(await rpcPromise, { ok: true })
  await transport.close()
})

test('RPC 遇到不可字符串化的 AbortSignal.reason 时仍正常拒绝且不悬挂', async () => {
  const carrier = new FakeCarrier()
  const transport = new DshCodingNsTransport({ carrier, generation: { id: 1, host: { home: '/tmp' } } })
  const controller = new AbortController()
  const rpcPromise = transport.rpc({ method: 'slow', payload: {}, signal: controller.signal })
  const rpcOpen = decodeDshEnvelope(carrier.sent[0]!)

  controller.abort(Object.create(null))
  await assert.rejects(rpcPromise, /请求已取消/u)

  const cancels = carrier.sent
    .map((frame) => decodeDshEnvelope(frame))
    .filter((frame) => frame.type === 'stream.cancel' && frame.streamId === rpcOpen.streamId)
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0]!.meta.reason, 'cancelled')

  // 预先取消的 signal 传入 RPC 时应直接拒绝且不发送任何帧。
  const sentBefore = carrier.sent.length
  const preAbortedError = new Error('pre-aborted')
  await assert.rejects(
    transport.rpc({ method: 'pre', payload: {}, signal: AbortSignal.abort(preAbortedError) }),
    (error: unknown) => error === preAbortedError,
  )
  await assert.rejects(
    transport.rpc({ method: 'pre-null', payload: {}, signal: AbortSignal.abort(Object.create(null)) }),
    /请求已取消/u,
  )
  assert.equal(carrier.sent.length, sentBefore)
  await transport.close()
})

test('replaceConnection 切换新线路后，旧 Carrier 晚到的发送拒绝不会误关新线路', async () => {
  const oldCarrier = new FakeCarrier()
  let rejectOldRpcSend: ((error: Error) => void) | undefined
  let rejectOldCancelSend: ((error: Error) => void) | undefined
  oldCarrier.onSend = (raw) => {
    const type = decodeDshEnvelope(raw).type
    if (type === 'stream.open') {
      return new Promise<void>((_resolve, reject) => { rejectOldRpcSend = reject })
    }
    if (type === 'stream.cancel') {
      return new Promise<void>((_resolve, reject) => { rejectOldCancelSend = reject })
    }
    return undefined
  }
  const transport = new DshCodingNsTransport({ carrier: oldCarrier, generation: { id: 1, host: { home: '/tmp' } } })
  const abortController = new AbortController()
  const oldRpc = transport.rpc({ method: 'old', payload: {}, signal: abortController.signal })
  abortController.abort('stale')
  await assert.rejects(oldRpc, /请求已取消/u)

  const newCarrier = new FakeCarrier()
  const newSession = new DshSession({
    carrier: newCarrier,
    role: 'client',
    generation: '2',
    hostScope: { hostId: 'unknown', kind: 'remote' },
  })
  transport.replaceConnection(newCarrier, newSession, { id: 2, host: { home: '/tmp/new' } })

  // 即使旧 carrier 已关闭且其未决发送在切线后晚到拒绝，也不得关闭新线路。
  oldCarrier.state = 'closed'
  rejectOldRpcSend?.(new Error('old rpc send failed late'))
  rejectOldCancelSend?.(new Error('old cancel send failed late'))
  await new Promise((resolve) => setTimeout(resolve, 0))

  const newRpc = transport.rpc<{ ok: boolean }>({ method: 'fresh', payload: {} })
  const newOpen = decodeDshEnvelope(newCarrier.sent[0]!)
  newCarrier.emit(encodeDshEnvelope({
    ...newOpen,
    type: 'rpc.response',
    meta: { encoding: 'json' },
    body: new TextEncoder().encode(JSON.stringify({ ok: true })),
  }))
  assert.deepEqual(await newRpc, { ok: true })
  newSession.close()
  await transport.close()
})
