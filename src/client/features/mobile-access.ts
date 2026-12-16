import { normalizeMobileAccessSettings } from '../../shared/contracts/config.js'
import { debugWarn } from '../../shared/debug.js'
import { isMobileTouchViewport, startMobileSidebarGestures, type MobileSidebarGestureController } from '../mobile-sidebar-gestures.js'
import { startMobileSidebarBack } from '../mobile-sidebar-back.js'
import { startMobilePhotos } from '../mobile-photos.js'
import { startMobileSidebarSort } from '../mobile-sidebar-sort.js'
import { notifyMobileRightbarManualOpen, notifyMobileRightbarManualClose } from '../mobile-rightbar-visibility.js'
import { MobileAccessPanel } from './mobile-access-panel.js'
import type { CodingNsClientFeatureModule } from './types.js'
import { resolveCodingNsTranslator } from '../locale.js'

/** descriptor 的 label/description 只是词典缺失时的兜底，取内置中文词典。 */
const fallbackT = resolveCodingNsTranslator()

/**
 * 移动端访问增强。
 *
 * 侧栏开合交给 DSH 原生布局服务。触屏排序与图片入口分别复用原生拖放和文件命令，
 * 独立于横滑开关，随本模块停用或热重载清理。
 */
export const mobileAccessFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'mobileAccess',
    version: '0.2.0',
    enabledByDefault: true,
    dependencies: [],
    runtime: 'client',
    requires: [{ capability: 'layout.columns', required: false, fallback: 'disable' }],
    ui: {
      label: fallbackT('feature.mobileAccess.label'),
      description: fallbackT('feature.mobileAccess.description'),
      labelKey: 'feature.mobileAccess.label',
      descriptionKey: 'feature.mobileAccess.description',
      order: 36,
      defaultOpen: false,
    },
  },
  start(context) {
    const { layout, sidebarRight } = context.services
    context.resources.add(startMobilePhotos(() => {
      const { locale } = context.services
      const t = resolveCodingNsTranslator(locale)
      return /^zh-(Hant|TW|HK|MO)\b/iu.test(locale?.getSnapshot().active ?? '')
        ? t('mobile.imageTraditional') : t('mobile.image')
    }))
    context.resources.add(startMobileSidebarSort())
    const remoteBack = layout !== undefined && typeof document !== 'undefined'
      && document.documentElement.dataset.dshRemoteMobile === '1'
    const closeRight = () => {
      if (sidebarRight?.isExpanded() !== true) return false
      notifyMobileRightbarManualClose(document)
      sidebarRight.toggleExpanded()
      return true
    }
    if (remoteBack) {
      context.resources.add(startMobileSidebarBack({
        isMobile: () => isMobileTouchViewport(window),
        readLeftCollapsed: readNativeLeftCollapsed,
        openLeft: () => layout.toggleSidebar(),
        closeRight,
      }))
    }
    // 横滑属于移动端访问基础能力，不能依赖“工作区会话增强”模块是否开启。
    // 手势控制器自身会按窄屏与触摸能力门禁，桌面端不会注册监听；布局状态始终由 DSH
    // 原生服务与原生 DOM 提供，插件只读取它来判断当前左栏状态。
    const gestures: MobileSidebarGestureController = startMobileSidebarGestures({
      ports: { layout, sidebarRight },
      rightbarHistory: !remoteBack,
      onRightbarOpen: () => notifyMobileRightbarManualOpen(typeof document === 'undefined' ? undefined : document),
      onRightbarClose: () => notifyMobileRightbarManualClose(typeof document === 'undefined' ? undefined : document),
      readLeftCollapsed: readNativeLeftCollapsed,
      settings: () => normalizeMobileAccessSettings(
        context.services.settings.getSnapshot().value?.mobileAccess,
        context.services.settings.getSnapshot().value?.workspaceSessionEnhancement,
      ),
      onDiagnostic: (code) => debugWarn('codingns4dsh: 侧栏手势不可用', { code }),
    })
    context.resources.add(context.services.settings.subscribe(() => {
      gestures.refresh()
    }))
    context.resources.add(() => {
      gestures.dispose()
    })
  },
  settingsPanel: MobileAccessPanel,
}

/** Read the host frame's native collapsed state without adding a plugin marker or style. */
function readNativeLeftCollapsed(): boolean | undefined {
  if (typeof document === 'undefined') return undefined
  const overlay = document.querySelector<HTMLElement>('[data-shell-overlay]')
  let current: HTMLElement | null = overlay
  for (let depth = 0; depth < 8 && current !== null; depth += 1, current = current.parentElement) {
    if (current.style.gridTemplateColumns !== '') return current.hasAttribute('data-sidebar-collapsed')
  }
  return undefined
}
