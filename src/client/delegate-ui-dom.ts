/**
 * `/委派` 的界面增强（DOM 注入）。
 *
 * DSH 的 `/` 菜单把「添加」分类写死在 `sectionRows` 的名单里（file/goal/plan/feedback），
 * 客户端贡献项只能落到「指令」分类；popupSelect 的 `SelectOption` 契约也没有图标字段。
 * 这两点都无法通过公开 API 表达，因此这里按仓库既有的 DOM 注入惯例做两件事：
 *
 * 1. 把插件自己的委派行放进「添加」分类。真实行由 React 拥有，插件**只加属性隐藏它**，
 *    绝不搬动它；「添加」分类末尾放一个克隆行，交互事件转发回真实行。
 *    - 不用 CSS `order` 让真实行「看起来」在添加分类里：`order` 只改视觉位置，
 *      而菜单高亮由 store 的候选顺序（等于 DOM 顺序）驱动，两者会分叉——方向键
 *      走到委派时高亮会突然跳到上面去。方向键由 watchSlashMenuOrder 按克隆行的位置校正。
 *    - 绝不移动 React 拥有的节点，否则下一次协调时 React 的 insertBefore 会抛
 *      NotFoundError 打断整个菜单。
 *    - 克隆行**不能继承**隐藏标记，否则真实行和克隆行都被隐藏，委派入口整个消失；
 *      隐藏规则本身也用 `:not()` 排除克隆行作为第二道保险。
 * 2. 给委派弹层里的适配器行补上 Provider 图标。
 *
 * 依赖的 DSH 0.2.0-rc.2 契约（任何一条不成立都只是不生效，不会误改宿主界面）：
 * - `/` 菜单行是 `button[role="option"]`，id 前缀 `dsh-slash-option-`，标题在
 *   `span[class*="itemName"]`；分类标题在 `div[class*="sectionTitle"]`，「添加」恒为首个；
 * - 委派弹层的搜索框 placeholder 由插件自己提供，行标题在 `span[class*="labelText"]`。
 */
import { slashProxySources, watchSlashMenuOrder } from './slash-menu-order.js'
import { providerIconUrl } from './provider-icons.js'
import type { DelegateAdapterOption } from './delegate-plan.js'
import { delegationTaskParts, parseDelegationInstruction, type DelegationInstruction, type DelegationInstructionTarget } from '../shared/delegation-instruction.js'

/** 被打在真实委派菜单行上的隐藏标记。 */
export const DELEGATE_MENU_ROW_ATTRIBUTE = 'data-codingns-delegate-row'
/** 插件在「添加」分类里创建的克隆行标记。 */
export const DELEGATE_MENU_PROXY_ATTRIBUTE = 'data-codingns-delegate-proxy'
/** 插件在委派弹层适配器行前插入的图标标记。 */
export const DELEGATE_POPUP_LOGO_ATTRIBUTE = 'data-codingns-delegate-logo'
/** 委派输入 chip 前插入的 Provider Logo 标记。 */
export const DELEGATE_CHIP_LOGO_ATTRIBUTE = 'data-codingns-delegate-chip-logo'
/** DSH 消息时间线中由插件投影的委派 Agent chip 标记。 */
export const DELEGATE_TIMELINE_CHIP_ATTRIBUTE = 'data-codingns-delegate-timeline-chip'
/** 时间线 chip 保存的原始 carrier，停用插件时用于恢复 DOM。 */
export const DELEGATE_TIMELINE_RAW_ATTRIBUTE = 'data-codingns-delegate-timeline-raw'
/** DSH 时间线中由 Host 改写消息投影的委派任务卡片标记。 */
export const DELEGATE_TIMELINE_CARD_ATTRIBUTE = 'data-codingns-delegation-card'
/** 委派卡片保存原始指令，停用插件时用于恢复 DOM。 */
export const DELEGATE_TIMELINE_CARD_RAW_ATTRIBUTE = 'data-codingns-delegation-card-raw'
/** 插件样式标签的幂等键。 */
export const DELEGATE_UI_STYLE_ID = 'codingns4dsh-delegate-ui-style'

const MENU_OPTION_SELECTOR = '[role="option"]'
const MENU_LISTBOX_SELECTOR = '[role="listbox"]'
const MENU_OPTION_ID_PREFIX = 'dsh-slash-option-'
const ITEM_NAME_SELECTOR = '[class*="itemName"]'
const SECTION_TITLE_SELECTOR = '[class*="sectionTitle"]'
const LABEL_TEXT_SELECTOR = '[class*="labelText"]'
const TIMELINE_USER_ROW_SELECTOR = '[class*="userRow"], [data-chat-flow-kind="user"], [data-submission-echo]'
const TIMELINE_EXCLUDED_SELECTOR = 'pre, code, [data-message-attachments], [class*="assistantRow"], [data-chat-flow-kind="assistant"]'

