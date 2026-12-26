import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'
import { headlessBrowser } from './headless-browser-driver.js'
import {
  DESKTOP_REFRESH_BUTTON_ATTRIBUTE,
  DESKTOP_REFRESH_STYLE_ID,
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
  assert.equal(refresh.style.marginRight, '4px')
  assert.equal(dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
  refresh.dispatch('click')
  assert.equal(reloads, 1)
  // 重复扫描不会再造第二个按钮。
  controller.refresh()
  assert.equal(dom.querySelectorAll('button').length, 2)
  controller.dispose()
  assert.equal(dom.querySelectorAll('button').length, 1)
})

test('非 Windows 桌面在 logoRow 展开态同样把刷新按钮放在收起按钮左边', () => {
  const { dom, logoRow, toggle } = hostPage({ logoRow: true })
  const controller = startDesktopRefreshButton({ document: dom, isDesktop: () => true, reload() {} })
  assert.equal(logoRow.children.length, 2)
  assert.equal(logoRow.children[0].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE), true)
  assert.equal(logoRow.children[1], toggle)
  assert.equal(dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
  controller.dispose()
  assert.equal(logoRow.children.length, 1)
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

test('非 Windows 窄屏图标轨道保持零改动', () => {
  const railStrip = hostPage({ strip: true, collapsedRoot: true })
  const railStripController = startDesktopRefreshButton({ document: railStrip.dom, isDesktop: () => true, reload() {} })
  assert.equal(railStrip.strip.children.length, 1)
  railStripController.dispose()

  const railLogo = hostPage({ logoRow: true, collapsedRoot: true })
  const railLogoController = startDesktopRefreshButton({ document: railLogo.dom, isDesktop: () => true, reload() {} })
  assert.equal(railLogo.logoRow.children.length, 1)
  railLogoController.dispose()
})

test('Windows 标题栏展开态与收起态均显示刷新按钮并注入顶栏让位样式，卸载后清理干净', () => {
  const expanded = hostPage({ logoRow: true })
  expanded.dom.documentElement.setAttribute('data-windows-titlebar', '')
  let reloads = 0
  const expandedController = startDesktopRefreshButton({
    document: expanded.dom,
    isDesktop: () => true,
    reload: () => { reloads += 1 },
  })
  assert.equal(expanded.logoRow.children.length, 2)
  assert.equal(expanded.logoRow.children[0], expanded.toggle)
  const refresh = expanded.logoRow.children[1]
  assert.equal(refresh.hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE), true)
  assert.equal(refresh.getAttribute('class'), 'hHd-Xa_iconButton')
  assert.equal(refresh.style.marginRight, '')
  const style = expanded.dom.getElementById(DESKTOP_REFRESH_STYLE_ID)
  assert.ok(style !== null)
  assert.match(style.textContent ?? '', /--dsh-windows-menu-start:\s*84px/)
  assert.match(style.textContent ?? '', /--dsh-windows-menu-start:\s*120px/)
  assert.match(style.textContent ?? '', /left:\s*48px/)
  assert.match(style.textContent ?? '', /left:\s*84px/)
  refresh.dispatch('click')
  assert.equal(reloads, 1)
  // 重复刷新不重复注入样式表
  expandedController.refresh()
  assert.equal(expanded.dom.head.children.filter((el) => el.tagName === 'STYLE').length, 1)
  expandedController.dispose()
  assert.equal(expanded.logoRow.children.length, 1)
  assert.equal(expanded.dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)

  // 收起态：Windows 标题栏把收起按钮固定在顶栏而非 56px 轨道，刷新按钮同样保留。
  const collapsed = hostPage({ logoRow: true, collapsedRoot: true })
  collapsed.dom.documentElement.setAttribute('data-windows-titlebar', '')
  const collapsedController = startDesktopRefreshButton({
    document: collapsed.dom,
    isDesktop: () => true,
    reload() {},
  })
  assert.equal(collapsed.logoRow.children.length, 2)
  assert.equal(collapsed.logoRow.children[0], collapsed.toggle)
  assert.equal(collapsed.logoRow.children[1].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE), true)
  assert.ok(collapsed.dom.getElementById(DESKTOP_REFRESH_STYLE_ID) !== null)
  collapsedController.dispose()
  assert.equal(collapsed.logoRow.children.length, 1)
  assert.equal(collapsed.dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
})

test('同文档重复启动接管唯一所有权：旧实例延迟释放不会影响新实例，最终卸载清理干净', () => {
  const { dom, logoRow } = hostPage({ logoRow: true })
  dom.documentElement.setAttribute('data-windows-titlebar', '')
  const observers: FakeObserver[] = []
  class Observer extends FakeObserver {
    constructor(callback: () => void) { super(callback); observers.push(this) }
  }
  let firstReloads = 0
  let secondReloads = 0
  const first = startDesktopRefreshButton({
    document: dom,
    isDesktop: () => true,
    MutationObserver: Observer,
    reload: () => { firstReloads += 1 },
  })
  const firstObserverCount = observers.length
  const second = startDesktopRefreshButton({
    document: dom,
    isDesktop: () => true,
    MutationObserver: Observer,
    reload: () => { secondReloads += 1 },
  })
  // 启动新实例时旧实例的观察者已全部断开，且页面只保留一个刷新按钮与一份样式表。
  for (let i = 0; i < firstObserverCount; i++) assert.equal(observers[i].disconnected, true)
  assert.equal(logoRow.children.length, 2)
  assert.equal(dom.head.children.filter((el) => el.tagName === 'STYLE').length, 1)

  // 旧实例延迟调用 refresh/dispose 不应移除或破坏新实例的按钮和样式。
  first.refresh()
  first.dispose()
  assert.equal(logoRow.children.length, 2)
  assert.ok(dom.getElementById(DESKTOP_REFRESH_STYLE_ID) !== null)
  logoRow.children[1].dispatch('click')
  assert.equal(firstReloads, 0)
  assert.equal(secondReloads, 1)

  second.dispose()
  assert.equal(logoRow.children.length, 1)
  assert.equal(dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
  for (const obs of observers) assert.equal(obs.disconnected, true)
})

test('Windows 标题栏样式表被外部移除后，head 观察者自动恢复样式表', async () => {
  const { dom } = hostPage({ logoRow: true })
  dom.documentElement.setAttribute('data-windows-titlebar', '')
  const headObservers: FakeObserver[] = []
  class Observer extends FakeObserver {
    override observe(target: unknown): void {
      if (target === dom.head) headObservers.push(this)
    }
  }
  const controller = startDesktopRefreshButton({
    document: dom,
    isDesktop: () => true,
    MutationObserver: Observer,
    reload() {},
  })
  assert.equal(headObservers.length, 1)
  const initialStyle = dom.getElementById(DESKTOP_REFRESH_STYLE_ID)
  assert.ok(initialStyle !== null)
  initialStyle.remove()
  assert.equal(dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
  headObservers[0].callback()
  await Promise.resolve()
  assert.ok(dom.getElementById(DESKTOP_REFRESH_STYLE_ID) !== null)
  controller.dispose()
  assert.equal(headObservers[0].disconnected, true)
  assert.equal(dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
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

test('流式变更跳过刷新按钮同步，工具栏、折叠态和标题栏切换后正确切换挂载形态', async t => {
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
    callback: MutationCallback
    constructor(callback: MutationCallback) { this.callback = callback }
    observe(target: unknown) { if (target === dom.body) notify = this.callback }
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
  assert.equal(dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
  await stream()
  toggle.remove()
  change(strip)
  await Promise.resolve()
  assert.equal(strip.children.length, 0)
  const replacement = button('hHd-Xa_iconButton hHd-Xa_toggle')
  strip.appendChild(replacement)
  change(strip, 'data-sidebar-collapsed')
  await Promise.resolve()
  assert.ok(strip.children[0].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE))
  // 切入 Windows 标题栏形态：刷新按钮移到收起按钮后并挂载顶栏样式表，流式变更仍走快路径。
  dom.documentElement.setAttribute('data-windows-titlebar', '')
  change(dom.documentElement, 'data-windows-titlebar')
  await Promise.resolve()
  assert.equal(strip.children.length, 2)
  assert.equal(strip.children[0], replacement)
  assert.ok(strip.children[1].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE))
  assert.ok(dom.getElementById(DESKTOP_REFRESH_STYLE_ID) !== null)
  await stream()
  // 退出 Windows 标题栏形态：恢复到收起按钮左侧并卸载样式表。
  dom.documentElement.attributes.delete('data-windows-titlebar')
  change(dom.documentElement, 'data-windows-titlebar')
  await Promise.resolve()
  assert.equal(strip.children.length, 2)
  assert.ok(strip.children[0].hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE))
  assert.equal(strip.children[1], replacement)
  assert.equal(dom.getElementById(DESKTOP_REFRESH_STYLE_ID), null)
})

test('刷新按钮是“工作区会话增强”的子选项，默认开启，不再是独立模块', () => {
  assert.equal(DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showDesktopRefreshButton, true)
  assert.equal(CLIENT_FEATURES.some(({ descriptor }) => descriptor.name === 'desktopRefresh'), false)
  assert.equal(
    DEFAULT_CODINGNS_SETTINGS.workspaceSessionEnhancement.showDesktopRefreshButton,
    true,
  )
})

test('真实浏览器：Windows 标题栏几何位置、无权限收起态、样式自愈与跨模块热重载接管', async t => {
  const browser = await headlessBrowser(t)
  if (!browser) return
  const source = await readFile(new URL('../src/client/desktop-refresh-button.ts', import.meta.url), 'utf8')
  const buildModuleUrl = (tag: string): string => {
    const inlined = source.replace(
      /import\s*\{[^}]+\}\s*from\s*['"]\.\/locale\.js['"]/u,
      'type CodingNsLocale = "zh" | "en"; const resolveCodingNsTranslator = () => () => "刷新页面"',
    ) + `\n// ${tag}`
    const transpiled = ts.transpileModule(inlined, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
    return JSON.stringify('data:text/javascript;base64,' + Buffer.from(transpiled, 'utf8').toString('base64'))
  }
  const moduleUrl1 = buildModuleUrl('v1')
  const moduleUrl2 = buildModuleUrl('v2-hot-reload')
  const result = await browser.evaluate(`(async () => {
    const mod1 = await import(${moduleUrl1});
    const mod2 = await import(${moduleUrl2});
    document.documentElement.setAttribute('data-windows-titlebar', '');
    document.documentElement.style.setProperty('--dsh-windows-titlebar-height', '40px');
    document.head.innerHTML = \`<style>
      :root {
        --dsw-radius-sm: 6px;
        --dsw-radius-md: 12px;
        --dsw-alias-label-secondary: rgb(100, 110, 120);
        --dsw-alias-label-primary: rgb(10, 20, 30);
      }
      body { margin: 0; }
      .wtg9ga_iconButton {
        position: relative; display: inline-flex; align-items: center; justify-content: center;
        width: 28px; height: 28px; padding: 0; border: none; border-radius: var(--dsw-radius-sm);
        color: var(--dsw-alias-label-secondary);
      }
      .wtg9ga_collapsed .wtg9ga_iconButton {
        width: 36px; height: 36px; border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-primary);
      }
      [data-windows-titlebar] .wtg9ga_root .wtg9ga_logoRow { height: 40px; margin: 0; padding: 0; overflow: hidden; display: flex; }
      [data-windows-titlebar] .wtg9ga_root.wtg9ga_collapsed .wtg9ga_logoRow { height: 0; }
      [data-windows-titlebar] .wtg9ga_toggle {
        position: fixed; top: calc((var(--dsh-windows-titlebar-height) - 28px) / 2); left: 12px; z-index: 30;
      }
      html[data-windows-titlebar]:has([data-sidebar-collapsed='true']) { --dsh-windows-menu-start: 84px; }
      [data-windows-titlebar] .wtg9ga_collapsed .wtg9ga_newSession {
        position: fixed; top: calc((var(--dsh-windows-titlebar-height) - 28px) / 2); left: 48px; width: 28px; height: 28px; z-index: 30;
      }
      [data-windows-titlebar] .wtg9ga_collapsed .wtg9ga_toggle { width: 28px; height: 28px; border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-secondary); }
      .sidebarCol { width: 240px; overflow: hidden; }
      .frame[data-sidebar-collapsed='true'] .sidebarCol { width: 0; }
    </style>\`;
    document.body.innerHTML = \`
      <div class="frame" id="frame">
        <div class="sidebarCol">
          <div class="wtg9ga_root" id="root">
            <div class="wtg9ga_logoRow">
              <button type="button" class="wtg9ga_iconButton wtg9ga_toggle" id="toggle">T</button>
            </div>
            <button type="button" class="wtg9ga_newSession" id="newSession">N</button>
          </div>
        </div>
      </div>
    \`;
    const menuHost = document.createElement('div');
    const shadow = menuHost.attachShadow({ mode: 'open' });
    shadow.innerHTML = \`<style>:host { position: fixed; top: 0; left: var(--dsh-windows-menu-start, 48px); height: var(--dsh-windows-titlebar-height); display: flex; align-items: center; }</style><div id="bar">Menu</div>\`;
    document.body.appendChild(menuHost);

    const waitTick = () => new Promise(resolve => setTimeout(resolve, 20));
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };

    let afterCalls = 0;
    const origAfter = Element.prototype.after;
    Element.prototype.after = function(...args) { afterCalls += 1; return origAfter.apply(this, args); };

    let reloads1 = 0;
    let reloads2 = 0;
    const ctrl1 = mod1.startDesktopRefreshButton({ isDesktop: () => true, reload: () => { reloads1 += 1; } });
    // 跨模块热重载：连续启动第二个控制器，旧实例应被安全接管且不会出现互相移动循环。
    const ctrl2 = mod2.startDesktopRefreshButton({ isDesktop: () => true, reload: () => { reloads2 += 1; } });
    await waitTick();
    // 旧实例延迟 dispose 不应破坏新实例。
    ctrl1.dispose();
    await waitTick();
    const afterHotReloadMoves = afterCalls;

    const refresh = document.querySelector('button[data-codingns-desktop-refresh]');
    const toggle = document.getElementById('toggle');
    const frame = document.getElementById('frame');
    const root = document.getElementById('root');
    const newSession = document.getElementById('newSession');

    const refreshRect = rect(refresh);
    const pointerHitMatches = document.elementFromPoint(refreshRect.left + 14, refreshRect.top + 14) === refresh;
    refresh.focus();
    const focused = document.activeElement === refresh;
    const expanded = {
      toggle: rect(toggle),
      refresh: refreshRect,
      menuLeft: rect(menuHost).left,
      color: getComputedStyle(refresh).color,
      pointerHitMatches,
      focused,
    };

    // 收起态（有新建会话权限）：refresh 84px，菜单 120px。
    frame.setAttribute('data-sidebar-collapsed', 'true');
    root.classList.add('wtg9ga_collapsed');
    await Promise.resolve();
    const collapsedWithNewSession = {
      toggle: rect(toggle),
      newSession: rect(newSession),
      refresh: rect(refresh),
      menuLeft: rect(menuHost).left,
      color: getComputedStyle(refresh).color,
    };

    // 收起态无新建会话权限（canStartSession=false）：移除 newSession 后 refresh 回 48px，菜单回 84px。
    newSession.remove();
    await Promise.resolve();
    const collapsedWithoutNewSession = {
      toggle: rect(toggle),
      refresh: rect(refresh),
      menuLeft: rect(menuHost).left,
    };

    // 权限恢复：重新插入 newSession 后 refresh 回到 84px，菜单回到 120px。
    root.appendChild(newSession);
    await Promise.resolve();
    const collapsedRestoredNewSession = {
      refresh: rect(refresh),
      menuLeft: rect(menuHost).left,
    };

    // 外部静默删除样式表后自动恢复固定定位且不丢失按钮焦点，无需手动调用 refresh()。
    refresh.focus();
    document.getElementById('codingns-desktop-refresh-style')?.remove();
    await waitTick();
    const afterStyleRecovery = {
      stylePresent: document.getElementById('codingns-desktop-refresh-style') !== null,
      position: getComputedStyle(refresh).position,
      refreshLeft: rect(refresh).left,
      menuLeft: rect(menuHost).left,
      focused: document.activeElement === refresh,
    };

    refresh.click();
    ctrl2.dispose();
    const afterDisposeCollapsedMenuLeft = rect(menuHost).left;
    frame.removeAttribute('data-sidebar-collapsed');
    root.classList.remove('wtg9ga_collapsed');
    const afterDisposeExpandedMenuLeft = rect(menuHost).left;
    Element.prototype.after = origAfter;
    return {
      afterHotReloadMoves,
      expanded,
      collapsedWithNewSession,
      collapsedWithoutNewSession,
      collapsedRestoredNewSession,
      afterStyleRecovery,
      reloads1,
      reloads2,
      afterDisposeCollapsedMenuLeft,
      afterDisposeExpandedMenuLeft,
      remainingRefresh: document.querySelectorAll('button[data-codingns-desktop-refresh]').length,
      remainingStyle: document.getElementById('codingns-desktop-refresh-style') !== null,
    };
  })()`)
  assert.equal(result.afterHotReloadMoves, 2)
  assert.deepEqual(result.expanded.toggle, { left: 12, top: 6, width: 28, height: 28 })
  assert.deepEqual(result.expanded.refresh, { left: 48, top: 6, width: 28, height: 28 })
  assert.equal(result.expanded.menuLeft, 84)
  assert.equal(result.expanded.color, 'rgb(100, 110, 120)')
  assert.equal(result.expanded.pointerHitMatches, true)
  assert.equal(result.expanded.focused, true)
  assert.deepEqual(result.collapsedWithNewSession.toggle, { left: 12, top: 6, width: 28, height: 28 })
  assert.deepEqual(result.collapsedWithNewSession.newSession, { left: 48, top: 6, width: 28, height: 28 })
  assert.deepEqual(result.collapsedWithNewSession.refresh, { left: 84, top: 6, width: 28, height: 28 })
  assert.equal(result.collapsedWithNewSession.menuLeft, 120)
  assert.equal(result.collapsedWithNewSession.color, 'rgb(100, 110, 120)')
  assert.deepEqual(result.collapsedWithoutNewSession.toggle, { left: 12, top: 6, width: 28, height: 28 })
  assert.deepEqual(result.collapsedWithoutNewSession.refresh, { left: 48, top: 6, width: 28, height: 28 })
  assert.equal(result.collapsedWithoutNewSession.menuLeft, 84)
  assert.deepEqual(result.collapsedRestoredNewSession.refresh, { left: 84, top: 6, width: 28, height: 28 })
  assert.equal(result.collapsedRestoredNewSession.menuLeft, 120)
  assert.deepEqual(result.afterStyleRecovery, {
    stylePresent: true,
    position: 'fixed',
    refreshLeft: 84,
    menuLeft: 120,
    focused: true,
  })
  assert.equal(result.reloads1, 0)
  assert.equal(result.reloads2, 1)
  assert.equal(result.afterDisposeCollapsedMenuLeft, 84)
  assert.equal(result.afterDisposeExpandedMenuLeft, 48)
  assert.equal(result.remainingRefresh, 0)
  assert.equal(result.remainingStyle, false)
})

function hostPage(options: { strip?: boolean; logoRow?: boolean; seat?: boolean; collapsedRoot?: boolean }) {
  const dom = new FakeDocument()
  const toggle = button('hHd-Xa_iconButton hHd-Xa_toggle')
  const root = element('div', options.collapsedRoot === true ? 'hHd-Xa_root hHd-Xa_collapsed' : 'hHd-Xa_root')
  const strip = element('div', 'hHd-Xa_topStrip')
  const logoRow = element('div', 'hHd-Xa_logoRow')
  const seat = element('div', '')
  seat.setAttribute('data-shell-leading', '')
  if (options.strip === true) {
    strip.appendChild(toggle)
    root.appendChild(strip)
    dom.body.appendChild(root)
  }
  if (options.logoRow === true) {
    logoRow.appendChild(toggle)
    root.appendChild(logoRow)
    dom.body.appendChild(root)
  }
  if (options.seat === true) {
    seat.appendChild(toggle)
    dom.body.appendChild(seat)
  }
  return { dom, strip, logoRow, seat, toggle }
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
  textContent = ''
  listeners = new Map<string, Set<(event: unknown) => void>>()
  constructor(tagName: string) { this.tagName = tagName.toUpperCase() }
  get id(): string { return this.attributes.get('id') ?? '' }
  set id(value: string) { this.attributes.set('id', value) }
  get parentElement(): FakeElement | null { return this.parent }
  get previousElementSibling(): FakeElement | null {
    if (this.parent === null) return null
    return this.parent.children[this.parent.children.indexOf(this) - 1] ?? null
  }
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
  after(node: FakeElement): void {
    if (this.parent === null) return
    node.remove()
    const index = this.parent.children.indexOf(this)
    node.parent = this.parent
    this.parent.children.splice(index + 1, 0, node)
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
  getElementById(id: string): FakeElement | null {
    if (this.id === id) return this
    for (const child of this.children) {
      const hit = child.getElementById(id)
      if (hit !== null) return hit
    }
    return null
  }
}

class FakeDocument {
  documentElement = new FakeElement('html')
  head = new FakeElement('head')
  body = new FakeElement('body')
  constructor() {
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }
  createElement(tagName: string): FakeElement { return new FakeElement(tagName) }
  createElementNS(_namespace: string, tagName: string): FakeElement { return new FakeElement(tagName) }
  querySelectorAll(selector: string): FakeElement[] { return this.documentElement.querySelectorAll(selector) }
  getElementById(id: string): FakeElement | null { return this.documentElement.getElementById(id) }
}
