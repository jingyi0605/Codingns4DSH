import assert from 'node:assert/strict'
import test from 'node:test'
import {
  startWorkspaceSessionRightbarDom,
  WORKSPACE_RIGHTBAR_RATIO_STORAGE_KEY,
} from '../data/build/dist/client/workspace-session-rightbar-dom.js'

class FakeStyle {
  left = ''
  private readonly values = new Map<string, string>()
  setProperty(name: string, value: string): void { this.values.set(name, value) }
  getPropertyValue(name: string): string { return this.values.get(name) ?? '' }
}

class FakeHandle {
  measurements = 0
  readonly style = new FakeStyle()
  offsetParent: { getBoundingClientRect: () => { left: number; right: number; width: number } } | null = null
  left = 700
  matches(selector: string): boolean { return selector.includes('rightbar') }
  closest(): null { return null }
  getBoundingClientRect(): { left: number; width: number } { this.measurements++; return { left: this.left, width: 0 } }
}

class PointerHandle extends FakeHandle {
  readonly events: string[] = []
  setPointerCapture(_pointerId: number): void { throw new Error('synthetic pointer capture is unavailable') }
  dispatchEvent(event: { type: string }): boolean {
    this.events.push(event.type)
    if (event.type === 'pointerdown') this.setPointerCapture(1)
    return true
  }
}

class FakeDocument {
  queries = 0
  readonly documentElement = {}
  private readonly listeners = new Map<string, () => void>()
  handle: FakeHandle | null
  constructor(handle: FakeHandle) { this.handle = handle }
  querySelector(): FakeHandle | null { this.queries++; return this.handle }
  addEventListener(name: string, listener: () => void): void { this.listeners.set(name, listener) }
  removeEventListener(name: string): void { this.listeners.delete(name) }
  emit(name: string): void { this.listeners.get(name)?.() }
}

class FakeWindow {
  innerWidth = 1000
  private readonly listeners = new Map<string, () => void>()
  addEventListener(name: string, listener: () => void): void { this.listeners.set(name, listener) }
  removeEventListener(name: string): void { this.listeners.delete(name) }
  emit(name: string): void { this.listeners.get(name)?.() }
}

class FakeStorage {
  writes = 0
  private value: string | null
  constructor(value: string | null = null) { this.value = value }
  getItem(key: string): string | null { return key === WORKSPACE_RIGHTBAR_RATIO_STORAGE_KEY ? this.value : null }
  setItem(key: string, value: string): void { this.writes++; if (key === WORKSPACE_RIGHTBAR_RATIO_STORAGE_KEY) this.value = value }
  read(): string | null { return this.value }
}

test('右侧栏比例会在拖拽后写入并在下一次加载恢复', async () => {
  const firstHandle = new FakeHandle()
  const firstDocument = new FakeDocument(firstHandle)
  const firstStorage = new FakeStorage()
  const firstController = startWorkspaceSessionRightbarDom({
    document: firstDocument as unknown as Document,
    window: new FakeWindow() as unknown as Window,
    storage: firstStorage,
    MutationObserver: undefined,
  })
  await Promise.resolve()
  assert.equal(firstStorage.read(), '0.3')

  firstDocument.emit('mousedown')
  firstHandle.left = 600
  firstDocument.emit('mouseup')
  await Promise.resolve()
  assert.equal(firstStorage.read(), '0.4')
  firstController.dispose()

  const restoredHandle = new FakeHandle()
  restoredHandle.left = 800
  const restoredStorage = new FakeStorage('0.4')
  const restoredController = startWorkspaceSessionRightbarDom({
    document: new FakeDocument(restoredHandle) as unknown as Document,
    window: new FakeWindow() as unknown as Window,
    storage: restoredStorage,
    MutationObserver: undefined,
  })
  await Promise.resolve()
  assert.equal(restoredHandle.style.left, '600px')

  // 宿主在插件之后重新渲染默认值时，下一轮扫描必须再次恢复已保存比例。
  restoredHandle.style.left = ''
  restoredHandle.left = 800
  restoredController.refresh()
  await Promise.resolve()
  assert.equal(restoredHandle.style.left, '600px')

  // 用户重新拖拽后，保存值应切换到新的比例，而不是被旧值强行覆盖。
  const restoredDocument = new FakeDocument(restoredHandle)
  const userController = startWorkspaceSessionRightbarDom({
    document: restoredDocument as unknown as Document,
    window: new FakeWindow() as unknown as Window,
    storage: restoredStorage,
    MutationObserver: undefined,
  })
  await Promise.resolve()
  restoredDocument.emit('mousedown')
  restoredHandle.style.left = ''
  restoredHandle.left = 550
  restoredDocument.emit('mouseup')
  await Promise.resolve()
  assert.equal(restoredStorage.read(), '0.45')
  userController.dispose()
  restoredController.dispose()
})

