import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_UNIFIED_SCROLL_MOBILE_MAX_WIDTH_PX,
  SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE,
  SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE,
  SIDEBAR_UNIFIED_SCROLL_STYLE_ID,
  SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE,
  SIDEBAR_WHEEL_PASSTHROUGH_ATTRIBUTE,
  startWorkspaceSidebarUnifiedScrollDom,
} from '../src/client/workspace-sidebar-unified-scroll-dom.js'
import {
  DEFAULT_CODINGNS_SETTINGS,
  DEFAULT_MOBILE_VIEWPORT_MAX_PX,
  DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS,
} from '../src/shared/contracts/config.js'
import { CodingNsSettingsSchema } from '../src/host/settings.js'
import { createCodingNsSettingsRpcHandler } from '../src/host/rpc.js'

test('稳定桌面展开态启用一体化滚动，穿透 data-slot 包装并正确挂载样式与作用域属性', () => {
  const { dom, win, scrollport, nav, regionArea, workspaceRoot, listArea } = createHostSidebarDom()
  const controller = startWorkspaceSidebarUnifiedScrollDom({ document: dom as never, window: win })

  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')
  assert.equal(regionArea.hasAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE), true)
  assert.equal(workspaceRoot.hasAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE), true)
  const style = dom.getElementById(SIDEBAR_UNIFIED_SCROLL_STYLE_ID)
  assert.ok(style !== null)
  assert.equal(style.dataset.plugin, 'codingns4dsh')
  assert.match(style.textContent, /grid-template-columns:\s*0px\s+minmax\(0,\s*1fr\)\s+0px\s*!important/u)
  assert.match(style.textContent, /grid-template-rows:\s*0px\s+max-content\s+0px\s+max-content\s*!important/u)
  assert.match(style.textContent, /padding-bottom:\s*10px\s*!important/u)
  assert.match(style.textContent, /container-type:\s*normal\s*!important/u)
  assert.match(style.textContent, /overflow-x:\s*clip\s*!important/u)
  assert.match(style.textContent, /overflow-y:\s*visible\s*!important/u)
  assert.match(style.textContent, /scrollbar-gutter:\s*auto\s*!important/u)
  assert.match(style.textContent, /position:\s*sticky/u)
  assert.match(style.textContent, /z-index:\s*1/u)
  assert.match(style.textContent, /input\[type="text"\]\[tabindex="0"\]/u)
  assert.equal(nav.listenerCount('wheel'), 1)
  assert.equal(regionArea.listenerCount('wheel'), 1)
  assert.equal(listArea.listenerCount('wheel'), 0)

  controller.dispose()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)
  assert.equal(regionArea.hasAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE), false)
  assert.equal(workspaceRoot.hasAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE), false)
  assert.equal(dom.getElementById(SIDEBAR_UNIFIED_SCROLL_STYLE_ID), null)
  assert.equal(nav.listenerCount('wheel'), 0)
  assert.equal(regionArea.listenerCount('wheel'), 0)
  // 重复 dispose 保持幂等。
  controller.dispose()
})