// 隐藏规则排除克隆行：即使克隆意外带上了标记，也不会连克隆一起隐藏。
const DELEGATE_UI_STYLE_TEXT = `[${DELEGATE_MENU_ROW_ATTRIBUTE}]:not([${DELEGATE_MENU_PROXY_ATTRIBUTE}]){display:none!important}`
  + `[${DELEGATE_MENU_PROXY_ATTRIBUTE}][data-active="true"]{background:var(--dsw-alias-interactive-bg-hover)}`
  + `[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]{width:16px;height:16px;flex:none;object-fit:contain;border-radius:3px;margin-right:2px}`
  + `[${DELEGATE_CHIP_LOGO_ATTRIBUTE}]{width:14px;height:14px;flex:none;align-self:center;object-fit:contain;border-radius:3px;margin-right:2px}`
  // ReferenceInsert 的 session 图标是通用 SVG；已有品牌 Logo 时隐藏它，避免出现双图标。
  + `[data-composer-chip="codingns-delegate"]:has([${DELEGATE_CHIP_LOGO_ATTRIBUTE}]) svg{display:none!important}`
  + `[${DELEGATE_TIMELINE_CHIP_ATTRIBUTE}]{display:inline-flex;align-items:baseline;gap:3px;color:var(--dsw-alias-state-business-primary,#4176e6);white-space:nowrap}`
  + `[${DELEGATE_TIMELINE_CHIP_ATTRIBUTE}] img{width:14px;height:14px;flex:none;align-self:center;object-fit:contain;border-radius:3px}`
  + `[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}]{display:inline;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}`
  + `[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}] [data-codingns-delegation-card-targets]{display:inline}`
  + `[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}] [data-codingns-delegation-card-target]{display:inline-flex;align-items:baseline;gap:3px;margin-right:2px;color:var(--dsw-alias-state-business-primary,#4176e6);white-space:nowrap;user-select:none}`
  + `[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}] [data-codingns-delegation-card-target] img{width:14px;height:14px;flex:none;align-self:center;object-fit:contain;border-radius:3px}`
  + `[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}] [data-codingns-delegation-card-task]{display:inline;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}`

/** 克隆行 → 真实行；真实行被 React 重建时据此判定需要重建克隆。 */

const timelineCardSources = new WeakMap<Element, Node>()

let popupOptions: readonly DelegateAdapterOption[] = []
let requestRefresh: (() => void) | undefined

/**
 * 登记当前委派弹层的适配器选项。
 *
 * `/委派` 的 `options()` 每次加载后调用；图标注入据此把行标题反查回适配器 id。
 * 行标题就是适配器显示名，因此这张表同时充当标题到 id 的映射。
 */
export function setDelegatePopupOptions(options: readonly DelegateAdapterOption[]): void {
  popupOptions = options
  requestRefresh?.()
}

export interface DelegateUiDomController {
  /** 显式触发一次重扫（选项加载完成、菜单重新打开等）。 */
  refresh(): void
  /** 断开观察器并移除插件节点。 */
  dispose(): void
}

export interface DelegateUiDomOptions {
  readonly document?: Document
  readonly MutationObserver?: typeof MutationObserver
  /** 委派命令行的本地化标题；用于在 `/` 菜单里定位插件自己的行。 */
  readonly menuLabel: () => string
  /** 委派弹层搜索框的本地化占位符；用于识别插件自己的弹层。 */
  readonly popupPlaceholder: () => string
  /** 适配器图标地址；缺省读取插件 Provider 图标表。 */
  readonly iconUrlForAdapter?: (adapterId: string) => string | undefined
  /** 时间线卡片标题；未提供时使用英文回退。 */
  readonly cardTitle?: () => string
  /** 时间线卡片状态；保留接口以兼容旧版 UI 注入器。 */
  readonly cardStatus?: () => string
  /** 时间线卡片目标标签；未提供时使用英文回退。 */
  readonly cardTarget?: (value: { readonly label: string; readonly adapterId: string; readonly modelId?: string }) => string
}

/**
 * 安装 `/委派` 的界面增强。
 *
 * @param options - 注入点（document/观察器/本地化文案/图标表），便于单测替换。
 * @returns 控制器；`document` 缺失时退化为空操作。
 */
