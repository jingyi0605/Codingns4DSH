/** 移动端右栏显示权只属于用户，标签恢复与会话持久化不能自行展开面板。 */
export const MOBILE_RIGHTBAR_MANUAL_OPEN_EVENT = 'codingns4dsh-mobile-rightbar-manual-open'
export const MOBILE_RIGHTBAR_MANUAL_CLOSE_EVENT = 'codingns4dsh-mobile-rightbar-manual-close'
const MOBILE_RIGHTBAR_FILE_OPEN_EVENT = 'codingns4dsh-mobile-rightbar-file-open'
export const MOBILE_RIGHTBAR_VISIBILITY_ATTRIBUTE = 'data-codingns-mobile-rightbar'
const STYLE_ID = 'codingns4dsh-mobile-rightbar-visibility'
/** 手动呼出后等待宿主提交展开状态的兜底窗口；正常展开由观察器立刻确认，超时仅用于回收被拦截的未兑现许可。 */
const PENDING_OPEN_TIMEOUT_MS = 400

export interface MobileRightbarServiceLike {
  isExpanded(): boolean
  toggleExpanded(): void
  readonly mounted?: {
    readonly getSnapshot?: () => unknown
    readonly subscribe: (listener: () => void) => () => void
  }
}

export interface MobileRightbarVisibilityController {
  /** 会话发生变化时撤销上一次手动呼出的许可。 */
  reset(): void
  dispose(): void
}

/** 手势确认右栏呼出后、修改宿主状态前通知显示控制器。 */
export function notifyMobileRightbarManualOpen(documentLike: { dispatchEvent?(event: Event): boolean } | undefined): void {
  documentLike?.dispatchEvent?.(new Event(MOBILE_RIGHTBAR_MANUAL_OPEN_EVENT))
}

/** 手势或返回操作关闭前撤销许可，不能等待 DOM 合并提交后才发现关闭。 */
export function notifyMobileRightbarManualClose(documentLike: { dispatchEvent?(event: Event): boolean } | undefined): void {
  documentLike?.dispatchEvent?.(new Event(MOBILE_RIGHTBAR_MANUAL_CLOSE_EVENT))
}

/** 用户在当前会话点击资源时，在原生停靠操作之前通知显示控制器。 */
export function notifyMobileRightbarResourceOpen(documentLike: Document | undefined, sessionId: string): void {
  documentLike?.dispatchEvent(new CustomEvent(MOBILE_RIGHTBAR_FILE_OPEN_EVENT, { detail: sessionId }))
}
export const notifyMobileRightbarFileOpen = notifyMobileRightbarResourceOpen

