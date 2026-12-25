/**
 * 左侧栏统一滚动适配器（桌面展开态可选优化）。
 *
 * DSH 0.3.x 原生把左侧栏拆成两层嵌套滚动：
 * - 外层 `[data-sidebar-scrollport]`（包裹顶部全局面板导航 `<nav>` 与下方工作区区块），
 *   隐藏自身滚动条、声明 `container-type: scroll-state`，并在冒泡阶段挂了
 *   `wheel`（`passive: false`）与捕获阶段 `dragover` 接力；
 * - 内层 `[data-sidebar-list-area]` 限制在 `100cqh` 内独立滚动，并在外层尚未滚到底时
 *   经由 `@container scroll-state(scrollable: bottom)` 切为 `overflow-y: hidden`。
 *
 * 本模块在稳定桌面展开态下，将该结构收拢为外层唯一滚动容器：
 * 1. 通过稳定 `data-*` 属性探测并确认 DOM 结构（不依赖 CSS Module 哈希），
 *    为外层、区域容器和工作区根容器写入插件作用域属性，取消内层独立滚动容器
 *    （`overflow-x: clip; overflow-y: visible`），把滚动条槽位与 Grid 缝隙转移到
 *    直接子区域内边距中（消除顶部面板与工作区交界 10px 及四周的命中空白），
 *    并让 `[data-sidebar-workspace-header]` 在 `z-index: 1` 吸顶（使常规行滚到其后，
 *    而同层后续的拖拽插入指示线仍可见）；
 * 2. 在外层的直接子区域（`<nav>` 与工作区区域容器）注册 `{ passive: true }` 冒泡 `wheel`
 *    监听，放行已 `defaultPrevented`、缩放（`ctrlKey`）及水平主导滚轮，其余垂直滚轮在到达
 *    外层 `scroll-handoff` 前仅调用 `stopPropagation()`（不调用 `preventDefault()`），
 *    让内部原生可滚动控件与统一后的外层容器由浏览器原生决定滚动目标，同时保留宿主捕获阶段
 *    的拖拽自动滚动。
 *
 * 折叠态、动画态、抽屉态、移动端或 DOM 结构不明确时自动降级；同一 Document 保持单实例
 * 所有权；停用时幂等释放本实例持有的监听、观察器、属性与样式，并尽可能迁移滚动位置。
 */

import { DEFAULT_MOBILE_VIEWPORT_MAX_PX } from '../shared/contracts/config.js'

/** 外层滚动容器启用统一滚动时的作用域属性。 */
export const SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE = 'data-codingns-sidebar-scroll'
/** 外层直接子元素中承载工作区区块的容器标记（覆盖原 Grid 间距命中区域）。 */
export const SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE = 'data-codingns-sidebar-region-area'
/** 工作区根容器（标题栏与列表区的直接父元素）上的插件标记。 */
export const SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE = 'data-codingns-sidebar-workspace-root'
/** 注入样式表的幂等标识。 */
export const SIDEBAR_UNIFIED_SCROLL_STYLE_ID = 'codingns4dsh-sidebar-unified-scroll-style'
/** 显式要求将滚轮事件透传到更上层宿主的插件自定义标记。 */
export const SIDEBAR_WHEEL_PASSTHROUGH_ATTRIBUTE = 'data-codingns-wheel-passthrough'

/** 默认移动端视口上限（像素），与仓库共享的移动端断点保持一致。 */
export const DEFAULT_UNIFIED_SCROLL_MOBILE_MAX_WIDTH_PX = DEFAULT_MOBILE_VIEWPORT_MAX_PX

const SCROLLPORT_SELECTOR = '[data-sidebar-scrollport]'
const WORKSPACE_HEADER_SELECTOR = '[data-sidebar-workspace-header]'
const WORKSPACE_LIST_AREA_SELECTOR = '[data-sidebar-list-area]'
const MOBILE_SIDEBAR_MODE_ATTRIBUTE = 'data-codingns-mobile-sidebar'

const STRUCTURAL_ATTRIBUTES = new Set<string>([
  'data-sidebar-scrollport',
  'data-sidebar-workspace-header',
  'data-sidebar-list-area',
])