export function startDelegateUiDom(options: DelegateUiDomOptions): DelegateUiDomController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const Observer = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  const iconUrl = options.iconUrlForAdapter ?? providerIconUrl
  let disposed = false
  let scanQueued = false
  let observer: MutationObserver | undefined
  let fullScan = true
  let needsMenu = false
  let needsChips = false
  let needsTimeline = false
  const stopMenuOrder = dom && watchSlashMenuOrder(dom)
  let activeProxies: Element[] = []

  const observe = (): void => {
    if (disposed || dom === undefined || observer === undefined) return
    observer.observe(dom.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-selected'],
    })
  }

  const runScan = (): void => {
    if (disposed || dom === undefined) return
    // 菜单与输入 chip 分别按变更扫描；显式刷新仍覆盖整个文档。
    if (fullScan || needsMenu) {
      const listboxes = [...dom.querySelectorAll(MENU_LISTBOX_SELECTOR)]
      if (listboxes.length > 0) {
        relocateMenuRow(listboxes, options.menuLabel())
        decoratePopupRows(listboxes, options.popupPlaceholder(), iconUrl)
      }
      activeProxies = listboxes.flatMap((listbox) => [...listbox.querySelectorAll(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)])
    }
    if (fullScan || needsChips) decorateReferenceChips(dom, iconUrl)
    if (fullScan || needsTimeline) decorateTimelineMessages(dom, iconUrl, options)
    fullScan = false
    needsMenu = false
    needsChips = false
    needsTimeline = false
  }

  const scan = (): void => {
    if (disposed || dom === undefined) return
    // 本函数会写克隆行的 aria-selected（把真实行高亮镜像到「添加」分类），而观察器
    // 恰好盯这个属性：不摘掉观察器就会「写属性 → 触发观察器 → 再扫 → 再写」无限
    // 循环，鼠标移到菜单（首次出现 aria-selected="true"）时页面直接卡死。断开观察器
    // 还会丢弃已入队的记录，因此本次扫描自身的改动不会再触发自己。
    observer?.disconnect()
    try {
      runScan()
    } finally {
      observe()
    }
  }

  const scheduleScan = (): void => {
    if (disposed || scanQueued) return
    scanQueued = true
    queueMicrotask(() => {
      scanQueued = false
      scan()
    })
  }
  const scheduleFullScan = (): void => {
    fullScan = true
    scheduleScan()
  }
  requestRefresh = scheduleFullScan

  const onMutations = (records: MutationRecord[] = []): void => {
    if (disposed) return
    if (records.length === 0) return scheduleFullScan()
    const menuSelectors = [MENU_LISTBOX_SELECTOR, MENU_OPTION_SELECTOR]
    const chipSelectors = ['[data-composer-chip="codingns-delegate"]']
    const timelineSelectors = [TIMELINE_USER_ROW_SELECTOR]
    if (activeProxies.some((proxy) => proxy.isConnected === false || proxy.parentNode === null)) needsMenu = true
    for (const record of records) {
      if (needsMenu && needsChips && needsTimeline) break
      const node = record.target
      const target = node.nodeType != null && node.nodeType !== 1 ? node.parentElement : node as Element
      if (target?.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
      if (record.type === 'attributes') {
        if (needsMenu || record.attributeName !== 'aria-selected') continue
        if (target?.closest?.('[data-sidebar-list-area], [role="tree"], [role="treeitem"], [data-chat-flow-kind], [class*="assistantRow"], [class*="userRow"]') != null
          || target?.matches?.('[role="treeitem"]')) continue
        needsMenu = (typeof target?.matches !== 'function' && typeof target?.closest !== 'function')
          || closestDelegateNode(target, menuSelectors) !== null
        continue
      }
      // 用户行和提交回显仍需投影委派指令。
      if (target?.closest?.('[data-chat-flow-kind="assistant"], [class*="assistantRow"], [data-sidebar-list-area], [role="tree"]') != null) continue
      if (target) {
        needsMenu ||= closestDelegateNode(target, menuSelectors) !== null
        needsChips ||= closestDelegateNode(target, chipSelectors) !== null
        needsTimeline ||= closestDelegateNode(target, timelineSelectors) !== null
      }
      for (const node of record.addedNodes ?? []) {
        if (needsMenu && needsChips && needsTimeline) break
        needsMenu ||= delegateSubtreeTouches(node, menuSelectors)
        needsChips ||= delegateSubtreeTouches(node, chipSelectors)
        needsTimeline ||= delegateSubtreeTouches(node, timelineSelectors)
      }
      for (const node of record.removedNodes ?? []) {
        if (needsMenu && needsTimeline) break
        needsMenu ||= delegateSubtreeTouches(node, menuSelectors)
        needsTimeline ||= delegateSubtreeTouches(node, timelineSelectors)
      }
    }
    if (needsMenu || needsChips || needsTimeline) scheduleScan()
  }

  if (dom !== undefined) installDelegateUiStyles(dom)
  const onPopupKeyDown = (event: KeyboardEvent): void => {
    if (disposed || dom === undefined || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    if (dom.querySelector('[data-codingns-delegate-hash-popup]') !== null) return
    const search = findDelegatePopupSearch(dom, options.popupPlaceholder())
    if (search === undefined) return
    const card = search.parentElement ?? (search.parentNode as Element | null)
    if (card === null) return
    // 焦点已在弹层内部时，交由 DSH 原生 PopupSelectView.onKeyDown 直接处理，避免重复触发。
    if (containsEventTarget(card, event.target)) return
    if (event.key === 'Escape') {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      event.preventDefault()
      event.stopPropagation()
      dispatchKeyLike(search, 'Escape')
      return
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return
    if (isUnrelatedPopupKeyTarget(event.target)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Enter' && event.repeat) return
    dispatchKeyLike(search, event.key)
  }
  dom?.addEventListener?.('keydown', onPopupKeyDown, true)
  // 菜单行只在悬停/方向键变化时改写 aria-selected（结构不变），因此必须观察属性才能
  // 把高亮同步到克隆行；扫描期间的自我触发由 scan() 里的断开-重连兜住。
  observer = dom === undefined || Observer === undefined ? undefined : new Observer(onMutations)
  observe()
  scan()

  return {
    refresh: scheduleFullScan,
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      dom?.removeEventListener?.('keydown', onPopupKeyDown, true)
      stopMenuOrder?.()
      activeProxies = []
      if (requestRefresh === scheduleFullScan) requestRefresh = undefined
      if (dom !== undefined) removeDelegateNodes(dom)
    },
  }
}

function closestDelegateNode(node: Node, selectors: readonly string[]): Element | null {
  let element = node as Element | null
  while (element !== null) {
    for (const selector of selectors) {
      if (typeof element.matches === 'function' && element.matches(selector)) return element
      if (typeof element.closest === 'function') {
        const match = element.closest(selector)
        if (match !== null) return match
      }
    }
    if (typeof element.closest === 'function') return null
    element = element.parentElement ?? (element.parentNode as Element | null) ?? null
  }
  return null
}

function delegateSubtreeTouches(node: Node, selectors: readonly string[]): boolean {
  if (node.nodeType != null && node.nodeType !== 1) return false
  const element = node as Element
  if (element.matches?.('[data-sidebar-right-panel], .workbench-auxiliary')) return false
  return selectors.some((selector) => (typeof element.matches === 'function' && element.matches(selector))
    || (typeof element.querySelector === 'function' && element.querySelector(selector) !== null))
}

/** 把插件自己的 `/` 菜单行搬进「添加」分类。 */
function relocateMenuRow(listboxes: readonly Element[], label: string): void {
  const listbox = findSlashMenuListbox(listboxes)
  if (listbox === undefined) return
  const row = findMenuRow(listbox, label)
  const section = findAddSectionTitle(listbox)
  // 只有「能造出克隆行」时才隐藏真实行：用户一旦在 `/` 后输入过滤词，DSH 会走
  // rankByName 而不产生分类标题，此时若已经隐藏真实行，委派入口就会凭空消失。
  if (row === undefined || section === undefined) {
    removeProxies(listbox)
    if (row !== undefined) row.removeAttribute(DELEGATE_MENU_ROW_ATTRIBUTE)
    return
  }
  const existing = listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)
  let proxy = existing !== null && slashProxySources.get(existing) === row ? existing : undefined
  if (proxy === undefined) {
    existing?.remove()
    proxy = buildProxyRow(row)
    insertAfterSectionOptions(section, proxy)
    slashProxySources.set(proxy, row)
  }
  // 克隆行没挂进文档就撤回隐藏，宁可留在原分类，也不能让委派入口两边都看不见。
  if (proxy.parentNode === null) row.removeAttribute(DELEGATE_MENU_ROW_ATTRIBUTE)
  else row.setAttribute(DELEGATE_MENU_ROW_ATTRIBUTE, '')
  syncProxyActive(row, proxy)
}

/** 克隆真实行：视觉、图标与文案与原生行完全一致，交互转发回真实行。 */
function buildProxyRow(row: Element): Element {
  const proxy = row.cloneNode(true) as Element
  // 克隆会把「隐藏真实行」的标记一起复制过来。不清掉的话克隆行会被插件自己的样式
  // 隐藏，于是真实行隐藏、克隆行也隐藏，委派入口整个从菜单里消失。
  proxy.removeAttribute(DELEGATE_MENU_ROW_ATTRIBUTE)
  proxy.removeAttribute('id')
  proxy.removeAttribute('aria-selected')
  // 克隆瞬间若真实行正被高亮，会把高亮类一起复制过来，导致克隆行永久高亮；
  // 高亮一律改由 data-active 驱动。
  stripActiveClass(proxy)
  proxy.setAttribute(DELEGATE_MENU_PROXY_ATTRIBUTE, '')
  proxy.setAttribute('data-active', 'false')
  // MenuView 用 onMouseMove 维护高亮、onMouseDown 触发选择，克隆行必须转发两者，
  // 否则「看得见的高亮」与「真正被选中的行」会分叉。
  forwardEvent(proxy, row, 'mousemove')
  forwardEvent(proxy, row, 'mousedown')
  proxy.addEventListener('click', (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
  })
  return proxy
}

function forwardEvent(proxy: Element, target: Element, type: string): void {
  proxy.addEventListener(type, (event: Event) => {
    event.preventDefault()
    dispatchLike(target, type)
  })
}

/** 在真实行上派发一次可冒泡事件，让 React 的合成事件把它当成真实交互。 */
function dispatchLike(target: Element, type: string): void {
  const view = (target.ownerDocument as (Document & { defaultView?: Window | null }) | null | undefined)?.defaultView
  const MouseEventCtor = view?.MouseEvent ?? (typeof MouseEvent === 'undefined' ? undefined : MouseEvent)
  const event = MouseEventCtor === undefined
    ? new Event(type, { bubbles: true, cancelable: true })
    : new MouseEventCtor(type, { bubbles: true, cancelable: true })
  target.dispatchEvent(event)
}

/**
 * 去掉克隆行上的原生高亮类。
 *
 * 类名带 CSS Modules 哈希（如 `_3e4SsG_active`），不能硬编码；这里按「最后一个下划线
 * 片段等于 active」识别，同时兼容没有哈希的 `active`。
 */
function stripActiveClass(proxy: Element): void {
  const classes = proxy.getAttribute('class')
  if (classes === null || classes === '') return
  const kept = classes.split(/\s+/u).filter((name) => name !== 'active' && !name.endsWith('_active'))
  proxy.setAttribute('class', kept.join(' '))
}

/**
 * 真实行被方向键/悬停高亮时，克隆行同步高亮。
 *
 * 每次写入前都必须先比较现值：这里的属性正是观察器盯着的那个，多余的写会白白
 * 触发一轮重扫（真正的死循环由 scan() 的断开-重连兜住，这里只减少无谓触发）。
 */
function syncProxyActive(row: Element, proxy: Element): void {
  const active = row.getAttribute('aria-selected') === 'true'
  const next = String(active)
  if (proxy.getAttribute('data-active') !== next) proxy.setAttribute('data-active', next)
  const current = proxy.getAttribute('aria-selected')
  if (active) {
    if (current !== 'true') proxy.setAttribute('aria-selected', 'true')
    // 方向键移动时菜单会把真实行滚进视野，但用户看到的是克隆行，必须一并滚动。
    proxy.scrollIntoView?.({ block: 'nearest' })
  } else if (current !== null) {
    proxy.removeAttribute('aria-selected')
  }
}

function findSlashMenuListbox(listboxes: readonly Element[]): Element | undefined {
  for (const listbox of listboxes) {
    if (listbox.querySelector(`[id^="${MENU_OPTION_ID_PREFIX}"]`) !== null) return listbox
  }
  return undefined
}

/**
 * 定位插件自己的菜单行。
 *
 * 必须跳过克隆行：它与真实行同名，先命中克隆行会让后续判定全部错位。
 */
function findMenuRow(listbox: Element, label: string): Element | undefined {
  for (const row of listbox.querySelectorAll(MENU_OPTION_SELECTOR)) {
    if (row.hasAttribute(DELEGATE_MENU_PROXY_ATTRIBUTE)) continue
    if (row.getAttribute('id')?.startsWith(MENU_OPTION_ID_PREFIX) !== true) continue
    const name = row.querySelector(ITEM_NAME_SELECTOR)
    if (name !== null && (name.textContent ?? '').trim() === label) return row
  }
  // 类名缺失时的兜底：仍只接受插件菜单行的 id 前缀，避免命中弹层里的同名行。
  for (const row of listbox.querySelectorAll(MENU_OPTION_SELECTOR)) {
    if (row.hasAttribute(DELEGATE_MENU_PROXY_ATTRIBUTE)) continue
    if (row.getAttribute('id')?.startsWith(MENU_OPTION_ID_PREFIX) !== true) continue
    if ((row.textContent ?? '').includes(label)) return row
  }
  return undefined
}

/**
 * 「添加」分类标题。
 *
 * DSH 的 `sectionRows` 恒把添加分类排在指令分类之前，因此首个分类标题就是它；
 * 这里不硬编码「添加」字样，避免绑定语言。
 */
function findAddSectionTitle(listbox: Element): Element | undefined {
  return listbox.querySelectorAll(SECTION_TITLE_SELECTOR)[0]
}

/** 插入到该分类最后一行之后；分类为空时紧贴标题。 */
function insertAfterSectionOptions(section: Element, proxy: Element): void {
  let anchor: Element = section
  let sibling = section.nextElementSibling
  while (sibling !== null && sibling.matches(MENU_OPTION_SELECTOR)) {
    anchor = sibling
    sibling = sibling.nextElementSibling
  }
  const parent = anchor.parentNode
  if (parent === null) return
  parent.insertBefore(proxy, anchor.nextSibling)
}

/** 给委派弹层里的适配器与角色行补图标。 */
function decoratePopupRows(listboxes: readonly Element[], placeholder: string, iconUrl: (adapterId: string) => string | undefined): void {
  const listbox = findDelegatePopupListbox(listboxes, placeholder)
  if (listbox === undefined) return
  for (const row of listbox.querySelectorAll(MENU_OPTION_SELECTOR)) {
    if (row.querySelector(`[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]`) !== null) continue
    const option = optionForLabel(readPopupOptionLabel(row))
    if (option === undefined) continue
    const url = option.avatarUrl ?? iconUrl(option.id)
    if (url === undefined) continue
    const image = listbox.ownerDocument.createElement('img')
    image.setAttribute('src', url)
    image.setAttribute('alt', '')
    image.setAttribute('aria-hidden', 'true')
    image.setAttribute(DELEGATE_POPUP_LOGO_ATTRIBUTE, option.id)
    if (option.avatarUrl !== undefined) {
      image.style.objectFit = 'cover'
    }
    row.insertBefore(image, row.firstChild)
  }
}

/**
 * 给 DSH 原生 ReferenceChip 补上外部 Agent 或自定义角色的图标。
 *
 * ReferenceInsert 的 appearance 只支持 session/file/folder，不能传入
 * Provider 资产。只扫描本插件自己的 chip，并按 chip 标题反查委派目录；
 * 目录尚未就绪时保留 DSH 的通用 session 图标，避免误标其它引用。
 */
function decorateReferenceChips(dom: Document, iconUrl: (adapterId: string) => string | undefined): void {
  for (const chip of dom.querySelectorAll('[data-composer-chip="codingns-delegate"]')) {
    const labelNode = chip.querySelector('[title]')
    const label = labelNode?.getAttribute('title')?.trim()
      || labelNode?.textContent?.trim()
      || chip.textContent?.trim()
      || ''
    const option = optionForLabel(label)
    if (option === undefined) continue
    const src = option.avatarUrl ?? iconUrl(option.id)
    if (src === undefined || src === '') continue
    const adapterId = option.id
    const existing = chip.querySelector(`[${DELEGATE_CHIP_LOGO_ATTRIBUTE}]`)
    if (existing !== null) {
      if (existing.getAttribute('src') !== src) existing.setAttribute('src', src)
      continue
    }
    const logo = dom.createElement('img')
    logo.setAttribute(DELEGATE_CHIP_LOGO_ATTRIBUTE, adapterId)
    logo.setAttribute('src', src)
    logo.setAttribute('alt', '')
    logo.setAttribute('aria-hidden', 'true')
    chip.insertBefore(logo, chip.firstChild)
  }
}

/**
 * 将已经提交到 DSH 时间线的 carrier 投影为可读的 Agent chip。
 *
 * DSH 的输入 codec 只有一个序列化结果：Host 需要的 carrier；因此 durable
 * `user/message` 也会携带这段传输文本。这里仅处理 DSH 的 userRow/bubble，
 * 不触碰 assistant、代码块和普通页面文本，避免把模型内容中的 carrier 改写。
 */
function decorateTimelineMessages(dom: Document, iconUrl: (adapterId: string) => string | undefined, options: DelegateUiDomOptions): void {
  for (const row of dom.querySelectorAll(TIMELINE_USER_ROW_SELECTOR)) {
    for (const bubble of row.querySelectorAll('[data-message-bubble], [class*="bubble"], [class*="preview"]')) {
      if (bubble.closest(TIMELINE_USER_ROW_SELECTOR) !== row || bubble.closest(TIMELINE_EXCLUDED_SELECTOR) !== null) continue
      decorateTimelineNode(bubble, dom, iconUrl, options)
    }
  }
}

function decorateTimelineNode(node: Node, dom: Document, iconUrl: (adapterId: string) => string | undefined, options: DelegateUiDomOptions): void {
  if (node.nodeType === 3) {
    const value = node.nodeValue ?? ''
    if (value.includes('<!--codingns:delegate:') || value.trimStart().startsWith('[CodingNS ')) replaceTimelineTextNode(node, value, dom, iconUrl, options)
    return
  }
  if (node.nodeType !== 1
    || (node as Element).matches(TIMELINE_EXCLUDED_SELECTOR)
    || (node as Element).hasAttribute(DELEGATE_TIMELINE_CHIP_ATTRIBUTE)
    || (node as Element).hasAttribute(DELEGATE_TIMELINE_CARD_ATTRIBUTE)) return
  for (const child of [...node.childNodes]) decorateTimelineNode(child, dom, iconUrl, options)
}

const TIMELINE_CARRIER_V1_PATTERN = /<!--codingns:delegate:v1:([^:>]+):([^>]+)-->/gu
const TIMELINE_CARRIER_V2_PATTERN = /<!--codingns:delegate:(?:v2:|v4:[^:>]+:)([^:>]+):([^:>]+):([^>]+)-->/gu

export interface DelegationTimelineMention {
  readonly raw: string
  readonly adapterId: string
  readonly label: string
  readonly start: number
  readonly end: number
}

export type DelegationTimelineTarget = DelegationInstructionTarget

export interface DelegationTimelineCard extends DelegationInstruction {
  readonly raw: string
}

export function parseDelegationTimelineCard(value: string): DelegationTimelineCard | undefined {
  const instruction = parseDelegationInstruction(value)
  return instruction && { raw: value, ...instruction }
}

/** 解析时间线文本中的有效 carrier；无效编码原样保留，避免误删用户内容。 */
export function parseDelegationTimelineCarriers(value: string): readonly DelegationTimelineMention[] {
  const mentions: DelegationTimelineMention[] = []
  const collect = (pattern: RegExp, labelGroup: number): void => {
    for (const match of value.matchAll(pattern)) {
      const carrierStart = match.index ?? -1
      const carrier = match[0] ?? ''
      const adapterId = decodeCarrierPart(match[1])
      const label = decodeCarrierPart(match[labelGroup])
      if (carrierStart < 0 || carrier === '' || adapterId === undefined || label === undefined) continue
      const mention = `@${label}`
      const start = carrierStart >= mention.length && value.slice(carrierStart - mention.length, carrierStart) === mention
        ? carrierStart - mention.length
        : carrierStart
      const raw = value.slice(start, carrierStart + carrier.length)
      mentions.push({ raw, adapterId, label, start, end: start + raw.length })
    }
  }
  collect(TIMELINE_CARRIER_V1_PATTERN, 2)
  collect(TIMELINE_CARRIER_V2_PATTERN, 3)
  return mentions.sort((a, b) => a.start - b.start)
}

function replaceTimelineTextNode(node: Node, value: string, dom: Document, iconUrl: (adapterId: string) => string | undefined, options: DelegateUiDomOptions): void {
  const card = parseDelegationTimelineCard(value)
  if (card !== undefined && node.parentNode !== null) {
    const replacement = buildTimelineCard(dom, card, iconUrl, options.cardTitle, options.cardStatus, options.cardTarget)
    timelineCardSources.set(replacement, node)
    node.parentNode.replaceChild(replacement, node)
    return
  }
  const matches = parseDelegationTimelineCarriers(value)
  if (matches.length === 0 || node.parentNode === null) return
  const fragment = dom.createDocumentFragment()
  let cursor = 0
  for (const match of matches) {
    if (match.start < cursor) continue
    if (match.start > cursor) fragment.append(dom.createTextNode(value.slice(cursor, match.start)))
    fragment.append(buildTimelineChip(dom, match.raw, match.adapterId, match.label, iconUrl(match.adapterId)))
    cursor = match.end
  }
  if (cursor === 0) return
  if (cursor < value.length) fragment.append(dom.createTextNode(value.slice(cursor)))
  node.parentNode.replaceChild(fragment, node)
}

function buildTimelineCard(
  dom: Document,
  card: DelegationTimelineCard,
  iconUrl: (adapterId: string) => string | undefined,
  cardTitle: () => string = () => 'Delegation task',
  _cardStatus: () => string = () => 'Delegating',
  cardTarget: (value: { readonly label: string; readonly adapterId: string; readonly modelId?: string }) => string = ({ label, adapterId, modelId }) => `${label} (${adapterId}${modelId === undefined ? '' : ` · ${modelId}`})`,
): HTMLElement {
  const root = dom.createElement('span')
  root.setAttribute(DELEGATE_TIMELINE_CARD_ATTRIBUTE, '')
  root.setAttribute(DELEGATE_TIMELINE_CARD_RAW_ATTRIBUTE, card.raw)

  const targets = dom.createElement('span')
  targets.setAttribute('data-codingns-delegation-card-targets', '')
  const tooltipPrefix = cardTitle()
  const { parts, remaining } = delegationTaskParts(card)
  const createBadge = (target: DelegationTimelineTarget): HTMLElement => {
    const badge = dom.createElement('span')
    badge.setAttribute('data-codingns-delegation-card-target', target.adapterId)
    badge.setAttribute('title', `${tooltipPrefix}: ${cardTarget(target)}`)
    const logoUrl = iconUrl(target.adapterId)
    if (logoUrl !== undefined && logoUrl !== '') {
      const logo = dom.createElement('img')
      logo.src = logoUrl
      logo.alt = ''
      logo.setAttribute('aria-hidden', 'true')
      badge.append(logo)
    }
    const label = dom.createElement('span')
    label.textContent = [target.label, target.modelId, target.effortId].filter(Boolean).join(' · ')
    badge.append(label)
    return badge
  }
  for (const [index, target] of remaining.entries()) {
    if (index > 0) targets.append(dom.createTextNode(' '))
    targets.append(createBadge(target))
  }

  const task = dom.createElement('span')
  task.setAttribute('data-codingns-delegation-card-task', '')
  for (const part of parts) task.append(typeof part === 'string' ? dom.createTextNode(part) : createBadge(part))
  if (remaining.length > 0) root.append(targets, dom.createTextNode(' '))
  root.append(task)
  return root
}

function decodeCarrierPart(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  try {
    const decoded = decodeURIComponent(value).trim()
    return decoded === '' ? undefined : decoded
  } catch {
    return undefined
  }
}

function buildTimelineChip(
  dom: Document,
  raw: string,
  adapterId: string,
  label: string,
  iconUrl: string | undefined,
): HTMLElement {
  const chip = dom.createElement('span')
  chip.setAttribute(DELEGATE_TIMELINE_CHIP_ATTRIBUTE, adapterId)
  chip.setAttribute(DELEGATE_TIMELINE_RAW_ATTRIBUTE, raw)
  chip.setAttribute('title', `@${label}`)
  if (iconUrl !== undefined && iconUrl !== '') {
    const logo = dom.createElement('img')
    logo.setAttribute('src', iconUrl)
    logo.setAttribute('alt', '')
    logo.setAttribute('aria-hidden', 'true')
    chip.append(logo)
  }
  const text = dom.createElement('span')
  text.textContent = `@${label}`
  chip.append(text)
  return chip
}

/** 通过插件自己的搜索占位符定位 `/委派` 弹层的搜索框（含加载中、就绪与失败态）。 */
function findDelegatePopupSearch(dom: Document, placeholder: string): Element | undefined {
  if (placeholder === '') return undefined
  for (const input of dom.querySelectorAll('input')) {
    if (input.getAttribute('placeholder') !== placeholder) continue
    if (input.closest?.('[data-composer-overlay]') !== null && input.closest?.('[data-composer-overlay]') !== undefined) {
      return input
    }
    const card = input.parentElement ?? (input.parentNode as Element | null)
    if (card?.querySelector?.(MENU_LISTBOX_SELECTOR) !== null && card?.querySelector?.(MENU_LISTBOX_SELECTOR) !== undefined) {
      return input
    }
  }
  return undefined
}

function containsEventTarget(container: Element, target: EventTarget | null): boolean {
  if (target === null || target === undefined) return false
  if (container === target) return true
  if (typeof container.contains === 'function' && typeof Node !== 'undefined' && target instanceof Node) {
    return container.contains(target)
  }
  let current = (target as { parentNode?: unknown }).parentNode
  while (current !== null && current !== undefined) {
    if (current === container) return true
    current = (current as { parentNode?: unknown }).parentNode
  }
  return false
}

function isUnrelatedPopupKeyTarget(target: EventTarget | null): boolean {
  if (target === null || target === undefined || !(target instanceof Element)) return false
  if (target.closest('[data-composer-card]') !== null) return false
  return target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"], [role="dialog"], [aria-modal="true"]') !== null
}

/** 在 `/委派` 弹层搜索框上派发可冒泡 keydown，复用 DSH 原生 PopupSelectView 的键盘处理。 */
function dispatchKeyLike(target: Element, key: string): void {
  const view = (target.ownerDocument as (Document & { defaultView?: Window | null }) | null | undefined)?.defaultView
  const KeyboardEventCtor = view?.KeyboardEvent ?? (typeof KeyboardEvent === 'undefined' ? undefined : KeyboardEvent)
  const event = KeyboardEventCtor === undefined
    ? Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key })
    : new KeyboardEventCtor('keydown', { key, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
}

/** 通过插件自己的搜索占位符识别委派弹层，避免影响其它 popupSelect 命令。 */
function findDelegatePopupListbox(listboxes: readonly Element[], placeholder: string): Element | undefined {
  for (const listbox of listboxes) {
    if (listbox.querySelector(`[id^="${MENU_OPTION_ID_PREFIX}"]`) !== null) continue
    const card = listbox.parentNode
    const input = card?.querySelector?.('input') ?? null
    if (input?.getAttribute('placeholder') === placeholder) return listbox
  }
  return undefined
}

function readPopupOptionLabel(row: Element): string {
  const text = row.querySelector(LABEL_TEXT_SELECTOR)?.textContent ?? row.textContent ?? ''
  return text.trim()
}

function optionForLabel(label: string): DelegateAdapterOption | undefined {
  if (label === '') return undefined
  return popupOptions.find((option) => option.label === label)
}

function adapterIdForLabel(label: string): string | undefined {
  return optionForLabel(label)?.id
}

function removeProxies(scope: Element): void {
  for (const proxy of scope.querySelectorAll(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)) proxy.remove()
}

function removeDelegateNodes(dom: Document): void {
  for (const proxy of dom.querySelectorAll(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)) proxy.remove()
  for (const logo of dom.querySelectorAll(`[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]`)) logo.remove()
  for (const logo of dom.querySelectorAll(`[${DELEGATE_CHIP_LOGO_ATTRIBUTE}]`)) logo.remove()
  for (const chip of dom.querySelectorAll(`[${DELEGATE_TIMELINE_CHIP_ATTRIBUTE}]`)) {
    const raw = chip.getAttribute(DELEGATE_TIMELINE_RAW_ATTRIBUTE)
    const parent = chip.parentNode
    if (raw !== null && parent !== null) parent.replaceChild(dom.createTextNode(raw), chip)
  }
  for (const card of dom.querySelectorAll(`[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}]`)) {
    const source = timelineCardSources.get(card)
    if (source !== undefined) {
      card.parentNode?.replaceChild(source, card)
      timelineCardSources.delete(card)
    } else {
      const raw = card.getAttribute(DELEGATE_TIMELINE_CARD_RAW_ATTRIBUTE)
      if (raw !== null) card.parentNode?.replaceChild(dom.createTextNode(raw), card)
    }
  }
  for (const row of dom.querySelectorAll(`[${DELEGATE_MENU_ROW_ATTRIBUTE}]`)) row.removeAttribute(DELEGATE_MENU_ROW_ATTRIBUTE)
  // 隐藏规则是插件全局样式，停用时必须一并收回，避免残留选择器影响后续渲染。
  dom.querySelector(`style[data-plugin-css="${DELEGATE_UI_STYLE_ID}"]`)?.remove()
}

/** 样式只装一次；重复安装由 data-plugin-css 幂等键挡住。 */
function installDelegateUiStyles(dom: Document): void {
  if (dom.querySelector(`style[data-plugin-css="${DELEGATE_UI_STYLE_ID}"]`) !== null) return
  const style = dom.createElement('style')
  style.setAttribute('data-plugin', 'codingns4dsh')
  style.setAttribute('data-plugin-css', DELEGATE_UI_STYLE_ID)
  style.textContent = DELEGATE_UI_STYLE_TEXT
  dom.head.appendChild(style)
}
