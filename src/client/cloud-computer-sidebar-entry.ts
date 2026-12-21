import { resolveCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'
import { dshThemeColor } from './theme.js'

export const CLOUD_COMPUTER_OPEN_EVENT = 'codingns-cloud-computer-open'
export const CLOUD_COMPUTER_CLOSE_EVENT = 'codingns-cloud-computer-close'
export const CLOUD_COMPUTER_FLOAT_EVENT = 'codingns-cloud-computer-float'
export const CLOUD_COMPUTER_MOBILE_MAX_WIDTH = 768
export const CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE = 'data-codingns-cc-sidebar-entry'

export function isCloudComputerMobileViewport(dom: Document): boolean {
  const view = dom.defaultView
  if (view && typeof view.innerWidth === 'number' && view.innerWidth > 0) {
    return view.innerWidth <= CLOUD_COMPUTER_MOBILE_MAX_WIDTH
  }
  const docWidth = dom.documentElement?.clientWidth
  if (typeof docWidth === 'number' && docWidth > 0) {
    return docWidth <= CLOUD_COMPUTER_MOBILE_MAX_WIDTH
  }
  return false
}
const NEW_SESSION_LABEL_PATTERN = /^(?:新会话|新建会话|New\s+(?:session|chat))$/i
const NEW_SESSION_CLASS_PATTERN = /newSession|new-session/i
const SVG_NS = 'http://www.w3.org/2000/svg'
const FALLBACK_BUTTON_SIZE_PX = 38
const BUTTON_GAP_PX = 6
const COLLAPSED_SIDEBAR_MAX_WIDTH_PX = 110

export interface CloudComputerSidebarEntryController {
  dispose(): void
}

export interface CloudComputerSidebarEntryOptions {
  readonly document?: Document
  readonly locale?: CodingNsLocale
  readonly onOpen?: () => void
}

interface SavedInlineStyles {
  readonly element: HTMLElement
  readonly display: string
  readonly flexDirection: string
  readonly alignItems: string
  readonly alignSelf: string
  readonly gap: string
  readonly position: string
  readonly flex: string
  readonly minWidth: string
  readonly width: string
  readonly maxWidth: string
  readonly marginRight: string
  readonly boxSizing: string
}

interface AnchorBaseMetrics {
  readonly marginLeft: number
  readonly marginRight: number
  readonly parentMarginLeft: number
  readonly parentMarginRight: number
  readonly parentPaddingRight: number
}

/**
 * Mount a compact computer-monitor icon button on the same row as the left sidebar's
 * "New Session" button. Mounted only while the `cloudComputer` module is enabled, and
 * restores all touched inline styles cleanly on dispose.
 */
export function startCloudComputerSidebarEntry(
  options: CloudComputerSidebarEntryOptions = {},
): CloudComputerSidebarEntryController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) return { dispose() {} }
  const t = resolveCodingNsTranslator(options.locale)

  let disposed = false
  let syncing = false
  let scheduled = false
  let rafId: number | undefined
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let button: HTMLButtonElement | null = null
  let currentAnchor: HTMLElement | null = null
  let currentParent: HTMLElement | null = null
  let savedAnchorStyle: SavedInlineStyles | null = null
  let savedParentStyle: SavedInlineStyles | null = null
  let hostStylesMutated = false
  let baseMetrics: AnchorBaseMetrics | null = null
  let layoutMode: 'flex-row' | 'overlay-right' | null = null
  let lastLayoutSignature = ''
  let observer: MutationObserver | undefined
  let resizeObserver: ResizeObserver | undefined
  let observedResizeTarget: HTMLElement | null = null

  const clearScheduledSync = (): void => {
    scheduled = false
    if (rafId !== undefined && typeof dom.defaultView?.cancelAnimationFrame === 'function') {
      dom.defaultView.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId)
      timeoutId = undefined
    }
  }

  const restoreHostStyles = (): void => {
    if (hostStylesMutated) {
      if (savedAnchorStyle !== null) applySavedInlineStyles(savedAnchorStyle)
      if (savedParentStyle !== null) applySavedInlineStyles(savedParentStyle)
      hostStylesMutated = false
    }
    savedAnchorStyle = null
    savedParentStyle = null
    currentAnchor = null
    currentParent = null
    baseMetrics = null
    layoutMode = null
    lastLayoutSignature = ''
    if (observedResizeTarget !== null) {
      resizeObserver?.disconnect()
      observedResizeTarget = null
    }
  }

  const unmountButton = (): void => {
    button?.remove()
    button = null
    restoreHostStyles()
  }

  const ensureButton = (): HTMLButtonElement => {
    if (button !== null) return button
    const btn = createCloudComputerSidebarButton(dom, t, () => {
      options.onOpen?.()
      const event = typeof CustomEvent === 'function'
        ? new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT)
        : new Event(CLOUD_COMPUTER_OPEN_EVENT)
      dom.defaultView?.dispatchEvent(event)
    })
    button = btn
    return btn
  }

  const observeDom = (): void => {
    if (disposed || observer === undefined) return
    const target = dom.body ?? dom.documentElement
    if (target !== null && target !== undefined) {
      observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer', 'data-state', 'hidden', 'aria-hidden'],
      })
    }
  }

  const ensureResizeObserver = (target: HTMLElement): void => {
    if (typeof ResizeObserver === 'undefined' || observedResizeTarget === target) return
    resizeObserver?.disconnect()
    resizeObserver ??= new ResizeObserver(() => {
      if (!disposed) scheduleSync()
    })
    resizeObserver.observe(target)
    observedResizeTarget = target
  }

  const syncLayout = (): void => {
    if (disposed || syncing) return
    syncing = true
    observer?.disconnect()
    try {
      const anchor = findNewSessionAnchor(dom)
      if (anchor === null || anchor.parentElement === null) {
        if (button !== null || currentAnchor !== null) unmountButton()
        return
      }
      const parent = anchor.parentElement
      const hostSiblings = getElementChildren(parent).filter(
        (child) => child !== anchor && !hasAttr(child, CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE),
      )
      const nextMode: 'flex-row' | 'overlay-right' = hostSiblings.length === 0 ? 'flex-row' : 'overlay-right'

      if (anchor !== currentAnchor || parent !== currentParent || nextMode !== layoutMode) {
        restoreHostStyles()
        savedAnchorStyle = captureInlineStyles(anchor)
        savedParentStyle = captureInlineStyles(parent)
        baseMetrics = {
          marginLeft: readComputedPixel(dom, anchor, 'marginLeft'),
          marginRight: readComputedPixel(dom, anchor, 'marginRight'),
          parentMarginLeft: readComputedPixel(dom, parent, 'marginLeft'),
          parentMarginRight: readComputedPixel(dom, parent, 'marginRight'),
          parentPaddingRight: readComputedPixel(dom, parent, 'paddingRight'),
        }
        currentAnchor = anchor
        currentParent = parent
        layoutMode = nextMode
        lastLayoutSignature = ''
      }

      const btn = ensureButton()
      if (btn.parentElement !== parent) {
        parent.insertBefore(btn, anchor.nextSibling ?? null)
      }
      // Observe the outer sidebar container rather than the row we style, preventing resize feedback loops.
      const sidebarMeasureTarget = resolveSidebarContainer(parent)
      ensureResizeObserver(sidebarMeasureTarget)

      const isCollapsed = isSidebarCollapsed(dom, parent, sidebarMeasureTarget)
      if (isCollapsed) {
        if (lastLayoutSignature === 'collapsed') return
        btn.hidden = true
        setStyleIfChanged(btn, 'display', 'none')
        if (hostStylesMutated) {
          if (savedAnchorStyle !== null) applySavedInlineStyles(savedAnchorStyle)
          if (savedParentStyle !== null) applySavedInlineStyles(savedParentStyle)
          hostStylesMutated = false
        }
        lastLayoutSignature = 'collapsed'
        return
      }

      const anchorHeight = readElementHeight(anchor)
      const sizePx = anchorHeight >= 28 && anchorHeight <= 56 ? anchorHeight : FALLBACK_BUTTON_SIZE_PX
      const borderRadius = readBorderRadius(dom, anchor)
      const offsetTop = nextMode === 'overlay-right' ? readOffsetTop(anchor) : 0
      const signature = `${nextMode}|${sizePx}|${borderRadius}|${offsetTop}`
      if (lastLayoutSignature === signature && btn.hidden === false) return

      btn.hidden = false
      setStyleIfChanged(btn, 'display', 'inline-flex')
      setStyleIfChanged(btn, 'width', `${sizePx}px`)
      setStyleIfChanged(btn, 'height', `${sizePx}px`)
      setStyleIfChanged(btn, 'borderRadius', borderRadius)

      const metrics = baseMetrics ?? {
        marginLeft: 0,
        marginRight: 0,
        parentMarginLeft: 0,
        parentMarginRight: 0,
        parentPaddingRight: 0,
      }

      if (nextMode === 'flex-row') {
        const parentHorizontalMargin = metrics.parentMarginLeft + metrics.parentMarginRight
        const rowWidth = parentHorizontalMargin > 0 ? `calc(100% - ${parentHorizontalMargin}px)` : '100%'
        setStyleIfChanged(parent, 'display', 'flex')
        setStyleIfChanged(parent, 'flexDirection', 'row')
        setStyleIfChanged(parent, 'alignItems', 'center')
        setStyleIfChanged(parent, 'alignSelf', 'stretch')
        setStyleIfChanged(parent, 'width', rowWidth)
        setStyleIfChanged(parent, 'maxWidth', '100%')
        setStyleIfChanged(parent, 'gap', `${BUTTON_GAP_PX}px`)
        setStyleIfChanged(parent, 'boxSizing', 'border-box')
        setStyleIfChanged(anchor, 'flex', '1 1 0%')
        setStyleIfChanged(anchor, 'minWidth', '0')
        setStyleIfChanged(anchor, 'width', 'auto')
        setStyleIfChanged(btn, 'position', 'relative')
        setStyleIfChanged(btn, 'top', '')
        setStyleIfChanged(btn, 'right', '')
        setStyleIfChanged(btn, 'flex', '0 0 auto')
      } else {
        const computedParentPos = readComputedStyleProp(dom, parent, 'position')
        if (!computedParentPos || computedParentPos === 'static') {
          setStyleIfChanged(parent, 'position', 'relative')
        }
        const reservePx = sizePx + BUTTON_GAP_PX
        setStyleIfChanged(anchor, 'alignSelf', 'flex-start')
        setStyleIfChanged(anchor, 'width', `calc(100% - ${metrics.marginLeft + metrics.marginRight + reservePx}px)`)
        setStyleIfChanged(anchor, 'marginRight', `${metrics.marginRight + reservePx}px`)
        setStyleIfChanged(anchor, 'boxSizing', 'border-box')

        setStyleIfChanged(btn, 'position', 'absolute')
        setStyleIfChanged(btn, 'top', `${offsetTop}px`)
        setStyleIfChanged(btn, 'right', `${metrics.parentPaddingRight + metrics.marginRight}px`)
        setStyleIfChanged(btn, 'flex', '')
      }
      hostStylesMutated = true
      lastLayoutSignature = signature
    } finally {
      syncing = false
      observeDom()
    }
  }

  const scheduleSync = (): void => {
    if (disposed || syncing || scheduled) return
    scheduled = true
    const run = (): void => {
      scheduled = false
      rafId = undefined
      timeoutId = undefined
      syncLayout()
    }
    const requestFrame = dom.defaultView?.requestAnimationFrame
    if (typeof requestFrame === 'function') {
      rafId = requestFrame.call(dom.defaultView, run)
    } else {
      timeoutId = setTimeout(run, 16)
    }
  }

  const onMutation = (records?: readonly MutationRecord[]): void => {
    if (disposed || syncing || scheduled) return
    // Fast path: once mounted and visible alongside a live visible anchor, ignore unrelated DOM mutations.
    if (
      button !== null &&
      !button.hidden &&
      currentAnchor !== null &&
      currentParent !== null &&
      isNodeMounted(button) &&
      isNodeMounted(currentAnchor) &&
      !currentAnchor.hidden && currentAnchor.style?.display !== 'none' && currentAnchor.style?.visibility !== 'hidden' &&
      button.parentElement === currentParent &&
      currentAnchor.parentElement === currentParent &&
      !records?.some(({ type, attributeName, target }) => type === 'attributes' && (
        attributeName === 'data-sidebar-collapsed' || attributeName === 'data-sidebar-drawer'
        || target === currentAnchor || target === button || target === currentParent || target.contains?.(currentAnchor)
      ))
    ) {
      return
    }
    scheduleSync()
  }

  let mobileViewport = isCloudComputerMobileViewport(dom)
  const onResize = (): void => {
    const nextMobile = isCloudComputerMobileViewport(dom)
    // 同一断点内由侧栏自身的 ResizeObserver 处理实际宽度变化。
    if (nextMobile === mobileViewport && observedResizeTarget !== null) return
    mobileViewport = nextMobile
    scheduleSync()
  }
  dom.defaultView?.addEventListener('resize', onResize)

  observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(onMutation)
  syncLayout()

  return {
    dispose() {
      if (disposed) return
      disposed = true
      clearScheduledSync()
      observer?.disconnect()
      resizeObserver?.disconnect()
      observedResizeTarget = null
      dom.defaultView?.removeEventListener('resize', onResize)
      unmountButton()
      dom.querySelectorAll<HTMLElement>(`[${CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE}]`).forEach((node) => node.remove())
    },
  }
}

