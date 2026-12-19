import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { startCodingNsAccountBar } from '../data/build/dist/client/account-bar.js'
import {
  CLOUD_COMPUTER_OPEN_EVENT,
  CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE,
  startCloudComputerSidebarEntry,
} from '../data/build/dist/client/cloud-computer-sidebar-entry.js'
import { startCloudComputerManagementPanel } from '../data/build/dist/client/cloud-computer-management-tab.js'
import { registerManagementPanelTab } from '../data/build/dist/client/management-panel-host.js'
import { startPeerHostManagementPanel } from '../data/build/dist/client/peer-host-management-panel.js'
import { PEER_HOST_OPEN_EVENT } from '../data/build/dist/client/peer-host-connection-button.js'

class FakeElement {
  readonly children: FakeElement[] = []
  readonly style: Record<string, string> = {}
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Set<(event: Event) => void>>()
  parentElement: FakeElement | null = null
  ownerDocument!: FakeDocument
  tagName: string
  className = ''
  textContent = ''
  innerHTML = ''
  title = ''
  value = ''
  type = ''
  offsetTop = 48
  disabled = false
  hidden = false

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get firstChild(): FakeElement | null { return this.children[0] ?? null }
  get nextSibling(): FakeElement | null {
    if (this.parentElement === null) return null
    const index = this.parentElement.children.indexOf(this)
    return index >= 0 ? (this.parentElement.children[index + 1] ?? null) : null
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parentElement = this
      node.ownerDocument = this.ownerDocument
      this.children.push(node)
    }
  }

  appendChild(node: FakeElement): FakeElement {
    this.append(node)
    return node
  }

  insertBefore(node: FakeElement, reference: FakeElement | null): FakeElement {
    node.parentElement = this
    node.ownerDocument = this.ownerDocument
    if (reference === null) {
      this.children.push(node)
      return node
    }
    const index = this.children.indexOf(reference)
    if (index >= 0) this.children.splice(index, 0, node)
    else this.children.push(node)
    return node
  }

  contains(target: FakeElement | null): boolean {
    if (target === null) return false
    if (target === this) return true
    return this.children.some((child) => child.contains(target))
  }

  remove(): void {
    if (this.parentElement === null) return
    const index = this.parentElement.children.indexOf(this)
    if (index >= 0) this.parentElement.children.splice(index, 1)
    this.parentElement = null
  }

  setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
  removeAttribute(name: string): void { this.attributes.delete(name) }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }
  getBoundingClientRect() {
    if (this.tagName === 'ASIDE' || this.tagName === 'DIV') {
      return { top: 0, bottom: 800, left: 0, right: 260, width: 260, height: 800 }
    }
    return { top: 48, bottom: 86, left: 12, right: 248, width: 236, height: 38 }
  }

  addEventListener(name: string, listener: (event: Event) => void): void {
    const set = this.listeners.get(name) ?? new Set()
    set.add(listener)
    this.listeners.set(name, set)
  }

  removeEventListener(name: string, listener: (event: Event) => void): void {
    this.listeners.get(name)?.delete(listener)
  }

  click(): void {
    const ev = Object.assign(new Event('click'), { preventDefault() {}, stopPropagation() {} })
    for (const listener of this.listeners.get('click') ?? []) {
      listener(ev)
    }
  }

  dispatchEvent(event: Event): void {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event)
  }

  querySelector<T extends FakeElement = FakeElement>(selector: string): T | null {
    for (const child of this.children) {
      if (matches(child, selector)) return child as T
      const nested = child.querySelector<T>(selector)
      if (nested !== null) return nested
    }
    return null
  }

  querySelectorAll<T extends FakeElement = FakeElement>(selector: string): T[] {
    const out: T[] = []
    for (const child of this.children) {
      if (matches(child, selector)) out.push(child as T)
      out.push(...child.querySelectorAll<T>(selector))
    }
    return out
  }
}

class FakeWindow extends EventEmitter {
  readonly location = { hostname: '127.0.0.1', protocol: 'http:' }
  readonly innerWidth = 1280
  readonly innerHeight = 800
  readonly parent = undefined

  override addEventListener(name: string, listener: (event: Event) => void): void { this.on(name, listener) }
  override removeEventListener(name: string, listener: (event: Event) => void): void { this.off(name, listener) }
  dispatchEvent(event: Event): boolean { this.emit(event.type, event); return true }
}