test('忠实模拟 DSH scroll-handoff：普通垂直滚轮与内部可滚动控件均不被宿主 preventDefault，缩放/水平/透传仍正常透传', () => {
  const { dom, win, scrollport, nav, listArea, treeItem } = createHostSidebarDom()
  const navButton = new FakeElement('button')
  nav.appendChild(navButton)
  const menu = new FakeElement('div')
  menu.setAttribute('role', 'menu')
  const menuItem = new FakeElement('button')
  menu.appendChild(menuItem)
  listArea.appendChild(menu)
  const textarea = new FakeElement('textarea')
  listArea.appendChild(textarea)
  const passthrough = new FakeElement('div')
  passthrough.setAttribute(SIDEBAR_WHEEL_PASSTHROUGH_ATTRIBUTE, '')
  listArea.appendChild(passthrough)

  // 忠实模拟 DSH scroll-handoff.ts 的冒泡 wheel 处理逻辑：
  // 只要未 defaultPrevented、非 ctrlKey 且非水平主导，就会 preventDefault() 并接管滚动。
  let hostHandoffInvocations = 0
  let hostHandoffPrevented = 0
  let innerRowWheelCalls = 0
  let innerTextareaWheelCalls = 0
  let dragOverCaptureCalls = 0
  scrollport.addEventListener('wheel', (raw) => {
    const event = raw as WheelTestEvent
    hostHandoffInvocations += 1
    if (event.defaultPrevented) return
    if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.deltaY === 0) return
    event.preventDefault()
    hostHandoffPrevented += 1
  })
  scrollport.addEventListener('dragover', () => { dragOverCaptureCalls += 1 }, { capture: true })
  treeItem.addEventListener('wheel', () => { innerRowWheelCalls += 1 })
  textarea.addEventListener('wheel', () => { innerTextareaWheelCalls += 1 })

  const controller = startWorkspaceSidebarUnifiedScrollDom({ document: dom as never, window: win })

  // 1. 普通垂直滚轮：先到达内部节点，再在子区域停止冒泡；不调用 preventDefault，宿主 handoff 收不到。
  const normalRowEvent = dispatchWheel(treeItem, { deltaY: 100 })
  assert.equal(innerRowWheelCalls, 1)
  assert.equal(hostHandoffInvocations, 0)
  assert.equal(normalRowEvent.defaultPrevented, false)

  const normalNavEvent = dispatchWheel(navButton, { deltaY: 80 })
  assert.equal(hostHandoffInvocations, 0)
  assert.equal(normalNavEvent.defaultPrevented, false)

  // 2. 内部原生可滚动控件（textarea、menu）：必须同样在区域边界阻止冒泡到 DSH handoff，
  //    这样宿主不会调用 preventDefault()，浏览器仍能原生滚动内部控件。
  const textareaEvent = dispatchWheel(textarea, { deltaY: 60 })
  assert.equal(innerTextareaWheelCalls, 1)
  assert.equal(textareaEvent.defaultPrevented, false)
  assert.equal(hostHandoffInvocations, 0)
  assert.equal(hostHandoffPrevented, 0)

  const menuEvent = dispatchWheel(menuItem, { deltaY: 60 })
  assert.equal(menuEvent.defaultPrevented, false)
  assert.equal(hostHandoffInvocations, 0)

  // 3. Ctrl 缩放、水平主导、零位移、已 defaultPrevented 放行到达宿主（且宿主同样不取消它们）。
  const ctrlEvent = dispatchWheel(treeItem, { deltaY: 100, ctrlKey: true })
  const horizontalEvent = dispatchWheel(treeItem, { deltaX: 120, deltaY: 20 })
  const zeroEvent = dispatchWheel(treeItem, { deltaY: 0 })
  const preventedEvent = dispatchWheel(treeItem, { deltaY: 100, defaultPrevented: true })
  assert.equal(ctrlEvent.defaultPrevented, false)
  assert.equal(horizontalEvent.defaultPrevented, false)
  assert.equal(zeroEvent.defaultPrevented, false)
  assert.equal(preventedEvent.defaultPrevented, true)
  assert.equal(hostHandoffInvocations, 4)
  assert.equal(hostHandoffPrevented, 0)

  // 4. 显式标记透传的控件仍可冒泡到宿主。
  const passthroughEvent = dispatchWheel(passthrough, { deltaY: 40 })
  assert.equal(hostHandoffInvocations, 5)
  assert.equal(passthroughEvent.defaultPrevented, true)

  // 5. 捕获阶段 dragover 完全不受影响。
  dispatchBubbleOrCapture(treeItem, 'dragover')
  assert.equal(dragOverCaptureCalls, 1)

  // 6. 所有子区域注册的监听均使用 passive: true。
  assert.equal(nav.lastAddOptions('wheel')?.passive, true)
  controller.dispose()

  // 停用后普通滚轮恢复冒泡到宿主 handoff。
  const afterDisposeEvent = dispatchWheel(treeItem, { deltaY: 100 })
  assert.equal(afterDisposeEvent.defaultPrevented, true)
  assert.equal(hostHandoffInvocations, 6)
})

