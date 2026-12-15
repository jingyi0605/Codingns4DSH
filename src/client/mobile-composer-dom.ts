const FIELD = '[data-question-key] textarea, [data-composer-input]'
const TRIGGER = '[data-composer-dock] button[aria-haspopup="dialog"]'
const DIALOG = 'body > [role="dialog"], body > [data-document-portal] > [role="dialog"]'
const LIFT = '--codingns-composer-lift'
const HEIGHT = '--codingns-composer-height'
const PANEL = 'data-codingns-dock-dialog'

/** The layout viewport may already have resized, or the keyboard may cover only its bottom. */
export function composerViewport(layoutHeight: number, viewport: Pick<VisualViewport, 'height' | 'offsetTop' | 'scale'> | null) {
  if (!viewport || Math.abs(viewport.scale - 1) > 0.01 || viewport.height <= 0) return { lift: 0, height: layoutHeight }
  const height = Math.min(viewport.height, layoutHeight)
  return { lift: Math.max(0, Math.round(layoutHeight - height - Math.max(0, viewport.offsetTop))), height }
}

/** Keep the native question editor and dock controls above an overlay keyboard.
 * DSH still owns all clicks, answer validation, popover content and dismissal. */
export function startMobileComposerDom(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.head || !window.matchMedia) return () => {}
  // WebKit may expose a coarse primary pointer with maxTouchPoints === 0.
  const touch = window.matchMedia('(pointer: coarse)')
  const viewport = window.visualViewport
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = 'codingns4dsh-touch-composer'
  style.textContent = MOBILE_COMPOSER_CSS
  document.head.appendChild(style)
  let frame = 0
  let seat: HTMLElement | null = null
  let trigger: HTMLElement | null = null
  let panel: HTMLElement | null = null

  const clearSeat = (): void => {
    seat?.style.removeProperty(LIFT)
    seat?.style.removeProperty(HEIGHT)
    seat = null
  }
  const clearPanel = (): void => {
    panel?.removeAttribute(PANEL)
    panel?.style.removeProperty('--codingns-dock-bottom')
    panel?.style.removeProperty('--codingns-dock-max-height')
    panel = null
  }
  const update = (): void => {
    frame = 0
    if (!touch.matches) {
      clearSeat()
      clearPanel()
      trigger = null
      return
    }
    const { lift, height } = composerViewport(window.innerHeight, viewport)
    const input = document.activeElement
    const next = input?.matches(FIELD) ? input.closest<HTMLElement>('[data-composer-seat]') : null
    if (seat && (seat !== next || !lift)) clearSeat()
    if (next && lift) {
      seat = next
      seat.style.setProperty(LIFT, lift + 'px')
      seat.style.setProperty(HEIGHT, height + 'px')
    }
    // Only scroll the question list, never the transcript or the document.
    const list = input?.closest<HTMLElement>('[data-question-scroll]')
    if (list && input?.matches('textarea')) list.scrollTop = list.scrollHeight

    if (!trigger?.isConnected || trigger.getAttribute('aria-expanded') !== 'true') {
      clearPanel()
      trigger = null
      return
    }
    // Native stats and context panels are body portals. Match their own detail
    // markers or accessible title even when the browser drops position-anchor.
    const stat = trigger.closest('[data-composer-stat]')?.getAttribute('data-composer-stat')
    const label = trigger.getAttribute('aria-label') ?? ''
    const anchor = trigger.parentElement?.style.getPropertyValue('anchor-name')
    const dialog = Array.from(document.querySelectorAll<HTMLElement>(DIALOG)).find(el => {
      if (anchor && el.style.getPropertyValue('position-anchor') === anchor) return true
      if (stat === 'activity') return el.querySelector('[data-session-stats-details]')
      if (stat === 'usage') return el.querySelector('[data-session-stats-usage]')
      const title = el.getAttribute('aria-label')
      return title && label.startsWith(title) && trigger?.querySelector('svg circle')
    })
    if (panel && dialog !== panel) clearPanel()
    if (!dialog) return
    panel = dialog
    const bottom = Math.max(lift + 12, window.innerHeight - trigger.getBoundingClientRect().top + 8)
    panel.setAttribute(PANEL, '')
    panel.style.setProperty('--codingns-dock-bottom', bottom + 'px')
    panel.style.setProperty('--codingns-dock-max-height', Math.max(0, height + lift - bottom - 12) + 'px')
  }
  const schedule = (): void => {
    if (!frame && (touch.matches || seat || panel)) frame = window.requestAnimationFrame(update)
  }
  // Wrapping and pasted lines grow the textarea via its hidden mirror. Observe
  // just the active answer, without measuring the page on every keystroke.
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
  const onFocus = (event: FocusEvent): void => {
    if (!(event.target instanceof Element) || !event.target.matches(FIELD)) return
    resize?.disconnect()
    if (touch.matches && event.type === 'focusin' && event.target.matches('textarea')) resize?.observe(event.target)
    schedule()
  }
  const onClick = (event: MouseEvent): void => {
    if (!touch.matches && !trigger) return
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>(TRIGGER) : null
    if (!button && !trigger) return
    if (button) trigger = button
    schedule()
  }
  document.addEventListener('focusin', onFocus)
  document.addEventListener('focusout', onFocus)
  document.addEventListener('click', onClick, true)
  window.addEventListener('resize', schedule)
  viewport?.addEventListener('resize', schedule)
  viewport?.addEventListener('scroll', schedule)
  return () => {
    window.cancelAnimationFrame(frame)
    resize?.disconnect()
    document.removeEventListener('focusin', onFocus)
    document.removeEventListener('focusout', onFocus)
    document.removeEventListener('click', onClick, true)
    window.removeEventListener('resize', schedule)
    viewport?.removeEventListener('resize', schedule)
    viewport?.removeEventListener('scroll', schedule)
    clearSeat()
    clearPanel()
    style.remove()
  }
}

