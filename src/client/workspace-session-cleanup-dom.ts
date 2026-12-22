import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SessionCleanupListJobsResult } from '../shared/contracts/session-cleanup.js'
import { CODINGNS_RPC_CHANNEL } from '../shared/contracts/transport.js'
import type { FeaturePanelProps } from './features/types.js'
import { resolveCodingNsTranslator } from './locale.js'
import { SessionCleanupDialog } from './session-cleanup-dialog.js'
import { dshThemeColor } from './theme.js'

export const WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE = 'data-codingns-session-cleanup-trigger'
const WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE = 'data-codingns-cleanup-actions'
const WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE = 'data-codingns-cleanup-running'
const WORKSPACE_SESSION_CLEANUP_STYLE_ID = 'codingns4dsh-workspace-cleanup-toolbar-style'
const WORKSPACE_HEADER_SELECTOR = '[data-sidebar-workspace-header]'
const BACKGROUND_STATUS_POLL_MS = 2_000

const WORKSPACE_CLEANUP_TOOLBAR_CSS = `
${WORKSPACE_HEADER_SELECTOR} [${WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE}]:not([class*="Hidden"]) {
  max-width: 96px;
}
button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}] {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 0;
  background: transparent;
  cursor: pointer;
  color: ${dshThemeColor.labelSecondary};
  transition: background 140ms ease, color 140ms ease;
}
button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}][${WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE}="true"]::after {
  content: '';
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: ${dshThemeColor.accent};
}
button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}] > svg {
  width: 16px;
  height: 16px;
  display: block;
  pointer-events: none;
}
button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]:focus-visible {
  outline: ${dshThemeColor.focusRing};
  outline-offset: -2px;
}
@media (hover: hover) {
  button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]:hover {
    background: ${dshThemeColor.hoverBackground};
    color: ${dshThemeColor.labelPrimary};
  }
}
button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]:active {
  background: ${dshThemeColor.activeBackground};
}
@media (prefers-reduced-motion: reduce) {
  button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}] {
    transition: none;
  }
}
`

export interface WorkspaceSessionCleanupDomController {
  openDialog(): void
  dispose(): void
}

export interface WorkspaceSessionCleanupDomOptions {
  readonly services: FeaturePanelProps['services']
  readonly document?: Document
  readonly MutationObserver?: typeof MutationObserver
  readonly onOpenDialog?: () => void
  readonly onSessionsChanged?: (removedSessionIds: readonly string[]) => void
}

/**
 * Mount a DSH-native-style broom icon button inside the sidebar Workspaces header
 * action toolbar (`[data-sidebar-workspace-header]`) to open Session Cleanup directly.
 */
