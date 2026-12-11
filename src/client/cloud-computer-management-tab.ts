import {
  CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND,
  CLOUD_COMPUTER_DEFAULT_CPUS,
  CLOUD_COMPUTER_DEFAULT_IMAGE,
  CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_RESOLUTION_PRESETS,
  buildCloudComputerDockerRunCommand,
  buildCloudComputerDockerUpgradeCommand,
  deriveCloudComputerVolumePrefix,
  type CloudComputerClientRecord,
  type CloudComputerLocalContainerAction,
  type CloudComputerLocalDockerEnv,
  type CloudComputerScheme,
  type CloudComputerVersionCheckResult,
  type ComputerDesktopAppName,
  type DesktopActionStep,
  type DesktopSessionInfo,
  type SnapshotRecord,
} from '../shared/contracts/cloud-computer.js'
import {
  CloudComputerApiError,
  buildCloudComputerFrameUrl,
  createCloudComputerManagementApi,
  type CloudComputerManagementApi,
} from './cloud-computer-api.js'
import {
  CLOUD_COMPUTER_CLOSE_EVENT,
  CLOUD_COMPUTER_FLOAT_EVENT,
  CLOUD_COMPUTER_OPEN_EVENT,
  createCloudComputerMonitorSvg,
  isCloudComputerMobileViewport,
} from './cloud-computer-sidebar-entry.js'
import type { CodingNsRpcClient } from './features/types.js'
import { resolveCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'
import { dshThemeColor } from './theme.js'

export { CLOUD_COMPUTER_OPEN_EVENT }

export interface CloudComputerManagementPanelController {
  dispose(): void
}

export interface CloudComputerManagementPanelOptions {
  readonly document?: Document
  readonly rpc: CodingNsRpcClient
  readonly api?: CloudComputerManagementApi
  readonly locale?: CodingNsLocale
  readonly pollIntervalMs?: number
  readonly pngPollIntervalMs?: number
  readonly heartbeatIntervalMs?: number
  readonly viewerId?: string
}

type ToolbarPopoverName = 'keyboard' | 'clipboard' | 'sessions' | 'snapshots'

interface CloudComputerUiState {
  computers: readonly CloudComputerClientRecord[]
  selectedComputerId: string | undefined
  sessions: readonly DesktopSessionInfo[]
  sessionsByComputer: Map<string, readonly DesktopSessionInfo[]>
  versionByComputer: Map<string, CloudComputerVersionCheckResult>
  expandedComputers: Set<string>
  knownComputers: Set<string>
  selectedSessionId: string
  snapshots: readonly SnapshotRecord[]
  streamMode: 'mjpeg' | 'png'
  streamSequence: number
  streamSuspended: boolean
  pngSequence: number
  zoom: number
  controlling: boolean
  controlBusy: boolean
  expectedRevision: number | undefined
  sidebarCollapsed: boolean
  activePopover: ToolbarPopoverName | null
  notice: string
  snapshotStatus: string
  disposed: boolean
}

const DEFAULT_POLL_INTERVAL_MS = 2_500
const DEFAULT_PNG_POLL_INTERVAL_MS = 1_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
const FEEDBACK_AUTO_CLEAR_MS = 2_600
const ERROR_TOAST_AUTO_CLEAR_MS = 5_000
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const
const SVG_NS = 'http://www.w3.org/2000/svg'

const CLOUD_COMPUTER_INTERACTION_CSS = `
@keyframes codingnsCcSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes codingnsCcPulseRing {
  0% { transform: scale(0.92); opacity: 0.72; }
  50% { transform: scale(1.16); opacity: 0.22; }
  100% { transform: scale(0.92); opacity: 0.72; }
}
@keyframes codingnsCcProgressSlide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(260%); }
}
[data-codingns-cc-modal] [data-codingns-cc-layout] {
  transition: grid-template-columns 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
[data-codingns-cc-modal] [data-codingns-cc-sidebar] {
  transition: width 240ms cubic-bezier(0.22, 1, 0.36, 1),
    max-height 240ms cubic-bezier(0.22, 1, 0.36, 1),
    padding 240ms cubic-bezier(0.22, 1, 0.36, 1),
    margin-bottom 240ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 180ms ease,
    border-width 180ms ease,
    opacity 180ms ease,
    visibility 0s linear 0s;
}
[data-codingns-cc-modal] [data-codingns-cc-sidebar][data-collapsed="true"] {
  pointer-events: none;
  visibility: hidden;
  transition: width 240ms cubic-bezier(0.22, 1, 0.36, 1),
    max-height 240ms cubic-bezier(0.22, 1, 0.36, 1),
    padding 240ms cubic-bezier(0.22, 1, 0.36, 1),
    margin-bottom 240ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 180ms ease,
    border-width 180ms ease,
    opacity 160ms ease,
    visibility 0s linear 240ms;
}
[data-codingns-cc-modal] [data-codingns-cc-sidebar-inner] {
  transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
  will-change: transform, opacity;
}
[data-codingns-cc-modal][data-mobile="false"] [data-codingns-cc-sidebar][data-collapsed="true"] [data-codingns-cc-sidebar-inner] {
  transform: translateX(-14px);
  opacity: 0;
}
[data-codingns-cc-modal][data-mobile="true"] [data-codingns-cc-sidebar][data-collapsed="true"] [data-codingns-cc-sidebar-inner] {
  transform: translateY(-8px);
  opacity: 0;
}
[data-codingns-cc-modal] [data-codingns-cc-frame-img] {
  transition: filter 240ms ease, transform 240ms ease, opacity 240ms ease;
}
[data-codingns-cc-modal] [data-codingns-cc-canvas][data-restarting="true"] [data-codingns-cc-frame-img] {
  filter: blur(6px) brightness(0.42);
  transform: scale(1.015);
}
[data-codingns-cc-modal] [data-codingns-cc-restart-spinner] {
  animation: codingnsCcSpin 1.1s linear infinite;
}
[data-codingns-cc-modal] [data-codingns-cc-restart-pulse] {
  animation: codingnsCcPulseRing 1.8s ease-in-out infinite;
}
[data-codingns-cc-modal] [data-codingns-cc-restart-bar] {
  animation: codingnsCcProgressSlide 1.35s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}
[data-codingns-cc-modal] button {
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease, transform 90ms ease, opacity 140ms ease, box-shadow 140ms ease;
  outline: none;
  -webkit-tap-highlight-color: transparent;
}
[data-codingns-cc-modal] button:focus-visible,
[data-codingns-cc-modal] [data-codingns-cc-tree-session]:focus-visible {
  outline: 2px solid ${dshThemeColor.accent};
  outline-offset: 2px;
}
[data-codingns-cc-modal] button:disabled {
  cursor: not-allowed !important;
  opacity: 0.45 !important;
  transform: none !important;
}
[data-codingns-cc-modal] button[data-codingns-cc-icon-btn]:active:not(:disabled) {
  background: ${dshThemeColor.activeBackground} !important;
  transform: scale(0.92);
}
[data-codingns-cc-modal] button[data-codingns-cc-btn]:active:not(:disabled) {
  transform: scale(0.96);
}
[data-codingns-cc-modal] button[data-codingns-cc-icon-btn][aria-expanded="true"]:not([data-codingns-cc-sidebar-toggle]) {
  border-color: ${dshThemeColor.accent} !important;
  background: ${dshThemeColor.hoverBackground} !important;
  color: ${dshThemeColor.accent} !important;
}
[data-codingns-cc-modal] button[data-busy="true"] svg {
  animation: codingnsCcSpin 0.75s linear infinite;
}
[data-codingns-cc-modal] [data-codingns-cc-tree-session] {
  transition: background 140ms ease, border-color 140ms ease, transform 90ms ease;
}
[data-codingns-cc-modal] [data-codingns-cc-tree-session]:active {
  background: ${dshThemeColor.activeBackground} !important;
  transform: scale(0.985);
}
[data-codingns-cc-modal] button[data-codingns-cc-tree-toggle]:active {
  transform: scale(0.88);
}
[data-codingns-cc-modal][data-mobile="true"] [data-codingns-cc-toolbar] [data-codingns-cc-control-toggle] {
  min-height: 44px !important;
  padding: 0 16px !important;
  font-size: 14px !important;
  font-weight: 600 !important;
  border-radius: 10px !important;
}
[data-codingns-cc-modal][data-mobile="true"] [data-codingns-cc-zoom-controls] button {
  min-width: 42px !important;
  min-height: 42px !important;
  height: 42px !important;
  border-radius: 10px !important;
  font-size: 13px !important;
}
[data-codingns-cc-modal][data-mobile="true"] [data-codingns-cc-toolbar-actions] button[data-codingns-cc-icon-btn] {
  width: 100% !important;
  min-width: 0 !important;
  min-height: 44px !important;
  height: 44px !important;
  border-radius: 10px !important;
  padding: 0 8px !important;
}
[data-codingns-cc-modal][data-mobile="true"] [data-codingns-cc-toolbar-actions] button[data-codingns-cc-icon-btn] svg {
  width: 20px !important;
  height: 20px !important;
}
[data-codingns-cc-modal][data-mobile="true"] [data-codingns-cc-zoom-controls] svg {
  width: 18px !important;
  height: 18px !important;
}
@media (hover: hover) {
  [data-codingns-cc-modal] button[data-codingns-cc-icon-btn]:hover:not(:disabled):not([data-variant="primary"]) {
    background: ${dshThemeColor.hoverBackground} !important;
    border-color: ${dshThemeColor.labelTertiary} !important;
    color: ${dshThemeColor.labelPrimary} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-icon-btn][data-variant="primary"]:hover:not(:disabled) {
    background: ${dshThemeColor.primaryHoverBackground} !important;
    border-color: ${dshThemeColor.primaryHoverBackground} !important;
    color: ${dshThemeColor.primaryForeground} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-icon-btn][data-codingns-cc-danger]:hover:not(:disabled),
  [data-codingns-cc-modal] button[data-codingns-cc-tree-close-session]:hover:not(:disabled) {
    color: ${dshThemeColor.error} !important;
    border-color: ${dshThemeColor.error} !important;
    background: ${dshThemeColor.diffDeletedBackground} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-btn][data-variant="primary"]:hover:not(:disabled) {
    background: ${dshThemeColor.primaryHoverBackground} !important;
    border-color: ${dshThemeColor.primaryHoverBackground} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-btn][data-variant="secondary"]:hover:not(:disabled) {
    background: ${dshThemeColor.hoverBackground} !important;
    border-color: ${dshThemeColor.labelTertiary} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-btn][data-variant="danger"]:hover:not(:disabled) {
    background: ${dshThemeColor.diffDeletedBackground} !important;
    border-color: ${dshThemeColor.error} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-menu-item]:hover {
    background: ${dshThemeColor.hoverBackground} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-tree-toggle]:hover {
    background: ${dshThemeColor.hoverBackground} !important;
    color: ${dshThemeColor.labelPrimary} !important;
  }
  [data-codingns-cc-modal] button[data-codingns-cc-select]:hover {
    color: ${dshThemeColor.accent} !important;
  }
  [data-codingns-cc-modal] [data-codingns-cc-tree-session][data-active="false"]:hover {
    background: ${dshThemeColor.hoverBackground} !important;
  }
  [data-codingns-cc-modal] [data-codingns-cc-tree-session][data-active="true"]:hover {
    border-color: ${dshThemeColor.accent} !important;
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-codingns-cc-modal] button,
  [data-codingns-cc-modal] [data-codingns-cc-tree-session],
  [data-codingns-cc-modal] [data-codingns-cc-layout],
  [data-codingns-cc-modal] [data-codingns-cc-sidebar],
  [data-codingns-cc-modal] [data-codingns-cc-sidebar-inner] {
    transition: none !important;
    transform: none !important;
  }
  [data-codingns-cc-modal] button[data-busy="true"] svg {
    animation: none !important;
  }
}
`

/** Standalone Cloud Computer management window opened via the sidebar monitor icon. */
export function startCloudComputerManagementPanel(
  options: CloudComputerManagementPanelOptions,
): CloudComputerManagementPanelController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) return { dispose() {} }
  const t = resolveCodingNsTranslator(options.locale)
  const api = options.api ?? createCloudComputerManagementApi(options.rpc)
  let disposed = false
  let overlay: HTMLElement | null = null
  let activeController: {
    refresh(): void
    selectTarget(target: { readonly computerId?: string; readonly sessionId?: string }): void
    dispose(): void
  } | undefined

  const closeModal = (): void => {
    const wasOpen = activeController !== undefined || overlay !== null
    if (activeController !== undefined) {
      const controller = activeController
      activeController = undefined
      controller.dispose()
    }
    if (overlay !== null) {
      overlay.remove()
      overlay = null
    }
    if (wasOpen && !disposed) {
      dom.defaultView?.dispatchEvent(new Event(CLOUD_COMPUTER_CLOSE_EVENT))
    }
  }

  const openModal = (target?: { readonly computerId?: string; readonly sessionId?: string }): void => {
    if (disposed) return
    if (overlay !== null) {
      if (target?.computerId || target?.sessionId) {
        activeController?.selectTarget(target)
      } else {
        activeController?.refresh()
      }
      return
    }
    const modalOverlay = dom.createElement('div')
    modalOverlay.setAttribute('data-codingns-cc-modal', '')
    modalOverlay.setAttribute('role', 'dialog')
    modalOverlay.setAttribute('aria-modal', 'true')
    modalOverlay.setAttribute('aria-label', t('cloudComputer.panelTitle'))
    Object.assign(modalOverlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '9999',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '16px',
      background: 'rgba(15, 23, 42, 0.48)',
      boxSizing: 'border-box',
    })

    const dialog = dom.createElement('div')
    dialog.setAttribute('data-codingns-cc-dialog', '')
    Object.assign(dialog.style, {
      width: 'min(1260px, 100%)',
      height: 'min(860px, 92vh)',
      maxHeight: '94vh',
      display: 'flex',
      flexDirection: 'column',
      padding: '0',
      borderRadius: '12px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.pageBackground,
      color: dshThemeColor.labelPrimary,
      boxShadow: '0 24px 64px rgba(0, 0, 0, 0.28)',
      overflow: 'hidden',
      boxSizing: 'border-box',
    })

    const header = dom.createElement('header')
    header.setAttribute('data-codingns-cc-header', '')
    Object.assign(header.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '10px',
      minWidth: '0',
      minHeight: '51px',
      padding: '12px 14px 10px 14px',
      borderBottom: `1px solid ${dshThemeColor.border}`,
      flex: '0 0 auto',
      boxSizing: 'border-box',
    })

    const headerLeft = dom.createElement('div')
    Object.assign(headerLeft.style, { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' })
    const titleEl = dom.createElement('strong')
    titleEl.textContent = t('cloudComputer.panelTitle')
    titleEl.style.fontSize = '15px'
    headerLeft.append(titleEl)

    const headerActions = dom.createElement('div')
    Object.assign(headerActions.style, { display: 'flex', alignItems: 'center', gap: '6px', flex: '0 0 auto' })

    const closeBtn = iconButton(dom, 'close', t('cloudComputer.closePanel'), () => closeModal())
    closeBtn.setAttribute('data-codingns-cc-close-btn', '')
    closeBtn.title = t('cloudComputer.close')

    header.append(headerLeft, headerActions)

    const body = dom.createElement('div')
    Object.assign(body.style, {
      flex: '1 1 auto',
      minHeight: '0',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
    })

    dialog.append(body)
    const styleEl = dom.createElement('style')
    styleEl.setAttribute('data-codingns-cc-styles', '')
    styleEl.textContent = CLOUD_COMPUTER_INTERACTION_CSS
    modalOverlay.append(styleEl, dialog)
    modalOverlay.addEventListener('click', (event) => {
      if (event.target === modalOverlay) closeModal()
    })
    dom.body.append(modalOverlay)
    overlay = modalOverlay

    activeController = mountCloudComputerWindow({
      dom,
      overlay: modalOverlay,
      dialog,
      header,
      headerLeft,
      headerActions,
      closeBtn,
      body,
      api,
      t,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      pngPollIntervalMs: options.pngPollIntervalMs ?? DEFAULT_PNG_POLL_INTERVAL_MS,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      viewerId: options.viewerId ?? createViewerId(),
      ...(target?.computerId !== undefined ? { initialComputerId: target.computerId } : {}),
      ...(target?.sessionId !== undefined ? { initialSessionId: target.sessionId } : {}),
      requestClose: closeModal,
    })
  }

  const onOpenEvent = (event: Event): void => {
    const detail = (event as { readonly detail?: { readonly computerId?: unknown; readonly sessionId?: unknown } }).detail
    const computerId = typeof detail?.computerId === 'string' && detail.computerId.trim() !== '' ? detail.computerId.trim() : undefined
    const sessionId = typeof detail?.sessionId === 'string' && detail.sessionId.trim() !== '' ? detail.sessionId.trim() : undefined
    openModal(computerId !== undefined || sessionId !== undefined ? { ...(computerId !== undefined ? { computerId } : {}), ...(sessionId !== undefined ? { sessionId } : {}) } : undefined)
  }
  dom.defaultView?.addEventListener(CLOUD_COMPUTER_OPEN_EVENT, onOpenEvent)

  return {
    dispose() {
      if (disposed) return
      disposed = true
      dom.defaultView?.removeEventListener(CLOUD_COMPUTER_OPEN_EVENT, onOpenEvent)
      closeModal()
    },
  }
}

function createViewerId(): string {
  const random = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  return `user:web:${random}`
}

function isSameUserHolder(holderId: string | null, viewerId: string): boolean {
  if (holderId === null) return false
  return holderId === viewerId || holderId === `user:${viewerId}` || `user:${holderId}` === viewerId
}

