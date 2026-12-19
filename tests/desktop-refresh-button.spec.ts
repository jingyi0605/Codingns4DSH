import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DESKTOP_REFRESH_BUTTON_ATTRIBUTE,
  isHostSidebarToggle,
  refreshButtonClassName,
  startDesktopRefreshButton,
} from '../src/client/desktop-refresh-button.js'
import { CLIENT_FEATURES } from '../src/client/features/index.js'
import { DEFAULT_CODINGNS_SETTINGS, DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS } from '../src/shared/contracts/config.js'

test('只认同时带 toggle 与 iconButton 的宿主按钮，刷新按钮沿用其余 class', () => {
  assert.equal(isHostSidebarToggle(['hHd-Xa_iconButton', 'hHd-Xa_toggle']), true)
  assert.equal(isHostSidebarToggle(['hHd-Xa_toggle']), false)
  assert.equal(isHostSidebarToggle(['hHd-Xa_iconButton']), false)
  assert.equal(refreshButtonClassName(['hHd-Xa_iconButton', 'hHd-Xa_toggle']), 'hHd-Xa_iconButton')
})

test('非 Desktop 页面不放按钮', () => {
  const { dom } = hostPage({ strip: true })
  const controller = startDesktopRefreshButton({ document: dom, isDesktop: () => false })
  assert.equal(dom.querySelectorAll('button').length, 1)
  controller.refresh()
  controller.dispose()
})

test('展开态把刷新按钮放在收起按钮左边，点击触发重新加载', () => {
  const { dom, strip, toggle } = hostPage({ strip: true })
  let reloads = 0
  const controller = startDesktopRefreshButton({ document: dom, isDesktop: () => true, reload: () => { reloads += 1 } })
  const refresh = strip.children[0]
  assert.equal(refresh.hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE), true)
  assert.equal(strip.children[1], toggle)
  assert.equal(refresh.getAttribute('class'), 'hHd-Xa_iconButton')
  assert.equal(refresh.getAttribute('aria-label'), '刷新页面')
  refresh.dispatch('click')
  assert.equal(reloads, 1)
  // 重复扫描不会再造第二个按钮。
  controller.refresh()
  assert.equal(dom.querySelectorAll('button').length, 2)
  controller.dispose()
  assert.equal(dom.querySelectorAll('button').length, 1)
})

test('宿主重绘后收起按钮换了节点，刷新按钮跟过去', () => {
  const { dom, strip, toggle } = hostPage({ strip: true })
  const controller = startDesktopRefreshButton({ document: dom, isDesktop: () => true, reload() {} })
  toggle.remove()
  const replacement = button('hHd-Xa_iconButton hHd-Xa_toggle')
  strip.appendChild(replacement)
  controller.refresh()
  const buttons = strip.children
  assert.equal(buttons.length, 2)
  assert.equal(buttons[1], replacement)
  assert.equal(buttons[0].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE), true)
  controller.dispose()
})

test('左栏收起后收起按钮在 shell.leading 座位里，同样放在它左边', () => {
  const { dom, seat, toggle } = hostPage({ seat: true })
  const controller = startDesktopRefreshButton({ document: dom, isDesktop: () => true, reload() {} })
  assert.equal(seat.children.length, 2)
  assert.equal(seat.children[1], toggle)
  controller.dispose()
})

test('窄屏图标轨道和 Windows 标题栏形态保持零改动', () => {
  const rail = hostPage({ strip: true, collapsedRoot: true })
  const railController = startDesktopRefreshButton({ document: rail.dom, isDesktop: () => true, reload() {} })
  assert.equal(rail.strip.children.length, 1)
  railController.dispose()

  const windows = hostPage({ strip: true })
  windows.dom.documentElement.setAttribute('data-windows-titlebar', '')
  const windowsController = startDesktopRefreshButton({ document: windows.dom, isDesktop: () => true, reload() {} })
  assert.equal(windows.strip.children.length, 1)
  windowsController.dispose()
})

test('找不到宿主收起按钮时不放按钮，按钮出现后随观察者补放', () => {
  const dom = new FakeDocument()
  const observers: FakeObserver[] = []
  class Observer extends FakeObserver {
    constructor(callback: () => void) { super(callback); observers.push(this) }
  }
  const controller = startDesktopRefreshButton({ document: dom, isDesktop: () => true, MutationObserver: Observer, reload() {} })
  assert.equal(dom.querySelectorAll('button').length, 0)
  const strip = element('div', 'hHd-Xa_topStrip')
  const toggle = button('hHd-Xa_iconButton hHd-Xa_toggle')
  strip.appendChild(toggle)
  dom.body.appendChild(strip)
  observers[0].callback()
  return Promise.resolve().then(() => {
    assert.equal(strip.children.length, 2)
    controller.dispose()
    assert.equal(observers[0].disconnected, true)
    assert.equal(strip.children.length, 1)
  })
})

