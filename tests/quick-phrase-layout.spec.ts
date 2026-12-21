import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { registerQuickPhraseSlot } from '../data/build/dist/client/quick-phrase-slot.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'
import {
  applyQuickPhraseOrder,
  matchesDshCssModuleClass,
  QUICK_PHRASE_FALLBACK_MARGIN,
  QUICK_PHRASE_GAP_SCALE,
  QUICK_PHRASE_PERMISSION_ORDER,
  QUICK_PHRASE_TRIGGER_ORDER,
  readQuickPhraseMargin,
} from '../data/build/dist/client/quick-phrase-layout.js'

/**
 * 复刻 DSH 输入工具栏：添加附件按钮、隐藏的文件输入、权限/规划组，最后是
 * conversation.input.left 槽位（锚点 display: contents，不生成盒子）。
 */
function createToolbar() {
  const tools = new FakeElement('div')
  tools.display = 'flex'
  tools.columnGap = '12px'
  const addButton = new FakeElement('button')
  const addWrapper = new FakeElement('span')
  addWrapper.append(addButton)
  const fileInput = new FakeElement('input')
  fileInput.display = 'none'
  const permissionGroup = new FakeElement('div')
  permissionGroup.append(new FakeElement('button'))
  const slotAnchor = new FakeElement('div')
  slotAnchor.display = 'contents'
  const trigger = new FakeElement('div')
  slotAnchor.append(trigger)
  tools.append(addWrapper, fileInput, permissionGroup, slotAnchor)
  return { tools, addButton, fileInput, permissionGroup, slotAnchor, trigger }
}

const fakeComputedStyle = (element) => ({ display: element.display ?? 'block', columnGap: element.columnGap })

test('快捷短语排在权限组件之前，销毁时还原权限组原有的 order', () => {
  const { addButton, permissionGroup, trigger } = createToolbar()
  // 添加按钮没有 order（0），快捷短语取 1、权限组取 2，三者顺序固定。
  assert.ok(QUICK_PHRASE_TRIGGER_ORDER < QUICK_PHRASE_PERMISSION_ORDER)
  permissionGroup.style.order = '3'

  const order = applyQuickPhraseOrder({ trigger, addButton }, { computedStyle: fakeComputedStyle })
  assert.deepEqual(order.reordered, [permissionGroup])
  assert.equal(permissionGroup.style.order, String(QUICK_PHRASE_PERMISSION_ORDER))

  order.dispose()
  assert.equal(permissionGroup.style.order, '3')
})

test('穿透槽位锚点、跳过隐藏节点，只重排添加按钮与快捷短语之间的控件', () => {
  const { tools, addButton, fileInput, permissionGroup, trigger } = createToolbar()
  const order = applyQuickPhraseOrder({ trigger, addButton }, { computedStyle: fakeComputedStyle })

  assert.equal(order.container, tools)
  assert.equal(fileInput.style.order, undefined)
  assert.equal(trigger.style.order, undefined)
  assert.deepEqual(order.reordered, [permissionGroup])
})

test('快捷短语两侧间距收到宿主 gap 的一半', () => {
  assert.equal(QUICK_PHRASE_GAP_SCALE, 0.5)
  const { tools } = createToolbar()
  assert.equal(readQuickPhraseMargin(tools, { computedStyle: fakeComputedStyle }), -6)

  // 窄容器下 DSH 的容器查询把 gap 压到 8px，负外边距同步减半。
  tools.columnGap = '8px'
  assert.equal(readQuickPhraseMargin(tools, { computedStyle: fakeComputedStyle }), -4)
})

test('读不到宿主 gap 时退回默认间距', () => {
  const { tools } = createToolbar()
  tools.columnGap = 'normal'
  assert.equal(readQuickPhraseMargin(tools, { computedStyle: fakeComputedStyle }), QUICK_PHRASE_FALLBACK_MARGIN)
  assert.equal(readQuickPhraseMargin(null, { computedStyle: fakeComputedStyle }), QUICK_PHRASE_FALLBACK_MARGIN)
})

test('工具栏结构变化时不改宿主布局', () => {
  const flat = new FakeElement('div')
  flat.display = 'flex'
  const addButton = new FakeElement('button')
  const trigger = new FakeElement('div')
  flat.append(addButton, trigger)
  const order = applyQuickPhraseOrder({ trigger, addButton }, { computedStyle: fakeComputedStyle })
  assert.deepEqual(order.reordered, [])
  assert.equal(addButton.style.order, undefined)

  const loose = new FakeElement('div')
  const detachedTrigger = new FakeElement('div')
  loose.append(new FakeElement('button'), detachedTrigger)
  const looseOrder = applyQuickPhraseOrder({ trigger: detachedTrigger, addButton: new FakeElement('button') }, { computedStyle: fakeComputedStyle })
  assert.deepEqual(looseOrder.reordered, [])
  looseOrder.dispose()
})

