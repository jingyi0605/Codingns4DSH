import assert from 'node:assert/strict'
import test from 'node:test'
import { installSessionHandleEviction, type SessionHandleEvictionController } from '../data/build/dist/host/session-handle-eviction.js'
import { CodingNsSettingsSchema } from '../data/build/dist/host/settings.js'
import { DEFAULT_CODINGNS_SETTINGS } from '../data/build/dist/shared/contracts/config.js'

interface FakeHandle {
  readonly id: string
  readonly access: 'read' | 'write'
  buffered: unknown[]
  closed: boolean
  closing?: Promise<void>
  subscribers?: Set<string>
  close(): Promise<void>
  flush(): Promise<void>
  read?(): Promise<void>
  append?(): Promise<void>
  subscribe?(): () => void
}

interface FakePersistence {
  open(id: string, access: 'read' | 'write'): Promise<FakeHandle>
  flushAll(): Promise<void>
}

interface FakeFixture {
  persistence: FakePersistence
  handles: Map<string, FakeHandle>
  closeOrder: string[]
  lockOwners: Set<string>
  writers: Map<string, FakeHandle>
  persisted: unknown[]
  emit(id: string, event: unknown): void
  flushSession(id: string): Promise<void>
}

function fixture(options: { readonly pendingRead?: Promise<void> } = {}): FakeFixture {
  const handles = new Map<string, FakeHandle>()
  const closeOrder: string[] = []
  const lockOwners = new Set<string>()
  const writers = new Map<string, FakeHandle>()
  const persisted: unknown[] = []
  const persistence: FakePersistence = {
    async open(id, access) {
      if (access === 'write' && lockOwners.has(id)) throw new Error(`write lock held: ${id}`)
      if (access === 'write') lockOwners.add(id)
      const handle: FakeHandle = {
        id,
        access,
        buffered: [],
        closed: false,
        async close() {
          if (handle.closed) return
          await handle.flush()
          handle.closed = true
          lockOwners.delete(id)
          if (writers.get(id) === handle) writers.delete(id)
          closeOrder.push(id)
        },
        async flush() {
          persisted.push(...handle.buffered.splice(0))
        },
        async read() {
          await options.pendingRead
        },
        async append() {},
        subscribe() { return () => {} },
      }
      if (access === 'write') writers.set(id, handle)
      handles.set(`${id}:${access}:${handles.size}`, handle)
      return handle
    },
    async flushAll() { await Promise.all([...writers.values()].map(handle => handle.flush())) },
  }
  return {
    persistence, handles, closeOrder, lockOwners, writers, persisted,
    emit(id, event) { writers.get(id)?.buffered.push(event) },
    async flushSession(id) { await writers.get(id)?.flush() },
  }
}

function controller(
  persistence: FakePersistence,
  now: () => number,
  settings: Partial<{ enabled: boolean; idleTtlMs: number; maxOpenHandles: number }> = {},
  logs: Array<{ message: string; fields: Record<string, unknown> }> = [],
): SessionHandleEvictionController {
  const result = installSessionHandleEviction(persistence, {
    settings: {
      enabled: settings.enabled ?? true,
      idleTtlMs: settings.idleTtlMs ?? 600_000,
      maxOpenHandles: settings.maxOpenHandles ?? 32,
    },
    now,
    logger: { debug: (message, fields) => logs.push({ message, fields }) },
  })
  assert.ok(result)
  return result
}

test('session handle defaults are enabled with a ten-minute TTL and a 32-handle cap', () => {
  assert.deepEqual(DEFAULT_CODINGNS_SETTINGS.sessionHandleEviction, { enabled: true, idleTtlMs: 600_000, maxOpenHandles: 32 })
  assert.deepEqual(CodingNsSettingsSchema({}).sessionHandleEviction, DEFAULT_CODINGNS_SETTINGS.sessionHandleEviction)
})

test('TTL eviction closes an idle read handle and emits diagnostics', async () => {
  let clock = 0
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = []
  const fake = fixture()
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 100, maxOpenHandles: 32 }, logs)
  await fake.persistence.open('idle', 'read')
  clock = 100
  await tracker.sweep()

  assert.deepEqual(fake.closeOrder, ['idle'])
  assert.deepEqual(tracker.getDiagnostics(), { openHandles: 0, openReadHandles: 0, openWriteHandles: 0, maxOpenHandles: 32, evictedTotal: 1 })
  assert.deepEqual(logs.find((entry) => entry.message === 'session handle evicted')?.fields, { id: 'idle', access: 'read', reason: 'ttl', idleMs: 100, openCount: 1 })
  await tracker.dispose()
})

