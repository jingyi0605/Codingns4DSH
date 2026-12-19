import assert from 'node:assert/strict'
import test from 'node:test'
import {
  WORKSPACE_SESSION_HIDDEN_ATTRIBUTE,
  startWorkspaceSessionVisibilityDom,
} from '../data/build/dist/client/workspace-session-visibility-dom.js'
import {
  WORKSPACE_SESSION_LOGO_ATTRIBUTE,
  startWorkspaceSessionLogoDom,
} from '../data/build/dist/client/workspace-session-logo-dom.js'
import { resolveDshSessionId } from '../data/build/dist/client/workspace-session-fiber.js'

test('resolveDshSessionId 优先读取零成本 data-row-key，不触发 React Fiber 遍历', () => {
  let ownPropertyReads = 0
  const row = new Proxy({
    getAttribute(name: string) {
      return name === 'data-row-key' ? 'session:fast-session-1' : null
    },
  }, {
    ownKeys(target) {
      ownPropertyReads += 1
      return Reflect.ownKeys(target)
    },
  })

  assert.equal(resolveDshSessionId(row), 'fast-session-1')
  assert.equal(ownPropertyReads, 0)
})

test('工作区键跳过 Fiber 枚举，历史会话键仍可回退解析', () => {
  let key = 'workspace:a'
  let reads = 0
  const row = new Proxy({
    getAttribute: () => key,
    __reactFiber$legacy: { memoizedProps: { node: { id: 'legacy-session' } } },
  }, { ownKeys(target) { reads++; return Reflect.ownKeys(target) } })
  assert.equal(resolveDshSessionId(row), undefined)
  assert.equal(reads, 0)
  key = 'legacy:a'
  assert.equal(resolveDshSessionId(row), 'legacy-session')
  assert.equal(reads, 1)
})

test('会话 Logo 观察器忽略对话流变动，且只增量扫描新增的会话行', async () => {
  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const row1 = new PerfElement('div')
  row1.setAttribute('role', 'treeitem')
  row1.setAttribute('data-row-key', 'session:s-1')
  tree.append(row1)

  const conversation = new PerfElement('div')
  conversation.setAttribute('data-conversation-session', 's-1')
  const root = new PerfElement('div')
  root.append(tree, conversation)
  const dom = new PerfDocument(root)

  let observerCallback: ((mutations: MutationRecord[]) => void) | undefined
  class SpyObserver {
    constructor(callback: (mutations: MutationRecord[]) => void) { observerCallback = callback }
    observe() {}
    disconnect() {}
  }

  let queryRowCalls = 0
  const originalQueryAll = dom.querySelectorAll.bind(dom)
  dom.querySelectorAll = (selector: string) => {
    if (selector === '[role="treeitem"]') queryRowCalls += 1
    return originalQueryAll(selector)
  }

  const adapterLookups: string[] = []
  const controller = startWorkspaceSessionLogoDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    adapterIdForSession: (sessionId) => {
      adapterLookups.push(sessionId)
      return 'codex'
    },
  })

  assert.equal(queryRowCalls, 1)
  assert.deepEqual(adapterLookups, ['s-1'])
  assert.ok(row1.querySelector(`[${WORKSPACE_SESSION_LOGO_ATTRIBUTE}]`))

  // 对话流新增节点不应触发任何 treeitem 扫描或 adapter 查询。
  const chunk = new PerfElement('p')
  conversation.append(chunk)
  observerCallback?.([{
    type: 'childList',
    target: conversation as unknown as Node,
    addedNodes: [chunk as unknown as Node] as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
  } as MutationRecord])
  await nextTurn()
  assert.equal(queryRowCalls, 1)
  assert.deepEqual(adapterLookups, ['s-1'])

  const right = new PerfElement('div')
  right.setAttribute('data-sidebar-right-panel', '')
  const files = new PerfElement('div')
  files.setAttribute('role', 'tree')
  const file = new PerfElement('div')
  file.setAttribute('role', 'treeitem')
  file.setAttribute('data-row-key', 'session:file')
  files.append(file)
  right.append(files)
  root.append(right)
  observerCallback?.([{ type: 'childList', target: files, addedNodes: [file], removedNodes: [] }] as unknown as MutationRecord[])
  await nextTurn()
  assert.deepEqual(adapterLookups, ['s-1'])

  // 侧栏新增一行会话：应只增量扫描新行，而不全页 querySelectorAll 也不重扫 row1。
  const row2 = new PerfElement('div')
  row2.setAttribute('role', 'treeitem')
  row2.setAttribute('data-row-key', 'session:s-2')
  tree.append(row2)
  observerCallback?.([{
    type: 'childList',
    target: tree as unknown as Node,
    addedNodes: [row2 as unknown as Node] as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
  } as MutationRecord])
  await nextTurn()
  assert.equal(queryRowCalls, 1, '新增局部会话行不应触发全页 querySelectorAll')
  assert.deepEqual(adapterLookups, ['s-1', 's-2'], '只应扫描新增会话行，不重扫已有行')
  assert.ok(row2.querySelector(`[${WORKSPACE_SESSION_LOGO_ATTRIBUTE}]`))

  // 外部意外移除已注入的 Logo 后，观察器必须补回而不是当成自身写入忽略。
  const removedLogo = row2.querySelector(`[${WORKSPACE_SESSION_LOGO_ATTRIBUTE}]`)!
  removedLogo.remove()
  observerCallback?.([{
    type: 'childList',
    target: row2 as unknown as Node,
    addedNodes: [] as unknown as NodeList,
    removedNodes: [removedLogo as unknown as Node] as unknown as NodeList,
  } as MutationRecord])
  await nextTurn()
  assert.ok(row2.querySelector(`[${WORKSPACE_SESSION_LOGO_ATTRIBUTE}]`), '外部移除 Logo 后必须补回')
  controller.dispose()
})