export function createCloudComputerMonitorSvg(dom: Document, size = 18): SVGSVGElement {
  const svg = dom.createElementNS(SVG_NS, 'svg') as unknown as SVGSVGElement
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.9')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const screen = dom.createElementNS(SVG_NS, 'rect')
  screen.setAttribute('x', '3')
  screen.setAttribute('y', '4')
  screen.setAttribute('width', '18')
  screen.setAttribute('height', '12')
  screen.setAttribute('rx', '2.5')
  screen.setAttribute('ry', '2.5')

  const stand = dom.createElementNS(SVG_NS, 'line')
  stand.setAttribute('x1', '12')
  stand.setAttribute('y1', '16')
  stand.setAttribute('x2', '12')
  stand.setAttribute('y2', '20')

  const base = dom.createElementNS(SVG_NS, 'line')
  base.setAttribute('x1', '8')
  base.setAttribute('y1', '20')
  base.setAttribute('x2', '16')
  base.setAttribute('y2', '20')

  svg.append(screen, stand, base)
  return svg
}

function createCloudComputerSidebarButton(
  dom: Document,
  t: CodingNsTranslator,
  onClick: () => void,
): HTMLButtonElement {
  const button = dom.createElement('button')
  button.type = 'button'
  button.setAttribute(CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE, '')
  const label = t('accountBar.manageCloudComputer')
  button.setAttribute('aria-label', label)
  button.title = t('accountBar.manageCloudComputerHint')
  Object.assign(button.style, {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: `${FALLBACK_BUTTON_SIZE_PX}px`,
    height: `${FALLBACK_BUTTON_SIZE_PX}px`,
    padding: '0',
    border: `1px solid ${dshThemeColor.border}`,
    borderRadius: '10px',
    background: 'transparent',
    color: dshThemeColor.labelPrimary,
    cursor: 'pointer',
    boxSizing: 'border-box',
    transition: 'background 120ms ease, border-color 120ms ease',
  })
  button.append(createCloudComputerMonitorSvg(dom, 18))
  button.addEventListener('mouseenter', () => {
    button.style.background = dshThemeColor.surfaceSubtle
  })
  button.addEventListener('mouseleave', () => {
    button.style.background = 'transparent'
  })
  button.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    onClick()
  })
  return button
}

