import { PEER_HOST_OPEN_EVENT } from './peer-host-connection-button.js'
import { resolveCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'
import { dshThemeColor } from './theme.js'

export interface ManagementPanelTabMountContext {
  readonly document: Document
  readonly overlay: HTMLElement
  readonly headerActions: HTMLElement
  readonly body: HTMLElement
  readonly requestClose: () => void
}

export interface ManagementPanelTabController {
  refresh?(): void
  dispose(): void
}

export interface ManagementPanelTabDefinition {
  readonly id: string
  readonly order?: number
  readonly maxWidth?: string
  readonly label: () => string
  readonly title: () => string
  readonly subtitle: () => string
  readonly closeAriaLabel?: () => string
  readonly closeTitle?: () => string
  readonly mount: (context: ManagementPanelTabMountContext) => ManagementPanelTabController
}

export interface RegisterManagementPanelTabOptions {
  readonly document?: Document
  readonly locale?: CodingNsLocale
  readonly tab: ManagementPanelTabDefinition
}

export interface ManagementPanelTabRegistration {
  dispose(): void
}

interface DocumentHostState {
  readonly dom: Document
  readonly tabs: Map<string, ManagementPanelTabDefinition>
  t: CodingNsTranslator
  overlay: HTMLElement | null
  dialog: HTMLElement | null
  titleEl: HTMLElement | null
  subtitleEl: HTMLElement | null
  closeButton: HTMLButtonElement | null
  tabBar: HTMLElement | null
  tabActions: HTMLElement | null
  body: HTMLElement | null
  activeTabId: string | undefined
  activeController: ManagementPanelTabController | undefined
  onOpenEvent: (event: Event) => void
}

const HOST_BY_DOCUMENT = new WeakMap<Document, DocumentHostState>()

/** Register a tab in the shared per-document management modal host (PeerHost, Cloud Computer, etc.). */
export function registerManagementPanelTab(
  options: RegisterManagementPanelTabOptions,
): ManagementPanelTabRegistration {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) return { dispose() {} }
  const host = ensureDocumentHost(dom, options.locale)
  const tab = options.tab
  const wasActive = host.activeTabId === tab.id
  host.tabs.set(tab.id, tab)

  if (host.overlay !== null) {
    renderTabBar(host)
    if (wasActive || host.activeTabId === undefined) {
      activateTab(host, tab.id)
    }
  }

  let disposed = false
  return {
    dispose() {
      if (disposed) return
      disposed = true
      if (host.tabs.get(tab.id) !== tab) return
      host.tabs.delete(tab.id)

      if (host.activeTabId === tab.id) {
        teardownActiveTab(host)
        host.activeTabId = undefined
      }

      if (host.tabs.size === 0) {
        closeOverlay(host)
        dom.defaultView?.removeEventListener(PEER_HOST_OPEN_EVENT, host.onOpenEvent)
        HOST_BY_DOCUMENT.delete(dom)
        return
      }

      if (host.overlay !== null) {
        renderTabBar(host)
        if (host.activeTabId === undefined) {
          const next = sortedTabs(host)[0]
          if (next !== undefined) activateTab(host, next.id)
        }
      }
    },
  }
}

function ensureDocumentHost(dom: Document, locale?: CodingNsLocale): DocumentHostState {
  const existing = HOST_BY_DOCUMENT.get(dom)
  if (existing !== undefined) {
    if (locale !== undefined) existing.t = resolveCodingNsTranslator(locale)
    return existing
  }
  const state: DocumentHostState = {
    dom,
    tabs: new Map(),
    t: resolveCodingNsTranslator(locale),
    overlay: null,
    dialog: null,
    titleEl: null,
    subtitleEl: null,
    closeButton: null,
    tabBar: null,
    tabActions: null,
    body: null,
    activeTabId: undefined,
    activeController: undefined,
    onOpenEvent: (event: Event) => {
      handleOpenEvent(state, event)
    },
  }
  HOST_BY_DOCUMENT.set(dom, state)
  dom.defaultView?.addEventListener(PEER_HOST_OPEN_EVENT, state.onOpenEvent)
  return state
}