/** 由会话交互控制器按移动触摸视口启停，不轮询、不接管宿主标签和持久化数据。 */
export function startMobileRightbarVisibility(options: {
  readonly sidebarRight: MobileRightbarServiceLike
  readonly document?: Document | undefined
  readonly MutationObserver?: typeof MutationObserver | undefined
}): MobileRightbarVisibilityController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const Observer = options.MutationObserver ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  const sidebarRight = options.sidebarRight
  let disposed = false
  let requested = false
  let opened = false
  let collapsing = false
  let pendingOpenTimer: ReturnType<typeof setTimeout> | undefined
  let activation: Event | undefined
  const readSession = (): unknown => sidebarRight.mounted?.getSnapshot !== undefined
    ? sidebarRight.mounted.getSnapshot()
    : dom?.querySelector('[data-sidebar-right-session]:not([data-sidebar-right-panel]):not([hidden])')?.getAttribute('data-sidebar-right-session')
  let session = readSession()

  const clearPendingOpenCheck = (): void => {
    if (pendingOpenTimer === undefined) return
    clearTimeout(pendingOpenTimer)
    pendingOpenTimer = undefined
  }

  const readExpanded = (): boolean => {
    try {
      return sidebarRight.isExpanded()
    } catch {
      return false
    }
  }

  // 在宿主首次绘制前挡住自动恢复的面板，防止异步收起前闪现全屏右栏。
  // 必须使用 display，而非 visibility：宿主的停靠子节点会显式设置
  // visibility: visible，覆盖祖先继承的隐藏值。标签仍由 React 保持挂载。
  const style = dom?.createElement?.('style')
  if (style !== undefined) {
    style.id = STYLE_ID
    style.textContent = `html[${MOBILE_RIGHTBAR_VISIBILITY_ATTRIBUTE}="blocked"] [data-sidebar-right-panel] { display: none !important; }`
    dom?.head?.appendChild(style)
  }

  const setVisibility = (): void => {
    dom?.documentElement?.setAttribute(MOBILE_RIGHTBAR_VISIBILITY_ATTRIBUTE, requested ? 'allowed' : 'blocked')
  }

  const block = (): void => {
    clearPendingOpenCheck()
    requested = false
    opened = false
    setVisibility()
  }

  const reconcile = (records: readonly MutationRecord[] = []): void => {
    if (disposed || collapsing) return
    try {
      const current = readSession()
      if (current !== session) {
        session = current
        block()
      }
      // 关闭和后台恢复可能合并为一次 React/观察器提交，最终状态仍是展开。
      // 从属性变更记录识别中间的关闭，避免旧许可被下一次恢复复用。
      if (requested && rightbarWasClosed(records, session)) block()
      const expanded = readExpanded()
      if (requested) {
        if (expanded || rightbarWasOpened(records, session) || hasOpenRightbarPanel(dom, session)) {
          opened = true
          clearPendingOpenCheck()
        }
        // 呼出尚未提交时保留许可；手动关闭后撤销，后续后台恢复不能再次打开。
        else if (opened) reset()
        return
      }
      if (!expanded) return
      collapsing = true
      sidebarRight.toggleExpanded()
    } catch {
      // 会话 Store 尚未被宿主接管时，保持视觉关闭，等待下一次挂载或 DOM 提交。
    } finally {
      collapsing = false
    }
  }

  const reset = (): void => {
    if (disposed) return
    session = readSession()
    block()
    reconcile()
  }

  const allowOpen = (): void => {
    if (disposed) return
    clearPendingOpenCheck()
    // 新的用户动作取代之前的许可；未派发的旧关闭记录不能否决本次呼出。
    observer?.takeRecords()
    session = readSession()
    requested = true
    opened = readExpanded() || hasOpenRightbarPanel(dom, session)
    setVisibility()
    if (opened) return
    // 捕获阶段监听结束时的微任务早于冒泡阶段的 React 点击与 DOM 提交；
    // 正常展开由 MutationObserver 观察 [data-sidebar-right-session] 的
    // data-sidebar-right-open 属性或 isExpanded() 立即确认，此处仅作被拦截时的兜底回收。
    pendingOpenTimer = setTimeout(() => {
      pendingOpenTimer = undefined
      if (disposed || !requested || opened) return
      if (readExpanded() || hasOpenRightbarPanel(dom, session)) {
        opened = true
        return
      }
      block()
    }, PENDING_OPEN_TIMEOUT_MS)
  }

  const onClick = (event: Event): void => {
    if (event.isTrusted === false) return
    if (event.isTrusted) activation = event
    const target = event.target as Element | null
    if (target?.closest?.('[data-sidebar-right-expand]')) allowOpen()
    // 原生关闭按钮直接写 Store，不经过服务；先撤销许可，再由原生 click 收起。
    else if (target?.closest?.('[data-sidebar-right-toggle]')) block()
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.isTrusted === false || event.repeat) return
    if (event.isTrusted && (event.key === 'Enter' || event.key === ' ')) activation = event
    const shortcut = dom?.querySelector('[data-sidebar-right-expand], [data-sidebar-right-toggle]')?.getAttribute('aria-keyshortcuts')
    if (!shortcut?.split(/\s+/u).some((keys) => matchesShortcut(event, keys))) return
    if (sidebarRight.isExpanded()) block()
    else allowOpen()
  }

  const onFileOpen = (event: Event): void => {
    // 只接受同一次可信 DOM 激活内的资源打开，后台恢复即使紧随点击也没有许可。
    if (activation === undefined || activation.eventPhase === Event.NONE) return
    if ((event as CustomEvent<string>).detail === readSession()) allowOpen()
  }

  dom?.addEventListener('click', onClick, true)
  dom?.addEventListener('keydown', onKeyDown, true)
  dom?.addEventListener(MOBILE_RIGHTBAR_MANUAL_OPEN_EVENT, allowOpen)
  dom?.addEventListener(MOBILE_RIGHTBAR_MANUAL_CLOSE_EVENT, block)
  dom?.addEventListener(MOBILE_RIGHTBAR_FILE_OPEN_EVENT, onFileOpen)
  const observer = dom?.documentElement === undefined || Observer === undefined ? undefined : new Observer(reconcile)
  observer?.observe(dom!.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    // 持久化恢复、标签恢复和原生关闭都通过这些钩子触发；不观察插件自己的属性。
    attributeFilter: ['data-sidebar-right-open', 'data-sidebar-right-session', 'hidden', 'data-rightbar-collapsed', 'data-rightbar-fullscreen'],
  })
  let unsubscribe: (() => void) | undefined
  try { unsubscribe = sidebarRight.mounted?.subscribe(reset) } catch { /* 可选会话通知不可用时仍按 DOM 提交校正。 */ }
  reset()

  return {
    reset,
    dispose() {
      if (disposed) return
      disposed = true
      clearPendingOpenCheck()
      unsubscribe?.()
      observer?.disconnect()
      dom?.removeEventListener('click', onClick, true)
      dom?.removeEventListener('keydown', onKeyDown, true)
      dom?.removeEventListener(MOBILE_RIGHTBAR_MANUAL_OPEN_EVENT, allowOpen)
      dom?.removeEventListener(MOBILE_RIGHTBAR_MANUAL_CLOSE_EVENT, block)
      dom?.removeEventListener(MOBILE_RIGHTBAR_FILE_OPEN_EVENT, onFileOpen)
      dom?.documentElement?.removeAttribute(MOBILE_RIGHTBAR_VISIBILITY_ATTRIBUTE)
      style?.remove()
    },
  }
}

