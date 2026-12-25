import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import ts from 'typescript'
import { headlessBrowser } from './headless-browser-driver.js'

/**
 * 真实浏览器回归测试：还原 DSH 0.3.0-rc.5 侧栏 CSS 与 scroll-handoff 结构，
 * 验证单滚动容器布局、交界 10px 逐像素命中与真实 mouseWheel、吸顶标题、搜索 100cqh、
 * 内部可滚动 textarea、React 局部重建不丢失 scrollTop 以及首行拖拽指示线层级。
 *
 * 未设置 QUICK_APPS_BROWSER_BIN 时由 headlessBrowser 自动跳过。
 */
async function unifiedModuleDataUrl(cacheBuster = ''): Promise<string> {
  const source = await readFile(
    new URL('../src/client/workspace-sidebar-unified-scroll-dom.ts', import.meta.url),
    'utf8',
  )
  // 内联共享常量，避免浏览器 data: URL 模块解析相对路径。
  const inlined = source.replace(
    /import\s*\{\s*DEFAULT_MOBILE_VIEWPORT_MAX_PX\s*\}\s*from\s*['"][^'"]+['"]/u,
    'const DEFAULT_MOBILE_VIEWPORT_MAX_PX = 1024',
  ) + (cacheBuster ? `\n// ${cacheBuster}` : '')
  const transpiled = ts.transpileModule(inlined, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
  return JSON.stringify('data:text/javascript;base64,' + Buffer.from(transpiled, 'utf8').toString('base64'))
}

async function mountDesktopSidebar(t: TestContext) {
  const browser = await headlessBrowser(t)
  if (!browser) return undefined
  const { command, evaluate } = browser
  await command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false,
  })
  const moduleUrl = await unifiedModuleDataUrl()
  await evaluate(`(async () => {
    document.head.innerHTML = \`<style>
      body {
        margin: 0;
        --dsw-specific-sidebar-fill: #f9fafb;
        --dsh-sidebar-inline-padding: 8px;
        --dsh-sidebar-row-padding: 12px;
        --dsh-sidebar-paint-inset: 3px;
        --dsh-scrollbar-width: 5px;
        --dsh-scrollbar-thumb: rgba(0, 0, 0, 0.25);
        --dsh-scrollbar-thumb-hover: rgba(0, 0, 0, 0.45);
      }
      ::-webkit-scrollbar { width: var(--dsh-scrollbar-width); height: var(--dsh-scrollbar-width); }
      ::-webkit-scrollbar-thumb { background: var(--dsh-scrollbar-thumb); border-radius: 999px; }
      .sidebar-root {
        display: flex;
        flex-direction: column;
        width: 260px;
        height: 520px;
        padding: 6px var(--dsh-sidebar-inline-padding);
        box-sizing: border-box;
        background: var(--dsw-specific-sidebar-fill);
      }
      .scroll-region {
        position: relative;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        container-type: size;
      }
      .scroll-area {
        flex: 1;
        min-height: 0;
        display: grid;
        grid-template-columns: 4px minmax(0, 1fr) calc(var(--dsh-sidebar-inline-padding) - 2px);
        grid-template-rows: 8px max-content 2px max-content;
        align-content: start;
        margin-left: -4px;
        margin-right: calc(2px - var(--dsh-sidebar-inline-padding));
        overflow-x: hidden;
        overflow-y: auto;
        container-type: scroll-state;
        scrollbar-width: none;
      }
      .scroll-area::-webkit-scrollbar { display: none; }
      .scroll-area::before, .scroll-area::after { content: ''; grid-column: 2; pointer-events: none; }
      .scroll-area::before { grid-row: 1; }
      .scroll-area::after { grid-row: 3; }
      .panel-list {
        grid-column: 2;
        grid-row: 2;
        display: flex;
        flex-direction: column;
        gap: 2px;
        margin-bottom: 8px;
      }
      .panel-btn { height: 32px; border: 0; background: transparent; text-align: left; }
      .region-area {
        grid-column: 2;
        grid-row: 4;
        min-height: 0;
        min-width: 0;
        display: flex;
        flex-direction: column;
      }
      .ws-root {
        position: relative;
        flex: none;
        max-height: 100cqh;
        min-height: 0;
        display: flex;
        flex-direction: column;
      }
      .ws-header {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        height: 36px;
        margin-right: -4px;
        padding: 0 1px 0 12px;
        box-sizing: border-box;
      }
      .ws-list-area {
        flex: 1;
        min-height: 0;
        display: block;
        margin-left: -4px;
        margin-right: calc(2px - var(--dsh-sidebar-inline-padding));
        padding-left: 4px;
        padding-right: calc(var(--dsh-sidebar-inline-padding) - var(--dsh-scrollbar-width) - 2px);
        overflow-x: hidden;
        overflow-y: auto;
        scrollbar-gutter: stable;
      }
      @container scroll-state(scrollable: bottom) {
        .ws-list-area { overflow-y: hidden; }
      }
      .tree-body { position: relative; }
      .top-drop-indicator {
        position: absolute;
        z-index: 1;
        left: 0;
        right: 0;
        top: -8px;
        height: 12px;
        background:
          linear-gradient(55deg, transparent calc(50% - 1px), #3b82f6 calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 0 / 5px 7px no-repeat,
          linear-gradient(125deg, transparent calc(50% - 1px), #3b82f6 calc(50% - 1px) calc(50% + 1px), transparent calc(50% + 1px)) 0 5px / 5px 7px no-repeat,
          linear-gradient(#3b82f6 0 0) 4px 5px / calc(100% - 4px) 2px no-repeat;
        pointer-events: none;
      }
      .ws-row { height: 34px; box-sizing: border-box; padding: 6px 8px; }
      .inner-textarea { width: 100%; height: 60px; overflow-y: auto; box-sizing: border-box; }
    </style>\`

    const rowsHtml = Array.from({ length: 40 }, (_, i) =>
      '<div class="ws-row" role="treeitem" data-row-key="session:s-' + i + '">Session ' + i + '</div>',
    ).join('')
    document.body.innerHTML = \`
      <div id="sidebar" class="sidebar-root">
        <div id="scrollRegion" class="scroll-region">
          <div id="scrollport" class="scroll-area" data-sidebar-scrollport="">
            <nav id="nav" class="panel-list">
              <button class="panel-btn" id="p1">插件</button>
              <button class="panel-btn" id="p2">Magpie</button>
              <button class="panel-btn" id="p3">自动化任务</button>
              <button class="panel-btn" id="p4">更多</button>
            </nav>
            <div id="regionArea" class="region-area">
              <div id="slotAnchor" data-slot="sidebar.workspaces" style="display:contents">
                <div id="wsRoot" class="ws-root">
                  <div id="wsHeader" class="ws-header" data-sidebar-workspace-header="">
                    <span>工作区</span>
                    <input id="searchInput" type="text" tabindex="-1" style="width:40px" />
                    <button id="addBtn" type="button" style="width:28px;height:28px">+</button>
                  </div>
                  <div id="listArea" class="ws-list-area" data-sidebar-list-area="">
                    <div id="treeBody" class="tree-body">
                      <div id="topDrop" class="top-drop-indicator"></div>
                      <div id="tree" role="tree">
                        <textarea id="innerTextarea" class="inner-textarea">\${Array.from({ length: 12 }, (_, i) => 'line ' + i).join('\\n')}</textarea>
                        \${rowsHtml}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    \`

    // 安装忠实还原 DSH scroll-handoff.ts 的冒泡非被动 wheel 监听器。
    window.handoffCalls = 0
    window.handoffPrevented = 0
    const scrollport = document.getElementById('scrollport')
    const scrollClamped = (el, d) => { const b = el.scrollTop; el.scrollTop = b + d; return el.scrollTop - b }
    scrollport.addEventListener('wheel', (event) => {
      window.handoffCalls += 1
      const scroller = document.getElementById('listArea')
      if (!scroller || event.defaultPrevented) return
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.deltaY === 0) return
      const atEnd = scrollport.scrollHeight - scrollport.clientHeight - scrollport.scrollTop < 1
      const native = atEnd && scroller.contains(event.target)
      if (native && (event.deltaY > 0 || scroller.scrollTop + event.deltaY >= 0)) return
      event.preventDefault()
      window.handoffPrevented += 1
      if (event.deltaY > 0) {
        const rest = event.deltaY - scrollClamped(scrollport, event.deltaY)
        if (rest > 0) scrollClamped(scroller, rest)
      } else {
        const rest = event.deltaY - scrollClamped(scroller, event.deltaY)
        if (rest < 0) scrollClamped(scrollport, rest)
      }
    }, { passive: false })

    // 同时安装与 DSH scroll-handoff.ts 一致的捕获阶段 dragover 边缘自动滚动逻辑。
    let dragState = null
    let dragFrame = null
    let dragLast = 0
    const dragVelocity = (y) => {
      const scroller = document.getElementById('listArea')
      const outer = scrollport.getBoundingClientRect()
      const inner = scroller ? scroller.getBoundingClientRect() : outer
      const top = Math.max(outer.top, inner.top)
      const bottom = Math.min(outer.bottom, inner.bottom)
      const band = Math.min(48, (bottom - top) / 2)
      if (band <= 0) return 0
      const speed = (depth) => Math.min(1, depth / band)
      if (y < top + band) return -speed(top + band - y)
      if (y > bottom - band) return speed(y - (bottom - band))
      return 0
    }
    const dragStep = (now) => {
      dragFrame = null
      if (!dragState || now - dragState.at > 600) { dragState = null; return }
      const v = dragVelocity(dragState.y)
      if (v === 0) return
      const scroller = document.getElementById('listArea')
      const delta = v * Math.min(Math.max(now - dragLast, 0), 50)
      if (delta > 0) {
        const rest = delta - scrollClamped(scrollport, delta)
        if (rest > 0 && scroller) scrollClamped(scroller, rest)
      } else {
        const rest = scroller ? delta - scrollClamped(scroller, delta) : delta
        if (rest < 0) scrollClamped(scrollport, rest)
      }
      dragLast = now
      dragFrame = requestAnimationFrame(dragStep)
    }
    scrollport.addEventListener('dragover', (event) => {
      dragState = { y: event.clientY, at: performance.now() }
      if (dragFrame !== null || dragVelocity(event.clientY) === 0) return
      dragLast = dragState.at
      dragFrame = requestAnimationFrame(dragStep)
    }, true)
    scrollport.addEventListener('dragend', () => {
      dragState = null
      if (dragFrame !== null) { cancelAnimationFrame(dragFrame); dragFrame = null }
    }, true)

    const mod = await import(${moduleUrl})
    window.unifiedMod = mod
    window.ctrl = mod.startWorkspaceSidebarUnifiedScrollDom()
  })()`)
  return browser
}