function findNewSessionAnchor(dom: Document): HTMLElement | null {
  const buttons = dom.querySelectorAll<HTMLElement>('button')
  const matches: Array<{ readonly el: HTMLElement; readonly priority: number; readonly visible: boolean; readonly width: number }> = []

  for (const candidate of buttons) {
    if (isInsidePluginOverlay(candidate)) continue
    if (hasAttr(candidate, CLOUD_COMPUTER_SIDEBAR_BUTTON_ATTRIBUTE)) continue

    let priority = 0
    if (hasAttr(candidate, 'data-codingns-new-session-anchor')) {
      priority = 3
    } else {
      const className = typeof candidate.className === 'string' ? candidate.className : ''
      if (NEW_SESSION_CLASS_PATTERN.test(className)) {
        priority = 2
      } else {
        const ariaLabel = candidate.getAttribute('aria-label')?.trim() ?? ''
        const text = candidate.textContent?.trim() ?? ''
        if (NEW_SESSION_LABEL_PATTERN.test(ariaLabel) || NEW_SESSION_LABEL_PATTERN.test(text)) {
          priority = 1
        }
      }
    }
    if (priority === 0) continue

    const visible = isElementVisiblyRendered(dom, candidate)
    const width = readElementWidth(candidate)
    matches.push({ el: candidate, priority, visible, width })
  }

  if (matches.length === 0) return null
  matches.sort((a, b) => {
    // Always prefer visibly rendered anchors over hidden/collapsed desktop duplicates (e.g. mobile drawer portal).
    if (a.visible !== b.visible) return a.visible ? -1 : 1
    if ((a.width > 0) !== (b.width > 0)) return a.width > 0 ? -1 : 1
    return b.priority - a.priority
  })
  return matches[0]!.el
}

