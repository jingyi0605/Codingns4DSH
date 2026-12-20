import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { PeerHostRemoteEvents } from '../data/build/dist/client/peer-host-remote-events.js'
import { createVirtualSessionId } from '../data/build/dist/shared/index.js'

/** 可取消的内存事件源，测试不会连接真实 Host。 */
class Source {
  values: unknown[] = []
  wake?: () => void
  closed = false
  error?: Error
  push(value: unknown) { this.values.push(value); this.wake?.() }
  fail() { this.error = new Error('模拟远端断线'); this.wake?.() }
  async *open(signal: AbortSignal) {
    const abort = () => this.wake?.()
    signal.addEventListener('abort', abort)
    try {
      while (!signal.aborted) {
        if (this.error) throw this.error
        if (this.values.length) yield this.values.shift()
        else await new Promise<void>(resolve => { this.wake = resolve })
      }
    } finally { this.closed = true; signal.removeEventListener('abort', abort) }
  }
}

const scope = (hostId: string) => ({ hostId: 'local', targetHostId: hostId, workspaceId: '__aggregate__', sessionId: null, scopeGeneration: 0 })
const interaction = (host: string, event = 'approval/request', eventId = 'same-id') => ({
  type: 'waterfall', event, eventId, agentId: createVirtualSessionId(host, 'session'), request: { toolName: 'exec', reason: '模拟审批' },
})

test('单 Host 断线只取消该 Host 的待答事件，重连后的同名事件取得新身份', { timeout: 3000 }, async () => {
  const f = fixture()
  try {
    f.events.setPeers([scope('a'), scope('b')])
    await f.iterator.next()
    await setImmediate()
    f.peers.get('a')!.push(interaction('a'))
    const first = (await f.iterator.next()).value as any
    const old = f.peers.get('a')!
    old.fail()
    assert.deepEqual((await f.iterator.next()).value, { type: 'cancel', eventId: first.eventId })
    await assert.rejects(f.events.reply({ args: { clientId: 'local-client', eventId: first.eventId } }), /交互已结束/)
    f.peers.get('b')!.push(interaction('b'))
    assert.equal((await f.iterator.next()).value.agentId, createVirtualSessionId('b', 'session'))
    for (let attempt = 0; f.peers.get('a') === old && attempt < 100; attempt++) await delay(1)
    assert.notEqual(f.peers.get('a'), old)
    f.peers.get('a')!.push(interaction('a'))
    const replayed = (await f.iterator.next()).value as any
    assert.notEqual(replayed.eventId, first.eventId)
    await f.events.reply({ args: { clientId: 'local-client', eventId: replayed.eventId, outcome: { kind: 'result', value: 'rejected' } } })
    assert.equal(f.replies.at(-1)!.payload.args.outcome.value, 'rejected')
    f.local.push({ type: 'emit', event: 'local/alive', args: [] })
    assert.equal((await f.iterator.next()).value.event, 'local/alive')
  } finally { await f.close() }
})

function fixture() {
  const local = new Source()
  const peers = new Map<string, Source>()
  const replies: Array<{ scope: unknown; payload: any }> = []
  const opens: string[] = []
  const events = new PeerHostRemoteEvents({
    open: (target, signal) => {
      const source = new Source()
      peers.set(target.targetHostId!, source)
      opens.push(target.targetHostId!)
      source.push({ type: 'ready', clientId: `client-${target.targetHostId}`, host: { home: '/remote' } })
      return source.open(signal)
    },
    reply: async (target, payload) => { replies.push({ scope: target, payload }); return true },
    accepts: (agentId, target) => agentId === createVirtualSessionId(target.targetHostId!, 'session'),
    retryMs: 1,
  })
  const controller = new AbortController()
  const iterator = events.open(signal => local.open(signal), controller.signal)[Symbol.asyncIterator]()
  local.push({ type: 'ready', clientId: 'local-client', host: { home: '/local' } })
  return { local, peers, replies, opens, events, iterator, controller, async close() { controller.abort(); await iterator.return?.(); events.dispose() } }
}