test('启用与停用时平滑迁移滚动位置，同一 scrollport 内 React 局部重建不丢失深层滚动位置', async () => {
  const { dom, win, scrollport, slotAnchor, workspaceRoot, header, listArea } = createHostSidebarDom({
    clampScrollByLayout: true,
    nativeMaxOuterScroll: 140,
    unifiedMaxOuterScroll: 1400,
    nativeMaxInnerScroll: 1200,
  })
  scrollport.scrollTop = 120
  listArea.scrollTop = 240

  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(callback: MutationCallback) { notify = callback }
    observe() {}
    disconnect() {}
  }

  const controller = startWorkspaceSidebarUnifiedScrollDom({
    document: dom as never,
    window: win,
    MutationObserver: SpyObserver as never,
  })
  assert.equal(listArea.scrollTop, 0)
  assert.equal(scrollport.scrollTop, 360)

  // 滚动到深层位置 900px。
  scrollport.scrollTop = 900
  assert.equal(scrollport.scrollTop, 900)

  // 场景 1：仅替换 header（scrollport 保持同一节点），绝不能把 scrollTop 钳制回 140。
  header.remove()
  const header2 = new FakeElement('div')
  header2.setAttribute('data-sidebar-workspace-header', '')
  workspaceRoot.insertBefore(header2, listArea)
  notify?.([{ type: 'childList', target: workspaceRoot, addedNodes: [header2], removedNodes: [header] }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')
  assert.equal(scrollport.scrollTop, 900)

  // 场景 2：仅替换 listArea。
  listArea.remove()
  const listArea2 = new FakeElement('div')
  listArea2.setAttribute('data-sidebar-list-area', '')
  listArea2.configureScroll(() => 1200, () => 0)
  workspaceRoot.appendChild(listArea2)
  notify?.([{ type: 'childList', target: workspaceRoot, addedNodes: [listArea2], removedNodes: [listArea] }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.scrollTop, 900)

  // 场景 3：保留 scrollport，整体替换 workspaceRoot。
  workspaceRoot.remove()
  const workspaceRoot2 = new FakeElement('div')
  const header3 = new FakeElement('div')
  header3.setAttribute('data-sidebar-workspace-header', '')
  const listArea3 = new FakeElement('div')
  listArea3.setAttribute('data-sidebar-list-area', '')
  listArea3.configureScroll(() => 1200, () => 0)
  workspaceRoot2.appendChild(header3)
  workspaceRoot2.appendChild(listArea3)
  slotAnchor.appendChild(workspaceRoot2)
  notify?.([{ type: 'childList', target: slotAnchor, addedNodes: [workspaceRoot2], removedNodes: [workspaceRoot] }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(workspaceRoot.hasAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE), false)
  assert.equal(workspaceRoot2.hasAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE), true)
  assert.equal(scrollport.scrollTop, 900)

  // 停用时把 900px 拆回双层滚动（外层上限 140，内层承接剩余 760）。
  controller.dispose()
  assert.equal(scrollport.scrollTop, 140)
  assert.equal(listArea3.scrollTop, 760)
})

test('折叠、动画、抽屉、动态移动端断点与结构属性增删均能准确降级和恢复', async () => {
  const { dom, win, sidebarRoot, scrollport, nav, workspaceRoot, header, listArea } = createHostSidebarDom()
  let mobileMaxPx = DEFAULT_MOBILE_VIEWPORT_MAX_PX
  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(callback: MutationCallback) { notify = callback }
    observe() {}
    disconnect() {}
  }

  const controller = startWorkspaceSidebarUnifiedScrollDom({
    document: dom as never,
    window: win,
    MutationObserver: SpyObserver as never,
    mobileViewportMaxPx: () => mobileMaxPx,
  })
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')

  // 侧栏折叠动画开始：立即降级清理；结束后恢复。
  sidebarRoot.setAttribute('data-sidebar-animating', 'true')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-animating', target: sidebarRoot }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)
  assert.equal(dom.getElementById(SIDEBAR_UNIFIED_SCROLL_STYLE_ID), null)

  sidebarRoot.removeAttribute('data-sidebar-animating')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-animating', target: sidebarRoot }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')

  // 抽屉模式（data-shortcut-modal / data-sidebar-drawer）：降级与恢复。
  sidebarRoot.setAttribute('data-shortcut-modal', 'sidebar')
  notify?.([{ type: 'attributes', attributeName: 'data-shortcut-modal', target: sidebarRoot }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)
  sidebarRoot.removeAttribute('data-shortcut-modal')
  notify?.([{ type: 'attributes', attributeName: 'data-shortcut-modal', target: sidebarRoot }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')

  // 动态移动端断点（S3）：900px 在默认 1024px 断点下降级，把断点调为 768px 后 refresh 恢复启用。
  win.innerWidth = 900
  win.emitResize()
  await nextTurn()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)
  mobileMaxPx = 768
  controller.refresh()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')
  win.innerWidth = 1280
  mobileMaxPx = DEFAULT_MOBILE_VIEWPORT_MAX_PX
  win.emitResize()
  await nextTurn()

  // 移除顶部 nav（面板数为 0）：只剩 regionArea，仍保持统一滚动且释放旧 nav 监听。
  nav.remove()
  notify?.([{ type: 'childList', target: scrollport, addedNodes: [], removedNodes: [nav] }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')
  assert.equal(nav.listenerCount('wheel'), 0)

  // S1：已存在的兄弟节点通过属性变化成为第二个候选 scrollport -> 立即降级；移除属性后立即恢复。
  const sibling = new FakeElement('div')
  dom.body.appendChild(sibling)
  sibling.setAttribute('data-sidebar-scrollport', '')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-scrollport', target: sibling }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)

  sibling.removeAttribute('data-sidebar-scrollport')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-scrollport', target: sibling }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')

  // S1：第二个带 data-sidebar-scrollport 的侧栏起初处于折叠态，展开后自动降级，重新折叠后自动恢复。
  const secondWrapper = new FakeElement('div')
  secondWrapper.setAttribute('data-sidebar-collapsed', 'true')
  const secondScrollport = new FakeElement('div')
  secondScrollport.setAttribute('data-sidebar-scrollport', '')
  secondWrapper.appendChild(secondScrollport)
  dom.body.appendChild(secondWrapper)
  notify?.([{ type: 'childList', target: dom.body, addedNodes: [secondWrapper], removedNodes: [] }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')

  secondWrapper.removeAttribute('data-sidebar-collapsed')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-collapsed', target: secondWrapper }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)

  secondWrapper.setAttribute('data-sidebar-collapsed', 'true')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-collapsed', target: secondWrapper }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')
  secondWrapper.remove()

  // S1：header / listArea 原地移除再恢复结构标记。
  header.removeAttribute('data-sidebar-workspace-header')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-workspace-header', target: header }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)

  header.setAttribute('data-sidebar-workspace-header', '')
  notify?.([{ type: 'attributes', attributeName: 'data-sidebar-workspace-header', target: header }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')

  // S1：listArea 被移到其他父节点不再与 header 同父 -> 降级。
  const otherWrapper = new FakeElement('div')
  workspaceRoot.appendChild(otherWrapper)
  otherWrapper.appendChild(listArea)
  notify?.([{ type: 'childList', target: workspaceRoot, addedNodes: [otherWrapper], removedNodes: [listArea] }] as never, {} as MutationObserver)
  await nextTurn()
  assert.equal(scrollport.hasAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), false)

  controller.dispose()
})

test('重叠控制器接管同一 Document 且外部删除 style 时能自动恢复（S5）', async () => {
  const { dom, win, scrollport, nav, regionArea } = createHostSidebarDom()
  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(callback: MutationCallback) { notify = callback }
    observe() {}
    disconnect() {}
  }

  const first = startWorkspaceSidebarUnifiedScrollDom({ document: dom as never, window: win })
  assert.equal(nav.listenerCount('wheel'), 1)
  assert.equal(regionArea.listenerCount('wheel'), 1)

  // 第二个控制器在同一 Document 启动：自动释放第一个，保留唯一 style 与唯一监听器。
  const second = startWorkspaceSidebarUnifiedScrollDom({
    document: dom as never,
    window: win,
    MutationObserver: SpyObserver as never,
  })
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')
  assert.equal(nav.listenerCount('wheel'), 1)
  assert.equal(regionArea.listenerCount('wheel'), 1)

  // 再次 dispose 第一个控制器不会误删第二个控制器的 style 或监听器。
  first.dispose()
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')
  assert.ok(dom.getElementById(SIDEBAR_UNIFIED_SCROLL_STYLE_ID) !== null)
  assert.equal(nav.listenerCount('wheel'), 1)
  assert.equal(regionArea.listenerCount('wheel'), 1)

  // 外部意外移除 style：观察器立刻感知并补回，避免失去样式但仍阻断滚轮。
  const styleNode = dom.getElementById(SIDEBAR_UNIFIED_SCROLL_STYLE_ID)!
  styleNode.remove()
  notify?.([{ type: 'childList', target: dom.head, addedNodes: [], removedNodes: [styleNode] }] as never, {} as MutationObserver)
  await nextTurn()
  assert.ok(dom.getElementById(SIDEBAR_UNIFIED_SCROLL_STYLE_ID) !== null)
  assert.equal(scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE), 'unified')

  second.dispose()
  assert.equal(dom.getElementById(SIDEBAR_UNIFIED_SCROLL_STYLE_ID), null)
  assert.equal(nav.listenerCount('wheel'), 0)
  assert.equal(regionArea.listenerCount('wheel'), 0)
})

test('观察器在流式输出、已挂载列表变更与移动端未挂载状态下均不触发多余文档/元素查询（S4）', async () => {
  const { dom, win, listArea, tree } = createHostSidebarDom()
  const conversation = new FakeElement('div')
  conversation.setAttribute('data-conversation-session', 's-1')
  const rightbar = new FakeElement('div')
  rightbar.setAttribute('data-sidebar-right-panel', '')
  const unrelatedContainer = new FakeElement('div')
  dom.body.appendChild(conversation)
  dom.body.appendChild(rightbar)
  dom.body.appendChild(unrelatedContainer)

  let docScrollportQueries = 0
  let elementSubtreeQueries = 0
  const origQueryAll = dom.querySelectorAll.bind(dom)
  dom.querySelectorAll = (selector: string) => {
    if (selector === '[data-sidebar-scrollport]') docScrollportQueries += 1
    return origQueryAll(selector)
  }
  const origElemQuery = FakeElement.prototype.querySelector
  FakeElement.prototype.querySelector = function patchedQuery(selector: string) {
    elementSubtreeQueries += 1
    return origElemQuery.call(this, selector)
  }

  let notify: MutationCallback | undefined
  class SpyObserver {
    constructor(callback: MutationCallback) { notify = callback }
    observe() {}
    disconnect() {}
  }

  try {
    const controller = startWorkspaceSidebarUnifiedScrollDom({
      document: dom as never,
      window: win,
      MutationObserver: SpyObserver as never,
    })
    assert.equal(docScrollportQueries, 1)
    const afterInitElemQueries = elementSubtreeQueries

    const chunk = new FakeElement('p')
    conversation.appendChild(chunk)
    const fileNode = new FakeElement('div')
    rightbar.appendChild(fileNode)
    const newRow = new FakeElement('div')
    newRow.setAttribute('role', 'treeitem')
    tree.appendChild(newRow)
    const tooltip = new FakeElement('div')
    tooltip.setAttribute('role', 'tooltip')
    dom.body.appendChild(tooltip)

    notify?.([
      { type: 'childList', target: conversation, addedNodes: [chunk], removedNodes: [] },
      { type: 'childList', target: rightbar, addedNodes: [fileNode], removedNodes: [] },
      { type: 'childList', target: tree, addedNodes: [newRow], removedNodes: [] },
      { type: 'childList', target: listArea, addedNodes: [new FakeElement('span')], removedNodes: [] },
      { type: 'childList', target: dom.body, addedNodes: [tooltip], removedNodes: [] },
    ] as never, {} as MutationObserver)
    await nextTurn()
    assert.equal(docScrollportQueries, 1)
    assert.equal(elementSubtreeQueries, afterInitElemQueries)

    // 切入移动端未挂载状态：大量无关节点增减与属性变化不应执行任何元素级子树查询。
    win.innerWidth = 640
    win.emitResize()
    await nextTurn()
    const mobileDocQueries = docScrollportQueries
    const mobileElemQueries = elementSubtreeQueries
    const mobileNode = new FakeElement('div')
    unrelatedContainer.appendChild(mobileNode)
    notify?.([
      { type: 'childList', target: unrelatedContainer, addedNodes: [mobileNode], removedNodes: [] },
      { type: 'attributes', attributeName: 'data-sidebar-collapsed', target: unrelatedContainer },
    ] as never, {} as MutationObserver)
    await nextTurn()
    assert.equal(docScrollportQueries, mobileDocQueries)
    assert.equal(elementSubtreeQueries, mobileElemQueries)

    controller.dispose()
  } finally {
    FakeElement.prototype.querySelector = origElemQuery
  }
})

test('unifySidebarScroll 默认关闭、复用共享移动端断点，且 Host schema 与设置 RPC 白名单均放行', async () => {
  assert.equal(DEFAULT_UNIFIED_SCROLL_MOBILE_MAX_WIDTH_PX, DEFAULT_MOBILE_VIEWPORT_MAX_PX)
  assert.equal(DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.unifySidebarScroll, false)
  assert.equal(DEFAULT_CODINGNS_SETTINGS.workspaceSessionEnhancement.unifySidebarScroll, false)
  const parsedDefault = CodingNsSettingsSchema({})
  assert.equal(parsedDefault.workspaceSessionEnhancement.unifySidebarScroll, false)
  const parsedEnabled = CodingNsSettingsSchema({ workspaceSessionEnhancement: { unifySidebarScroll: true } })
  assert.equal(parsedEnabled.workspaceSessionEnhancement.unifySidebarScroll, true)

  // 验证 Host 设置 RPC 放行 ['workspaceSessionEnhancement', 'unifySidebarScroll'] 的读写。
  let saved = structuredClone(DEFAULT_CODINGNS_SETTINGS)
  let revision = 1
  const provider = {
    writable: true,
    describe: () => [{ ns: 'codingns', revision }],
    get: () => saved,
    mutate: async (
      _namespace: string,
      ops: readonly { op: string; path: readonly string[]; value?: unknown }[],
    ) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path[0] === 'workspaceSessionEnhancement' && op.path[1] === 'unifySidebarScroll') {
          saved = {
            ...saved,
            workspaceSessionEnhancement: {
              ...saved.workspaceSessionEnhancement,
              unifySidebarScroll: Boolean(op.value),
            },
          }
          revision += 1
        }
      }
    },
  }
  const handler = createCodingNsSettingsRpcHandler(provider as never)

  const enableRes = await handler('set', {
    ops: [{ op: 'set', path: ['workspaceSessionEnhancement', 'unifySidebarScroll'], value: true }],
    expectedRevision: 1,
  }) as { value: typeof saved; revision: number }
  assert.equal(enableRes.value.workspaceSessionEnhancement.unifySidebarScroll, true)
  assert.equal(enableRes.revision, 2)

  const disableRes = await handler('set', {
    ops: [{ op: 'set', path: ['workspaceSessionEnhancement', 'unifySidebarScroll'], value: false }],
    expectedRevision: 2,
  }) as { value: typeof saved; revision: number }
  assert.equal(disableRes.value.workspaceSessionEnhancement.unifySidebarScroll, false)
  assert.equal(disableRes.revision, 3)
})

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