function isInsidePluginOverlay(node: HTMLElement): boolean {
  let current: HTMLElement | null = node
  while (current !== null) {
    if (
      hasAttr(current, 'data-codingns-management-panel') ||
      hasAttr(current, 'data-codingns-peer-host-panel') ||
      hasAttr(current, 'data-codingns-cc-panel') ||
      hasAttr(current, 'data-codingns-cc-modal') ||
      hasAttr(current, 'data-codingns-cc-form-dialog') ||
      hasAttr(current, 'data-codingns-cc-install-dialog') ||
      hasAttr(current, 'data-codingns-cc-confirm-dialog')
    ) {
      return true
    }
    current = current.parentElement
  }
  return false
}

function isElementVisiblyRendered(dom: Document, node: HTMLElement): boolean {
  let current: HTMLElement | null = node
  while (current !== null) {
    if (current.hidden || current.getAttribute('aria-hidden') === 'true') return false
    const inlineDisplay = current.style?.display
    const inlineVisibility = current.style?.visibility
    if (inlineDisplay === 'none' || inlineVisibility === 'hidden') return false
    const computedDisplay = readComputedStyleProp(dom, current, 'display')
    if (computedDisplay === 'none') return false
    const computedVisibility = readComputedStyleProp(dom, current, 'visibility')
    if (computedVisibility === 'hidden') return false
    current = current.parentElement
  }
  return true
}

