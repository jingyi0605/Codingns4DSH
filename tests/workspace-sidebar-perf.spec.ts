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
import {
  WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE,
  findWorkspaceContainer,
  startWorkspaceSessionArchiveDom,
} from '../data/build/dist/client/workspace-session-archive-dom.js'
import {
  WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE,
  startWorkspaceSessionCleanupDom,
} from '../data/build/dist/client/workspace-session-cleanup-dom.js'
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

test('清理按钮观察器忽略流式对话与侧栏树变动，仅响应工作区标题栏变更', async () => {
  const header = new PerfElement('div')
  header.setAttribute('data-sidebar-workspace-header', '')
  const title = new PerfElement('span')
  const search = new PerfElement('div')
  search.append(new PerfElement('input'))
  const actions = new PerfElement('div')
  actions.append(new PerfElement('button'))
  header.append(title, search, actions)

  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const row = new PerfElement('div')
  row.setAttribute('role', 'treeitem')
  tree.append(row)

  const conversation = new PerfElement('div')
  conversation.setAttribute('data-conversation-session', 'live-1')

  const root = new PerfElement('div')
  root.append(header, tree, conversation)
  const dom = new PerfDocument(root)

  let headerQueries = 0
  let actionAttrWrites = 0
  const origQueryAll = dom.querySelectorAll.bind(dom)
  dom.querySelectorAll = (selector: string) => {
    if (selector === '[data-sidebar-workspace-header]') headerQueries += 1
    return origQueryAll(selector)
  }
  const origSetAttr = actions.setAttribute.bind(actions)
  actions.setAttribute = (name: string, value: string) => {
    if (name === 'data-codingns-cleanup-actions') actionAttrWrites += 1
    origSetAttr(name, value)
  }

  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(cb: MutationCallback) { notify = cb }
    observe() {}
    disconnect() {}
  }

  const controller = startWorkspaceSessionCleanupDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    services: {
      locale: { bind: () => (key: string) => key, getSnapshot: () => ({ active: 'zh-CN', locales: [], revision: 0 }), subscribe: () => () => undefined, register: () => () => undefined },
      rpc: { call: async () => ({ ok: true, value: { activeCount: 0 } }) },
    } as never,
  })

  assert.equal(headerQueries, 1)
  assert.equal(actionAttrWrites, 1)
  const mountedButton = actions.querySelector(`button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]`)
  assert.ok(mountedButton !== null)

  // 对话流、工作区树、悬停 tooltip 以及自身按钮插入均不应触发重扫。
  const chunk = new PerfElement('p')
  conversation.append(chunk)
  const tooltip = new PerfElement('div')
  tooltip.setAttribute('role', 'tooltip')
  dom.body.append(tooltip)
  notify?.([
    { type: 'childList', target: conversation, addedNodes: [chunk], removedNodes: [] },
    { type: 'childList', target: row, addedNodes: [new PerfElement('span')], removedNodes: [] },
    { type: 'childList', target: dom.body, addedNodes: [tooltip], removedNodes: [] },
    { type: 'childList', target: actions, addedNodes: [mountedButton], removedNodes: [] },
  ] as unknown as MutationRecord[], {} as MutationObserver)
  await nextTurn()
  assert.equal(headerQueries, 1)
  assert.equal(actionAttrWrites, 1)

  // 清理按钮被外部移除后应触发重扫并补回，且不重复写 actions 属性。
  mountedButton.remove()
  mountedButton.isConnected = false
  notify?.([{ type: 'childList', target: actions, addedNodes: [], removedNodes: [mountedButton] }] as unknown as MutationRecord[], {} as MutationObserver)
  await nextTurn()
  assert.equal(headerQueries, 2)
  assert.equal(actionAttrWrites, 1)
  assert.ok(actions.querySelector(`button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]`) !== null)

  controller.dispose()
})

test('findWorkspaceContainer 命中外部工作区后立即停止，不再向上扫描高层祖先', () => {
  const outerShell = new PerfElement('div')
  const sidebar = new PerfElement('aside')
  const listArea = new PerfElement('div')
  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')

  const groupA = new PerfElement('section')
  const headerA = new PerfElement('div')
  headerA.setAttribute('role', 'treeitem')
  headerA.setAttribute('aria-expanded', 'false')
  headerA.setAttribute('data-row-key', 'workspace:ws-a')
  groupA.append(headerA)

  const groupB = new PerfElement('section')
  const headerB = new PerfElement('div')
  headerB.setAttribute('role', 'treeitem')
  headerB.setAttribute('aria-expanded', 'false')
  headerB.setAttribute('data-row-key', 'workspace:ws-b')
  groupB.append(headerB)

  tree.append(groupA, groupB)
  listArea.append(tree)
  sidebar.append(listArea)
  outerShell.append(sidebar)

  let ancestorQueries = 0
  for (const ancestor of [listArea, sidebar, outerShell]) {
    const orig = ancestor.querySelectorAll.bind(ancestor)
    ancestor.querySelectorAll = (selector: string) => {
      ancestorQueries += 1
      return orig(selector)
    }
  }

  const container = findWorkspaceContainer(
    headerA as unknown as HTMLElement,
    'ws-a',
    (el) => el.getAttribute('data-row-key')?.replace(/^workspace:/u, ''),
  )
  assert.equal(container, groupA as unknown as HTMLElement)
  assert.equal(ancestorQueries, 0, '在 tree 命中外部工作区后不得继续向上查询高层祖先')
})