test('本机 ready 和事件保持原样，两台 Host 的同名审批分别回传原始 clientId/eventId', { timeout: 3000 }, async () => {
  const f = fixture()
  try {
    assert.deepEqual((await f.iterator.next()).value, { type: 'ready', clientId: 'local-client', host: { home: '/local' } })
    f.events.setPeers([scope('a'), scope('b')])
    await setImmediate()
    const local = { type: 'waterfall', event: 'approval/request', eventId: 'same-id', agentId: 'local-session', request: {} }
    f.local.push(local)
    assert.deepEqual((await f.iterator.next()).value, local)
    f.peers.get('a')!.push(interaction('a'))
    f.peers.get('b')!.push(interaction('b', 'user-questions/request'))
    const first = (await f.iterator.next()).value as any
    const second = (await f.iterator.next()).value as any
    assert.notEqual(first.eventId, second.eventId)
    assert.notEqual(first.eventId, 'same-id')
    assert.equal(first.agentId, createVirtualSessionId('a', 'session'))
    assert.equal(second.event, 'user-questions/request')
    assert.equal(f.events.ownsResult({ args: { eventId: 'same-id' } }), false)
    await assert.rejects(f.events.reply({ args: { clientId: 'wrong', eventId: first.eventId, outcome: { kind: 'result', value: 'approved' } } }), /连接已变更/)
    await f.events.reply({ args: { clientId: 'local-client', eventId: first.eventId, outcome: { kind: 'result', value: 'approved' } } })
    await f.events.reply({ args: { clientId: 'local-client', eventId: second.eventId, outcome: { kind: 'result', value: { answers: [{ id: 'q', selected: ['选项一'] }] } } } })
    assert.deepEqual(f.replies.map(row => row.scope), [scope('a'), scope('b')])
    assert.deepEqual(f.replies.map(row => [row.payload.args.clientId, row.payload.args.eventId]), [['client-a', 'same-id'], ['client-b', 'same-id']])
    assert.equal(f.replies[0]!.payload.args.outcome.value, 'approved')
    await assert.rejects(f.events.reply({ args: { clientId: 'local-client', eventId: first.eventId } }), /交互已结束/)
  } finally { await f.close() }
})

test('远端事件流握手失败时不提前触发 session/list 基线刷新', { timeout: 3000 }, async () => {
  const local = new Source()
  const controller = new AbortController()
  let attempts = 0
  let prepares = 0
  const events = new PeerHostRemoteEvents({
    open: (_scope, signal) => {
      attempts += 1
      if (attempts === 1) return (async function* () { throw new Error('模拟握手失败') })()
      return (async function* () {
        yield { type: 'ready', clientId: 'remote-client' }
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      })()
    },
    reply: async () => true,
    accepts: () => false,
    prepare: async () => { prepares += 1 },
    retryMs: 1,
  })
  const iterator = events.open(signal => local.open(signal), controller.signal)[Symbol.asyncIterator]()
  local.push({ type: 'ready', clientId: 'local-client' })
  await iterator.next()
  events.setPeers([scope('peer')])
  for (let index = 0; index < 100 && prepares === 0; index++) await delay(1)
  assert.equal(attempts >= 2, true)
  assert.equal(prepares, 1)
  controller.abort()
  await iterator.return?.()
  events.dispose()
})

test('取消和移除 Host 立即撤销弹窗，迟到审批不能回落本机或发往其他 Host', { timeout: 3000 }, async () => {
  const f = fixture()
  try {
    f.events.setPeers([scope('a')])
    await f.iterator.next()
    await setImmediate()
    f.peers.get('a')!.push(interaction('a'))
    const first = (await f.iterator.next()).value as any
    f.peers.get('a')!.push({ type: 'cancel', eventId: 'same-id' })
    assert.deepEqual((await f.iterator.next()).value, { type: 'cancel', eventId: first.eventId })
    await assert.rejects(f.events.reply({ args: { clientId: 'local-client', eventId: first.eventId } }), /交互已结束/)
    f.peers.get('a')!.push(interaction('a', 'approval/request', 'next-id'))
    const second = (await f.iterator.next()).value as any
    f.events.setPeers([])
    assert.deepEqual((await f.iterator.next()).value, { type: 'cancel', eventId: second.eventId })
    await assert.rejects(f.events.reply({ args: { clientId: 'local-client', eventId: second.eventId } }), /交互已结束/)
    assert.deepEqual(f.replies, [])
    await setImmediate()
    assert.equal(f.peers.get('a')!.closed, true)
  } finally { await f.close() }
})

