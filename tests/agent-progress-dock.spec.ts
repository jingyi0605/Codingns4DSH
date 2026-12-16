import assert from 'node:assert/strict'
import { createElement } from 'react'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { registerAgentProgressUi } from '../src/client/agent-progress.js'
import { createInteractionPresentationBridge } from '../src/dsh-capabilities/client/interaction-presentation-adapter.js'
import { publishSessionAdapter, removeSessionAdapter } from '../src/client/session-adapter-cache.js'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

test('切换会话时不复用旧进度，已清空的 DSH 步骤不被 AGY 历史重新填充', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
    for (const id of ['a', 'b', 'c']) removeSessionAdapter(id)
  })
  publishSessionAdapter('a', 'antigravity')
  publishSessionAdapter('b', 'zcode')
  publishSessionAdapter('c', 'dsh')
  const native = { component: () => null, options: { id: 'todo' } }
  const requests: string[] = []
  let wrapper: any
  const dispose = registerAgentProgressUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      entries: () => [native],
      subscribe: () => () => {},
      register: (_options: unknown, component: unknown) => {
        wrapper = component
        return () => { wrapper = undefined }
      },
    },
    locale: {
      bind: () => (key: string) => key,
      getSnapshot: () => ({ revision: 0 }),
      subscribe: () => () => {},
    },
    rpc: { async call(_channel: string, endpoint: string, payload: { sessionId: string }) {
      assert.equal(endpoint, 'cli/session/progress')
      requests.push(payload.sessionId)
      return { ok: true, value: { goal: null, todos: [{ content: payload.sessionId, status: 'pending' }] } }
    } },
  } as never)
  let todos: unknown = null
  const props = (sessionId: string) => ({ sessionId, useProjection: () => todos })
  const renderer = createHookRenderer(wrapper, props('a'), { checkHookOrder: true })
  const list = (id: string) => {
    const child = (renderer.render(props(id)) as any).props.children[1]
    assert.equal(child.type, native.component)
    return child.props.useProjection('todos')
  }
  try {
    assert.equal(list('a'), null)
    await setImmediate()
    assert.deepEqual(list('a'), [{ content: 'a', status: 'pending' }])
    todos = []
    assert.deepEqual(list('a'), [])
    assert.deepEqual(list('b'), [])
    await setImmediate()
    assert.deepEqual(list('b'), [{ content: 'b', status: 'pending' }])
    assert.deepEqual(list('c'), [])
    assert.deepEqual(requests, ['a', 'b'])
  } finally {
    renderer.dispose()
    dispose()
  }
  assert.equal(wrapper, undefined)
})

