import type { CloudComputerSessionBindingSnapshot } from '../shared/contracts/cloud-computer.js'
import {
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

export const CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE = 'data-codingns-cc-right-preview'
const ENV_HEADING_PATTERN = /^(?:环境|Environment)$/iu
const IGNORED_TEXT_TAGS = new Set([
  'PRE', 'CODE', 'BLOCKQUOTE', 'LI', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
  'BUTTON', 'A', 'TD', 'TH', 'SCRIPT', 'STYLE', 'SVG', 'PATH',
])
const DEFAULT_POLL_INTERVAL_MS = 3_000
const DEFAULT_PNG_POLL_INTERVAL_MS = 2_500
const FALLBACK_DISCOVERY_COOLDOWN_MS = 10_000
const PREVIEW_MJPEG_FPS = 2
const SVG_NS = 'http://www.w3.org/2000/svg'

const PREVIEW_CARD_CSS = `
@keyframes codingnsCcAgentBorderPulse {
  0%, 100% {
    border-color: rgba(59, 130, 246, 0.7);
    box-shadow: 0 0 0 0.5px rgba(59, 130, 246, 0.35), 0 0 5px rgba(59, 130, 246, 0.28), 0 6px 18px rgba(0, 0, 0, 0.18);
  }
  50% {
    border-color: #3b82f6;
    box-shadow: 0 0 0 1.5px rgba(59, 130, 246, 0.82), 0 0 11px rgba(59, 130, 246, 0.65), 0 6px 18px rgba(0, 0, 0, 0.18);
  }
}
[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}][data-codingns-cc-preview-surface="floating"][data-agent-active="true"] {
  border-color: #3b82f6 !important;
  animation: codingnsCcAgentBorderPulse 1.15s ease-in-out infinite;
}
[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]:not([data-codingns-cc-preview-surface="floating"])[data-agent-active="true"] [data-codingns-cc-preview-viewport] {
  border-color: #3b82f6 !important;
  border-width: 1px !important;
  animation: codingnsCcAgentBorderPulse 1.15s ease-in-out infinite;
}
[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] button {
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease, transform 90ms ease;
  outline: none;
}
[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] button:focus-visible,
[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] [data-codingns-cc-preview-viewport]:focus-visible {
  outline: 2px solid ${dshThemeColor.accent};
  outline-offset: 2px;
}
[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] [data-codingns-cc-preview-viewport] {
  transition: border-color 150ms ease, transform 100ms ease;
}
[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] [data-codingns-cc-preview-viewport]:active {
  transform: scale(0.99);
}
@media (hover: hover) {
  [${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] [data-codingns-cc-preview-open]:hover,
  [${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] [data-codingns-cc-preview-close]:hover {
    background: ${dshThemeColor.hoverBackground} !important;
    border-color: ${dshThemeColor.labelTertiary} !important;
    color: ${dshThemeColor.labelPrimary} !important;
  }
  [${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] [data-codingns-cc-preview-viewport]:hover {
    border-color: ${dshThemeColor.accent} !important;
  }
}
@media (prefers-reduced-motion: reduce) {
  [${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}],
  [${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] button,
  [${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}] [data-codingns-cc-preview-viewport] {
    animation: none !important;
    transition: none !important;
    transform: none !important;
  }
}
`

export interface CloudComputerSessionPreviewController {
  refresh(): void
  dispose(): void
}

export interface CloudComputerSessionPreviewOptions {
  readonly document?: Document
  readonly rpc: CodingNsRpcClient
  readonly api?: CloudComputerManagementApi
  readonly locale?: CodingNsLocale
  readonly pollIntervalMs?: number
  readonly pngPollIntervalMs?: number
}

/**
 * Displays a live Cloud Computer thumbnail card directly beneath DSH's right-hand
 * "Environment" card whenever the currently active DSH conversation has bound/used
 * a Cloud Computer desktop session.
 */
export function startCloudComputerSessionPreview(
  options: CloudComputerSessionPreviewOptions,
): CloudComputerSessionPreviewController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) return { refresh() {}, dispose() {} }
  const t = resolveCodingNsTranslator(options.locale)
  const api = options.api ?? createCloudComputerManagementApi(options.rpc)
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const pngPollIntervalMs = options.pngPollIntervalMs ?? DEFAULT_PNG_POLL_INTERVAL_MS

  const lifetime = new AbortController()
  let disposed = false
  let syncingDom = false
  let scheduledSync = false
  let rafId: number | undefined
  let syncTimeoutId: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let pngPollTimer: ReturnType<typeof setTimeout> | undefined
  let pngFrameCleanup: (() => void) | null = null
  let pngPollGeneration = 0
  let observer: MutationObserver | undefined

  let activeSessionId: string | undefined
  let currentBinding: CloudComputerSessionBindingSnapshot | null = null
  let manualFloatBinding: CloudComputerSessionBindingSnapshot | null = null
  let currentAnchor: HTMLElement | null = null
  let currentSurface: 'session-panel' | 'standalone' | 'floating' = 'standalone'
  let floatingPos: { left: number; top: number } | null = null
  const dismissedSessions = new Set<string>()
  let streamMode: 'mjpeg' | 'png' = 'mjpeg'
  let activeStreamKey = ''
  let mjpegSequence = 0
  let pngSequence = 0
  let pollInFlight = false
  let fetchSequence = 0
  const recoveredBindings = new Map<string, { readonly computerId: string; readonly desktopSessionId: string }>()
  const lastDiscoveryAttempt = new Map<string, number>()

  let cardEl: HTMLElement | null = null
  let styleEl: HTMLElement | null = null
  let headerEl: HTMLElement | null = null
  let closeBtnEl: HTMLButtonElement | null = null
  let statusDotEl: HTMLElement | null = null
  let statusLabelEl: HTMLElement | null = null
  let subtitleEl: HTMLElement | null = null
  let viewportEl: HTMLElement | null = null
  let frameImgEl: HTMLImageElement | null = null
  let activeDragCleanup: (() => void) | null = null
  let suppressNextClickUntil = 0

  const getDisplayBinding = (): CloudComputerSessionBindingSnapshot | null => {
    if (manualFloatBinding !== null) return manualFloatBinding
    if (currentBinding !== null && activeSessionId !== undefined && dismissedSessions.has(activeSessionId)) {
      return null
    }
    return currentBinding
  }

  const clearScheduledSync = (): void => {
    scheduledSync = false
    if (rafId !== undefined && typeof dom.defaultView?.cancelAnimationFrame === 'function') {
      dom.defaultView.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (syncTimeoutId !== undefined) {
      clearTimeout(syncTimeoutId)
      syncTimeoutId = undefined
    }
  }

  const stopPngPolling = (): void => {
    pngPollGeneration += 1
    if (pngPollTimer !== undefined) {
      clearTimeout(pngPollTimer)
      pngPollTimer = undefined
    }
    pngFrameCleanup?.()
    pngFrameCleanup = null
  }

  const stopFrameStream = (): void => {
    activeStreamKey = ''
    stopPngPolling()
    if (frameImgEl !== null) {
      frameImgEl.removeAttribute('src')
      frameImgEl.src = ''
      frameImgEl.hidden = true
      frameImgEl.style.display = 'none'
    }
  }

  const openBoundComputer = (): void => {
    const binding = getDisplayBinding()
    if (binding === null) return
    const detail = {
      computerId: binding.computerId,
      sessionId: binding.desktopSessionId,
    }
    if (manualFloatBinding !== null) {
      manualFloatBinding = null
      syncMount()
    }
    const event = typeof CustomEvent === 'function'
      ? new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT, { detail })
      : Object.assign(new Event(CLOUD_COMPUTER_OPEN_EVENT), { detail })
    dom.defaultView?.dispatchEvent(event)
  }

  const dismissFloatingPreview = (): void => {
    if (manualFloatBinding !== null) {
      manualFloatBinding = null
    } else if (activeSessionId !== undefined) {
      dismissedSessions.add(activeSessionId)
    }
    unmountCard()
  }

  const ensureCardElements = (): HTMLElement => {
    if (cardEl !== null) return cardEl

    const card = dom.createElement('section')
    card.setAttribute(CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE, '')
    Object.assign(card.style, {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      width: '100%',
      marginTop: '10px',
      padding: '10px 12px',
      borderRadius: '12px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.cardBackground,
      color: dshThemeColor.labelPrimary,
      boxSizing: 'border-box',
    })

    const style = dom.createElement('style')
    style.setAttribute('data-codingns-cc-preview-style', '')
    style.textContent = PREVIEW_CARD_CSS

    const header = dom.createElement('div')
    header.setAttribute('data-codingns-cc-preview-drag-handle', '')
    Object.assign(header.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '6px',
      minWidth: '0',
      userSelect: 'none',
    })

    const headerLeft = dom.createElement('div')
    Object.assign(headerLeft.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      minWidth: '0',
      flex: '1 1 auto',
    })
    const icon = createCloudComputerMonitorSvg(dom, 14)
    icon.style.color = dshThemeColor.labelSecondary
    icon.style.flex = '0 0 auto'
    const title = dom.createElement('strong')
    title.textContent = t('cloudComputer.previewTitle')
    title.style.fontSize = '12.5px'
    title.style.flex = '0 0 auto'

    const statusPill = dom.createElement('span')
    Object.assign(statusPill.style, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      fontSize: '10px',
      color: dshThemeColor.labelSecondary,
      minWidth: '0',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    })
    const dot = dom.createElement('span')
    Object.assign(dot.style, {
      width: '6px',
      height: '6px',
      borderRadius: '999px',
      background: '#22c55e',
      flex: '0 0 auto',
    })
    const statusLabel = dom.createElement('span')
    statusLabel.setAttribute('data-codingns-cc-preview-status', '')
    statusPill.append(dot, statusLabel)
    headerLeft.append(icon, title, statusPill)

    const openBtn = dom.createElement('button')
    openBtn.type = 'button'
    openBtn.setAttribute('data-codingns-cc-preview-open', '')
    openBtn.setAttribute('aria-label', t('cloudComputer.previewOpen'))
    openBtn.title = t('cloudComputer.previewOpen')
    Object.assign(openBtn.style, {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '24px',
      height: '24px',
      padding: '0',
      borderRadius: '6px',
      border: `1px solid ${dshThemeColor.border}`,
      background: dshThemeColor.buttonBackground,
      color: dshThemeColor.labelSecondary,
      cursor: 'pointer',
      flex: '0 0 auto',
    })
    openBtn.append(createExpandIconSvg(dom, 13))
    openBtn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      openBoundComputer()
    })

    const headerActions = dom.createElement('div')
    Object.assign(headerActions.style, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      flex: '0 0 auto',
    })
    const closeBtn = dom.createElement('button')
    closeBtn.type = 'button'
    closeBtn.setAttribute('data-codingns-cc-preview-close', '')
    closeBtn.setAttribute('aria-label', t('cloudComputer.previewClose'))
    closeBtn.title = t('cloudComputer.previewClose')
    closeBtn.hidden = true
    Object.assign(closeBtn.style, {
      position: 'absolute',
      top: '5px',
      right: '5px',
      zIndex: '2',
      display: 'none',
      alignItems: 'center',
      justifyContent: 'center',
      width: '22px',
      height: '22px',
      padding: '0',
      borderRadius: '999px',
      border: '1px solid rgba(255, 255, 255, 0.28)',
      background: 'rgba(15, 20, 26, 0.72)',
      color: '#ffffff',
      cursor: 'pointer',
      flex: '0 0 auto',
    })
    closeBtn.append(createCloseIconSvg(dom, 11))
    closeBtn.addEventListener('touchstart', (event) => {
      event.stopPropagation()
    }, { passive: true })
    closeBtn.addEventListener('mousedown', (event) => {
      event.stopPropagation()
    })
    closeBtn.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      dismissFloatingPreview()
    })

    headerActions.append(openBtn)
    header.append(headerLeft, headerActions)

    const beginDrag = (startX: number, startY: number, isTouch: boolean): void => {
      if (currentSurface !== 'floating' || cardEl === null) return
      const win = dom.defaultView
      if (!win) return
      activeDragCleanup?.()
      const rect = readRect(cardEl)
      const viewW = win.innerWidth || dom.documentElement?.clientWidth || 390
      const viewH = win.innerHeight || dom.documentElement?.clientHeight || 844
      const cardW = rect && rect.width > 0 ? rect.width : 176
      const cardH = rect && rect.height > 0 ? rect.height : 112
      const initialLeft = floatingPos?.left ?? (rect && rect.left > 0 ? rect.left : Math.max(8, viewW - cardW - 12))
      const initialTop = floatingPos?.top ?? (rect && rect.top > 0 ? rect.top : Math.max(8, viewH - cardH - 88))
      let moved = false

      const moveTo = (clientX: number, clientY: number): void => {
        if (cardEl === null) return
        const dx = clientX - startX
        const dy = clientY - startY
        if (!moved) {
          if (Math.hypot(dx, dy) < 6) return
          moved = true
          cardEl.setAttribute('data-dragging', 'true')
          if (viewportEl) viewportEl.style.cursor = 'grabbing'
        }
        const maxLeft = Math.max(8, viewW - cardW - 8)
        const maxTop = Math.max(8, viewH - cardH - 8)
        const nextLeft = Math.round(Math.min(maxLeft, Math.max(8, initialLeft + dx)))
        const nextTop = Math.round(Math.min(maxTop, Math.max(8, initialTop + dy)))
        floatingPos = { left: nextLeft, top: nextTop }
        cardEl.style.left = `${nextLeft}px`
        cardEl.style.top = `${nextTop}px`
        cardEl.style.right = 'auto'
        cardEl.style.bottom = 'auto'
      }

      const endDrag = (): void => {
        if (moved) {
          suppressNextClickUntil = Date.now() + 350
        }
        activeDragCleanup?.()
      }

      if (isTouch) {
        const onTouchMove = (ev: Event): void => {
          const touch = (ev as TouchEvent).touches?.[0]
          if (!touch) return
          ev.stopPropagation()
          ev.preventDefault()
          moveTo(touch.clientX, touch.clientY)
        }
        win.addEventListener('touchmove', onTouchMove, { passive: false })
        win.addEventListener('touchend', endDrag)
        win.addEventListener('touchcancel', endDrag)
        activeDragCleanup = () => {
          activeDragCleanup = null
          cardEl?.removeAttribute('data-dragging')
          if (viewportEl) viewportEl.style.cursor = currentSurface === 'floating' ? 'grab' : 'pointer'
          win.removeEventListener('touchmove', onTouchMove)
          win.removeEventListener('touchend', endDrag)
          win.removeEventListener('touchcancel', endDrag)
        }
      } else {
        const onMouseMove = (ev: Event): void => {
          const me = ev as MouseEvent
          moveTo(me.clientX, me.clientY)
        }
        win.addEventListener('mousemove', onMouseMove)
        win.addEventListener('mouseup', endDrag)
        activeDragCleanup = () => {
          activeDragCleanup = null
          cardEl?.removeAttribute('data-dragging')
          if (viewportEl) viewportEl.style.cursor = currentSurface === 'floating' ? 'grab' : 'pointer'
          win.removeEventListener('mousemove', onMouseMove)
          win.removeEventListener('mouseup', endDrag)
        }
      }
    }

    const isActionTarget = (target: EventTarget | null): boolean => {
      let cur = target as HTMLElement | null
      while (cur !== null && cur !== card) {
        if (cur === openBtn || cur === closeBtn) return true
        cur = cur.parentElement
      }
      return false
    }

    const subtitle = dom.createElement('div')
    subtitle.setAttribute('data-codingns-cc-preview-subtitle', '')
    Object.assign(subtitle.style, {
      fontSize: '11px',
      color: dshThemeColor.labelSecondary,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    })

    const viewport = dom.createElement('div')
    viewport.setAttribute('data-codingns-cc-preview-viewport', '')
    viewport.setAttribute('role', 'button')
    viewport.setAttribute('tabindex', '0')
    viewport.title = t('cloudComputer.previewClickHint')
    Object.assign(viewport.style, {
      position: 'relative',
      width: '100%',
      aspectRatio: '16 / 10',
      minHeight: '124px',
      borderRadius: '8px',
      overflow: 'hidden',
      border: `1px solid ${dshThemeColor.border}`,
      background: '#101418',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      cursor: 'pointer',
      boxSizing: 'border-box',
    })
    viewport.addEventListener('mousedown', (ev) => {
      if (currentSurface !== 'floating' || isActionTarget(ev.target)) return
      const me = ev as MouseEvent
      if (me.button !== 0 && me.button !== undefined) return
      ev.preventDefault()
      beginDrag(me.clientX, me.clientY, false)
    })
    viewport.addEventListener('touchstart', (ev) => {
      if (currentSurface !== 'floating' || isActionTarget(ev.target)) return
      const touch = (ev as TouchEvent).touches?.[0]
      if (!touch) return
      ev.stopPropagation()
      beginDrag(touch.clientX, touch.clientY, true)
    }, { passive: true })
    viewport.addEventListener('click', (event) => {
      if (isActionTarget(event.target)) return
      if (Date.now() < suppressNextClickUntil) return
      openBoundComputer()
    })
    viewport.addEventListener('keydown', (event) => {
      const key = (event as KeyboardEvent).key
      if (key === 'Enter' || key === ' ') {
        event.preventDefault()
        openBoundComputer()
      }
    })

    const img = dom.createElement('img') as HTMLImageElement
    img.setAttribute('data-codingns-cc-preview-img', '')
    img.alt = t('cloudComputer.previewTitle')
    img.draggable = false
    img.hidden = true
    Object.assign(img.style, {
      display: 'none',
      width: '100%',
      height: '100%',
      objectFit: 'contain',
      userSelect: 'none',
    })
    img.addEventListener('error', () => {
      if (disposed || getDisplayBinding() === null) return
      if (streamMode === 'mjpeg') {
        streamMode = 'png'
        syncFrameStream(true)
      }
    })
    viewport.append(img, closeBtn)

    card.append(style, header, subtitle, viewport)

    cardEl = card
    styleEl = style
    headerEl = header
    closeBtnEl = closeBtn
    statusDotEl = dot
    statusLabelEl = statusLabel
    subtitleEl = subtitle
    viewportEl = viewport
    frameImgEl = img
    return card
  }

  const resolveEffectiveStreamMode = (): 'mjpeg' | 'png' => {
    // Mobile floating thumbnails use single-in-flight PNG snapshot polling so iOS Safari / WebView
    // virtual keyboard popups, scrolling, or modal overlays can never freeze an MJPEG <img> socket.
    if (currentSurface === 'floating' && isCloudComputerMobileViewport(dom)) {
      return 'png'
    }
    return streamMode
  }

  const startPngPolling = (computerId: string, sessionId: string): void => {
    stopPngPolling()
    if (disposed || frameImgEl === null) return
    const generation = pngPollGeneration

    const scheduleNext = (): void => {
      if (generation !== pngPollGeneration || disposed || pngPollIntervalMs <= 0) return
      const binding = getDisplayBinding()
      const agentActive = Boolean(binding && (binding.isAgentActive || binding.lock?.mode === 'agent'))
      const delayMs = agentActive
        ? Math.min(pngPollIntervalMs, 1_200)
        : Math.min(pngPollIntervalMs, 2_000)
      pngPollTimer = setTimeout(() => {
        pngPollTimer = undefined
        loadFrame()
      }, delayMs)
    }

    const loadFrame = (): void => {
      if (generation !== pngPollGeneration || disposed || frameImgEl === null || getDisplayBinding() === null) return
      if (resolveEffectiveStreamMode() !== 'png') return
      if (isDocumentHidden(dom)) return
      const imgEl = frameImgEl
      pngFrameCleanup?.()
      pngFrameCleanup = null

      if (pngPollIntervalMs > 0) {
        let settled = false
        const onSettled = (): void => {
          if (settled) return
          settled = true
          clearTimeout(safetyTimer)
          imgEl.removeEventListener('load', onSettled)
          imgEl.removeEventListener('error', onSettled)
          if (pngFrameCleanup === cleanup) pngFrameCleanup = null
          scheduleNext()
        }
        const safetyTimer = setTimeout(onSettled, 8_000)
        const cleanup = (): void => {
          settled = true
          clearTimeout(safetyTimer)
          imgEl.removeEventListener('load', onSettled)
          imgEl.removeEventListener('error', onSettled)
        }
        pngFrameCleanup = cleanup
        imgEl.addEventListener('load', onSettled, { once: true })
        imgEl.addEventListener('error', onSettled, { once: true })
      }

      pngSequence += 1
      imgEl.src = buildCloudComputerFrameUrl({
        computerId,
        sessionId,
        mode: 'png',
        cacheBust: pngSequence,
      })
    }

    loadFrame()
  }

  const syncFrameStream = (force = false): void => {
    const binding = getDisplayBinding()
    if (disposed || binding === null || frameImgEl === null || cardEl === null || !isNodeMounted(cardEl) || isDocumentHidden(dom)) {
      stopFrameStream()
      return
    }
    const effectiveMode = resolveEffectiveStreamMode()
    const nextKey = `${binding.computerId}\u0000${binding.desktopSessionId}\u0000${effectiveMode}`
    if (!force && activeStreamKey === nextKey) return
    activeStreamKey = nextKey
    frameImgEl.hidden = false
    frameImgEl.style.display = 'block'
    if (effectiveMode === 'png') {
      startPngPolling(binding.computerId, binding.desktopSessionId)
      return
    }
    stopPngPolling()
    if (force) {
      mjpegSequence += 1
    }
    frameImgEl.src = buildCloudComputerFrameUrl({
      computerId: binding.computerId,
      sessionId: binding.desktopSessionId,
      mode: 'mjpeg',
      fps: PREVIEW_MJPEG_FPS,
      ...(mjpegSequence > 0 ? { cacheBust: mjpegSequence } : {}),
    })
  }

  const updateCardMetadata = (): void => {
    const binding = getDisplayBinding()
    if (binding === null) return
    ensureCardElements()
    const agentActive = Boolean(binding.isAgentActive || binding.lock?.mode === 'agent')
    cardEl?.setAttribute('data-agent-active', agentActive ? 'true' : 'false')
    if (subtitleEl !== null) {
      subtitleEl.textContent = `${binding.computerName} · ${binding.desktopSessionName}`
      subtitleEl.title = subtitleEl.textContent
    }
    if (statusDotEl !== null && statusLabelEl !== null) {
      const status = describeBindingStatus(binding, t)
      statusDotEl.style.background = status.dotColor
      statusLabelEl.textContent = status.label
      statusLabelEl.title = status.label
    }
  }

  const unmountCard = (): void => {
    activeDragCleanup?.()
    suppressNextClickUntil = 0
    stopFrameStream()
    if (cardEl !== null && cardEl.parentElement !== null) {
      cardEl.remove()
    }
    currentAnchor = null
  }

  const observeDom = (): void => {
    if (disposed || observer === undefined) return
    const target = dom.body ?? dom.documentElement
    if (target !== null && target !== undefined) {
      observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: environmentAttributes,
      })
    }
  }

  const syncMount = (forceDiscovery = false): boolean => {
    if (disposed || syncingDom) return false
    syncingDom = true
    observer?.disconnect()
    let polled = false
    try {
      const nextSessionId = detectActiveDshSessionId(dom)
      if (nextSessionId !== activeSessionId) {
        activeSessionId = nextSessionId
        currentBinding = null
        if (manualFloatBinding === null) {
          streamMode = 'mjpeg'
          unmountCard()
        }
        if (nextSessionId !== undefined) {
          polled = true
          void pollBinding(nextSessionId, forceDiscovery)
        }
        if (manualFloatBinding === null) {
          return polled
        }
      }

      const binding = getDisplayBinding()
      if (binding === null) {
        unmountCard()
        return polled
      }

      const mobile = isCloudComputerMobileViewport(dom)
      const anchor =
        manualFloatBinding !== null || mobile
          ? null
          : findEnvironmentCardAnchor(dom, activeSessionId)

      const card = ensureCardElements()
      if (anchor !== null && anchor.parentElement !== null) {
        currentSurface = isInsideSessionPanel(anchor) ? 'session-panel' : 'standalone'
        applyCardSurfaceStyle(card, currentSurface, mobile, floatingPos)
        if (headerEl) {
          headerEl.hidden = false
          headerEl.style.display = 'flex'
          headerEl.setAttribute('data-codingns-cc-preview-drag-handle', '')
          headerEl.style.cursor = 'default'
          headerEl.style.touchAction = ''
          headerEl.title = ''
        }
        if (subtitleEl) {
          subtitleEl.hidden = false
          subtitleEl.style.display = ''
        }
        if (viewportEl) {
          viewportEl.removeAttribute('data-codingns-cc-preview-drag-handle')
          Object.assign(viewportEl.style, {
            minHeight: '124px',
            borderRadius: '8px',
            border: `1px solid ${dshThemeColor.border}`,
            cursor: 'pointer',
            touchAction: '',
          })
          viewportEl.title = t('cloudComputer.previewClickHint')
        }
        if (closeBtnEl) {
          closeBtnEl.hidden = true
          closeBtnEl.style.display = 'none'
        }
        const parent = anchor.parentElement
        if (card.parentElement !== parent || anchor.nextSibling !== card) {
          parent.insertBefore(card, anchor.nextSibling ?? null)
        }
        currentAnchor = anchor
      } else {
        const body = dom.body ?? dom.documentElement
        if (body === null || body === undefined) {
          unmountCard()
          return polled
        }
        currentSurface = 'floating'
        applyCardSurfaceStyle(card, 'floating', mobile, floatingPos)
        if (headerEl) {
          headerEl.hidden = true
          headerEl.style.display = 'none'
          headerEl.removeAttribute('data-codingns-cc-preview-drag-handle')
        }
        if (subtitleEl) {
          subtitleEl.hidden = true
          subtitleEl.style.display = 'none'
        }
        if (viewportEl) {
          viewportEl.setAttribute('data-codingns-cc-preview-drag-handle', '')
          Object.assign(viewportEl.style, {
            minHeight: '0',
            borderRadius: '8px',
            border: 'none',
            cursor: 'grab',
            touchAction: 'none',
          })
          viewportEl.title = t('cloudComputer.previewDragHint')
        }
        if (closeBtnEl) {
          closeBtnEl.hidden = false
          closeBtnEl.style.display = 'inline-flex'
        }
        if (card.parentElement !== body) {
          body.append(card)
        }
        currentAnchor = null
      }
      updateCardMetadata()
      syncFrameStream()
      return polled
    } finally {
      syncingDom = false
      observeDom()
    }
  }

  let clampOnResize = false
  const scheduleSync = (): void => {
    if (disposed || syncingDom || scheduledSync) return
    scheduledSync = true
    const run = (): void => {
      scheduledSync = false
      rafId = undefined
      syncTimeoutId = undefined
      if (clampOnResize) {
        clampOnResize = false
        clampFloatingPosition()
      }
      syncMount()
    }
    const requestFrame = dom.defaultView?.requestAnimationFrame
    if (typeof requestFrame === 'function') {
      rafId = requestFrame.call(dom.defaultView, run)
    } else {
      syncTimeoutId = setTimeout(run, 16)
    }
  }

  const refreshRecoveredBinding = async (
    sessionId: string,
    target: { readonly computerId: string; readonly desktopSessionId: string },
  ): Promise<CloudComputerSessionBindingSnapshot | null> => {
    if (typeof api.list !== 'function' || typeof api.listSessions !== 'function') return null
    const computers = await api.list(lifetime.signal).catch(() => null)
    if (computers === null) return currentBinding
    const computer = computers.find((item) => item.id === target.computerId)
    if (computer === undefined) {
      recoveredBindings.delete(sessionId)
      return null
    }
    const sessions = await api.listSessions(computer.id, lifetime.signal).catch(() => null)
    if (sessions === null) {
      return {
        dshSessionId: sessionId,
        computerId: computer.id,
        computerName: computer.displayName,
        computerStatus: computer.status,
        desktopSessionId: target.desktopSessionId,
        desktopSessionName: target.desktopSessionId,
        lock: null,
        isAgentActive: false,
      }
    }
    const desktopSession = sessions.find((item) => item.id === target.desktopSessionId)
    if (desktopSession === undefined) {
      recoveredBindings.delete(sessionId)
      return null
    }
    return {
      dshSessionId: sessionId,
      computerId: computer.id,
      computerName: computer.displayName,
      computerStatus: 'ready',
      desktopSessionId: desktopSession.id,
      desktopSessionName: desktopSession.name,
      lock: desktopSession.lock,
      isAgentActive:
        desktopSession.lock.mode === 'agent' && desktopSession.lock.holderId === `agent:${sessionId}`,
    }
  }

  const discoverFallbackBinding = async (
    sessionId: string,
    force = false,
  ): Promise<CloudComputerSessionBindingSnapshot | null> => {
    if (typeof api.list !== 'function' || typeof api.listSessions !== 'function') return null
    const existingRecovered = recoveredBindings.get(sessionId)
    if (existingRecovered !== undefined) {
      return refreshRecoveredBinding(sessionId, existingRecovered)
    }

    const now = Date.now()
    const prevAt = lastDiscoveryAttempt.get(sessionId)
    if (!force && prevAt !== undefined && now - prevAt < FALLBACK_DISCOVERY_COOLDOWN_MS) {
      return null
    }
    const transcriptText = readActiveConversationTranscriptText(dom, sessionId)
    lastDiscoveryAttempt.set(sessionId, now)

    const computers = await api.list(lifetime.signal).catch(() => null)
    if (computers === null || computers.length === 0) return null

    const targetHolderId = `agent:${sessionId}`
    let bestTranscriptMatch:
      | { readonly position: number; readonly snapshot: CloudComputerSessionBindingSnapshot }
      | null = null

    for (const computer of computers) {
      if (computer.status === 'auth_required') continue
      const sessions = await api.listSessions(computer.id, lifetime.signal).catch(() => null)
      if (sessions === null) continue

      const lockedByThisSession = sessions.find(
        (item) => item.lock.mode === 'agent' && item.lock.holderId === targetHolderId,
      )
      if (lockedByThisSession !== undefined) {
        recoveredBindings.set(sessionId, {
          computerId: computer.id,
          desktopSessionId: lockedByThisSession.id,
        })
        return {
          dshSessionId: sessionId,
          computerId: computer.id,
          computerName: computer.displayName,
          computerStatus: 'ready',
          desktopSessionId: lockedByThisSession.id,
          desktopSessionName: lockedByThisSession.name,
          lock: lockedByThisSession.lock,
          isAgentActive: true,
        }
      }

      if (transcriptText !== '') {
        for (const desktopSession of sessions) {
          if (desktopSession.id === 'default' || desktopSession.id.length < 6) continue
          const pos = transcriptText.lastIndexOf(desktopSession.id)
          if (pos === -1) continue
          if (bestTranscriptMatch === null || pos > bestTranscriptMatch.position) {
            bestTranscriptMatch = {
              position: pos,
              snapshot: {
                dshSessionId: sessionId,
                computerId: computer.id,
                computerName: computer.displayName,
                computerStatus: 'ready',
                desktopSessionId: desktopSession.id,
                desktopSessionName: desktopSession.name,
                lock: desktopSession.lock,
                isAgentActive: false,
              },
            }
          }
        }
      }
    }

    if (bestTranscriptMatch !== null) {
      recoveredBindings.set(sessionId, {
        computerId: bestTranscriptMatch.snapshot.computerId,
        desktopSessionId: bestTranscriptMatch.snapshot.desktopSessionId,
      })
      return bestTranscriptMatch.snapshot
    }
    return null
  }

  const pollBinding = async (expectedSessionId?: string, forceDiscovery = false): Promise<void> => {
    if (disposed || isDocumentHidden(dom)) return
    const sessionId = expectedSessionId ?? detectActiveDshSessionId(dom)
    if (sessionId === undefined) {
      if (currentBinding !== null) {
        currentBinding = null
        syncMount()
      }
      return
    }
    if (pollInFlight && expectedSessionId === undefined && !forceDiscovery) return
    pollInFlight = true
    const seq = ++fetchSequence
    try {
      let next: CloudComputerSessionBindingSnapshot | null = null
      try {
        next = await api.getSessionBinding(sessionId, lifetime.signal)
      } catch {
        next = null
      }
      if (next !== null) {
        recoveredBindings.delete(sessionId)
      } else {
        next = await discoverFallbackBinding(sessionId, forceDiscovery)
      }
      if (disposed || seq !== fetchSequence || activeSessionId !== sessionId) return
      const targetChanged =
        currentBinding?.computerId !== next?.computerId ||
        currentBinding?.desktopSessionId !== next?.desktopSessionId
      currentBinding = next
      if (targetChanged) {
        streamMode = 'mjpeg'
      }
      syncMount()
    } catch {
      // Best-effort preview poll; keep existing state on transient errors.
    } finally {
      if (seq === fetchSequence) {
        pollInFlight = false
      }
    }
  }

  const onMutation = (records: MutationRecord[] = []): void => {
    if (disposed || syncingDom || scheduledSync) return
    const bound = getDisplayBinding() !== null
    const detached = bound && (!isNodeMounted(cardEl) || (currentAnchor !== null
      && (!isNodeMounted(currentAnchor) || currentAnchor.parentElement !== cardEl?.parentElement)))
    if (records.length === 0 || detached || records.some(record => {
      const target = mutationElement(record.target)
      if (!target || cardEl?.contains?.(target) || target.closest?.(workspaceTree)) return false
      return affectsEnvironment(record, target, dom, currentAnchor, bound && manualFloatBinding === null)
    })) scheduleSync()
  }

  const onFloatEvent = (event: Event): void => {
    if (disposed) return
    const detail = (event as {
      readonly detail?: {
        readonly computerId?: string
        readonly computerName?: string
        readonly computerStatus?: CloudComputerSessionBindingSnapshot['computerStatus']
        readonly desktopSessionId?: string
        readonly desktopSessionName?: string
        readonly lock?: CloudComputerSessionBindingSnapshot['lock']
      }
    }).detail
    const computerId = detail?.computerId?.trim()
    const desktopSessionId = detail?.desktopSessionId?.trim()
    if (!computerId || !desktopSessionId) return
    const changed =
      manualFloatBinding?.computerId !== computerId ||
      manualFloatBinding?.desktopSessionId !== desktopSessionId
    manualFloatBinding = {
      dshSessionId: activeSessionId ?? 'floating',
      computerId,
      computerName: detail?.computerName?.trim() || computerId,
      computerStatus: detail?.computerStatus ?? 'ready',
      desktopSessionId,
      desktopSessionName: detail?.desktopSessionName?.trim() || desktopSessionId,
      lock: detail?.lock ?? null,
      isAgentActive: detail?.lock?.mode === 'agent',
    }
    if (changed) {
      streamMode = 'mjpeg'
    }
    syncMount()
    syncFrameStream(true)
  }

  const onModalCloseEvent = (): void => {
    if (disposed || isDocumentHidden(dom)) return
    syncFrameStream(true)
  }

  const onWindowFocus = (): void => {
    if (disposed || isDocumentHidden(dom)) return
    syncFrameStream(true)
  }

  const clampFloatingPosition = (): void => {
    if (floatingPos !== null && cardEl !== null) {
      const win = dom.defaultView
      const viewW = win?.innerWidth || dom.documentElement?.clientWidth || 390
      const viewH = win?.innerHeight || dom.documentElement?.clientHeight || 844
      const rect = readRect(cardEl)
      const cardW = rect && rect.width > 0 ? rect.width : 220
      const cardH = rect && rect.height > 0 ? rect.height : 180
      floatingPos = {
        left: Math.round(Math.min(Math.max(8, viewW - cardW - 8), Math.max(8, floatingPos.left))),
        top: Math.round(Math.min(Math.max(8, viewH - cardH - 8), Math.max(8, floatingPos.top))),
      }
    }
  }
  let mobileViewport = isCloudComputerMobileViewport(dom)
  const onWindowResize = (): void => {
    const nextMobile = isCloudComputerMobileViewport(dom)
    if (nextMobile === mobileViewport && (currentSurface !== 'floating' || floatingPos === null)) return
    mobileViewport = nextMobile
    clampOnResize = true
    scheduleSync()
  }

  const onVisibilityChange = (): void => {
    if (disposed) return
    if (isDocumentHidden(dom)) {
      stopFrameStream()
      return
    }
    syncFrameStream(true)
    void pollBinding()
  }

  dom.addEventListener?.('visibilitychange', onVisibilityChange)
  dom.defaultView?.addEventListener(CLOUD_COMPUTER_FLOAT_EVENT, onFloatEvent)
  dom.defaultView?.addEventListener(CLOUD_COMPUTER_CLOSE_EVENT, onModalCloseEvent)
  dom.defaultView?.addEventListener('focus', onWindowFocus)
  dom.defaultView?.addEventListener('pageshow', onWindowFocus)
  dom.defaultView?.addEventListener('resize', onWindowResize)
  observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(onMutation)
  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (disposed || isDocumentHidden(dom)) return
      if (manualFloatBinding !== null && typeof api.listSessions === 'function') {
        const target = manualFloatBinding
        void api.listSessions(target.computerId, lifetime.signal).then((sessions) => {
          if (disposed || manualFloatBinding?.computerId !== target.computerId) return
          const matched = sessions.find((item) => item.id === target.desktopSessionId)
          if (matched === undefined) return
          manualFloatBinding = {
            ...target,
            computerStatus: 'ready',
            desktopSessionName: matched.name,
            lock: matched.lock,
            isAgentActive: matched.lock.mode === 'agent',
          }
          updateCardMetadata()
        }).catch(() => undefined)
      }
      if (activeSessionId !== undefined) {
        void pollBinding()
      }
    }, pollIntervalMs)
  }

  syncMount()

  return {
    refresh() {
      if (disposed) return
      if (!syncMount(true)) {
        void pollBinding(undefined, true)
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      lifetime.abort()
      clearScheduledSync()
      if (pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
      observer?.disconnect()
      dom.removeEventListener?.('visibilitychange', onVisibilityChange)
      dom.defaultView?.removeEventListener(CLOUD_COMPUTER_FLOAT_EVENT, onFloatEvent)
      dom.defaultView?.removeEventListener(CLOUD_COMPUTER_CLOSE_EVENT, onModalCloseEvent)
      dom.defaultView?.removeEventListener('focus', onWindowFocus)
      dom.defaultView?.removeEventListener('pageshow', onWindowFocus)
      dom.defaultView?.removeEventListener('resize', onWindowResize)
      unmountCard()
      styleEl?.remove()
      cardEl = null
      styleEl = null
      headerEl = null
      closeBtnEl = null
      statusDotEl = null
      statusLabelEl = null
      subtitleEl = null
      frameImgEl = null
      dom.querySelectorAll<HTMLElement>(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`).forEach((node) => node.remove())
    },
  }
}

export const environmentAttributes = ['data-conversation-session', 'data-sidebar-right-session', 'data-session-panel', 'data-session-panel-section', 'data-codingns-cc-env-anchor', 'hidden']
const environmentRoots = '[data-conversation-session], [data-sidebar-right-session], [data-session-panel], [data-session-panel-section="environment"], [data-codingns-cc-env-anchor]'
const nonEnvironmentContent = '[data-git-management-panel], [data-document-preview], [data-files-state="tree"], .xterm, pre, code'
export const workspaceTree = '[data-sidebar-list-area], [role="tree"], [role="treeitem"]'

export function mutationElement(node: Node): Element | null {
  return 'tagName' in node ? node as Element : node.parentElement
}

function touchesEnvironment(node: Node): boolean {
  if (node.nodeType != null && node.nodeType !== 1) return false
  const element = node as Element
  return element.matches?.(environmentRoots) || element.querySelector?.(environmentRoots) != null
}

// 订阅条和预览卡片共用挂载条件。观察器只判断结构，尺寸与可见性由下一帧读取。
export function affectsEnvironment(record: MutationRecord, target: Element, dom: Document, anchor: HTMLElement | null, checkLegacy: boolean): boolean {
  if (record.type === 'attributes') {
    if (record.attributeName === 'hidden') return target.contains?.(anchor) || touchesEnvironment(target)
    return record.attributeName !== null && environmentAttributes.includes(record.attributeName)
  }
  // 环境卡片可能直接挂在会话下，只排除消息和输入框内部的增量。
  if (target.closest?.('[data-chat-flow-kind], [class*="assistantRow"], [class*="userRow"], [data-message-bubble], [data-composer-card]') != null) return false
  for (const node of record.removedNodes ?? []) {
    if (touchesEnvironment(node)) return true
  }
  const scanLegacy = checkLegacy && anchor === null && target.closest?.(nonEnvironmentContent) == null
  for (const node of record.addedNodes ?? []) {
    if (touchesEnvironment(node)) return true
    if (!scanLegacy) continue
    const element = node.nodeType === 3 ? target : node as Element
    if (!element.tagName || element.matches?.(workspaceTree) || element.classList?.contains('codingns-env-quota-popover')) continue
    if (target === dom.body && element.tagName === 'SPAN' && typeof element.className === 'string' && /portal/i.test(element.className)) continue
    if (node.nodeType === 3 && element.children?.length > 0) continue
    if (hasEnvironmentHeading(element)) return true
  }
  // 旧版卡片的标题和内容可能分两次提交。
  const first = target.firstElementChild
  return scanLegacy && target !== dom.body && first != null
    && !first.children?.length && hasEnvironmentHeading(first)
}

export function detectActiveDshSessionId(dom: Document): string | undefined {
  const convNodes = Array.from(dom.querySelectorAll<HTMLElement>('[data-conversation-session]'))
  const visibleConv = pickVisibleElement(convNodes)
  const convId = visibleConv?.getAttribute('data-conversation-session')?.trim()
  if (convId) return convId

  const rightNodes = Array.from(dom.querySelectorAll<HTMLElement>('[data-sidebar-right-session]'))
  const visibleRight = pickVisibleElement(rightNodes)
  const rightId = visibleRight?.getAttribute('data-sidebar-right-session')?.trim()
  return rightId || undefined
}

export function findEnvironmentCardAnchor(dom: Document, activeSessionId?: string): HTMLElement | null {
  const explicit = dom.querySelector<HTMLElement>('[data-codingns-cc-env-anchor]')
  if (explicit !== null && explicit.parentElement !== null && !isInsidePluginOverlay(explicit)) {
    return explicit
  }

  // Prefer DSH's official SessionPanel environment section inside the active conversation.
  const panelEnvSection = findSessionPanelEnvironmentSection(dom, activeSessionId)
  if (panelEnvSection !== null) {
    return panelEnvSection
  }

  const visibleConv = pickVisibleElement(
    Array.from(dom.querySelectorAll<HTMLElement>('[data-conversation-session]')),
  )
  if (visibleConv !== null && !isInsidePluginOverlay(visibleConv)) {
    const found = findEnvironmentCardInScope(visibleConv)
    if (found !== null) return found
  }
  return dom.body && dom.body !== visibleConv ? findEnvironmentCardInScope(dom.body, visibleConv) : null
}

function findSessionPanelEnvironmentSection(
  dom: Document,
  activeSessionId?: string,
): HTMLElement | null {
  const candidates: HTMLElement[] = []
  if (activeSessionId && typeof dom.getElementById === 'function') {
    const byId = dom.getElementById(`dsh-session-panel-${activeSessionId}`)
    if (byId !== null && !isInsidePluginOverlay(byId)) {
      const env = byId.querySelector<HTMLElement>('[data-session-panel-section="environment"]')
      if (env !== null && env.parentElement !== null && isElementVisible(byId)) {
        return env
      }
    }
  }

  const visibleConv = pickVisibleElement(
    Array.from(dom.querySelectorAll<HTMLElement>('[data-conversation-session]')),
  )
  if (visibleConv !== null) {
    candidates.push(...Array.from(visibleConv.querySelectorAll<HTMLElement>('[data-session-panel-section="environment"]')))
  }
  candidates.push(...Array.from(dom.querySelectorAll<HTMLElement>('[data-session-panel-section="environment"]')))

  const seen = new Set<HTMLElement>()
  for (const section of candidates) {
    if (seen.has(section)) continue
    seen.add(section)
    if (section.parentElement === null || isInsidePluginOverlay(section)) continue
    if (!isElementVisible(section.parentElement)) continue
    return section
  }
  return null
}

function isInsideSessionPanel(el: HTMLElement): boolean {
  let cursor: HTMLElement | null = el
  while (cursor !== null) {
    if (
      cursor.getAttribute('data-session-panel') !== null ||
      cursor.getAttribute('data-session-panel-section') !== null
    ) {
      return true
    }
    cursor = cursor.parentElement
  }
  return false
}

function applyCardSurfaceStyle(
  card: HTMLElement,
  surface: 'session-panel' | 'standalone' | 'floating',
  mobile: boolean,
  floatingPos: { readonly left: number; readonly top: number } | null,
): void {
  card.setAttribute('data-codingns-cc-preview-surface', surface)
  if (surface === 'floating') {
    Object.assign(card.style, {
      position: 'fixed',
      zIndex: '9990',
      width: mobile ? 'min(176px, 46vw)' : '220px',
      marginTop: '0',
      padding: '0',
      gap: '0',
      borderRadius: '10px',
      border: `1px solid ${dshThemeColor.border}`,
      borderTop: `1px solid ${dshThemeColor.border}`,
      background: '#101418',
      overflow: 'hidden',
      touchAction: 'none',
      boxShadow: dshThemeColor.prominentShadow,
      ...(floatingPos !== null
        ? {
            left: `${floatingPos.left}px`,
            top: `${floatingPos.top}px`,
            right: 'auto',
            bottom: 'auto',
          }
        : {
            left: 'auto',
            top: 'auto',
            right: '12px',
            bottom: mobile ? '88px' : '24px',
          }),
    })
    return
  }
  Object.assign(card.style, {
    position: 'static',
    zIndex: 'auto',
    left: 'auto',
    top: 'auto',
    right: 'auto',
    bottom: 'auto',
    width: '100%',
    gap: '8px',
    overflow: 'visible',
    touchAction: '',
    boxShadow: 'none',
  })
  if (surface === 'session-panel') {
    Object.assign(card.style, {
      marginTop: '4px',
      padding: '8px 6px 4px',
      borderRadius: '0',
      border: 'none',
      borderTop: `0.5px solid ${dshThemeColor.border}`,
      background: 'transparent',
    })
    return
  }
  Object.assign(card.style, {
    marginTop: '10px',
    padding: '10px 12px',
    borderRadius: '12px',
    border: `1px solid ${dshThemeColor.border}`,
    background: dshThemeColor.cardBackground,
  })
}

function readActiveConversationTranscriptText(dom: Document, sessionId: string): string {
  const convNodes = Array.from(dom.querySelectorAll<HTMLElement>('[data-conversation-session]'))
  const matched =
    convNodes.find((node) => node.getAttribute('data-conversation-session')?.trim() === sessionId && isElementVisible(node)) ??
    convNodes.find((node) => node.getAttribute('data-conversation-session')?.trim() === sessionId) ??
    pickVisibleElement(convNodes)
  if (matched === null) return ''
  const parts: string[] = []
  const walk = (node: HTMLElement): void => {
    if (
      node.getAttribute('data-session-panel') !== null ||
      node.getAttribute(CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE) !== null ||
      isInsidePluginOverlay(node)
    ) {
      return
    }
    const rawChildNodes = (node as unknown as { readonly childNodes?: ArrayLike<{ readonly nodeType?: number; readonly textContent?: string | null }> }).childNodes
    if (rawChildNodes !== undefined && rawChildNodes.length > 0) {
      for (const child of Array.from(rawChildNodes)) {
        if (child.nodeType === 3) {
          const text = child.textContent?.trim() ?? ''
          if (text !== '') parts.push(text)
        } else if (child.nodeType === 1) {
          walk(child as unknown as HTMLElement)
        }
      }
      return
    }
    const children = getElementChildren(node)
    if (children.length === 0) {
      const text = node.textContent?.trim() ?? ''
      if (text !== '') parts.push(text)
    } else {
      for (const child of children) walk(child)
    }
  }
  walk(matched)
  if (parts.length === 0) {
    return matched.textContent ?? ''
  }
  return parts.join(' ')
}

// 旧版宿主没有环境区标记。只在子树入口判断是否跳过，避免每个叶子重复检查祖先。
function* environmentHeadings(root: Element, skip: Element | null): Generator<Element> {
  const stack = [root]
  while (stack.length > 0) {
    const el = stack.pop()!
    if (el === skip || el.matches?.(nonEnvironmentContent) || IGNORED_TEXT_TAGS.has(el.tagName.toUpperCase()) || el.getAttribute('role') === 'tooltip' || isPluginOverlayRoot(el)
      || el.getAttribute('data-sidebar-list-area') !== null || el.getAttribute('role') === 'tree') continue
    const children = el.children ?? []
    if (children.length === 0 && ENV_HEADING_PATTERN.test(el.textContent?.trim() ?? '')) yield el
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
  }
}

function hasEnvironmentHeading(root: Element): boolean {
  return !environmentHeadings(root, null).next().done
}

function findEnvironmentCardInScope(scope: HTMLElement, skip: HTMLElement | null = null): HTMLElement | null {
  let bestCard: HTMLElement | null = null
  let bestScore = -1

  for (const el of environmentHeadings(scope, skip)) {
    const card = resolveEnclosingCard(el, scope)
    if (card === null) continue
    const rect = readRect(card)
    const score = rect !== null && rect.left > 0 ? rect.left : 0
    if (bestCard === null || score >= bestScore) {
      bestCard = card
      bestScore = score
    }
  }

  return bestCard
}

function resolveEnclosingCard(headingEl: Element, scope: HTMLElement): HTMLElement | null {
  const headingLen = headingEl.textContent?.trim().length ?? 0
  let cursor: HTMLElement | null = headingEl.parentElement
  for (let depth = 0; depth < 4 && cursor !== null; depth += 1) {
    if (cursor === scope || cursor.tagName === 'BODY' || cursor.tagName === 'HTML') return null
    if (cursor.parentElement === null) return null
    const textLen = readCombinedText(cursor).length
    if (textLen > headingLen && textLen <= 280) {
      const rect = readRect(cursor)
      if (rect === null || rect.width === 0 || (rect.width >= 140 && rect.width <= 540)) {
        return cursor
      }
    }
    cursor = cursor.parentElement
  }
  return null
}

function readCombinedText(el: HTMLElement): string {
  const direct = el.textContent?.trim() ?? ''
  if (direct !== '') return direct
  const parts: string[] = []
  const stack: HTMLElement[] = [...getElementChildren(el)]
  while (stack.length > 0) {
    const cur = stack.shift()!
    const t = cur.textContent?.trim() ?? ''
    if (t !== '') parts.push(t)
    stack.push(...getElementChildren(cur))
  }
  return parts.join(' ').trim()
}

function describeBindingStatus(
  binding: CloudComputerSessionBindingSnapshot,
  t: CodingNsTranslator,
): { readonly label: string; readonly dotColor: string } {
  if (binding.isAgentActive || binding.lock?.mode === 'agent') {
    return { label: t('cloudComputer.previewActive'), dotColor: '#8b5cf6' }
  }
  if (binding.lock?.mode === 'user') {
    return { label: t('cloudComputer.usageYou'), dotColor: dshThemeColor.accent }
  }
  if (binding.computerStatus !== 'ready') {
    return { label: t('cloudComputer.statusUnreachable'), dotColor: dshThemeColor.error }
  }
  return { label: t('cloudComputer.usageIdle'), dotColor: '#22c55e' }
}

function createExpandIconSvg(dom: Document, size: number): SVGSVGElement {
  const svg = dom.createElementNS(SVG_NS, 'svg') as unknown as SVGSVGElement
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const add = (tag: string, attrs: Record<string, string>): void => {
    const node = dom.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    svg.append(node)
  }
  add('polyline', { points: '15 3 21 3 21 9' })
  add('polyline', { points: '9 21 3 21 3 15' })
  add('line', { x1: '21', y1: '3', x2: '14', y2: '10' })
  add('line', { x1: '3', y1: '21', x2: '10', y2: '14' })
  return svg
}

function isElementVisible(node: HTMLElement): boolean {
  if (node.hidden || node.getAttribute('hidden') !== null) return false
  if (node.style?.display === 'none' || node.style?.visibility === 'hidden') return false
  const view = node.ownerDocument?.defaultView
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const computed = view.getComputedStyle(node)
      if (computed.display === 'none' || computed.visibility === 'hidden') return false
    } catch {
      // ignore computed-style failures in lightweight test DOMs
    }
  }
  return true
}

function pickVisibleElement(nodes: readonly HTMLElement[]): HTMLElement | null {
  if (nodes.length === 0) return null
  for (const node of nodes) {
    if (!isElementVisible(node)) continue
    const rect = readRect(node)
    if (rect !== null && rect.width > 0 && rect.height > 0) return node
  }
  return nodes.find((node) => isElementVisible(node)) ?? nodes[0] ?? null
}

function createCloseIconSvg(dom: Document, size: number): SVGSVGElement {
  const svg = dom.createElementNS(SVG_NS, 'svg') as unknown as SVGSVGElement
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const add = (tag: string, attrs: Record<string, string>): void => {
    const node = dom.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    svg.append(node)
  }
  add('line', { x1: '18', y1: '6', x2: '6', y2: '18' })
  add('line', { x1: '6', y1: '6', x2: '18', y2: '18' })
  return svg
}

function readRect(el: HTMLElement): { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | null {
  if (typeof el.getBoundingClientRect !== 'function') return null
  try {
    const rect = el.getBoundingClientRect()
    return Number.isFinite(rect.width) ? rect : null
  } catch {
    return null
  }
}

function isPluginOverlayRoot(node: Element): boolean {
  return node.getAttribute('role') === 'dialog'
    || node.getAttribute('data-codingns-cc-modal') !== null
    || node.getAttribute(CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE) !== null
    || node.getAttribute('data-codingns-management-panel') !== null
}

function isInsidePluginOverlay(node: HTMLElement): boolean {
  let cursor: HTMLElement | null = node
  while (cursor !== null) {
    if (isPluginOverlayRoot(cursor)) return true
    cursor = cursor.parentElement
  }
  return false
}

function getElementChildren(parent: HTMLElement): HTMLElement[] {
  const raw = (parent as unknown as { readonly children?: ArrayLike<HTMLElement> }).children
  return raw === undefined ? [] : Array.from(raw)
}

function isNodeMounted(node: HTMLElement | null): boolean {
  if (node === null) return false
  if (typeof node.isConnected === 'boolean') return node.isConnected
  return node.parentElement !== null
}

function isDocumentHidden(dom: Document): boolean {
  return (dom as { readonly visibilityState?: string }).visibilityState === 'hidden'
}
