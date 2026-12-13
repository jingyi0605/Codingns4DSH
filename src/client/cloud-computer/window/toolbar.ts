import {
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  type ComputerDesktopAppName,
} from '../../../shared/contracts/cloud-computer.js'
import {
  CLOUD_COMPUTER_FLOAT_EVENT,
} from '../../cloud-computer-sidebar-entry.js'
import {
  clearChildren,
  createToolbarCountBadge,
  formatSessionUsage,
  h,
  iconButton,
  setDisplay,
  styledButton,
} from '../ui.js'
import { runWithButtonBusy, type ToolbarPopoverName, type WindowContext } from './context.js'

export interface ToolbarRefs {
  readonly toolbar: HTMLElement
  readonly toolbarLeft: HTMLElement
  readonly toolbarRight: HTMLElement
  readonly quickApps: HTMLElement
  readonly divider: HTMLElement
  readonly statusMetaGroup: HTMLElement
  readonly popoverHost: HTMLElement
  readonly controlToggleBtn: HTMLButtonElement
  readonly lockStatusEl: HTMLElement
  readonly streamModeBadge: HTMLElement
  readonly resolutionBadge: HTMLElement
  readonly retryMjpegBtn: HTMLButtonElement
  readonly zoomControls: HTMLElement
  readonly zoomOutBtn: HTMLButtonElement
  readonly zoomResetBtn: HTMLButtonElement
  readonly zoomInBtn: HTMLButtonElement
  readonly appButtons: ReadonlyArray<{ readonly app: ComputerDesktopAppName; readonly label: string; readonly button: HTMLButtonElement }>
  readonly keyboardToolBtn: HTMLButtonElement
  readonly clipboardToolBtn: HTMLButtonElement
  readonly sessionsToolBtn: HTMLButtonElement
  readonly snapshotsToolBtn: HTMLButtonElement
  readonly sessionsBadge: HTMLElement
  readonly snapshotsBadge: HTMLElement
  readonly textInput: HTMLInputElement
  readonly sendTextBtn: HTMLButtonElement
  readonly sendEnterBtn: HTMLButtonElement
  readonly sendEscBtn: HTMLButtonElement
  readonly clipboardInput: HTMLInputElement
  readonly clipboardReadBtn: HTMLButtonElement
  readonly clipboardWriteBtn: HTMLButtonElement
  readonly newSessionInput: HTMLInputElement
  readonly newSessionBtn: HTMLButtonElement
  readonly snapshotNameInput: HTMLInputElement
  readonly createSnapshotBtn: HTMLButtonElement
}