test('ZCode 实时 todo/write 更新与清空不会被在飞、滞后或失败的 DB 快照回退，且保留纯 DB 新状态更新', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
    removeSessionAdapter('zcode-live')
  })
  publishSessionAdapter('zcode-live', 'zcode')
  const native = { component: () => null, options: { id: 'todo' } }
  let wrapper: any
  const pendingResolvers: Array<(value: any) => void> = []
  const dispose = registerAgentProgressUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      entries: () => [native],
      subscribe: () => () => {},
      register: (_options: unknown, component: unknown) => {
        wrapper = component
        return () => { wrapper = undefined }
      },
    },
    locale: { bind: () => (key: string) => key, getSnapshot: () => ({ revision: 0 }), subscribe: () => () => {} },
    rpc: {
      call: () => new Promise(resolve => { pendingResolvers.push(resolve) }),
    },
  } as never)

  const stepRunning = [{ content: 'Build', status: 'in_progress' }]
  const stepDone = [{ content: 'Build', status: 'completed' }]
  const stepFresh = [{ content: 'Deploy', status: 'pending' }]
  let todos: unknown = stepRunning
  let running = true
  const props = () => ({
    sessionId: 'zcode-live',
    useProjection: () => todos,
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
  })
  const renderer = createHookRenderer(wrapper, props(), { checkHookOrder: true })
  const readTodos = () => (renderer.render(props()) as any).props.children[1].props.useProjection('todos')
  try {
    assert.deepEqual(readTodos(), stepRunning)
    assert.equal(pendingResolvers.length, 1)
    // Live todo/write completes the step while RPC #1 (with older in_progress) is still in flight.
    todos = stepDone
    assert.deepEqual(readTodos(), stepDone)
    pendingResolvers.shift()!({ ok: true, value: { goal: null, todos: stepRunning } })
    await setImmediate()
    assert.deepEqual(readTodos(), stepDone, 'in-flight stale DB snapshot must not regress live todo/write')

    // Trigger another refresh while DB still lags with stepRunning.
    running = false
    readTodos()
    await setImmediate()
    assert.equal(pendingResolvers.length, 1)
    pendingResolvers.shift()!({ ok: true, value: { goal: null, todos: stepRunning } })
    await setImmediate()
    assert.deepEqual(readTodos(), stepDone, 'lagging DB snapshot must not overwrite live todo/write')

    // Explicit clear to [] must survive both failed RPC and lagging DB snapshot.
    todos = []
    assert.deepEqual(readTodos(), [])
    running = true
    readTodos()
    await setImmediate()
    pendingResolvers.shift()!({ ok: false, error: { code: 'TEMPORARY', message: 'db busy' } })
    await setImmediate()
    assert.deepEqual(readTodos(), [], 'RPC failure must not resurrect old steps over cleared native list')

    running = false
    readTodos()
    await setImmediate()
    pendingResolvers.shift()!({ ok: true, value: { goal: null, todos: stepDone } })
    await setImmediate()
    assert.deepEqual(readTodos(), [], 'stale pre-clear snapshot must not resurrect cleared steps')

    // Once ZCode DB advances to a brand new snapshot, DB-only updates still take effect.
    running = true
    readTodos()
    await setImmediate()
    pendingResolvers.shift()!({ ok: true, value: { goal: null, todos: stepFresh } })
    await setImmediate()
    assert.deepEqual(readTodos(), stepFresh)
  } finally {
    renderer.dispose()
    dispose()
  }
})

test('缺少 slots.inject 或 slots.register 时 registerAgentProgressUi 安静降级不抛错', () => {
  const disposeMissingInject = registerAgentProgressUi({
    slots: { entries: () => [], subscribe: () => () => {}, register: () => () => {} },
  } as never)
  assert.doesNotThrow(() => disposeMissingInject())
  const disposeMissingRegister = registerAgentProgressUi({
    slots: { inject: (_n: string, fn: () => () => void) => fn(), entries: () => [], subscribe: () => () => {} },
  } as never)
  assert.doesNotThrow(() => disposeMissingRegister())
})

test('旧版 Host 返回 CODINGNS_RPC_NOT_FOUND 后按 Host 停止轮询，不影响其他 Host', async t => {
  const previousDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const doc = new EventTarget()
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
  const scheduledDelays: number[] = []
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number) => {
    scheduledDelays.push(delay ?? 0)
    return originalSetTimeout(fn, 60_000)
  }) as typeof setTimeout
  const oldSession1 = createVirtualSessionId('legacy-host', 's1')
  const oldSession2 = createVirtualSessionId('legacy-host', 's2')
  const newSession = 'local-codex'
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    if (previousDoc) Object.defineProperty(globalThis, 'document', previousDoc)
    else Reflect.deleteProperty(globalThis, 'document')
    for (const id of [oldSession1, oldSession2, newSession]) removeSessionAdapter(id)
  })
  publishSessionAdapter(oldSession1, 'codex')
  publishSessionAdapter(oldSession2, 'codex')
  publishSessionAdapter(newSession, 'codex')

  const native = { component: () => null, options: { id: 'todo' } }
  let wrapper: any
  const called: string[] = []
  const dispose = registerAgentProgressUi({
    slots: {
      inject: (_name: string, mount: () => () => void) => mount(),
      entries: () => [native],
      subscribe: () => () => {},
      register: (_options: unknown, component: unknown) => {
        wrapper = component
        return () => { wrapper = undefined }
      },
    },
    locale: { bind: () => (key: string) => key, getSnapshot: () => ({ revision: 0 }), subscribe: () => () => {} },
    rpc: {
      async call(_channel: string, _endpoint: string, payload: { sessionId: string }) {
        called.push(payload.sessionId)
        if (payload.sessionId === oldSession1 || payload.sessionId === oldSession2) {
          return { ok: false, error: { code: 'CODINGNS_RPC_NOT_FOUND', message: '未知 Codingns4DSH RPC: cli/session/progress' } }
        }
        return { ok: true, value: { goal: null } }
      },
    },
  } as never)

  const props = (sessionId: string, running: boolean) => ({
    sessionId,
    useProjection: () => null,
    useSession: (select: (s: { running: boolean }) => unknown) => select({ running }),
  })
  const renderer = createHookRenderer(wrapper, props(oldSession1, true), { checkHookOrder: true })
  try {
    renderer.render(props(oldSession1, true))
    await setImmediate()
    assert.deepEqual(called, [oldSession1])
    assert.deepEqual(scheduledDelays, [], 'unsupported Host must not schedule polling timers')

    // Switching to another session on the same legacy Host must not probe again immediately.
    renderer.render(props(oldSession2, true))
    await setImmediate()
    assert.deepEqual(called, [oldSession1])
    assert.deepEqual(scheduledDelays, [])

    // Local Host still polls, and slows down when idle with no goal.
    renderer.render(props(newSession, false))
    await setImmediate()
    assert.deepEqual(called, [oldSession1, newSession])
    assert.equal(scheduledDelays.length, 1)
    assert.ok(scheduledDelays[0]! >= 30_000, `expected idle poll delay >= 30000ms, got ${scheduledDelays[0]}`)

    // Active turn switches immediately to fast 2500ms cadence.
    renderer.render(props(newSession, true))
    await setImmediate()
    assert.equal(scheduledDelays.at(-1), 2500)
  } finally {
    renderer.dispose()
    dispose()
  }
})