test('真实 Chromium 验证单滚动布局、交界 10px 命中与真实滚轮、吸顶、搜索 100cqh、局部重建、拖拽线与还原', async t => {
  const browser = await mountDesktopSidebar(t)
  if (!browser) return
  const { command, evaluate } = browser

  // 1. 计算样式与单滚动范围。
  const layout = await evaluate(`(() => {
    const sp = document.getElementById('scrollport')
    const la = document.getElementById('listArea')
    const csSp = getComputedStyle(sp)
    const csLa = getComputedStyle(la)
    const addRect = document.getElementById('addBtn').getBoundingClientRect()
    const spRect = sp.getBoundingClientRect()
    return {
      spOverflowY: csSp.overflowY,
      spContainerType: csSp.containerType,
      laOverflowX: csLa.overflowX,
      laOverflowY: csLa.overflowY,
      spCanScroll: sp.scrollHeight > sp.clientHeight + 200,
      laCannotScroll: la.scrollHeight <= la.clientHeight + 1,
      addButtonInsideScrollport: addRect.right <= spRect.right - 5,
    }
  })()`)
  assert.equal(layout.spOverflowY, 'auto')
  assert.equal(layout.spContainerType, 'normal')
  assert.equal(layout.laOverflowX, 'clip')
  assert.equal(layout.laOverflowY, 'visible')
  assert.equal(layout.spCanScroll, true)
  assert.equal(layout.laCannotScroll, true)
  assert.equal(layout.addButtonInsideScrollport, true, '标题栏最右按钮不得被滚动条裁切')

  // 2. 逐像素扫描导航末行（p4）至工作区标题（wsHeader）之间（含 10px 交界空白）及顶部 8px：
  //    所有点都必须命中 nav 或 regionArea，绝不落到裸 scrollport。
  const boundarySweep = await evaluate(`(() => {
    const sp = document.getElementById('scrollport')
    const nav = document.getElementById('nav')
    const region = document.getElementById('regionArea')
    const p4 = document.getElementById('p4').getBoundingClientRect()
    const header = document.getElementById('wsHeader').getBoundingClientRect()
    const spRect = sp.getBoundingClientRect()
    const badPoints = []
    for (let y = Math.ceil(spRect.top + 1); y < Math.floor(header.bottom); y += 1) {
      for (const x of [spRect.left + 2, spRect.left + 80, spRect.right - 10]) {
        const hit = document.elementFromPoint(x, y)
        if (!hit || (!nav.contains(hit) && !region.contains(hit))) {
          badPoints.push({ x, y, id: hit?.id ?? hit?.tagName ?? null })
        }
      }
    }
    return {
      gapPx: Math.round(header.top - p4.bottom),
      boundaryMidX: Math.round(spRect.left + 80),
      boundaryMidY: Math.round((p4.bottom + header.top) / 2),
      badPoints,
    }
  })()`)
  assert.equal(boundarySweep.gapPx, 10, '应完整保留原生 8px + 2px = 10px 视觉间距')
  assert.deepEqual(boundarySweep.badPoints, [], '交界空白与四周命中不得落到裸 scrollport')

  // 3. 在 10px 交界正中发送真实 Chromium mouseWheel 事件：
  //    必须由浏览器原生滚动外层 scrollport，且 DSH scroll-handoff 零触发。
  await command('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: boundarySweep.boundaryMidX,
    y: boundarySweep.boundaryMidY,
    deltaX: 0,
    deltaY: 220,
  })
  await delay(250)
  const afterBoundaryWheel = await evaluate(`(() => ({
    handoffCalls: window.handoffCalls,
    handoffPrevented: window.handoffPrevented,
    scrollTop: document.getElementById('scrollport').scrollTop,
    headerTop: Math.round(document.getElementById('wsHeader').getBoundingClientRect().top),
    spTop: Math.round(document.getElementById('scrollport').getBoundingClientRect().top),
  }))()`)
  assert.equal(afterBoundaryWheel.handoffCalls, 0)
  assert.equal(afterBoundaryWheel.handoffPrevented, 0)
  assert.ok(afterBoundaryWheel.scrollTop > 100, `期望交界处真实滚轮滚动外层，实际 scrollTop=${afterBoundaryWheel.scrollTop}`)
  assert.equal(afterBoundaryWheel.headerTop, afterBoundaryWheel.spTop, '滚动后工作区标题必须吸顶对齐视口上缘')

  // 4. 在内部原生可滚动 textarea 上发送真实 mouseWheel：textarea 应原生滚动，handoff 不得取消。
  const taPos = await evaluate(`(() => {
    const sp = document.getElementById('scrollport')
    sp.scrollTop = 180
    const r = document.getElementById('innerTextarea').getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  await command('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: taPos.x,
    y: taPos.y,
    deltaX: 0,
    deltaY: 80,
  })
  await delay(250)
  const afterTextareaWheel = await evaluate(`(() => ({
    handoffCalls: window.handoffCalls,
    handoffPrevented: window.handoffPrevented,
    textareaScrollTop: document.getElementById('innerTextarea').scrollTop,
  }))()`)
  assert.equal(afterTextareaWheel.handoffCalls, 0)
  assert.equal(afterTextareaWheel.handoffPrevented, 0)
  assert.ok(afterTextareaWheel.textareaScrollTop > 0, '内部可滚动 textarea 必须能原生滚动')

  // 5. 首行拖拽插入指示线保留原生 pointer-events: none 与渐变绘制；验证其与 sticky 标题同为 z-index: 1 且位于 DOM 后续，
  //    再临时开启 pointer-events 做一次层叠命中验证，最后验证真实 dragover 捕获阶段上下边缘自动滚动。
  const dropTop = await evaluate(`(() => {
    const sp = document.getElementById('scrollport')
    sp.scrollTop = 0
    const header = document.getElementById('wsHeader')
    const dropEl = document.getElementById('topDrop')
    const csHeader = getComputedStyle(header)
    const csDrop = getComputedStyle(dropEl)
    const dropRect = dropEl.getBoundingClientRect()
    const x = Math.round(dropRect.left + 40)
    const y = Math.round(dropRect.top + 3)
    const nativeHit = document.elementFromPoint(x, y)?.id ?? null
    // 临时开启 pointer-events 仅用于验证 Chromium 绘制层叠顺序（topDrop 位于 sticky header 之上）。
    dropEl.style.pointerEvents = 'auto'
    const stackingHit = document.elementFromPoint(x, y)?.id ?? null
    dropEl.style.pointerEvents = ''
    return {
      headerZ: csHeader.zIndex,
      dropZ: csDrop.zIndex,
      dropPointerEvents: csDrop.pointerEvents,
      dropFollowsHeader: Boolean(header.compareDocumentPosition(dropEl) & Node.DOCUMENT_POSITION_FOLLOWING),
      nativeHit,
      stackingHit,
    }
  })()`)
  assert.equal(dropTop.headerZ, '1')
  assert.equal(dropTop.dropZ, '1')
  assert.equal(dropTop.dropPointerEvents, 'none')
  assert.equal(dropTop.dropFollowsHeader, true)
  assert.notEqual(dropTop.nativeHit, 'topDrop', '原生 pointer-events: none 不应拦截指针')
  assert.equal(dropTop.stackingHit, 'topDrop', '顶部拖拽指示线绘制层级必须位于 sticky 标题之上')

  const dragScroll = await evaluate(`(async () => {
    const sp = document.getElementById('scrollport')
    const r = sp.getBoundingClientRect()
    const row = document.querySelector('.ws-row')
    sp.scrollTop = 200
    row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.bottom - 6 }))
    await new Promise((resolve) => setTimeout(resolve, 140))
    const afterDown = sp.scrollTop
    row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 4 }))
    await new Promise((resolve) => setTimeout(resolve, 140))
    const afterUp = sp.scrollTop
    row.dispatchEvent(new DragEvent('dragend', { bubbles: true }))
    return { afterDown, afterUp }
  })()`)
  assert.ok(dragScroll.afterDown > 220, '拖拽靠近下边缘应自动向下滚动')
  assert.ok(dragScroll.afterUp < dragScroll.afterDown - 20, '拖拽靠近上边缘应自动向上滚动')

  // 6. 模拟 React 真正创建不含插件属性的新子树，依次替换 header / listArea / workspaceRoot / regionArea，
  //    每次等待两帧确认观察器完成 sync() 后，深层 scrollTop 完整保留且插件属性正确补回。
  const deepPreserved = await evaluate(`(async () => {
    const sp = document.getElementById('scrollport')
    const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const stripPluginAttrs = (root) => {
      for (const node of [root, ...root.querySelectorAll('*')]) {
        for (const attr of Array.from(node.attributes)) {
          if (attr.name.startsWith('data-codingns-')) node.removeAttribute(attr.name)
        }
      }
      return root
    }
    sp.scrollTop = 650
    const results = {}
    for (const id of ['wsHeader', 'listArea', 'wsRoot', 'regionArea']) {
      const oldNode = document.getElementById(id)
      const freshNode = stripPluginAttrs(oldNode.cloneNode(true))
      oldNode.replaceWith(freshNode)
      await waitFrames()
      results[id] = {
        scrollTop: sp.scrollTop,
        hasRootAttr: document.getElementById('wsRoot').hasAttribute('data-codingns-sidebar-workspace-root'),
        hasRegionAttr: document.getElementById('regionArea').hasAttribute('data-codingns-sidebar-region-area'),
      }
    }
    return results
  })()`)
  for (const id of ['wsHeader', 'listArea', 'wsRoot', 'regionArea'] as const) {
    assert.equal(deepPreserved[id].scrollTop, 650, `替换 ${id} 后深层 scrollTop 不得丢失`)
    assert.equal(deepPreserved[id].hasRootAttr, true)
    assert.equal(deepPreserved[id].hasRegionAttr, true)
  }

  // 6.5 第二个侧栏候选从折叠态切换为展开态时自动降级，再折叠回原状自动恢复（S1）。
  const secondCandidate = await evaluate(`(async () => {
    const sp = document.getElementById('scrollport')
    const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-sidebar-collapsed', 'true')
    const extra = document.createElement('div')
    extra.setAttribute('data-sidebar-scrollport', '')
    wrapper.appendChild(extra)
    document.body.appendChild(wrapper)
    await waitFrames()
    const whileCollapsed = sp.getAttribute('data-codingns-sidebar-scroll')
    wrapper.removeAttribute('data-sidebar-collapsed')
    await waitFrames()
    const whileExpanded = sp.getAttribute('data-codingns-sidebar-scroll')
    wrapper.setAttribute('data-sidebar-collapsed', 'true')
    await waitFrames()
    const afterRecollapse = sp.getAttribute('data-codingns-sidebar-scroll')
    wrapper.remove()
    await waitFrames()
    return { whileCollapsed, whileExpanded, afterRecollapse }
  })()`)
  assert.equal(secondCandidate.whileCollapsed, 'unified')
  assert.equal(secondCandidate.whileExpanded, null)
  assert.equal(secondCandidate.afterRecollapse, 'unified')

  // 6.6 两份独立 ES Module URL 在同一 Document 重叠启动时，不发生样式争抢或 MutationObserver 循环（M1）。
  const moduleUrlB = await unifiedModuleDataUrl('second-instance')
  const crossModule = await evaluate(`(async () => {
    let callbacks = 0
    const OrigMO = window.MutationObserver
    window.MutationObserver = class CountingMO extends OrigMO {
      constructor(cb) {
        super((records, obs) => {
          callbacks += 1
          if (callbacks > 20) { obs.disconnect(); return }
          cb(records, obs)
        })
      }
    }
    try {
      const modB = await import(${moduleUrlB})
      const ctrlB = modB.startWorkspaceSidebarUnifiedScrollDom()
      await new Promise((r) => setTimeout(r, 80))
      const callbacksAfterStart = callbacks
      window.ctrl.dispose()
      await new Promise((r) => setTimeout(r, 40))
      const stillUnified = document.getElementById('scrollport').getAttribute('data-codingns-sidebar-scroll')
      const stylePresent = document.getElementById('codingns4dsh-sidebar-unified-scroll-style') !== null
      window.ctrl = ctrlB
      return { callbacksAfterStart, stillUnified, stylePresent }
    } finally {
      window.MutationObserver = OrigMO
    }
  })()`)
  assert.ok(crossModule.callbacksAfterStart <= 6, `跨模块接管观察器应迅速收敛，实际回调次数=${crossModule.callbacksAfterStart}`)
  assert.equal(crossModule.stillUnified, 'unified')
  assert.equal(crossModule.stylePresent, true)

  // 7. 搜索展开（input[tabindex="0"]）且清空结果列表时，workspaceRoot 仍保持 min-height: 100cqh。
  const searchHeight = await evaluate(`(() => {
    document.getElementById('tree').innerHTML = ''
    document.getElementById('searchInput').setAttribute('tabindex', '0')
    return {
      wsHeight: Math.round(document.getElementById('wsRoot').getBoundingClientRect().height),
      regionHeight: Math.round(document.getElementById('scrollRegion').getBoundingClientRect().height),
    }
  })()`)
  assert.ok(searchHeight.wsHeight >= searchHeight.regionHeight, '搜索展开空结果时工作区高度不得塌陷')

  // 8. dispose() 恢复双层原生布局并拆分迁移滚动位置。
  const afterDispose = await evaluate(`(() => {
    const sp = document.getElementById('scrollport')
    const tree = document.getElementById('tree')
    tree.innerHTML = Array.from({ length: 40 }, (_, i) => '<div class="ws-row">Session ' + i + '</div>').join('')
    document.getElementById('searchInput').setAttribute('tabindex', '-1')
    sp.scrollTop = 420
    window.ctrl.dispose()
    const la = document.getElementById('listArea')
    return {
      spAttr: sp.getAttribute('data-codingns-sidebar-scroll'),
      spContainerType: getComputedStyle(sp).containerType,
      laOverflowY: getComputedStyle(la).overflowY,
      outerTop: sp.scrollTop,
      innerTop: la.scrollTop,
      total: Math.round(sp.scrollTop + la.scrollTop),
    }
  })()`)
  assert.equal(afterDispose.spAttr, null)
  assert.equal(afterDispose.spContainerType, 'scroll-state')
  assert.equal(afterDispose.laOverflowY, 'auto')
  assert.ok(afterDispose.outerTop > 0)
  assert.ok(afterDispose.innerTop > 0)
  assert.equal(afterDispose.total, 420)
})
