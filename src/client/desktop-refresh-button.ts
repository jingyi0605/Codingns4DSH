/**
 * Desktop 页面刷新按钮。
 *
 * Desktop 壳没有浏览器的地址栏和刷新键，页面卡住或插件刚更新时用户没办法重新加载。
 * 这里在宿主左上角“收起侧边栏”按钮旁放一个刷新按钮，点击就是 `location.reload()`。
 *
 * 只改界面、不碰 DSH 状态，依赖宿主 DOM 的约定（不成立时静默不显示，不会误改宿主）：
 * - 收起按钮是一个 `<button>`，class 里同时带 `*_toggle` 与 `*_iconButton`（CSS Module 命名，前缀是哈希）；
 * - 非 Windows 标题栏展开态它在 `*_topStrip`（macOS）或 `*_logoRow`（Linux）里，插在它前面就会出现在它左侧；
 * - 左栏收起后，它可能被宿主放到 `[data-shell-leading]` 座位里，同样插在它前面；
 * - Windows 标题栏形态（`html[data-windows-titlebar]`）下，宿主把 `*_logoRow` 里的收起按钮固定在顶栏
 *   `left: 12px`（收起态还会把新建会话按钮固定在 `left: 48px`），插件把刷新按钮插在收起按钮后面并固定到
 *   标题栏中紧挨宿主按钮右侧（展开态 `left: 48px`，收起态 `left: 84px`），同时通过 CSS 变量
 *   `--dsh-windows-menu-start` 将桌面菜单栏右移 36px 避免重叠。
 *
 * 不处理的形态：
 * - 非 Desktop 页面（浏览器自带刷新）；
 * - 非 Windows 标题栏的窄屏图标轨道（宿主左栏收起成 56px 的轨道，放不下第二个按钮）。
 */

import { resolveCodingNsTranslator, type CodingNsLocale } from './locale.js'

/** 加在插件自有刷新按钮上的标记。 */
export const DESKTOP_REFRESH_BUTTON_ATTRIBUTE = 'data-codingns-desktop-refresh'

/** Windows 标题栏适配样式表 ID。 */
export const DESKTOP_REFRESH_STYLE_ID = 'codingns-desktop-refresh-style'

/** 跨模块热重载共享的 Document 级控制器所有权键，确保同一文档同时只有一个活跃实例。 */
const ACTIVE_CONTROLLER_SYMBOL = Symbol.for('codingns4dsh.desktopRefreshButton.activeController')

const SVG_NS = 'http://www.w3.org/2000/svg'
const TOGGLE_CLASS_PATTERN = /_toggle$/u
const ICON_BUTTON_CLASS_PATTERN = /_iconButton$/u
const TOP_STRIP_CLASS_PATTERN = /_topStrip$/u
const LOGO_ROW_CLASS_PATTERN = /_logoRow$/u
const COLLAPSED_CLASS_PATTERN = /_collapsed$/u
const LEADING_SEAT_ATTRIBUTE = 'data-shell-leading'
const WINDOWS_TITLEBAR_ATTRIBUTE = 'data-windows-titlebar'
const DESKTOP_PROTOCOL = 'dsh-app:'
const ICON_SIZE_PX = 16
const BUTTON_GAP_PX = 4
const NEW_SESSION_BUTTON_SELECTOR = `:is(button[class$='_newSession'], button[class*='_newSession '])`

const WINDOWS_TITLEBAR_STYLE_TEXT = `
html[${WINDOWS_TITLEBAR_ATTRIBUTE}] button[${DESKTOP_REFRESH_BUTTON_ATTRIBUTE}] {
  position: fixed;
  top: calc((var(--dsh-windows-titlebar-height, 40px) - 28px) / 2);
  left: 48px;
  width: 28px;
  height: 28px;
  margin: 0;
  border-radius: var(--dsw-radius-sm);
  color: var(--dsw-alias-label-secondary);
  z-index: 30;
  -webkit-app-region: no-drag;
  animation: none;
}
html[${WINDOWS_TITLEBAR_ATTRIBUTE}] button[${DESKTOP_REFRESH_BUTTON_ATTRIBUTE}]:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
html[${WINDOWS_TITLEBAR_ATTRIBUTE}]:has([data-sidebar-collapsed='true']):has(${NEW_SESSION_BUTTON_SELECTOR}) button[${DESKTOP_REFRESH_BUTTON_ATTRIBUTE}] {
  left: 84px;
}
html[${WINDOWS_TITLEBAR_ATTRIBUTE}]:has(button[${DESKTOP_REFRESH_BUTTON_ATTRIBUTE}]) {
  --dsh-windows-menu-start: 84px;
}
html[${WINDOWS_TITLEBAR_ATTRIBUTE}]:has(button[${DESKTOP_REFRESH_BUTTON_ATTRIBUTE}]):has([data-sidebar-collapsed='true']):has(${NEW_SESSION_BUTTON_SELECTOR}) {
  --dsh-windows-menu-start: 120px;
}
`.trim()