test('添加附件按钮按 CSS Modules 本地名匹配，兼容两种构建的哈希前缀', () => {
  // npm 分发的 Web 构建是 uV2eYG_*，Desktop 内嵌构建（app.asar）是 yhfFVG_*。
  assert.equal(matchesDshCssModuleClass('uV2eYG_add', 'add'), true)
  assert.equal(matchesDshCssModuleClass('yhfFVG_add', 'add'), true)
  assert.equal(matchesDshCssModuleClass('uV2eYG_add uV2eYG_primary', 'add'), true)
  assert.equal(matchesDshCssModuleClass('_3e4SsG_trailing', 'trailing'), true)
  // 只认完整类名，不做子串匹配。
  assert.equal(matchesDshCssModuleClass('uV2eYG_addFiles', 'add'), false)
  assert.equal(matchesDshCssModuleClass('uV2eYG_addition', 'add'), false)
  // 没有哈希前缀的类名不是 CSS Modules 类名。
  assert.equal(matchesDshCssModuleClass('add', 'add'), false)
  assert.equal(matchesDshCssModuleClass('codingns4dsh-agent-trigger', 'add'), false)
  assert.equal(matchesDshCssModuleClass(null, 'add'), false)
  assert.equal(matchesDshCssModuleClass(undefined, 'add'), false)
})

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase()
    this.children = []
    this.parentElement = null
    this.style = {}
    this.display = undefined
    this.columnGap = undefined
  }
  append(...children) {
    for (const child of children) {
      child.parentElement = this
      this.children.push(child)
    }
  }
  contains(node) {
    return node === this || this.children.some((child) => child.contains(node))
  }
}