test('cap eviction uses LRU order without waiting for the TTL', async () => {
  let clock = 0
  const fake = fixture()
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 10_000, maxOpenHandles: 2 })
  await fake.persistence.open('oldest', 'read')
  clock = 1
  const recent = await fake.persistence.open('recent', 'read')
  await recent.read?.()
  clock = 2
  await fake.persistence.open('newest', 'read')
  await tracker.sweep()

  assert.deepEqual(fake.closeOrder, ['oldest'])
  assert.deepEqual(tracker.getDiagnostics(), { openHandles: 2, openReadHandles: 2, openWriteHandles: 0, maxOpenHandles: 2, evictedTotal: 1 })
  await tracker.dispose()
})

test('buffered writes, active reads, and active iterators are never evicted', async () => {
  let clock = 0
  let releaseRead: (() => void) | undefined
  const pendingRead = new Promise<void>((resolve) => { releaseRead = resolve })
  const fake = fixture({ pendingRead })
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 100, maxOpenHandles: 1 })
  const write = await fake.persistence.open('buffered', 'write')
  write.buffered.push('event')
  const active = await fake.persistence.open('active-read', 'read')
  const read = active.read?.()
  clock = 100
  await tracker.sweep()
  assert.deepEqual(fake.closeOrder, [])

  write.buffered.length = 0
  releaseRead?.()
  await read
  await tracker.sweep()
  assert.deepEqual(fake.closeOrder, ['active-read'])
  assert.equal(write.closed, false)

  const iteratorHandle = await fake.persistence.open('iterator', 'read')
  let releaseNext: ((value: IteratorResult<unknown>) => void) | undefined
  const pendingNext = new Promise<IteratorResult<unknown>>((resolve) => { releaseNext = resolve })
  Object.defineProperty(iteratorHandle, Symbol.asyncIterator, {
    configurable: true,
    value: () => ({
      next: () => pendingNext,
      return: async () => ({ done: true, value: undefined }),
      [Symbol.asyncIterator]() { return this },
    }),
  })
  const iterator = (iteratorHandle as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator]()
  const next = iterator.next()
  await tracker.sweep()
  assert.equal(iteratorHandle.closed, false)
  releaseNext?.({ done: false, value: 'live' })
  await next
  await iterator.return?.()
  clock = 200
  await tracker.sweep()
  assert.equal(iteratorHandle.closed, true)

  const subscribed = await fake.persistence.open('subscriber', 'read')
  const unsubscribe = subscribed.subscribe!()
  clock = 300
  await tracker.sweep()
  assert.equal(subscribed.closed, false)
  unsubscribe()
  clock = 400
  await tracker.sweep()
  assert.equal(subscribed.closed, true)
  await tracker.dispose()
})

test('flushAll is a barrier against concurrent eviction', async () => {
  let clock = 0
  let releaseFlush: (() => void) | undefined
  const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve })
  const fake = fixture()
  const originalFlushAll = fake.persistence.flushAll
  fake.persistence.flushAll = async () => { await flushGate; await originalFlushAll() }
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 100, maxOpenHandles: 1 })
  await fake.persistence.open('barrier', 'read')
  clock = 100
  const flushing = fake.persistence.flushAll()
  await Promise.resolve()
  await tracker.sweep()
  assert.deepEqual(fake.closeOrder, [])
  releaseFlush?.()
  await flushing
  await tracker.sweep()
  assert.deepEqual(fake.closeOrder, ['barrier'])
  await tracker.dispose()
})

test('TTL and cap eviction preserve write ownership until the owner explicitly closes', async () => {
  let clock = 0
  const fake = fixture()
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 10_000, maxOpenHandles: 1 })
  const owner = await fake.persistence.open('locked', 'write')
  await fake.persistence.open('second-writer', 'write')
  await fake.persistence.open('other', 'read')
  clock = 10_001
  await tracker.sweep()

  assert.deepEqual(fake.closeOrder, ['other'])
  assert.equal(fake.lockOwners.has('locked'), true)
  assert.equal(fake.lockOwners.has('second-writer'), true)
  assert.equal(tracker.getDiagnostics().openHandles, 2)
  await assert.rejects(() => fake.persistence.open('locked', 'write'), /write lock held/)
  await tracker.dispose()
  assert.equal(owner.closed, false)
  await owner.close()
  assert.equal(fake.lockOwners.has('locked'), false)
  await assert.doesNotReject(() => fake.persistence.open('locked', 'write'))
})