function handleOpenEvent(host: DocumentHostState, event: Event): void {
  const tabs = sortedTabs(host)
  if (tabs.length === 0) return

  const requested = extractRequestedTabId(event)
  const targetId = requested !== undefined && host.tabs.has(requested)
    ? requested
    : host.activeTabId !== undefined && host.tabs.has(host.activeTabId)
      ? host.activeTabId
      : tabs[0]!.id

  const wasOpen = host.overlay !== null
  if (!wasOpen) {
    buildOverlay(host)
    renderTabBar(host)
    activateTab(host, targetId)
    return
  }

  renderTabBar(host)
  if (targetId !== host.activeTabId) {
    activateTab(host, targetId)
    return
  }
  host.activeController?.refresh?.()
}

function extractRequestedTabId(event: Event): string | undefined {
  const detail = (event as { detail?: { tab?: unknown } }).detail
  return typeof detail?.tab === 'string' && detail.tab !== '' ? detail.tab : undefined
}

function sortedTabs(host: DocumentHostState): ManagementPanelTabDefinition[] {
  return [...host.tabs.values()].sort((left, right) => (left.order ?? 50) - (right.order ?? 50))
}

function buildOverlay(host: DocumentHostState): void {
  const { dom } = host
  const overlay = dom.createElement('div')
  overlay.setAttribute('data-codingns-peer-host-panel', '')
  overlay.setAttribute('data-codingns-management-panel', '')
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  Object.assign(overlay.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '9999',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 'max(16px, env(safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right, 0px)) max(16px, env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px))',
    boxSizing: 'border-box',
    background: dshThemeColor.overlay,
  })

  const dialog = dom.createElement('section')
  Object.assign(dialog.style, {
    width: 'min(980px, 100%)',
    maxHeight: '100%',
    overflow: 'auto',
    boxSizing: 'border-box',
    padding: '22px 24px 24px',
    border: `1px solid ${dshThemeColor.border}`,
    borderRadius: '10px',
    background: dshThemeColor.menuBackground,
    color: dshThemeColor.labelPrimary,
    boxShadow: dshThemeColor.prominentShadow,
  })

  const header = dom.createElement('header')
  Object.assign(header.style, {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '16px',
    paddingBottom: '12px',
    borderBottom: `1px solid ${dshThemeColor.border}`,
  })

  const heading = dom.createElement('div')
  Object.assign(heading.style, { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '0' })
  const titleEl = dom.createElement('strong')
  Object.assign(titleEl.style, { fontSize: '18px', lineHeight: '1.35' })
  const subtitleEl = dom.createElement('span')
  Object.assign(subtitleEl.style, { color: dshThemeColor.labelSecondary, fontSize: '12px', lineHeight: '1.5' })
  heading.append(titleEl, subtitleEl)

  const headerActions = dom.createElement('div')
  Object.assign(headerActions.style, { display: 'flex', alignItems: 'center', gap: '6px', flex: '0 0 auto' })
  const tabActions = dom.createElement('div')
  Object.assign(tabActions.style, { display: 'flex', alignItems: 'center', gap: '6px' })

  const closeButton = createCloseButton(dom, host.t, () => closeOverlay(host))
  headerActions.append(tabActions, closeButton)
  header.append(heading, headerActions)

  const tabBar = dom.createElement('div')
  tabBar.setAttribute('data-codingns-management-tabs', '')
  tabBar.setAttribute('role', 'tablist')
  tabBar.setAttribute('aria-label', host.t('managementPanel.tabsAria'))
  Object.assign(tabBar.style, {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '10px 0 4px',
    borderBottom: `1px solid ${dshThemeColor.border}`,
  })

  const body = dom.createElement('div')
  body.setAttribute('data-codingns-management-panel-body', '')

  dialog.append(header, tabBar, body)
  overlay.append(dialog)
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeOverlay(host)
  })
  dom.body.append(overlay)

  host.overlay = overlay
  host.dialog = dialog
  host.titleEl = titleEl
  host.subtitleEl = subtitleEl
  host.closeButton = closeButton
  host.tabBar = tabBar
  host.tabActions = tabActions
  host.body = body
}

function renderTabBar(host: DocumentHostState): void {
  const { dom, tabBar } = host
  if (tabBar === null) return
  clearElement(tabBar)
  const tabs = sortedTabs(host)
  if (tabs.length <= 1) {
    tabBar.hidden = true
    tabBar.style.display = 'none'
    return
  }
  tabBar.hidden = false
  tabBar.style.display = 'flex'
  for (const tab of tabs) {
    const active = tab.id === host.activeTabId
    const button = dom.createElement('button')
    button.type = 'button'
    button.setAttribute('role', 'tab')
    button.setAttribute('data-codingns-management-tab', tab.id)
    button.setAttribute('aria-selected', active ? 'true' : 'false')
    button.textContent = tab.label()
    Object.assign(button.style, {
      minHeight: '30px',
      padding: '0 12px',
      border: `1px solid ${active ? dshThemeColor.accent : dshThemeColor.border}`,
      borderRadius: '6px',
      background: active ? dshThemeColor.accent : dshThemeColor.buttonBackground,
      color: active ? dshThemeColor.primaryForeground : dshThemeColor.labelPrimary,
      cursor: 'pointer',
      fontSize: '12px',
      fontWeight: active ? '600' : '400',
    })
    button.addEventListener('click', () => {
      if (host.activeTabId !== tab.id) {
        activateTab(host, tab.id)
      }
    })
    tabBar.append(button)
  }
}