type MountMode = 'flow' | 'windows-titlebar'

interface DocumentWithRefreshController extends Document {
  [ACTIVE_CONTROLLER_SYMBOL]?: DesktopRefreshButtonController | undefined
}

export interface DesktopRefreshButtonController {
  /** 重新扫描宿主 DOM，必要时补放或移动按钮。 */
  refresh(): void
  /** 移除按钮并停止监听。 */
  dispose(): void
}

export interface DesktopRefreshWindowLike {
  readonly location?: { readonly protocol?: string | undefined; reload(): void } | undefined
}

export interface DesktopRefreshButtonOptions {
  readonly document?: Document | undefined
  readonly window?: DesktopRefreshWindowLike | undefined
  readonly MutationObserver?: typeof MutationObserver | undefined
  readonly locale?: CodingNsLocale | undefined
  /** 默认读 `location.protocol === 'dsh-app:'` 或 preload 注入的 `dshDesktopBoot`。 */
  readonly isDesktop?: (() => boolean) | undefined
  /** 默认调用 `window.location.reload()`；测试里替换成计数器。 */
  readonly reload?: (() => void) | undefined
}

/** 从宿主按钮的 class 里认出“收起侧边栏”按钮。 */
export function isHostSidebarToggle(classNames: readonly string[]): boolean {
  return classNames.some((name) => TOGGLE_CLASS_PATTERN.test(name))
    && classNames.some((name) => ICON_BUTTON_CLASS_PATTERN.test(name))
}

/** 刷新按钮沿用宿主图标按钮的外观：把 `*_toggle` 之外的 class 原样带过来。 */
export function refreshButtonClassName(toggleClassNames: readonly string[]): string {
  return toggleClassNames.filter((name) => !TOGGLE_CLASS_PATTERN.test(name)).join(' ')
}