test('隐藏会话与未知交互交回目标原生链，全局设置通知不污染本机', { timeout: 3000 }, async () => {
  const f = fixture()
  try {
    f.events.setPeers([scope('a')])
    await f.iterator.next()
    await setImmediate()
    const source = f.peers.get('a')!
    source.push({ ...interaction('a'), agentId: createVirtualSessionId('a', 'hidden') })
    source.push(interaction('a', 'other/request', 'other-id'))
    source.push({ type: 'emit', event: 'settings/document-updated', args: [{ secret: true }] })
    source.push({ ...interaction('a', 'user-questions/request', 'plan-id'), request: { questions: [{ id: 'plan', intent: { kind: 'plan-review', approve: 'yes' } }] } })
    const frame = (await f.iterator.next()).value as any
    assert.equal(frame.request.questions[0].intent.kind, 'plan-review')
    assert.deepEqual(f.replies.map(row => row.payload.args.outcome), [{ kind: 'next' }, { kind: 'next' }])
    assert.deepEqual(f.replies.map(row => row.payload.args.eventId), ['same-id', 'other-id'])
  } finally { await f.close() }
})

test('远端运行与结束通知进入原生状态总线，隐藏资源、跨 Host 身份和全局通知被过滤', { timeout: 3000 }, async () => {
  const f = fixture()
  try {
    f.events.setPeers([scope('a')])
    await f.iterator.next()
    await setImmediate()
    const source = f.peers.get('a')!
    const status = (host: string, session: string, running: unknown) => ({ type: 'emit', event: 'api-session/status', args: [createVirtualSessionId(host, session), running] })
    source.push(status('a', 'hidden', true))
    source.push(status('b', 'session', true))
    source.push(status('a', 'session', 'true'))
    source.push({ type: 'emit', event: 'settings/document-updated', args: ['私有设置'] })
    source.push(status('a', 'session', true))
    assert.deepEqual((await f.iterator.next()).value, status('a', 'session', true))
    source.push(status('a', 'session', false))
    assert.deepEqual((await f.iterator.next()).value, status('a', 'session', false))
    assert.deepEqual(f.replies, [], '普通状态通知不产生交互审批回传')
  } finally { await f.close() }
})

test('连接建立在会话运行中时，首个完成事件补发 true 以恢复完成未读', { timeout: 3000 }, async () => {
  const local = new Source()
  const peer = new Source()
  const events = new PeerHostRemoteEvents({
    open: (_scope, signal) => {
      peer.push({ type: 'ready', clientId: 'remote-client' })
      return peer.open(signal)
    },
    reply: async () => true,
    accepts: () => true,
  })
  const controller = new AbortController()
  const iterator = events.open(signal => local.open(signal), controller.signal)[Symbol.asyncIterator]()
  try {
    local.push({ type: 'ready', clientId: 'local-client' })
    await iterator.next()
    events.setPeers([scope('a')])
    await setImmediate()
    const frame = { type: 'emit', event: 'api-session/status', args: [createVirtualSessionId('a', 'late-session'), false] }
    peer.push(frame)
    assert.deepEqual((await iterator.next()).value, { ...frame, args: [createVirtualSessionId('a', 'late-session'), true] })
    assert.deepEqual((await iterator.next()).value, frame)
  } finally {
    controller.abort()
    await iterator.return?.()
    events.dispose()
  }
})