const IGNORED_MUTATION_PANE_SELECTOR = [
  '[data-conversation-session]',
  '[data-sidebar-right-panel]',
  '.workbench-auxiliary',
  '[role="tree"]',
  '[role="treeitem"]',
  '[role="tooltip"]',
  '[role="menu"]',
  '[role="listbox"]',
].join(', ')

const OBSERVED_ATTRIBUTES = [
  'data-sidebar-scrollport',
  'data-sidebar-workspace-header',
  'data-sidebar-list-area',
  'data-sidebar-collapsed',
  'data-sidebar-animating',
  'data-shortcut-modal',
  'data-sidebar-drawer',
  MOBILE_SIDEBAR_MODE_ATTRIBUTE,
] as const

const UNIFIED_SIDEBAR_SCROLL_CSS = `
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] {
  grid-template-columns: 0px minmax(0, 1fr) 0px !important;
  grid-template-rows: 0px max-content 0px max-content !important;
  container-type: normal !important;
  overflow-y: auto !important;
  scrollbar-width: auto !important;
  scrollbar-gutter: stable;
  scroll-padding-block-start: 36px;
}
@supports not selector(::-webkit-scrollbar) {
  ${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] {
    scrollbar-width: thin !important;
  }
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"]::-webkit-scrollbar {
  display: block !important;
  width: var(--dsh-scrollbar-width, 5px);
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] > nav {
  padding-top: 8px !important;
  padding-bottom: 10px !important;
  padding-left: 4px !important;
  padding-right: max(0px, calc(var(--dsh-sidebar-inline-padding, 8px) - var(--dsh-scrollbar-width, 5px) - 2px)) !important;
  margin-bottom: 0 !important;
  box-sizing: border-box !important;
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] > [${SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE}] {
  padding-left: 4px !important;
  padding-right: max(0px, calc(var(--dsh-sidebar-inline-padding, 8px) - var(--dsh-scrollbar-width, 5px) - 2px)) !important;
  box-sizing: border-box !important;
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"]:not(:has(> nav)) > [${SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE}] {
  padding-top: 10px !important;
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] [${SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE}] {
  flex: none !important;
  height: auto !important;
  max-height: none !important;
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] [${SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE}]:has(${WORKSPACE_HEADER_SELECTOR} input[type="text"][tabindex="0"]) {
  min-height: 100cqh !important;
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] ${WORKSPACE_HEADER_SELECTOR} {
  position: sticky;
  inset-block-start: 0;
  z-index: 1;
  margin-right: 0 !important;
  background: var(--dsw-specific-sidebar-fill);
  border-radius: 0;
}
html[data-platform="darwin"]:not([data-fullscreen]) ${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] ${WORKSPACE_HEADER_SELECTOR} {
  background: color-mix(in srgb, var(--dsw-specific-sidebar-fill) 78%, transparent);
  backdrop-filter: blur(12px);
}
${SCROLLPORT_SELECTOR}[${SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE}="unified"] ${WORKSPACE_LIST_AREA_SELECTOR} {
  flex: none !important;
  margin-right: 0 !important;
  padding-right: 0 !important;
  overflow-x: clip !important;
  overflow-y: visible !important;
  scrollbar-gutter: auto !important;
}
`

export interface UnifiedSidebarScrollWindowLike {
  readonly innerWidth?: number | undefined
  addEventListener?(type: string, listener: () => void): void
  removeEventListener?(type: string, listener: () => void): void
}

export interface WorkspaceSidebarUnifiedScrollDomOptions {
  readonly document?: Document | undefined
  readonly window?: UnifiedSidebarScrollWindowLike | undefined
  readonly MutationObserver?: typeof MutationObserver | undefined
  /** 移动端视口上限（像素）或动态读取器；默认复用共享 `DEFAULT_MOBILE_VIEWPORT_MAX_PX`。 */
  readonly mobileViewportMaxPx?: number | (() => number) | undefined
}

export interface WorkspaceSidebarUnifiedScrollDomController {
  /** 重新探测宿主侧栏结构并同步启用或降级状态。 */
  refresh(): void
  /** 停止观察并完整还原 DOM、样式、监听与滚动位置。 */
  dispose(): void
}