class FakeDocument {
  readonly body = new FakeElement('body')
  readonly head = new FakeElement('head')
  readonly documentElement = Object.assign(new FakeElement('html'), { clientWidth: 1280, clientHeight: 800 })
  readonly defaultView = new FakeWindow()
  readonly visibilityState = 'visible'
  private readonly docEvents = new EventEmitter()

  addEventListener(name: string, listener: (event: Event) => void): void { this.docEvents.on(name, listener) }
  removeEventListener(name: string, listener: (event: Event) => void): void { this.docEvents.off(name, listener) }

  constructor() {
    this.body.ownerDocument = this
    this.head.ownerDocument = this
    this.documentElement.ownerDocument = this
    const sidebar = this.createElement('aside')
    sidebar.setAttribute('data-slot', 'settings.launcher')
    const anchor = this.createElement('button')
    anchor.setAttribute('aria-label', 'Settings')
    anchor.textContent = 'Settings'
    sidebar.append(anchor)
    this.body.append(sidebar)
  }

  createElement(tag: string): FakeElement {
    const el = new FakeElement(tag)
    el.ownerDocument = this
    return el
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return this.createElement(tag)
  }

  querySelector<T extends FakeElement = FakeElement>(selector: string): T | null {
    return this.body.querySelector<T>(selector) ?? this.head.querySelector<T>(selector)
  }

  querySelectorAll<T extends FakeElement = FakeElement>(selector: string): T[] {
    return [...this.body.querySelectorAll<T>(selector), ...this.head.querySelectorAll<T>(selector)]
  }
}

function matches(node: FakeElement, selector: string): boolean {
  for (const rawPart of selector.split(',')) {
    const part = rawPart.trim()
    const tagExactAttr = /^([a-zA-Z0-9_-]+)\[([^=\]]+)="([^"]+)"\]$/u.exec(part)
    if (tagExactAttr !== null) {
      if (node.tagName === tagExactAttr[1]!.toUpperCase() && node.attributes.get(tagExactAttr[2]!) === tagExactAttr[3]) return true
      continue
    }
    const tagAttr = /^([a-zA-Z0-9_-]+)\[([^\]]+)\]$/u.exec(part)
    if (tagAttr !== null) {
      if (node.tagName === tagAttr[1]!.toUpperCase() && node.attributes.has(tagAttr[2]!)) return true
      continue
    }
    const exactAttr = /^\[([^=\]]+)="([^"]+)"\]$/u.exec(part)
    if (exactAttr !== null) {
      if (node.attributes.get(exactAttr[1]!) === exactAttr[2]) return true
      continue
    }
    const attr = /^\[([^\]]+)\]$/u.exec(part)
    if (attr !== null) {
      if (node.attributes.has(attr[1]!)) return true
      continue
    }
    if (node.tagName === part.toUpperCase()) return true
  }
  return false
}

test('账户入口无需显示时停止观察，启用 PeerHost 后等待设置锚点并重新挂载', async () => {
  const dom = new FakeDocument()
  const slot = dom.body.children[0]!
  Object.assign(slot, { clientWidth: 160, matches: (selector: string) => matches(slot, selector) })
  const globals = globalThis as typeof globalThis & { __CODINGNS4DSH_PREBOOT_SHIM__?: unknown }
  const previousShim = globals.__CODINGNS4DSH_PREBOOT_SHIM__
  const previousObserver = globalThis.MutationObserver
  const previousFetch = globalThis.fetch
  let observing = false
  let callback: MutationCallback
  let enabled = false
  let notify = () => {}
  let queries = 0
  const query = dom.querySelector.bind(dom)
  const queryAll = dom.querySelectorAll.bind(dom)
  dom.querySelector = selector => { queries++; return query(selector) }
  dom.querySelectorAll = selector => { queries++; return queryAll(selector) }
  globals.__CODINGNS4DSH_PREBOOT_SHIM__ = { getState: () => 'active' }
  globalThis.fetch = async () => new Response(null, { status: 404 })
  globalThis.MutationObserver = class {
    constructor(cb: MutationCallback) { callback = cb }
    observe() { observing = true }
    disconnect() { observing = false }
  } as never
  let bar: ReturnType<typeof startCodingNsAccountBar> | undefined
  try {
    bar = startCodingNsAccountBar({ call: async () => ({ ok: true, value: {} }) } as never, dom as never, {
      getSnapshot: () => ({ value: { modules: { peerHost: enabled } } }),
      subscribe(listener: () => void) { notify = listener; return () => {} },
    } as never)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(observing, false)
    queries = 0
    const portal = dom.createElement('span')
    dom.body.append(portal)
    callback!([{ type: 'childList', target: dom.body, addedNodes: [portal] }] as never, {} as MutationObserver)
    await Promise.resolve()
    assert.equal(queries, 0)
    slot.remove()
    enabled = true
    notify()
    assert.equal(observing, true)
    dom.body.append(slot)
    callback!([], {} as MutationObserver)
    await Promise.resolve()
    assert.ok(query('[data-codingns-account-button]'))
    assert.equal(observing, false)
    enabled = false
    notify()
    assert.equal(query('[data-codingns-account-button]'), null)
    assert.equal(observing, false)
  } finally {
    bar?.dispose()
    globals.__CODINGNS4DSH_PREBOOT_SHIM__ = previousShim
    globalThis.MutationObserver = previousObserver
    globalThis.fetch = previousFetch
  }
})