export function startWorkspaceSessionCleanupDom(
  options: WorkspaceSessionCleanupDomOptions,
): WorkspaceSessionCleanupDomController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) {
    return { openDialog() {}, dispose() {} }
  }
  const Observer = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  const t = resolveCodingNsTranslator(options.services.locale)

  let disposed = false
  let scanQueued = false
  let mountedHeader: HTMLElement | null = null
  let mountedActionsContainer: HTMLElement | null = null
  let mountedButton: HTMLButtonElement | null = null
  let dialogHost: HTMLDivElement | null = null
  let dialogRoot: Root | null = null
  let toastNode: HTMLDivElement | null = null
  let toastTimer: ReturnType<typeof globalThis.setTimeout> | undefined
  let activeJobCount = 0
  let backgroundPollTimer: ReturnType<typeof globalThis.setInterval> | undefined

  const updateToolbarRunningIndicator = (count: number): void => {
    activeJobCount = Math.max(0, count)
    const label = activeJobCount > 0
      ? t('sessionCleanup.toolbarRunningTooltip', { count: String(activeJobCount) })
      : t('workspace.sessionCleanup')
    dom.querySelectorAll<HTMLButtonElement>(`button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]`).forEach((btn) => {
      if (activeJobCount > 0) {
        if (btn.getAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE) !== 'true') {
          btn.setAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE, 'true')
        }
      } else if (btn.getAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE) !== null) {
        btn.removeAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE)
      }
      if (btn.getAttribute('aria-label') !== label) {
        btn.setAttribute('aria-label', label)
        btn.title = label
      }
    })
  }

  const stopBackgroundPoll = (): void => {
    if (backgroundPollTimer !== undefined) {
      globalThis.clearInterval(backgroundPollTimer)
      backgroundPollTimer = undefined
    }
  }

  const startBackgroundPollIfNeeded = (): void => {
    if (disposed || dialogHost !== null || activeJobCount === 0 || backgroundPollTimer !== undefined) return
    backgroundPollTimer = globalThis.setInterval(() => {
      if (disposed || dialogHost !== null) {
        stopBackgroundPoll()
        return
      }
      void options.services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/listJobs', {}).then((res) => {
        if (disposed || !res.ok) return
        const value = res.value as SessionCleanupListJobsResult
        updateToolbarRunningIndicator(value.activeCount)
        if (value.activeCount === 0) {
          stopBackgroundPoll()
          options.onSessionsChanged?.([])
        }
      }).catch(() => undefined)
    }, BACKGROUND_STATUS_POLL_MS)
  }

  const ensureStyle = (): void => {
    if (dom.getElementById(WORKSPACE_SESSION_CLEANUP_STYLE_ID) !== null) return
    const style = dom.createElement('style')
    style.id = WORKSPACE_SESSION_CLEANUP_STYLE_ID
    style.dataset.plugin = 'codingns4dsh'
    style.textContent = WORKSPACE_CLEANUP_TOOLBAR_CSS
    dom.head?.append(style)
  }

  const showToast = (message: string, kind: 'success' | 'error' | 'info'): void => {
    if (disposed || dom.body === null) return
    if (toastTimer !== undefined) globalThis.clearTimeout(toastTimer)
    if (toastNode === null) {
      toastNode = dom.createElement('div')
      toastNode.setAttribute('role', 'status')
      Object.assign(toastNode.style, {
        position: 'fixed',
        left: '50%',
        bottom: '24px',
        transform: 'translateX(-50%)',
        zIndex: '2147483646',
        maxWidth: 'min(440px, calc(100vw - 32px))',
        padding: '9px 16px',
        borderRadius: 'var(--dsw-radius-sm, 8px)',
        border: `0.5px solid ${dshThemeColor.border}`,
        background: dshThemeColor.menuBackground,
        color: kind === 'error' ? dshThemeColor.error : dshThemeColor.labelPrimary,
        boxShadow: dshThemeColor.prominentShadow,
        fontSize: '13px',
        lineHeight: '1.4',
        pointerEvents: 'none',
      })
      dom.body.append(toastNode)
    }
    toastNode.style.color = kind === 'error' ? dshThemeColor.error : dshThemeColor.labelPrimary
    toastNode.textContent = message
    toastTimer = globalThis.setTimeout(() => {
      toastNode?.remove()
      toastNode = null
      toastTimer = undefined
    }, 2800)
  }

  const closeDialog = (): void => {
    dialogRoot?.unmount()
    dialogRoot = null
    dialogHost?.remove()
    dialogHost = null
    startBackgroundPollIfNeeded()
  }

  const openDialog = (): void => {
    if (disposed) return
    if (options.onOpenDialog !== undefined) {
      options.onOpenDialog()
      return
    }
    if (dialogHost !== null || dom.body === null) return
    stopBackgroundPoll()
    dialogHost = dom.createElement('div')
    dialogHost.dataset.codingnsSessionCleanupPortal = 'true'
    dom.body.append(dialogHost)
    dialogRoot = createRoot(dialogHost)
    dialogRoot.render(createElement(SessionCleanupDialog, {
      services: options.services,
      notify: (notice) => showToast(notice.message, notice.kind),
      ...(options.onSessionsChanged === undefined ? {} : { onSessionsChanged: options.onSessionsChanged }),
      onActiveJobsChange: updateToolbarRunningIndicator,
      onClose: closeDialog,
    }))
  }

  const syncHeader = (): void => {
    if (disposed) return
    const headers = dom.querySelectorAll<HTMLElement>(WORKSPACE_HEADER_SELECTOR)
    let nextHeader: HTMLElement | null = null
    let nextActionsContainer: HTMLElement | null = null
    let nextButton: HTMLButtonElement | null = null
    for (const header of headers) {
      // Only mount in expanded (wide) sidebar mode; rail mode only shows the single add-workspace button.
      const isWide = header.querySelector('input') !== null || header.childElementCount >= 3
      const existing = header.querySelector<HTMLButtonElement>(`button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]`)
      if (!isWide) {
        existing?.remove()
        const marked = header.querySelector<HTMLElement>(`[${WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE}]`)
        marked?.removeAttribute(WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE)
        continue
      }

      const actionsContainer = findWorkspaceHeaderActionsContainer(header)
      if (actionsContainer === null) continue
      if (actionsContainer.getAttribute?.(WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE) !== 'true') {
        actionsContainer.setAttribute(WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE, 'true')
      }

      const label = activeJobCount > 0
        ? t('sessionCleanup.toolbarRunningTooltip', { count: String(activeJobCount) })
        : t('workspace.sessionCleanup')
      if (existing !== null) {
        if (existing.parentElement !== actionsContainer) {
          actionsContainer.append(existing)
        }
        if (activeJobCount > 0) {
          if (existing.getAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE) !== 'true') {
            existing.setAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE, 'true')
          }
        } else if (existing.getAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE) !== null) {
          existing.removeAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE)
        }
        if (existing.getAttribute('aria-label') !== label) {
          existing.setAttribute('aria-label', label)
          existing.title = label
        }
        nextHeader = header
        nextActionsContainer = actionsContainer
        nextButton = existing
        continue
      }

      const button = dom.createElement('button')
      button.type = 'button'
      button.setAttribute(WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE, '')
      if (activeJobCount > 0) button.setAttribute(WORKSPACE_SESSION_CLEANUP_RUNNING_ATTRIBUTE, 'true')
      button.setAttribute('aria-label', label)
      button.title = label
      button.append(createBroomSvgElement(dom))
      button.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        openDialog()
      })
      actionsContainer.append(button)
      nextHeader = header
      nextActionsContainer = actionsContainer
      nextButton = button
    }
    mountedHeader = nextHeader
    mountedActionsContainer = nextActionsContainer
    mountedButton = nextButton
  }

  const scheduleScan = (): void => {
    if (disposed || scanQueued) return
    scanQueued = true
    queueMicrotask(() => {
      scanQueued = false
      syncHeader()
    })
  }

  const onMutations = (records: readonly MutationRecord[] = []): void => {
    if (disposed || scanQueued) return
    if (records.length === 0) {
      scheduleScan()
      return
    }
    const mountedValid = mountedButton !== null
      && mountedHeader !== null
      && mountedActionsContainer !== null
      && mountedButton.isConnected !== false
      && mountedHeader.isConnected !== false
      && mountedActionsContainer.isConnected !== false
      && mountedButton.parentElement === mountedActionsContainer
    if (mountedButton !== null && !mountedValid) {
      scheduleScan()
      return
    }
    if (records.some(isCleanupHeaderMutationRelevant)) {
      scheduleScan()
    }
  }

  ensureStyle()
  syncHeader()

  const observer = Observer === undefined ? undefined : new Observer(onMutations)
  if (observer !== undefined && dom.documentElement !== null) {
    observer.observe(dom.documentElement, { childList: true, subtree: true })
  }

  return {
    openDialog,
    dispose() {
      if (disposed) return
      disposed = true
      mountedHeader = null
      mountedActionsContainer = null
      mountedButton = null
      observer?.disconnect()
      stopBackgroundPoll()
      closeDialog()
      if (toastTimer !== undefined) {
        globalThis.clearTimeout(toastTimer)
        toastTimer = undefined
      }
      toastNode?.remove()
      toastNode = null
      dom.querySelectorAll<HTMLElement>(`button[${WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE}]`).forEach((btn) => btn.remove())
      dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE}]`).forEach((el) => {
        el.removeAttribute(WORKSPACE_SESSION_CLEANUP_ACTIONS_ATTRIBUTE)
      })
      dom.getElementById(WORKSPACE_SESSION_CLEANUP_STYLE_ID)?.remove()
    },
  }
}

const CLEANUP_IGNORED_PANE_SELECTOR = '[data-conversation-session], [data-sidebar-right-panel], .workbench-auxiliary, [data-sidebar-list-area], [role="tree"], [role="treeitem"], [role="tooltip"]'
const CLEANUP_IGNORED_SUBTREE_SELECTOR = '[data-conversation-session], [data-sidebar-right-panel], .workbench-auxiliary, [role="tree"], [role="treeitem"], [role="tooltip"]'

function isCleanupHeaderMutationRelevant(record: MutationRecord): boolean {
  if (record.type !== 'childList') return false
  const rawTarget = record.target
  const target = rawTarget.nodeType == null || rawTarget.nodeType === 1
    ? rawTarget as Element
    : rawTarget.parentElement
  if (target?.closest?.(WORKSPACE_HEADER_SELECTOR) != null) {
    // 忽略插件自身插入清理按钮的记录，避免自我二次扫描。
    const added = Array.from(record.addedNodes ?? [])
    const removed = Array.from(record.removedNodes ?? [])
    if (removed.length === 0 && added.length > 0 && added.every((node) => (
      (node as Element).getAttribute?.(WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE) != null
    ))) {
      return false
    }
    return true
  }
  if (target?.closest?.(CLEANUP_IGNORED_PANE_SELECTOR) != null) return false
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes ?? []) {
      if (node.nodeType != null && node.nodeType !== 1) continue
      const element = node as Element
      if (element.matches?.(CLEANUP_IGNORED_SUBTREE_SELECTOR)) continue
      if (element.matches?.(WORKSPACE_HEADER_SELECTOR) || element.querySelector?.(WORKSPACE_HEADER_SELECTOR) != null) {
        return true
      }
    }
  }
  return false
}

/**
 * Locate the trailing action-button cluster inside `[data-sidebar-workspace-header]`,
 * which holds the native View Options (`sliders`) and Add Workspace (`folder+`) buttons.
 */
export function findWorkspaceHeaderActionsContainer(header: HTMLElement): HTMLElement | null {
  const children = Array.from(header.children).filter((el): el is HTMLElement => el instanceof Object && 'tagName' in el)
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i]!
    if (child.tagName.toUpperCase() !== 'DIV') continue
    if (child.querySelector('input') !== null) continue
    if (child.querySelector('button') !== null) return child
  }
  return null
}

export const BROOM_ICON_PATHS = [
  'M12 2.5v7',
  'M8 9.5h8a1.5 1.5 0 0 1 1.5 1.5v1.5h-11V11A1.5 1.5 0 0 1 8 9.5Z',
  'M6.5 12.5 4.4 19.6a1.2 1.2 0 0 0 1.15 1.55h12.9a1.2 1.2 0 0 0 1.15-1.55l-2.1-7.1',
  'M9.5 21.1v-3.6',
  'M14.5 21.1v-3.6',
] as const

/** DSH-consistent monochrome outline broom SVG (16x16, 1.6px stroke). */
export function createBroomSvgElement(dom: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = dom.createElementNS(ns, 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.6')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')

  for (const d of BROOM_ICON_PATHS) {
    const path = dom.createElementNS(ns, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}