/** 画面上方的工具栏：接管开关、缩放、状态、快捷应用，以及键盘/剪贴板/会话/快照四个弹出面板。 */
export function createToolbar(ctx: WindowContext): ToolbarRefs {
  const { dom, t, state, hooks } = ctx
  const busy = (button: HTMLButtonElement, fn: () => Promise<unknown>): void => {
    void runWithButtonBusy(ctx, button, fn)
  }

  // ── 左侧：接管/释放、缩放、锁状态与画面信息 ──
  const toolbar = h(dom, 'div', 'cc-toolbar')
  toolbar.setAttribute('data-codingns-cc-toolbar', '')
  const toolbarLeft = h(dom, 'div', 'cc-toolbar-left')

  const controlToggleBtn = styledButton(dom, t('cloudComputer.takeover'), () => {
    if (state.controlBusy) return
    void (state.controlling ? hooks.release() : hooks.takeover())
  }, { primary: true })
  controlToggleBtn.setAttribute('data-codingns-cc-control-toggle', '')
  controlToggleBtn.setAttribute('data-state', 'readonly')

  const zoomControls = h(dom, 'div', 'cc-zoom')
  zoomControls.setAttribute('data-codingns-cc-zoom-controls', '')
  const zoomOutBtn = iconButton(dom, 'zoomOut', t('cloudComputer.zoomOut'), () => hooks.stepZoom(-1))
  zoomOutBtn.setAttribute('data-codingns-cc-zoom-out', '')
  const zoomResetBtn = styledButton(dom, '100%', () => hooks.setZoom(1))
  zoomResetBtn.className = 'cc-btn cc-zoom-reset'
  zoomResetBtn.setAttribute('data-codingns-cc-zoom-reset', '')
  zoomResetBtn.title = t('cloudComputer.zoomReset')
  const zoomInBtn = iconButton(dom, 'zoomIn', t('cloudComputer.zoomIn'), () => hooks.stepZoom(1))
  zoomInBtn.setAttribute('data-codingns-cc-zoom-in', '')
  zoomControls.append(zoomOutBtn, zoomResetBtn, zoomInBtn)

  const lockStatusEl = h(dom, 'span', 'cc-lock-status')
  lockStatusEl.setAttribute('data-codingns-cc-lock-status', '')
  const resolutionBadge = h(dom, 'span', 'cc-chip')
  resolutionBadge.setAttribute('data-codingns-cc-resolution-badge', '')
  setDisplay(resolutionBadge, false, 'inline-flex')
  const streamModeBadge = h(dom, 'span', 'cc-chip')
  streamModeBadge.setAttribute('data-codingns-cc-stream-mode', '')
  const retryMjpegBtn = iconButton(dom, 'refresh', t('cloudComputer.switchToMjpeg'), () => {
    hooks.stopPngPolling()
    hooks.restartMjpegStream()
  })
  retryMjpegBtn.setAttribute('data-codingns-cc-retry-mjpeg', '')
  setDisplay(retryMjpegBtn, false, 'inline-flex')

  const statusMetaGroup = h(dom, 'div', 'cc-status-meta')
  statusMetaGroup.setAttribute('data-codingns-cc-status-meta', '')
  statusMetaGroup.append(lockStatusEl, resolutionBadge, streamModeBadge, retryMjpegBtn)
  toolbarLeft.append(controlToggleBtn, zoomControls, statusMetaGroup)

  // ── 右侧：快捷应用 + 四个弹出面板的入口 ──
  const toolbarRight = h(dom, 'div', 'cc-toolbar-right')
  toolbarRight.setAttribute('data-codingns-cc-toolbar-actions', '')

  const quickApps = h(dom, 'div', 'cc-quick-apps')
  quickApps.setAttribute('data-codingns-cc-quick-apps', '')
  const appDefinitions: ReadonlyArray<{ app: ComputerDesktopAppName; icon: 'folder' | 'terminal' | 'browser'; label: string }> = [
    { app: 'thunar', icon: 'folder', label: t('cloudComputer.appFiles') },
    { app: 'terminal', icon: 'terminal', label: t('cloudComputer.appTerminal') },
    { app: 'chromium', icon: 'browser', label: t('cloudComputer.appBrowser') },
  ]
  const appButtons = appDefinitions.map((definition) => {
    const button = iconButton(dom, definition.icon, definition.label, () => {
      void hooks.openApp(definition.app)
    })
    button.setAttribute('data-codingns-cc-open-app', definition.app)
    quickApps.append(button)
    return { app: definition.app, label: definition.label, button }
  })

  const divider = h(dom, 'span', 'cc-divider')

  const toolButton = (icon: 'keyboard' | 'clipboard' | 'sessions' | 'snapshots', label: string, name: ToolbarPopoverName): HTMLButtonElement => {
    const button = iconButton(dom, icon, label, () => hooks.setActivePopover(state.activePopover === name ? null : name))
    button.setAttribute(`data-codingns-cc-tool-${name}`, '')
    button.setAttribute('aria-expanded', 'false')
    return button
  }
  const keyboardToolBtn = toolButton('keyboard', t('cloudComputer.keyboardTool'), 'keyboard')
  const clipboardToolBtn = toolButton('clipboard', t('cloudComputer.clipboardHeading'), 'clipboard')
  const sessionsToolBtn = toolButton('sessions', t('cloudComputer.sessionsHeading'), 'sessions')
  const sessionsBadge = createToolbarCountBadge(dom)
  sessionsToolBtn.append(sessionsBadge)
  const snapshotsToolBtn = toolButton('snapshots', t('cloudComputer.snapshotsHeading'), 'snapshots')
  const snapshotsBadge = createToolbarCountBadge(dom)
  snapshotsToolBtn.append(snapshotsBadge)

  const floatMinimizeBtn = iconButton(dom, 'pip', t('cloudComputer.floatMinimize'), () => {
    if (state.selectedComputerId === undefined) return
    const computer = state.computers.find((item) => item.id === state.selectedComputerId)
    const session = hooks.currentSession()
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
    ctx.requestClose()
  })
  floatMinimizeBtn.setAttribute('data-codingns-cc-pip-btn', '')

  toolbarRight.append(quickApps, divider, keyboardToolBtn, clipboardToolBtn, sessionsToolBtn, snapshotsToolBtn, floatMinimizeBtn)
  toolbar.append(toolbarLeft, toolbarRight)

  // ── 弹出面板 ──
  const popoverHost = h(dom, 'div', 'cc-popover-host')
  popoverHost.setAttribute('data-codingns-cc-popover-host', '')
  setDisplay(popoverHost, false)

  const createPopover = (name: ToolbarPopoverName): HTMLElement => {
    const panel = h(dom, 'div', 'cc-popover')
    panel.setAttribute('data-codingns-cc-popover', name)
    return panel
  }
  const smallInput = (placeholder: string, attribute: string, width: 'sm' | 'grow'): HTMLInputElement => {
    const input = h(dom, 'input', 'cc-input')
    input.type = 'text'
    input.placeholder = placeholder
    input.setAttribute(attribute, '')
    input.setAttribute('data-size', 'sm')
    input.setAttribute('data-width', width)
    return input
  }

  // 键盘与文字输入
  const keyboardPopover = createPopover('keyboard')
  const textInput = smallInput(t('cloudComputer.textInputPlaceholder'), 'data-codingns-cc-text-input', 'grow')
  const submitTextInput = (): void => {
    const value = textInput.value
    if (value === '' || sendTextBtn.disabled) return
    textInput.value = ''
    busy(sendTextBtn, () => hooks.sendDesktopSteps([{ action: 'type', text: value }]))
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
    busy(sendEnterBtn, () => hooks.sendDesktopSteps([{ action: 'key', key: 'Return' }]))
  })
  sendEnterBtn.setAttribute('data-codingns-cc-key-enter', '')
  const sendEscBtn = styledButton(dom, t('cloudComputer.sendEscape'), () => {
    busy(sendEscBtn, () => hooks.sendDesktopSteps([{ action: 'key', key: 'Escape' }]))
  })
  sendEscBtn.setAttribute('data-codingns-cc-key-esc', '')
  const keyboardRow = h(dom, 'div', 'cc-row')
  keyboardRow.setAttribute('data-wrap', '')
  keyboardRow.append(textInput, sendTextBtn, sendEnterBtn, sendEscBtn)
  keyboardPopover.append(h(dom, 'strong', 'cc-strong', t('cloudComputer.keyboardTool')), keyboardRow)

  // 剪贴板
  const clipboardPopover = createPopover('clipboard')
  clipboardPopover.setAttribute('data-codingns-cc-clipboard', '')
  const clipboardInput = smallInput(t('cloudComputer.clipboardPlaceholder'), 'data-codingns-cc-clipboard-input', 'grow')
  const clipboardReadBtn = styledButton(dom, t('cloudComputer.clipboardRead'), () => {
    busy(clipboardReadBtn, () => hooks.readClipboard())
  })
  clipboardReadBtn.setAttribute('data-codingns-cc-clipboard-read', '')
  const clipboardWriteBtn = styledButton(dom, t('cloudComputer.clipboardWrite'), () => {
    busy(clipboardWriteBtn, () => hooks.writeClipboard())
  }, { primary: true })
  clipboardWriteBtn.setAttribute('data-codingns-cc-clipboard-write', '')
  const clipboardRow = h(dom, 'div', 'cc-row')
  clipboardRow.setAttribute('data-wrap', '')
  clipboardRow.append(clipboardInput, clipboardReadBtn, clipboardWriteBtn)
  clipboardPopover.append(h(dom, 'strong', 'cc-strong', t('cloudComputer.clipboardHeading')), clipboardRow)

  // 桌面会话
  const sessionsPopover = createPopover('sessions')
  const newSessionInput = smallInput(t('cloudComputer.newSessionNamePlaceholder'), 'data-codingns-cc-new-session-name', 'sm')
  const newSessionBtn = styledButton(dom, t('cloudComputer.newSession'), () => {
    busy(newSessionBtn, () => hooks.createSession())
  })
  newSessionBtn.setAttribute('data-codingns-cc-create-session', '')
  const newSessionRow = h(dom, 'div', 'cc-row')
  newSessionRow.append(newSessionInput, newSessionBtn)
  const sessionsHead = h(dom, 'div', 'cc-popover-head')
  sessionsHead.append(h(dom, 'strong', 'cc-strong', t('cloudComputer.sessionsHeading')), newSessionRow)
  const sessionsList = h(dom, 'div', 'cc-list')
  sessionsList.setAttribute('data-codingns-cc-sessions', '')
  sessionsPopover.append(sessionsHead, sessionsList)

  // 快照
  const snapshotsPopover = createPopover('snapshots')
  const snapshotNameInput = smallInput(t('cloudComputer.snapshotNamePlaceholder'), 'data-codingns-cc-snapshot-name', 'sm')
  const createSnapshotBtn = styledButton(dom, t('cloudComputer.createSnapshot'), () => {
    busy(createSnapshotBtn, () => hooks.createSnapshot())
  })
  createSnapshotBtn.setAttribute('data-codingns-cc-create-snapshot', '')
  const newSnapshotRow = h(dom, 'div', 'cc-row')
  newSnapshotRow.append(snapshotNameInput, createSnapshotBtn)
  const snapshotsHead = h(dom, 'div', 'cc-popover-head')
  snapshotsHead.append(h(dom, 'strong', 'cc-strong', t('cloudComputer.snapshotsHeading')), newSnapshotRow)
  const snapshotStatusEl = h(dom, 'div', 'cc-hint')
  snapshotStatusEl.setAttribute('data-codingns-cc-snapshot-status', '')
  snapshotStatusEl.hidden = true
  const snapshotsList = h(dom, 'div', 'cc-list')
  snapshotsList.setAttribute('data-codingns-cc-snapshots', '')
  snapshotsPopover.append(snapshotsHead, snapshotStatusEl, snapshotsList)

  popoverHost.append(keyboardPopover, clipboardPopover, sessionsPopover, snapshotsPopover)
  toolbar.append(popoverHost)

  const popoverEntries: ReadonlyArray<{ readonly name: ToolbarPopoverName; readonly button: HTMLButtonElement; readonly panel: HTMLElement }> = [
    { name: 'keyboard', button: keyboardToolBtn, panel: keyboardPopover },
    { name: 'clipboard', button: clipboardToolBtn, panel: clipboardPopover },
    { name: 'sessions', button: sessionsToolBtn, panel: sessionsPopover },
    { name: 'snapshots', button: snapshotsToolBtn, panel: snapshotsPopover },
  ]

  const setActivePopover = (next: ToolbarPopoverName | null): void => {
    state.activePopover = next
    setDisplay(popoverHost, next !== null)
    for (const entry of popoverEntries) {
      const isActive = entry.name === next
      setDisplay(entry.panel, isActive)
      entry.button.setAttribute('aria-expanded', isActive ? 'true' : 'false')
    }
  }

  const setSnapshotStatus = (message: string): void => {
    state.snapshotStatus = message
    snapshotStatusEl.textContent = message
    snapshotStatusEl.hidden = message === ''
    if (message !== '') hooks.setNotice(message, 'info', { autoClear: true })
  }

  // ── 列表渲染 ──
  const renderSessions = (): void => {
    clearChildren(sessionsList)
    for (const session of state.sessions) {
      const active = session.id === state.selectedSessionId
      const row = h(dom, 'div', 'cc-list-row')
      row.setAttribute('data-codingns-cc-session', session.id)
      row.setAttribute('data-active', active ? 'true' : 'false')

      const usage = formatSessionUsage(session.lock, ctx.viewerId, t)
      const info = h(dom, 'div', 'cc-list-info')
      info.append(
        h(dom, 'strong', 'cc-list-title', `${session.name} (${t('cloudComputer.sessionResolution', { width: String(session.width), height: String(session.height) })})`),
        h(dom, 'span', 'cc-list-meta', usage.label),
      )

      const actions = h(dom, 'div', 'cc-row')
      const switchBtn = styledButton(dom, active ? '✓' : '→', () => {
        if (state.selectedSessionId === session.id) return
        state.selectedSessionId = session.id
        state.controlling = false
        hooks.stopHeartbeat()
        hooks.renderComputers()
        hooks.renderSessions()
        hooks.syncFrameStream()
        hooks.renderViewerStatus()
      })
      switchBtn.setAttribute('data-codingns-cc-session-select', session.id)
      actions.append(switchBtn)
      if (session.id !== CLOUD_COMPUTER_DEFAULT_SESSION_ID) {
        const closeBtn = styledButton(dom, t('cloudComputer.closeSession'), () => {
          void hooks.closeSession(session.id)
        })
        closeBtn.setAttribute('data-codingns-cc-close-session', session.id)
        actions.append(closeBtn)
      }
      row.append(info, actions)
      sessionsList.append(row)
    }
  }

  const renderSnapshots = (): void => {
    clearChildren(snapshotsList)
    if (state.snapshots.length === 0) {
      snapshotsList.append(h(dom, 'p', 'cc-hint', t('cloudComputer.emptySnapshots')))
      return
    }
    for (const snapshot of state.snapshots) {
      const row = h(dom, 'div', 'cc-list-row')
      row.setAttribute('data-codingns-cc-snapshot', snapshot.id)
      row.setAttribute('data-active', snapshot.isActive ? 'true' : 'false')
      const actions = h(dom, 'div', 'cc-row')
      const jumpBtn = styledButton(dom, t('cloudComputer.jumpSnapshot'), () => {
        void hooks.jumpSnapshot(snapshot)
      })
      jumpBtn.setAttribute('data-codingns-cc-jump-snapshot', snapshot.id)
      const deleteBtn = styledButton(dom, t('cloudComputer.deleteSnapshot'), () => {
        void hooks.deleteSnapshot(snapshot)
      })
      deleteBtn.setAttribute('data-codingns-cc-delete-snapshot', snapshot.id)
      actions.append(jumpBtn, deleteBtn)
      row.append(h(dom, 'span', 'cc-list-title', snapshot.name), actions)
      snapshotsList.append(row)
    }
  }

  Object.assign(hooks, { setActivePopover, setSnapshotStatus, renderSessions, renderSnapshots })

  return {
    toolbar, toolbarLeft, toolbarRight, quickApps, divider, statusMetaGroup, popoverHost,
    controlToggleBtn, lockStatusEl, streamModeBadge, resolutionBadge, retryMjpegBtn,
    zoomControls, zoomOutBtn, zoomResetBtn, zoomInBtn, appButtons,
    keyboardToolBtn, clipboardToolBtn, sessionsToolBtn, snapshotsToolBtn, sessionsBadge, snapshotsBadge,
    textInput, sendTextBtn, sendEnterBtn, sendEscBtn,
    clipboardInput, clipboardReadBtn, clipboardWriteBtn,
    newSessionInput, newSessionBtn, snapshotNameInput, createSnapshotBtn,
  }
}