interface ResolvedSidebarStructure {
  readonly scrollport: HTMLElement
  readonly workspaceRoot: HTMLElement
  readonly header: HTMLElement
  readonly listArea: HTMLElement
  readonly regionArea: HTMLElement
  readonly wheelRegions: readonly HTMLElement[]
}

interface MountedState {
  readonly scrollport: HTMLElement
  workspaceRoot: HTMLElement
  header: HTMLElement
  listArea: HTMLElement
  regionArea: HTMLElement
  wheelRegions: readonly HTMLElement[]
  wheelAbort: AbortController
}

/** 跨模块实例共享的 Document 级所有权键，防止同文档多个 bundle 实例互相争抢样式并形成观察器循环。 */
const DOCUMENT_OWNER_KEY = Symbol.for('codingns4dsh.workspace-sidebar-unified-scroll.owner')

type OwnedDocument = Document & {
  [DOCUMENT_OWNER_KEY]?: (() => void) | undefined
}

/**
 * 启动左侧栏统一滚动适配。
 */
export function startWorkspaceSidebarUnifiedScrollDom(
  options: WorkspaceSidebarUnifiedScrollDomOptions = {},
): WorkspaceSidebarUnifiedScrollDomController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) return { refresh() {}, dispose() {} }
  const win = options.window ?? (dom.defaultView as UnifiedSidebarScrollWindowLike | null | undefined)
    ?? (typeof window === 'undefined' ? undefined : window)
  const Observer = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  const readMobileMaxPx = (): number => {
    const raw = typeof options.mobileViewportMaxPx === 'function'
      ? options.mobileViewportMaxPx()
      : options.mobileViewportMaxPx
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? raw
      : DEFAULT_UNIFIED_SCROLL_MOBILE_MAX_WIDTH_PX
  }

  // 先接管同一 Document 上尚未释放的旧控制器（含跨独立模块实例），确保所有权唯一。
  const ownedDom = dom as OwnedDocument
  ownedDom[DOCUMENT_OWNER_KEY]?.()

  let disposed = false
  let scanQueued = false
  let mounted: MountedState | null = null
  let ownedStyle: HTMLStyleElement | null = null
  let observer: MutationObserver | undefined

  // 每个控制器使用独立的监听函数实例，避免重叠场景下浏览器按回调引用去重导致误解绑。
  const wheelListener: EventListener = (event) => {
    onSidebarWheel(event as WheelEvent)
  }

  const ensureStyle = (): void => {
    if (dom.head === null || dom.head === undefined) return
    if (ownedStyle !== null && isConnected(ownedStyle, dom)) return
    const stale = dom.getElementById?.(SIDEBAR_UNIFIED_SCROLL_STYLE_ID)
      ?? dom.querySelector?.<HTMLStyleElement>(`style[data-plugin-css="${SIDEBAR_UNIFIED_SCROLL_STYLE_ID}"]`)
      ?? null
    if (stale !== null && stale !== ownedStyle) stale.remove()
    const style = dom.createElement('style')
    style.id = SIDEBAR_UNIFIED_SCROLL_STYLE_ID
    style.dataset.plugin = 'codingns4dsh'
    style.dataset.pluginCss = SIDEBAR_UNIFIED_SCROLL_STYLE_ID
    style.textContent = UNIFIED_SIDEBAR_SCROLL_CSS
    dom.head.append(style)
    ownedStyle = style
  }

  const removeOwnedStyle = (): void => {
    ownedStyle?.remove()
    ownedStyle = null
  }

  const bindWheelRegions = (regions: readonly HTMLElement[]): AbortController => {
    const controller = new AbortController()
    for (const region of regions) {
      region.addEventListener('wheel', wheelListener, {
        passive: true,
        signal: controller.signal,
      })
    }
    return controller
  }

  const detachMounted = (restoreScroll: boolean): void => {
    if (mounted === null) return
    const current = mounted
    mounted = null
    const unifiedTop = restoreScroll && isConnected(current.scrollport, dom) ? readScrollTop(current.scrollport) : 0
    current.wheelAbort.abort()
    current.scrollport.removeAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE)
    current.workspaceRoot.removeAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE)
    current.regionArea.removeAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE)
    if (restoreScroll && unifiedTop > 0 && isConnected(current.scrollport, dom) && isConnected(current.listArea, dom)) {
      restoreSplitScrollPosition(current.scrollport, current.listArea, unifiedTop)
    }
  }

  const sync = (): void => {
    if (disposed || ownedDom[DOCUMENT_OWNER_KEY] !== disposeSelf) return
    const resolved = resolveEligibleSidebarStructure(dom, win, readMobileMaxPx())
    if (resolved === null) {
      detachMounted(true)
      removeOwnedStyle()
      return
    }
    ensureStyle()

    // 同一 scrollport 内 React 局部替换 header / listArea / workspaceRoot / regionArea / nav 时，
    // 绝不临时撤掉外层统一滚动属性，避免浏览器在读取 scrollTop 前将其钳制回双层最大高度。
    if (mounted !== null && mounted.scrollport === resolved.scrollport) {
      const preservedTop = readScrollTop(resolved.scrollport)
      const prevInner = resolved.listArea !== mounted.listArea ? readScrollTop(resolved.listArea) : 0

      if (resolved.scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE) !== 'unified') {
        resolved.scrollport.setAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE, 'unified')
      }
      if (mounted.workspaceRoot !== resolved.workspaceRoot) {
        mounted.workspaceRoot.removeAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE)
        resolved.workspaceRoot.setAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE, '')
      } else if (!resolved.workspaceRoot.hasAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE)) {
        resolved.workspaceRoot.setAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE, '')
      }
      if (mounted.regionArea !== resolved.regionArea) {
        mounted.regionArea.removeAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE)
        resolved.regionArea.setAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE, '')
      } else if (!resolved.regionArea.hasAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE)) {
        resolved.regionArea.setAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE, '')
      }
      if (!sameElementList(mounted.wheelRegions, resolved.wheelRegions)) {
        mounted.wheelAbort.abort()
        mounted.wheelRegions = resolved.wheelRegions
        mounted.wheelAbort = bindWheelRegions(resolved.wheelRegions)
      }
      mounted.workspaceRoot = resolved.workspaceRoot
      mounted.header = resolved.header
      mounted.listArea = resolved.listArea
      mounted.regionArea = resolved.regionArea

      if (prevInner > 0) writeScrollTop(resolved.listArea, 0)
      const targetTop = preservedTop + prevInner
      if (targetTop > 0 && readScrollTop(resolved.scrollport) !== targetTop) {
        writeScrollTop(resolved.scrollport, targetTop)
      }
      return
    }

    detachMounted(true)

    const prevOuter = readScrollTop(resolved.scrollport)
    const prevInner = readScrollTop(resolved.listArea)

    resolved.scrollport.setAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE, 'unified')
    resolved.workspaceRoot.setAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE, '')
    resolved.regionArea.setAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE, '')
    const wheelAbort = bindWheelRegions(resolved.wheelRegions)
    mounted = {
      scrollport: resolved.scrollport,
      workspaceRoot: resolved.workspaceRoot,
      header: resolved.header,
      listArea: resolved.listArea,
      regionArea: resolved.regionArea,
      wheelRegions: resolved.wheelRegions,
      wheelAbort,
    }

    if (prevInner > 0) {
      writeScrollTop(resolved.listArea, 0)
      writeScrollTop(resolved.scrollport, prevOuter + prevInner)
    }
  }

  const scheduleSync = (): void => {
    if (disposed || scanQueued) return
    scanQueued = true
    queueMicrotask(() => {
      scanQueued = false
      sync()
    })
  }

  const isMountedIntact = (): boolean => {
    if (mounted === null) return false
    if (ownedStyle === null || !isConnected(ownedStyle, dom)) return false
    return isConnected(mounted.scrollport, dom)
      && isConnected(mounted.workspaceRoot, dom)
      && isConnected(mounted.header, dom)
      && isConnected(mounted.listArea, dom)
      && isConnected(mounted.regionArea, dom)
      && mounted.scrollport.hasAttribute('data-sidebar-scrollport')
      && mounted.header.hasAttribute('data-sidebar-workspace-header')
      && mounted.listArea.hasAttribute('data-sidebar-list-area')
      && mounted.header.parentElement === mounted.workspaceRoot
      && mounted.listArea.parentElement === mounted.workspaceRoot
      && mounted.regionArea.parentElement === mounted.scrollport
      && mounted.regionArea.contains(mounted.workspaceRoot)
      && mounted.scrollport.getAttribute(SIDEBAR_UNIFIED_SCROLL_ATTRIBUTE) === 'unified'
      && mounted.workspaceRoot.hasAttribute(SIDEBAR_UNIFIED_WORKSPACE_ROOT_ATTRIBUTE)
      && mounted.regionArea.hasAttribute(SIDEBAR_UNIFIED_REGION_AREA_ATTRIBUTE)
  }

  const onMutations = (records: readonly MutationRecord[] = []): void => {
    if (disposed || scanQueued || ownedDom[DOCUMENT_OWNER_KEY] !== disposeSelf) return
    if (records.length === 0) {
      scheduleSync()
      return
    }
    if (mounted !== null && !isMountedIntact()) {
      scheduleSync()
      return
    }
    const mobile = isMobileEnvironment(dom, win, readMobileMaxPx())
    if (mounted === null && mobile) {
      if (records.some((record) => (
        record.type === 'attributes'
        && record.target === dom.documentElement
        && record.attributeName === MOBILE_SIDEBAR_MODE_ATTRIBUTE
      ))) {
        scheduleSync()
      }
      return
    }
    if (records.some((record) => isUnifiedScrollMutationRelevant(record, dom, mounted))) {
      scheduleSync()
    }
  }

  const onResize = (): void => {
    scheduleSync()
  }

  const disposeSelf = (): void => {
    if (disposed) return
    disposed = true
    if (ownedDom[DOCUMENT_OWNER_KEY] === disposeSelf) {
      delete ownedDom[DOCUMENT_OWNER_KEY]
    }
    observer?.disconnect()
    observer = undefined
    win?.removeEventListener?.('resize', onResize)
    detachMounted(true)
    removeOwnedStyle()
  }

  ownedDom[DOCUMENT_OWNER_KEY] = disposeSelf

  if (Observer !== undefined && dom.documentElement !== null && dom.documentElement !== undefined) {
    observer = new Observer(onMutations)
    observer.observe(dom.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [...OBSERVED_ATTRIBUTES],
    })
  }
  win?.addEventListener?.('resize', onResize)
  sync()

  return {
    refresh() {
      sync()
    },
    dispose: disposeSelf,
  }
}