test('可见性忽略行装饰，缺少筛选入口时仅在工具栏出现后重新查找', async () => {
  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const row = new PerfElement('div')
  row.setAttribute('role', 'treeitem')
  row.setAttribute('aria-expanded', 'true')
  row.setAttribute('data-row-key', 'workspace:a')
  tree.append(row)
  const dom = new PerfDocument(tree)
  for (const attribute of ['data-conversation-session', 'data-sidebar-right-panel']) {
    const pane = new PerfElement('div')
    pane.setAttribute(attribute, 'a')
    const button = new PerfElement('button')
    Object.defineProperty(button, 'textContent', { get() { assert.fail('读取了非侧栏按钮') } })
    pane.append(button)
    dom.body.append(pane)
  }
  let scans = 0
  let filters = 0
  const query = dom.querySelectorAll.bind(dom)
  dom.querySelectorAll = selector => {
    if (selector === '[role="treeitem"][aria-expanded]') scans++
    if (selector === 'button,[role="button"]') filters++
    return query(selector)
  }
  let notify: MutationCallback
  const controller = startWorkspaceSessionVisibilityDom({
    document: dom as never,
    readNativeWorkspaceSnapshot: () => ({ items: [], archivedSessionIds: [] }),
    MutationObserver: class {
      constructor(callback: MutationCallback) { notify = callback }
      observe() {}
      disconnect() {}
    } as never,
  })
  const add = (target: PerfElement, node: PerfElement) => {
    target.append(node)
    notify([{ type: 'childList', target, addedNodes: [node], removedNodes: [] }] as never, {} as MutationObserver)
  }
  for (const role of ['status', 'tooltip']) {
    const decoration = new PerfElement('span')
    decoration.setAttribute('role', role)
    add(tree, decoration)
  }
  for (const name of ['data-codingns-session-logo', 'data-codingns-peer-host-tag', 'data-codingns-cross-host-agent-tag', 'data-codingns-peer-host-dismiss']) {
    const decoration = new PerfElement('button')
    decoration.setAttribute(name, '')
    add(tree, decoration)
  }
  add(row, new PerfElement('span'))
  add(row, new PerfElement('button'))
  await nextTurn()
  assert.equal(scans, 1)
  const menu = new PerfElement('button')
  menu.setAttribute('aria-haspopup', 'menu')
  add(row, menu)
  await nextTurn()
  assert.equal(menu.listenerCount('click'), 1)
  assert.equal(filters, 1)
  const session = new PerfElement('div')
  session.setAttribute('role', 'treeitem')
  add(row, session)
  await nextTurn()
  assert.equal(scans, 3)
  assert.equal(filters, 1)
  const toolbar = new PerfElement('div')
  const filter = new PerfElement('button')
  filter.setAttribute('aria-label', '视图选项')
  toolbar.append(filter)
  add(tree, new PerfElement('div'))
  add(dom.body, toolbar)
  await nextTurn()
  assert.equal(filters, 2)
  assert.equal(filter.listenerCount('click'), 1)
  controller.dispose()
})