function getElementChildren(parent: HTMLElement): HTMLElement[] {
  const raw = (parent as unknown as { readonly children?: ArrayLike<HTMLElement> }).children
  if (raw === undefined) return []
  return Array.from(raw)
}

function resolveSidebarContainer(rowParent: HTMLElement): HTMLElement {
  const outer = rowParent.parentElement
  if (outer !== null && outer.tagName !== 'BODY' && outer.tagName !== 'HTML') {
    return outer
  }
  return rowParent
}

function isSidebarCollapsed(dom: Document, rowParent: HTMLElement, sidebarContainer: HTMLElement): boolean {
  let collapsedAttr = false
  let drawerMode = false
  let cursor: HTMLElement | null = rowParent
  while (cursor !== null) {
    const collapsed = cursor.getAttribute('data-sidebar-collapsed')
    if (collapsed !== null && collapsed !== 'false') collapsedAttr = true
    const drawer = cursor.getAttribute('data-sidebar-drawer')
    if (drawer !== null && drawer !== 'false') drawerMode = true
    cursor = cursor.parentElement
  }
  // Mobile/narrow drawer retains full expanded width (slides offscreen via transform or mounts as an overlay sheet);
  // keep the monitor icon mounted and visible even when an ancestor shell carries data-sidebar-collapsed.
  if (drawerMode || isCloudComputerMobileViewport(dom)) {
    const width = readElementWidth(sidebarContainer)
    return width > 0 && width < COLLAPSED_SIDEBAR_MAX_WIDTH_PX
  }
  if (collapsedAttr) return true
  const width = readElementWidth(sidebarContainer)
  return width > 0 && width < COLLAPSED_SIDEBAR_MAX_WIDTH_PX
}