/**
 * 被动冒泡阶段滚轮隔离：
 * - 放行已 `defaultPrevented`、缩放（`ctrlKey`）、水平主导与零位移事件（DSH `scroll-handoff` 本身也会忽略它们）；
 * - 放行带有显式透传标记 `[data-codingns-wheel-passthrough]` 的控件；
 * - 其余垂直滚轮（包含内部原生可滚动 `textarea` / 菜单等）在区域边界仅调用 `stopPropagation()`，
 *   阻止到达 DSH 外层 `scroll-handoff` 的 `preventDefault()`，由浏览器原生决定最近可滚动容器。
 */
export function onSidebarWheel(event: WheelEvent): void {
  if (
    event.defaultPrevented
    || event.ctrlKey
    || event.deltaY === 0
    || Math.abs(event.deltaX) > Math.abs(event.deltaY)
  ) {
    return
  }
  if (hasWheelPassthrough(event.target, event.currentTarget)) return
  event.stopPropagation()
}

function hasWheelPassthrough(target: EventTarget | null, boundary: EventTarget | null): boolean {
  let current = asElement(target)
  const stop = asElement(boundary)
  while (current !== null && current !== stop) {
    if (current.hasAttribute?.(SIDEBAR_WHEEL_PASSTHROUGH_ATTRIBUTE)) return true
    current = current.parentElement
  }
  return false
}

