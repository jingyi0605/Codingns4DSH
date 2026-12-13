import type { WindowContext } from './context.js'
import type { ToolbarRefs } from './toolbar.js'
import type { ViewerRefs } from './viewer.js'

/** 分辨率徽标只在有数据时显示；“待生效”时用强调色提示。 */
function renderResolutionBadge(ctx: WindowContext, badge: HTMLElement): void {
  const { state, t, hooks } = ctx
  const session = hooks.currentSession()
  const selected = state.computers.find((item) => item.id === state.selectedComputerId)
  const liveWidth = session?.width
  const liveHeight = session?.height
  const targetWidth = selected?.screenWidth
  const targetHeight = selected?.screenHeight

  const show = (text: string, title: string, pending: boolean): void => {
    badge.textContent = text
    badge.title = title
    if (pending) badge.setAttribute('data-tone', 'accent')
    else badge.removeAttribute('data-tone')
    badge.hidden = false
    badge.style.display = 'inline-flex'
  }

  if (liveWidth !== undefined && liveHeight !== undefined) {
    const pending =
      targetWidth !== undefined &&
      targetHeight !== undefined &&
      (targetWidth !== liveWidth || targetHeight !== liveHeight)
    if (pending) {
      show(
        `${liveWidth}×${liveHeight} → ${targetWidth}×${targetHeight}`,
        t('cloudComputer.resolutionPendingTitle', {
          liveWidth: String(liveWidth),
          liveHeight: String(liveHeight),
          targetWidth: String(targetWidth),
          targetHeight: String(targetHeight),
        }),
        true,
      )
    } else {
      show(
        `${liveWidth}×${liveHeight}`,
        t('cloudComputer.resolutionBadgeTitle', { width: String(liveWidth), height: String(liveHeight) }),
        false,
      )
    }
  } else if (targetWidth !== undefined && targetHeight !== undefined) {
    show(
      `${targetWidth}×${targetHeight}`,
      t('cloudComputer.resolutionBadgeTitle', { width: String(targetWidth), height: String(targetHeight) }),
      false,
    )
  } else {
    badge.hidden = true
    badge.style.display = 'none'
  }
}

function describeLock(ctx: WindowContext, hasComputer: boolean): string {
  const { state, t, hooks } = ctx
  const lock = hooks.currentSession()?.lock
  if (!hasComputer) return t('cloudComputer.noComputerSelected')
  if (state.controlling) {
    return t('cloudComputer.lockLockedByYou', {
      holder: lock?.holderLabel ?? 'Browser User',
      revision: String(state.expectedRevision ?? lock?.revision ?? 0),
    })
  }
  if (lock?.mode === 'agent') {
    return t('cloudComputer.lockLockedByAgent', {
      holder: lock.holderLabel ?? lock.holderId ?? 'Agent',
      revision: String(lock.revision),
    })
  }
  if (lock?.mode === 'user') {
    return t('cloudComputer.lockLockedByOther', {
      holder: lock.holderLabel ?? lock.holderId ?? 'User',
      revision: String(lock.revision),
    })
  }
  return t('cloudComputer.lockReadOnly')
}

const isBusy = (button: HTMLButtonElement): boolean => button.getAttribute('data-busy') === 'true'

/**
 * 根据当前状态刷新画面区：空状态/画面切换、分辨率与画面模式徽标、
 * 控制权文案、接管按钮，以及各个按钮的可用状态。
 */