test('无关流式内容和左侧树 mutation 不查询或测量右栏，相同比例只写入一次', async (t) => {
  let mutation: (records?: unknown[]) => void = () => undefined
  class Observer {
    constructor(callback) { mutation = callback }
    observe() {}
    disconnect() {}
  }
  const handle = new FakeHandle()
  const document = new FakeDocument(handle)
  const storage = new FakeStorage()
  const window = new FakeWindow()
  const controller = startWorkspaceSessionRightbarDom({
    document: document as never, window: window as never, storage, MutationObserver: Observer as never,
  })
  t.after(() => controller.dispose())
  await Promise.resolve()
  const measurements = handle.measurements
  const queries = document.queries
  let subtreeQueries = 0
  const unrelated = { matches: () => false, closest: () => ({}), querySelector: () => { subtreeQueries++; return null } }
  const outside = { closest: () => null }
  for (const selector of ['[data-conversation-session]', '[role="tree"]']) {
    const parent = { closest: (value: string) => value.includes(selector) ? parent : null }
    mutation([{ type: 'childList', target: { nodeType: 3, parentElement: parent }, addedNodes: [unrelated], removedNodes: [unrelated] }])
    await Promise.resolve()
  }
  for (const type of ['attributes', 'childList']) {
    for (let index = 0; index < 10; index++) {
      mutation([{ type, attributeName: 'style', target: unrelated, addedNodes: [unrelated], removedNodes: [] }])
      await Promise.resolve()
    }
  }
  assert.equal(document.queries, queries)
  assert.equal(subtreeQueries, 0)
  assert.equal(handle.measurements, measurements)
  assert.equal(storage.writes, 1)

  // 空 records 兼容旧 fake；有效扫描和无变化的 pointerup 也不重写存储。
  mutation([])
  await Promise.resolve()
  document.emit('pointerup')
  await Promise.resolve()
  assert.equal(storage.writes, 1)
  handle.left = 600
  document.emit('pointerup')
  await Promise.resolve()
  assert.equal(storage.read(), '0.4')
  assert.equal(storage.writes, 2)

  // 句柄样式、布局节点增删和侧栏开关仍触发恢复。
  for (const record of [
    { type: 'attributes', target: handle, attributeName: 'style' },
    { type: 'attributes', target: unrelated, attributeName: 'data-sidebar-right-open' },
    { type: 'attributes', target: unrelated, attributeName: 'class', oldValue: 'workbench-shell' },
    { type: 'childList', target: outside, addedNodes: [handle], removedNodes: [] },
    { type: 'childList', target: outside, addedNodes: [], removedNodes: [handle] },
    { type: 'childList', target: outside, addedNodes: [{ querySelector: () => handle }], removedNodes: [] },
  ]) {
    handle.style.left = ''
    handle.left = 800
    controller.refresh()
    await Promise.resolve()
    handle.style.left = ''
    const before = document.queries
    mutation([record])
    await Promise.resolve()
    assert.equal(document.queries, before + 1)
  }
  assert.equal(storage.writes, 2)
  window.innerWidth = 1200
  window.emit('resize')
  await Promise.resolve()
  assert.equal(handle.style.left, '720px')
})

test('已有存储比例在初始化和无变化的用户提交时不重复写入', async () => {
  const document = new FakeDocument(new FakeHandle())
  const storage = new FakeStorage('0.3')
  const controller = startWorkspaceSessionRightbarDom({ document: document as never, window: new FakeWindow() as never, storage })
  await Promise.resolve()
  document.emit('mouseup')
  await Promise.resolve()
  assert.equal(storage.writes, 0)
  controller.dispose()
})