function resolveEligibleSidebarStructure(
  dom: Document,
  win: UnifiedSidebarScrollWindowLike | undefined,
  mobileMaxPx: number,
): ResolvedSidebarStructure | null {
  if (isMobileEnvironment(dom, win, mobileMaxPx)) return null
  const candidates = Array.from(dom.querySelectorAll<HTMLElement>(SCROLLPORT_SELECTOR))
    .filter((node) => isConnected(node, dom) && !isInExcludedSidebarState(node))
  if (candidates.length !== 1) return null
  const scrollport = candidates[0]!
  const headers = Array.from(scrollport.querySelectorAll<HTMLElement>(WORKSPACE_HEADER_SELECTOR))
  const listAreas = Array.from(scrollport.querySelectorAll<HTMLElement>(WORKSPACE_LIST_AREA_SELECTOR))
  if (headers.length !== 1 || listAreas.length !== 1) return null
  const header = headers[0]!
  const listArea = listAreas[0]!
  const workspaceRoot = header.parentElement
  if (
    workspaceRoot === null
    || workspaceRoot === scrollport
    || listArea.parentElement !== workspaceRoot
    || !scrollport.contains(workspaceRoot)
  ) {
    return null
  }
  const regionArea = findDirectChildContaining(scrollport, workspaceRoot)
  if (regionArea === null) return null
  const wheelRegions: HTMLElement[] = []
  for (const child of elementChildren(scrollport)) {
    if (child === regionArea || child.tagName.toUpperCase() === 'NAV') {
      wheelRegions.push(child)
    }
  }
  if (!wheelRegions.includes(regionArea)) wheelRegions.push(regionArea)
  return { scrollport, workspaceRoot, header, listArea, regionArea, wheelRegions }
}