interface HostSidebarOptions {
  readonly clampScrollByLayout?: boolean
  readonly nativeMaxOuterScroll?: number
  readonly unifiedMaxOuterScroll?: number
  readonly nativeMaxInnerScroll?: number
}

function createHostSidebarDom(options: HostSidebarOptions = {}) {
  const dom = new FakeDocument()
  const win = new FakeWindow(1280)
  const sidebarRoot = new FakeElement('div')
  const scrollRegion = new FakeElement('div')
  const scrollport = new FakeElement('div')
  scrollport.setAttribute('data-sidebar-scrollport', '')
  const nav = new FakeElement('nav')
  const regionArea = new FakeElement('div')
  const slotAnchor = new FakeElement('div')
  slotAnchor.setAttribute('data-slot', 'sidebar.workspaces')
  const workspaceRoot = new FakeElement('div')
  const header = new FakeElement('div')
  header.setAttribute('data-sidebar-workspace-header', '')
  const listArea = new FakeElement('div')
  listArea.setAttribute('data-sidebar-list-area', '')
  const tree = new FakeElement('div')
  tree.setAttribute('role', 'tree')
  const treeItem = new FakeElement('div')
  treeItem.setAttribute('role', 'treeitem')

  if (options.clampScrollByLayout) {
    const nativeOuterMax = options.nativeMaxOuterScroll ?? 140
    const unifiedOuterMax = options.unifiedMaxOuterScroll ?? 1400
    const nativeInnerMax = options.nativeMaxInnerScroll ?? 1200
    const clientHeight = 400
    scrollport.configureScroll(
      () => {
        const unified = scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE) === 'unified'
        return clientHeight + (unified ? unifiedOuterMax : nativeOuterMax)
      },
      () => clientHeight,
    )
    listArea.configureScroll(
      () => {
        const unified = scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE) === 'unified'
        return clientHeight + (unified ? 0 : nativeInnerMax)
      },
      () => clientHeight,
    )
  }

  tree.appendChild(treeItem)
  listArea.appendChild(tree)
  workspaceRoot.appendChild(header)
  workspaceRoot.appendChild(listArea)
  slotAnchor.appendChild(workspaceRoot)
  regionArea.appendChild(slotAnchor)
  scrollport.appendChild(nav)
  scrollport.appendChild(regionArea)
  scrollRegion.appendChild(scrollport)
  sidebarRoot.appendChild(scrollRegion)
  dom.body.appendChild(sidebarRoot)

  return { dom, win, sidebarRoot, scrollRegion, scrollport, nav, regionArea, slotAnchor, workspaceRoot, header, listArea, tree, treeItem }
}

