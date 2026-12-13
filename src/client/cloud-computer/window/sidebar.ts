import {
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  type CloudComputerClientRecord,
  type DesktopSessionInfo,
} from '../../../shared/contracts/cloud-computer.js'
import { createCloudComputerMonitorSvg } from '../../cloud-computer-sidebar-entry.js'
import { SIDEBAR_WIDTH_PX } from '../constants.js'
import { createToolbarIconSvg } from '../icons.js'
import { clearChildren, computerStatusText, formatSessionUsage, h } from '../ui.js'
import type { WindowContext } from './context.js'
import type { ComputerActions } from './computer-actions.js'

export interface SidebarRefs {
  readonly sidebar: HTMLElement
  readonly sidebarInner: HTMLElement
  readonly computersHeader: HTMLElement
  readonly computersList: HTMLElement
}

/** 左侧栏：云电脑列表，每台下面是可折叠的桌面会话树。 */
export function createSidebar(ctx: WindowContext, actions: ComputerActions): SidebarRefs {
  const { dom, t, state, hooks } = ctx

  const sidebar = h(dom, 'aside', 'cc-sidebar')
  sidebar.setAttribute('data-codingns-cc-sidebar', '')
  sidebar.setAttribute('data-collapsed', 'false')
  const sidebarInner = h(dom, 'div', 'cc-sidebar-inner')
  sidebarInner.setAttribute('data-codingns-cc-sidebar-inner', '')

  const computersHeader = h(dom, 'div', 'cc-sidebar-head')
  const heading = h(dom, 'strong', 'cc-sidebar-heading', t('cloudComputer.computersHeading'))
  heading.title = t('cloudComputer.computersHint')
  computersHeader.append(heading)

  const computersList = h(dom, 'div', 'cc-computers')
  computersList.setAttribute('data-codingns-cc-computers', '')
  sidebarInner.append(computersHeader, computersList)
  sidebar.append(sidebarInner)

  /** 手机上选完云电脑/会话后自动收起侧栏，把空间让给画面。 */
  const collapseOnMobile = (): void => {
    if (!ctx.view.isMobile) return
    state.sidebarCollapsed = true
    hooks.renderSidebarVisibility()
  }

  const selectComputer = (record: CloudComputerClientRecord): void => {
    state.expandedComputers.add(record.id)
    if (state.selectedComputerId === record.id) {
      if (ctx.view.isMobile) collapseOnMobile()
      else renderComputers()
      return
    }
    state.selectedComputerId = record.id
    state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
    state.controlling = false
    hooks.setActivePopover(null)
    hooks.stopHeartbeat()
    collapseOnMobile()
    renderComputers()
    hooks.syncFrameStream()
    hooks.renderViewerStatus()
    void hooks.refreshSelectedComputerDetails()
  }

  const selectSession = (record: CloudComputerClientRecord, session: DesktopSessionInfo): void => {
    const computerChanged = state.selectedComputerId !== record.id
    const sessionChanged = state.selectedSessionId !== session.id
    collapseOnMobile()
    if (!computerChanged && !sessionChanged) return
    state.selectedComputerId = record.id
    state.selectedSessionId = session.id
    state.controlling = false
    hooks.stopHeartbeat()
    if (computerChanged) state.sessions = state.sessionsByComputer.get(record.id) ?? []
    renderComputers()
    hooks.renderSessions()
    hooks.syncFrameStream()
    hooks.renderViewerStatus()
    if (computerChanged) void hooks.refreshSelectedComputerDetails()
  }

  const createTreeToggle = (record: CloudComputerClientRecord, expanded: boolean): HTMLButtonElement => {
    const button = h(dom, 'button', 'cc-tree-toggle')
    button.type = 'button'
    button.setAttribute('data-codingns-cc-tree-toggle', record.id)
    button.setAttribute('aria-expanded', expanded ? 'true' : 'false')
    button.setAttribute('aria-label', t('cloudComputer.toggleSessionsTree'))
    button.title = t('cloudComputer.toggleSessionsTree')
    button.append(createToolbarIconSvg(dom, expanded ? 'chevronDown' : 'chevronRight', 13))
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      if (state.expandedComputers.has(record.id)) {
        state.expandedComputers.delete(record.id)
      } else {
        state.expandedComputers.add(record.id)
        if (!state.sessionsByComputer.has(record.id)) {
          void hooks.refreshComputerSessions(record.id).then(() => renderComputers())
        }
      }
      renderComputers()
    })
    return button
  }

  const createComputerCard = (record: CloudComputerClientRecord, selected: boolean, expanded: boolean): HTMLElement => {
    const card = h(dom, 'article', 'cc-card')
    card.setAttribute('data-codingns-cc-card', record.id)
    card.setAttribute('data-selected', selected ? 'true' : 'false')

    const top = h(dom, 'div', 'cc-card-top')
    const icon = h(dom, 'span', 'cc-card-icon')
    icon.append(createCloudComputerMonitorSvg(dom, 14))
    const selectBtn = h(dom, 'button', 'cc-computer-name', record.displayName)
    selectBtn.type = 'button'
    selectBtn.setAttribute('data-codingns-cc-select', record.id)
    selectBtn.title = record.displayName
    selectBtn.addEventListener('click', () => selectComputer(record))
    top.append(createTreeToggle(record, expanded), icon, selectBtn)

    if (record.localDocker) {
      const badge = h(dom, 'span', 'cc-tag', t('cloudComputer.localBadge'))
      badge.setAttribute('data-codingns-cc-local-badge', '')
      badge.title = record.localDocker.containerName
      top.append(badge)
    }
    if (record.isDefault) {
      const badge = h(dom, 'span', 'cc-tag', t('cloudComputer.defaultBadge'))
      badge.setAttribute('data-codingns-cc-default-badge', '')
      badge.setAttribute('data-tone', 'solid')
      top.append(badge)
    }

    const versionInfo = state.versionByComputer.get(record.id)
    const displayVersion = record.daemonVersion ?? versionInfo?.currentVersion ?? null
    const metaParts = [`${record.host}:${record.port}`]
    if (record.status !== 'ready') metaParts.push(computerStatusText(record.status, t))
    if (displayVersion) metaParts.push(`v${displayVersion}`)
    const meta = h(dom, 'div', 'cc-card-line', metaParts.join(' · '))
    meta.setAttribute('data-codingns-cc-card-meta', record.id)
    meta.title = `${record.scheme}://${record.host}:${record.port}${displayVersion ? ` (v${displayVersion})` : ''}`
    card.append(top, meta)

    if (versionInfo?.updateAvailable === true) {
      const row = h(dom, 'div', 'cc-card-line')
      const badge = h(dom, 'button', 'cc-tag', t('cloudComputer.versionUpdateBadge', { version: versionInfo.latestVersion }))
      badge.type = 'button'
      badge.setAttribute('data-tone', 'accent')
      badge.setAttribute('data-codingns-cc-update-badge', record.id)
      badge.addEventListener('click', () => actions.openUpgradeDialog(record))
      row.append(badge)
      card.append(row)
    }
    if (record.lastErrorCode) {
      const error = h(dom, 'div', 'cc-card-line', t('cloudComputer.lastError', { message: record.lastErrorCode }))
      error.setAttribute('data-tone', 'error')
      card.append(error)
    }

    const buttons = h(dom, 'div', 'cc-card-actions')
    buttons.append(...actions.createActionButtons(record, selected))
    card.append(buttons)
    return card
  }

  /** 会话树：每个会话前有 L / T 形连接线，当前会话高亮。 */
  const createSessionTree = (record: CloudComputerClientRecord, selected: boolean, expanded: boolean): HTMLElement => {
    const tree = h(dom, 'div', 'cc-branches')
    tree.setAttribute('data-codingns-cc-computer-sessions', record.id)
    tree.hidden = !expanded
    tree.style.display = expanded ? 'flex' : 'none'

    const sessions = state.sessionsByComputer.get(record.id) ?? (selected ? state.sessions : [])
    if (sessions.length === 0) {
      tree.append(h(dom, 'span', 'cc-empty-branch', t('cloudComputer.emptySessions')))
      return tree
    }
    sessions.forEach((session, index) => {
      const isCurrent = selected && session.id === state.selectedSessionId
      const usage = formatSessionUsage(session.lock, ctx.viewerId, t)

      const branch = h(dom, 'div', 'cc-branch')
      if (index === sessions.length - 1) branch.setAttribute('data-last', 'true')
      const vLine = h(dom, 'span', 'cc-branch-v')
      vLine.setAttribute('aria-hidden', 'true')
      const hLine = h(dom, 'span', 'cc-branch-h')
      hLine.setAttribute('aria-hidden', 'true')

      const item = h(dom, 'div', 'cc-session')
      item.setAttribute('data-codingns-cc-tree-session', `${record.id}:${session.id}`)
      item.setAttribute('data-active', isCurrent ? 'true' : 'false')
      item.addEventListener('click', () => selectSession(record, session))

      const itemTop = h(dom, 'div', 'cc-session-top')
      const sessionIcon = h(dom, 'span', 'cc-session-icon')
      sessionIcon.append(createToolbarIconSvg(dom, 'sessions', 12))
      const name = h(dom, 'span', 'cc-session-name', session.name)
      name.title = `${session.name} (${session.width}x${session.height})`
      itemTop.append(sessionIcon, name)

      if (session.id !== CLOUD_COMPUTER_DEFAULT_SESSION_ID) {
        const closeBtn = h(dom, 'button', 'cc-session-close')
        closeBtn.type = 'button'
        closeBtn.setAttribute('data-codingns-cc-tree-close-session', `${record.id}:${session.id}`)
        closeBtn.setAttribute('aria-label', t('cloudComputer.closeSession'))
        closeBtn.title = t('cloudComputer.closeSession')
        closeBtn.append(createToolbarIconSvg(dom, 'close', 11))
        closeBtn.addEventListener('click', (event) => {
          event.stopPropagation()
          void hooks.closeSession(session.id, record.id)
        })
        itemTop.append(closeBtn)
      }

      const usageRow = h(dom, 'div', 'cc-usage')
      const dot = h(dom, 'span', 'cc-usage-dot')
      dot.setAttribute('data-usage-kind', usage.kind)
      const usageText = h(dom, 'span', 'cc-usage-text', usage.label)
      usageText.setAttribute('data-codingns-cc-session-usage', '')
      usageText.setAttribute('data-usage-kind', usage.kind)
      usageText.title = usage.label
      usageRow.append(dot, usageText)

      item.append(itemTop, usageRow)
      branch.append(vLine, hLine, item)
      tree.append(branch)
    })
    return tree
  }

  function renderComputers(): void {
    clearChildren(computersList)
    if (state.computers.length === 0) {
      computersList.append(h(dom, 'p', 'cc-hint', t('cloudComputer.emptyComputers')))
      return
    }
    for (const record of state.computers) {
      const selected = record.id === state.selectedComputerId
      const expanded = state.expandedComputers.has(record.id)
      const group = h(dom, 'div', 'cc-group')
      group.setAttribute('data-codingns-cc-tree-group', record.id)
      group.setAttribute('data-selected', selected ? 'true' : 'false')
      group.append(createComputerCard(record, selected, expanded), createSessionTree(record, selected, expanded))
      computersList.append(group)
    }
  }

  hooks.renderComputers = renderComputers
  // 侧栏宽度只在桌面端固定；窗口缩放时由 layout 模块覆盖内联尺寸。
  sidebar.style.width = `${SIDEBAR_WIDTH_PX}px`
  sidebarInner.style.width = `${SIDEBAR_WIDTH_PX}px`
  sidebarInner.style.minWidth = `${SIDEBAR_WIDTH_PX}px`
  return { sidebar, sidebarInner, computersHeader, computersList }
}
