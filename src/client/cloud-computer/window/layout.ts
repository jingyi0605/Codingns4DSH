import { dshThemeColor } from '../../theme.js'
import { isCloudComputerMobileViewport } from '../../cloud-computer-sidebar-entry.js'
import { SIDEBAR_WIDTH_PX } from '../constants.js'
import type { WindowContext } from './context.js'
import type { HeaderParts } from './header.js'
import type { SidebarRefs } from './sidebar.js'
import type { ToolbarRefs } from './toolbar.js'
import type { ViewerRefs } from './viewer.js'

export interface LayoutParts {
  readonly root: HTMLElement
  readonly dialog: HTMLElement
  readonly layout: HTMLElement
  readonly main: HTMLElement
  readonly header: HeaderParts
  readonly sidebar: SidebarRefs
  readonly toolbar: ToolbarRefs
  readonly viewer: ViewerRefs
}

const sidebarWidth = `${SIDEBAR_WIDTH_PX}px`

/**
 * 桌面/手机两套布局的切换，以及侧栏折叠。
 *
 * 这里只写“随状态变化的几何尺寸”（栅格行列、宽高、排序、弹层位置）。
 * 外观（圆角、内边距、字号等）都在样式表里，用 `[data-mobile="true"]` 区分。
 */
export function createLayoutController(ctx: WindowContext, parts: LayoutParts): { applyResponsiveLayout(): void } {
  const { dom, t, overlay, state, hooks, view } = ctx
  const { root, dialog, layout, main, header, sidebar, toolbar, viewer } = parts
  const aside = sidebar.sidebar

  const renderSidebarVisibility = (): void => {
    const collapsed = state.sidebarCollapsed
    aside.hidden = collapsed
    aside.style.display = 'flex'
    aside.setAttribute('aria-hidden', collapsed ? 'true' : 'false')
    aside.setAttribute('data-collapsed', collapsed ? 'true' : 'false')
    ;(aside as HTMLElement & { inert?: boolean }).inert = collapsed
    const toggle = header.sidebarToggleBtn
    toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
    const label = collapsed ? t('cloudComputer.expandSidebar') : t('cloudComputer.collapseSidebar')
    toggle.setAttribute('aria-label', label)
    toggle.title = label

    const border = `1px solid ${dshThemeColor.border}`
    const noBorder = '0px solid transparent'
    if (view.isMobile) {
      layout.style.gridTemplateColumns = 'minmax(0, 1fr)'
      layout.style.gridTemplateRows = 'auto auto minmax(0, 1fr)'
      header.header.style.gridColumn = '1'
      header.header.style.gridRow = '1'
      aside.style.gridColumn = '1'
      aside.style.gridRow = '2'
      aside.style.width = '100%'
      aside.style.maxHeight = collapsed ? '0px' : '44vh'
      aside.style.padding = collapsed ? '0 8px' : '8px'
      aside.style.marginBottom = collapsed ? '0px' : '8px'
      aside.style.border = collapsed ? noBorder : border
      aside.style.borderRight = collapsed ? noBorder : border
      aside.style.opacity = collapsed ? '0' : '1'
      main.style.gridColumn = '1'
      main.style.gridRow = '3'
    } else {
      layout.style.gridTemplateColumns = collapsed ? `0px minmax(0, 1fr)` : `${sidebarWidth} minmax(0, 1fr)`
      layout.style.gridTemplateRows = 'auto minmax(0, 1fr)'
      aside.style.gridColumn = '1'
      aside.style.gridRow = '1 / -1'
      aside.style.width = collapsed ? '0px' : sidebarWidth
      aside.style.maxHeight = 'none'
      aside.style.padding = '0'
      aside.style.marginBottom = '0'
      aside.style.border = 'none'
      aside.style.borderRight = collapsed ? noBorder : border
      aside.style.borderRadius = '0'
      aside.style.opacity = collapsed ? '0' : '1'
      header.header.style.gridColumn = '2'
      header.header.style.gridRow = '1'
      main.style.gridColumn = '2'
      main.style.gridRow = '2'
    }
  }

  const applyResponsiveLayout = (): void => {
    const nextMobile = isCloudComputerMobileViewport(dom)
    const switchedToMobile = !view.isMobile && nextMobile
    view.isMobile = nextMobile
    const flag = nextMobile ? 'true' : 'false'
    overlay.setAttribute('data-mobile', flag)
    root.setAttribute('data-mobile', flag)

    // 手机上只看和操作已有的云电脑，不提供安装/配对入口。
    if (nextMobile && header.isAddMenuOpen()) header.closeAddMenu()
    header.addMenuWrap.hidden = nextMobile
    header.addMenuWrap.style.display = nextMobile ? 'none' : 'inline-flex'
    viewer.emptyStateActions.hidden = nextMobile
    viewer.emptyStateActions.style.display = nextMobile ? 'none' : 'flex'
    viewer.emptyStateText.textContent = nextMobile
      ? t('cloudComputer.mobileNoComputers')
      : t('cloudComputer.noComputerSelected')

    if (nextMobile) {
      Object.assign(dialog.style, { width: '100%', height: '100%', maxHeight: '100dvh', borderRadius: '0' })
      Object.assign(sidebar.sidebarInner.style, { width: '100%', minWidth: '0' })
      // 手机：画面在上，大按钮操作栏沉在底部，弹层向上展开。
      viewer.canvas.style.order = '1'
      toolbar.toolbar.style.order = '2'
      toolbar.toolbar.setAttribute('data-placement', 'bottom')
      Object.assign(toolbar.toolbarRight.style, {
        display: 'grid',
        gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
        gap: '8px',
        width: '100%',
      })
      Object.assign(toolbar.popoverHost.style, {
        top: 'auto',
        bottom: 'calc(100% + 8px)',
        left: '0',
        right: '0',
        width: '100%',
        maxHeight: '55vh',
      })
      if (switchedToMobile) state.sidebarCollapsed = true
    } else {
      Object.assign(dialog.style, {
        width: 'min(1260px, 100%)',
        height: 'min(860px, 92vh)',
        maxHeight: '94vh',
        borderRadius: '',
      })
      Object.assign(sidebar.sidebarInner.style, { width: sidebarWidth, minWidth: sidebarWidth })
      viewer.canvas.style.order = ''
      toolbar.toolbar.style.order = ''
      toolbar.toolbar.setAttribute('data-placement', 'top')
      Object.assign(toolbar.toolbarRight.style, {
        display: 'flex',
        gridTemplateColumns: '',
        gap: '4px',
        width: '',
      })
      Object.assign(toolbar.popoverHost.style, {
        top: 'calc(100% + 6px)',
        bottom: 'auto',
        left: 'auto',
        right: '0',
        width: 'min(420px, 100%)',
        maxHeight: '360px',
      })
    }
    hooks.applyCanvasZoom(false)
    renderSidebarVisibility()
  }

  layout.style.display = 'grid'
  Object.assign(hooks, { renderSidebarVisibility })
  return { applyResponsiveLayout }
}