test('全部工作区折叠且尚未挂载归档入口时跳过容器定位，展开后按需挂载', async () => {
  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const groupA = new PerfElement('section')
  const headerA = new PerfElement('div')
  headerA.setAttribute('role', 'treeitem')
  headerA.setAttribute('aria-expanded', 'false')
  headerA.setAttribute('data-row-key', 'workspace:ws-a')
  groupA.append(headerA)
  const groupB = new PerfElement('section')
  const headerB = new PerfElement('div')
  headerB.setAttribute('role', 'treeitem')
  headerB.setAttribute('aria-expanded', 'false')
  headerB.setAttribute('data-row-key', 'workspace:ws-b')
  groupB.append(headerB)
  tree.append(groupA, groupB)
  const dom = new PerfDocument(tree)

  let treeQueries = 0
  const origTreeQuery = tree.querySelectorAll.bind(tree)
  tree.querySelectorAll = (selector: string) => {
    treeQueries += 1
    return origTreeQuery(selector)
  }

  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(cb: MutationCallback) { notify = cb }
    observe() {}
    disconnect() {}
  }

  const controller = startWorkspaceSessionArchiveDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    readNativeWorkspaceSnapshot: () => ({
      items: [
        { workspaceId: 'ws-a', title: 'A', path: '/a', sessionIds: [] },
        { workspaceId: 'ws-b', title: 'B', path: '/b', sessionIds: [] },
      ],
      archivedSessionIds: ['arch-1', 'arch-2'],
    }),
    remote: {
      workspace: {
        async *follow() {
          yield {
            type: 'baseline',
            value: {
              items: [
                { workspaceId: 'ws-a', path: '/a', sessionIds: [] },
                { workspaceId: 'ws-b', path: '/b', sessionIds: [] },
              ],
              archivedSessionIds: ['arch-1', 'arch-2'],
            },
          }
        },
      },
      session: {
        async list() {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'arch-1', updatedAt: 1_800_000_000_000, cwd: '/a', projections: { values: { title: '归档A' } } },
                { sessionId: 'arch-2', updatedAt: 1_800_000_000_000, cwd: '/b', projections: { values: { title: '归档B' } } },
              ],
            },
          }
        },
      },
    },
  })

  await nextTurn()
  await nextTurn()
  assert.equal(dom.querySelectorAll(`[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`).length, 0)
  assert.equal(treeQueries, 0, '全折叠未挂载时不应扫描工作区容器或按钮')

  // 展开 ws-a 后才按需挂载 ws-a 的归档入口，ws-b 仍保持折叠跳过。
  headerA.setAttribute('aria-expanded', 'true')
  notify?.([{ type: 'attributes', attributeName: 'aria-expanded', target: headerA }] as unknown as MutationRecord[], {} as MutationObserver)
  await nextTurn()
  assert.equal(groupA.querySelectorAll(`[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`).length, 1)
  assert.equal(groupB.querySelectorAll(`[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`).length, 0)
  controller.dispose()
})

test('原生右键菜单可用且无隐藏工作区时，可见性观察器忽略侧栏树折叠与行增减', async () => {
  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const header = new PerfElement('div')
  header.setAttribute('role', 'treeitem')
  header.setAttribute('aria-expanded', 'false')
  header.setAttribute('data-row-key', 'workspace:ws-a')
  tree.append(header)
  const filterBtn = new PerfElement('button')
  filterBtn.setAttribute('aria-label', '视图选项')
  const root = new PerfElement('div')
  root.append(filterBtn, tree)
  const dom = new PerfDocument(root)

  let headerScans = 0
  const origQueryAll = dom.querySelectorAll.bind(dom)
  dom.querySelectorAll = (selector: string) => {
    if (selector === '[role="treeitem"][aria-expanded]') headerScans += 1
    return origQueryAll(selector)
  }

  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(cb: MutationCallback) { notify = cb }
    observe() {}
    disconnect() {}
  }

  const controller = startWorkspaceSessionVisibilityDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    contextMenus: { register: () => () => undefined } as never,
    readNativeWorkspaceSnapshot: () => ({
      items: [{ workspaceId: 'ws-a', title: 'A', path: '/a', sessionIds: [] }],
      archivedSessionIds: [],
    }),
  })
  await nextTurn()
  assert.equal(headerScans, 0, '无隐藏工作区且由原生菜单承载时初始化不扫描树 header')

  const row = new PerfElement('div')
  row.setAttribute('role', 'treeitem')
  tree.append(row)
  notify?.([
    { type: 'attributes', attributeName: 'aria-expanded', target: header },
    { type: 'childList', target: tree, addedNodes: [row], removedNodes: [] },
  ] as unknown as MutationRecord[], {} as MutationObserver)
  await nextTurn()
  assert.equal(headerScans, 0, '无隐藏工作区且无打开菜单时树内变动不触发扫描')

  // 残留带隐藏属性的节点被重新插回树中时必须自动恢复其可见性。
  const staleHidden = new PerfElement('section')
  staleHidden.setAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE, 'ws-stale')
  staleHidden.hidden = true
  staleHidden.style.display = 'none'
  tree.append(staleHidden)
  notify?.([
    { type: 'childList', target: tree, addedNodes: [staleHidden], removedNodes: [] },
  ] as unknown as MutationRecord[], {} as MutationObserver)
  await nextTurn()
  assert.equal(staleHidden.hidden, false)
  assert.equal(staleHidden.style.display, '')
  assert.equal(staleHidden.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE), null)

  // 已隐藏工作区脱离文档后若清空隐藏列表，该节点在清空时即恢复干净。
  controller.setHiddenWorkspaceIds(['ws-a'])
  await nextTurn()
  assert.equal(header.hidden, true)
  header.remove()
  controller.setHiddenWorkspaceIds([])
  await nextTurn()
  assert.equal(header.hidden, false)
  assert.equal(header.style.display, '')
  assert.equal(header.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE), null)
  controller.dispose()
})

