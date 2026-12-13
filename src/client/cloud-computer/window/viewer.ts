import { buildCloudComputerFrameUrl } from '../../cloud-computer-api.js'
import { createCloudComputerMonitorSvg } from '../../cloud-computer-sidebar-entry.js'
import { ZOOM_STEPS } from '../constants.js'
import { computeNormalizedPoint, mapKeyboardEventToStep, toSessionPoint } from '../geometry.js'
import { h, setDisplay, styledButton } from '../ui.js'
import type { WindowContext } from './context.js'
import type { ToolbarRefs } from './toolbar.js'

export interface ViewerRefs {
  readonly canvas: HTMLElement
  readonly frameImg: HTMLImageElement
  readonly emptyViewerMsg: HTMLElement
  readonly loadingCard: HTMLElement
  readonly emptyStateCard: HTMLElement
  readonly emptyStateActions: HTMLElement
  readonly emptyStateText: HTMLElement
  dispose(): void
}

/** 桌面画面：实时画布、重启/切换快照时的过渡遮罩、缩放，以及没有云电脑时的空状态。 */
export function createViewer(ctx: WindowContext, toolbar: ToolbarRefs): ViewerRefs {
  const { dom, t, state, hooks, timings } = ctx

  const canvas = h(dom, 'div', 'cc-canvas')
  canvas.setAttribute('data-codingns-cc-canvas', '')
  canvas.setAttribute('tabindex', '0')

  const frameImg = h(dom, 'img', 'cc-frame')
  frameImg.setAttribute('data-codingns-cc-frame-img', '')
  frameImg.alt = t('cloudComputer.streamHeading')
  frameImg.draggable = false
  frameImg.hidden = true
  frameImg.style.display = 'none'

  const emptyViewerMsg = h(dom, 'p', 'cc-canvas-empty', t('cloudComputer.noComputerSelected'))
  emptyViewerMsg.setAttribute('data-codingns-cc-empty-viewer', '')

  // 重启 / 跳转快照时盖在画面上的动画层
  const restartOverlay = h(dom, 'div', 'cc-restart')
  restartOverlay.setAttribute('data-codingns-cc-restart-overlay', '')
  setDisplay(restartOverlay, false)
  const restartIcon = h(dom, 'div', 'cc-restart-icon')
  const pulse = h(dom, 'div', 'cc-restart-pulse')
  pulse.setAttribute('data-codingns-cc-restart-pulse', '')
  const spinner = h(dom, 'div', 'cc-restart-spinner')
  spinner.setAttribute('data-codingns-cc-restart-spinner', '')
  restartIcon.append(pulse, spinner, createCloudComputerMonitorSvg(dom, 22))
  const restartTitle = h(dom, 'div', 'cc-restart-title')
  restartTitle.setAttribute('data-codingns-cc-restart-title', '')
  const restartDetail = h(dom, 'div', 'cc-restart-detail')
  restartDetail.setAttribute('data-codingns-cc-restart-detail', '')
  const track = h(dom, 'div', 'cc-restart-track')
  const bar = h(dom, 'div', 'cc-restart-bar')
  bar.setAttribute('data-codingns-cc-restart-bar', '')
  track.append(bar)
  restartOverlay.append(restartIcon, restartTitle, restartDetail, track)

  // 刚选中云电脑、第一帧画面还没到时盖在画布上的“正在连接”遮罩（层级低于重启遮罩）。
  const connectingOverlay = h(dom, 'div', 'cc-restart cc-connecting')
  connectingOverlay.setAttribute('data-codingns-cc-connecting-overlay', '')
  setDisplay(connectingOverlay, false)
  const connectingIcon = h(dom, 'div', 'cc-restart-icon')
  const connectingPulse = h(dom, 'div', 'cc-restart-pulse')
  const connectingSpinner = h(dom, 'div', 'cc-restart-spinner')
  connectingSpinner.setAttribute('data-codingns-cc-connecting-spinner', '')
  connectingIcon.append(connectingPulse, connectingSpinner, createCloudComputerMonitorSvg(dom, 22))
  const connectingTitle = h(dom, 'div', 'cc-restart-title', t('cloudComputer.connectingTitle'))
  const connectingDetail = h(dom, 'div', 'cc-restart-detail', t('cloudComputer.connectingDetail'))
  connectingDetail.setAttribute('data-codingns-cc-connecting-detail', '')
  const connectingTrack = h(dom, 'div', 'cc-restart-track')
  connectingTrack.append(h(dom, 'div', 'cc-restart-bar'))
  connectingOverlay.append(connectingIcon, connectingTitle, connectingDetail, connectingTrack)
  canvas.append(frameImg, emptyViewerMsg, connectingOverlay, restartOverlay)

  // ── 加载中：云电脑列表还没返回，避免闪一下“请先选择云电脑” ──
  const loadingCard = h(dom, 'section', 'cc-empty cc-loading')
  loadingCard.setAttribute('data-codingns-cc-loading-state', '')
  loadingCard.hidden = true
  loadingCard.style.display = 'none'
  const loadingSpinner = h(dom, 'span', 'cc-loading-spinner')
  const loadingText = h(dom, 'p', 'cc-empty-text', t('cloudComputer.loadingComputers'))
  loadingCard.append(loadingSpinner, loadingText)

  // ── 空状态：还没有云电脑 ──
  const emptyStateCard = h(dom, 'section', 'cc-empty')
  emptyStateCard.setAttribute('data-codingns-cc-empty-state', '')
  const emptyIcon = h(dom, 'span', 'cc-empty-icon')
  emptyIcon.append(createCloudComputerMonitorSvg(dom, 32))
  const emptyStateText = h(dom, 'p', 'cc-empty-text', t('cloudComputer.noComputerSelected'))
  const emptyStateActions = h(dom, 'div', 'cc-empty-actions')
  const installBtn = styledButton(dom, t('cloudComputer.installLocal'), () => hooks.openInstallDialog(), { primary: true })
  installBtn.setAttribute('data-codingns-cc-empty-install-btn', '')
  const pairBtn = styledButton(dom, t('cloudComputer.addComputer'), () => hooks.openPairDialog())
  pairBtn.setAttribute('data-codingns-cc-empty-pair-btn', '')
  emptyStateActions.append(installBtn, pairBtn)
  emptyStateCard.append(emptyIcon, emptyStateText, emptyStateActions)

  // ── 缩放 ──
  const minZoom = ZOOM_STEPS[0]
  const maxZoom = ZOOM_STEPS[ZOOM_STEPS.length - 1]!

  const applyCanvasZoom = (preserveCenter = true): void => {
    const zoom = state.zoom
    const prevScrollW = canvas.scrollWidth || 0
    const prevScrollH = canvas.scrollHeight || 0
    const prevCenterX = prevScrollW > 0 ? (canvas.scrollLeft + (canvas.clientWidth || 0) / 2) / prevScrollW : 0.5
    const prevCenterY = prevScrollH > 0 ? (canvas.scrollTop + (canvas.clientHeight || 0) / 2) / prevScrollH : 0.5

    canvas.setAttribute('data-zoom', String(zoom))
    const pct = `${Math.round(zoom * 100)}%`
    toolbar.zoomResetBtn.textContent = pct
    toolbar.zoomResetBtn.title = t('cloudComputer.zoomReset')
    toolbar.zoomOutBtn.disabled = zoom <= minZoom
    toolbar.zoomInBtn.disabled = zoom >= maxZoom

    if (zoom > 1) {
      Object.assign(canvas.style, { overflow: 'auto', alignItems: 'flex-start', justifyContent: 'flex-start', touchAction: 'pan-x pan-y' })
      Object.assign(frameImg.style, { width: pct, maxWidth: 'none', height: 'auto', maxHeight: 'none', flexShrink: '0' })
      if (preserveCenter && canvas.clientWidth > 0 && canvas.scrollWidth > canvas.clientWidth) {
        canvas.scrollLeft = Math.max(0, Math.round(prevCenterX * canvas.scrollWidth - canvas.clientWidth / 2))
        canvas.scrollTop = Math.max(0, Math.round(prevCenterY * canvas.scrollHeight - canvas.clientHeight / 2))
      }
      return
    }
    Object.assign(canvas.style, { overflow: 'hidden', alignItems: 'center', justifyContent: 'center', touchAction: '' })
    if (zoom < 1) {
      Object.assign(frameImg.style, { width: pct, maxWidth: pct, height: 'auto', maxHeight: pct, flexShrink: '' })
    } else {
      Object.assign(frameImg.style, {
        width: ctx.view.isMobile ? '100%' : 'auto',
        maxWidth: '100%',
        height: 'auto',
        maxHeight: '100%',
        flexShrink: '',
      })
    }
  }

  const setZoom = (nextZoom: number): void => {
    const clamped = Math.max(minZoom, Math.min(maxZoom, nextZoom))
    if (clamped === state.zoom) return
    state.zoom = clamped
    applyCanvasZoom(true)
  }

  const stepZoom = (direction: -1 | 1): void => {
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

  // ── 画面流：优先 MJPEG，失败后退到 PNG 轮询 ──
  let pngPollTimer: ReturnType<typeof setInterval> | undefined
  let activeStreamKey = ''

  const stopPngPolling = (): void => {
    if (pngPollTimer !== undefined) {
      clearInterval(pngPollTimer)
      pngPollTimer = undefined
    }
  }

  const startPngPolling = (): void => {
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
    if (timings.pngPollIntervalMs > 0) pngPollTimer = setInterval(updatePngFrame, timings.pngPollIntervalMs)
  }

  // ── 首帧到达前显示“正在连接”遮罩 ──
  // 部分浏览器对 MJPEG 不一定触发 load，所以连接期间额外轮询一下图片是否已有尺寸。
  let connecting = false
  let connectingWatcher: ReturnType<typeof setInterval> | undefined

  const setConnecting = (next: boolean, slow = false): void => {
    connectingDetail.textContent = slow ? t('cloudComputer.connectingSlowDetail') : t('cloudComputer.connectingDetail')
    if (connecting === next) return
    connecting = next
    setDisplay(connectingOverlay, next)
    if (next) canvas.setAttribute('data-connecting', 'true')
    else canvas.removeAttribute('data-connecting')
    if (connectingWatcher !== undefined) {
      clearInterval(connectingWatcher)
      connectingWatcher = undefined
    }
    if (next) {
      connectingWatcher = setInterval(() => {
        if (frameImg.naturalWidth > 0) setConnecting(false)
      }, 250)
    }
  }

  frameImg.addEventListener('load', () => setConnecting(false))

  const syncFrameStream = (force = false): void => {
    if (state.selectedComputerId === undefined) {
      activeStreamKey = ''
      stopPngPolling()
      frameImg.removeAttribute('src')
      frameImg.hidden = true
      frameImg.style.display = 'none'
      emptyViewerMsg.hidden = false
      setConnecting(false)
      return
    }
    const nextKey = `${state.selectedComputerId}\u0000${state.selectedSessionId}\u0000${state.streamMode}`
    if (!force && activeStreamKey === nextKey) return
    activeStreamKey = nextKey
    frameImg.hidden = false
    frameImg.style.display = 'block'
    emptyViewerMsg.hidden = true
    setConnecting(true)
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

  const restartMjpegStream = (): void => {
    state.streamMode = 'mjpeg'
    syncFrameStream(true)
    hooks.renderViewerStatus()
  }

  const setCanvasTransitionOverlay = (content: { readonly title: string; readonly detail: string } | null): void => {
    if (content === null) {
      canvas.removeAttribute('data-restarting')
      setDisplay(restartOverlay, false)
      restartTitle.textContent = ''
      restartDetail.textContent = ''
      return
    }
    canvas.setAttribute('data-restarting', 'true')
    canvas.scrollLeft = 0
    canvas.scrollTop = 0
    restartTitle.textContent = content.title
    restartDetail.textContent = content.detail
    setDisplay(restartOverlay, true)
  }

  /** 等新画面真正出来（或超时）再撤掉遮罩，避免用户看到旧画面闪一下。 */
  const waitForFreshFrameOrTimeout = async (minVisibleMs: number, startedAt: number): Promise<void> => {
    if (timings.pollIntervalMs <= 0 || state.disposed) return
    const frameLoaded = new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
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
    const remaining = Math.max(0, minVisibleMs - (Date.now() - startedAt))
    const minWait = remaining > 0 ? new Promise<void>((resolve) => setTimeout(resolve, remaining)) : Promise.resolve()
    await Promise.all([frameLoaded, minWait])
  }

  // ── 画面上的鼠标键盘事件（仅在已接管时转发到远端桌面） ──
  frameImg.addEventListener('error', () => {
    if (state.disposed || state.selectedComputerId === undefined || state.streamSuspended) return
    if (state.streamMode === 'mjpeg') {
      state.streamMode = 'png'
      hooks.renderViewerStatus()
      syncFrameStream()
      return
    }
    if (connecting) setConnecting(true, true)
  })

  const remotePoint = (event: Event): { readonly x: number; readonly y: number } | null => {
    const ratio = computeNormalizedPoint(event as MouseEvent, frameImg, canvas)
    return ratio === null ? null : toSessionPoint(ratio, hooks.currentSession())
  }

  canvas.addEventListener('click', (event) => {
    if (state.activePopover !== null) hooks.setActivePopover(null)
    if (!state.controlling) return
    if (typeof canvas.focus === 'function') canvas.focus()
    const point = remotePoint(event)
    if (point !== null) void hooks.sendDesktopSteps([{ action: 'click', x: point.x, y: point.y, button: 'left' }])
  })
  canvas.addEventListener('dblclick', (event) => {
    if (!state.controlling) return
    const point = remotePoint(event)
    if (point !== null) void hooks.sendDesktopSteps([{ action: 'double_click', x: point.x, y: point.y, button: 'left' }])
  })
  canvas.addEventListener('contextmenu', (event) => {
    if (!state.controlling) return
    event.preventDefault()
    const point = remotePoint(event)
    if (point !== null) void hooks.sendDesktopSteps([{ action: 'right_click', x: point.x, y: point.y }])
  })
  canvas.addEventListener('wheel', (event) => {
    if (!state.controlling) return
    event.preventDefault()
    const point = remotePoint(event)
    if (point === null) return
    const wheelEvent = event as WheelEvent
    const dx = wheelEvent.deltaX || 0
    const dy = wheelEvent.deltaY || 0
    const direction: 'up' | 'down' | 'left' | 'right' = Math.abs(dx) > Math.abs(dy)
      ? (dx > 0 ? 'right' : 'left')
      : (dy > 0 ? 'down' : 'up')
    const amount = Math.max(1, Math.round(Math.max(Math.abs(dx), Math.abs(dy)) / 40))
    void hooks.sendDesktopSteps([{ action: 'scroll', x: point.x, y: point.y, direction, amount }])
  })
  canvas.addEventListener('keydown', (event) => {
    if (!state.controlling) return
    const keyEvent = event as KeyboardEvent
    const mapped = mapKeyboardEventToStep(keyEvent)
    if (mapped === null) return
    keyEvent.preventDefault()
    void hooks.sendDesktopSteps([mapped])
  })

  Object.assign(hooks, {
    applyCanvasZoom, setZoom, stepZoom,
    syncFrameStream, restartMjpegStream, stopPngPolling,
    setCanvasTransitionOverlay, waitForFreshFrameOrTimeout,
  })

  return {
    canvas, frameImg, emptyViewerMsg, loadingCard, emptyStateCard, emptyStateActions, emptyStateText,
    dispose() {
      stopPngPolling()
      if (connectingWatcher !== undefined) {
        clearInterval(connectingWatcher)
        connectingWatcher = undefined
      }
      frameImg.removeAttribute('src')
      frameImg.src = ''
    },
  }
}