test('工作区筛选工具栏整体替换或控制器重启后，新旧筛选按钮都能正确绑定', async () => {
  const toolbar1 = new PerfElement('div')
  const trigger1 = new PerfElement('button')
  trigger1.setAttribute('aria-label', '视图选项')
  toolbar1.append(trigger1)

  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const root = new PerfElement('div')
  root.append(toolbar1, tree)
  const dom = new PerfDocument(root)

  let observerCallback: ((mutations: MutationRecord[]) => void) | undefined
  class SpyObserver {
    constructor(callback: (mutations: MutationRecord[]) => void) { observerCallback = callback }
    observe() {}
    disconnect() {}
  }

  const controller1 = startWorkspaceSessionVisibilityDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    readNativeWorkspaceSnapshot: () => ({ items: [], archivedSessionIds: [] }),
  })
  await nextTurn()
  assert.equal(trigger1.listenerCount('click'), 1)

  // 停用再重启：旧按钮的监听器和 bound 标记必须清理，新控制器重新接管绑定。
  controller1.dispose()
  assert.equal(trigger1.listenerCount('click'), 0)
  const controller2 = startWorkspaceSessionVisibilityDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    readNativeWorkspaceSnapshot: () => ({ items: [], archivedSessionIds: [] }),
  })
  await nextTurn()
  assert.equal(trigger1.listenerCount('click'), 1)

  // 整个工具栏被 React 替换（旧按钮仍保留 parentElement = toolbar1，但 isConnected 变为 false）。
  toolbar1.remove()
  trigger1.isConnected = false
  const toolbar2 = new PerfElement('div')
  const trigger2 = new PerfElement('button')
  trigger2.setAttribute('aria-label', '视图选项')
  toolbar2.append(trigger2)
  root.append(toolbar2)
  observerCallback?.([{
    type: 'childList',
    target: root as unknown as Node,
    addedNodes: [toolbar2 as unknown as Node] as unknown as NodeList,
    removedNodes: [toolbar1 as unknown as Node] as unknown as NodeList,
  } as MutationRecord])
  await nextTurn()
  assert.equal(trigger2.listenerCount('click'), 1, '工具栏重挂载后新筛选按钮必须成功绑定')
  controller2.dispose()
  assert.equal(trigger2.listenerCount('click'), 0)
})

test('工作区可见性观察器忽略对话流变动且不翻转已隐藏工作区 display', async () => {
  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const wsA = new PerfElement('section')
  const headerA = new PerfElement('div')
  headerA.setAttribute('role', 'treeitem')
  headerA.setAttribute('aria-expanded', 'true')
  headerA.setAttribute('data-row-key', 'workspace:ws-a')
  wsA.append(headerA)
  const wsB = new PerfElement('section')
  const headerB = new PerfElement('div')
  headerB.setAttribute('role', 'treeitem')
  headerB.setAttribute('aria-expanded', 'true')
  headerB.setAttribute('data-row-key', 'workspace:ws-b')
  wsB.append(headerB)
  tree.append(wsA, wsB)

  const filterTrigger = new PerfElement('button')
  filterTrigger.setAttribute('aria-label', '视图选项')

  const conversation = new PerfElement('div')
  conversation.setAttribute('data-conversation-session', 'live-session')
  let conversationTextReads = 0
  Object.defineProperty(conversation, 'textContent', {
    get() {
      conversationTextReads += 1
      return 'streaming output '.repeat(100)
    },
    set() {},
  })
  for (let i = 0; i < 4; i += 1) conversation.append(new PerfElement('button'))

  const root = new PerfElement('div')
  root.append(filterTrigger, tree, conversation)
  const dom = new PerfDocument(root)

  let observerCallback: ((mutations: MutationRecord[]) => void) | undefined
  class SpyObserver {
    constructor(callback: (mutations: MutationRecord[]) => void) { observerCallback = callback }
    observe() {}
    disconnect() {}
  }

  let displayWrites = 0
  let currentDisplay = ''
  Object.defineProperty(wsA.style, 'display', {
    get() { return currentDisplay },
    set(value: string) {
      displayWrites += 1
      currentDisplay = value
    },
  })

  const controller = startWorkspaceSessionVisibilityDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    hiddenWorkspaceIds: ['ws-a'],
    readNativeWorkspaceSnapshot: () => ({
      items: [
        { workspaceId: 'ws-a', title: 'A', path: '/a', sessionIds: [] },
        { workspaceId: 'ws-b', title: 'B', path: '/b', sessionIds: [] },
      ],
      archivedSessionIds: [],
    }),
  })
  await nextTurn()
  assert.equal(wsA.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE), 'ws-a')
  assert.equal(wsA.style.display, 'none')
  assert.equal(conversationTextReads, 0)
  const initialDisplayWrites = displayWrites

  // 对话区流式追加节点不应触发扫描或读取 textContent。
  const chunk = new PerfElement('div')
  conversation.append(chunk)
  observerCallback?.([{
    type: 'childList',
    target: conversation as unknown as Node,
    addedNodes: [chunk as unknown as Node] as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
  } as MutationRecord])
  await nextTurn()
  assert.equal(conversationTextReads, 0)
  assert.equal(displayWrites, initialDisplayWrites)

  // 侧栏树变化触发重扫时，已隐藏的 ws-a 不得被翻转 display。
  const sessionRow = new PerfElement('div')
  sessionRow.setAttribute('role', 'treeitem')
  wsB.append(sessionRow)
  observerCallback?.([{
    type: 'childList',
    target: wsB as unknown as Node,
    addedNodes: [sessionRow as unknown as Node] as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
  } as MutationRecord])
  await nextTurn()
  assert.equal(wsA.style.display, 'none')
  assert.equal(displayWrites, initialDisplayWrites)
  assert.equal(conversationTextReads, 0)

  controller.dispose()
})

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

