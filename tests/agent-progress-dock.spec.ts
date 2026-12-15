import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { registerAgentProgressUi } from '../src/client/agent-progress.js'
import { publishSessionAdapter, removeSessionAdapter } from '../src/client/session-adapter-cache.js'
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
