import { CLOUD_COMPUTER_DEFAULT_SESSION_ID } from '../../../shared/contracts/cloud-computer.js'
import type { CloudComputerManagementApi } from '../../cloud-computer-api.js'
import { isCloudComputerMobileViewport } from '../../cloud-computer-sidebar-entry.js'
import type { CodingNsTranslator } from '../../locale.js'
import { h } from '../ui.js'
import { createComputerActions } from './computer-actions.js'
import type { CloudComputerUiState, WindowContext, WindowHooks } from './context.js'
import { createControl } from './control.js'
import { createDataLoader } from './data.js'
import { createHeader } from './header.js'
import { createLayoutController } from './layout.js'
import { createNotice } from './notice.js'
import { createSessionActions } from './session-actions.js'
import { createSidebar } from './sidebar.js'
import { createViewerStatus } from './status.js'
import { createToolbar } from './toolbar.js'
import { createViewer } from './viewer.js'

export interface CloudComputerWindowTarget {
  readonly computerId?: string
  readonly sessionId?: string
}

export interface CloudComputerWindowParams {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly dialog: HTMLElement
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
}

export interface CloudComputerWindowController {
  refresh(): void
  selectTarget(target: CloudComputerWindowTarget): void
  dispose(): void
}

/**
 * 把管理窗口的各个部分组装起来：
 * 先创建所有模块（它们把自己的能力登记到 hooks 上），再拼 DOM、挂监听、做首次渲染。
 */
export function mountCloudComputerWindow(params: CloudComputerWindowParams): CloudComputerWindowController {
  const { dom, overlay, dialog, body, api, t, viewerId } = params
  const lifetime = new AbortController()
  const view = { isMobile: isCloudComputerMobileViewport(dom) }

  const state: CloudComputerUiState = {
    computers: [],
    listLoaded: false,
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
    sidebarCollapsed: view.isMobile,
    activePopover: null,
    notice: '',
    snapshotStatus: '',
    disposed: false,
  }

  const ctx: WindowContext = {
    dom,
    t,
    api,
    overlay,
    viewerId,
    lifetime,
    timings: {
      pollIntervalMs: params.pollIntervalMs,
      pngPollIntervalMs: params.pngPollIntervalMs,
      heartbeatIntervalMs: params.heartbeatIntervalMs,
    },
    state,
    hooks: {} as WindowHooks,
    view,
    requestClose: params.requestClose,
  }
  const { hooks } = ctx

  // ── 创建各模块（顺序无关紧要，但都必须赶在首次渲染之前）──
  const notice = createNotice(ctx)
  const header = createHeader(ctx)
  const toolbar = createToolbar(ctx)
  const viewer = createViewer(ctx, toolbar)
  const computerActions = createComputerActions(ctx)
  const sidebar = createSidebar(ctx, computerActions)
  const control = createControl(ctx, toolbar)
  createSessionActions(ctx, toolbar)
  const data = createDataLoader(ctx)

  // ── 拼 DOM：提示条 + 栅格(侧栏 / 标题栏 / 主区域(空状态 + 画面区(工具栏 + 画布))) ──
  const viewerSection = h(dom, 'section', 'cc-viewer')
  viewerSection.setAttribute('data-codingns-cc-viewer', '')
  viewerSection.hidden = true
  viewerSection.style.display = 'none'
  viewerSection.append(toolbar.toolbar, viewer.canvas)

  const main = h(dom, 'div', 'cc-main')
  main.setAttribute('data-codingns-cc-main', '')
  main.append(viewer.loadingCard, viewer.emptyStateCard, viewerSection)

  const layout = h(dom, 'div', 'cc-layout')
  layout.setAttribute('data-codingns-cc-layout', '')
  layout.append(sidebar.sidebar, header.header, main)

  const root = h(dom, 'div', 'cc-panel')
  root.setAttribute('data-codingns-cc-panel', '')
  root.append(notice, layout)
  body.append(root)

  createViewerStatus(ctx, { toolbar, viewer, viewerSection })
  const layoutController = createLayoutController(ctx, { root, dialog, layout, main, header, sidebar, toolbar, viewer })

  // ── 全局监听 ──
  const onWindowKeyDown = (event: Event): void => {
    if ((event as KeyboardEvent).key !== 'Escape') return
    if (header.isAddMenuOpen()) header.closeAddMenu()
    if (state.activePopover !== null) hooks.setActivePopover(null)
  }
  const onWindowResize = (): void => {
    if (state.disposed) return
    if (view.isMobile !== isCloudComputerMobileViewport(dom)) layoutController.applyResponsiveLayout()
  }
  dom.defaultView?.addEventListener('keydown', onWindowKeyDown)
  dom.defaultView?.addEventListener('resize', onWindowResize)

  // ── 首次渲染与加载 ──
  data.startPolling()
  layoutController.applyResponsiveLayout()
  hooks.renderComputers()
  hooks.renderSessions()
  hooks.renderSnapshots()
  hooks.renderViewerStatus()
  hooks.syncFrameStream()
  void hooks.refreshAll()

  return {
    refresh() {
      void hooks.refreshAll()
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
        hooks.stopHeartbeat()
        hooks.setActivePopover(null)
      }
      hooks.renderComputers()
      hooks.syncFrameStream()
      hooks.renderViewerStatus()
      void hooks.refreshAll()
    },
    dispose() {
      if (state.disposed) return
      state.disposed = true
      lifetime.abort()
      dom.defaultView?.removeEventListener('keydown', onWindowKeyDown)
      dom.defaultView?.removeEventListener('resize', onWindowResize)
      data.dispose()
      control.dispose()
      viewer.dispose()
      hooks.clearNoticeTimer()
      header.dispose()
      root.remove()
    },
  }
}
