import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { mergePortChecks, registerDebugUi } from '../src/client/debug/ui.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

const check = { id: 'first', port: 3000, listening: true, process: { pid: 42, command: 'example', startToken: 'one' } }

test('端口检查仅换 ID 时复用状态，端口、进程身份或配置变化时更新', () => {
  const current = { web: check }
  assert.equal(mergePortChecks(current, { web: { ...check, id: 'second', process: { ...check.process } } }), current)
  for (const next of [
    {}, { other: check }, { web: { ...check, port: 4000 } },
    { web: { ...check, listening: false, process: null } },
    { web: { ...check, process: { ...check.process, startToken: 'two' } } },
  ]) assert.equal(mergePortChecks(current, next), next)
})

test('调试页隐藏暂停，恢复立即刷新，按钮使用最新检查 ID，卸载释放监听', async (t) => {
  const dom = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
  let tick: () => void
  let checks = 0
  let killed: string | undefined
  const globals = {
    document: dom, window: { confirm: () => true },
    setInterval(callback: () => void) { tick = callback; return 1 },
    clearInterval() {},
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const profile = { id: 'web', name: 'web', port: 3000, command: 'example', args: [], proxy: { enabled: false } }
  const rpc = { async call(_channel: string, method: string, payload: { checkId: string }) {
    if (method === 'debug/port/kill') killed = payload.checkId
    if (method === 'debug/port/check') return { ok: true, value: { ...check, id: String(++checks) } }
    if (method === 'debug/config/get') return { ok: true, value: { profiles: [profile] } }
    return { ok: true, value: [] }
  } }
  let view: ReturnType<typeof createHookRenderer<any, any>>
  const ctx = {
    locale: { bind: () => (key: string) => key, subscribe: () => () => {}, getSnapshot: () => ({ revision: 0 }) },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject: (_name: string, register: () => unknown) => register(),
      register(options: any, component: any) {
        view = createHookRenderer(component, { ...options.inject(), sessionId: 'session' })
        return () => view.dispose()
      },
    },
  }
  const dispose = registerDebugUi(ctx as never, rpc as never, {}, () => ({ environment: () => ({ workspaceId: 'workspace' }) }))
  view!.render()
  await setImmediate()
  view!.render()
  tick!()
  await setImmediate()
  assert.equal(checks, 0)
  dom.visibilityState = 'visible'
  dom.dispatchEvent(new Event('visibilitychange'))
  await setImmediate()
  assert.equal(checks, 1)
  const tree = view!.render()
  function findKill(node: any): any {
    if (node?.props?.title === 'debug.killPortHint') return node
    const children = Array.isArray(node) ? node : node?.props?.children
    if (children) return [children].flat().map(findKill).find(Boolean)
  }
  const button = findKill(tree)
  tick!()
  await setImmediate()
  assert.equal(checks, 2)
  button.props.onClick()
  await setImmediate()
  assert.equal(killed, '2')
  dispose()
  dom.dispatchEvent(new Event('visibilitychange'))
  assert.equal(checks, 2)
})