interface WheelInit {
  deltaX?: number
  deltaY?: number
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  metaKey?: boolean
  defaultPrevented?: boolean
}

interface WheelTestEvent {
  readonly type: 'wheel'
  readonly target: FakeElement
  currentTarget: FakeElement | null
  readonly deltaX: number
  readonly deltaY: number
  readonly ctrlKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
  readonly metaKey: boolean
  readonly defaultPrevented: boolean
  preventDefault(): void
  stopPropagation(): void
}

function dispatchWheel(target: FakeElement, init: WheelInit): WheelTestEvent {
  let propagationStopped = false
  let defaultPrevented = init.defaultPrevented ?? false
  const event: WheelTestEvent = {
    type: 'wheel',
    target,
    currentTarget: null,
    deltaX: init.deltaX ?? 0,
    deltaY: init.deltaY ?? 0,
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    metaKey: init.metaKey ?? false,
    get defaultPrevented() { return defaultPrevented },
    preventDefault() { defaultPrevented = true },
    stopPropagation() { propagationStopped = true },
  }
  const path = ancestorChain(target)
  for (let i = path.length - 1; i >= 0 && !propagationStopped; i -= 1) {
    event.currentTarget = path[i]!
    path[i]!.invokeListeners('wheel', true, event)
  }
  for (let i = 0; i < path.length && !propagationStopped; i += 1) {
    event.currentTarget = path[i]!
    path[i]!.invokeListeners('wheel', false, event)
  }
  return event
}