export function startDesktopRefreshButton(options: DesktopRefreshButtonOptions = {}): DesktopRefreshButtonController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const win = options.window ?? (typeof window === 'undefined' ? undefined : window)
  const ObserverCtor = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  const t = resolveCodingNsTranslator(options.locale)
  const isDesktop = options.isDesktop ?? (() => isDesktopPage(win))
  const reload = options.reload ?? (() => { win?.location?.reload() })
  let disposed = false
  let queued = false
  let button: HTMLButtonElement | undefined
  let style: HTMLStyleElement | undefined
  let mountedMode: MountMode | undefined
  let observer: MutationObserver | undefined
  let styleObserver: MutationObserver | undefined
  let observedStyleHost: Element | undefined

  if (dom === undefined || !isDesktop()) {
    return { refresh() {}, dispose() {} }
  }

  const ownedDom = dom as DocumentWithRefreshController
  // 同文档存在旧控制器（如热重载或重复启动）时先释放，避免双观察者互相争夺位置或误删新样式。
  ownedDom[ACTIVE_CONTROLLER_SYMBOL]?.dispose()
  for (const stale of Array.from(dom.querySelectorAll<HTMLElement>('button'))) {
    if (stale.hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE)) stale.remove()
  }

  const isWindowsTitlebar = (): boolean => dom.documentElement?.hasAttribute(WINDOWS_TITLEBAR_ATTRIBUTE) === true

  const styleHost = (): Element | null | undefined => dom.head ?? dom.documentElement

  const disconnectStyleObserver = (): void => {
    styleObserver?.disconnect()
    styleObserver = undefined
    observedStyleHost = undefined
  }

  const ensureStyleObserver = (host: Element): void => {
    if (ObserverCtor === undefined) return
    if (styleObserver !== undefined && observedStyleHost === host) return
    disconnectStyleObserver()
    observedStyleHost = host
    styleObserver = new ObserverCtor(() => {
      if (disposed || queued || !isWindowsTitlebar()) return
      if (style !== undefined && host.contains?.(style) === true) return
      scheduleSync()
    })
    styleObserver.observe(host, { childList: true })
  }

  const ensureWindowsTitlebarStyle = (): void => {
    const host = styleHost()
    if (host == null) return
    if (style !== undefined && host.contains?.(style) === true) {
      ensureStyleObserver(host)
      return
    }
    const existing = dom.getElementById?.(DESKTOP_REFRESH_STYLE_ID)
    if (existing != null && existing.tagName === 'STYLE') {
      style = existing as HTMLStyleElement
      if (style.textContent !== WINDOWS_TITLEBAR_STYLE_TEXT) style.textContent = WINDOWS_TITLEBAR_STYLE_TEXT
      if (host.contains?.(style) !== true) host.appendChild(style)
      ensureStyleObserver(host)
      return
    }
    const element = dom.createElement('style')
    element.id = DESKTOP_REFRESH_STYLE_ID
    element.textContent = WINDOWS_TITLEBAR_STYLE_TEXT
    host.appendChild(element)
    style = element
    ensureStyleObserver(host)
  }

  const removeWindowsTitlebarStyle = (): void => {
    disconnectStyleObserver()
    style?.remove()
    style = undefined
  }

  const scheduleSync = (): void => {
    if (disposed || queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      sync()
    })
  }

  const hasValidPlacement = (windowsTitlebar: boolean): boolean => {
    if (button === undefined || dom.body?.contains(button) !== true) return false
    const expectedMode: MountMode = windowsTitlebar ? 'windows-titlebar' : 'flow'
    if (mountedMode !== expectedMode) return false
    if (windowsTitlebar) {
      const host = styleHost()
      if (host != null && (style === undefined || host.contains?.(style) !== true)) return false
    }
    const adjacent = windowsTitlebar ? button.previousElementSibling : button.nextElementSibling
    return adjacent != null && isPlacementValid(adjacent as HTMLElement, windowsTitlebar)
  }

  const sync = (): void => {
    if (disposed || dom === undefined) return
    const windowsTitlebar = isWindowsTitlebar()
    // 快路径：按钮还在，形态未变，且紧挨着一个仍然合格的收起按钮，就什么都不做。
    if (hasValidPlacement(windowsTitlebar)) return
    const toggle = findPlacement(dom, windowsTitlebar)
    if (toggle === undefined) {
      removeButton()
      return
    }
    if (button === undefined) button = createButton(dom, toggle, t('desktopRefresh.label'), reload)
    else button.setAttribute('class', refreshButtonClassName(classNamesOf(toggle)))
    if (windowsTitlebar) {
      button.style.marginRight = ''
      ensureWindowsTitlebarStyle()
      if (toggle.nextElementSibling !== button) toggle.after(button)
      mountedMode = 'windows-titlebar'
    } else {
      button.style.marginRight = `${BUTTON_GAP_PX}px`
      removeWindowsTitlebarStyle()
      if (toggle.previousElementSibling !== button) toggle.before(button)
      mountedMode = 'flow'
    }
  }

  const removeButton = (): void => {
    button?.remove()
    button = undefined
    mountedMode = undefined
    removeWindowsTitlebarStyle()
  }

  const controller: DesktopRefreshButtonController = {
    refresh() { sync() },
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      observer = undefined
      removeButton()
      if (ownedDom[ACTIVE_CONTROLLER_SYMBOL] === controller) delete ownedDom[ACTIVE_CONTROLLER_SYMBOL]
    },
  }
  ownedDom[ACTIVE_CONTROLLER_SYMBOL] = controller

  if (ObserverCtor !== undefined && dom.body !== undefined && dom.body !== null) {
    observer = new ObserverCtor((records: MutationRecord[] = []) => {
      if (disposed || queued) return
      if (records.length > 0) {
        if (hasValidPlacement(isWindowsTitlebar())) return
        if (button === undefined && records.every(record => {
          if (record.attributeName === 'data-sidebar-collapsed' || record.attributeName === WINDOWS_TITLEBAR_ATTRIBUTE) return false
          const node = record.target
          const target = node.nodeType == null || node.nodeType === 1 ? node as Element : node.parentElement
          return target?.closest?.('[data-conversation-session], [role="tree"], [data-sidebar-right-panel]') != null
        })) return
      }
      scheduleSync()
    })
    // 宿主左栏收起/展开会重绘按钮所在的子树；只关心节点增减和左栏折叠标记，不看 class 变化。
    observer.observe(dom.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-sidebar-collapsed', WINDOWS_TITLEBAR_ATTRIBUTE],
    })
    if (dom.documentElement) observer.observe(dom.documentElement, { attributes: true, attributeFilter: [WINDOWS_TITLEBAR_ATTRIBUTE] })
  }
  sync()

  return controller
}