function isNodeMounted(node: HTMLElement | null): boolean {
  if (node === null) return false
  if (typeof node.isConnected === 'boolean') return node.isConnected
  return node.parentElement !== null
}

function hasAttr(element: HTMLElement, name: string): boolean {
  return element.getAttribute(name) !== null
}

function setStyleIfChanged(
  element: HTMLElement,
  prop: 'display' | 'flexDirection' | 'alignItems' | 'alignSelf' | 'gap' | 'position' | 'flex' | 'minWidth' | 'width' | 'maxWidth' | 'height' | 'marginRight' | 'boxSizing' | 'borderRadius' | 'top' | 'right',
  value: string,
): void {
  if (element.style[prop] !== value) {
    element.style[prop] = value
  }
}

function captureInlineStyles(element: HTMLElement): SavedInlineStyles {
  return {
    element,
    display: element.style.display ?? '',
    flexDirection: element.style.flexDirection ?? '',
    alignItems: element.style.alignItems ?? '',
    alignSelf: element.style.alignSelf ?? '',
    gap: element.style.gap ?? '',
    position: element.style.position ?? '',
    flex: element.style.flex ?? '',
    minWidth: element.style.minWidth ?? '',
    width: element.style.width ?? '',
    maxWidth: element.style.maxWidth ?? '',
    marginRight: element.style.marginRight ?? '',
    boxSizing: element.style.boxSizing ?? '',
  }
}

function applySavedInlineStyles(saved: SavedInlineStyles): void {
  saved.element.style.display = saved.display
  saved.element.style.flexDirection = saved.flexDirection
  saved.element.style.alignItems = saved.alignItems
  saved.element.style.alignSelf = saved.alignSelf
  saved.element.style.gap = saved.gap
  saved.element.style.position = saved.position
  saved.element.style.flex = saved.flex
  saved.element.style.minWidth = saved.minWidth
  saved.element.style.width = saved.width
  saved.element.style.maxWidth = saved.maxWidth
  saved.element.style.marginRight = saved.marginRight
  saved.element.style.boxSizing = saved.boxSizing
}

function readElementWidth(element: HTMLElement): number {
  const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : null
  if (rect !== null && Number.isFinite(rect.width) && rect.width > 0) return rect.width
  const offsetWidth = (element as unknown as { readonly offsetWidth?: number }).offsetWidth
  return typeof offsetWidth === 'number' && Number.isFinite(offsetWidth) ? offsetWidth : 0
}

function readElementHeight(element: HTMLElement): number {
  const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : null
  if (rect !== null && Number.isFinite(rect.height) && rect.height > 0) return Math.round(rect.height)
  const offsetHeight = (element as unknown as { readonly offsetHeight?: number }).offsetHeight
  return typeof offsetHeight === 'number' && Number.isFinite(offsetHeight) ? Math.round(offsetHeight) : 0
}

function readOffsetTop(element: HTMLElement): number {
  const offsetTop = (element as unknown as { readonly offsetTop?: number }).offsetTop
  return typeof offsetTop === 'number' && Number.isFinite(offsetTop) ? offsetTop : 0
}

function readComputedStyleProp(
  dom: Document,
  element: HTMLElement,
  prop: 'position' | 'borderRadius' | 'marginLeft' | 'marginRight' | 'paddingRight' | 'display' | 'visibility',
): string {
  const getComputed = dom.defaultView?.getComputedStyle
  if (typeof getComputed !== 'function') return element.style[prop] ?? ''
  try {
    return getComputed(element)[prop] ?? ''
  } catch {
    return element.style[prop] ?? ''
  }
}

function readComputedPixel(
  dom: Document,
  element: HTMLElement,
  prop: 'marginLeft' | 'marginRight' | 'paddingRight',
): number {
  const raw = readComputedStyleProp(dom, element, prop)
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function readBorderRadius(dom: Document, anchor: HTMLElement): string {
  const raw = readComputedStyleProp(dom, anchor, 'borderRadius').trim()
  return raw !== '' && raw !== '0px' ? raw : '10px'
}