function isMobileEnvironment(
  dom: Document,
  win: UnifiedSidebarScrollWindowLike | undefined,
  mobileMaxPx: number,
): boolean {
  if (dom.documentElement?.getAttribute?.(MOBILE_SIDEBAR_MODE_ATTRIBUTE) === 'on') return true
  const width = readViewportWidth(dom, win)
  return width > 0 && width <= mobileMaxPx
}

function readViewportWidth(dom: Document, win: UnifiedSidebarScrollWindowLike | undefined): number {
  const winWidth = win?.innerWidth
  if (typeof winWidth === 'number' && Number.isFinite(winWidth) && winWidth > 0) return winWidth
  const docWidth = dom.documentElement?.clientWidth
  if (typeof docWidth === 'number' && Number.isFinite(docWidth) && docWidth > 0) return docWidth
  return 0
}

function isInExcludedSidebarState(scrollport: HTMLElement): boolean {
  let cursor: HTMLElement | null = scrollport
  while (cursor !== null) {
    const collapsed = cursor.getAttribute('data-sidebar-collapsed')
    if (collapsed !== null && collapsed !== 'false') return true
    const animating = cursor.getAttribute('data-sidebar-animating')
    if (animating !== null && animating !== 'false') return true
    const drawer = cursor.getAttribute('data-sidebar-drawer')
    if (drawer !== null && drawer !== 'false') return true
    if (cursor.getAttribute('data-shortcut-modal') === 'sidebar') return true
    if (cursor.getAttribute('role') === 'dialog') return true
    cursor = cursor.parentElement
  }
  return false
}

function findDirectChildContaining(parent: HTMLElement, descendant: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = descendant
  while (current !== null && current.parentElement !== parent) {
    current = current.parentElement
  }
  return current !== null && current.parentElement === parent ? current : null
}