export function createViewerStatus(
  ctx: WindowContext,
  parts: { readonly toolbar: ToolbarRefs; readonly viewer: ViewerRefs; readonly viewerSection: HTMLElement },
): void {
  const { state, t, hooks } = ctx
  const { toolbar, viewer, viewerSection } = parts

  const renderViewerStatus = (): void => {
    const hasComputer = state.computers.length > 0 && state.selectedComputerId !== undefined

    if (!hasComputer && state.activePopover !== null) hooks.setActivePopover(null)
    const loadingList = !hasComputer && !state.listLoaded
    viewer.loadingCard.hidden = !loadingList
    viewer.loadingCard.style.display = loadingList ? 'flex' : 'none'
    const showEmpty = !hasComputer && !loadingList
    viewer.emptyStateCard.hidden = !showEmpty
    viewer.emptyStateCard.style.display = showEmpty ? 'flex' : 'none'
    viewerSection.hidden = !hasComputer
    viewerSection.style.display = hasComputer ? 'flex' : 'none'

    viewer.canvas.setAttribute('data-controlling', state.controlling ? 'true' : 'false')
    renderResolutionBadge(ctx, toolbar.resolutionBadge)

    const isMjpeg = state.streamMode === 'mjpeg'
    toolbar.streamModeBadge.setAttribute('data-mode', state.streamMode)
    toolbar.streamModeBadge.textContent = isMjpeg ? 'MJPEG' : 'PNG'
    toolbar.streamModeBadge.title = isMjpeg ? t('cloudComputer.streamModeMjpeg') : t('cloudComputer.streamModePng')
    toolbar.retryMjpegBtn.hidden = isMjpeg
    toolbar.retryMjpegBtn.style.display = isMjpeg ? 'none' : 'inline-flex'

    toolbar.sessionsBadge.textContent = state.sessions.length > 0 ? String(state.sessions.length) : ''
    toolbar.sessionsBadge.hidden = state.sessions.length === 0
    toolbar.snapshotsBadge.textContent = state.snapshots.length > 0 ? String(state.snapshots.length) : ''
    toolbar.snapshotsBadge.hidden = state.snapshots.length === 0

    const lockText = describeLock(ctx, hasComputer)
    toolbar.lockStatusEl.textContent = lockText
    toolbar.lockStatusEl.title = lockText

    // 接管按钮的配色由样式表按 data-variant 决定，这里只切换状态。
    const toggle = toolbar.controlToggleBtn
    toggle.disabled = !hasComputer || state.controlBusy
    toggle.setAttribute('data-state', state.controlling ? 'controlling' : 'readonly')
    toggle.setAttribute('data-variant', state.controlling ? 'secondary' : 'primary')
    toggle.textContent = state.controlBusy
      ? (state.controlling ? t('cloudComputer.releasingControl') : t('cloudComputer.takingOver'))
      : (state.controlling ? t('cloudComputer.releaseControl') : t('cloudComputer.takeover'))

    const interactive = hasComputer && state.controlling
    toolbar.textInput.disabled = !interactive
    toolbar.sendTextBtn.disabled = !interactive || isBusy(toolbar.sendTextBtn)
    toolbar.sendEnterBtn.disabled = !interactive || isBusy(toolbar.sendEnterBtn)
    toolbar.sendEscBtn.disabled = !interactive || isBusy(toolbar.sendEscBtn)
    toolbar.clipboardReadBtn.disabled = !hasComputer || isBusy(toolbar.clipboardReadBtn)
    toolbar.clipboardWriteBtn.disabled = !interactive || isBusy(toolbar.clipboardWriteBtn)
    for (const item of toolbar.appButtons) {
      item.button.disabled = !interactive || isBusy(item.button)
      item.button.title = interactive ? item.label : t('cloudComputer.requiresTakeoverHint', { label: item.label })
    }
    toolbar.keyboardToolBtn.disabled = !hasComputer
    toolbar.clipboardToolBtn.disabled = !hasComputer
    toolbar.sessionsToolBtn.disabled = !hasComputer
    toolbar.snapshotsToolBtn.disabled = !hasComputer
    toolbar.newSessionBtn.disabled = !hasComputer || isBusy(toolbar.newSessionBtn)
    toolbar.createSnapshotBtn.disabled = !hasComputer || isBusy(toolbar.createSnapshotBtn)
  }

  hooks.renderViewerStatus = renderViewerStatus
}