function dispatchBubbleOrCapture(target: FakeElement, type: string) {
  const event = { type, target, currentTarget: null as FakeElement | null, stopPropagation() {} }
  const path = ancestorChain(target)
  for (let i = path.length - 1; i >= 0; i -= 1) {
    event.currentTarget = path[i]!
    path[i]!.invokeListeners(type, true, event)
  }
  for (let i = 0; i < path.length; i += 1) {
    event.currentTarget = path[i]!
    path[i]!.invokeListeners(type, false, event)
  }
}

function ancestorChain(node: FakeElement): FakeElement[] {
  const chain: FakeElement[] = []
  let cursor: FakeElement | null = node
  while (cursor !== null) {
    chain.push(cursor)
    cursor = cursor.parentElement
  }
  return chain
}

class FakeWindow {
  innerWidth: number
  private readonly resizeListeners = new Set<() => void>()
  constructor(innerWidth: number) { this.innerWidth = innerWidth }
  addEventListener(type: string, listener: () => void): void {
    if (type === 'resize') this.resizeListeners.add(listener)
  }
  removeEventListener(type: string, listener: () => void): void {
    if (type === 'resize') this.resizeListeners.delete(listener)
  }
  emitResize(): void {
    for (const listener of [...this.resizeListeners]) listener()
  }
}