test('流式变更跳过刷新按钮同步，工具栏、折叠态和标题栏切换后恢复挂载', async t => {
  const { dom, strip, toggle } = hostPage({ strip: true })
  toggle.remove()
  let notify!: MutationCallback
  let scans = 0
  let titleChecks = 0
  const query = dom.querySelectorAll.bind(dom)
  dom.querySelectorAll = selector => { scans++; return query(selector) }
  const has = dom.documentElement.hasAttribute.bind(dom.documentElement)
  dom.documentElement.hasAttribute = name => {
    if (name === 'data-windows-titlebar') titleChecks++
    return has(name)
  }
  const controller = startDesktopRefreshButton({ document: dom, isDesktop: () => true, MutationObserver: class {
    constructor(callback: MutationCallback) { notify = callback }
    observe() {}
    disconnect() {}
  } as never })
  t.after(() => controller.dispose())
  const change = (target: unknown, attributeName?: string) => notify([{
    type: attributeName ? 'attributes' : 'childList', target, attributeName,
  }] as never, {} as MutationObserver)
  const stream = async () => {
    const before = scans
    for (const marker of ['[data-conversation-session]', '[role="tree"]', '[data-sidebar-right-panel]']) {
      change({ nodeType: 3, parentElement: { closest: (selector: string) => selector.includes(marker) ? strip : null } })
      const checks = titleChecks
      await Promise.resolve()
      assert.equal(titleChecks, checks, '不应在微任务中再次同步')
      assert.equal(scans, before)
    }
  }
  await stream()
  strip.appendChild(toggle)
  change(strip)
  await Promise.resolve()
  assert.ok(strip.children[0].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE))
  await stream()
  toggle.remove()
  change(strip)
  await Promise.resolve()
  assert.equal(strip.children.length, 0)
  strip.appendChild(button('hHd-Xa_iconButton hHd-Xa_toggle'))
  change(strip, 'data-sidebar-collapsed')
  await Promise.resolve()
  assert.ok(strip.children[0].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE))
  dom.documentElement.setAttribute('data-windows-titlebar', '')
  change(dom.documentElement, 'data-windows-titlebar')
  await Promise.resolve()
  assert.equal(strip.children.length, 1)
  await stream()
  dom.documentElement.attributes.delete('data-windows-titlebar')
  change(dom.documentElement, 'data-windows-titlebar')
  await Promise.resolve()
  assert.ok(strip.children[0].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE))
})

test('刷新按钮是“工作区会话增强”的子选项，默认开启，不再是独立模块', () => {
  assert.equal(DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showDesktopRefreshButton, true)
  assert.equal(CLIENT_FEATURES.some(({ descriptor }) => descriptor.name === 'desktopRefresh'), false)
  assert.equal(
    DEFAULT_CODINGNS_SETTINGS.workspaceSessionEnhancement.showDesktopRefreshButton,
    true,
  )
})

function hostPage(options: { strip?: boolean; seat?: boolean; collapsedRoot?: boolean }) {
  const dom = new FakeDocument()
  const toggle = button('hHd-Xa_iconButton hHd-Xa_toggle')
  const root = element('div', options.collapsedRoot === true ? 'hHd-Xa_root hHd-Xa_collapsed' : 'hHd-Xa_root')
  const strip = element('div', 'hHd-Xa_topStrip')
  const seat = element('div', '')
  seat.setAttribute('data-shell-leading', '')
  if (options.strip === true) {
    strip.appendChild(toggle)
    root.appendChild(strip)
    dom.body.appendChild(root)
  }
  if (options.seat === true) {
    seat.appendChild(toggle)
    dom.body.appendChild(seat)
  }
  return { dom, strip, seat, toggle }
}

function element(tagName: string, className: string): FakeElement {
  const node = new FakeElement(tagName)
  if (className !== '') node.setAttribute('class', className)
  return node
}

function button(className: string): FakeElement {
  return element('button', className)
}

class FakeObserver {
  disconnected = false
  callback: () => void
  constructor(callback: () => void) { this.callback = callback }
  observe(): void {}
  disconnect(): void { this.disconnected = true }
}

class FakeElement {
  tagName: string
  children: FakeElement[] = []
  parent: FakeElement | null = null
  attributes = new Map<string, string>()
  style: Record<string, string> = {}
  listeners = new Map<string, Set<(event: unknown) => void>>()
  constructor(tagName: string) { this.tagName = tagName.toUpperCase() }
  get parentElement(): FakeElement | null { return this.parent }
  get nextElementSibling(): FakeElement | null {
    if (this.parent === null) return null
    return this.parent.children[this.parent.children.indexOf(this) + 1] ?? null
  }
  appendChild(child: FakeElement): FakeElement {
    child.remove()
    child.parent = this
    this.children.push(child)
    return child
  }
  before(node: FakeElement): void {
    if (this.parent === null) return
    node.remove()
    const index = this.parent.children.indexOf(this)
    node.parent = this.parent
    this.parent.children.splice(index, 0, node)
  }
  remove(): void {
    if (this.parent === null) return
    this.parent.children = this.parent.children.filter((child) => child !== this)
    this.parent = null
  }
  contains(node: FakeElement): boolean {
    return node === this || this.children.some((child) => child.contains(node))
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }
  dispatch(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, target: this })
  }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)) }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }
  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const visit = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.tagName === selector.toUpperCase()) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }
}

class FakeDocument {
  documentElement = new FakeElement('html')
  body = new FakeElement('body')
  constructor() { this.documentElement.appendChild(this.body) }
  createElement(tagName: string): FakeElement { return new FakeElement(tagName) }
  createElementNS(_namespace: string, tagName: string): FakeElement { return new FakeElement(tagName) }
  querySelectorAll(selector: string): FakeElement[] { return this.documentElement.querySelectorAll(selector) }
}