test('快捷短语关闭时不监听滚动；打开时只合并相关滚动的弹层测量，并在关闭/卸载时取消', (t) => {
  // 本机也支持旧 React 18 依赖树，复用既有 Hook renderer 的 dispatcher 接口。
  const internalsKey = '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE'
  if (!React[internalsKey]) {
    const dispatcher = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher
    React[internalsKey] = { get H() { return dispatcher.current }, set H(value) { dispatcher.current = value } }
    t.after(() => { delete React[internalsKey] })
  }
  const { tools, addButton, trigger: root } = createToolbar()
  const sidebar = new FakeElement('div')
  const icon = new FakeElement('svg')
  addButton.className = 'hash_add'
  addButton.append(icon)
  let sizeReads = 0
  let boundsReads = 0
  let styleReads = 0
  let left = 100
  tools.getBoundingClientRect = () => { boundsReads++; return { left, width: 900, height: 40 } }
  addButton.getBoundingClientRect = () => { sizeReads++; return { width: 30, height: 30 } }
  icon.getBoundingClientRect = () => { sizeReads++; return { width: 16, height: 16 } }
  addButton.querySelector = () => icon
  tools.querySelectorAll = () => [addButton]
  root.parentElement.querySelectorAll = () => []
  const documentListeners = new Map()
  const windowListeners = new Map()
  const frames = new Map()
  const observers = new Set()
  let nextFrame = 0
  const dom = {
    querySelector: () => ({}), // 样式已安装。
    body: { nodeType: 1 },
    addEventListener(name, callback, options) { documentListeners.set(name, { callback, options }) },
    removeEventListener(name) { documentListeners.delete(name) },
  }
  const win = {
    innerWidth: 1200,
    addEventListener(name, callback) {
      if (!windowListeners.has(name)) windowListeners.set(name, new Set())
      windowListeners.get(name).add(callback)
    },
    removeEventListener(name, callback) { windowListeners.get(name)?.delete(callback) },
    requestAnimationFrame(callback) { frames.set(++nextFrame, callback); return nextFrame },
    cancelAnimationFrame(frame) { frames.delete(frame) },
  }
  const globals = {
    document: dom, window: win, Element: FakeElement,
    getComputedStyle(element) {
      styleReads++
      return { ...fakeComputedStyle(element), position: element === tools ? 'relative' : 'static', visibility: 'visible' }
    },
    ResizeObserver: class {
      targets = new Set()
      constructor(callback) { this.callback = callback; observers.add(this) }
      observe(target) { this.targets.add(target) }
      disconnect() { observers.delete(this) }
    },
  }
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  let renderer
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => {
    renderer?.dispose()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  let component
  const slots = { inject: (_name, callback) => callback(), register: (_options, value) => { component = value; return () => undefined } }
  const settings = { getSnapshot: () => ({ value: { workspaceSessionEnhancement: { quickPhrases: [], quickPhrasesSeeded: true } } }), subscribe: () => () => undefined }
  const locale = { bind: () => (key) => key, getSnapshot: () => ({ revision: 0 }), subscribe: () => () => undefined }
  registerQuickPhraseSlot(slots as never, settings as never, locale as never)
  renderer = createHookRenderer((props) => {
    const tree = component(props)
    if (tree) (React.version.startsWith('18.') ? tree.ref : tree.props.ref).current = root
    return tree
  }, { useInput: (selector) => selector({ draft: '' }), inputActions: {}, settings, locale })
  const flushFrames = () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback() }
  const scroll = (target) => documentListeners.get('scroll')?.callback({ target })
  let tree = renderer.render()
  assert.equal(documentListeners.has('scroll'), false)
  assert.equal(boundsReads, 0, '关闭时不测量消息区')
  let before = [sizeReads, boundsReads, styleReads]
  scroll(sidebar)
  scroll(tools)
  flushFrames()
  assert.deepEqual([sizeReads, boundsReads, styleReads], before)

  tree.props.children[0].props.onClick()
  tree = renderer.render()
  assert.equal(boundsReads, 1)
  assert.deepEqual(documentListeners.get('scroll').options, { capture: true, passive: true })
  before = [sizeReads, boundsReads, styleReads]
  scroll(sidebar)
  flushFrames()
  assert.deepEqual([sizeReads, boundsReads, styleReads], before)
  left = 200
  scroll(tools)
  scroll(dom)
  scroll(tools)
  assert.deepEqual([sizeReads, boundsReads, styleReads], before, '滚动事件内不读取布局')
  assert.equal(frames.size, 1)
  flushFrames()
  tree = renderer.render()
  assert.equal(boundsReads, before[1] + 1)
  assert.equal(sizeReads, before[0], '滚动不重测按钮/图标尺寸')
  assert.equal(styleReads, before[2], '滚动不读取计算样式')
  assert.equal(tree.props.children[1].children.props.style.left, 200)

  // ResizeObserver 与窗口 resize 继续同步工具栏大小和弹层宽度。
  addButton.getBoundingClientRect = () => { sizeReads++; return { width: 34, height: 34 } }
  const beforeResize = sizeReads
  for (let i = 0; i < 20; i++) {
    for (const observer of observers) if (observer.targets.has(addButton)) observer.callback()
    for (const callback of windowListeners.get('resize')) callback()
  }
  assert.equal(sizeReads, beforeResize)
  assert.equal(frames.size, 2, '按钮尺寸与浮层定位各排一帧')
  flushFrames()
  assert.equal(sizeReads, beforeResize + 2, '按钮与图标各测量一次')
  tree = renderer.render()
  assert.equal(tree.props.children[0].props.style.width, 34)

  scroll(tools)
  tree.props.children[0].props.onClick()
  tree = renderer.render()
  assert.equal(documentListeners.has('scroll'), false)
  assert.equal(frames.size, 0)
  const afterClose = boundsReads
  flushFrames()
  assert.equal(boundsReads, afterClose)

  // 添加弹窗单独打开时仍测量；两个弹窗均关闭才移除监听。
  tree.props.children[0].props.onClick()
  tree = renderer.render()
  const findAction = (node, label) => {
    if (!node || typeof node !== 'object') return undefined
    if (node.props?.['aria-label'] === label) return node
    const children = node.props?.children ?? node.children
    return (Array.isArray(children) ? children : [children]).map((child) => findAction(child, label)).find(Boolean)
  }
  findAction(tree, 'workspace.quickPhrasesAdd').props.onClick()
  tree = renderer.render()
  tree.props.children[0].props.onClick()
  tree = renderer.render()
  assert.equal(tree.props.children[1], false)
  assert.equal(documentListeners.has('scroll'), true)
  scroll(tools)
  for (const callback of windowListeners.get('resize')) callback()
  renderer.dispose()
  assert.equal(frames.size, 0)
  assert.equal(documentListeners.has('scroll'), false)
  assert.equal(observers.size, 0)
})