interface StoredListener {
  readonly fn: (event: unknown) => void
  readonly capture: boolean
  readonly passive: boolean
}

class FakeElement {
  readonly nodeType = 1
  readonly tagName: string
  readonly children: FakeElement[] = []
  parentElement: FakeElement | null = null
  readonly attributes = new Map<string, string>()
  readonly dataset: Record<string, string | undefined> = {}
  id = ''
  textContent = ''
  clientWidth = 0
  private rawScrollTop = 0
  private scrollHeightReader: (() => number) | undefined
  private clientHeightReader: (() => number) | undefined
  private readonly listeners = new Map<string, StoredListener[]>()
  private readonly lastOptions = new Map<string, StoredListener>()

  constructor(tagName: string) { this.tagName = tagName.toUpperCase() }

  configureScroll(scrollHeightReader: () => number, clientHeightReader: () => number): void {
    this.scrollHeightReader = scrollHeightReader
    this.clientHeightReader = clientHeightReader
  }

  get scrollHeight(): number {
    return this.scrollHeightReader ? this.scrollHeightReader() : 0
  }

  get clientHeight(): number {
    return this.clientHeightReader ? this.clientHeightReader() : 0
  }

  get scrollTop(): number {
    if (this.scrollHeightReader && this.clientHeightReader) {
      const maxScroll = Math.max(0, this.scrollHeight - this.clientHeight)
      if (this.rawScrollTop > maxScroll) this.rawScrollTop = maxScroll
    }
    return this.rawScrollTop
  }