test('会话作用域尚未建立时暂存 true 到 false，作用域可见后按顺序重放以恢复完成未读', { timeout: 3000 }, async () => {
  const local = new Source()
  const peer = new Source()
  let visible = false
  const target = scope('a')
  const events = new PeerHostRemoteEvents({
    open: (_scope, signal) => {
      peer.push({ type: 'ready', clientId: 'remote-client' })
      return peer.open(signal)
    },
    reply: async () => true,
    accepts: () => visible,
  })
  const controller = new AbortController()
  const iterator = events.open(signal => local.open(signal), controller.signal)[Symbol.asyncIterator]()
  try {
    local.push({ type: 'ready', clientId: 'local-client' })
    assert.deepEqual((await iterator.next()).value, { type: 'ready', clientId: 'local-client' })
    events.setPeers([target])
    await setImmediate()
    const status = (running: boolean) => ({ type: 'emit', event: 'api-session/status', args: [createVirtualSessionId('a', 'session'), running] })
    peer.push(status(true)); peer.push(status(false))
    await setImmediate()
    visible = true
    events.replayPendingSessionStatuses()
    assert.deepEqual((await iterator.next()).value, status(true))
    assert.deepEqual((await iterator.next()).value, status(false))
  } finally {
    controller.abort()
    await iterator.return?.()
    events.dispose()
  }
})

test('本机代次结束时清理全部远端，下一代同名事件不能使用旧身份回答', { timeout: 3000 }, async () => {
  const f = fixture()
  try {
    f.events.setPeers([scope('a')])
    await f.iterator.next()
    await setImmediate()
    f.peers.get('a')!.push(interaction('a'))
    const first = (await f.iterator.next()).value as any
    await f.close()
    assert.equal(f.local.closed, true)
    await setImmediate()
    assert.equal(f.peers.get('a')!.closed, true)
    await assert.rejects(f.events.reply({ args: { clientId: 'local-client', eventId: first.eventId } }), /交互已结束/)
  } finally { f.events.dispose() }
})

test('审批早于聚合轮询到达时先触发 resolveAccepted 再决定投递或回传 next，并准确反映活跃代次', { timeout: 3000 }, async () => {
  const local = new Source()
  const peer = new Source()
  const visible = new Set<string>()
  const replies: Array<{ scope: unknown; payload: any }> = []
  let resolves = 0
  const target = scope('a')
  const visibleId = createVirtualSessionId('a', 'new-session')
  const hiddenId = createVirtualSessionId('a', 'hidden-session')
  const events = new PeerHostRemoteEvents({
    open: (_scope, signal) => {
      peer.push({ type: 'ready', clientId: 'remote-client' })
      return peer.open(signal)
    },
    reply: async (replyScope, payload) => { replies.push({ scope: replyScope, payload }); return true },
    accepts: (agentId) => visible.has(agentId),
    resolveAccepted: async (agentId) => {
      resolves += 1
      if (agentId === visibleId) visible.add(agentId)
      return visible.has(agentId)
    },
  })
  assert.equal(events.hasActiveGeneration(), false)
  const controller = new AbortController()
  const iterator = events.open(signal => local.open(signal), controller.signal)[Symbol.asyncIterator]()
  try {
    local.push({ type: 'ready', clientId: 'local-client' })
    assert.deepEqual((await iterator.next()).value, { type: 'ready', clientId: 'local-client' })
    assert.equal(events.hasActiveGeneration(), true)
    events.setPeers([target])
    await setImmediate()

    // 新建会话尚未进入 scopes：resolveAccepted 刷新后发现属于可见工作区，投递审批弹窗。
    peer.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-visible', agentId: visibleId, request: { toolName: 'Glob', reason: 'Path outside' } })
    const delivered = (await iterator.next()).value as any
    assert.equal(delivered.event, 'approval/request')
    assert.equal(delivered.agentId, visibleId)
    assert.equal(resolves, 1)
    assert.equal(replies.length, 0)

    // 不可见工作区的会话刷新后仍不在可见作用域内：必须回传 next，不泄露弹窗。
    peer.push({ type: 'waterfall', event: 'approval/request', eventId: 'evt-hidden', agentId: hiddenId, request: { toolName: 'Glob', reason: 'Hidden ws' } })
    for (let attempt = 0; replies.length === 0 && attempt < 100; attempt++) await delay(5)
    assert.equal(resolves, 2)
    assert.equal(replies.length, 1)
    assert.deepEqual(replies[0]!.payload.args, { clientId: 'remote-client', eventId: 'evt-hidden', outcome: { kind: 'next' } })
  } finally {
    controller.abort()
    await iterator.return?.()
    events.dispose()
    assert.equal(events.hasActiveGeneration(), false)
  }
})