function isDesktopPage(win: DesktopRefreshWindowLike | undefined): boolean {
  if ((globalThis as typeof globalThis & { dshDesktopBoot?: unknown }).dshDesktopBoot !== undefined) return true
  try {
    return win?.location?.protocol?.toLowerCase() === DESKTOP_PROTOCOL
  } catch {
    return false
  }
}

function classNamesOf(element: Element): string[] {
  return (element.getAttribute('class') ?? '').split(/\s+/u).filter((name) => name !== '')
}

/** 快路径复用：当前这个收起按钮是否仍然处在可以放刷新按钮的位置。 */
function isPlacementValid(toggle: HTMLElement, windowsTitlebar: boolean): boolean {
  return isHostSidebarToggle(classNamesOf(toggle)) && placementAllowed(toggle, windowsTitlebar)
}

/**
 * 收起按钮所在位置是否允许挂载刷新按钮：
 * - `shell.leading` 座位里总是允许；
 * - Windows 标题栏下，收起按钮在 `logoRow`（或 `topStrip`）里但被固定到顶栏，展开和收起态都允许；
 * - 其他形态只有在非折叠态的 `topStrip` / `logoRow` 里允许，56px 窄屏图标轨道不放。
 */
function placementAllowed(toggle: HTMLElement, windowsTitlebar: boolean): boolean {
  let inTopStrip = false
  let inLogoRow = false
  let inCollapsedRoot = false
  for (let node: Element | null = toggle.parentElement; node !== null; node = node.parentElement) {
    if (node.hasAttribute(LEADING_SEAT_ATTRIBUTE)) return true
    const names = classNamesOf(node)
    if (names.some((name) => TOP_STRIP_CLASS_PATTERN.test(name))) inTopStrip = true
    if (names.some((name) => LOGO_ROW_CLASS_PATTERN.test(name))) inLogoRow = true
    if (names.some((name) => COLLAPSED_CLASS_PATTERN.test(name))) inCollapsedRoot = true
  }
  if (windowsTitlebar) return inLogoRow || inTopStrip
  return (inTopStrip || inLogoRow) && !inCollapsedRoot
}

function findPlacement(dom: Document, windowsTitlebar: boolean): HTMLElement | undefined {
  for (const candidate of Array.from(dom.querySelectorAll<HTMLElement>('button'))) {
    if (candidate.hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE)) continue
    if (isPlacementValid(candidate, windowsTitlebar)) return candidate
  }
  return undefined
}

function createButton(dom: Document, toggle: HTMLElement, label: string, reload: () => void): HTMLButtonElement {
  const element = dom.createElement('button')
  element.setAttribute('type', 'button')
  element.setAttribute('class', refreshButtonClassName(classNamesOf(toggle)))
  element.setAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE, '')
  element.setAttribute('aria-label', label)
  element.setAttribute('title', label)
  element.style.marginRight = `${BUTTON_GAP_PX}px`
  element.appendChild(createIcon(dom))
  element.addEventListener('click', () => {
    try {
      reload()
    } catch {
      // 壳在页面卸载过程中可能拒绝重复 reload；按钮保持可再次点击即可。
    }
  })
  return element
}

/** 顺时针刷新箭头，16px 描边图标，颜色跟随宿主按钮的 `currentColor`。 */
function createIcon(dom: Document): SVGElement {
  const svg = dom.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(ICON_SIZE_PX))
  svg.setAttribute('height', String(ICON_SIZE_PX))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('pointer-events', 'none')
  for (const d of ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5']) {
    const path = dom.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}