function activateTab(host: DocumentHostState, tabId: string): void {
  const tab = host.tabs.get(tabId)
  if (tab === undefined || host.overlay === null || host.body === null || host.tabActions === null) return

  teardownActiveTab(host)
  host.activeTabId = tab.id

  const titleText = tab.title()
  const subtitleText = tab.subtitle()
  host.overlay.setAttribute('aria-label', titleText)
  if (host.dialog !== null) {
    host.dialog.style.width = tab.maxWidth ?? 'min(980px, 100%)'
  }
  if (host.titleEl !== null) host.titleEl.textContent = titleText
  if (host.subtitleEl !== null) host.subtitleEl.textContent = subtitleText
  if (host.closeButton !== null) {
    host.closeButton.setAttribute('aria-label', tab.closeAriaLabel?.() ?? host.t('peerHost.closePanel'))
    host.closeButton.title = tab.closeTitle?.() ?? host.t('peerHost.close')
  }

  renderTabBar(host)

  host.activeController = tab.mount({
    document: host.dom,
    overlay: host.overlay,
    headerActions: host.tabActions,
    body: host.body,
    requestClose: () => closeOverlay(host),
  })
}

function teardownActiveTab(host: DocumentHostState): void {
  const controller = host.activeController
  host.activeController = undefined
  try {
    controller?.dispose()
  } catch {
    // Keep panel host resilient if a tab teardown throws during hot unload.
  }
  if (host.tabActions !== null) clearElement(host.tabActions)
  if (host.body !== null) clearElement(host.body)
}

function clearElement(element: HTMLElement): void {
  for (const child of [...element.children]) child.remove()
  element.textContent = ''
}

function closeOverlay(host: DocumentHostState): void {
  teardownActiveTab(host)
  host.overlay?.remove()
  host.overlay = null
  host.dialog = null
  host.titleEl = null
  host.subtitleEl = null
  host.closeButton = null
  host.tabBar = null
  host.tabActions = null
  host.body = null
  host.activeTabId = undefined
}

function createCloseButton(dom: Document, t: CodingNsTranslator, onClick: () => void): HTMLButtonElement {
  const button = dom.createElement('button')
  button.type = 'button'
  button.setAttribute('aria-label', t('peerHost.closePanel'))
  button.title = t('peerHost.close')
  button.addEventListener('click', onClick)
  const createElementNS = dom.createElementNS
  if (typeof createElementNS === 'function') {
    const svg = createElementNS.call(dom, 'http://www.w3.org/2000/svg', 'svg') as SVGSVGElement
    svg.setAttribute('width', '16')
    svg.setAttribute('height', '16')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '2')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    svg.style.display = 'block'
    svg.style.pointerEvents = 'none'
    const path = createElementNS.call(dom, 'http://www.w3.org/2000/svg', 'path') as SVGPathElement
    path.setAttribute('d', 'M6 6l12 12M18 6 6 18')
    svg.append(path)
    button.append(svg)
  } else {
    const fallback = dom.createElement('span')
    fallback.textContent = '×'
    fallback.setAttribute('aria-hidden', 'true')
    button.append(fallback)
  }
  Object.assign(button.style, {
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '34px',
    minWidth: '34px',
    height: '34px',
    minHeight: '34px',
    padding: '0',
    border: `1px solid ${dshThemeColor.menuBorder}`,
    borderRadius: '8px',
    color: dshThemeColor.labelSecondary,
    background: dshThemeColor.buttonBackground,
    boxShadow: dshThemeColor.subtleShadow,
    fontSize: '22px',
    fontWeight: '500',
    lineHeight: '1',
    fontFamily: 'inherit',
    outline: 'none',
    cursor: 'pointer',
    transition: 'background-color 120ms ease, border-color 120ms ease, color 120ms ease',
  })
  return button
}