class PerfElement {
  readonly nodeType = 1
  readonly tagName: string
  readonly children: PerfElement[] = []
  parentElement: PerfElement | null = null
  readonly attributes = new Map<string, string>()
  readonly dataset: Record<string, string | undefined> = {}
  readonly style: Record<string, string> = {}
  hidden = false
  textContent = ''
  title = ''
  isConnected = true
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get firstChild(): PerfElement | null { return this.children[0] ?? null }
  get firstElementChild(): PerfElement | null { return this.children[0] ?? null }

  append(...children: PerfElement[]): void { for (const child of children) this.appendChild(child) }
  appendChild(child: PerfElement): PerfElement { child.parentElement = this; this.children.push(child); return child }
  insertBefore(child: PerfElement, before: PerfElement | null): PerfElement {
    child.parentElement = this
    const index = before === null ? -1 : this.children.indexOf(before)
    if (index < 0) this.children.push(child)
    else this.children.splice(index, 0, child)
    return child
  }
  remove(): void {
    if (this.parentElement === null) return
    const index = this.parentElement.children.indexOf(this)
    if (index >= 0) this.parentElement.children.splice(index, 1)
    this.parentElement = null
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)) }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }
  removeAttribute(name: string): void { this.attributes.delete(name) }
  contains(node: PerfElement): boolean { return node === this || this.children.some((child) => child.contains(node)) }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const handlers = this.listeners.get(type) ?? []
    handlers.push(listener)
    this.listeners.set(type, handlers)
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const handlers = this.listeners.get(type)
    if (handlers === undefined) return
    const index = handlers.indexOf(listener)
    if (index >= 0) handlers.splice(index, 1)
  }
  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0
  }
  querySelector(selector: string): PerfElement | null { return this.querySelectorAll(selector)[0] ?? null }
  querySelectorAll(selector: string): PerfElement[] {
    const matches: PerfElement[] = []
    const visit = (node: PerfElement): void => {
      if (matchesSelector(node, selector)) matches.push(node)
      for (const child of node.children) visit(child)
    }
    visit(this)
    return matches
  }
  closest(selector: string): PerfElement | null {
    let current: PerfElement | null = this
    while (current !== null) {
      if (matchesSelector(current, selector)) return current
      current = current.parentElement
    }
    return null
  }
}

class PerfDocument {
  readonly documentElement: PerfElement
  readonly body: PerfElement
  constructor(root: PerfElement) {
    this.documentElement = new PerfElement('html')
    this.body = new PerfElement('body')
    this.documentElement.appendChild(this.body)
    this.body.appendChild(root)
  }
  createElement(tagName: string): PerfElement { return new PerfElement(tagName) }
  querySelector(selector: string): PerfElement | null { return this.documentElement.querySelector(selector) }
  querySelectorAll(selector: string): PerfElement[] { return this.documentElement.querySelectorAll(selector) }
}

function matchesSelector(element: PerfElement, selector: string): boolean {
  return selector.split(',').some((part) => {
    const value = part.trim()
    if (value === 'button') return element.tagName === 'BUTTON'
    if (value === '[role="treeitem"][aria-expanded]') return element.getAttribute('role') === 'treeitem' && element.hasAttribute('aria-expanded')
    const attribute = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(value)
    return attribute !== null && element.hasAttribute(attribute[1]!) && (attribute[2] === undefined || element.getAttribute(attribute[1]!) === attribute[2])
  })
}
