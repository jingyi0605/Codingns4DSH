import { h, iconButton, setDisplay } from '../ui.js'
import { createToolbarIconSvg, type CloudComputerIconName } from '../icons.js'
import { runWithButtonBusy, type WindowContext } from './context.js'

export interface HeaderParts {
  readonly header: HTMLElement
  readonly sidebarToggleBtn: HTMLButtonElement
  readonly refreshBtn: HTMLButtonElement
  readonly addMenuWrap: HTMLElement
  isAddMenuOpen(): boolean
  closeAddMenu(): void
  dispose(): void
}

/** 窗口标题栏：侧栏开关、标题、刷新、“添加云电脑”下拉菜单和关闭按钮。 */
export function createHeader(ctx: WindowContext): HeaderParts {
  const { dom, t, overlay, state, hooks } = ctx
  const header = h(dom, 'header', 'cc-header')
  header.setAttribute('data-codingns-cc-header', '')
  const headerLeft = h(dom, 'div', 'cc-header-left')
  const headerActions = h(dom, 'div', 'cc-header-actions')

  const sidebarToggleBtn = iconButton(dom, 'panelLeft', t('cloudComputer.collapseSidebar'), () => {
    state.sidebarCollapsed = !state.sidebarCollapsed
    hooks.renderSidebarVisibility()
  })
  sidebarToggleBtn.setAttribute('data-codingns-cc-sidebar-toggle', '')
  sidebarToggleBtn.setAttribute('aria-expanded', 'true')
  headerLeft.append(sidebarToggleBtn, h(dom, 'strong', 'cc-title', t('cloudComputer.panelTitle')))

  const refreshBtn = iconButton(dom, 'refresh', t('cloudComputer.refresh'), () => {
    void runWithButtonBusy(ctx, refreshBtn, async () => {
      await hooks.refreshAll()
      if (!state.disposed && state.selectedComputerId !== undefined) {
        hooks.restartMjpegStream()
      }
    })
  })
  refreshBtn.setAttribute('data-codingns-cc-refresh-btn', '')

  // “+”下拉：本机一键安装 / 手动配对
  let addMenuOpen = false
  const addMenuWrap = h(dom, 'div', 'cc-add-wrap')
  addMenuWrap.setAttribute('data-codingns-cc-add-menu-wrap', '')

  const addMenu = h(dom, 'div', 'cc-add-menu')
  addMenu.setAttribute('data-codingns-cc-add-menu', '')
  addMenu.setAttribute('role', 'menu')
  setDisplay(addMenu, false)

  const addMenuBtn = iconButton(dom, 'plus', t('cloudComputer.addMenuLabel'), () => {
    if (!addMenuOpen) hooks.setActivePopover(null)
    setAddMenuOpen(!addMenuOpen)
  }, { primary: true })
  addMenuBtn.setAttribute('data-codingns-cc-add-menu-btn', '')
  addMenuBtn.setAttribute('aria-haspopup', 'menu')
  addMenuBtn.setAttribute('aria-expanded', 'false')

  function setAddMenuOpen(open: boolean): void {
    addMenuOpen = open
    addMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
    setDisplay(addMenu, open)
  }

  const createMenuItem = (icon: CloudComputerIconName, label: string, hint: string, attribute: string, onSelect: () => void): HTMLButtonElement => {
    const item = h(dom, 'button', 'cc-menu-item')
    item.type = 'button'
    item.setAttribute('role', 'menuitem')
    item.setAttribute('data-codingns-cc-menu-item', '')
    item.setAttribute(attribute, '')
    const iconWrap = h(dom, 'span', 'cc-menu-item-icon')
    iconWrap.append(createToolbarIconSvg(dom, icon, 14))
    const text = h(dom, 'span', 'cc-menu-item-text')
    text.append(h(dom, 'span', 'cc-menu-item-title', label), h(dom, 'span', 'cc-menu-item-hint', hint))
    item.append(iconWrap, text)
    item.addEventListener('click', (event) => {
      event.stopPropagation()
      setAddMenuOpen(false)
      onSelect()
    })
    return item
  }
  addMenu.append(
    createMenuItem('download', t('cloudComputer.addMenuLocal'), t('cloudComputer.addMenuLocalHint'), 'data-codingns-cc-install-btn', () => hooks.openInstallDialog()),
    createMenuItem('link', t('cloudComputer.addMenuManual'), t('cloudComputer.addMenuManualHint'), 'data-codingns-cc-pair-btn', () => hooks.openPairDialog()),
  )
  addMenuWrap.append(addMenuBtn, addMenu)

  const closeBtn = iconButton(dom, 'close', t('cloudComputer.closePanel'), () => ctx.requestClose())
  closeBtn.setAttribute('data-codingns-cc-close-btn', '')
  closeBtn.title = t('cloudComputer.close')

  headerActions.append(refreshBtn, addMenuWrap, closeBtn)
  header.append(headerLeft, headerActions)

  // 点击窗口其他位置时收起下拉菜单。
  const onOverlayClick = (event: Event): void => {
    if (!addMenuOpen) return
    const target = event.target as Node | null
    if (target !== null && typeof addMenuWrap.contains === 'function' && addMenuWrap.contains(target)) return
    setAddMenuOpen(false)
  }
  overlay.addEventListener('click', onOverlayClick)

  return {
    header,
    sidebarToggleBtn,
    refreshBtn,
    addMenuWrap,
    isAddMenuOpen: () => addMenuOpen,
    closeAddMenu: () => setAddMenuOpen(false),
    dispose() {
      overlay.removeEventListener('click', onOverlayClick)
      sidebarToggleBtn.remove()
      refreshBtn.remove()
      addMenuWrap.remove()
    },
  }
}