/** 识别当前会话在本次 DOM 提交中写入了 data-sidebar-right-open 属性。 */
function rightbarWasOpened(records: readonly MutationRecord[], session: unknown): boolean {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!
    if (record.type !== 'attributes' || record.attributeName !== 'data-sidebar-right-open') continue
    const target = record.target as Element
    if (!matchesRightbarSession(target, session)) continue
    const value = target.getAttribute('data-sidebar-right-open')
    if (value !== null && value !== 'false') return true
  }
  return false
}

/** 检查当前会话在 DOM 中是否已存在打开态的右栏节点。 */
function hasOpenRightbarPanel(dom: Document | undefined, session: unknown): boolean {
  if (typeof dom?.querySelectorAll !== 'function') return false
  for (const element of dom.querySelectorAll('[data-sidebar-right-session][data-sidebar-right-open]')) {
    const value = element.getAttribute('data-sidebar-right-open')
    if (value !== null && value !== 'false' && matchesRightbarSession(element, session)) return true
  }
  return false
}

function matchesRightbarSession(target: Element, session: unknown): boolean {
  const targetSession = target.getAttribute('data-sidebar-right-session')
  if (targetSession === null) return false
  if (typeof session === 'string' && session.length > 0) return targetSession === session
  return true
}

/** 逆序还原属性值，只识别当前会话真正的关闭；同值写入和后台会话不撤销许可。 */
function rightbarWasClosed(records: readonly MutationRecord[], session: unknown): boolean {
  const values = new Map<Node, string | null>()
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!
    if (record.type !== 'attributes' || record.attributeName !== 'data-sidebar-right-open') continue
    const target = record.target as Element
    const nextValue = values.has(target) ? values.get(target) : target.getAttribute('data-sidebar-right-open')
    values.set(target, record.oldValue)
    if (record.oldValue !== null && nextValue === null
      && target.getAttribute('data-sidebar-right-panel') !== null
      && target.getAttribute('data-sidebar-right-session') === session) return true
  }
  return false
}

/** 按宿主公开的无障碍快捷键匹配，保留用户自定义键位，不硬编码平台默认值。 */
function matchesShortcut(event: KeyboardEvent, shortcut: string): boolean {
  const parts = shortcut.toLowerCase().split('+')
  const key = parts.pop()
  return key === event.key?.toLowerCase()
    && event.ctrlKey === parts.includes('control')
    && event.metaKey === parts.includes('meta')
    && event.altKey === parts.includes('alt')
    && event.shiftKey === parts.includes('shift')
}