test('backend-routed messages and completion persist after TTL and cap sweeps', async () => {
  let clock = 0
  const fake = fixture()
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 100, maxOpenHandles: 1 })
  const owner = await fake.persistence.open('live', 'write')
  fake.emit('live', { type: 'user/message', seq: 0 })
  await fake.flushSession('live')
  clock = 101
  await fake.persistence.open('cold-reader', 'read')
  await tracker.sweep()

  // DSH routes live events and flushes directly to the backend writer, not its proxy.
  fake.emit('live', { type: 'assistant/message', seq: 1 })
  fake.emit('live', { type: 'turn/end', seq: 2, reason: { kind: 'completed' } })
  await fake.flushSession('live')
  await fake.persistence.flushAll()
  assert.equal(fake.writers.has('live'), true)
  assert.deepEqual(fake.persisted, [
    { type: 'user/message', seq: 0 },
    { type: 'assistant/message', seq: 1 },
    { type: 'turn/end', seq: 2, reason: { kind: 'completed' } },
  ])
  await tracker.dispose()
  await owner.close()
})

test('write-only handles do not schedule an eviction timer, even above the cap', async (t) => {
  const timer = t.mock.method(globalThis, 'setTimeout')
  const fake = fixture()
  const tracker = controller(fake.persistence, () => 0, { idleTtlMs: 100, maxOpenHandles: 1 })
  await fake.persistence.open('first-writer', 'write')
  await fake.persistence.open('second-writer', 'write')
  assert.equal(timer.mock.callCount(), 0)
  await tracker.dispose()
})

test('disabled eviction leaves the persistence service untouched', async () => {
  const fake = fixture()
  const originalOpen = fake.persistence.open
  assert.equal(installSessionHandleEviction(fake.persistence, {
    settings: { enabled: false, idleTtlMs: 100, maxOpenHandles: 1 },
  }), undefined)
  assert.equal(fake.persistence.open, originalOpen)
})

test('dispose closes safe readers, preserves writers, and releases tracker bookkeeping', async () => {
  const fake = fixture()
  const tracker = controller(fake.persistence, () => 0, { idleTtlMs: 600_000, maxOpenHandles: 1 })
  await fake.persistence.open('reader', 'read')
  const writer = await fake.persistence.open('writer', 'write')

  assert.deepEqual(tracker.getDiagnostics(), { openHandles: 2, openReadHandles: 1, openWriteHandles: 1, maxOpenHandles: 1, evictedTotal: 0 })
  await tracker.dispose()

  assert.deepEqual(fake.closeOrder, ['reader'])
  assert.equal(writer.closed, false)
  assert.deepEqual(tracker.getDiagnostics(), { openHandles: 0, openReadHandles: 0, openWriteHandles: 0, maxOpenHandles: 1, evictedTotal: 0 })
})

test('blocked readers past TTL or cap do not spin a 1ms timer loop and reschedule on release', async (t) => {
  let clock = 0
  const scheduled: Array<{ fn: () => void; delay: number }> = []
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, delay?: number) => {
    scheduled.push({ fn, delay: delay ?? 0 })
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  t.mock.method(globalThis, 'clearTimeout', (() => undefined) as typeof clearTimeout)

  const fake = fixture()
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 100, maxOpenHandles: 1 })
  await fake.persistence.open('writer-1', 'write')
  const subscribed = await fake.persistence.open('subscribed-reader', 'read')
  const unsubscribe = subscribed.subscribe!()
  assert.equal(scheduled.length, 1)

  // Fire the initial sweep timer while the reader is blocked by an active subscription.
  clock = 10_000
  const firstTimer = scheduled.shift()!
  firstTimer.fn()
  await tracker.sweep()
  assert.equal(subscribed.closed, false)
  // No retry timer should be armed while internally blocked.
  assert.deepEqual(scheduled, [])

  // Once unsubscribed, eviction is immediately scheduled.
  unsubscribe()
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0]!.delay, 1)

  await tracker.dispose()
})

test('externally blocked reader backs off instead of spinning at 1ms', async (t) => {
  let clock = 0
  const scheduled: Array<{ fn: () => void; delay: number }> = []
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, delay?: number) => {
    scheduled.push({ fn, delay: delay ?? 0 })
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  t.mock.method(globalThis, 'clearTimeout', (() => undefined) as typeof clearTimeout)

  const fake = fixture()
  const tracker = controller(fake.persistence, () => clock, { idleTtlMs: 60_000, maxOpenHandles: 1 })
  await fake.persistence.open('writer-1', 'write')
  const external = await fake.persistence.open('external-reader', 'read')
  external.subscribers = new Set(['external-listener'])
  assert.equal(scheduled.length, 1)

  clock = 120_000
  const firstTimer = scheduled.shift()!
  firstTimer.fn()
  await tracker.sweep()
  assert.equal(external.closed, false)
  assert.deepEqual(scheduled.map((item) => item.delay), [5_000])

  await tracker.dispose()
})
