/**
 * Desktop 页面刷新按钮。
 *
 * Desktop 壳没有浏览器的地址栏和刷新键，页面卡住或插件刚更新时用户没办法重新加载。
 * 这里在宿主左侧栏顶部的“收起侧边栏”按钮左边放一个刷新按钮，点击就是 `location.reload()`。
 *
 * 只改界面、不碰 DSH 状态，依赖宿主 DOM 的三条约定（任何一条不成立都只是不显示，不会误改宿主）：
 * - 收起按钮是一个 `<button>`，class 里同时带 `*_toggle` 与 `*_iconButton`（CSS Module 命名，前缀是哈希）；
 * - 展开态它在 `*_topStrip` 里，这一行是右对齐的 flex，插在它前面就会出现在它左侧；
 * - 左栏收起后，它可能被宿主放到 `[data-shell-leading]` 座位里，同样插在它前面。
 *
 * 不处理的形态：
 * - 非 Desktop 页面（浏览器自带刷新）；
 * - Windows 标题栏形态（收起按钮是 fixed 定位，插一个兄弟节点会和它重叠）；
 * - 窄屏图标轨道（宿主左栏收起成 56px 的轨道，放不下第二个按钮）。
 */

import { resolveCodingNsTranslator, type CodingNsLocale } from './locale.js'

/** 加在插件自有刷新按钮上的标记。 */
export const DESKTOP_REFRESH_BUTTON_ATTRIBUTE = 'data-codingns-desktop-refresh'

const SVG_NS = 'http://www.w3.org/2000/svg'
const TOGGLE_CLASS_PATTERN = /_toggle$/u
const ICON_BUTTON_CLASS_PATTERN = /_iconButton$/u
const TOP_STRIP_CLASS_PATTERN = /_topStrip$/u
const COLLAPSED_CLASS_PATTERN = /_collapsed$/u
const LEADING_SEAT_ATTRIBUTE = 'data-shell-leading'
const WINDOWS_TITLEBAR_ATTRIBUTE = 'data-windows-titlebar'
const DESKTOP_PROTOCOL = 'dsh-app:'
const ICON_SIZE_PX = 16
const BUTTON_GAP_PX = 4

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
  let observer: MutationObserver | undefined

  if (dom === undefined || !isDesktop()) {
    return { refresh() {}, dispose() {} }
  }

  const scheduleSync = (): void => {
    if (disposed || queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      sync()
    })
  }

  const hasValidPlacement = (): boolean => {
    const next = button?.nextElementSibling
    return button !== undefined && next != null && dom.body?.contains(button) === true && isPlacementValid(next as HTMLElement)
  }

  const sync = (): void => {
    if (disposed || dom === undefined) return
    if (dom.documentElement?.hasAttribute(WINDOWS_TITLEBAR_ATTRIBUTE) === true) {
      removeButton()
      return
    }
    // 快路径：按钮还在，且紧挨着一个仍然合格的收起按钮，就什么都不做。
    if (hasValidPlacement()) return
    const toggle = findPlacement(dom)
    if (toggle === undefined) {
      removeButton()
      return
    }
    if (button === undefined) button = createButton(dom, toggle, t('desktopRefresh.label'), reload)
    else button.setAttribute('class', refreshButtonClassName(classNamesOf(toggle)))
    toggle.before(button)
  }

  const removeButton = (): void => {
    button?.remove()
    button = undefined
  }

  if (ObserverCtor !== undefined && dom.body !== undefined && dom.body !== null) {
    observer = new ObserverCtor((records: MutationRecord[] = []) => {
      if (disposed || queued) return
      if (records.length > 0) {
        const isWindowsTitlebar = dom.documentElement?.hasAttribute(WINDOWS_TITLEBAR_ATTRIBUTE) === true
        if (isWindowsTitlebar ? button === undefined : hasValidPlacement()) return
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

  return {
    refresh() { sync() },
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      observer = undefined
      removeButton()
    },
  }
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
function isPlacementValid(toggle: HTMLElement): boolean {
  return isHostSidebarToggle(classNamesOf(toggle)) && placementAllowed(toggle)
}

/** 收起按钮只有在顶部条（展开态）或 `shell.leading` 座位里才放；窄屏图标轨道里不放。 */
function placementAllowed(toggle: HTMLElement): boolean {
  let inTopStrip = false
  let inCollapsedRoot = false
  for (let node: Element | null = toggle.parentElement; node !== null; node = node.parentElement) {
    if (node.hasAttribute(LEADING_SEAT_ATTRIBUTE)) return true
    const names = classNamesOf(node)
    if (names.some((name) => TOP_STRIP_CLASS_PATTERN.test(name))) inTopStrip = true
    if (names.some((name) => COLLAPSED_CLASS_PATTERN.test(name))) inCollapsedRoot = true
  }
  return inTopStrip && !inCollapsedRoot
}

function findPlacement(dom: Document): HTMLElement | undefined {
  for (const candidate of Array.from(dom.querySelectorAll<HTMLElement>('button'))) {
    if (candidate.hasAttribute(DESKTOP_REFRESH_BUTTON_ATTRIBUTE)) continue
    if (isPlacementValid(candidate)) return candidate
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
  for (const d of ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5']) {
    const path = dom.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}