test('cloudComputer sidebar entry mounts monitor icon on the New Session row (wrapper and vertical sidebar) and is removed from bottom-left account-bar', async () => {
  const prevGlobalThis = globalThis as { __DSH_CODINGNS_PEER_HOST_SHIM__?: unknown; fetch?: typeof fetch }
  const prevShim = prevGlobalThis.__DSH_CODINGNS_PEER_HOST_SHIM__
  const prevFetch = prevGlobalThis.fetch
  prevGlobalThis.__DSH_CODINGNS_PEER_HOST_SHIM__ = { state: 'not-installed' }
  prevGlobalThis.fetch = (async () => new Response(JSON.stringify({}), { status: 404 })) as typeof fetch

  try {
    const dom = new FakeDocument()
    const dispatched: string[] = []
    dom.defaultView.addEventListener(CLOUD_COMPUTER_OPEN_EVENT, (event) => {
      dispatched.push(event.type)
    })
    dom.defaultView.addEventListener(PEER_HOST_OPEN_EVENT, (event) => {
      dispatched.push(event.type)
    })

    // 1. Account bar no longer displays a Cloud Computer entry when only cloudComputer is enabled
    const settingsStore = {
      getSnapshot: () => ({ value: { modules: { peerHost: false, cloudComputer: true } } }),
      subscribe: () => () => {},
    }
    const bar = startCodingNsAccountBar(
      {
        call: async (_channel: string, endpoint: string) => {
          if (endpoint === 'host/status') {
            return { ok: true, value: { cpuPercent: 10, memoryPercent: 20, memoryUsedBytes: 1, memoryTotalBytes: 2 } }
          }
          return { ok: true, value: { status: 'signed_out', account: null } }
        },
      } as never,
      dom as unknown as Document,
      settingsStore as never,
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 25))
      assert.equal(dom.querySelector('[data-codingns-account-button]'), null)
      assert.equal(dom.querySelector('[data-codingns-account-cloud-computer-entry]'), null)
    } finally {
      bar.dispose()
    }

    // 2. Case A: "新会话" button inside a dedicated wrapper row -> stretches full width with icon button on the right
    const sidebarShell = dom.createElement('aside')
    const rowWrapper = dom.createElement('div')
    const newSessionBtn = dom.createElement('button')
    newSessionBtn.textContent = '新会话'
    newSessionBtn.style.width = '100%'
    rowWrapper.append(newSessionBtn)
    sidebarShell.append(rowWrapper)
    dom.body.append(sidebarShell)

    const entryA = startCloudComputerSidebarEntry({ document: dom as unknown as Document })
    try {
      const ccBtn = rowWrapper.querySelector(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`)
      assert.ok(ccBtn, 'Expected Cloud Computer icon button on the same row as 新会话')
      assert.ok(ccBtn.querySelector('svg'), 'Expected monitor SVG icon inside sidebar button')
      assert.equal(rowWrapper.style.display, 'flex')
      assert.equal(rowWrapper.style.flexDirection, 'row')
      assert.equal(rowWrapper.style.alignSelf, 'stretch')
      assert.equal(rowWrapper.style.width, '100%')
      assert.equal(newSessionBtn.style.flex, '1 1 0%')
      assert.equal(ccBtn.style.flex, '0 0 auto')
      assert.equal(rowWrapper.children[0], newSessionBtn)
      assert.equal(rowWrapper.children[1], ccBtn)

      // Collapsed desktop rail attribute hides button cleanly without flickering styles
      sidebarShell.setAttribute('data-sidebar-collapsed', 'true')
      dom.defaultView.dispatchEvent(new Event('resize'))
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.equal(ccBtn.hidden, true)
      assert.equal(ccBtn.style.display, 'none')

      // Mobile overlay drawer retains full width via transform, so button stays visible even with data-sidebar-collapsed
      sidebarShell.setAttribute('data-sidebar-drawer', '')
      dom.defaultView.dispatchEvent(new Event('resize'))
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.equal(ccBtn.hidden, false)
      assert.equal(ccBtn.style.display, 'inline-flex')

      sidebarShell.attributes.delete('data-sidebar-drawer')
      sidebarShell.attributes.delete('data-sidebar-collapsed')
      dom.defaultView.dispatchEvent(new Event('resize'))
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.equal(ccBtn.hidden, false)
      assert.equal(ccBtn.style.display, 'inline-flex')

      ccBtn.click()
      assert.deepEqual(dispatched, [CLOUD_COMPUTER_OPEN_EVENT])
    } finally {
      entryA.dispose()
    }
    assert.equal(dom.querySelector(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`), null)
    assert.equal(rowWrapper.style.display, '')
    assert.equal(rowWrapper.style.width, '')
    assert.equal(newSessionBtn.style.width, '100%')
    sidebarShell.remove()

    // 3. Case B: "新会话" button directly inside a vertical sidebar with sibling items & paddingRight
    const verticalSidebar = dom.createElement('aside')
    verticalSidebar.style.paddingRight = '12px'
    const logoRow = dom.createElement('div')
    const directNewSession = dom.createElement('button')
    directNewSession.textContent = '新会话'
    directNewSession.offsetTop = 52
    const navList = dom.createElement('div')
    verticalSidebar.append(logoRow, directNewSession, navList)
    dom.body.append(verticalSidebar)

    const entryB = startCloudComputerSidebarEntry({ document: dom as unknown as Document })
    try {
      const ccBtn = verticalSidebar.querySelector(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`)
      assert.ok(ccBtn, 'Expected overlay-right Cloud Computer button inside vertical sidebar')
      assert.equal(verticalSidebar.style.position, 'relative')
      assert.equal(ccBtn.style.position, 'absolute')
      assert.equal(ccBtn.style.top, '52px')
      assert.equal(ccBtn.style.right, '12px')
      assert.equal(directNewSession.style.marginRight, '44px')

      // Trigger resize sync -> marginRight must remain 44px (no compounding growth)
      dom.defaultView.dispatchEvent(new Event('resize'))
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.equal(directNewSession.style.marginRight, '44px')
    } finally {
      entryB.dispose()
    }
    assert.equal(dom.querySelector(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`), null)
    assert.equal(directNewSession.style.marginRight, '')
    assert.equal(verticalSidebar.style.position, '')
    verticalSidebar.remove()

    // 4. MutationObserver must only observe childList (never style/class attributes),
    // disconnect during DOM writes, and ignore unrelated mutations once mounted.
    const prevMO = globalThis.MutationObserver
    let observeCalls = 0
    let disconnectCalls = 0
    let lastObserveOptions: MutationObserverInit | undefined
    let activeCallback: MutationCallback | undefined
    let observed = false
    globalThis.MutationObserver = class FakeMutationObserver {
      constructor(cb: MutationCallback) { activeCallback = cb }
      observe(_target: Node, options?: MutationObserverInit): void {
        observeCalls += 1
        lastObserveOptions = options
        observed = true
      }
      disconnect(): void {
        disconnectCalls += 1
        observed = false
      }
      takeRecords(): MutationRecord[] { return [] }
    } as unknown as typeof MutationObserver

    const stableRow = dom.createElement('div')
    const stableBtn = dom.createElement('button')
    stableBtn.textContent = '新会话'
    stableRow.append(stableBtn)
    dom.body.append(stableRow)

    try {
      const entryC = startCloudComputerSidebarEntry({ document: dom as unknown as Document })
      try {
        assert.ok(stableRow.querySelector(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`))
        assert.equal(observed, true)
        assert.equal(lastObserveOptions?.childList, true)
        assert.equal(lastObserveOptions?.subtree, true)
        assert.equal(lastObserveOptions?.attributes, true)
        assert.deepEqual(lastObserveOptions?.attributeFilter, [
          'data-sidebar-collapsed',
          'data-sidebar-drawer',
          'data-state',
          'hidden',
          'aria-hidden',
        ])
        const disconnectBefore = disconnectCalls
        const observeBefore = observeCalls
        let styleReads = 0
        Object.assign(dom.defaultView, { getComputedStyle() { styleReads++; return {} } })
        const portal = dom.createElement('span')
        for (const attributeName of ['data-state', 'hidden', 'aria-hidden']) {
          activeCallback?.([{ type: 'attributes', attributeName, target: portal }] as never, {} as MutationObserver)
        }
        activeCallback?.([{ type: 'childList', target: dom.body, addedNodes: [portal] }] as never, {} as MutationObserver)

        // Unrelated mutation while button is mounted must short-circuit without re-syncing
        activeCallback?.([], {} as MutationObserver)
        await new Promise((resolve) => setTimeout(resolve, 35))
        assert.equal(disconnectCalls, disconnectBefore)
        assert.equal(observeCalls, observeBefore)
        assert.equal(styleReads, 0)
        activeCallback?.([{ type: 'attributes', attributeName: 'aria-hidden', target: stableRow }] as never, {} as MutationObserver)
        assert.equal(styleReads, 0)
        await new Promise(resolve => setTimeout(resolve, 35))
        assert.ok(observeCalls > observeBefore)
      } finally {
        entryC.dispose()
      }
    } finally {
      globalThis.MutationObserver = prevMO
      stableRow.remove()
    }

    // 5. Mobile sidebar drawer rendered with role="dialog" must mount the icon alongside the visible
    // "新会话" button even when a hidden desktop sidebar duplicate exists earlier in the DOM.
    const mobileDom = new FakeDocument()
    ;(mobileDom.defaultView as unknown as { innerWidth: number }).innerWidth = 390
    const mobileShell = mobileDom.createElement('div')
    mobileShell.setAttribute('data-sidebar-collapsed', 'true')
    const hiddenDesktopSidebar = mobileDom.createElement('aside')
    hiddenDesktopSidebar.style.visibility = 'hidden'
    const hiddenDesktopBtn = mobileDom.createElement('button')
    hiddenDesktopBtn.className = 'new-session-btn'
    hiddenDesktopBtn.textContent = '新会话'
    hiddenDesktopSidebar.append(hiddenDesktopBtn)

    const mobileDrawer = mobileDom.createElement('div')
    mobileDrawer.setAttribute('role', 'dialog')
    mobileDrawer.setAttribute('data-state', 'open')
    const mobileRow = mobileDom.createElement('div')
    const mobileNewSessionBtn = mobileDom.createElement('button')
    mobileNewSessionBtn.textContent = '新会话'
    mobileRow.append(mobileNewSessionBtn)
    mobileDrawer.append(mobileRow)
    mobileShell.append(hiddenDesktopSidebar, mobileDrawer)
    mobileDom.body.append(mobileShell)

    const entryMobile = startCloudComputerSidebarEntry({ document: mobileDom as unknown as Document })
    try {
      const mobileCcBtn = mobileRow.querySelector(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`)
      assert.ok(mobileCcBtn, 'Expected Cloud Computer icon mounted inside mobile role="dialog" drawer')
      assert.equal(mobileCcBtn!.hidden, false)
      assert.equal(mobileCcBtn!.style.display, 'inline-flex')
      assert.equal(hiddenDesktopSidebar.querySelector(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`), null)
    } finally {
      entryMobile.dispose()
    }
  } finally {
    prevGlobalThis.__DSH_CODINGNS_PEER_HOST_SHIM__ = prevShim
    if (prevFetch !== undefined) prevGlobalThis.fetch = prevFetch
  }
})

test('management panel host supports independent PeerHost / Cloud Computer tabs, switching, and clean hot-unload', async () => {
  const dom = new FakeDocument()
  let ccDisposeCount = 0
  let ccMountCount = 0

  const peerPanel = startPeerHostManagementPanel({
    document: dom as unknown as Document,
    rpc: { call: async () => ({ ok: true, value: [] }) } as never,
    api: {
      list: async () => [],
      status: async () => ({ cpuPercent: 0, memoryPercent: 0, memoryUsedBytes: 0, memoryTotalBytes: 1 }),
    } as never,
  })

  const ccTab = registerManagementPanelTab({
    document: dom as unknown as Document,
    tab: {
      id: 'cloudComputer',
      order: 20,
      label: () => '云电脑',
      title: () => '云电脑管理',
      subtitle: () => 'Cloud Computer Subtitle',
      closeAriaLabel: () => '关闭云电脑管理',
      mount: ({ document: doc, body, headerActions }) => {
        ccMountCount += 1
        const badge = doc.createElement('button')
        badge.setAttribute('data-test-cc-header-action', '')
        headerActions.append(badge)
        const content = doc.createElement('div')
        content.setAttribute('data-codingns-cloud-computer-panel', '')
        content.textContent = 'CC_BODY'
        body.append(content)
        return {
          dispose() {
            ccDisposeCount += 1
            badge.remove()
            content.remove()
          },
        }
      },
    },
  })

  // Open directly to cloudComputer tab
  dom.defaultView.dispatchEvent(new CustomEvent(PEER_HOST_OPEN_EVENT, { detail: { tab: 'cloudComputer' } }))
  const panel = dom.querySelector('[data-codingns-management-panel]')
  assert.ok(panel)
  assert.ok(panel.querySelector('[data-codingns-cloud-computer-panel]'))
  assert.equal(panel.querySelector('[data-codingns-peer-host-list]'), null)
  assert.equal(ccMountCount, 1)

  const tabButtons = panel.querySelectorAll('[data-codingns-management-tab]')
  assert.deepEqual(tabButtons.map((btn) => btn.getAttribute('data-codingns-management-tab')), ['peerHost', 'cloudComputer'])

  // Switch to PeerHost tab -> Cloud Computer disposes cleanly without DOM leak
  tabButtons[0]!.click()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(ccDisposeCount, 1)
  assert.equal(panel.querySelector('[data-codingns-cloud-computer-panel]'), null)
  assert.equal(panel.querySelector('[data-test-cc-header-action]'), null)
  assert.ok(panel.querySelector('[data-codingns-peer-host-list]'))

  // Switch back to Cloud Computer, then hot-disable PeerHost while Cloud Computer stays open
  tabButtons[1]!.click()
  assert.equal(ccMountCount, 2)
  peerPanel.dispose()
  // Single remaining tab hides the tab bar automatically
  assert.equal(dom.querySelectorAll('[data-codingns-management-tab]').length, 0)
  assert.ok(dom.querySelector('[data-codingns-cloud-computer-panel]'))

  // Hot-disable remaining Cloud Computer tab -> modal closes & cleans DOM completely
  ccTab.dispose()
  assert.equal(ccDisposeCount, 2)
  assert.equal(dom.querySelector('[data-codingns-management-panel]'), null)
})

test('PeerHost and Cloud Computer open in completely separate windows without cross-showing tabs', async () => {
  const dom = new FakeDocument()
  const peerPanel = startPeerHostManagementPanel({
    document: dom as unknown as Document,
    rpc: { call: async () => ({ ok: true, value: [] }) } as never,
    api: {
      list: async () => [],
      status: async () => ({ cpuPercent: 0, memoryPercent: 0, memoryUsedBytes: 0, memoryTotalBytes: 1 }),
    } as never,
  })
  const ccPanel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: { call: async () => ({ ok: true, value: [] }) } as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })

  try {
    // Opening PeerHost must show ONLY PeerHost, no tab bar and no Cloud Computer
    dom.defaultView.dispatchEvent(new CustomEvent(PEER_HOST_OPEN_EVENT))
    assert.ok(dom.querySelector('[data-codingns-peer-host-list]'))
    assert.equal(dom.querySelectorAll('[data-codingns-management-tab]').length, 0)
    assert.equal(dom.querySelector('[data-codingns-cc-modal]'), null)
    assert.equal(dom.querySelector('[data-codingns-cc-panel]'), null)

    // Opening Cloud Computer opens its own standalone dialog without PeerHost tabs
    dom.defaultView.dispatchEvent(new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT))
    await new Promise((resolve) => setTimeout(resolve, 15))
    const ccModal = dom.querySelector('[data-codingns-cc-modal]')
    assert.ok(ccModal)
    assert.ok(ccModal.querySelector('[data-codingns-cc-panel]'))
    assert.equal(ccModal.querySelector('[data-codingns-peer-host-list]'), null)
    assert.equal(ccModal.querySelector('[data-codingns-management-tab]'), null)
  } finally {
    ccPanel.dispose()
    peerPanel.dispose()
    assert.equal(dom.querySelector('[data-codingns-cc-modal]'), null)
    assert.equal(dom.querySelector('[data-codingns-management-panel]'), null)
  }
})