test('无原生右键菜单（watchTree=true）且扫描已排队时，重新插入带残留隐藏属性的节点仍会恢复可见', async () => {
  const tree = new PerfElement('div')
  tree.setAttribute('role', 'tree')
  const header = new PerfElement('div')
  header.setAttribute('role', 'treeitem')
  header.setAttribute('aria-expanded', 'false')
  header.setAttribute('data-row-key', 'workspace:ws-a')
  tree.append(header)
  const filterBtn = new PerfElement('button')
  filterBtn.setAttribute('aria-label', '视图选项')
  const root = new PerfElement('div')
  root.append(filterBtn, tree)
  const dom = new PerfDocument(root)

  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(cb: MutationCallback) { notify = cb }
    observe() {}
    disconnect() {}
  }

  const controller = startWorkspaceSessionVisibilityDom({
    document: dom as unknown as Document,
    MutationObserver: SpyObserver as unknown as typeof MutationObserver,
    readNativeWorkspaceSnapshot: () => ({
      items: [{ workspaceId: 'ws-a', title: 'A', path: '/a', sessionIds: [] }],
      archivedSessionIds: [],
    }),
  })
  await nextTurn()

  // 同一轮微任务内：先触发一次普通树扫描排队，再插入残留隐藏节点，仍须恢复其可见性。
  const extraRow = new PerfElement('div')
  extraRow.setAttribute('role', 'treeitem')
  tree.append(extraRow)
  notify?.([{ type: 'childList', target: tree, addedNodes: [extraRow], removedNodes: [] }] as unknown as MutationRecord[], {} as MutationObserver)

  const staleHidden = new PerfElement('section')
  staleHidden.setAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE, 'ws-stale')
  staleHidden.hidden = true
  staleHidden.style.display = 'none'
  tree.append(staleHidden)
  notify?.([{ type: 'childList', target: tree, addedNodes: [staleHidden], removedNodes: [] }] as unknown as MutationRecord[], {} as MutationObserver)

  await nextTurn()
  assert.equal(staleHidden.hidden, false)
  assert.equal(staleHidden.style.display, '')
  assert.equal(staleHidden.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE), null)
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

  get childElementCount(): number { return this.children.length }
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
  createElementNS(_ns: string, tagName: string): PerfElement { return new PerfElement(tagName) }
  get head(): PerfElement { return this.documentElement }
  getElementById(id: string): PerfElement | null { return this.documentElement.children.find((child) => child.getAttribute('id') === id) ?? null }
  querySelector(selector: string): PerfElement | null { return this.documentElement.querySelector(selector) }
  querySelectorAll(selector: string): PerfElement[] { return this.documentElement.querySelectorAll(selector) }
}

function matchesSelector(element: PerfElement, selector: string): boolean {
  return selector.split(',').some((part) => {
    const value = part.trim()
    if (value === 'button') return element.tagName === 'BUTTON'
    if (value === 'input') return element.tagName === 'INPUT'
    if (value === '[role="treeitem"][aria-expanded]') return element.getAttribute('role') === 'treeitem' && element.hasAttribute('aria-expanded')
    const tagAttr = /^([a-z]+)\[([^=\]]+)(?:="([^"]*)")?\]$/iu.exec(value)
    if (tagAttr !== null) {
      return element.tagName === tagAttr[1]!.toUpperCase()
        && element.hasAttribute(tagAttr[2]!)
        && (tagAttr[3] === undefined || element.getAttribute(tagAttr[2]!) === tagAttr[3])
    }
    const attribute = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(value)
    return attribute !== null && element.hasAttribute(attribute[1]!) && (attribute[2] === undefined || element.getAttribute(attribute[1]!) === attribute[2])
  })
}
