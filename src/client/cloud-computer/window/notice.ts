import { ERROR_TOAST_AUTO_CLEAR_MS, FEEDBACK_AUTO_CLEAR_MS } from '../constants.js'
import { h } from '../ui.js'
import type { NoticeTone, WindowContext } from './context.js'

/** 顶部居中的全局提示条：成功、失败和普通消息共用，点击即关闭。 */
export function createNotice(ctx: WindowContext): HTMLElement {
  const { dom } = ctx
  const banner = h(dom, 'div', 'cc-toast')
  banner.setAttribute('data-codingns-cc-notice', '')
  banner.setAttribute('role', 'status')
  banner.setAttribute('aria-live', 'polite')
  banner.hidden = true
  // 固定定位和显隐是状态相关的布局，留在内联样式；外观交给样式表。
  banner.style.position = 'fixed'
  banner.style.display = 'none'
  banner.addEventListener('click', () => ctx.hooks.setNotice(''))

  let autoClearTimer: ReturnType<typeof setTimeout> | undefined
  const clearTimer = (): void => {
    if (autoClearTimer !== undefined) {
      clearTimeout(autoClearTimer)
      autoClearTimer = undefined
    }
  }

  const setNotice = (message: string, tone: NoticeTone = 'info', options?: { readonly autoClear?: boolean }): void => {
    clearTimer()
    ctx.state.notice = message
    banner.textContent = message
    const visible = message !== ''
    banner.hidden = !visible
    banner.style.display = visible ? 'inline-flex' : 'none'
    banner.setAttribute('data-tone', tone)
    if (visible && (options?.autoClear ?? true)) {
      const delayMs = tone === 'error' ? ERROR_TOAST_AUTO_CLEAR_MS : FEEDBACK_AUTO_CLEAR_MS
      autoClearTimer = setTimeout(() => {
        autoClearTimer = undefined
        if (!ctx.state.disposed && ctx.state.notice === message) setNotice('')
      }, delayMs)
    }
  }

  Object.assign(ctx.hooks, { setNotice, clearNoticeTimer: clearTimer })
  return banner
}
