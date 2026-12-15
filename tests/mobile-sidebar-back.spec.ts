import assert from 'node:assert/strict'
import test from 'node:test'
import { startMobileSidebarBack } from '../data/build/dist/client/mobile-sidebar-back.js'

test('远程手机返回先关右栏，再开左栏，保留路由状态并在卸载时撤销监听', t => {
  const listeners = new Map<string, (event: unknown) => void>()
  const calls: string[] = []
  const entries: Record<string, unknown>[] = [{ route: 'chat' }]
  let collapsed = true
  let right = true
  let disconnected = false
  const globals = {
    document: { documentElement: {} },
    location: { href: 'https://example.test/chat' },
    history: {
      get state() { return entries.at(-1) },
      replaceState(value: Record<string, unknown>) { entries[entries.length - 1] = value },
      pushState(value: Record<string, unknown>) { entries.push(value) },
      back() { calls.push('leave') },
    },
    window: {
      addEventListener(name: string, listener: (event: unknown) => void) { listeners.set(name, listener) },
      removeEventListener(name: string, listener: (event: unknown) => void) {
        if (listeners.get(name) === listener) listeners.delete(name)
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() { disconnected = true }
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const dispose = startMobileSidebarBack({
    isMobile: () => true,
    readLeftCollapsed: () => collapsed,
    openLeft() { collapsed = false; calls.push('left') },
    closeRight() {
      if (!right) return false
      right = false
      calls.push('right')
      return true
    },
  })
  const back = () => {
    entries.pop()
    listeners.get('popstate')!({ state: entries.at(-1), isTrusted: true })
  }
  listeners.get('resize')!({})
  assert.deepEqual(entries.map(entry => entry.route), ['chat', 'chat'])
  listeners.get('popstate')!({ state: entries[0], isTrusted: false })
  assert.deepEqual(calls, [])
  back()
  assert.deepEqual(calls, ['right'])
  assert.equal(entries.length, 2)
  back()
  assert.deepEqual(calls, ['right', 'left'])
  assert.equal(entries.length, 1)
  collapsed = true
  listeners.get('resize')!({})
  collapsed = false
  back()
  assert.deepEqual(calls, ['right', 'left', 'leave'])
  dispose()
  assert.equal(listeners.size, 0)
  assert.equal(disconnected, true)
})