  set scrollTop(value: number) {
    const clamped = Math.max(0, value)
    if (this.scrollHeightReader && this.clientHeightReader) {
      const maxScroll = Math.max(0, this.scrollHeight - this.clientHeight)
      this.rawScrollTop = Math.min(clamped, maxScroll)
      return
    }
    this.rawScrollTop = clamped
  }

  get isConnected(): boolean {
    let cursor: FakeElement | null = this
    while (cursor !== null) {
      if (cursor.tagName === 'HTML') return true
      cursor = cursor.parentElement
    }
    return false
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) this.appendChild(node)
  }
  appendChild(child: FakeElement): FakeElement {
    child.remove()
    child.parentElement = this
    this.children.push(child)
    return child
  }
  insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
    child.remove()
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
  contains(node: FakeElement | null): boolean {
    if (node === null) return false
    return node === this || this.children.some((child) => child.contains(node))
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
    // 模拟浏览器在样式变化后自动钳制 scrollTop。
    void this.scrollTop
  }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
    void this.scrollTop
  }
  addEventListener(
    type: string,
    fn: (event: unknown) => void,
    options?: boolean | { capture?: boolean; passive?: boolean; signal?: AbortSignal },
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const passive = typeof options === 'object' && options !== null ? Boolean(options.passive) : false
    const list = this.listeners.get(type) ?? []
    // 模拟浏览器按 (type, fn, capture) 去重。
    if (list.some((existing) => existing.fn === fn && existing.capture === capture)) return
    const entry: StoredListener = { fn, capture, passive }
    list.push(entry)
    this.listeners.set(type, list)
    this.lastOptions.set(type, entry)
    if (typeof options === 'object' && options?.signal !== undefined) {
      const remove = () => {
        const current = this.listeners.get(type)
        if (current === undefined) return
        const idx = current.indexOf(entry)
        if (idx >= 0) current.splice(idx, 1)
      }
      if (options.signal.aborted) remove()
      else options.signal.addEventListener('abort', remove, { once: true })
    }
  }
  invokeListeners(type: string, capture: boolean, event: unknown): void {
    for (const entry of [...(this.listeners.get(type) ?? [])]) {
      if (entry.capture === capture) entry.fn(event)
    }
  }
  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0
  }
  lastAddOptions(type: string): StoredListener | undefined {
    return this.lastOptions.get(type)
  }
  matches(selector: string): boolean {
    return selector.split(',').some((part) => matchesSimpleSelector(this, part.trim()))
  }
  closest(selector: string): FakeElement | null {
    let cursor: FakeElement | null = this
    while (cursor !== null) {
      if (cursor.matches(selector)) return cursor
      cursor = cursor.parentElement
    }
    return null
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const visit = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }
}

function matchesSimpleSelector(node: FakeElement, selector: string): boolean {
  if (selector === '') return false
  if (selector.startsWith('.')) {
    return (node.getAttribute('class') ?? '').split(/\s+/u).includes(selector.slice(1))
  }
  const notAttr = /^\[([^=\]]+)\]:not\(\[([^=\]]+)="([^"]*)"\]\)$/u.exec(selector)
  if (notAttr !== null) {
    return node.hasAttribute(notAttr[1]!) && node.getAttribute(notAttr[2]!) !== notAttr[3]!
  }
  const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/u.exec(selector)
  if (attrEq !== null) {
    return node.getAttribute(attrEq[1]!) === attrEq[2]!
  }
  const attrOnly = /^\[([^=\]]+)\]$/u.exec(selector)
  if (attrOnly !== null) {
    return node.hasAttribute(attrOnly[1]!)
  }
  const tagAttr = /^([a-z]+)\[([^=\]]+)="([^"]*)"\]$/iu.exec(selector)
  if (tagAttr !== null) {
    return node.tagName === tagAttr[1]!.toUpperCase() && node.getAttribute(tagAttr[2]!) === tagAttr[3]!
  }
  if (/^[a-z]+$/iu.test(selector)) {
    return node.tagName === selector.toUpperCase()
  }
  return false
}

class FakeDocument {
  readonly documentElement = new FakeElement('html')
  readonly head = new FakeElement('head')
  readonly body = new FakeElement('body')
  constructor() {
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }
  createElement(tagName: string): FakeElement { return new FakeElement(tagName) }
  getElementById(id: string): FakeElement | null {
    const visit = (node: FakeElement): FakeElement | null => {
      if (node.id === id) return node
      for (const child of node.children) {
        const hit = visit(child)
        if (hit !== null) return hit
      }
      return null
    }
    return visit(this.documentElement)
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector)
  }
}