test('恢复比例使用句柄定位父容器坐标，而不是视口坐标', async () => {
  const handle = new FakeHandle()
  handle.offsetParent = { getBoundingClientRect: () => ({ left: 320, right: 1120, width: 800 }) }
  const storage = new FakeStorage('0.4')
  const controller = startWorkspaceSessionRightbarDom({
    document: new FakeDocument(handle) as unknown as Document,
    window: new FakeWindow() as unknown as Window,
    storage,
    MutationObserver: undefined,
  })
  await Promise.resolve()
  assert.equal(handle.style.left, '480px')
  controller.dispose()
})

test('宿主支持 Pointer Events 时通过原生拖拽更新布局状态', async () => {
  const handle = new PointerHandle()
  handle.left = 800
  const document = new FakeDocument(handle)
  const PointerEventCtor = class {
    readonly type: string
    constructor(type: string) { this.type = type }
  }
  const window = Object.assign(new FakeWindow(), {
    document: {},
    PointerEvent: PointerEventCtor,
  })
  const storage = new FakeStorage('0.4')
  const controller = startWorkspaceSessionRightbarDom({
    document: document as unknown as Document,
    window: window as unknown as Window,
    storage,
    MutationObserver: undefined,
  })
  await Promise.resolve()
  assert.deepEqual(handle.events, ['pointerdown', 'pointermove', 'pointerup'])
  assert.equal(handle.style.left, '')
  controller.dispose()
})

test('A host width constraint does not replay resize gestures on every DOM mutation', async (t) => {
  let mutation: () => void = () => undefined
  let disconnected = false
  class Observer {
    constructor(callback: () => void) { mutation = callback }
    observe(): void {}
    disconnect(): void { disconnected = true }
  }
  class ConstrainedHandle extends PointerHandle {
    override dispatchEvent(event: { type: string }): boolean {
      super.dispatchEvent(event)
      if (event.type === 'pointerup') {
        // The native layout must retain room for the conversation and sidebar.
        this.left = 700
        this.style.left = '700px'
      }
      return true
    }
  }
  const handle = new ConstrainedHandle()
  handle.left = 800
  const document = new FakeDocument(handle)
  const window = Object.assign(new FakeWindow(), {
    document,
    PointerEvent: class {
      readonly type: string
      constructor(type: string) { this.type = type }
    },
  })
  const storage = new FakeStorage('0.6')
  const controller = startWorkspaceSessionRightbarDom({
    document: document as unknown as Document,
    window: window as unknown as Window,
    storage,
    MutationObserver: Observer as unknown as typeof MutationObserver,
  })
  t.after(() => controller.dispose())
  await Promise.resolve()
  for (let index = 0; index < 8; index++) {
    mutation()
    await Promise.resolve()
  }
  const attempts = () => handle.events.filter((type) => type === 'pointerdown').length
  assert.equal(attempts(), 1, 'Git updates and session switches must not restart the same rejected resize')
  assert.equal(storage.read(), '0.6', 'Keep the preference for a viewport that can accommodate it')

  window.emit('resize')
  await Promise.resolve()
  assert.equal(attempts(), 1, 'An unchanged viewport must not replay the gesture')
  window.innerWidth = 1200
  window.emit('resize')
  await Promise.resolve()
  assert.equal(attempts(), 2, 'A different container width allows one new restore attempt')

  document.emit('mousedown')
  handle.style.left = '600px'
  document.emit('mouseup')
  await Promise.resolve()
  assert.equal(storage.read(), '0.5', 'A subsequent user resize still updates the preference')
  mutation()
  await Promise.resolve()
  assert.equal(attempts(), 2)

  const replacement = new ConstrainedHandle()
  document.handle = replacement
  mutation()
  await Promise.resolve()
  assert.equal(replacement.events.length, 3, 'A replacement handle gets its own restore attempt')
  mutation()
  await Promise.resolve()
  assert.equal(replacement.events.length, 3)
  document.handle = null
  mutation()
  await Promise.resolve()
  document.handle = replacement
  mutation()
  await Promise.resolve()
  assert.equal(replacement.events.length, 6, 'Reopening after the handle disappears allows restoration')

  controller.dispose()
  mutation()
  window.emit('resize')
  await Promise.resolve()
  assert.equal(attempts(), 2)
  assert.equal(replacement.events.length, 6)
  assert.equal(disconnected, true)
})