function mountCloudComputerWindow(params: {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly dialog: HTMLElement
  readonly header: HTMLElement
  readonly headerLeft: HTMLElement
  readonly headerActions: HTMLElement
  readonly closeBtn: HTMLButtonElement
  readonly body: HTMLElement
  readonly api: CloudComputerManagementApi
  readonly t: CodingNsTranslator
  readonly pollIntervalMs: number
  readonly pngPollIntervalMs: number
  readonly heartbeatIntervalMs: number
  readonly viewerId: string
  readonly initialComputerId?: string
  readonly initialSessionId?: string
  readonly requestClose: () => void
}): {
  refresh(): void
  selectTarget(target: { readonly computerId?: string; readonly sessionId?: string }): void
  dispose(): void
} {
  const { dom, overlay, dialog, header, headerLeft, headerActions, closeBtn, body, api, t, viewerId } = params
  const lifetime = new AbortController()
  let sessionPollTimer: ReturnType<typeof setInterval> | undefined
  let pngPollTimer: ReturnType<typeof setInterval> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let noticeAutoClearTimer: ReturnType<typeof setTimeout> | undefined
  let isMobile = isCloudComputerMobileViewport(dom)

  const state: CloudComputerUiState = {
    computers: [],
    selectedComputerId: params.initialComputerId,
    sessions: [],
    sessionsByComputer: new Map(),
    versionByComputer: new Map(),
    expandedComputers: new Set(),
    knownComputers: new Set(),
    selectedSessionId: params.initialSessionId ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID,
    snapshots: [],
    streamMode: 'mjpeg',
    streamSequence: 0,
    streamSuspended: false,
    pngSequence: 0,
    zoom: 1,
    controlling: false,
    controlBusy: false,
    expectedRevision: undefined,
    sidebarCollapsed: isMobile,
    activePopover: null,
    notice: '',
    snapshotStatus: '',
    disposed: false,
  }

  // Left header toggle: collapse / expand the narrow computer list
  const sidebarToggleBtn = iconButton(dom, 'panelLeft', t('cloudComputer.collapseSidebar'), () => {
    state.sidebarCollapsed = !state.sidebarCollapsed
    renderSidebarVisibility()
  })
  sidebarToggleBtn.setAttribute('data-codingns-cc-sidebar-toggle', '')
  sidebarToggleBtn.setAttribute('aria-expanded', 'true')
  headerLeft.insertBefore(sidebarToggleBtn, headerLeft.firstChild)

  // Right header actions: refresh icon, unified "+" add dropdown (Local Install / Manual Pair), close icon
  const refreshBtn = iconButton(dom, 'refresh', t('cloudComputer.refresh'), () => {
    void runWithButtonBusy(refreshBtn, async () => {
      await refreshAll()
      if (!state.disposed && state.selectedComputerId !== undefined) {
        state.streamMode = 'mjpeg'
        syncFrameStream(true)
        renderViewerStatus()
      }
    })
  })
  refreshBtn.setAttribute('data-codingns-cc-refresh-btn', '')

  let addMenuOpen = false
  const addMenuWrap = dom.createElement('div')
  addMenuWrap.setAttribute('data-codingns-cc-add-menu-wrap', '')
  Object.assign(addMenuWrap.style, {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
  })

  const setAddMenuOpen = (open: boolean): void => {
    addMenuOpen = open
    addMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
    addMenu.hidden = !open
    addMenu.style.display = open ? 'flex' : 'none'
  }

  const openPairDialog = (): void => {
    setAddMenuOpen(false)
    setActivePopover(null)
    openComputerDialog({
      dom,
      overlay,
      api,
      t,
      existing: undefined,
      onDone: (created) => {
        if (created !== undefined) {
          state.selectedComputerId = created.id
          state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
          state.controlling = false
          state.expectedRevision = undefined
        }
        void refreshAll()
      },
    })
  }
  const openInstallDialog = (): void => {
    setAddMenuOpen(false)
    setActivePopover(null)
    openLocalInstallDialog({
      dom,
      overlay,
      api,
      t,
      existingCount: state.computers.length,
      onSwitchRemote: () => openPairDialog(),
      onDone: (created) => {
        state.selectedComputerId = created.id
        state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
        state.controlling = false
        state.expectedRevision = undefined
        setNotice(t('cloudComputer.installLocalDone', { name: created.displayName }), 'success', { autoClear: true })
        void refreshAll()
      },
    })
  }

  const addMenuBtn = iconButton(dom, 'plus', t('cloudComputer.addMenuLabel'), () => {
    if (!addMenuOpen) setActivePopover(null)
    setAddMenuOpen(!addMenuOpen)
  }, { primary: true })
  addMenuBtn.setAttribute('data-codingns-cc-add-menu-btn', '')
  addMenuBtn.setAttribute('aria-haspopup', 'menu')
  addMenuBtn.setAttribute('aria-expanded', 'false')

  const addMenu = dom.createElement('div')
  addMenu.setAttribute('data-codingns-cc-add-menu', '')
  addMenu.setAttribute('role', 'menu')
  addMenu.hidden = true
  Object.assign(addMenu.style, {
    position: 'absolute',
    top: 'calc(100% + 6px)',
    right: '0',
    zIndex: '40',
    minWidth: '196px',
    display: 'none',
    flexDirection: 'column',
    gap: '2px',
    padding: '4px',
    borderRadius: '8px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.menuBackground,
    boxShadow: dshThemeColor.prominentShadow,
    boxSizing: 'border-box',
  })

  const createAddMenuItem = (
    icon: CloudComputerIconName,
    label: string,
    hintText: string,
    attr: string,
    onSelect: () => void,
  ): HTMLButtonElement => {
    const item = dom.createElement('button')
    item.type = 'button'
    item.setAttribute('role', 'menuitem')
    item.setAttribute('data-codingns-cc-menu-item', '')
    item.setAttribute(attr, '')
    Object.assign(item.style, {
      display: 'flex',
      alignItems: 'flex-start',
      gap: '8px',
      width: '100%',
      padding: '7px 9px',
      border: 'none',
      borderRadius: '6px',
      background: 'transparent',
      color: dshThemeColor.labelPrimary,
      textAlign: 'left',
      cursor: 'pointer',
      boxSizing: 'border-box',
    })
    const iconWrap = dom.createElement('span')
    Object.assign(iconWrap.style, {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: '1px',
      color: dshThemeColor.labelSecondary,
      flex: '0 0 auto',
    })
    iconWrap.append(createToolbarIconSvg(dom, icon, 14))
    const textCol = dom.createElement('span')
    Object.assign(textCol.style, {
      display: 'flex',
      flexDirection: 'column',
      gap: '2px',
      minWidth: '0',
    })
    const titleSpan = dom.createElement('span')
    titleSpan.textContent = label
    Object.assign(titleSpan.style, {
      fontSize: '12px',
      fontWeight: '600',
      lineHeight: '1.25',
      color: dshThemeColor.labelPrimary,
    })
    const hintSpan = dom.createElement('span')
    hintSpan.textContent = hintText
    Object.assign(hintSpan.style, {
      fontSize: '10.5px',
      lineHeight: '1.3',
      color: dshThemeColor.labelSecondary,
    })
    textCol.append(titleSpan, hintSpan)
    item.append(iconWrap, textCol)
    item.addEventListener('click', (event) => {
      event.stopPropagation()
      onSelect()
    })
    return item
  }

  const installLocalBtn = createAddMenuItem(
    'download',
    t('cloudComputer.addMenuLocal'),
    t('cloudComputer.addMenuLocalHint'),
    'data-codingns-cc-install-btn',
    () => openInstallDialog(),
  )
  const pairBtn = createAddMenuItem(
    'link',
    t('cloudComputer.addMenuManual'),
    t('cloudComputer.addMenuManualHint'),
    'data-codingns-cc-pair-btn',
    () => openPairDialog(),
  )
  addMenu.append(installLocalBtn, pairBtn)
  addMenuWrap.append(addMenuBtn, addMenu)
  headerActions.append(refreshBtn, addMenuWrap, closeBtn)

  const onOverlayClickCloseMenu = (event: Event): void => {
    if (!addMenuOpen) return
    const target = event.target as Node | null
    if (target !== null && typeof addMenuWrap.contains === 'function' && addMenuWrap.contains(target)) {
      return
    }
    setAddMenuOpen(false)
  }
  overlay.addEventListener('click', onOverlayClickCloseMenu)

  // Root panel layout
  const root = dom.createElement('div')
  root.setAttribute('data-codingns-cc-panel', '')
  Object.assign(root.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '0',
    paddingTop: '0',
    flex: '1 1 auto',
    minHeight: '0',
  })

  const noticeBanner = dom.createElement('div')
  noticeBanner.setAttribute('data-codingns-cc-notice', '')
  noticeBanner.setAttribute('role', 'status')
  noticeBanner.setAttribute('aria-live', 'polite')
  noticeBanner.hidden = true
  Object.assign(noticeBanner.style, {
    position: 'fixed',
    top: '24px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: '10020',
    display: 'none',
    alignItems: 'center',
    gap: '8px',
    maxWidth: 'min(480px, calc(100vw - 32px))',
    padding: '8px 14px',
    borderRadius: '8px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.menuBackground,
    color: dshThemeColor.labelPrimary,
    boxShadow: dshThemeColor.prominentShadow,
    fontSize: '12px',
    lineHeight: '1.4',
    cursor: 'pointer',
    boxSizing: 'border-box',
  })
  noticeBanner.addEventListener('click', () => {
    setNotice('')
  })

  const columns = dom.createElement('div')
  columns.setAttribute('data-codingns-cc-layout', '')
  Object.assign(columns.style, {
    display: 'grid',
    gridTemplateColumns: '210px minmax(0, 1fr)',
    gridTemplateRows: 'auto minmax(0, 1fr)',
    gap: '0',
    alignItems: 'stretch',
    flex: '1 1 auto',
    minHeight: '0',
  })

  // Left column: full-height collapsible Cloud Computer + Session tree rail on desktop
  const leftColumn = dom.createElement('aside')
  leftColumn.setAttribute('data-codingns-cc-sidebar', '')
  leftColumn.setAttribute('data-collapsed', 'false')
  Object.assign(leftColumn.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '0',
    width: '210px',
    minWidth: '0',
    maxWidth: '100%',
    minHeight: '0',
    padding: '0',
    border: 'none',
    borderRight: `1px solid ${dshThemeColor.border}`,
    borderRadius: '0',
    background: dshThemeColor.cardBackground,
    overflow: 'hidden',
    boxSizing: 'border-box',
  })
  const sidebarInner = dom.createElement('div')
  sidebarInner.setAttribute('data-codingns-cc-sidebar-inner', '')
  Object.assign(sidebarInner.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '0',
    width: '210px',
    minWidth: '210px',
    flex: '1 1 auto',
    minHeight: '0',
    boxSizing: 'border-box',
  })
  const computersHeader = dom.createElement('div')
  Object.assign(computersHeader.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '6px',
    flex: '0 0 auto',
    minHeight: '50px',
    padding: '12px 12px 8px 12px',
    boxSizing: 'border-box',
  })
  const computersHeading = dom.createElement('strong')
  computersHeading.textContent = t('cloudComputer.computersHeading')
  computersHeading.title = t('cloudComputer.computersHint')
  computersHeading.style.fontSize = '12px'
  computersHeader.append(computersHeading)

  const computersList = dom.createElement('div')
  computersList.setAttribute('data-codingns-cc-computers', '')
  Object.assign(computersList.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    flex: '1 1 auto',
    minHeight: '0',
    overflowY: 'auto',
    padding: '2px 8px 12px 8px',
    boxSizing: 'border-box',
  })
  sidebarInner.append(computersHeader, computersList)
  leftColumn.append(sidebarInner)

  // Right column: empty state OR top icon toolbar + full-height desktop canvas
  const rightColumn = dom.createElement('div')
  rightColumn.setAttribute('data-codingns-cc-main', '')
  Object.assign(rightColumn.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    padding: '10px 14px 12px 14px',
    minWidth: '0',
    minHeight: '0',
    overflowX: 'hidden',
    overflowY: 'auto',
    boxSizing: 'border-box',
  })

  const viewerSection = dom.createElement('section')
  viewerSection.setAttribute('data-codingns-cc-viewer', '')
  Object.assign(viewerSection.style, {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    flex: '1 1 auto',
    minHeight: '0',
  })

  // Top compact icon toolbar (replaces all bottom controls)
  const toolbar = dom.createElement('div')
  toolbar.setAttribute('data-codingns-cc-toolbar', '')
  Object.assign(toolbar.style, {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px',
    padding: '6px 8px',
    borderRadius: '8px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.cardBackground,
  })

  // Toolbar left: unified takeover/release text toggle button + lock status + stream indicator
  const toolbarLeft = dom.createElement('div')
  Object.assign(toolbarLeft.style, { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', minWidth: '0' })
  const controlToggleBtn = styledButton(dom, t('cloudComputer.takeover'), () => {
    if (state.controlBusy) return
    if (state.controlling) {
      void handleRelease()
    } else {
      void handleTakeover()
    }
  }, { primary: true })
  controlToggleBtn.setAttribute('data-codingns-cc-control-toggle', '')
  controlToggleBtn.setAttribute('data-state', 'readonly')
  controlToggleBtn.style.fontWeight = '500'
  controlToggleBtn.style.padding = '0 12px'
  const lockStatusEl = dom.createElement('span')
  lockStatusEl.setAttribute('data-codingns-cc-lock-status', '')
  Object.assign(lockStatusEl.style, {
    fontSize: '11px',
    color: dshThemeColor.labelSecondary,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    maxWidth: '340px',
  })
  const streamModeBadge = dom.createElement('span')
  streamModeBadge.setAttribute('data-codingns-cc-stream-mode', '')
  Object.assign(streamModeBadge.style, {
    fontSize: '10px',
    padding: '2px 6px',
    borderRadius: '999px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.surfaceSubtle,
    color: dshThemeColor.labelSecondary,
  })
  const resolutionBadge = dom.createElement('span')
  resolutionBadge.setAttribute('data-codingns-cc-resolution-badge', '')
  resolutionBadge.hidden = true
  Object.assign(resolutionBadge.style, {
    display: 'none',
    fontSize: '10px',
    padding: '2px 7px',
    borderRadius: '999px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.surfaceSubtle,
    color: dshThemeColor.labelSecondary,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  })
  const retryMjpegBtn = iconButton(dom, 'refresh', t('cloudComputer.switchToMjpeg'), () => {
    state.streamMode = 'mjpeg'
    stopPngPolling()
    syncFrameStream(true)
    renderViewerStatus()
  })
  retryMjpegBtn.setAttribute('data-codingns-cc-retry-mjpeg', '')
  retryMjpegBtn.hidden = true
  retryMjpegBtn.style.display = 'none'

  const zoomControls = dom.createElement('div')
  zoomControls.setAttribute('data-codingns-cc-zoom-controls', '')
  Object.assign(zoomControls.style, {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    flexShrink: '0',
  })
  const zoomOutBtn = iconButton(dom, 'zoomOut', t('cloudComputer.zoomOut'), () => stepZoom(-1))
  zoomOutBtn.setAttribute('data-codingns-cc-zoom-out', '')
  const zoomResetBtn = styledButton(dom, '100%', () => setZoom(1))
  zoomResetBtn.setAttribute('data-codingns-cc-zoom-reset', '')
  zoomResetBtn.title = t('cloudComputer.zoomReset')
  Object.assign(zoomResetBtn.style, {
    minWidth: '48px',
    padding: '0 6px',
    fontVariantNumeric: 'tabular-nums',
    fontSize: '11px',
  })
  const zoomInBtn = iconButton(dom, 'zoomIn', t('cloudComputer.zoomIn'), () => stepZoom(1))
  zoomInBtn.setAttribute('data-codingns-cc-zoom-in', '')
  zoomControls.append(zoomOutBtn, zoomResetBtn, zoomInBtn)

  const statusMetaGroup = dom.createElement('div')
  statusMetaGroup.setAttribute('data-codingns-cc-status-meta', '')
  Object.assign(statusMetaGroup.style, {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    minWidth: '0',
  })
  statusMetaGroup.append(lockStatusEl, resolutionBadge, streamModeBadge, retryMjpegBtn)
  toolbarLeft.append(controlToggleBtn, zoomControls, statusMetaGroup)

  // Toolbar right: quick app icons + popover trigger icons (keyboard, clipboard, sessions, snapshots)
  const toolbarRight = dom.createElement('div')
  toolbarRight.setAttribute('data-codingns-cc-toolbar-actions', '')
  Object.assign(toolbarRight.style, { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' })

  const quickApps = dom.createElement('div')
  quickApps.setAttribute('data-codingns-cc-quick-apps', '')
  Object.assign(quickApps.style, { display: 'flex', alignItems: 'center', gap: '4px' })
  const appButtons: Array<{ app: ComputerDesktopAppName; label: string; button: HTMLButtonElement }> = [
    { app: 'thunar', label: t('cloudComputer.appFiles'), button: iconButton(dom, 'folder', t('cloudComputer.appFiles'), () => { void handleOpenApp('thunar') }) },
    { app: 'terminal', label: t('cloudComputer.appTerminal'), button: iconButton(dom, 'terminal', t('cloudComputer.appTerminal'), () => { void handleOpenApp('terminal') }) },
    { app: 'chromium', label: t('cloudComputer.appBrowser'), button: iconButton(dom, 'browser', t('cloudComputer.appBrowser'), () => { void handleOpenApp('chromium') }) },
  ]
  for (const item of appButtons) {
    item.button.setAttribute('data-codingns-cc-open-app', item.app)
    quickApps.append(item.button)
  }

  const divider = dom.createElement('span')
  Object.assign(divider.style, {
    display: 'inline-block',
    width: '1px',
    height: '18px',
    margin: '0 2px',
    background: dshThemeColor.border,
  })

  const keyboardToolBtn = iconButton(dom, 'keyboard', t('cloudComputer.keyboardTool'), () => togglePopover('keyboard'))
  keyboardToolBtn.setAttribute('data-codingns-cc-tool-keyboard', '')
  keyboardToolBtn.setAttribute('aria-expanded', 'false')

  const clipboardToolBtn = iconButton(dom, 'clipboard', t('cloudComputer.clipboardHeading'), () => togglePopover('clipboard'))
  clipboardToolBtn.setAttribute('data-codingns-cc-tool-clipboard', '')
  clipboardToolBtn.setAttribute('aria-expanded', 'false')

  const sessionsToolBtn = iconButton(dom, 'sessions', t('cloudComputer.sessionsHeading'), () => togglePopover('sessions'))
  sessionsToolBtn.setAttribute('data-codingns-cc-tool-sessions', '')
  sessionsToolBtn.setAttribute('aria-expanded', 'false')
  const sessionsBadge = createToolbarCountBadge(dom)
  sessionsToolBtn.append(sessionsBadge)

  const snapshotsToolBtn = iconButton(dom, 'snapshots', t('cloudComputer.snapshotsHeading'), () => togglePopover('snapshots'))
  snapshotsToolBtn.setAttribute('data-codingns-cc-tool-snapshots', '')
  snapshotsToolBtn.setAttribute('aria-expanded', 'false')
  const snapshotsBadge = createToolbarCountBadge(dom)
  snapshotsToolBtn.append(snapshotsBadge)

  const floatMinimizeBtn = iconButton(dom, 'pip', t('cloudComputer.floatMinimize'), () => {
    if (state.selectedComputerId === undefined) return
    const computer = state.computers.find((item) => item.id === state.selectedComputerId)
    const session = currentSession()
    const detail = {
      computerId: state.selectedComputerId,
      computerName: computer?.displayName ?? state.selectedComputerId,
      computerStatus: computer?.status ?? 'ready',
      desktopSessionId: state.selectedSessionId,
      desktopSessionName: session?.name ?? state.selectedSessionId,
      lock: session?.lock ?? null,
    }
    const event = typeof CustomEvent === 'function'
      ? new CustomEvent(CLOUD_COMPUTER_FLOAT_EVENT, { detail })
      : Object.assign(new Event(CLOUD_COMPUTER_FLOAT_EVENT), { detail })
    dom.defaultView?.dispatchEvent(event)
    params.requestClose()
  })
  floatMinimizeBtn.setAttribute('data-codingns-cc-pip-btn', '')

  toolbarRight.append(quickApps, divider, keyboardToolBtn, clipboardToolBtn, sessionsToolBtn, snapshotsToolBtn, floatMinimizeBtn)
  toolbar.append(toolbarLeft, toolbarRight)

  // Floating popover host anchored right below the top icon toolbar
  const popoverHost = dom.createElement('div')
  popoverHost.setAttribute('data-codingns-cc-popover-host', '')
  popoverHost.hidden = true
  Object.assign(popoverHost.style, {
    position: 'absolute',
    top: 'calc(100% + 6px)',
    right: '0',
    zIndex: '20',
    width: 'min(420px, 100%)',
    maxHeight: '360px',
    overflowY: 'auto',
    padding: '10px',
    borderRadius: '8px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.cardBackground,
    boxShadow: '0 12px 32px rgba(0, 0, 0, 0.22)',
    display: 'none',
    flexDirection: 'column',
    gap: '8px',
    boxSizing: 'border-box',
  })

  // Popover 1: Keyboard & Text Input
  const keyboardPopover = dom.createElement('div')
  keyboardPopover.setAttribute('data-codingns-cc-popover', 'keyboard')
  Object.assign(keyboardPopover.style, { display: 'none', flexDirection: 'column', gap: '8px' })
  const keyboardTitle = dom.createElement('strong')
  keyboardTitle.textContent = t('cloudComputer.keyboardTool')
  keyboardTitle.style.fontSize = '12px'
  const inputToolbar = dom.createElement('div')
  Object.assign(inputToolbar.style, { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' })
  const textInput = dom.createElement('input')
  textInput.type = 'text'
  textInput.placeholder = t('cloudComputer.textInputPlaceholder')
  textInput.setAttribute('data-codingns-cc-text-input', '')
  Object.assign(textInput.style, {
    flex: '1 1 160px',
    minHeight: '30px',
    padding: '4px 8px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.inputBackground,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
  })
  const submitTextInput = (): void => {
    const value = textInput.value
    if (value === '' || sendTextBtn.disabled) return
    textInput.value = ''
    void runWithButtonBusy(sendTextBtn, () => sendDesktopSteps([{ action: 'type', text: value }]))
  }
  textInput.addEventListener('keydown', (event) => {
    const keyEvent = event as KeyboardEvent
    if (keyEvent.key === 'Enter') {
      keyEvent.preventDefault()
      submitTextInput()
    }
  })
  const sendTextBtn = styledButton(dom, t('cloudComputer.sendText'), submitTextInput, { primary: true })
  sendTextBtn.setAttribute('data-codingns-cc-send-text', '')
  const sendEnterBtn = styledButton(dom, t('cloudComputer.sendEnter'), () => {
    void runWithButtonBusy(sendEnterBtn, () => sendDesktopSteps([{ action: 'key', key: 'Return' }]))
  })
  sendEnterBtn.setAttribute('data-codingns-cc-key-enter', '')
  const sendEscBtn = styledButton(dom, t('cloudComputer.sendEscape'), () => {
    void runWithButtonBusy(sendEscBtn, () => sendDesktopSteps([{ action: 'key', key: 'Escape' }]))
  })
  sendEscBtn.setAttribute('data-codingns-cc-key-esc', '')
  inputToolbar.append(textInput, sendTextBtn, sendEnterBtn, sendEscBtn)
  keyboardPopover.append(keyboardTitle, inputToolbar)

  // Popover 2: Clipboard
  const clipboardPopover = dom.createElement('div')
  clipboardPopover.setAttribute('data-codingns-cc-popover', 'clipboard')
  clipboardPopover.setAttribute('data-codingns-cc-clipboard', '')
  Object.assign(clipboardPopover.style, { display: 'none', flexDirection: 'column', gap: '8px' })
  const clipboardTitle = dom.createElement('strong')
  clipboardTitle.textContent = t('cloudComputer.clipboardHeading')
  clipboardTitle.style.fontSize = '12px'
  const clipboardGroup = dom.createElement('div')
  Object.assign(clipboardGroup.style, { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' })
  const clipboardInput = dom.createElement('input')
  clipboardInput.type = 'text'
  clipboardInput.placeholder = t('cloudComputer.clipboardPlaceholder')
  clipboardInput.setAttribute('data-codingns-cc-clipboard-input', '')
  Object.assign(clipboardInput.style, {
    flex: '1 1 160px',
    minHeight: '30px',
    padding: '4px 8px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.inputBackground,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
  })
  const clipboardReadBtn = styledButton(dom, t('cloudComputer.clipboardRead'), () => {
    void runWithButtonBusy(clipboardReadBtn, () => handleReadClipboard())
  })
  clipboardReadBtn.setAttribute('data-codingns-cc-clipboard-read', '')
  const clipboardWriteBtn = styledButton(dom, t('cloudComputer.clipboardWrite'), () => {
    void runWithButtonBusy(clipboardWriteBtn, () => handleWriteClipboard())
  }, { primary: true })
  clipboardWriteBtn.setAttribute('data-codingns-cc-clipboard-write', '')
  clipboardGroup.append(clipboardInput, clipboardReadBtn, clipboardWriteBtn)
  clipboardPopover.append(clipboardTitle, clipboardGroup)

  // Popover 3: Desktop Sessions
  const sessionsPopover = dom.createElement('div')
  sessionsPopover.setAttribute('data-codingns-cc-popover', 'sessions')
  Object.assign(sessionsPopover.style, { display: 'none', flexDirection: 'column', gap: '8px' })
  const sessionsHeader = dom.createElement('div')
  Object.assign(sessionsHeader.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' })
  const sessionsTitle = dom.createElement('strong')
  sessionsTitle.textContent = t('cloudComputer.sessionsHeading')
  sessionsTitle.style.fontSize = '12px'
  const newSessionRow = dom.createElement('div')
  Object.assign(newSessionRow.style, { display: 'flex', alignItems: 'center', gap: '6px' })
  const newSessionInput = dom.createElement('input')
  newSessionInput.type = 'text'
  newSessionInput.placeholder = t('cloudComputer.newSessionNamePlaceholder')
  newSessionInput.setAttribute('data-codingns-cc-new-session-name', '')
  Object.assign(newSessionInput.style, {
    width: '140px',
    minHeight: '28px',
    padding: '2px 6px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.inputBackground,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
  })
  const newSessionBtn = styledButton(dom, t('cloudComputer.newSession'), () => {
    void runWithButtonBusy(newSessionBtn, () => handleCreateSession())
  })
  newSessionBtn.setAttribute('data-codingns-cc-create-session', '')
  newSessionRow.append(newSessionInput, newSessionBtn)
  sessionsHeader.append(sessionsTitle, newSessionRow)
  const sessionsList = dom.createElement('div')
  sessionsList.setAttribute('data-codingns-cc-sessions', '')
  Object.assign(sessionsList.style, { display: 'flex', flexDirection: 'column', gap: '6px' })
  sessionsPopover.append(sessionsHeader, sessionsList)

  // Popover 4: Snapshots
  const snapshotsPopover = dom.createElement('div')
  snapshotsPopover.setAttribute('data-codingns-cc-popover', 'snapshots')
  Object.assign(snapshotsPopover.style, { display: 'none', flexDirection: 'column', gap: '8px' })
  const snapshotsHeader = dom.createElement('div')
  Object.assign(snapshotsHeader.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' })
  const snapshotsTitle = dom.createElement('strong')
  snapshotsTitle.textContent = t('cloudComputer.snapshotsHeading')
  snapshotsTitle.style.fontSize = '12px'
  const newSnapshotRow = dom.createElement('div')
  Object.assign(newSnapshotRow.style, { display: 'flex', alignItems: 'center', gap: '6px' })
  const snapshotNameInput = dom.createElement('input')
  snapshotNameInput.type = 'text'
  snapshotNameInput.placeholder = t('cloudComputer.snapshotNamePlaceholder')
  snapshotNameInput.setAttribute('data-codingns-cc-snapshot-name', '')
  Object.assign(snapshotNameInput.style, {
    width: '140px',
    minHeight: '28px',
    padding: '2px 6px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.inputBackground,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
  })
  const createSnapshotBtn = styledButton(dom, t('cloudComputer.createSnapshot'), () => {
    void runWithButtonBusy(createSnapshotBtn, () => handleCreateSnapshot())
  })
  createSnapshotBtn.setAttribute('data-codingns-cc-create-snapshot', '')
  newSnapshotRow.append(snapshotNameInput, createSnapshotBtn)
  snapshotsHeader.append(snapshotsTitle, newSnapshotRow)
  const snapshotStatusEl = dom.createElement('div')
  snapshotStatusEl.setAttribute('data-codingns-cc-snapshot-status', '')
  snapshotStatusEl.hidden = true
  snapshotStatusEl.style.fontSize = '11px'
  snapshotStatusEl.style.color = dshThemeColor.labelSecondary
  const snapshotsList = dom.createElement('div')
  snapshotsList.setAttribute('data-codingns-cc-snapshots', '')
  Object.assign(snapshotsList.style, { display: 'flex', flexDirection: 'column', gap: '6px' })
  snapshotsPopover.append(snapshotsHeader, snapshotStatusEl, snapshotsList)

  popoverHost.append(keyboardPopover, clipboardPopover, sessionsPopover, snapshotsPopover)
  toolbar.append(popoverHost)

  // Large unobstructed live desktop canvas
  const canvas = dom.createElement('div')
  canvas.setAttribute('data-codingns-cc-canvas', '')
  canvas.setAttribute('tabindex', '0')
  Object.assign(canvas.style, {
    position: 'relative',
    width: '100%',
    flex: '1 1 auto',
    minHeight: '0',
    borderRadius: '8px',
    overflow: 'hidden',
    border: `1px solid ${dshThemeColor.border}`,
    background: '#101418',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    outline: 'none',
  })

  const frameImg = dom.createElement('img') as HTMLImageElement
  frameImg.setAttribute('data-codingns-cc-frame-img', '')
  frameImg.alt = t('cloudComputer.streamHeading')
  frameImg.draggable = false
  frameImg.hidden = true
  Object.assign(frameImg.style, {
    display: 'none',
    width: 'auto',
    maxWidth: '100%',
    height: 'auto',
    maxHeight: '100%',
    objectFit: 'contain',
    userSelect: 'none',
  })

  const emptyViewerMsg = dom.createElement('p')
  emptyViewerMsg.setAttribute('data-codingns-cc-empty-viewer', '')
  emptyViewerMsg.textContent = t('cloudComputer.noComputerSelected')
  Object.assign(emptyViewerMsg.style, { color: dshThemeColor.labelSecondary, fontSize: '12px', margin: '24px' })

  // Animated overlay shown over the canvas during restart / snapshot switch
  const restartOverlay = dom.createElement('div')
  restartOverlay.setAttribute('data-codingns-cc-restart-overlay', '')
  restartOverlay.hidden = true
  Object.assign(restartOverlay.style, {
    position: 'absolute',
    inset: '0',
    zIndex: '4',
    display: 'none',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '12px',
    padding: '20px',
    background: 'rgba(12, 16, 22, 0.72)',
    backdropFilter: 'blur(6px)',
    color: '#f3f6fa',
    textAlign: 'center',
    pointerEvents: 'auto',
    transition: 'opacity 200ms ease',
  })

  const restartIconWrap = dom.createElement('div')
  Object.assign(restartIconWrap.style, {
    position: 'relative',
    width: '56px',
    height: '56px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  })
  const restartPulseRing = dom.createElement('div')
  restartPulseRing.setAttribute('data-codingns-cc-restart-pulse', '')
  Object.assign(restartPulseRing.style, {
    position: 'absolute',
    inset: '0',
    borderRadius: '999px',
    border: `2px solid ${dshThemeColor.accent}`,
    boxShadow: `0 0 18px ${dshThemeColor.accent}`,
  })
  const restartSpinRing = dom.createElement('div')
  restartSpinRing.setAttribute('data-codingns-cc-restart-spinner', '')
  Object.assign(restartSpinRing.style, {
    position: 'absolute',
    inset: '4px',
    borderRadius: '999px',
    border: '2.5px solid rgba(255, 255, 255, 0.16)',
    borderTopColor: dshThemeColor.accent,
  })
  const restartMonitorIcon = createCloudComputerMonitorSvg(dom, 22)
  restartMonitorIcon.style.color = '#f3f6fa'
  restartIconWrap.append(restartPulseRing, restartSpinRing, restartMonitorIcon)

  const restartOverlayTitle = dom.createElement('div')
  restartOverlayTitle.setAttribute('data-codingns-cc-restart-title', '')
  Object.assign(restartOverlayTitle.style, {
    fontSize: '14px',
    fontWeight: '600',
    color: '#f3f6fa',
    letterSpacing: '0.01em',
  })
  const restartOverlayDetail = dom.createElement('div')
  restartOverlayDetail.setAttribute('data-codingns-cc-restart-detail', '')
  Object.assign(restartOverlayDetail.style, {
    fontSize: '12px',
    color: 'rgba(243, 246, 250, 0.78)',
    maxWidth: '340px',
    lineHeight: '1.45',
  })
  const restartProgressTrack = dom.createElement('div')
  Object.assign(restartProgressTrack.style, {
    width: '188px',
    height: '4px',
    borderRadius: '999px',
    background: 'rgba(255, 255, 255, 0.14)',
    overflow: 'hidden',
    position: 'relative',
  })
  const restartProgressBar = dom.createElement('div')
  restartProgressBar.setAttribute('data-codingns-cc-restart-bar', '')
  Object.assign(restartProgressBar.style, {
    width: '42%',
    height: '100%',
    borderRadius: '999px',
    background: dshThemeColor.accent,
  })
  restartProgressTrack.append(restartProgressBar)
  restartOverlay.append(restartIconWrap, restartOverlayTitle, restartOverlayDetail, restartProgressTrack)

  canvas.append(frameImg, emptyViewerMsg, restartOverlay)

  viewerSection.append(toolbar, canvas)

  const emptyStateCard = dom.createElement('section')
  emptyStateCard.setAttribute('data-codingns-cc-empty-state', '')
  Object.assign(emptyStateCard.style, {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '10px',
    minHeight: '300px',
    flex: '1 1 auto',
    padding: '28px 20px',
    borderRadius: '8px',
    border: `1px dashed ${dshThemeColor.border}`,
    background: dshThemeColor.cardBackground,
    textAlign: 'center',
  })
  const emptyStateIcon = createCloudComputerMonitorSvg(dom, 32)
  emptyStateIcon.style.color = dshThemeColor.labelSecondary
  const emptyStateText = dom.createElement('p')
  emptyStateText.textContent = t('cloudComputer.noComputerSelected')
  Object.assign(emptyStateText.style, {
    margin: '0',
    color: dshThemeColor.labelSecondary,
    fontSize: '13px',
    lineHeight: '1.5',
  })
  const emptyStateActions = dom.createElement('div')
  Object.assign(emptyStateActions.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: '8px',
    marginTop: '2px',
  })
  const emptyStateInstallBtn = styledButton(dom, t('cloudComputer.installLocal'), () => {
    openInstallDialog()
  }, { primary: true })
  emptyStateInstallBtn.setAttribute('data-codingns-cc-empty-install-btn', '')
  const emptyStatePairBtn = styledButton(dom, t('cloudComputer.addComputer'), () => {
    pairBtn.click()
  })
  emptyStatePairBtn.setAttribute('data-codingns-cc-empty-pair-btn', '')
  emptyStateActions.append(emptyStateInstallBtn, emptyStatePairBtn)
  emptyStateCard.append(emptyStateIcon, emptyStateText, emptyStateActions)

  viewerSection.hidden = true
  viewerSection.style.display = 'none'

  rightColumn.append(emptyStateCard, viewerSection)
  columns.append(leftColumn, header, rightColumn)
  root.append(noticeBanner, columns)
  body.append(root)

  const popoverEntries: ReadonlyArray<{
    readonly name: ToolbarPopoverName
    readonly button: HTMLButtonElement
    readonly panel: HTMLElement
  }> = [
    { name: 'keyboard', button: keyboardToolBtn, panel: keyboardPopover },
    { name: 'clipboard', button: clipboardToolBtn, panel: clipboardPopover },
    { name: 'sessions', button: sessionsToolBtn, panel: sessionsPopover },
    { name: 'snapshots', button: snapshotsToolBtn, panel: snapshotsPopover },
  ]

  function setActivePopover(next: ToolbarPopoverName | null): void {
    state.activePopover = next
    const open = next !== null
    popoverHost.hidden = !open
    popoverHost.style.display = open ? 'flex' : 'none'
    for (const entry of popoverEntries) {
      const isActive = entry.name === next
      entry.panel.hidden = !isActive
      entry.panel.style.display = isActive ? 'flex' : 'none'
      entry.button.setAttribute('aria-expanded', isActive ? 'true' : 'false')
      entry.button.style.borderColor = isActive ? dshThemeColor.accent : dshThemeColor.border
      entry.button.style.background = isActive ? dshThemeColor.surfaceSubtle : dshThemeColor.buttonBackground
    }
  }

  function togglePopover(name: ToolbarPopoverName): void {
    setActivePopover(state.activePopover === name ? null : name)
  }

  function renderSidebarVisibility(): void {
    const collapsed = state.sidebarCollapsed
    leftColumn.hidden = collapsed
    leftColumn.style.display = 'flex'
    leftColumn.setAttribute('aria-hidden', collapsed ? 'true' : 'false')
    leftColumn.setAttribute('data-collapsed', collapsed ? 'true' : 'false')
    ;(leftColumn as HTMLElement & { inert?: boolean }).inert = collapsed
    sidebarToggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
    const label = collapsed ? t('cloudComputer.expandSidebar') : t('cloudComputer.collapseSidebar')
    sidebarToggleBtn.setAttribute('aria-label', label)
    sidebarToggleBtn.title = label

    if (isMobile) {
      columns.style.gridTemplateColumns = 'minmax(0, 1fr)'
      columns.style.gridTemplateRows = 'auto auto minmax(0, 1fr)'
      header.style.gridColumn = '1'
      header.style.gridRow = '1'
      leftColumn.style.gridColumn = '1'
      leftColumn.style.gridRow = '2'
      leftColumn.style.width = '100%'
      leftColumn.style.maxHeight = collapsed ? '0px' : '44vh'
      leftColumn.style.padding = collapsed ? '0 8px' : '8px'
      leftColumn.style.marginBottom = collapsed ? '0px' : '8px'
      leftColumn.style.border = collapsed ? '0px solid transparent' : `1px solid ${dshThemeColor.border}`
      leftColumn.style.borderRight = collapsed ? '0px solid transparent' : `1px solid ${dshThemeColor.border}`
      leftColumn.style.opacity = collapsed ? '0' : '1'
      rightColumn.style.gridColumn = '1'
      rightColumn.style.gridRow = '3'
    } else {
      columns.style.gridTemplateColumns = collapsed ? '0px minmax(0, 1fr)' : '210px minmax(0, 1fr)'
      columns.style.gridTemplateRows = 'auto minmax(0, 1fr)'
      leftColumn.style.gridColumn = '1'
      leftColumn.style.gridRow = '1 / -1'
      leftColumn.style.width = collapsed ? '0px' : '210px'
      leftColumn.style.maxHeight = 'none'
      leftColumn.style.padding = '0'
      leftColumn.style.marginBottom = '0'
      leftColumn.style.border = 'none'
      leftColumn.style.borderRight = collapsed ? '0px solid transparent' : `1px solid ${dshThemeColor.border}`
      leftColumn.style.opacity = collapsed ? '0' : '1'
      header.style.gridColumn = '2'
      header.style.gridRow = '1'
      rightColumn.style.gridColumn = '2'
      rightColumn.style.gridRow = '2'
    }
  }

  function applyResponsiveLayout(): void {
    const nextMobile = isCloudComputerMobileViewport(dom)
    const switchedToMobile = !isMobile && nextMobile
    isMobile = nextMobile
    overlay.setAttribute('data-mobile', isMobile ? 'true' : 'false')
    root.setAttribute('data-mobile', isMobile ? 'true' : 'false')

    // Mobile view hides install/pair controls: view & operate existing computers only.
    if (isMobile && addMenuOpen) {
      setAddMenuOpen(false)
    }
    addMenuWrap.hidden = isMobile
    addMenuWrap.style.display = isMobile ? 'none' : 'inline-flex'
    emptyStateActions.hidden = isMobile
    emptyStateActions.style.display = isMobile ? 'none' : 'flex'
    emptyStateText.textContent = isMobile
      ? t('cloudComputer.mobileNoComputers')
      : t('cloudComputer.noComputerSelected')

    if (isMobile) {
      Object.assign(overlay.style, { padding: '0' })
      Object.assign(dialog.style, {
        width: '100%',
        height: '100%',
        maxHeight: '100dvh',
        borderRadius: '0',
        padding: '8px 10px',
      })
      body.style.overflow = 'auto'
      Object.assign(columns.style, { gap: '0' })
      Object.assign(header.style, {
        minHeight: '',
        padding: '0 0 8px 0',
        marginBottom: '8px',
      })
      Object.assign(leftColumn.style, {
        gap: '8px',
        borderRadius: '8px',
        overflow: 'hidden',
        overflowY: 'auto',
      })
      Object.assign(sidebarInner.style, {
        width: '100%',
        minWidth: '0',
        gap: '8px',
      })
      Object.assign(computersHeader.style, {
        minHeight: '',
        padding: '0',
      })
      Object.assign(computersList.style, {
        padding: '0',
        overflowY: 'visible',
      })
      Object.assign(rightColumn.style, {
        padding: '0',
        overflowX: 'visible',
        overflowY: 'visible',
      })
      // Mobile bottom action dock: canvas on top, large thumb-friendly action buttons at the bottom
      canvas.style.order = '1'
      toolbar.style.order = '2'
      toolbar.setAttribute('data-placement', 'bottom')
      Object.assign(toolbar.style, {
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: '10px',
        padding: '10px 10px max(10px, env(safe-area-inset-bottom))',
        borderRadius: '12px',
      })
      Object.assign(toolbarLeft.style, {
        width: '100%',
        justifyContent: 'space-between',
        gap: '8px',
      })
      controlToggleBtn.style.flex = '1 1 120px'
      Object.assign(statusMetaGroup.style, {
        width: '100%',
        justifyContent: 'flex-start',
        gap: '6px',
      })
      Object.assign(toolbarRight.style, {
        display: 'grid',
        gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
        gap: '8px',
        width: '100%',
      })
      quickApps.style.display = 'contents'
      divider.style.display = 'none'
      Object.assign(popoverHost.style, {
        top: 'auto',
        bottom: 'calc(100% + 8px)',
        left: '0',
        right: '0',
        width: '100%',
        maxHeight: '55vh',
      })
      lockStatusEl.style.display = 'none'
      canvas.style.minHeight = '220px'
      if (switchedToMobile) {
        state.sidebarCollapsed = true
      }
    } else {
      Object.assign(overlay.style, { padding: '16px' })
      Object.assign(dialog.style, {
        width: 'min(1260px, 100%)',
        height: 'min(860px, 92vh)',
        maxHeight: '94vh',
        borderRadius: '12px',
        padding: '0',
      })
      body.style.overflow = 'hidden'
      Object.assign(columns.style, { gap: '0' })
      Object.assign(header.style, {
        minHeight: '51px',
        padding: '12px 14px 10px 14px',
        marginBottom: '0',
      })
      Object.assign(leftColumn.style, {
        gap: '0',
        borderRadius: '0',
        overflow: 'hidden',
        overflowY: 'hidden',
      })
      Object.assign(sidebarInner.style, {
        width: '210px',
        minWidth: '210px',
        gap: '0',
      })
      Object.assign(computersHeader.style, {
        minHeight: '50px',
        padding: '12px 12px 8px 12px',
      })
      Object.assign(computersList.style, {
        padding: '2px 8px 12px 8px',
        overflowY: 'auto',
      })
      Object.assign(rightColumn.style, {
        padding: '10px 14px 12px 14px',
        overflowX: 'hidden',
        overflowY: 'auto',
      })
      canvas.style.order = ''
      toolbar.style.order = ''
      toolbar.setAttribute('data-placement', 'top')
      Object.assign(toolbar.style, {
        flexDirection: 'row',
        alignItems: 'center',
        gap: '8px',
        padding: '6px 8px',
        borderRadius: '8px',
      })
      Object.assign(toolbarLeft.style, {
        width: '',
        justifyContent: 'flex-start',
        gap: '8px',
      })
      controlToggleBtn.style.flex = ''
      Object.assign(statusMetaGroup.style, {
        width: '',
        justifyContent: 'flex-start',
        gap: '6px',
      })
      Object.assign(toolbarRight.style, {
        display: 'flex',
        gridTemplateColumns: '',
        gap: '4px',
        width: '',
      })
      quickApps.style.display = 'flex'
      divider.style.display = 'inline-block'
      Object.assign(popoverHost.style, {
        top: 'calc(100% + 6px)',
        bottom: 'auto',
        left: 'auto',
        right: '0',
        width: 'min(420px, 100%)',
        maxHeight: '360px',
      })
      lockStatusEl.style.display = ''
      canvas.style.minHeight = '0'
    }
    applyCanvasZoom(false)
    renderSidebarVisibility()
  }

  function applyCanvasZoom(preserveCenter = true): void {
    const zoom = state.zoom
    const prevScrollW = canvas.scrollWidth || 0
    const prevScrollH = canvas.scrollHeight || 0
    const prevClientW = canvas.clientWidth || 0
    const prevClientH = canvas.clientHeight || 0
    const prevCenterX = prevScrollW > 0 ? (canvas.scrollLeft + prevClientW / 2) / prevScrollW : 0.5
    const prevCenterY = prevScrollH > 0 ? (canvas.scrollTop + prevClientH / 2) / prevScrollH : 0.5

    canvas.setAttribute('data-zoom', String(zoom))
    const pct = `${Math.round(zoom * 100)}%`
    zoomResetBtn.textContent = pct
    zoomResetBtn.title = t('cloudComputer.zoomReset')
    zoomOutBtn.disabled = zoom <= ZOOM_STEPS[0]
    zoomInBtn.disabled = zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!

    if (zoom > 1) {
      Object.assign(canvas.style, {
        overflow: 'auto',
        alignItems: 'flex-start',
        justifyContent: 'flex-start',
        touchAction: 'pan-x pan-y',
      })
      Object.assign(frameImg.style, {
        width: pct,
        maxWidth: 'none',
        height: 'auto',
        maxHeight: 'none',
        flexShrink: '0',
      })
      if (preserveCenter && canvas.clientWidth > 0 && canvas.scrollWidth > canvas.clientWidth) {
        canvas.scrollLeft = Math.max(0, Math.round(prevCenterX * canvas.scrollWidth - canvas.clientWidth / 2))
        canvas.scrollTop = Math.max(0, Math.round(prevCenterY * canvas.scrollHeight - canvas.clientHeight / 2))
      }
    } else if (zoom < 1) {
      Object.assign(canvas.style, {
        overflow: 'hidden',
        alignItems: 'center',
        justifyContent: 'center',
        touchAction: '',
      })
      Object.assign(frameImg.style, {
        width: pct,
        maxWidth: pct,
        height: 'auto',
        maxHeight: pct,
        flexShrink: '',
      })
    } else {
      Object.assign(canvas.style, {
        overflow: 'hidden',
        alignItems: 'center',
        justifyContent: 'center',
        touchAction: '',
      })
      Object.assign(frameImg.style, {
        width: isMobile ? '100%' : 'auto',
        maxWidth: '100%',
        height: 'auto',
        maxHeight: '100%',
        flexShrink: '',
      })
    }
  }

  function setZoom(nextZoom: number): void {
    const clamped = Math.max(ZOOM_STEPS[0], Math.min(ZOOM_STEPS[ZOOM_STEPS.length - 1]!, nextZoom))
    if (clamped === state.zoom) return
    state.zoom = clamped
    applyCanvasZoom(true)
  }

  function stepZoom(direction: -1 | 1): void {
    if (direction > 0) {
      const next = ZOOM_STEPS.find((step) => step > state.zoom + 0.001)
      if (next !== undefined) setZoom(next)
      return
    }
    for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
      if (ZOOM_STEPS[i]! < state.zoom - 0.001) {
        setZoom(ZOOM_STEPS[i]!)
        return
      }
    }
  }

  // Live desktop stream fallback + interaction events
  frameImg.addEventListener('error', () => {
    if (state.disposed || state.selectedComputerId === undefined || state.streamSuspended) return
    if (state.streamMode === 'mjpeg') {
      state.streamMode = 'png'
      renderViewerStatus()
      syncFrameStream()
    }
  })

  canvas.addEventListener('click', (event) => {
    if (state.activePopover !== null) setActivePopover(null)
    if (!state.controlling) return
    if (typeof canvas.focus === 'function') canvas.focus()
    const ratio = computeNormalizedPoint(event as MouseEvent, frameImg, canvas)
    if (ratio === null) return
    const point = toSessionPoint(ratio, currentSession())
    void sendDesktopSteps([{ action: 'click', x: point.x, y: point.y, button: 'left' }])
  })

  canvas.addEventListener('dblclick', (event) => {
    if (!state.controlling) return
    const ratio = computeNormalizedPoint(event as MouseEvent, frameImg, canvas)
    if (ratio === null) return
    const point = toSessionPoint(ratio, currentSession())
    void sendDesktopSteps([{ action: 'double_click', x: point.x, y: point.y, button: 'left' }])
  })

  canvas.addEventListener('contextmenu', (event) => {
    if (!state.controlling) return
    event.preventDefault()
    const ratio = computeNormalizedPoint(event as MouseEvent, frameImg, canvas)
    if (ratio === null) return
    const point = toSessionPoint(ratio, currentSession())
    void sendDesktopSteps([{ action: 'right_click', x: point.x, y: point.y }])
  })

  canvas.addEventListener('wheel', (event) => {
    if (!state.controlling) return
    event.preventDefault()
    const wheelEvent = event as WheelEvent
    const ratio = computeNormalizedPoint(wheelEvent, frameImg, canvas)
    if (ratio === null) return
    const point = toSessionPoint(ratio, currentSession())
    const dx = wheelEvent.deltaX || 0
    const dy = wheelEvent.deltaY || 0
    const direction: 'up' | 'down' | 'left' | 'right' = Math.abs(dx) > Math.abs(dy)
      ? (dx > 0 ? 'right' : 'left')
      : (dy > 0 ? 'down' : 'up')
    const amount = Math.max(1, Math.round(Math.max(Math.abs(dx), Math.abs(dy)) / 40))
    void sendDesktopSteps([{
      action: 'scroll',
      x: point.x,
      y: point.y,
      direction,
      amount,
    }])
  })

  canvas.addEventListener('keydown', (event) => {
    if (!state.controlling) return
    const keyEvent = event as KeyboardEvent
    const mapped = mapKeyboardEventToStep(keyEvent)
    if (mapped === null) return
    keyEvent.preventDefault()
    void sendDesktopSteps([mapped])
  })

  async function runWithButtonBusy<T>(button: HTMLButtonElement, fn: () => Promise<T>): Promise<T | undefined> {
    if (button.disabled || button.getAttribute('data-busy') === 'true') return undefined
    const prevDisabled = button.disabled
    button.disabled = true
    button.setAttribute('data-busy', 'true')
    try {
      return await fn()
    } finally {
      button.removeAttribute('data-busy')
      if (!state.disposed) {
        button.disabled = prevDisabled
        renderViewerStatus()
      }
    }
  }

  function clearNoticeTimer(): void {
    if (noticeAutoClearTimer !== undefined) {
      clearTimeout(noticeAutoClearTimer)
      noticeAutoClearTimer = undefined
    }
  }

  function setNotice(
    message: string,
    tone: 'info' | 'success' | 'error' = 'info',
    options?: { readonly autoClear?: boolean },
  ): void {
    clearNoticeTimer()
    state.notice = message
    noticeBanner.textContent = message
    const visible = message !== ''
    noticeBanner.hidden = !visible
    noticeBanner.style.display = visible ? 'inline-flex' : 'none'
    noticeBanner.setAttribute('data-tone', tone)
    noticeBanner.style.background = dshThemeColor.menuBackground
    if (tone === 'error') {
      noticeBanner.style.borderColor = dshThemeColor.error
      noticeBanner.style.color = dshThemeColor.error
    } else if (tone === 'success') {
      noticeBanner.style.borderColor = dshThemeColor.success
      noticeBanner.style.color = dshThemeColor.success
    } else {
      noticeBanner.style.borderColor = dshThemeColor.border
      noticeBanner.style.color = dshThemeColor.labelPrimary
    }
    const shouldAutoClear = options?.autoClear ?? true
    if (visible && shouldAutoClear) {
      const delayMs = tone === 'error' ? ERROR_TOAST_AUTO_CLEAR_MS : FEEDBACK_AUTO_CLEAR_MS
      noticeAutoClearTimer = setTimeout(() => {
        noticeAutoClearTimer = undefined
        if (!state.disposed && state.notice === message) {
          setNotice('')
        }
      }, delayMs)
    }
  }

  function setSnapshotStatus(message: string): void {
    state.snapshotStatus = message
    snapshotStatusEl.textContent = message
    snapshotStatusEl.hidden = message === ''
    if (message !== '') {
      setNotice(message, 'info', { autoClear: true })
    }
  }

  function setCanvasTransitionOverlay(
    content: { readonly title: string; readonly detail: string } | null,
  ): void {
    if (content === null) {
      canvas.removeAttribute('data-restarting')
      restartOverlay.hidden = true
      restartOverlay.style.display = 'none'
      restartOverlayTitle.textContent = ''
      restartOverlayDetail.textContent = ''
      return
    }
    canvas.setAttribute('data-restarting', 'true')
    canvas.scrollLeft = 0
    canvas.scrollTop = 0
    restartOverlayTitle.textContent = content.title
    restartOverlayDetail.textContent = content.detail
    restartOverlay.hidden = false
    restartOverlay.style.display = 'flex'
  }

  async function waitForFreshFrameOrTimeout(minVisibleMs: number, startedAt: number): Promise<void> {
    if (params.pollIntervalMs <= 0 || state.disposed) return
    const frameLoaded = new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        frameImg.removeEventListener('load', done)
        frameImg.removeEventListener('error', done)
        resolve()
      }
      const timer = setTimeout(done, 1_200)
      frameImg.addEventListener('load', done, { once: true })
      frameImg.addEventListener('error', done, { once: true })
    })
    const remainingMin = Math.max(0, minVisibleMs - (Date.now() - startedAt))
    const minWait = remainingMin > 0
      ? new Promise<void>((resolve) => setTimeout(resolve, remainingMin))
      : Promise.resolve()
    await Promise.all([frameLoaded, minWait])
  }

  function stopPngPolling(): void {
    if (pngPollTimer !== undefined) {
      clearInterval(pngPollTimer)
      pngPollTimer = undefined
    }
  }

  function startPngPolling(): void {
    stopPngPolling()
    if (state.disposed || state.selectedComputerId === undefined) return
    const updatePngFrame = (): void => {
      if (state.disposed || state.selectedComputerId === undefined || state.streamMode !== 'png') return
      state.pngSequence += 1
      frameImg.src = buildCloudComputerFrameUrl({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        mode: 'png',
        cacheBust: state.pngSequence,
      })
    }
    updatePngFrame()
    if (params.pngPollIntervalMs > 0) {
      pngPollTimer = setInterval(updatePngFrame, params.pngPollIntervalMs)
    }
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  function startHeartbeat(): void {
    stopHeartbeat()
    if (state.disposed || !state.controlling || params.heartbeatIntervalMs <= 0) return
    heartbeatTimer = setInterval(() => {
      if (state.disposed || !state.controlling || state.selectedComputerId === undefined) return
      void api.heartbeatLock({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        actorType: 'user',
        actorId: viewerId,
        actorLabel: 'Browser User',
        ...(state.expectedRevision !== undefined ? { expectedRevision: state.expectedRevision } : {}),
        activity: true,
      }).then((lock) => {
        if (!state.disposed && state.controlling) state.expectedRevision = lock.revision
      }).catch((error) => {
        void handleControlError(error)
      })
    }, params.heartbeatIntervalMs)
  }

  let activeStreamKey = ''

  function syncFrameStream(force = false): void {
    if (state.selectedComputerId === undefined) {
      activeStreamKey = ''
      stopPngPolling()
      frameImg.removeAttribute('src')
      frameImg.hidden = true
      frameImg.style.display = 'none'
      emptyViewerMsg.hidden = false
      return
    }
    const nextKey = `${state.selectedComputerId}\u0000${state.selectedSessionId}\u0000${state.streamMode}`
    if (!force && activeStreamKey === nextKey) return
    activeStreamKey = nextKey
    frameImg.hidden = false
    frameImg.style.display = 'block'
    emptyViewerMsg.hidden = true
    if (state.streamMode === 'png') {
      startPngPolling()
      return
    }
    stopPngPolling()
    state.streamSequence += 1
    frameImg.src = buildCloudComputerFrameUrl({
      computerId: state.selectedComputerId,
      sessionId: state.selectedSessionId,
      mode: 'mjpeg',
      fps: 5,
      cacheBust: state.streamSequence,
    })
  }

  function currentSession(): DesktopSessionInfo | undefined {
    return state.sessions.find((item) => item.id === state.selectedSessionId) ?? state.sessions[0]
  }

  function downgradeControl(reasonHolder: string): void {
    const wasControlling = state.controlling
    state.controlling = false
    stopHeartbeat()
    renderViewerStatus()
    if (wasControlling) {
      setNotice(t('cloudComputer.lockAutoDowngraded', { holder: reasonHolder }))
    }
  }

  function syncLockStateFromSessions(): void {
    const session = currentSession()
    const lock = session?.lock
    if (lock === undefined) return
    if (state.controlling) {
      const takenByOtherActor =
        lock.mode !== 'user' ||
        (lock.holderId !== null && !isSameUserHolder(lock.holderId, viewerId)) ||
        (state.expectedRevision !== undefined && lock.revision > state.expectedRevision)
      if (takenByOtherActor) {
        downgradeControl(lock.holderLabel ?? lock.holderId ?? 'Agent')
        return
      }
      state.expectedRevision = lock.revision
    }
  }

  async function handleControlError(error: unknown): Promise<void> {
    if (error instanceof CloudComputerApiError && (
      error.code === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED ||
      error.code === CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH
    )) {
      await refreshSelectedComputerDetails()
      const holder = currentSession()?.lock.holderLabel ?? 'Another controller'
      downgradeControl(holder)
      return
    }
    setNotice(error instanceof Error ? error.message : String(error), 'error')
  }

  async function handleTakeover(): Promise<void> {
    if (state.selectedComputerId === undefined || state.controlBusy) return
    state.controlBusy = true
    setNotice('')
    renderViewerStatus()
    try {
      const lock = await api.takeoverLock({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        actorType: 'user',
        actorId: viewerId,
        actorLabel: 'Browser User',
      })
      state.controlling = true
      state.expectedRevision = lock.revision
      startHeartbeat()
      await refreshSelectedComputerDetails()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      state.controlBusy = false
      renderViewerStatus()
    }
  }

  async function handleRelease(): Promise<void> {
    if (state.selectedComputerId === undefined || state.controlBusy) return
    state.controlBusy = true
    renderViewerStatus()
    try {
      await api.releaseLock({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        actorType: 'user',
        actorId: viewerId,
        ...(state.expectedRevision !== undefined ? { expectedRevision: state.expectedRevision } : {}),
      })
    } catch (error) {
      if (!(error instanceof CloudComputerApiError && error.code === CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH)) {
        setNotice(error instanceof Error ? error.message : String(error), 'error')
      }
    } finally {
      state.controlling = false
      state.controlBusy = false
      stopHeartbeat()
      await refreshSelectedComputerDetails()
      renderViewerStatus()
    }
  }

  async function sendDesktopSteps(steps: readonly DesktopActionStep[]): Promise<void> {
    if (!state.controlling || state.selectedComputerId === undefined) return
    try {
      const res = await api.desktopAct({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        actorType: 'user',
        actorId: viewerId,
        actorLabel: 'Browser User',
        ...(state.expectedRevision !== undefined ? { expectedRevision: state.expectedRevision } : {}),
        steps,
      })
      if (res.lock !== undefined) {
        state.expectedRevision = res.lock.revision
        renderViewerStatus()
      }
    } catch (error) {
      await handleControlError(error)
    }
  }

  async function handleOpenApp(app: ComputerDesktopAppName): Promise<void> {
    if (!state.controlling || state.selectedComputerId === undefined) return
    const item = appButtons.find((entry) => entry.app === app)
    const run = async (): Promise<void> => {
      try {
        const res = await api.openApp({
          computerId: state.selectedComputerId!,
          sessionId: state.selectedSessionId,
          actorType: 'user',
          actorId: viewerId,
          actorLabel: 'Browser User',
          ...(state.expectedRevision !== undefined ? { expectedRevision: state.expectedRevision } : {}),
          app,
        })
        if (res.lock !== undefined) state.expectedRevision = res.lock.revision
        renderViewerStatus()
        if (item !== undefined) {
          setNotice(t('cloudComputer.actionAppOpened', { app: item.label }), 'success', { autoClear: true })
        }
      } catch (error) {
        await handleControlError(error)
      }
    }
    if (item !== undefined) {
      await runWithButtonBusy(item.button, run)
    } else {
      await run()
    }
  }

  async function handleReadClipboard(): Promise<void> {
    if (state.selectedComputerId === undefined) return
    try {
      const result = await api.readClipboard(state.selectedComputerId, state.selectedSessionId)
      clipboardInput.value = result.text
      setNotice(t('cloudComputer.actionClipboardRead'), 'success', { autoClear: true })
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  async function handleWriteClipboard(): Promise<void> {
    if (!state.controlling || state.selectedComputerId === undefined) return
    try {
      const res = await api.writeClipboard({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        actorType: 'user',
        actorId: viewerId,
        actorLabel: 'Browser User',
        ...(state.expectedRevision !== undefined ? { expectedRevision: state.expectedRevision } : {}),
        text: clipboardInput.value,
      })
      if (res.lock !== undefined) {
        state.expectedRevision = res.lock.revision
        renderViewerStatus()
      }
      setNotice(t('cloudComputer.actionClipboardWritten'), 'success', { autoClear: true })
    } catch (error) {
      await handleControlError(error)
    }
  }

  async function handleCreateSession(): Promise<void> {
    if (state.selectedComputerId === undefined) return
    const name = newSessionInput.value.trim()
    newSessionInput.value = ''
    try {
      const created = await api.createSession(state.selectedComputerId, {
        ...(name !== '' ? { name } : {}),
      })
      state.selectedSessionId = created.id
      state.controlling = false
      stopHeartbeat()
      await refreshSelectedComputerDetails()
      syncFrameStream()
      renderViewerStatus()
      setNotice(t('cloudComputer.actionSessionCreated', { name: created.name }), 'success', { autoClear: true })
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  async function handleCloseSession(sessionId: string, computerId = state.selectedComputerId): Promise<void> {
    if (computerId === undefined) return
    try {
      await api.closeSession(computerId, sessionId)
      if (state.selectedComputerId === computerId && state.selectedSessionId === sessionId) {
        state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
        state.controlling = false
        stopHeartbeat()
      }
      if (computerId === state.selectedComputerId) {
        await refreshSelectedComputerDetails()
      } else {
        await refreshComputerSessions(computerId)
        renderComputers()
      }
      syncFrameStream()
      renderViewerStatus()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  async function handleCreateSnapshot(): Promise<void> {
    if (state.selectedComputerId === undefined) return
    const name = snapshotNameInput.value.trim() || `snap-${Date.now().toString(36)}`
    snapshotNameInput.value = ''
    try {
      const created = await api.createSnapshot(state.selectedComputerId, { name })
      await refreshSelectedComputerDetails()
      setNotice(t('cloudComputer.actionSnapshotCreated', { name: created.name }), 'success', { autoClear: true })
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  async function handleJumpSnapshot(snapshot: SnapshotRecord): Promise<void> {
    const computerId = state.selectedComputerId
    if (computerId === undefined) return
    const confirmed = await openConfirmDialog({
      dom,
      overlay,
      title: t('cloudComputer.jumpSnapshot'),
      message: t('cloudComputer.confirmJumpSnapshot', { name: snapshot.name }),
      confirmLabel: t('cloudComputer.jumpSnapshot'),
      cancelLabel: t('cloudComputer.close'),
    })
    if (!confirmed || state.disposed) return

    setSnapshotStatus(t('cloudComputer.jumpingSnapshot', { name: snapshot.name }))
    const isSelected = state.selectedComputerId === computerId
    const startedAt = Date.now()
    if (isSelected) {
      state.streamSuspended = true
      setCanvasTransitionOverlay({
        title: t('cloudComputer.snapshotJumpOverlayTitle', { name: snapshot.name }),
        detail: t('cloudComputer.snapshotJumpOverlayDetail'),
      })
    }
    try {
      await api.jumpSnapshot(computerId, snapshot.id)
      state.controlling = false
      stopHeartbeat()
      setSnapshotStatus(t('cloudComputer.jumpedSnapshot', { name: snapshot.name }))
      await refreshSelectedComputerDetails()
      if (!state.disposed && state.selectedComputerId === computerId) {
        state.streamSuspended = false
        state.streamMode = 'mjpeg'
        syncFrameStream(true)
        renderViewerStatus()
        await waitForFreshFrameOrTimeout(500, startedAt)
      }
    } catch (error) {
      setSnapshotStatus('')
      setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      if (isSelected) {
        state.streamSuspended = false
        if (!state.disposed) setCanvasTransitionOverlay(null)
      }
    }
  }

  async function handleDeleteSnapshot(snapshot: SnapshotRecord): Promise<void> {
    const computerId = state.selectedComputerId
    if (computerId === undefined) return
    const confirmed = await openConfirmDialog({
      dom,
      overlay,
      title: t('cloudComputer.deleteSnapshot'),
      message: t('cloudComputer.confirmDeleteSnapshot', { name: snapshot.name }),
      confirmLabel: t('cloudComputer.deleteSnapshot'),
      cancelLabel: t('cloudComputer.close'),
    })
    if (!confirmed || state.disposed) return

    try {
      await api.deleteSnapshot(computerId, snapshot.id)
      await refreshSelectedComputerDetails()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  function renderComputers(): void {
    clearChildren(computersList)
    if (state.computers.length === 0) {
      const empty = dom.createElement('p')
      empty.textContent = t('cloudComputer.emptyComputers')
      Object.assign(empty.style, { margin: '4px 0', color: dshThemeColor.labelSecondary, fontSize: '12px' })
      computersList.append(empty)
      return
    }

    for (const record of state.computers) {
      const selected = record.id === state.selectedComputerId
      const expanded = state.expandedComputers.has(record.id)
      const treeGroup = dom.createElement('div')
      treeGroup.setAttribute('data-codingns-cc-tree-group', record.id)
      Object.assign(treeGroup.style, {
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        padding: '6px',
        borderRadius: '8px',
        border: `1px solid ${selected ? dshThemeColor.border : 'transparent'}`,
        background: selected ? dshThemeColor.surfaceSubtle : 'transparent',
      })

      const card = dom.createElement('article')
      card.setAttribute('data-codingns-cc-card', record.id)
      card.setAttribute('data-selected', selected ? 'true' : 'false')
      Object.assign(card.style, {
        display: 'flex',
        flexDirection: 'column',
        gap: '3px',
        padding: '2px 2px 4px',
      })

      const topRow = dom.createElement('div')
      Object.assign(topRow.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px', minWidth: '0' })

      const treeToggleBtn = dom.createElement('button')
      treeToggleBtn.type = 'button'
      treeToggleBtn.setAttribute('data-codingns-cc-tree-toggle', record.id)
      treeToggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
      treeToggleBtn.setAttribute('aria-label', t('cloudComputer.toggleSessionsTree'))
      treeToggleBtn.title = t('cloudComputer.toggleSessionsTree')
      Object.assign(treeToggleBtn.style, {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '18px',
        height: '18px',
        padding: '0',
        border: 'none',
        borderRadius: '4px',
        background: 'transparent',
        color: dshThemeColor.labelSecondary,
        cursor: 'pointer',
        flex: '0 0 auto',
      })
      treeToggleBtn.append(createToolbarIconSvg(dom, expanded ? 'chevronDown' : 'chevronRight', 13))
      treeToggleBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        if (state.expandedComputers.has(record.id)) {
          state.expandedComputers.delete(record.id)
        } else {
          state.expandedComputers.add(record.id)
          if (!state.sessionsByComputer.has(record.id)) {
            void refreshComputerSessions(record.id).then(() => renderComputers())
          }
        }
        renderComputers()
      })

      const computerIcon = createCloudComputerMonitorSvg(dom, 14)
      computerIcon.style.color = selected ? dshThemeColor.accent : dshThemeColor.labelSecondary
      computerIcon.style.flex = '0 0 auto'

      const selectBtn = dom.createElement('button')
      selectBtn.type = 'button'
      selectBtn.setAttribute('data-codingns-cc-select', record.id)
      selectBtn.textContent = record.displayName
      selectBtn.title = record.displayName
      Object.assign(selectBtn.style, {
        border: 'none',
        padding: '0',
        background: 'transparent',
        color: dshThemeColor.labelPrimary,
        fontWeight: '600',
        fontSize: '12.5px',
        cursor: 'pointer',
        textAlign: 'left',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        minWidth: '0',
        flex: '1 1 auto',
      })
      selectBtn.addEventListener('click', () => {
        state.expandedComputers.add(record.id)
        if (state.selectedComputerId === record.id) {
          if (isMobile) {
            state.sidebarCollapsed = true
            renderSidebarVisibility()
          } else {
            renderComputers()
          }
          return
        }
        state.selectedComputerId = record.id
        state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
        state.controlling = false
        setActivePopover(null)
        stopHeartbeat()
        if (isMobile) {
          state.sidebarCollapsed = true
          renderSidebarVisibility()
        }
        renderComputers()
        syncFrameStream()
        renderViewerStatus()
        void refreshSelectedComputerDetails()
      })
      topRow.append(treeToggleBtn, computerIcon, selectBtn)

      if (record.localDocker) {
        const localBadge = dom.createElement('span')
        localBadge.setAttribute('data-codingns-cc-local-badge', '')
        localBadge.textContent = t('cloudComputer.localBadge')
        localBadge.title = record.localDocker.containerName
        Object.assign(localBadge.style, {
          padding: '1px 5px',
          borderRadius: '999px',
          fontSize: '9px',
          flex: '0 0 auto',
          border: `1px solid ${dshThemeColor.border}`,
          background: dshThemeColor.surfaceSubtle,
          color: dshThemeColor.labelSecondary,
        })
        topRow.append(localBadge)
      }

      if (record.isDefault) {
        const badge = dom.createElement('span')
        badge.setAttribute('data-codingns-cc-default-badge', '')
        badge.textContent = t('cloudComputer.defaultBadge')
        Object.assign(badge.style, {
          padding: '1px 5px',
          borderRadius: '999px',
          fontSize: '9px',
          flex: '0 0 auto',
          background: dshThemeColor.accent,
          color: dshThemeColor.primaryForeground,
        })
        topRow.append(badge)
      }

      const versionInfo = state.versionByComputer.get(record.id)
      const displayVersion = record.daemonVersion ?? versionInfo?.currentVersion ?? null
      const meta = dom.createElement('div')
      meta.setAttribute('data-codingns-cc-card-meta', record.id)
      const metaParts = [`${record.host}:${record.port}`]
      if (record.status !== 'ready') {
        metaParts.push(computerStatusText(record.status, t))
      }
      if (displayVersion) {
        metaParts.push(`v${displayVersion}`)
      }
      meta.textContent = metaParts.join(' · ')
      meta.title = `${record.scheme}://${record.host}:${record.port}${displayVersion ? ` (v${displayVersion})` : ''}`
      Object.assign(meta.style, {
        color: dshThemeColor.labelSecondary,
        fontSize: '10px',
        paddingLeft: '22px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      })

      card.append(topRow, meta)
      if (versionInfo?.updateAvailable === true) {
        const updateRow = dom.createElement('div')
        Object.assign(updateRow.style, { paddingLeft: '22px', marginTop: '1px' })
        const updateBadge = dom.createElement('button')
        updateBadge.type = 'button'
        updateBadge.setAttribute('data-codingns-cc-update-badge', record.id)
        updateBadge.textContent = t('cloudComputer.versionUpdateBadge', { version: versionInfo.latestVersion })
        Object.assign(updateBadge.style, {
          padding: '1px 6px',
          borderRadius: '999px',
          fontSize: '9.5px',
          fontWeight: '600',
          border: `1px solid ${dshThemeColor.accent}`,
          background: dshThemeColor.surfaceSubtle,
          color: dshThemeColor.accent,
          cursor: 'pointer',
        })
        updateBadge.addEventListener('click', () => {
          openUpgradeDialog(record)
        })
        updateRow.append(updateBadge)
        card.append(updateRow)
      }
      if (record.lastErrorCode) {
        const err = dom.createElement('div')
        err.textContent = t('cloudComputer.lastError', { message: record.lastErrorCode })
        Object.assign(err.style, { color: dshThemeColor.error, fontSize: '10px', paddingLeft: '22px' })
        card.append(err)
      }

      const actions = dom.createElement('div')
      Object.assign(actions.style, { display: 'flex', alignItems: 'center', gap: '4px', paddingLeft: '22px', marginTop: '2px' })
      if (!record.isDefault) {
        const setDefaultBtn = iconButton(dom, 'star', t('cloudComputer.setDefault'), () => {
          void runWithButtonBusy(setDefaultBtn, async () => {
            try {
              await api.setDefault(record.id)
              await refreshAll()
              setNotice(t('cloudComputer.actionSetDefaultDone', { name: record.displayName }), 'success', { autoClear: true })
            } catch (e) {
              setNotice(errorText(e), 'error')
            }
          })
        }, { compact: true })
        setDefaultBtn.setAttribute('data-codingns-cc-set-default', record.id)
        actions.append(setDefaultBtn)
      }
      const checkBtn = iconButton(dom, 'pulse', t('cloudComputer.checkHealth'), () => {
        void runWithButtonBusy(checkBtn, async () => {
          try {
            const updated = await api.check(record.id)
            await refreshAll()
            setNotice(
              t('cloudComputer.actionHealthChecked', {
                name: updated.displayName,
                status: computerStatusText(updated.status, t),
              }),
              updated.status === 'ready' ? 'success' : 'error',
              { autoClear: updated.status === 'ready' },
            )
          } catch (e) {
            setNotice(errorText(e), 'error')
          }
        })
      }, { compact: true })
      checkBtn.setAttribute('data-codingns-cc-check', record.id)
      const requestDeleteComputer = (target: CloudComputerClientRecord): void => {
        setActivePopover(null)
        void openDeleteComputerDialog({
          dom,
          overlay,
          record: target,
          t,
        }).then(async (choice) => {
          if (choice === null || state.disposed) return
          await api.remove(target.id, {
            ...(choice.removeContainer ? { removeContainer: true } : {}),
            ...(choice.removeVolumes ? { removeVolumes: true } : {}),
          })
          state.sessionsByComputer.delete(target.id)
          state.versionByComputer.delete(target.id)
          state.expandedComputers.delete(target.id)
          state.knownComputers.delete(target.id)
          if (state.selectedComputerId === target.id) {
            state.selectedComputerId = undefined
            state.controlling = false
            stopHeartbeat()
          }
          setNotice(t('cloudComputer.actionRemoved', { name: target.displayName }), 'success', { autoClear: true })
          await refreshAll()
        }).catch((e) => setNotice(errorText(e), 'error'))
      }

      if (record.localDocker) {
        const isStopped = record.status === 'unreachable'
        const localAction: CloudComputerLocalContainerAction = isStopped ? 'start' : 'stop'
        const localActionLabel = isStopped ? t('cloudComputer.localStart') : t('cloudComputer.localStop')
        const powerBtn = iconButton(dom, isStopped ? 'play' : 'stop', localActionLabel, () => {
          void runWithButtonBusy(powerBtn, async () => {
            try {
              await api.controlLocal(record.id, localAction)
              await refreshAll()
              if (!state.disposed && localAction === 'start' && state.selectedComputerId === record.id) {
                state.streamMode = 'mjpeg'
                syncFrameStream(true)
                renderViewerStatus()
              }
              setNotice(
                t(
                  localAction === 'start'
                    ? 'cloudComputer.actionContainerStarted'
                    : 'cloudComputer.actionContainerStopped',
                  { name: record.displayName },
                ),
                'success',
                { autoClear: true },
              )
            } catch (e) {
              setNotice(errorText(e), 'error')
            }
          })
        }, { compact: true })
        powerBtn.setAttribute('data-codingns-cc-local-power', record.id)
        actions.append(powerBtn)
      }

      const handleRestartComputer = async (
        target: CloudComputerClientRecord,
        resolution?: { readonly screenWidth: number; readonly screenHeight: number },
      ): Promise<CloudComputerClientRecord> => {
        const isSelected = state.selectedComputerId === target.id
        const activeSess = currentSession()
        const targetWidth =
          resolution?.screenWidth ??
          target.screenWidth ??
          activeSess?.width ??
          CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
        const targetHeight =
          resolution?.screenHeight ??
          target.screenHeight ??
          activeSess?.height ??
          CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
        const startedAt = Date.now()
        if (isSelected) {
          state.streamSuspended = true
          setCanvasTransitionOverlay({
            title: t('cloudComputer.restartOverlayTitle', { name: target.displayName }),
            detail: t('cloudComputer.restartOverlayStageReset', {
              width: String(targetWidth),
              height: String(targetHeight),
            }),
          })
        }
        let restarted: CloudComputerClientRecord
        try {
          restarted = await api.restart(target.id, resolution)
          if (state.selectedComputerId === target.id) {
            state.controlling = false
            state.expectedRevision = undefined
            stopHeartbeat()
          }
          const finalWidth = restarted.screenWidth ?? targetWidth
          const finalHeight = restarted.screenHeight ?? targetHeight
          if (!state.disposed && isSelected && state.selectedComputerId === target.id) {
            setCanvasTransitionOverlay({
              title: t('cloudComputer.restartOverlayTitle', { name: restarted.displayName }),
              detail: t('cloudComputer.restartOverlayStageReconnect', {
                width: String(finalWidth),
                height: String(finalHeight),
              }),
            })
          }
          await refreshAll()
          if (!state.disposed && state.selectedComputerId === target.id) {
            state.streamSuspended = false
            state.streamMode = 'mjpeg'
            syncFrameStream(true)
            renderViewerStatus()
            await waitForFreshFrameOrTimeout(650, startedAt)
          }
          setNotice(
            t('cloudComputer.actionRestarted', {
              name: restarted.displayName,
              width: finalWidth,
              height: finalHeight,
            }),
            'success',
            { autoClear: true },
          )
          return restarted
        } finally {
          if (isSelected) {
            state.streamSuspended = false
            if (!state.disposed) setCanvasTransitionOverlay(null)
          }
        }
      }

      const restartBtn = iconButton(dom, 'restart', t('cloudComputer.restartComputer'), () => {
        setActivePopover(null)
        void openConfirmDialog({
          dom,
          overlay,
          title: t('cloudComputer.restartComputer'),
          message: t('cloudComputer.confirmRestart', { name: record.displayName }),
          confirmLabel: t('cloudComputer.restartComputer'),
          cancelLabel: t('cloudComputer.close'),
        }).then(async (ok) => {
          if (!ok || state.disposed) return
          await runWithButtonBusy(restartBtn, async () => {
            try {
              await handleRestartComputer(record)
            } catch (e) {
              setNotice(errorText(e), 'error')
            }
          })
        })
      }, { compact: true })
      restartBtn.setAttribute('data-codingns-cc-restart', record.id)

      const openUpgradeDialog = (target: CloudComputerClientRecord): void => {
        setActivePopover(null)
        openUpgradeComputerDialog({
          dom,
          overlay,
          api,
          t,
          record: target,
          initialInfo: state.versionByComputer.get(target.id),
          onVersionChecked: (info) => {
            if (state.disposed) return
            state.versionByComputer.set(target.id, info)
            renderComputers()
          },
          onUpgraded: async (upgraded) => {
            if (state.disposed) return
            state.versionByComputer.delete(upgraded.id)
            if (state.selectedComputerId === upgraded.id) {
              state.controlling = false
              state.expectedRevision = undefined
              stopHeartbeat()
            }
            setNotice(
              t('cloudComputer.upgradeLocalDone', {
                name: upgraded.displayName,
                version: upgraded.daemonVersion ?? '',
              }),
              'success',
              { autoClear: true },
            )
            await refreshAll()
            if (!state.disposed && state.selectedComputerId === upgraded.id) {
              state.streamMode = 'mjpeg'
              syncFrameStream(true)
              renderViewerStatus()
            }
          },
        })
      }

      const upgradeBtn = versionInfo?.updateAvailable === true
        ? iconButton(dom, 'upgrade', t('cloudComputer.versionCheckButton'), () => {
            openUpgradeDialog(record)
          }, { compact: true, primary: true })
        : undefined
      upgradeBtn?.setAttribute('data-codingns-cc-upgrade', record.id)

      const editBtn = iconButton(dom, 'edit', t('cloudComputer.editComputer'), () => {
        setActivePopover(null)
        const computerSessions = state.sessionsByComputer.get(record.id) ?? (selected ? state.sessions : [])
        const activeSess = computerSessions.find((item) => item.id === CLOUD_COMPUTER_DEFAULT_SESSION_ID) ?? computerSessions[0]
        const initialWidth = record.screenWidth ?? activeSess?.width ?? CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
        const initialHeight = record.screenHeight ?? activeSess?.height ?? CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
        openComputerDialog({
          dom,
          overlay,
          api,
          t,
          existing: record,
          initialResolution: { width: initialWidth, height: initialHeight },
          onDone: (saved, meta) => {
            if (saved && meta?.resolutionChanged) {
              setNotice(t('cloudComputer.actionSavedNeedRestart', { name: saved.displayName }), 'info', { autoClear: true })
            }
            void refreshAll()
          },
          onRestart: async (target, resolution) => {
            try {
              return await handleRestartComputer(target, resolution)
            } catch (error) {
              setNotice(errorText(error), 'error')
              return target
            }
          },
          onRequestDelete: (target) => requestDeleteComputer(target),
        })
      }, { compact: true })
      editBtn.setAttribute('data-codingns-cc-edit', record.id)
      const removeBtn = iconButton(dom, 'trash', t('cloudComputer.removeComputer'), () => {
        requestDeleteComputer(record)
      }, { compact: true, danger: true })
      removeBtn.setAttribute('data-codingns-cc-remove', record.id)
      if (upgradeBtn !== undefined) {
        actions.append(checkBtn, upgradeBtn, restartBtn, editBtn, removeBtn)
      } else {
        actions.append(checkBtn, restartBtn, editBtn, removeBtn)
      }
      card.append(actions)
      treeGroup.append(card)

      // Indented desktop session tree with explicit L / T branch connectors
      const sessionTree = dom.createElement('div')
      sessionTree.setAttribute('data-codingns-cc-computer-sessions', record.id)
      sessionTree.hidden = !expanded
      Object.assign(sessionTree.style, {
        display: expanded ? 'flex' : 'none',
        flexDirection: 'column',
        gap: '0',
        paddingLeft: '8px',
        marginTop: '2px',
      })
      const computerSessions = state.sessionsByComputer.get(record.id) ?? (selected ? state.sessions : [])
      if (computerSessions.length === 0) {
        const emptyBranch = dom.createElement('span')
        emptyBranch.textContent = t('cloudComputer.emptySessions')
        Object.assign(emptyBranch.style, {
          fontSize: '10px',
          color: dshThemeColor.labelSecondary,
          padding: '4px 4px 4px 16px',
        })
        sessionTree.append(emptyBranch)
      } else {
        for (let idx = 0; idx < computerSessions.length; idx += 1) {
          const session = computerSessions[idx]!
          const isLast = idx === computerSessions.length - 1
          const isCurrentSession = selected && session.id === state.selectedSessionId
          const usage = formatSessionUsage(session.lock, viewerId, t)

          const branchRow = dom.createElement('div')
          Object.assign(branchRow.style, {
            position: 'relative',
            paddingLeft: '16px',
            paddingTop: '2px',
            paddingBottom: '2px',
          })

          // Vertical trunk line (stops cleanly at the midpoint of the last child)
          const vLine = dom.createElement('span')
          vLine.setAttribute('aria-hidden', 'true')
          Object.assign(vLine.style, {
            position: 'absolute',
            left: '6px',
            top: '0',
            bottom: isLast ? '50%' : '0',
            width: '1.5px',
            background: dshThemeColor.border,
            pointerEvents: 'none',
          })
          // Horizontal branch arm pointing directly into the child session row
          const hLine = dom.createElement('span')
          hLine.setAttribute('aria-hidden', 'true')
          Object.assign(hLine.style, {
            position: 'absolute',
            left: '6px',
            top: '50%',
            width: '10px',
            height: '1.5px',
            background: dshThemeColor.border,
            pointerEvents: 'none',
          })

          const item = dom.createElement('div')
          item.setAttribute('data-codingns-cc-tree-session', `${record.id}:${session.id}`)
          item.setAttribute('data-active', isCurrentSession ? 'true' : 'false')
          Object.assign(item.style, {
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
            padding: '5px 7px',
            borderRadius: '6px',
            border: `1px solid ${isCurrentSession ? dshThemeColor.border : 'transparent'}`,
            borderLeft: `3px solid ${isCurrentSession ? dshThemeColor.accent : 'transparent'}`,
            background: isCurrentSession ? dshThemeColor.cardBackground : 'transparent',
            cursor: 'pointer',
          })
          item.addEventListener('click', () => {
            const computerChanged = state.selectedComputerId !== record.id
            const sessionChanged = state.selectedSessionId !== session.id
            if (isMobile) {
              state.sidebarCollapsed = true
              renderSidebarVisibility()
            }
            if (!computerChanged && !sessionChanged) return
            state.selectedComputerId = record.id
            state.selectedSessionId = session.id
            state.controlling = false
            stopHeartbeat()
            if (computerChanged) {
              state.sessions = state.sessionsByComputer.get(record.id) ?? []
            }
            renderComputers()
            renderSessions()
            syncFrameStream()
            renderViewerStatus()
            if (computerChanged) {
              void refreshSelectedComputerDetails()
            }
          })

          const itemTop = dom.createElement('div')
          Object.assign(itemTop.style, {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '5px',
            minWidth: '0',
          })
          const sessionIcon = createToolbarIconSvg(dom, 'sessions', 12)
          sessionIcon.style.color = isCurrentSession ? dshThemeColor.accent : dshThemeColor.labelSecondary
          sessionIcon.style.flex = '0 0 auto'

          const sessionLabel = dom.createElement('span')
          sessionLabel.textContent = session.name
          sessionLabel.title = `${session.name} (${session.width}x${session.height})`
          Object.assign(sessionLabel.style, {
            fontSize: '11.5px',
            fontWeight: isCurrentSession ? '600' : '500',
            color: isCurrentSession ? dshThemeColor.labelPrimary : dshThemeColor.labelSecondary,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: '0',
            flex: '1 1 auto',
          })
          itemTop.append(sessionIcon, sessionLabel)

          if (session.id !== CLOUD_COMPUTER_DEFAULT_SESSION_ID) {
            const closeSessionBtn = dom.createElement('button')
            closeSessionBtn.type = 'button'
            closeSessionBtn.setAttribute('data-codingns-cc-tree-close-session', `${record.id}:${session.id}`)
            closeSessionBtn.setAttribute('aria-label', t('cloudComputer.closeSession'))
            closeSessionBtn.title = t('cloudComputer.closeSession')
            Object.assign(closeSessionBtn.style, {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '16px',
              height: '16px',
              padding: '0',
              border: 'none',
              borderRadius: '4px',
              background: 'transparent',
              color: dshThemeColor.labelSecondary,
              cursor: 'pointer',
              flex: '0 0 auto',
            })
            closeSessionBtn.append(createToolbarIconSvg(dom, 'close', 11))
            closeSessionBtn.addEventListener('click', (event) => {
              event.stopPropagation()
              void handleCloseSession(session.id, record.id)
            })
            itemTop.append(closeSessionBtn)
          }

          const usageRow = dom.createElement('div')
          Object.assign(usageRow.style, {
            display: 'flex',
            alignItems: 'center',
            gap: '5px',
            paddingLeft: '17px',
            minWidth: '0',
          })
          const statusDot = dom.createElement('span')
          Object.assign(statusDot.style, {
            width: '6px',
            height: '6px',
            borderRadius: '999px',
            background: usage.dotColor,
            flex: '0 0 auto',
          })
          const usageText = dom.createElement('span')
          usageText.setAttribute('data-codingns-cc-session-usage', '')
          usageText.setAttribute('data-usage-kind', usage.kind)
          usageText.textContent = usage.label
          usageText.title = usage.label
          Object.assign(usageText.style, {
            fontSize: '10px',
            color: dshThemeColor.labelSecondary,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: '0',
          })
          usageRow.append(statusDot, usageText)
          item.append(itemTop, usageRow)
          branchRow.append(vLine, hLine, item)
          sessionTree.append(branchRow)
        }
      }

      treeGroup.append(sessionTree)
      computersList.append(treeGroup)
    }
  }

  function renderViewerStatus(): void {
    const hasComputer = state.computers.length > 0 && state.selectedComputerId !== undefined
    const session = currentSession()
    const lock = session?.lock

    if (!hasComputer && state.activePopover !== null) {
      setActivePopover(null)
    }
    emptyStateCard.hidden = hasComputer
    emptyStateCard.style.display = hasComputer ? 'none' : 'flex'
    viewerSection.hidden = !hasComputer
    viewerSection.style.display = hasComputer ? 'flex' : 'none'

    canvas.setAttribute('data-controlling', state.controlling ? 'true' : 'false')
    const selectedComputer = state.computers.find((item) => item.id === state.selectedComputerId)
    const liveWidth = session?.width
    const liveHeight = session?.height
    const targetWidth = selectedComputer?.screenWidth
    const targetHeight = selectedComputer?.screenHeight
    if (liveWidth !== undefined && liveHeight !== undefined) {
      const pendingChange =
        targetWidth !== undefined &&
        targetHeight !== undefined &&
        (targetWidth !== liveWidth || targetHeight !== liveHeight)
      resolutionBadge.textContent = pendingChange
        ? `${liveWidth}×${liveHeight} → ${targetWidth}×${targetHeight}`
        : `${liveWidth}×${liveHeight}`
      resolutionBadge.title = pendingChange
        ? t('cloudComputer.resolutionPendingTitle', {
            liveWidth: String(liveWidth),
            liveHeight: String(liveHeight),
            targetWidth: String(targetWidth),
            targetHeight: String(targetHeight),
          })
        : t('cloudComputer.resolutionBadgeTitle', {
            width: String(liveWidth),
            height: String(liveHeight),
          })
      resolutionBadge.style.borderColor = pendingChange ? dshThemeColor.accent : dshThemeColor.border
      resolutionBadge.style.color = pendingChange ? dshThemeColor.accent : dshThemeColor.labelSecondary
      resolutionBadge.hidden = false
      resolutionBadge.style.display = 'inline-flex'
    } else if (targetWidth !== undefined && targetHeight !== undefined) {
      resolutionBadge.textContent = `${targetWidth}×${targetHeight}`
      resolutionBadge.title = t('cloudComputer.resolutionBadgeTitle', {
        width: String(targetWidth),
        height: String(targetHeight),
      })
      resolutionBadge.style.borderColor = dshThemeColor.border
      resolutionBadge.style.color = dshThemeColor.labelSecondary
      resolutionBadge.hidden = false
      resolutionBadge.style.display = 'inline-flex'
    } else {
      resolutionBadge.hidden = true
      resolutionBadge.style.display = 'none'
    }
    streamModeBadge.setAttribute('data-mode', state.streamMode)
    streamModeBadge.textContent = state.streamMode === 'mjpeg' ? 'MJPEG' : 'PNG'
    streamModeBadge.title = state.streamMode === 'mjpeg'
      ? t('cloudComputer.streamModeMjpeg')
      : t('cloudComputer.streamModePng')
    const showRetryMjpeg = state.streamMode !== 'mjpeg'
    retryMjpegBtn.hidden = !showRetryMjpeg
    retryMjpegBtn.style.display = showRetryMjpeg ? 'inline-flex' : 'none'

    sessionsBadge.textContent = state.sessions.length > 0 ? String(state.sessions.length) : ''
    sessionsBadge.hidden = state.sessions.length === 0
    snapshotsBadge.textContent = state.snapshots.length > 0 ? String(state.snapshots.length) : ''
    snapshotsBadge.hidden = state.snapshots.length === 0

    if (!hasComputer) {
      lockStatusEl.textContent = t('cloudComputer.noComputerSelected')
    } else if (state.controlling) {
      lockStatusEl.textContent = t('cloudComputer.lockLockedByYou', {
        holder: lock?.holderLabel ?? 'Browser User',
        revision: String(state.expectedRevision ?? lock?.revision ?? 0),
      })
    } else if (lock?.mode === 'agent') {
      lockStatusEl.textContent = t('cloudComputer.lockLockedByAgent', {
        holder: lock.holderLabel ?? lock.holderId ?? 'Agent',
        revision: String(lock.revision),
      })
    } else if (lock?.mode === 'user') {
      lockStatusEl.textContent = t('cloudComputer.lockLockedByOther', {
        holder: lock.holderLabel ?? lock.holderId ?? 'User',
        revision: String(lock.revision),
      })
    } else {
      lockStatusEl.textContent = t('cloudComputer.lockReadOnly')
    }
    lockStatusEl.title = lockStatusEl.textContent

    controlToggleBtn.disabled = !hasComputer || state.controlBusy
    controlToggleBtn.setAttribute('data-state', state.controlling ? 'controlling' : 'readonly')
    controlToggleBtn.setAttribute('data-variant', state.controlling ? 'secondary' : 'primary')
    controlToggleBtn.textContent = state.controlBusy
      ? (state.controlling ? t('cloudComputer.releasingControl') : t('cloudComputer.takingOver'))
      : (state.controlling ? t('cloudComputer.releaseControl') : t('cloudComputer.takeover'))
    Object.assign(controlToggleBtn.style, {
      border: `1px solid ${state.controlling ? dshThemeColor.border : dshThemeColor.accent}`,
      background: state.controlling ? dshThemeColor.buttonBackground : dshThemeColor.accent,
      color: state.controlling ? dshThemeColor.labelPrimary : dshThemeColor.primaryForeground,
    })

    const interactiveEnabled = hasComputer && state.controlling
    textInput.disabled = !interactiveEnabled
    sendTextBtn.disabled = !interactiveEnabled || sendTextBtn.getAttribute('data-busy') === 'true'
    sendEnterBtn.disabled = !interactiveEnabled || sendEnterBtn.getAttribute('data-busy') === 'true'
    sendEscBtn.disabled = !interactiveEnabled || sendEscBtn.getAttribute('data-busy') === 'true'
    clipboardReadBtn.disabled = !hasComputer || clipboardReadBtn.getAttribute('data-busy') === 'true'
    clipboardWriteBtn.disabled = !interactiveEnabled || clipboardWriteBtn.getAttribute('data-busy') === 'true'
    for (const item of appButtons) {
      item.button.disabled = !interactiveEnabled || item.button.getAttribute('data-busy') === 'true'
      item.button.title = interactiveEnabled
        ? item.label
        : t('cloudComputer.requiresTakeoverHint', { label: item.label })
    }
    keyboardToolBtn.disabled = !hasComputer
    clipboardToolBtn.disabled = !hasComputer
    sessionsToolBtn.disabled = !hasComputer
    snapshotsToolBtn.disabled = !hasComputer
    newSessionBtn.disabled = !hasComputer || newSessionBtn.getAttribute('data-busy') === 'true'
    createSnapshotBtn.disabled = !hasComputer || createSnapshotBtn.getAttribute('data-busy') === 'true'
  }

  function renderSessions(): void {
    clearChildren(sessionsList)
    for (const session of state.sessions) {
      const active = session.id === state.selectedSessionId
      const row = dom.createElement('div')
      row.setAttribute('data-codingns-cc-session', session.id)
      row.setAttribute('data-active', active ? 'true' : 'false')
      Object.assign(row.style, {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '6px',
        padding: '6px 8px',
        borderRadius: '6px',
        border: `1px solid ${active ? dshThemeColor.accent : dshThemeColor.border}`,
        background: dshThemeColor.surfaceSubtle,
      })

      const info = dom.createElement('div')
      Object.assign(info.style, { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0' })
      const title = dom.createElement('strong')
      title.textContent = `${session.name} (${t('cloudComputer.sessionResolution', { width: String(session.width), height: String(session.height) })})`
      title.style.fontSize = '12px'
      const usage = formatSessionUsage(session.lock, viewerId, t)
      const lockInfo = dom.createElement('span')
      lockInfo.textContent = usage.label
      lockInfo.style.fontSize = '11px'
      lockInfo.style.color = dshThemeColor.labelSecondary
      info.append(title, lockInfo)

      const rowActions = dom.createElement('div')
      Object.assign(rowActions.style, { display: 'flex', gap: '4px' })
      const switchBtn = styledButton(dom, session.id === state.selectedSessionId ? '✓' : '→', () => {
        if (state.selectedSessionId === session.id) return
        state.selectedSessionId = session.id
        state.controlling = false
        stopHeartbeat()
        renderComputers()
        renderSessions()
        syncFrameStream()
        renderViewerStatus()
      })
      switchBtn.setAttribute('data-codingns-cc-session-select', session.id)
      rowActions.append(switchBtn)

      if (session.id !== CLOUD_COMPUTER_DEFAULT_SESSION_ID) {
        const closeBtn = styledButton(dom, t('cloudComputer.closeSession'), () => { void handleCloseSession(session.id) })
        closeBtn.setAttribute('data-codingns-cc-close-session', session.id)
        rowActions.append(closeBtn)
      }

      row.append(info, rowActions)
      sessionsList.append(row)
    }
  }

  function renderSnapshots(): void {
    clearChildren(snapshotsList)
    if (state.snapshots.length === 0) {
      const empty = dom.createElement('p')
      empty.textContent = t('cloudComputer.emptySnapshots')
      empty.style.margin = '4px 0'
      empty.style.fontSize = '11px'
      empty.style.color = dshThemeColor.labelSecondary
      snapshotsList.append(empty)
      return
    }
    for (const snapshot of state.snapshots) {
      const row = dom.createElement('div')
      row.setAttribute('data-codingns-cc-snapshot', snapshot.id)
      row.setAttribute('data-active', snapshot.isActive ? 'true' : 'false')
      Object.assign(row.style, {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '6px',
        padding: '6px 8px',
        borderRadius: '6px',
        border: `1px solid ${snapshot.isActive ? dshThemeColor.accent : dshThemeColor.border}`,
        background: dshThemeColor.surfaceSubtle,
      })

      const label = dom.createElement('span')
      label.textContent = snapshot.name
      label.style.fontSize = '12px'
      label.style.fontWeight = snapshot.isActive ? '600' : '400'

      const rowActions = dom.createElement('div')
      Object.assign(rowActions.style, { display: 'flex', gap: '4px' })
      const jumpBtn = styledButton(dom, t('cloudComputer.jumpSnapshot'), () => { void handleJumpSnapshot(snapshot) })
      jumpBtn.setAttribute('data-codingns-cc-jump-snapshot', snapshot.id)
      const deleteBtn = styledButton(dom, t('cloudComputer.deleteSnapshot'), () => { void handleDeleteSnapshot(snapshot) })
      deleteBtn.setAttribute('data-codingns-cc-delete-snapshot', snapshot.id)
      rowActions.append(jumpBtn, deleteBtn)

      row.append(label, rowActions)
      snapshotsList.append(row)
    }
  }

  async function refreshComputerSessions(computerId: string): Promise<void> {
    if (state.disposed) return
    try {
      const sessions = await api.listSessions(computerId, lifetime.signal)
      if (state.disposed) return
      state.sessionsByComputer.set(computerId, sessions)
    } catch {
      // Non-selected / unreachable computer session refresh is best-effort.
    }
  }

  async function refreshSelectedComputerDetails(): Promise<void> {
    if (state.disposed) return
    const computerId = state.selectedComputerId
    if (computerId === undefined) {
      state.sessions = []
      state.snapshots = []
      renderComputers()
      renderSessions()
      renderSnapshots()
      renderViewerStatus()
      return
    }
    try {
      const [sessions, snapshots] = await Promise.all([
        api.listSessions(computerId, lifetime.signal),
        api.listSnapshots(computerId, lifetime.signal),
      ])
      if (state.disposed || state.selectedComputerId !== computerId) return
      state.sessions = sessions
      state.sessionsByComputer.set(computerId, sessions)
      state.snapshots = snapshots
      if (!sessions.some((item) => item.id === state.selectedSessionId) && sessions[0] !== undefined) {
        state.selectedSessionId = sessions[0].id
      }
      syncLockStateFromSessions()
      renderComputers()
      renderSessions()
      renderSnapshots()
      renderViewerStatus()
    } catch (error) {
      if (!state.disposed && !lifetime.signal.aborted) {
        setNotice(errorText(error))
      }
    }
  }

  async function refreshAll(): Promise<void> {
    if (state.disposed) return
    try {
      const computers = await api.list(lifetime.signal)
      if (state.disposed) return
      state.computers = computers
      for (const item of computers) {
        if (!state.knownComputers.has(item.id)) {
          state.knownComputers.add(item.id)
          state.expandedComputers.add(item.id)
        }
      }
      const prevSelected = state.selectedComputerId
      if (prevSelected === undefined || !computers.some((c) => c.id === prevSelected)) {
        const preferred = computers.find((c) => c.isDefault) ?? computers[0]
        state.selectedComputerId = preferred?.id
        state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
        state.controlling = false
        stopHeartbeat()
      }
      renderComputers()
      syncFrameStream()
      await refreshSelectedComputerDetails()
      const otherComputers = computers.filter((item) => item.id !== state.selectedComputerId)
      if (otherComputers.length > 0) {
        await Promise.allSettled(otherComputers.map((item) => refreshComputerSessions(item.id)))
        if (!state.disposed) renderComputers()
      }
      if (typeof api.checkVersion === 'function' && computers.length > 0) {
        void Promise.allSettled(
          computers.map(async (item) => {
            const info = await api.checkVersion(item.id, { probeLive: false }, lifetime.signal)
            if (!state.disposed) {
              state.versionByComputer.set(item.id, info)
            }
          }),
        ).then(() => {
          if (!state.disposed) renderComputers()
        })
      }
      renderViewerStatus()
    } catch (error) {
      if (!state.disposed && !lifetime.signal.aborted) {
        setNotice(errorText(error))
      }
    }
  }

  if (params.pollIntervalMs > 0) {
    sessionPollTimer = setInterval(() => {
      if (!state.disposed && state.selectedComputerId !== undefined) {
        void refreshSelectedComputerDetails()
      }
    }, params.pollIntervalMs)
  }

  const onWindowKeyDown = (event: Event): void => {
    const keyEvent = event as KeyboardEvent
    if (keyEvent.key !== 'Escape') return
    if (addMenuOpen) {
      setAddMenuOpen(false)
    }
    if (state.activePopover !== null) {
      setActivePopover(null)
    }
  }
  const onWindowResize = (): void => {
    if (state.disposed) return
    applyResponsiveLayout()
  }
  dom.defaultView?.addEventListener('keydown', onWindowKeyDown)
  dom.defaultView?.addEventListener('resize', onWindowResize)

  applyResponsiveLayout()
  renderComputers()
  renderSessions()
  renderSnapshots()
  renderViewerStatus()
  syncFrameStream()
  void refreshAll()

  return {
    refresh() {
      void refreshAll()
    },
    selectTarget(target) {
      const nextComputerId = target.computerId?.trim() || state.selectedComputerId
      const nextSessionId = target.sessionId?.trim() || CLOUD_COMPUTER_DEFAULT_SESSION_ID
      const changed = nextComputerId !== state.selectedComputerId || nextSessionId !== state.selectedSessionId
      if (nextComputerId !== undefined) {
        state.selectedComputerId = nextComputerId
        state.expandedComputers.add(nextComputerId)
      }
      state.selectedSessionId = nextSessionId
      if (changed) {
        state.controlling = false
        stopHeartbeat()
        setActivePopover(null)
      }
      renderComputers()
      syncFrameStream()
      renderViewerStatus()
      void refreshAll()
    },
    dispose() {
      if (state.disposed) return
      state.disposed = true
      lifetime.abort()
      dom.defaultView?.removeEventListener('keydown', onWindowKeyDown)
      dom.defaultView?.removeEventListener('resize', onWindowResize)
      overlay.removeEventListener('click', onOverlayClickCloseMenu)
      if (sessionPollTimer !== undefined) {
        clearInterval(sessionPollTimer)
        sessionPollTimer = undefined
      }
      stopPngPolling()
      stopHeartbeat()
      clearNoticeTimer()
      frameImg.removeAttribute('src')
      frameImg.src = ''
      sidebarToggleBtn.remove()
      refreshBtn.remove()
      addMenuWrap.remove()
      root.remove()
    },
  }
}

function openComputerDialog(params: {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly api: CloudComputerManagementApi
  readonly t: CodingNsTranslator
  readonly existing: CloudComputerClientRecord | undefined
  readonly initialResolution?: { readonly width: number; readonly height: number }
  readonly onDone: (created: CloudComputerClientRecord | undefined, meta?: { readonly resolutionChanged?: boolean }) => void
  readonly onRestart?: (
    record: CloudComputerClientRecord,
    resolution: { readonly screenWidth: number; readonly screenHeight: number },
  ) => Promise<CloudComputerClientRecord>
  readonly onRequestDelete?: (record: CloudComputerClientRecord) => void
}): void {
  const { dom, overlay, api, t, existing, initialResolution, onDone, onRestart, onRequestDelete } = params
  const isEdit = existing !== undefined
  const dialogOverlay = dom.createElement('div')
  dialogOverlay.setAttribute('data-codingns-cc-form-dialog', '')
  dialogOverlay.setAttribute('role', 'dialog')
  dialogOverlay.setAttribute('aria-modal', 'true')
  Object.assign(dialogOverlay.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '10000',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: dshThemeColor.overlay,
    padding: '16px',
  })

  const box = dom.createElement('section')
  Object.assign(box.style, {
    width: 'min(520px, 100%)',
    maxHeight: '90vh',
    overflowY: 'auto',
    padding: '18px 20px',
    borderRadius: '8px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.menuBackground,
    color: dshThemeColor.labelPrimary,
  })

  const title = dom.createElement('strong')
  title.textContent = isEdit ? t('cloudComputer.editTitle') : t('cloudComputer.pairTitle')
  title.style.fontSize = '15px'

  const errorBox = dom.createElement('div')
  errorBox.setAttribute('data-codingns-cc-form-error', '')
  errorBox.hidden = true
  Object.assign(errorBox.style, { color: dshThemeColor.error, fontSize: '12px', marginTop: '8px' })

  const form = dom.createElement('form')
  form.setAttribute('data-codingns-cc-pair-form', '')
  Object.assign(form.style, { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px' })

  const initialGeneratedCode = isEdit ? '' : createClientPairingCode()
  const nameField = labeledInput(dom, t('cloudComputer.nameLabel'), 'text', 'data-codingns-cc-field-name', existing?.displayName ?? '')
  const hostField = labeledInput(dom, t('cloudComputer.hostLabel'), 'text', 'data-codingns-cc-field-host', existing?.host ?? '127.0.0.1')
  const portField = labeledInput(dom, t('cloudComputer.portLabel'), 'number', 'data-codingns-cc-field-port', String(existing?.port ?? CLOUD_COMPUTER_DEFAULT_PORT))
  const codeField = labeledInput(
    dom,
    isEdit ? t('cloudComputer.pairingCodeOptionalLabel') : t('cloudComputer.pairingCodeLabel'),
    isEdit ? 'password' : 'text',
    'data-codingns-cc-field-code',
    initialGeneratedCode,
  )
  codeField.input.required = !isEdit

  // Resolution controls (edit mode)
  let resolutionBlock: HTMLElement | undefined
  let widthInput: HTMLInputElement | undefined
  let heightInput: HTMLInputElement | undefined
  const startWidth = initialResolution?.width ?? existing?.screenWidth ?? CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
  const startHeight = initialResolution?.height ?? existing?.screenHeight ?? CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
  if (isEdit) {
    const resWrap = dom.createElement('div')
    Object.assign(resWrap.style, { display: 'flex', flexDirection: 'column', gap: '5px' })

    const resLabel = dom.createElement('span')
    resLabel.textContent = t('cloudComputer.resolutionLabel')
    resLabel.style.fontSize = '12px'
    resLabel.style.color = dshThemeColor.labelSecondary

    const resRow = dom.createElement('div')
    Object.assign(resRow.style, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' })

    const presetSelect = dom.createElement('select') as HTMLSelectElement
    presetSelect.setAttribute('data-codingns-cc-field-resolution', '')
    Object.assign(presetSelect.style, {
      height: '30px',
      padding: '0 8px',
      borderRadius: '6px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.inputBackground,
      color: dshThemeColor.labelPrimary,
      fontSize: '12px',
      flex: '1 1 150px',
    })
    for (const preset of CLOUD_COMPUTER_RESOLUTION_PRESETS) {
      const opt = dom.createElement('option') as HTMLOptionElement
      opt.value = `${preset.width}x${preset.height}`
      opt.textContent = preset.label
      presetSelect.append(opt)
    }
    const customOpt = dom.createElement('option') as HTMLOptionElement
    customOpt.value = 'custom'
    customOpt.textContent = t('cloudComputer.resolutionCustom')
    presetSelect.append(customOpt)

    const wInput = dom.createElement('input') as HTMLInputElement
    wInput.type = 'number'
    wInput.min = '640'
    wInput.max = '3840'
    wInput.value = String(startWidth)
    wInput.placeholder = t('cloudComputer.resolutionWidthPlaceholder')
    wInput.setAttribute('data-codingns-cc-field-width', '')
    Object.assign(wInput.style, {
      width: '82px',
      height: '30px',
      padding: '0 8px',
      borderRadius: '6px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.inputBackground,
      color: dshThemeColor.labelPrimary,
      fontSize: '12px',
      boxSizing: 'border-box',
    })

    const xSep = dom.createElement('span')
    xSep.textContent = '×'
    xSep.style.fontSize = '12px'
    xSep.style.color = dshThemeColor.labelSecondary

    const hInput = dom.createElement('input') as HTMLInputElement
    hInput.type = 'number'
    hInput.min = '480'
    hInput.max = '2160'
    hInput.value = String(startHeight)
    hInput.placeholder = t('cloudComputer.resolutionHeightPlaceholder')
    hInput.setAttribute('data-codingns-cc-field-height', '')
    Object.assign(hInput.style, {
      width: '82px',
      height: '30px',
      padding: '0 8px',
      borderRadius: '6px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.inputBackground,
      color: dshThemeColor.labelPrimary,
      fontSize: '12px',
      boxSizing: 'border-box',
    })

    const syncPresetFromInputs = (): void => {
      const key = `${wInput.value.trim()}x${hInput.value.trim()}`
      const matched = CLOUD_COMPUTER_RESOLUTION_PRESETS.some((p) => `${p.width}x${p.height}` === key)
      presetSelect.value = matched ? key : 'custom'
    }
    syncPresetFromInputs()

    presetSelect.addEventListener('change', () => {
      if (presetSelect.value === 'custom') return
      const [w, h] = presetSelect.value.split('x')
      if (w && h) {
        wInput.value = w
        hInput.value = h
      }
    })
    wInput.addEventListener('input', syncPresetFromInputs)
    hInput.addEventListener('input', syncPresetFromInputs)

    const resHint = dom.createElement('div')
    resHint.textContent = t('cloudComputer.resolutionHint')
    resHint.style.fontSize = '11px'
    resHint.style.color = dshThemeColor.labelSecondary
    resHint.style.lineHeight = '1.4'

    resRow.append(presetSelect, wInput, xSep, hInput)
    resWrap.append(resLabel, resRow, resHint)
    resolutionBlock = resWrap
    widthInput = wInput
    heightInput = hInput
  }

  const readValidatedResolution = (): { readonly screenWidth: number; readonly screenHeight: number } => {
    const w = Number.parseInt(widthInput?.value.trim() ?? '', 10)
    const h = Number.parseInt(heightInput?.value.trim() ?? '', 10)
    const screenWidth = Number.isInteger(w) && w >= 640 && w <= 3840 ? w : startWidth
    const screenHeight = Number.isInteger(h) && h >= 480 && h <= 2160 ? h : startHeight
    return { screenWidth, screenHeight }
  }

  const defaultWrap = dom.createElement('label')
  Object.assign(defaultWrap.style, { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' })
  const defaultCheckbox = dom.createElement('input') as HTMLInputElement
  defaultCheckbox.type = 'checkbox'
  defaultCheckbox.checked = existing?.isDefault ?? true
  defaultCheckbox.setAttribute('data-codingns-cc-field-default', '')
  const defaultText = dom.createElement('span')
  defaultText.textContent = t('cloudComputer.defaultCheckbox')
  defaultWrap.append(defaultCheckbox, defaultText)

  // Remote server one-liner deployment helper (only shown when pairing a new machine)
  let remoteHelperBlock: HTMLElement | undefined
  if (!isEdit) {
    const helper = dom.createElement('div')
    helper.setAttribute('data-codingns-cc-remote-deploy', '')
    Object.assign(helper.style, {
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
      padding: '8px 10px',
      borderRadius: '6px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.surfaceSubtle,
    })

    let helperExpanded = false
    const toggleBtn = dom.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.setAttribute('data-codingns-cc-remote-toggle', '')
    toggleBtn.setAttribute('aria-expanded', 'false')
    toggleBtn.textContent = t('cloudComputer.remoteDeployToggle')
    Object.assign(toggleBtn.style, {
      border: 'none',
      background: 'transparent',
      padding: '0',
      textAlign: 'left',
      color: dshThemeColor.accent,
      fontSize: '11.5px',
      fontWeight: '600',
      cursor: 'pointer',
    })

    const helperBody = dom.createElement('div')
    helperBody.setAttribute('data-codingns-cc-remote-body', '')
    helperBody.hidden = true
    Object.assign(helperBody.style, {
      display: 'none',
      flexDirection: 'column',
      gap: '6px',
    })

    const hint = dom.createElement('div')
    hint.textContent = t('cloudComputer.remoteDeployHint')
    hint.style.fontSize = '11px'
    hint.style.color = dshThemeColor.labelSecondary
    hint.style.lineHeight = '1.4'

    const remoteParamsGrid = dom.createElement('div')
    remoteParamsGrid.setAttribute('data-codingns-cc-remote-params', '')
    Object.assign(remoteParamsGrid.style, {
      display: 'grid',
      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
      gap: '6px 8px',
    })

    const remoteMemoryField = labeledSelect(
      dom,
      t('cloudComputer.installLocalMemoryLabel'),
      'data-codingns-cc-remote-memory',
      [
        { value: '2g', label: '2 GB' },
        { value: '3g', label: t('cloudComputer.installLocalMemoryRecommended') },
        { value: '4g', label: '4 GB' },
        { value: '6g', label: '6 GB' },
        { value: '8g', label: '8 GB' },
        { value: '12g', label: '12 GB' },
        { value: '16g', label: '16 GB' },
      ],
      CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
    )
    const remoteCpusField = labeledSelect(
      dom,
      t('cloudComputer.installLocalCpusLabel'),
      'data-codingns-cc-remote-cpus',
      [
        { value: '1', label: '1' },
        { value: '2', label: t('cloudComputer.installLocalCpusRecommended') },
        { value: '4', label: '4' },
        { value: '8', label: '8' },
      ],
      CLOUD_COMPUTER_DEFAULT_CPUS,
    )
    const remoteResolutionField = labeledSelect(
      dom,
      t('cloudComputer.installLocalResolutionLabel'),
      'data-codingns-cc-remote-resolution',
      [
        { value: '1280x800', label: '1280 × 800' },
        { value: '1440x900', label: '1440 × 900' },
        { value: '1920x1080', label: '1920 × 1080' },
        { value: '2560x1440', label: '2560 × 1440' },
      ],
      `${CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH}x${CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT}`,
    )
    const remoteContainerField = labeledInput(
      dom,
      t('cloudComputer.remoteDeployContainerNameLabel'),
      'text',
      'data-codingns-cc-remote-container',
      'dsh-cloud-computer',
    )
    const remoteShmField = labeledSelect(
      dom,
      t('cloudComputer.remoteDeployShmLabel'),
      'data-codingns-cc-remote-shm',
      [
        { value: '256m', label: '256 MB' },
        { value: '512m', label: '512 MB' },
        { value: '1g', label: '1 GB' },
        { value: '2g', label: '2 GB' },
        { value: '4g', label: '4 GB' },
        { value: '6g', label: '6 GB' },
        { value: '8g', label: '8 GB' },
      ],
      '512m',
    )
    const remotePidsField = labeledSelect(
      dom,
      t('cloudComputer.remoteDeployPidsLabel'),
      'data-codingns-cc-remote-pids',
      [
        { value: '512', label: '512' },
        { value: '1024', label: '1024' },
        { value: '2048', label: '2048' },
        { value: '4096', label: '4096' },
      ],
      '1024',
    )

    remoteParamsGrid.append(
      remoteMemoryField.wrapper,
      remoteCpusField.wrapper,
      remoteResolutionField.wrapper,
      remoteContainerField.wrapper,
      remoteShmField.wrapper,
      remotePidsField.wrapper,
    )

    let shmManuallyEdited = false
    let pidsManuallyEdited = false
    let containerManuallyEdited = false

    const cmdPre = dom.createElement('pre')
    cmdPre.setAttribute('data-codingns-cc-remote-cmd', '')
    Object.assign(cmdPre.style, {
      margin: '0',
      padding: '8px',
      borderRadius: '6px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.cardBackground,
      color: dshThemeColor.labelPrimary,
      fontSize: '10.5px',
      lineHeight: '1.45',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-all',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      userSelect: 'all',
    })

    const updateRemoteCommand = (): void => {
      const parsedPort = Number.parseInt(portField.input.value.trim(), 10)
      const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
        ? parsedPort
        : CLOUD_COMPUTER_DEFAULT_PORT
      const code = codeField.input.value.trim() || initialGeneratedCode
      const [rawW, rawH] = remoteResolutionField.select.value.split('x')
      const screenWidth = Number.parseInt(rawW ?? '', 10) || CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
      const screenHeight = Number.parseInt(rawH ?? '', 10) || CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
      const pidsLimit = Number.parseInt(remotePidsField.select.value, 10) || 1024
      const containerName = remoteContainerField.input.value.trim() || 'dsh-cloud-computer'
      cmdPre.textContent = buildCloudComputerDockerRunCommand({
        port,
        pairingCode: code,
        memoryLimit: remoteMemoryField.select.value || CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
        cpus: remoteCpusField.select.value || CLOUD_COMPUTER_DEFAULT_CPUS,
        shmSize: remoteShmField.select.value || '512m',
        pidsLimit,
        screenWidth,
        screenHeight,
        containerName,
      })
    }

    remoteMemoryField.select.addEventListener('change', () => {
      const mem = remoteMemoryField.select.value
      const memGb = Number.parseInt(mem, 10) || 3
      if (!shmManuallyEdited) {
        remoteShmField.select.value = memGb >= 6 ? '1g' : memGb <= 2 ? '256m' : '512m'
      }
      if (!pidsManuallyEdited) {
        remotePidsField.select.value = memGb >= 6 ? '2048' : '1024'
      }
      updateRemoteCommand()
    })
    remoteCpusField.select.addEventListener('change', updateRemoteCommand)
    remoteResolutionField.select.addEventListener('change', updateRemoteCommand)
    remoteShmField.select.addEventListener('change', () => {
      shmManuallyEdited = true
      updateRemoteCommand()
    })
    remotePidsField.select.addEventListener('change', () => {
      pidsManuallyEdited = true
      updateRemoteCommand()
    })
    remoteContainerField.input.addEventListener('input', () => {
      containerManuallyEdited = true
      updateRemoteCommand()
    })
    portField.input.addEventListener('input', () => {
      if (!containerManuallyEdited) {
        const parsedPort = Number.parseInt(portField.input.value.trim(), 10)
        remoteContainerField.input.value =
          Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort !== CLOUD_COMPUTER_DEFAULT_PORT
            ? `dsh-cloud-computer-${parsedPort}`
            : 'dsh-cloud-computer'
      }
      updateRemoteCommand()
    })
    codeField.input.addEventListener('input', updateRemoteCommand)
    updateRemoteCommand()

    const helperActions = dom.createElement('div')
    Object.assign(helperActions.style, { display: 'flex', alignItems: 'center', gap: '6px' })
    const copyBtn = styledButton(dom, t('cloudComputer.remoteDeployCopy'), () => {
      const text = cmdPre.textContent ?? ''
      const clipboard = (dom.defaultView?.navigator as { readonly clipboard?: { writeText(v: string): Promise<void> } } | undefined)?.clipboard
      void clipboard?.writeText(text).catch(() => undefined)
      copyBtn.textContent = t('cloudComputer.remoteDeployCopied')
      setTimeout(() => {
        copyBtn.textContent = t('cloudComputer.remoteDeployCopy')
      }, 1500)
    })
    copyBtn.setAttribute('data-codingns-cc-remote-copy', '')
    const regenBtn = styledButton(dom, t('cloudComputer.remoteDeployRegenerate'), () => {
      codeField.input.value = createClientPairingCode()
      updateRemoteCommand()
    })
    regenBtn.setAttribute('data-codingns-cc-remote-regen', '')
    helperActions.append(copyBtn, regenBtn)

    toggleBtn.addEventListener('click', () => {
      helperExpanded = !helperExpanded
      toggleBtn.setAttribute('aria-expanded', helperExpanded ? 'true' : 'false')
      helperBody.hidden = !helperExpanded
      helperBody.style.display = helperExpanded ? 'flex' : 'none'
    })

    helperBody.append(hint, remoteParamsGrid, cmdPre, helperActions)
    helper.append(toggleBtn, helperBody)
    remoteHelperBlock = helper
  }

  const buttonRow = dom.createElement('div')
  Object.assign(buttonRow.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: isEdit ? 'space-between' : 'flex-end',
    flexWrap: 'wrap',
    gap: '8px',
    marginTop: '6px',
  })

  let restartActionBtn: HTMLButtonElement | undefined
  if (isEdit) {
    const leftBtns = dom.createElement('div')
    Object.assign(leftBtns.style, { display: 'flex', alignItems: 'center', gap: '6px' })
    if (onRequestDelete !== undefined) {
      const deleteBtn = styledButton(dom, t('cloudComputer.removeComputer'), () => {
        dialogOverlay.remove()
        onRequestDelete(existing)
      }, { danger: true })
      deleteBtn.setAttribute('data-codingns-cc-edit-delete-btn', '')
      leftBtns.append(deleteBtn)
    }
    if (onRestart !== undefined) {
      restartActionBtn = styledButton(dom, t('cloudComputer.restartComputer'), () => {
        errorBox.hidden = true
        const resolution = readValidatedResolution()
        const host = hostField.input.value.trim()
        const port = Number.parseInt(portField.input.value.trim(), 10) || CLOUD_COMPUTER_DEFAULT_PORT
        const displayName = nameField.input.value.trim()
        const scheme: CloudComputerScheme = existing.scheme ?? 'http'
        restartActionBtn!.disabled = true
        submitBtn.disabled = true
        cancelBtn.disabled = true
        restartActionBtn!.textContent = t('cloudComputer.restartingComputer')

        void api.update({
          computerId: existing.id,
          ...(displayName !== '' ? { displayName } : {}),
          host,
          port,
          scheme,
          isDefault: defaultCheckbox.checked,
          screenWidth: resolution.screenWidth,
          screenHeight: resolution.screenHeight,
        }).then((updated) => {
          // Close modal immediately so the user sees the live restarting animation on the main canvas.
          dialogOverlay.remove()
          return onRestart(updated, resolution)
        }).catch((error) => {
          if (dialogOverlay.isConnected) {
            errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
            errorBox.hidden = false
            restartActionBtn!.disabled = false
            submitBtn.disabled = false
            cancelBtn.disabled = false
            restartActionBtn!.textContent = t('cloudComputer.restartComputer')
          }
        })
      })
      restartActionBtn.setAttribute('data-codingns-cc-edit-restart-btn', '')
      leftBtns.append(restartActionBtn)
    }
    buttonRow.append(leftBtns)
  }

  const rightBtns = dom.createElement('div')
  Object.assign(rightBtns.style, { display: 'flex', alignItems: 'center', gap: '8px' })
  const cancelBtn = styledButton(dom, t('cloudComputer.close'), () => dialogOverlay.remove())
  const submitBtn = styledButton(dom, isEdit ? t('cloudComputer.saveButton') : t('cloudComputer.pairButton'), () => undefined, { primary: true })
  submitBtn.type = 'submit'
  submitBtn.setAttribute('data-codingns-cc-form-submit', '')
  rightBtns.append(cancelBtn, submitBtn)
  buttonRow.append(rightBtns)

  const hostPortRow = dom.createElement('div')
  Object.assign(hostPortRow.style, {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 116px',
    gap: '8px',
  })
  hostPortRow.append(hostField.wrapper, portField.wrapper)

  form.append(nameField.wrapper, hostPortRow, codeField.wrapper)
  if (resolutionBlock !== undefined) {
    form.append(resolutionBlock)
  }
  form.append(defaultWrap)
  if (remoteHelperBlock !== undefined) {
    form.append(remoteHelperBlock)
  }
  form.append(buttonRow)
  box.append(title, errorBox, form)
  dialogOverlay.append(box)
  overlay.append(dialogOverlay)

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const host = hostField.input.value.trim()
    const port = Number.parseInt(portField.input.value.trim(), 10) || CLOUD_COMPUTER_DEFAULT_PORT
    const displayName = nameField.input.value.trim()
    const pairingCode = codeField.input.value.trim()
    const scheme: CloudComputerScheme = existing?.scheme ?? 'http'
    const resolution = isEdit ? readValidatedResolution() : undefined
    const resolutionChanged =
      resolution !== undefined &&
      (resolution.screenWidth !== startWidth || resolution.screenHeight !== startHeight)
    submitBtn.disabled = true
    if (restartActionBtn) restartActionBtn.disabled = true
    submitBtn.textContent = t('cloudComputer.saving')

    const action = isEdit
      ? api.update({
        computerId: existing.id,
        ...(displayName !== '' ? { displayName } : {}),
        host,
        port,
        scheme,
        isDefault: defaultCheckbox.checked,
        ...(resolution !== undefined
          ? { screenWidth: resolution.screenWidth, screenHeight: resolution.screenHeight }
          : {}),
      }).then(async (updated) => {
        if (pairingCode !== '') {
          return api.pair({
            ...(displayName !== '' ? { displayName } : {}),
            host,
            port,
            scheme,
            pairingCode,
            isDefault: defaultCheckbox.checked,
          })
        }
        return updated
      })
      : api.pair({
        ...(displayName !== '' ? { displayName } : {}),
        host,
        port,
        scheme,
        pairingCode,
        isDefault: defaultCheckbox.checked,
      })

    void action.then((saved) => {
      dialogOverlay.remove()
      onDone(saved, { resolutionChanged })
    }).catch((error) => {
      errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
      errorBox.hidden = false
      submitBtn.disabled = false
      if (restartActionBtn) restartActionBtn.disabled = false
      submitBtn.textContent = isEdit ? t('cloudComputer.saveButton') : t('cloudComputer.pairButton')
    })
  })
}

function openLocalInstallDialog(params: {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly api: CloudComputerManagementApi
  readonly t: CodingNsTranslator
  readonly existingCount: number
  readonly onSwitchRemote: () => void
  readonly onDone: (created: CloudComputerClientRecord) => void
}): void {
  const { dom, overlay, api, t, existingCount, onSwitchRemote, onDone } = params
  const dialogOverlay = dom.createElement('div')
  dialogOverlay.setAttribute('data-codingns-cc-install-dialog', '')
  dialogOverlay.setAttribute('role', 'dialog')
  dialogOverlay.setAttribute('aria-modal', 'true')
  Object.assign(dialogOverlay.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '10000',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: dshThemeColor.overlay,
    padding: '16px',
  })

  const box = dom.createElement('section')
  Object.assign(box.style, {
    width: 'min(480px, 100%)',
    maxHeight: '90vh',
    overflowY: 'auto',
    padding: '18px 20px',
    borderRadius: '8px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.menuBackground,
    color: dshThemeColor.labelPrimary,
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
  })

  const title = dom.createElement('strong')
  title.textContent = t('cloudComputer.installLocalTitle')
  title.style.fontSize = '15px'

  const subtitle = dom.createElement('p')
  subtitle.textContent = t('cloudComputer.installLocalSubtitle')
  Object.assign(subtitle.style, {
    margin: '0',
    fontSize: '12px',
    color: dshThemeColor.labelSecondary,
    lineHeight: '1.45',
  })

  const envBanner = dom.createElement('div')
  envBanner.setAttribute('data-codingns-cc-install-env', '')
  Object.assign(envBanner.style, {
    padding: '8px 10px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.surfaceSubtle,
    fontSize: '12px',
    lineHeight: '1.45',
  })
  envBanner.textContent = t('cloudComputer.installLocalChecking')

  const errorBox = dom.createElement('div')
  errorBox.setAttribute('data-codingns-cc-install-error', '')
  errorBox.hidden = true
  Object.assign(errorBox.style, { color: dshThemeColor.error, fontSize: '12px', lineHeight: '1.4' })

  const progressBox = dom.createElement('div')
  progressBox.setAttribute('data-codingns-cc-install-progress', '')
  progressBox.hidden = true
  Object.assign(progressBox.style, {
    padding: '8px 10px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.accent}`,
    background: dshThemeColor.surfaceSubtle,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
    lineHeight: '1.45',
  })

  const unavailableActions = dom.createElement('div')
  unavailableActions.hidden = true
  Object.assign(unavailableActions.style, { display: 'none', alignItems: 'center', gap: '8px', flexWrap: 'wrap' })
  const retryDetectBtn = styledButton(dom, t('cloudComputer.installLocalRetryDetect'), () => {
    void detectEnvironment()
  })
  retryDetectBtn.setAttribute('data-codingns-cc-install-retry', '')
  const switchRemoteBtn = styledButton(dom, t('cloudComputer.installLocalSwitchRemote'), () => {
    cleanup()
    onSwitchRemote()
  })
  switchRemoteBtn.setAttribute('data-codingns-cc-install-switch-remote', '')
  unavailableActions.append(retryDetectBtn, switchRemoteBtn)

  const form = dom.createElement('form')
  form.setAttribute('data-codingns-cc-install-form', '')
  form.hidden = true
  Object.assign(form.style, { display: 'none', flexDirection: 'column', gap: '8px' })

  const nameField = labeledInput(
    dom,
    t('cloudComputer.nameLabel'),
    'text',
    'data-codingns-cc-install-name',
    `${t('cloudComputer.localBadge')} ${existingCount + 1}`,
  )
  const portField = labeledInput(
    dom,
    t('cloudComputer.portLabel'),
    'number',
    'data-codingns-cc-install-port',
    String(CLOUD_COMPUTER_DEFAULT_PORT),
  )

  const installGrid = dom.createElement('div')
  Object.assign(installGrid.style, {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: '8px',
  })

  const memoryField = labeledSelect(
    dom,
    t('cloudComputer.installLocalMemoryLabel'),
    'data-codingns-cc-install-memory',
    [
      { value: '2g', label: '2 GB' },
      { value: '3g', label: t('cloudComputer.installLocalMemoryRecommended') },
      { value: '4g', label: '4 GB' },
      { value: '6g', label: '6 GB' },
      { value: '8g', label: '8 GB' },
    ],
    CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
  )
  const cpusField = labeledSelect(
    dom,
    t('cloudComputer.installLocalCpusLabel'),
    'data-codingns-cc-install-cpus',
    [
      { value: '1', label: '1' },
      { value: '2', label: t('cloudComputer.installLocalCpusRecommended') },
      { value: '4', label: '4' },
      { value: '8', label: '8' },
    ],
    CLOUD_COMPUTER_DEFAULT_CPUS,
  )
  const resolutionField = labeledSelect(
    dom,
    t('cloudComputer.installLocalResolutionLabel'),
    'data-codingns-cc-install-resolution',
    [
      { value: '1280x800', label: '1280 × 800' },
      { value: '1440x900', label: '1440 × 900' },
      { value: '1920x1080', label: '1920 × 1080' },
      { value: '2560x1440', label: '2560 × 1440' },
    ],
    `${CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH}x${CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT}`,
  )
  installGrid.append(nameField.wrapper, portField.wrapper, memoryField.wrapper, cpusField.wrapper)

  // Collapsible custom image override
  let advancedOpen = false
  const advancedToggle = dom.createElement('button')
  advancedToggle.type = 'button'
  advancedToggle.textContent = t('cloudComputer.installLocalAdvanced')
  Object.assign(advancedToggle.style, {
    border: 'none',
    background: 'transparent',
    padding: '0',
    textAlign: 'left',
    fontSize: '11px',
    color: dshThemeColor.labelSecondary,
    cursor: 'pointer',
  })
  const imageField = labeledInput(
    dom,
    t('cloudComputer.installLocalImageLabel'),
    'text',
    'data-codingns-cc-install-image',
    CLOUD_COMPUTER_DEFAULT_IMAGE,
  )
  imageField.wrapper.hidden = true
  imageField.wrapper.style.display = 'none'
  advancedToggle.addEventListener('click', () => {
    advancedOpen = !advancedOpen
    imageField.wrapper.hidden = !advancedOpen
    imageField.wrapper.style.display = advancedOpen ? 'flex' : 'none'
  })

  const buttonRow = dom.createElement('div')
  Object.assign(buttonRow.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '6px' })
  let closed = false
  let statusTimer: ReturnType<typeof setInterval> | undefined
  const cleanup = (): void => {
    closed = true
    if (statusTimer !== undefined) {
      clearInterval(statusTimer)
      statusTimer = undefined
    }
    dialogOverlay.remove()
  }
  const cancelBtn = styledButton(dom, t('cloudComputer.close'), cleanup)
  const submitBtn = styledButton(dom, t('cloudComputer.installLocalButton'), () => undefined, { primary: true })
  submitBtn.type = 'submit'
  submitBtn.setAttribute('data-codingns-cc-install-submit', '')
  buttonRow.append(cancelBtn, submitBtn)

  form.append(installGrid, resolutionField.wrapper, advancedToggle, imageField.wrapper, buttonRow)

  const closeOnlyRow = dom.createElement('div')
  Object.assign(closeOnlyRow.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' })
  closeOnlyRow.append(styledButton(dom, t('cloudComputer.close'), cleanup))

  box.append(title, subtitle, envBanner, errorBox, progressBox, unavailableActions, form, closeOnlyRow)
  dialogOverlay.append(box)
  overlay.append(dialogOverlay)

  const applyEnv = (env: CloudComputerLocalDockerEnv): void => {
    if (closed) return
    if (env.available && env.daemonRunning) {
      envBanner.textContent = t('cloudComputer.installLocalDockerReady', { version: env.dockerVersion ?? '' })
      envBanner.style.borderColor = dshThemeColor.success
      envBanner.style.color = dshThemeColor.success
      portField.input.value = String(env.suggestedPort)
      imageField.input.value = env.defaultImage || CLOUD_COMPUTER_DEFAULT_IMAGE
      form.hidden = false
      form.style.display = 'flex'
      unavailableActions.hidden = true
      unavailableActions.style.display = 'none'
      closeOnlyRow.hidden = true
      closeOnlyRow.style.display = 'none'
      return
    }
    envBanner.textContent = !env.available
      ? t('cloudComputer.installLocalDockerMissing')
      : t('cloudComputer.installLocalDockerStopped', { detail: env.error ?? 'stopped' })
    envBanner.style.borderColor = dshThemeColor.error
    envBanner.style.color = dshThemeColor.error
    form.hidden = true
    form.style.display = 'none'
    unavailableActions.hidden = false
    unavailableActions.style.display = 'flex'
    closeOnlyRow.hidden = false
    closeOnlyRow.style.display = 'flex'
  }

  const detectEnvironment = async (): Promise<void> => {
    errorBox.hidden = true
    envBanner.textContent = t('cloudComputer.installLocalChecking')
    envBanner.style.borderColor = dshThemeColor.border
    envBanner.style.color = dshThemeColor.labelPrimary
    try {
      const env = await api.getLocalDockerEnv()
      applyEnv(env)
    } catch (error) {
      if (closed) return
      applyEnv({
        available: false,
        daemonRunning: false,
        defaultImage: CLOUD_COMPUTER_DEFAULT_IMAGE,
        suggestedPort: CLOUD_COMPUTER_DEFAULT_PORT,
        error: errorText(error),
      })
    }
  }

  const formatStageText = (stage: string, fallback: string): string => {
    switch (stage) {
      case 'pulling':
        return t('cloudComputer.installStagePulling')
      case 'creating':
        return t('cloudComputer.installStageCreating')
      case 'waiting':
        return t('cloudComputer.installStageWaiting')
      case 'pairing':
        return t('cloudComputer.installStagePairing')
      default:
        return fallback || t('cloudComputer.installLocalRunning')
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    errorBox.hidden = true
    submitBtn.disabled = true
    cancelBtn.disabled = true
    submitBtn.textContent = t('cloudComputer.installLocalRunning')
    progressBox.hidden = false
    progressBox.textContent = t('cloudComputer.installStagePulling')

    const parsedPort = Number.parseInt(portField.input.value.trim(), 10)
    const displayName = nameField.input.value.trim()
    const memoryLimit = memoryField.select.value || CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT
    const cpus = cpusField.select.value || CLOUD_COMPUTER_DEFAULT_CPUS
    const [rawW, rawH] = resolutionField.select.value.split('x')
    const screenWidth = Number.parseInt(rawW ?? '', 10) || CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
    const screenHeight = Number.parseInt(rawH ?? '', 10) || CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
    const image = imageField.input.value.trim() || CLOUD_COMPUTER_DEFAULT_IMAGE

    statusTimer = setInterval(() => {
      if (closed) return
      void api.getLocalInstallStatus().then((status) => {
        if (closed) return
        if (status.stage !== 'idle' && status.stage !== 'error') {
          progressBox.textContent = formatStageText(status.stage, status.message)
        }
      }).catch(() => undefined)
    }, 600)

    void api.installLocal({
      ...(displayName !== '' ? { displayName } : {}),
      ...(Number.isInteger(parsedPort) && parsedPort >= 1024 ? { port: parsedPort } : {}),
      memoryLimit,
      cpus,
      screenWidth,
      screenHeight,
      image,
      isDefault: existingCount === 0,
    }).then((created) => {
      if (closed) return
      cleanup()
      onDone(created)
    }).catch((error) => {
      if (closed) return
      if (statusTimer !== undefined) {
        clearInterval(statusTimer)
        statusTimer = undefined
      }
      progressBox.hidden = true
      errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
      errorBox.hidden = false
      submitBtn.disabled = false
      cancelBtn.disabled = false
      submitBtn.textContent = t('cloudComputer.installLocalButton')
    })
  })

  void detectEnvironment()
}

function openUpgradeComputerDialog(params: {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly api: CloudComputerManagementApi
  readonly t: CodingNsTranslator
  readonly record: CloudComputerClientRecord
  readonly initialInfo?: CloudComputerVersionCheckResult | undefined
  readonly onVersionChecked: (info: CloudComputerVersionCheckResult) => void
  readonly onUpgraded: (upgraded: CloudComputerClientRecord) => void | Promise<void>
}): void {
  const { dom, overlay, api, t, record, initialInfo, onVersionChecked, onUpgraded } = params
  const dialogOverlay = dom.createElement('div')
  dialogOverlay.setAttribute('data-codingns-cc-upgrade-dialog', record.id)
  dialogOverlay.setAttribute('role', 'dialog')
  dialogOverlay.setAttribute('aria-modal', 'true')
  Object.assign(dialogOverlay.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '10002',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '16px',
    background: 'rgba(15, 23, 42, 0.56)',
    boxSizing: 'border-box',
  })

  const box = dom.createElement('div')
  Object.assign(box.style, {
    width: 'min(540px, 100%)',
    maxHeight: '90vh',
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    padding: '16px',
    borderRadius: '10px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.cardBackground,
    color: dshThemeColor.labelPrimary,
    boxShadow: '0 20px 56px rgba(0, 0, 0, 0.34)',
  })

  const heading = dom.createElement('h3')
  heading.textContent = t('cloudComputer.versionDialogTitle')
  Object.assign(heading.style, { margin: '0', fontSize: '15px', fontWeight: '600' })

  const subtitle = dom.createElement('div')
  subtitle.textContent = `${record.displayName} (${record.scheme}://${record.host}:${record.port})`
  Object.assign(subtitle.style, { fontSize: '12px', color: dshThemeColor.labelSecondary })

  const summaryBox = dom.createElement('div')
  summaryBox.setAttribute('data-codingns-cc-version-summary', '')
  Object.assign(summaryBox.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    padding: '10px 12px',
    borderRadius: '8px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.surfaceSubtle,
    fontSize: '12px',
  })

  const makeMetaLine = (labelText: string, attr: string): { readonly row: HTMLElement; readonly valueEl: HTMLElement } => {
    const row = dom.createElement('div')
    Object.assign(row.style, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' })
    const labelEl = dom.createElement('span')
    labelEl.textContent = labelText
    labelEl.style.color = dshThemeColor.labelSecondary
    const valueEl = dom.createElement('span')
    valueEl.setAttribute(attr, '')
    valueEl.style.fontWeight = '600'
    valueEl.style.wordBreak = 'break-all'
    row.append(labelEl, valueEl)
    return { row, valueEl }
  }

  const currentLine = makeMetaLine(t('cloudComputer.versionCurrentLabel'), 'data-codingns-cc-version-current')
  const latestLine = makeMetaLine(t('cloudComputer.versionLatestLabel'), 'data-codingns-cc-version-latest')
  const imageLine = makeMetaLine(t('cloudComputer.versionTargetImageLabel'), 'data-codingns-cc-version-image')

  const statusBanner = dom.createElement('div')
  statusBanner.setAttribute('data-codingns-cc-version-status', '')
  Object.assign(statusBanner.style, {
    padding: '7px 10px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.cardBackground,
    fontSize: '12px',
    lineHeight: '1.4',
  })

  const releaseLinkRow = dom.createElement('div')
  releaseLinkRow.hidden = true
  const releaseLink = dom.createElement('a')
  releaseLink.setAttribute('data-codingns-cc-version-release-link', '')
  releaseLink.target = '_blank'
  releaseLink.rel = 'noopener noreferrer'
  releaseLink.textContent = t('cloudComputer.upgradeReleaseLink')
  Object.assign(releaseLink.style, {
    fontSize: '11.5px',
    color: dshThemeColor.accent,
    textDecoration: 'underline',
  })
  releaseLinkRow.append(releaseLink)

  summaryBox.append(currentLine.row, latestLine.row, imageLine.row, statusBanner, releaseLinkRow)

  const preserveHint = dom.createElement('div')
  preserveHint.textContent = t('cloudComputer.upgradePreservesDataHint')
  Object.assign(preserveHint.style, {
    fontSize: '11.5px',
    lineHeight: '1.45',
    color: dshThemeColor.labelSecondary,
  })

  const progressBox = dom.createElement('div')
  progressBox.setAttribute('data-codingns-cc-upgrade-progress', '')
  progressBox.hidden = true
  Object.assign(progressBox.style, {
    padding: '8px 10px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.accent}`,
    background: dshThemeColor.surfaceSubtle,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
    lineHeight: '1.45',
  })

  const errorBox = dom.createElement('div')
  errorBox.setAttribute('data-codingns-cc-upgrade-error', '')
  errorBox.hidden = true
  Object.assign(errorBox.style, {
    fontSize: '12px',
    color: dshThemeColor.error,
    lineHeight: '1.4',
  })

  let activeInfo: CloudComputerVersionCheckResult | undefined = initialInfo
  let closed = false
  let busy = false
  let statusTimer: ReturnType<typeof setInterval> | undefined

  const cleanup = (): void => {
    if (closed) return
    closed = true
    if (statusTimer !== undefined) {
      clearInterval(statusTimer)
      statusTimer = undefined
    }
    dialogOverlay.remove()
  }

  const copyCommand = (text: string, button: HTMLButtonElement, defaultLabel: string): void => {
    const clipboard = (dom.defaultView?.navigator as { readonly clipboard?: { writeText(v: string): Promise<void> } } | undefined)?.clipboard
    void clipboard?.writeText(text).catch(() => undefined)
    button.textContent = t('cloudComputer.remoteDeployCopied')
    setTimeout(() => {
      if (!closed) button.textContent = defaultLabel
    }, 1500)
  }

  const cmdPre = dom.createElement('pre')
  cmdPre.setAttribute('data-codingns-cc-upgrade-command', '')
  Object.assign(cmdPre.style, {
    margin: '0',
    padding: '8px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.surfaceSubtle,
    color: dshThemeColor.labelPrimary,
    fontSize: '10.5px',
    lineHeight: '1.45',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    userSelect: 'all',
  })

  const composePre = dom.createElement('pre')
  composePre.setAttribute('data-codingns-cc-upgrade-compose-command', '')
  composePre.textContent = initialInfo?.composeUpgradeCommand || CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND
  Object.assign(composePre.style, {
    margin: '0',
    padding: '8px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.surfaceSubtle,
    color: dshThemeColor.labelPrimary,
    fontSize: '10.5px',
    lineHeight: '1.45',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    userSelect: 'all',
  })

  const defaultContainerName =
    record.localDocker?.containerName ||
    (record.port !== CLOUD_COMPUTER_DEFAULT_PORT
      ? `dsh-cloud-computer-${record.port}`
      : 'dsh-cloud-computer')
  const defaultVolumePrefix =
    record.localDocker?.volumePrefix || deriveCloudComputerVolumePrefix(defaultContainerName)

  const containerNameField = labeledInput(
    dom,
    t('cloudComputer.upgradeRemoteContainerLabel'),
    'text',
    'data-codingns-cc-upgrade-container-name',
    defaultContainerName,
  )
  const volumePrefixField = labeledInput(
    dom,
    t('cloudComputer.upgradeRemoteVolumePrefixLabel'),
    'text',
    'data-codingns-cc-upgrade-volume-prefix',
    defaultVolumePrefix,
  )
  let volumePrefixManuallyEdited = false

  const refreshManualCommand = (): void => {
    const targetImage = activeInfo?.targetImage || CLOUD_COMPUTER_DEFAULT_IMAGE
    const containerName = containerNameField.input.value.trim() || defaultContainerName
    const volumePrefix = volumePrefixField.input.value.trim() || deriveCloudComputerVolumePrefix(containerName)
    cmdPre.textContent = buildCloudComputerDockerUpgradeCommand({
      image: targetImage,
      containerName,
      volumePrefix,
      port: record.localDocker?.port ?? record.port,
      ...(record.localDocker
        ? {
            memoryLimit: record.localDocker.memoryLimit,
            cpus: record.localDocker.cpus,
            bindHost: '127.0.0.1',
          }
        : {}),
      ...(record.screenWidth !== undefined ? { screenWidth: record.screenWidth } : {}),
      ...(record.screenHeight !== undefined ? { screenHeight: record.screenHeight } : {}),
    })
    composePre.textContent = activeInfo?.composeUpgradeCommand || CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND
  }

  containerNameField.input.addEventListener('input', () => {
    if (!volumePrefixManuallyEdited) {
      volumePrefixField.input.value = deriveCloudComputerVolumePrefix(
        containerNameField.input.value.trim() || defaultContainerName,
      )
    }
    refreshManualCommand()
  })
  volumePrefixField.input.addEventListener('input', () => {
    volumePrefixManuallyEdited = volumePrefixField.input.value.trim() !== ''
    refreshManualCommand()
  })

  const copyCmdBtn = styledButton(dom, t('cloudComputer.upgradeCopyCommand'), () => {
    copyCommand(cmdPre.textContent ?? '', copyCmdBtn, t('cloudComputer.upgradeCopyCommand'))
  })
  copyCmdBtn.setAttribute('data-codingns-cc-upgrade-copy', '')

  const copyComposeBtn = styledButton(dom, t('cloudComputer.remoteDeployCopy'), () => {
    copyCommand(composePre.textContent ?? '', copyComposeBtn, t('cloudComputer.remoteDeployCopy'))
  })
  copyComposeBtn.setAttribute('data-codingns-cc-upgrade-compose-copy', '')

  let upgradeLocalBtn: HTMLButtonElement | undefined

  const renderInfo = (info: CloudComputerVersionCheckResult | undefined): void => {
    activeInfo = info
    if (info === undefined) {
      currentLine.valueEl.textContent = record.daemonVersion ? `v${record.daemonVersion}` : t('cloudComputer.versionUnknown')
      latestLine.valueEl.textContent = '…'
      imageLine.valueEl.textContent = record.localDocker?.image || CLOUD_COMPUTER_DEFAULT_IMAGE
      statusBanner.textContent = t('cloudComputer.versionChecking')
      statusBanner.style.borderColor = dshThemeColor.border
      statusBanner.style.color = dshThemeColor.labelSecondary
      releaseLinkRow.hidden = true
      refreshManualCommand()
      return
    }
    const shaSuffix = info.currentBuildSha ? ` (${info.currentBuildSha})` : ''
    currentLine.valueEl.textContent = info.currentVersion
      ? `v${info.currentVersion}${shaSuffix}`
      : t('cloudComputer.versionUnknown')
    const sourceLabel =
      info.latestSource === 'remote'
        ? t('cloudComputer.versionSourceRemote')
        : t('cloudComputer.versionSourceBundled')
    latestLine.valueEl.textContent = `v${info.latestVersion} (${sourceLabel})`
    imageLine.valueEl.textContent = info.targetImage

    if (info.status === 'update-available') {
      statusBanner.textContent = t('cloudComputer.versionStatusUpdateAvailable', {
        current: info.currentVersion ?? t('cloudComputer.versionUnknown'),
        latest: info.latestVersion,
      })
      statusBanner.style.borderColor = dshThemeColor.accent
      statusBanner.style.color = dshThemeColor.accent
    } else if (info.status === 'up-to-date') {
      statusBanner.textContent = t('cloudComputer.versionStatusUpToDate', {
        current: info.currentVersion ?? info.latestVersion,
      })
      statusBanner.style.borderColor = dshThemeColor.success
      statusBanner.style.color = dshThemeColor.success
    } else if (info.status === 'ahead') {
      statusBanner.textContent = t('cloudComputer.versionStatusAhead', {
        current: info.currentVersion ?? '',
        latest: info.latestVersion,
      })
      statusBanner.style.borderColor = dshThemeColor.border
      statusBanner.style.color = dshThemeColor.labelPrimary
    } else {
      statusBanner.textContent = t('cloudComputer.versionStatusUnknown')
      statusBanner.style.borderColor = dshThemeColor.border
      statusBanner.style.color = dshThemeColor.labelSecondary
    }

    if (info.releaseUrl) {
      releaseLink.href = info.releaseUrl
      releaseLinkRow.hidden = false
    } else {
      releaseLinkRow.hidden = true
    }

    if (upgradeLocalBtn !== undefined && !busy) {
      upgradeLocalBtn.textContent = info.updateAvailable
        ? t('cloudComputer.upgradeLocalButton')
        : t('cloudComputer.upgradeLocalReinstallButton')
    }
    refreshManualCommand()
  }

  const runVersionCheck = async (refreshRemote: boolean): Promise<void> => {
    if (typeof api.checkVersion !== 'function') return
    errorBox.hidden = true
    recheckBtn.disabled = true
    if (activeInfo === undefined || refreshRemote) {
      statusBanner.textContent = t('cloudComputer.versionChecking')
    }
    try {
      const info = await api.checkVersion(record.id, { refreshRemote, probeLive: true })
      if (closed) return
      renderInfo(info)
      onVersionChecked(info)
    } catch (error) {
      if (closed) return
      errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
      errorBox.hidden = false
    } finally {
      if (!closed) recheckBtn.disabled = busy
    }
  }

  const recheckBtn = styledButton(dom, t('cloudComputer.versionRecheck'), () => {
    void runVersionCheck(true)
  })
  recheckBtn.setAttribute('data-codingns-cc-version-recheck', '')

  const closeBtn = styledButton(dom, t('cloudComputer.close'), () => {
    if (!busy) cleanup()
  })
  closeBtn.setAttribute('data-codingns-cc-upgrade-close', '')

  const formatUpgradeStage = (stage: string, fallback: string): string => {
    switch (stage) {
      case 'pulling':
        return t('cloudComputer.upgradeStagePulling')
      case 'stopping':
        return t('cloudComputer.upgradeStageStopping')
      case 'recreating':
        return t('cloudComputer.upgradeStageRecreating')
      case 'waiting':
        return t('cloudComputer.upgradeStageWaiting')
      case 'verifying':
        return t('cloudComputer.upgradeStageVerifying')
      case 'rolling_back':
        return t('cloudComputer.upgradeStageRollingBack')
      default:
        return fallback || t('cloudComputer.upgradeLocalRunning')
    }
  }

  box.append(heading, subtitle, summaryBox, preserveHint)

  if (record.localDocker) {
    const manualDetails = dom.createElement('details')
    Object.assign(manualDetails.style, {
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
      fontSize: '12px',
    })
    const manualSummary = dom.createElement('summary')
    manualSummary.textContent = t('cloudComputer.upgradeManualToggle')
    manualSummary.style.cursor = 'pointer'
    manualSummary.style.color = dshThemeColor.labelSecondary
    const manualBody = dom.createElement('div')
    Object.assign(manualBody.style, { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' })
    manualBody.append(cmdPre, copyCmdBtn)
    manualDetails.append(manualSummary, manualBody)
    box.append(progressBox, errorBox, manualDetails)

    upgradeLocalBtn = styledButton(
      dom,
      initialInfo?.updateAvailable
        ? t('cloudComputer.upgradeLocalButton')
        : t('cloudComputer.upgradeLocalReinstallButton'),
      () => {
        if (busy || typeof api.upgradeLocal !== 'function') return
        busy = true
        errorBox.hidden = true
        progressBox.hidden = false
        progressBox.textContent = t('cloudComputer.upgradeStagePulling')
        upgradeLocalBtn!.disabled = true
        upgradeLocalBtn!.textContent = t('cloudComputer.upgradeLocalRunning')
        recheckBtn.disabled = true
        closeBtn.disabled = true

        if (typeof api.getLocalUpgradeStatus === 'function') {
          statusTimer = setInterval(() => {
            if (closed) return
            void api.getLocalUpgradeStatus().then((status) => {
              if (closed) return
              if (status.stage !== 'idle' && status.stage !== 'error') {
                progressBox.textContent = formatUpgradeStage(status.stage, status.message)
              }
            }).catch(() => undefined)
          }, 600)
        }

        void api.upgradeLocal(record.id, {
          ...(activeInfo?.targetImage ? { image: activeInfo.targetImage } : {}),
          ...(activeInfo?.latestVersion ? { targetVersion: activeInfo.latestVersion } : {}),
        }).then(async (upgraded) => {
          if (closed) return
          cleanup()
          await onUpgraded(upgraded)
        }).catch((error) => {
          if (closed) return
          if (statusTimer !== undefined) {
            clearInterval(statusTimer)
            statusTimer = undefined
          }
          busy = false
          progressBox.hidden = true
          errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
          errorBox.hidden = false
          upgradeLocalBtn!.disabled = false
          upgradeLocalBtn!.textContent = activeInfo?.updateAvailable
            ? t('cloudComputer.upgradeLocalButton')
            : t('cloudComputer.upgradeLocalReinstallButton')
          recheckBtn.disabled = false
          closeBtn.disabled = false
        })
      },
      { primary: true },
    )
    upgradeLocalBtn.setAttribute('data-codingns-cc-upgrade-local-submit', '')
  } else {
    const remoteSection = dom.createElement('div')
    remoteSection.setAttribute('data-codingns-cc-upgrade-remote-section', '')
    Object.assign(remoteSection.style, { display: 'flex', flexDirection: 'column', gap: '8px' })

    const remoteTitle = dom.createElement('strong')
    remoteTitle.textContent = t('cloudComputer.upgradeRemoteHeading')
    remoteTitle.style.fontSize = '12.5px'

    const remoteHint = dom.createElement('div')
    remoteHint.textContent = t('cloudComputer.upgradeRemoteHint')
    Object.assign(remoteHint.style, { fontSize: '11.5px', color: dshThemeColor.labelSecondary, lineHeight: '1.45' })

    const paramsRow = dom.createElement('div')
    Object.assign(paramsRow.style, { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' })
    paramsRow.append(containerNameField.wrapper, volumePrefixField.wrapper)

    const composeTitle = dom.createElement('strong')
    composeTitle.textContent = t('cloudComputer.upgradeComposeHeading')
    composeTitle.style.fontSize = '12px'

    const dockerActions = dom.createElement('div')
    Object.assign(dockerActions.style, { display: 'flex', justifyContent: 'flex-start' })
    dockerActions.append(copyCmdBtn)

    const composeActions = dom.createElement('div')
    Object.assign(composeActions.style, { display: 'flex', justifyContent: 'flex-start' })
    composeActions.append(copyComposeBtn)

    remoteSection.append(
      remoteTitle,
      remoteHint,
      paramsRow,
      cmdPre,
      dockerActions,
      composeTitle,
      composePre,
      composeActions,
    )
    box.append(errorBox, remoteSection)
  }

  const footer = dom.createElement('div')
  Object.assign(footer.style, {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '8px',
    marginTop: '4px',
  })
  const footerRight = dom.createElement('div')
  Object.assign(footerRight.style, { display: 'flex', alignItems: 'center', gap: '8px' })
  if (upgradeLocalBtn !== undefined) {
    footerRight.append(closeBtn, upgradeLocalBtn)
  } else {
    footerRight.append(closeBtn)
  }
  footer.append(recheckBtn, footerRight)
  box.append(footer)

  dialogOverlay.append(box)
  dialogOverlay.addEventListener('click', (event) => {
    if (event.target === dialogOverlay && !busy) cleanup()
  })
  overlay.append(dialogOverlay)

  renderInfo(initialInfo)
  void runVersionCheck(false)
}

function openDeleteComputerDialog(params: {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly record: CloudComputerClientRecord
  readonly t: CodingNsTranslator
}): Promise<{ readonly removeContainer: boolean; readonly removeVolumes: boolean } | null> {
  return new Promise((resolve) => {
    const { dom, overlay, record, t } = params
    const confirmOverlay = dom.createElement('div')
    confirmOverlay.setAttribute('data-codingns-cc-confirm-dialog', '')
    confirmOverlay.setAttribute('role', 'dialog')
    confirmOverlay.setAttribute('aria-modal', 'true')
    Object.assign(confirmOverlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '10001',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: dshThemeColor.overlay,
      padding: '16px',
    })

    const box = dom.createElement('section')
    Object.assign(box.style, {
      width: 'min(420px, 100%)',
      padding: '18px 20px',
      borderRadius: '8px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.menuBackground,
      color: dshThemeColor.labelPrimary,
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
    })
    const heading = dom.createElement('strong')
    heading.textContent = t('cloudComputer.removeComputer')
    const body = dom.createElement('p')
    body.textContent = t('cloudComputer.confirmRemove', { name: record.displayName })
    body.style.margin = '0'
    body.style.fontSize = '12px'
    body.style.color = dshThemeColor.labelSecondary

    box.append(heading, body)

    let removeContainerCheckbox: HTMLInputElement | undefined
    let removeVolumesCheckbox: HTMLInputElement | undefined
    if (record.localDocker) {
      const containerLabel = dom.createElement('label')
      Object.assign(containerLabel.style, { display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: '12px', cursor: 'pointer' })
      removeContainerCheckbox = dom.createElement('input') as HTMLInputElement
      removeContainerCheckbox.type = 'checkbox'
      removeContainerCheckbox.checked = true
      removeContainerCheckbox.setAttribute('data-codingns-cc-delete-container', '')
      const containerText = dom.createElement('span')
      containerText.textContent = t('cloudComputer.confirmRemoveContainerOption', {
        container: record.localDocker.containerName,
      })
      containerLabel.append(removeContainerCheckbox, containerText)

      const volumeLabel = dom.createElement('label')
      Object.assign(volumeLabel.style, { display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: '12px', paddingLeft: '16px', color: dshThemeColor.labelSecondary, cursor: 'pointer' })
      removeVolumesCheckbox = dom.createElement('input') as HTMLInputElement
      removeVolumesCheckbox.type = 'checkbox'
      removeVolumesCheckbox.checked = false
      removeVolumesCheckbox.setAttribute('data-codingns-cc-delete-volumes', '')
      const volumeText = dom.createElement('span')
      volumeText.textContent = t('cloudComputer.confirmRemoveVolumesOption')
      volumeLabel.append(removeVolumesCheckbox, volumeText)

      removeContainerCheckbox.addEventListener('change', () => {
        if (!removeContainerCheckbox!.checked) {
          removeVolumesCheckbox!.checked = false
          removeVolumesCheckbox!.disabled = true
        } else {
          removeVolumesCheckbox!.disabled = false
        }
      })

      box.append(containerLabel, volumeLabel)
    } else {
      const remoteNote = dom.createElement('p')
      remoteNote.textContent = t('cloudComputer.confirmRemoveRemoteNote')
      remoteNote.style.margin = '0'
      remoteNote.style.fontSize = '11px'
      remoteNote.style.color = dshThemeColor.labelSecondary
      box.append(remoteNote)
    }

    const buttons = dom.createElement('div')
    Object.assign(buttons.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '4px' })
    const settle = (accepted: boolean): void => {
      confirmOverlay.remove()
      if (!accepted) {
        resolve(null)
        return
      }
      resolve({
        removeContainer: removeContainerCheckbox?.checked === true,
        removeVolumes: removeContainerCheckbox?.checked === true && removeVolumesCheckbox?.checked === true,
      })
    }
    const cancelBtn = styledButton(dom, t('cloudComputer.close'), () => settle(false))
    cancelBtn.setAttribute('data-codingns-cc-confirm-cancel', '')
    const acceptBtn = styledButton(dom, t('cloudComputer.removeComputer'), () => settle(true), { danger: true })
    acceptBtn.setAttribute('data-codingns-cc-confirm-accept', '')
    buttons.append(cancelBtn, acceptBtn)
    box.append(buttons)
    confirmOverlay.append(box)
    overlay.append(confirmOverlay)
  })
}

function createClientPairingCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint8Array(8)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  let raw = ''
  for (const byte of bytes) {
    raw += alphabet[byte % alphabet.length]!
  }
  return `CC-${raw.slice(0, 4)}-${raw.slice(4, 8)}`
}

function openConfirmDialog(params: {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly title: string
  readonly message: string
  readonly confirmLabel: string
  readonly cancelLabel: string
}): Promise<boolean> {
  return new Promise((resolve) => {
    const { dom, overlay, title, message, confirmLabel, cancelLabel } = params
    const confirmOverlay = dom.createElement('div')
    confirmOverlay.setAttribute('data-codingns-cc-confirm-dialog', '')
    confirmOverlay.setAttribute('role', 'dialog')
    confirmOverlay.setAttribute('aria-modal', 'true')
    Object.assign(confirmOverlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '10001',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: dshThemeColor.overlay,
      padding: '16px',
    })

    const box = dom.createElement('section')
    Object.assign(box.style, {
      width: 'min(400px, 100%)',
      padding: '18px 20px',
      borderRadius: '8px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.menuBackground,
      color: dshThemeColor.labelPrimary,
      display: 'flex',
      flexDirection: 'column',
      gap: '10px',
    })
    const heading = dom.createElement('strong')
    heading.textContent = title
    const body = dom.createElement('p')
    body.textContent = message
    body.style.margin = '0'
    body.style.fontSize = '12px'
    body.style.color = dshThemeColor.labelSecondary

    const buttons = dom.createElement('div')
    Object.assign(buttons.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' })
    const settle = (accepted: boolean): void => {
      confirmOverlay.remove()
      resolve(accepted)
    }
    const cancelBtn = styledButton(dom, cancelLabel, () => settle(false))
    cancelBtn.setAttribute('data-codingns-cc-confirm-cancel', '')
    const acceptBtn = styledButton(dom, confirmLabel, () => settle(true), { primary: true })
    acceptBtn.setAttribute('data-codingns-cc-confirm-accept', '')
    buttons.append(cancelBtn, acceptBtn)
    box.append(heading, body, buttons)
    confirmOverlay.append(box)
    overlay.append(confirmOverlay)
  })
}

export function computeNormalizedPoint(
  event: { readonly clientX?: number; readonly clientY?: number },
  frameImg: HTMLElement,
  canvas: HTMLElement,
): { readonly xRatio: number; readonly yRatio: number } | null {
  if (typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return null
  const imgRect = typeof frameImg.getBoundingClientRect === 'function' ? frameImg.getBoundingClientRect() : undefined
  const canvasRect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : undefined
  const rect = imgRect !== undefined && imgRect.width > 0 && imgRect.height > 0 ? imgRect : canvasRect
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) return null

  let contentLeft = rect.left
  let contentTop = rect.top
  let contentWidth = rect.width
  let contentHeight = rect.height
  const img = frameImg as Partial<HTMLImageElement>
  if (
    rect === imgRect &&
    typeof img.naturalWidth === 'number' &&
    typeof img.naturalHeight === 'number' &&
    img.naturalWidth > 0 &&
    img.naturalHeight > 0
  ) {
    const naturalRatio = img.naturalWidth / img.naturalHeight
    const boxRatio = rect.width / rect.height
    if (Math.abs(naturalRatio - boxRatio) > 0.001) {
      if (boxRatio > naturalRatio) {
        contentWidth = rect.height * naturalRatio
        contentLeft = rect.left + (rect.width - contentWidth) / 2
      } else {
        contentHeight = rect.width / naturalRatio
        contentTop = rect.top + (rect.height - contentHeight) / 2
      }
    }
  }

  const xRatio = clampUnit((event.clientX - contentLeft) / contentWidth)
  const yRatio = clampUnit((event.clientY - contentTop) / contentHeight)
  return { xRatio, yRatio }
}

function toSessionPoint(
  ratio: { readonly xRatio: number; readonly yRatio: number },
  session: DesktopSessionInfo | undefined,
): { readonly x: number; readonly y: number } {
  const width = session !== undefined && session.width > 0 ? session.width : CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
  const height = session !== undefined && session.height > 0 ? session.height : CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
  return {
    x: Math.round(ratio.xRatio * width),
    y: Math.round(ratio.yRatio * height),
  }
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, Number(value.toFixed(4))))
}

function mapKeyboardEventToStep(event: { readonly key?: string }): DesktopActionStep | null {
  const key = event.key
  if (typeof key !== 'string' || key === '') return null
  const specialMap: Record<string, string> = {
    Enter: 'Return',
    Escape: 'Escape',
    Backspace: 'BackSpace',
    Tab: 'Tab',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
  }
  if (key in specialMap) return { action: 'key', key: specialMap[key]! }
  if (key.length === 1) return { action: 'type', text: key }
  return null
}

function computerStatusText(status: CloudComputerClientRecord['status'], t: CodingNsTranslator): string {
  const map: Record<CloudComputerClientRecord['status'], string> = {
    configured: 'cloudComputer.statusConfigured',
    checking: 'cloudComputer.statusChecking',
    ready: 'cloudComputer.statusReady',
    unreachable: 'cloudComputer.statusUnreachable',
    auth_required: 'cloudComputer.statusAuthRequired',
    disabled: 'cloudComputer.statusDisabled',
  }
  return t(map[status] ?? 'cloudComputer.statusUnknown')
}

function labeledInput(
  dom: Document,
  label: string,
  type: string,
  attribute: string,
  initial: string,
): { wrapper: HTMLElement; input: HTMLInputElement } {
  const wrapper = dom.createElement('label')
  Object.assign(wrapper.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: '0',
    fontSize: '12px',
    color: dshThemeColor.labelSecondary,
  })
  const text = dom.createElement('span')
  text.textContent = label
  const input = dom.createElement('input')
  input.type = type
  input.value = initial
  input.setAttribute(attribute, '')
  Object.assign(input.style, {
    width: '100%',
    minHeight: '30px',
    padding: '4px 8px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.inputBackground,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
    boxSizing: 'border-box',
  })
  wrapper.append(text, input)
  return { wrapper, input }
}

function labeledSelect(
  dom: Document,
  label: string,
  attribute: string,
  options: readonly { readonly value: string; readonly label: string }[],
  initial: string,
): { wrapper: HTMLElement; select: HTMLSelectElement } {
  const wrapper = dom.createElement('label')
  Object.assign(wrapper.style, {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: '0',
    fontSize: '12px',
    color: dshThemeColor.labelSecondary,
  })
  const text = dom.createElement('span')
  text.textContent = label
  const select = dom.createElement('select') as HTMLSelectElement
  select.setAttribute(attribute, '')
  Object.assign(select.style, {
    width: '100%',
    height: '30px',
    padding: '0 8px',
    borderRadius: '6px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.inputBackground,
    color: dshThemeColor.labelPrimary,
    fontSize: '12px',
    boxSizing: 'border-box',
  })
  for (const opt of options) {
    const optionEl = dom.createElement('option') as HTMLOptionElement
    optionEl.value = opt.value
    optionEl.textContent = opt.label
    if (opt.value === initial) optionEl.selected = true
    select.append(optionEl)
  }
  select.value = initial
  wrapper.append(text, select)
  return { wrapper, select }
}

type CloudComputerIconName =
  | 'panelLeft'
  | 'chevronDown'
  | 'chevronRight'
  | 'refresh'
  | 'close'
  | 'takeover'
  | 'release'
  | 'folder'
  | 'terminal'
  | 'browser'
  | 'keyboard'
  | 'clipboard'
  | 'sessions'
  | 'snapshots'
  | 'star'
  | 'pulse'
  | 'edit'
  | 'trash'
  | 'play'
  | 'stop'
  | 'restart'
  | 'plus'
  | 'download'
  | 'upgrade'
  | 'link'
  | 'pip'
  | 'zoomIn'
  | 'zoomOut'

interface SessionUsageView {
  readonly kind: 'idle' | 'self' | 'other_user' | 'agent'
  readonly label: string
  readonly dotColor: string
}

function formatSessionUsage(
  lock: DesktopSessionInfo['lock'],
  viewerId: string,
  t: CodingNsTranslator,
): SessionUsageView {
  if (lock.mode === 'idle') {
    return {
      kind: 'idle',
      label: t('cloudComputer.usageIdle'),
      dotColor: '#22c55e',
    }
  }
  if (lock.mode === 'user') {
    if (isSameUserHolder(lock.holderId, viewerId)) {
      return {
        kind: 'self',
        label: t('cloudComputer.usageYou'),
        dotColor: dshThemeColor.accent,
      }
    }
    return {
      kind: 'other_user',
      label: t('cloudComputer.usageOtherUser'),
      dotColor: '#f59e0b',
    }
  }
  const agentLabel = lock.holderLabel?.trim() || lock.holderId?.trim() || 'Agent'
  return {
    kind: 'agent',
    label: agentLabel,
    dotColor: '#8b5cf6',
  }
}

function createToolbarCountBadge(dom: Document): HTMLElement {
  const badge = dom.createElement('span')
  badge.hidden = true
  Object.assign(badge.style, {
    fontSize: '10px',
    fontWeight: '600',
    lineHeight: '1',
    marginLeft: '3px',
    color: dshThemeColor.labelSecondary,
  })
  return badge
}

function iconButton(
  dom: Document,
  icon: CloudComputerIconName,
  label: string,
  onClick: () => void,
  options?: { readonly primary?: boolean; readonly compact?: boolean; readonly danger?: boolean },
): HTMLButtonElement {
  const size = options?.compact ? '24px' : '28px'
  const button = dom.createElement('button')
  button.type = 'button'
  button.setAttribute('data-codingns-cc-icon-btn', '')
  if (options?.primary === true) button.setAttribute('data-variant', 'primary')
  if (options?.danger === true) button.setAttribute('data-codingns-cc-danger', '')
  button.setAttribute('aria-label', label)
  button.title = label
  button.addEventListener('click', onClick)
  Object.assign(button.style, {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: size,
    height: size,
    padding: options?.compact ? '0 4px' : '0 6px',
    borderRadius: '6px',
    border: `1px solid ${options?.primary ? dshThemeColor.accent : dshThemeColor.border}`,
    background: options?.primary ? dshThemeColor.accent : dshThemeColor.buttonBackground,
    color: options?.primary ? dshThemeColor.primaryForeground : dshThemeColor.labelPrimary,
    cursor: 'pointer',
    boxSizing: 'border-box',
  })
  button.append(createToolbarIconSvg(dom, icon, options?.compact ? 13 : 15))
  return button
}

function createToolbarIconSvg(dom: Document, name: CloudComputerIconName, size: number): SVGSVGElement {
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

  const add = (tag: string, attrs: Record<string, string>): void => {
    const el = dom.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    svg.append(el)
  }

  switch (name) {
    case 'panelLeft':
      add('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' })
      add('line', { x1: '9', y1: '4', x2: '9', y2: '20' })
      break
    case 'chevronDown':
      add('polyline', { points: '6 9 12 15 18 9' })
      break
    case 'chevronRight':
      add('polyline', { points: '9 6 15 12 9 18' })
      break
    case 'refresh':
      add('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' })
      add('polyline', { points: '21 3 21 9 15 9' })
      break
    case 'close':
      add('line', { x1: '18', y1: '6', x2: '6', y2: '18' })
      add('line', { x1: '6', y1: '6', x2: '18', y2: '18' })
      break
    case 'takeover':
      add('path', { d: 'M5 3l14 8-6.5 1.8L10.7 19 5 3z' })
      break
    case 'release':
      add('rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' })
      add('path', { d: 'M8 11V7a4 4 0 0 1 7.6-1.7' })
      break
    case 'folder':
      add('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z' })
      break
    case 'terminal':
      add('rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' })
      add('polyline', { points: '7 9 10 12 7 15' })
      add('line', { x1: '12', y1: '15', x2: '17', y2: '15' })
      break
    case 'browser':
      add('circle', { cx: '12', cy: '12', r: '9' })
      add('line', { x1: '3', y1: '12', x2: '21', y2: '12' })
      add('path', { d: 'M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' })
      break
    case 'keyboard':
      add('rect', { x: '2', y: '5', width: '20', height: '14', rx: '2' })
      add('line', { x1: '6', y1: '9', x2: '6.01', y2: '9' })
      add('line', { x1: '10', y1: '9', x2: '10.01', y2: '9' })
      add('line', { x1: '14', y1: '9', x2: '14.01', y2: '9' })
      add('line', { x1: '18', y1: '9', x2: '18.01', y2: '9' })
      add('line', { x1: '7', y1: '15', x2: '17', y2: '15' })
      break
    case 'clipboard':
      add('rect', { x: '5', y: '4', width: '14', height: '17', rx: '2' })
      add('path', { d: 'M9 4.5h6a1 1 0 0 0-1-1.5h-4a1 1 0 0 0-1 1.5z' })
      add('line', { x1: '9', y1: '11', x2: '15', y2: '11' })
      add('line', { x1: '9', y1: '15', x2: '13', y2: '15' })
      break
    case 'sessions':
      add('rect', { x: '3', y: '4', width: '14', height: '10', rx: '2' })
      add('path', { d: 'M7 18h12a2 2 0 0 0 2-2V8' })
      break
    case 'snapshots':
      add('circle', { cx: '12', cy: '12', r: '9' })
      add('polyline', { points: '12 7 12 12 15.5 14' })
      break
    case 'star':
      add('polygon', { points: '12 3 14.9 8.9 21.4 9.8 16.7 14.4 17.8 20.9 12 17.8 6.2 20.9 7.3 14.4 2.6 9.8 9.1 8.9 12 3' })
      break
    case 'pulse':
      add('polyline', { points: '3 12 7 12 10 5 14 19 17 12 21 12' })
      break
    case 'edit':
      add('path', { d: 'M12 20h9' })
      add('path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z' })
      break
    case 'trash':
      add('polyline', { points: '3 6 5 6 21 6' })
      add('path', { d: 'M8 6V4h8v2' })
      add('path', { d: 'M6 6l1 14h10l1-14' })
      break
    case 'play':
      add('polygon', { points: '6 4 20 12 6 20 6 4' })
      break
    case 'stop':
      add('rect', { x: '6', y: '6', width: '12', height: '12', rx: '2' })
      break
    case 'restart':
      add('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' })
      add('polyline', { points: '3 3 3 8 8 8' })
      break
    case 'plus':
      add('line', { x1: '12', y1: '5', x2: '12', y2: '19' })
      add('line', { x1: '5', y1: '12', x2: '19', y2: '12' })
      break
    case 'download':
      add('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' })
      add('polyline', { points: '7 10 12 15 17 10' })
      add('line', { x1: '12', y1: '15', x2: '12', y2: '3' })
      break
    case 'upgrade':
      add('circle', { cx: '12', cy: '12', r: '9' })
      add('polyline', { points: '8 12 12 8 16 12' })
      add('line', { x1: '12', y1: '16', x2: '12', y2: '8' })
      break
    case 'link':
      add('path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' })
      add('path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' })
      break
    case 'pip':
      add('rect', { x: '2', y: '4', width: '20', height: '16', rx: '2' })
      add('rect', { x: '11', y: '11', width: '9', height: '7', rx: '1' })
      break
    case 'zoomIn':
      add('circle', { cx: '11', cy: '11', r: '7' })
      add('line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' })
      add('line', { x1: '11', y1: '8', x2: '11', y2: '14' })
      add('line', { x1: '8', y1: '11', x2: '14', y2: '11' })
      break
    case 'zoomOut':
      add('circle', { cx: '11', cy: '11', r: '7' })
      add('line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' })
      add('line', { x1: '8', y1: '11', x2: '14', y2: '11' })
      break
  }
  return svg
}

function styledButton(
  dom: Document,
  label: string,
  onClick: () => void,
  options?: { readonly primary?: boolean; readonly danger?: boolean },
): HTMLButtonElement {
  const button = dom.createElement('button')
  button.type = 'button'
  button.setAttribute('data-codingns-cc-btn', '')
  const variant = options?.primary ? 'primary' : options?.danger ? 'danger' : 'secondary'
  button.setAttribute('data-variant', variant)
  button.textContent = label
  button.addEventListener('click', onClick)
  Object.assign(button.style, {
    minHeight: '28px',
    padding: '0 10px',
    borderRadius: '6px',
    border: `1px solid ${options?.primary ? dshThemeColor.accent : options?.danger ? dshThemeColor.error : dshThemeColor.border}`,
    background: options?.primary ? dshThemeColor.accent : dshThemeColor.buttonBackground,
    color: options?.primary ? dshThemeColor.primaryForeground : options?.danger ? dshThemeColor.error : dshThemeColor.labelPrimary,
    cursor: 'pointer',
    fontSize: '12px',
  })
  return button
}

function clearChildren(element: HTMLElement): void {
  for (const child of [...element.children]) child.remove()
  element.textContent = ''
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