function isUnifiedScrollMutationRelevant(
  record: MutationRecord,
  dom: Document,
  mounted: MountedState | null,
): boolean {
  const target = asElement(record.target)
  if (record.type === 'attributes') {
    if (target === null) return true
    const attr = record.attributeName ?? ''
    if (target === dom.documentElement) return attr === MOBILE_SIDEBAR_MODE_ATTRIBUTE
    if (STRUCTURAL_ATTRIBUTES.has(attr)) {
      if (target.closest?.(IGNORED_MUTATION_PANE_SELECTOR) != null) return false
      if (mounted !== null && target !== mounted.listArea && mounted.listArea.contains?.(target) === true) return false
      return true
    }
    if (mounted !== null) {
      if (target === mounted.scrollport || target.contains?.(mounted.scrollport) === true) return true
      if (target.closest?.(IGNORED_MUTATION_PANE_SELECTOR) != null) return false
      return target.hasAttribute?.('data-sidebar-scrollport')
        || target.querySelector?.(SCROLLPORT_SELECTOR) != null
    }
    if (target.closest?.(IGNORED_MUTATION_PANE_SELECTOR) != null) return false
    return target.hasAttribute?.('data-sidebar-scrollport')
      || target.querySelector?.(SCROLLPORT_SELECTOR) != null
  }
  if (record.type !== 'childList') return false
  if (target !== null) {
    if (mounted !== null && mounted.listArea.contains?.(target) === true) return false
    if (target.closest?.(IGNORED_MUTATION_PANE_SELECTOR) != null) return false
    if (mounted !== null && (target === mounted.scrollport || target === mounted.workspaceRoot || target === mounted.regionArea)) {
      return true
    }
  }
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of Array.from(nodes ?? [])) {
      const element = asElement(node)
      if (element === null) continue
      if (element.matches?.(IGNORED_MUTATION_PANE_SELECTOR)) continue
      if (
        element.matches?.(`${SCROLLPORT_SELECTOR}, ${WORKSPACE_HEADER_SELECTOR}, ${WORKSPACE_LIST_AREA_SELECTOR}`)
        || element.querySelector?.(`${SCROLLPORT_SELECTOR}, ${WORKSPACE_HEADER_SELECTOR}, ${WORKSPACE_LIST_AREA_SELECTOR}`) != null
      ) {
        return true
      }
    }
  }
  return false
}

function restoreSplitScrollPosition(scrollport: HTMLElement, listArea: HTMLElement, unifiedTop: number): void {
  const outerHeight = readNumericMetric(scrollport, 'scrollHeight')
  const outerClient = readNumericMetric(scrollport, 'clientHeight')
  const innerHeight = readNumericMetric(listArea, 'scrollHeight')
  if (outerHeight <= 0 && outerClient <= 0 && innerHeight <= 0) return
  const maxOuter = Math.max(0, outerHeight - outerClient)
  const targetOuter = Math.min(unifiedTop, maxOuter)
  writeScrollTop(scrollport, targetOuter)
  const actualOuter = readScrollTop(scrollport)
  const remaining = Math.max(0, unifiedTop - actualOuter)
  if (remaining > 0) writeScrollTop(listArea, remaining)
}

function readScrollTop(element: HTMLElement): number {
  const value = (element as unknown as { readonly scrollTop?: unknown }).scrollTop
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function writeScrollTop(element: HTMLElement, value: number): void {
  const clamped = Number.isFinite(value) && value > 0 ? value : 0
  try {
    ;(element as unknown as { scrollTop: number }).scrollTop = clamped
  } catch {
    // 忽略只读或已脱离布局的伪节点写入失败。
  }
}

function readNumericMetric(element: HTMLElement, key: 'scrollHeight' | 'clientHeight'): number {
  const value = (element as unknown as Record<string, unknown>)[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function elementChildren(element: HTMLElement): HTMLElement[] {
  const raw = (element as unknown as { readonly children?: ArrayLike<HTMLElement> }).children
  if (raw === undefined) return []
  return Array.from(raw)
}

function sameElementList(left: readonly HTMLElement[], right: readonly HTMLElement[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function asElement(node: unknown): HTMLElement | null {
  if (typeof node !== 'object' || node === null) return null
  if ((node as { nodeType?: unknown }).nodeType === 1 || typeof (node as { tagName?: unknown }).tagName === 'string') {
    return node as HTMLElement
  }
  const parent = (node as { parentElement?: unknown }).parentElement
  return typeof parent === 'object' && parent !== null ? parent as HTMLElement : null
}

function isConnected(element: HTMLElement, dom: Document): boolean {
  if (typeof element.isConnected === 'boolean') return element.isConnected
  const root = dom.documentElement ?? dom.body
  if (root !== null && root !== undefined && typeof root.contains === 'function') {
    return root.contains(element)
  }
  return element.parentElement !== null
}