const MOBILE_COMPOSER_CSS = `
@media (pointer: coarse) {
  [data-composer-seat][style*="--codingns-composer-lift"] { bottom:var(--codingns-composer-lift)!important }
  [data-question-key] { padding-bottom:max(10px,env(safe-area-inset-bottom,0px))!important }
  [data-question-key] > section { max-height:min(max(60vh,320px),520px,calc(var(--codingns-composer-height,100vh) - 96px))!important }
  /* The hidden mirror must wrap at exactly the same width as the answer. */
  [data-question-scroll] textarea, [data-question-scroll] [aria-hidden="true"]:has(+textarea) { font-size:16px!important }
  [data-question-scroll] [aria-hidden="true"]:has(+textarea) {
    max-height:clamp(48px,calc(var(--codingns-composer-height,100vh) - 240px),144px)!important
  }
  /* Give the pencil/checkbox and padding to the real textarea. Its mirror
     keeps the same inset, so no synthetic click or programmatic focus is needed. */
  [data-question-scroll] div:has(> span[aria-hidden="true"] + div > textarea) {
    position:relative; padding:0
  }
  [data-question-scroll] span[aria-hidden="true"]:has(+ div > textarea) {
    position:absolute; inset-inline-start:6px; top:8px; pointer-events:none
  }
  [data-question-scroll] span[aria-hidden="true"] + div:has(> textarea) > * {
    padding:8px 6px; padding-inline-start:34px
  }
  [data-composer-dock] { gap:4px!important; padding-bottom:env(safe-area-inset-bottom,0px) }
  [data-composer-dock] button[aria-haspopup="dialog"], [data-composer-dock] .codingns4dsh-subscription-trigger {
    min-height:40px; touch-action:manipulation
  }
  [data-question-key] button { touch-action:manipulation }
  [data-codingns-dock-dialog] {
    position:fixed!important; position-anchor:none!important; position-try-fallbacks:none!important;
    inset:auto 12px var(--codingns-dock-bottom)!important; margin:0 auto!important;
    max-height:var(--codingns-dock-max-height)!important; overflow-y:auto;
    background:var(--dsw-alias-bg-layer-3,Canvas)!important;
    backdrop-filter:none!important; -webkit-backdrop-filter:none!important;
  }
}`
