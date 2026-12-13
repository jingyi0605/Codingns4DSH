import { createCloudComputerManagementApi, type CloudComputerManagementApi } from './cloud-computer-api.js'
import {
  CLOUD_COMPUTER_CLOSE_EVENT,
  CLOUD_COMPUTER_OPEN_EVENT,
} from './cloud-computer-sidebar-entry.js'
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_PNG_POLL_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
} from './cloud-computer/constants.js'
import { createCloudComputerStyleElement } from './cloud-computer/styles.js'
import { h } from './cloud-computer/ui.js'
import {
  mountCloudComputerWindow,
  type CloudComputerWindowController,
  type CloudComputerWindowTarget,
} from './cloud-computer/window/mount.js'
import type { CodingNsRpcClient } from './features/types.js'
import { resolveCodingNsTranslator, type CodingNsLocale } from './locale.js'

export { CLOUD_COMPUTER_OPEN_EVENT }
export { computeNormalizedPoint } from './cloud-computer/geometry.js'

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

function createViewerId(): string {
  const random = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  return `user:web:${random}`
}

function readOpenTarget(event: Event): CloudComputerWindowTarget | undefined {
  const detail = (event as { readonly detail?: { readonly computerId?: unknown; readonly sessionId?: unknown } }).detail
  const computerId = typeof detail?.computerId === 'string' && detail.computerId.trim() !== '' ? detail.computerId.trim() : undefined
  const sessionId = typeof detail?.sessionId === 'string' && detail.sessionId.trim() !== '' ? detail.sessionId.trim() : undefined
  if (computerId === undefined && sessionId === undefined) return undefined
  return {
    ...(computerId !== undefined ? { computerId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

/**
 * 云电脑管理窗口：点侧栏的显示器图标（或收到打开事件）时弹出，
 * 这里只负责外壳（遮罩、窗口、样式表、打开/关闭）；窗口内容在 `cloud-computer/window/`。
 */
export function startCloudComputerManagementPanel(
  options: CloudComputerManagementPanelOptions,
): CloudComputerManagementPanelController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) return { dispose() {} }
  const t = resolveCodingNsTranslator(options.locale)
  const api = options.api ?? createCloudComputerManagementApi(options.rpc)
  let disposed = false
  let overlay: HTMLElement | null = null
  let activeController: CloudComputerWindowController | undefined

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

  const openModal = (target?: CloudComputerWindowTarget): void => {
    if (disposed) return
    if (overlay !== null) {
      if (target?.computerId || target?.sessionId) activeController?.selectTarget(target)
      else activeController?.refresh()
      return
    }

    const modalOverlay = h(dom, 'div', 'cc-modal')
    modalOverlay.setAttribute('data-codingns-cc-modal', '')
    modalOverlay.setAttribute('role', 'dialog')
    modalOverlay.setAttribute('aria-modal', 'true')
    modalOverlay.setAttribute('aria-label', t('cloudComputer.panelTitle'))

    // 窗口尺寸随桌面/手机布局变化，由 window/layout 持续维护；这里先给桌面端的初始值。
    const dialog = h(dom, 'div', 'cc-window')
    dialog.setAttribute('data-codingns-cc-dialog', '')
    Object.assign(dialog.style, {
      width: 'min(1260px, 100%)',
      height: 'min(860px, 92vh)',
      maxHeight: '94vh',
    })
    const body = h(dom, 'div', 'cc-body')
    dialog.append(body)

    modalOverlay.append(createCloudComputerStyleElement(dom), dialog)
    modalOverlay.addEventListener('click', (event) => {
      if (event.target === modalOverlay) closeModal()
    })
    dom.body.append(modalOverlay)
    overlay = modalOverlay

    activeController = mountCloudComputerWindow({
      dom,
      overlay: modalOverlay,
      dialog,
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

  const onOpenEvent = (event: Event): void => openModal(readOpenTarget(event))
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