test('进度面板与会话翻译插槽在任意注册顺序与热重载下均保持 翻译 -> 进度 -> 原生 层次', async () => {
  const core = new SlotCore()
  core.register({ name: 'root', children: { 'conversation.input.dock': { kind: 'list', scope: 'session' } } } as any, () => null)
  const slots = {
    register: core.register.bind(core),
    entries: core.entries.bind(core),
    subscribe: core.subscribe.bind(core),
    inject: (_name: string, mount: () => () => void) => mount(),
  }
  const nativeTodo = () => null
  const services = {
    slots,
    locale: { bind: () => (key: string) => key, getSnapshot: () => ({ revision: 0 }), subscribe: () => () => {} },
    rpc: { async call() { return { ok: true, value: null } } },
  } as never
  const bridge = createInteractionPresentationBridge({ slots })
  const translationMarker = (props: { original: unknown }) => createElement('div', { 'data-test-translation': true }, props.original as any)

  // Case 1: Translation mounts BEFORE Progress and BEFORE delayed Native TodoDock.
  const stopTranslation1 = bridge.todos(props => createElement(translationMarker, { original: props.original }), createElement)
  const stopProgress1 = registerAgentProgressUi(services)
  const removeNative = slots.register({ name: 'conversation.input.dock', id: 'todo' } as any, nativeTodo)
  await setImmediate()

  const assertComposed = () => {
    const top = slots.entries('conversation.input.dock')[0]!
    assert.equal(top.options.priority, -100)
    const outer = (top.component as any)({ sessionId: 's', useProjection: () => null })
    assert.equal(outer.type, translationMarker)
    // Original inside translation must be AgentProgressDock (not raw nativeTodo).
    assert.notEqual(outer.props.original.type, nativeTodo)
  }
  assertComposed()

  // Case 2: Disable Progress -> Translation falls back cleanly to Native; re-enable Progress -> Translation re-wraps Progress.
  stopProgress1()
  await setImmediate()
  {
    const top = slots.entries('conversation.input.dock')[0]!
    const outer = (top.component as any)({ sessionId: 's', useProjection: () => null })
    assert.equal(outer.props.original.type, nativeTodo)
  }
  const stopProgress2 = registerAgentProgressUi(services)
  await setImmediate()
  assertComposed()

  // Case 3: Hot-reload Translation while Progress stays active.
  stopTranslation1()
  await setImmediate()
  const stopTranslation2 = bridge.todos(props => createElement(translationMarker, { original: props.original }), createElement)
  await setImmediate()
  assertComposed()

  stopTranslation2()
  stopProgress2()
  removeNative()
})
