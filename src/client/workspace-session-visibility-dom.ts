import {
  findWorkspaceContainer,
  findWorkspaceHeaders,
  loadWorkspaceRecords,
  resolveWorkspaceId,
  type WorkspaceRecord,
} from './workspace-session-archive-dom.js'
import { resolveCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'
import type { NativeWorkspaceSnapshot } from './native-workspace-store.js'
import { isWorkspaceDecorationMutation } from './workspace-row-decoration.js'
import type { DshContextMenuAdapter } from '../dsh-capabilities/client/context-menu-adapter.js'

/** 工作区隐藏注入节点的标记，便于重复扫描和停用时完整清理。 */
export const WORKSPACE_SESSION_HIDDEN_ATTRIBUTE = 'data-codingns-hidden-workspace'
export const WORKSPACE_SESSION_HIDDEN_MENU_ATTRIBUTE = 'data-codingns-hidden-workspace-menu'
export const WORKSPACE_SESSION_HIDDEN_LIST_ATTRIBUTE = 'data-codingns-hidden-workspaces'
const WORKSPACE_SESSION_HIDDEN_LIST_STATE_ATTRIBUTE = 'data-codingns-hidden-workspaces-state'
const WORKSPACE_SESSION_HIDDEN_MENU_WORKSPACE_ATTRIBUTE = 'data-codingns-hidden-workspace-id'
export const WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE = 'data-codingns-hidden-workspace-filter'
export const WORKSPACE_SESSION_HIDDEN_FILTER_CHECK_ATTRIBUTE = 'data-codingns-hidden-workspace-filter-check'
const WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE = 'data-codingns-hidden-workspace-filter-bound'

const MENU_ATTRIBUTE = 'aria-haspopup'
const WORKSPACE_MENU_PATTERN = /(?:更多|菜单|选项|操作|more|menu|option|action)/iu
const WORKSPACE_FILTER_PATTERN = /(?:视图选项|筛选选项|筛选会话|分组方式|排序方式|view\s*options?|filter\s*(?:options?|sessions?)|group\s*by|sort\s*by)/iu
/** 标题栏上的筛选按钮文案。菜单行里的“分组方式 / Group by”不能算作这个按钮。 */
const WORKSPACE_FILTER_TOOLBAR_PATTERN = /(?:视图选项|筛选选项|view\s*options?|filter\s*options?)/iu
type ActiveMenuKind = 'workspace' | 'filter'

export interface WorkspaceSessionVisibilityDomController {
  /** 重新读取工作区并同步侧栏 DOM。 */
  refresh(): void
  /** 设置当前隐藏的工作区 ID，并触发一次扫描。 */
  setHiddenWorkspaceIds(ids: readonly string[]): void
  /** 断开观察器并恢复所有被插件隐藏的节点。 */
  dispose(): void
}

export interface WorkspaceSessionVisibilityDomOptions {
  readonly document?: Document
  readonly MutationObserver?: typeof MutationObserver
  readonly remote?: unknown
  /** Read names from the sidebar store, including projected remote workspaces. */
  readonly readNativeWorkspaceSnapshot?: () => NativeWorkspaceSnapshot | undefined
  readonly hiddenWorkspaceIds?: readonly string[]
  /** 持久化由功能模块完成；回调失败时控制器会恢复上一次可见状态。 */
  readonly onHiddenWorkspaceIdsChange?: (ids: readonly string[]) => Promise<void> | void
  /** DSH 语言运行时；注入到原生菜单里的动作文案从它取词。 */
  readonly locale?: CodingNsLocale
  /** Alpha.3 structured menu service; older hosts use the Portal DOM fallback. */
  readonly contextMenus?: DshContextMenuAdapter
}

/**
 * 给原生工作区菜单增加隐藏动作，并通过工作区筛选菜单控制恢复列表。
 *
 * DSH 当前版本没有公开工作区可见性 API，因此这里仅隐藏原生 DOM，工作区
 * 本身仍由 DSH Workspace Controller 管理；隐藏 ID 存在 Codingns4DSH 设置中。
 */
export function startWorkspaceSessionVisibilityDom(
  options: WorkspaceSessionVisibilityDomOptions = {},
): WorkspaceSessionVisibilityDomController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const Observer = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  const remote = options.remote
  const t = resolveCodingNsTranslator(options.locale)
  let hiddenWorkspaceIds = new Set(normalizeIds(options.hiddenWorkspaceIds ?? []))
  let fallbackWorkspaces: readonly WorkspaceRecord[] = []
  let disposed = false
  let scanQueued = false
  let loading: Promise<void> | undefined
  let activeMenuWorkspaceId: string | undefined
  let activeMenuKind: ActiveMenuKind | undefined
  let activeFilterTrigger: HTMLElement | undefined
  let suppressFilterTrigger = false
  let menuContextPending = false
  let showHiddenWorkspaces = false
  let menuRescanTimer: ReturnType<typeof globalThis.setTimeout> | undefined
  let knownNativeMenus = new Set<HTMLElement>()
  let hasHiddenNodes = false
  let hasVisibilityEntries = false
  let forceRestoreHidden = true
  const hiddenContainers = new Set<HTMLElement>()
  const boundFilterTriggers = new Map<HTMLElement, () => void>()
  let findFilterTrigger = true
  const boundWorkspaceMenuTriggers = new Map<HTMLElement, () => void>()
  let changeSequence = 0
  const menuWorkspaceIds = new WeakMap<HTMLElement, string>()

  const persist = options.onHiddenWorkspaceIdsChange
  const updateVisibility = (workspaceId: string, hidden: boolean): void => {
    const previous = [...hiddenWorkspaceIds]
    const change = ++changeSequence
    const next = new Set(previous)
    if (hidden) next.add(workspaceId)
    else next.delete(workspaceId)
    const normalized = normalizeIds([...next])
    hiddenWorkspaceIds = new Set(normalized)
    scheduleScan()
    if (persist === undefined) return
    Promise.resolve(persist(normalized)).catch(() => {
      if (change !== changeSequence) return
      hiddenWorkspaceIds = new Set(previous)
      scheduleScan()
    })
  }
  const contextMenuDispose = options.contextMenus?.register({
    id: 'codingns.workspace-visibility.hide',
    target: 'workspace',
    order: 400,
    resolve: (value) => {
      const workspaceId = typeof (value as { workspaceId?: unknown })?.workspaceId === 'string'
        ? (value as { workspaceId: string }).workspaceId : ''
      if (workspaceId === '') return []
      return [{
        id: 'hide',
        label: t('workspaceVisibility.hide'),
        run: () => { updateVisibility(workspaceId, true) },
      }]
    },
  })

  const refreshData = async (): Promise<void> => {
    if (disposed || options.readNativeWorkspaceSnapshot?.() !== undefined) return
    if (loading !== undefined) {
      await loading
      return
    }
    loading = loadWorkspaceRecords(remote).then((next) => {
      if (disposed) return
      fallbackWorkspaces = next
      scan()
    }).catch(() => undefined).finally(() => {
      loading = undefined
    })
    await loading
  }

  const scan = (): void => {
    if (disposed || dom === undefined) return
    observer?.disconnect()
    try {
      const runRestoreCheck = forceRestoreHidden
      forceRestoreHidden = false
      if (!showHiddenWorkspaces && (hasVisibilityEntries || runRestoreCheck)) {
        removeVisibilityEntries(dom)
        hasVisibilityEntries = false
      }
      const allowMenuFallback = menuContextPending || activeMenuKind !== undefined || knownNativeMenus.size > 0
      const needHeaderScan = options.contextMenus === undefined
        || hiddenWorkspaceIds.size > 0
        || hasHiddenNodes
        || showHiddenWorkspaces
        || allowMenuFallback
      const workspaces = needHeaderScan
        ? (options.readNativeWorkspaceSnapshot?.()?.items ?? fallbackWorkspaces)
        : fallbackWorkspaces
      const headers = needHeaderScan ? findWorkspaceHeaders(dom) : []
      const workspaceIdCache = new Map<Element, string | undefined>()
      const resolveCachedWorkspaceId = (element: Element): string | undefined => {
        if (workspaceIdCache.has(element)) return workspaceIdCache.get(element)
        const id = resolveWorkspaceId(element)
        workspaceIdCache.set(element, id)
        return id
      }
      const workspaceIds = new Set(workspaces.map((workspace) => workspace.workspaceId))
      const desiredHiddenContainers = new Set<HTMLElement>()
      for (const header of headers) {
        const workspaceId = resolveCachedWorkspaceId(header)
        if (workspaceId === undefined) continue
        workspaceIds.add(workspaceId)
        if (options.contextMenus === undefined) bindWorkspaceMenuTriggers(header, workspaceId, boundWorkspaceMenuTriggers, () => {
          activeMenuWorkspaceId = workspaceId
          activeFilterTrigger = undefined
          activeMenuKind = 'workspace'
          menuContextPending = true
          // 菜单由 DSH 在点击事件后异步挂载到 Portal；在事件队列结束后再扫描，
          // 避免在宿主菜单尚未完成打开时同步改写它的 DOM。
          scheduleScan()
          scheduleMenuRescan()
        })
        if (hiddenWorkspaceIds.has(workspaceId)) {
          const hiddenContainer = narrowWorkspaceContainer(header, workspaceId, resolveCachedWorkspaceId)
          desiredHiddenContainers.add(hiddenContainer)
          hiddenContainers.add(hiddenContainer)
          markWorkspaceHidden(hiddenContainer, workspaceId)
        }
      }
      if (hasHiddenNodes || hiddenContainers.size > 0 || desiredHiddenContainers.size > 0 || runRestoreCheck) {
        for (const tracked of [...hiddenContainers]) {
          if (!desiredHiddenContainers.has(tracked)) {
            if (tracked.hasAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE)) restoreHiddenWorkspaceNode(tracked)
            hiddenContainers.delete(tracked)
          }
        }
        restoreUnneededHiddenWorkspaceNodes(dom, desiredHiddenContainers)
        hasHiddenNodes = desiredHiddenContainers.size > 0
      }
      for (const [trigger, listener] of [...boundFilterTriggers]) {
        if (!isNodeInDocument(dom, trigger)) {
          trigger.removeEventListener?.('click', listener)
          trigger.removeAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE)
          boundFilterTriggers.delete(trigger)
          findFilterTrigger = true
        }
      }
      if (findFilterTrigger) {
        findFilterTrigger = false
        bindWorkspaceFilterTriggers(dom, boundFilterTriggers, (trigger) => {
          if (suppressFilterTrigger) return
          activeFilterTrigger = trigger
          // 筛选菜单不属于某个工作区；清掉上一次工作区菜单留下的 ID，
          // 避免筛选菜单关闭后再次打开时沿用旧上下文。
          activeMenuWorkspaceId = undefined
          activeMenuKind = 'filter'
          menuContextPending = true
          scheduleScan()
          scheduleMenuRescan()
        })
      }
      const menus = findWorkspaceMenus(dom, allowMenuFallback)
      knownNativeMenus = new Set(menus)
      // 操作栏里误挂的“显示隐藏的工作区”不在菜单节点内，每次扫描都清掉。
      removeStrayFilterActions(dom)
      // 只有刚由工作区/筛选触发器打开的这一轮，才允许使用 activeMenuWorkspaceId
      // 作为 Portal 菜单的归属回退。设置菜单等其他 Portal 不能继承上一次工作区上下文。
      // 仍在测量、尚未可见的 Portal 不能消耗这次上下文，否则可见后的那一次扫描
      // 不会再把筛选项放进真正的菜单。
      const menuContextFresh = menuContextPending
      if (menus.some(isVisibleMenu)) menuContextPending = false
      // Portal 可能暂时同时保留多个菜单节点，点击事件的上下文也可能因宿主
      // 重渲染丢失。以最后一个可见菜单为准，避免把筛选项错注入工作区菜单。
      const currentMenu = [...menus].reverse().find(isVisibleMenu)
      const currentMenuKind = currentMenu === undefined
        ? activeMenuKind
        : (isWorkspaceFilterMenu(currentMenu) ? 'filter' : 'workspace')
      const filterContextFresh = menuContextFresh && activeMenuKind === 'filter'
      const filterMenus = currentMenuKind === 'filter'
        ? selectFilterMenus(menus, menuWorkspaceIds, activeMenuWorkspaceId, filterContextFresh)
        : []
      const currentMenuOwnsFilterAction = currentMenu !== undefined
        && currentMenu.querySelector(`[${WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE}]`) !== null
      if (currentMenuKind === 'filter' && (filterContextFresh || currentMenuOwnsFilterAction)) {
        injectFilterMenuAction(dom, filterMenus, showHiddenWorkspaces, () => {
          showHiddenWorkspaces = !showHiddenWorkspaces
          scheduleScan()
        }, (menu) => closeFilterMenu(activeFilterTrigger, menu, () => {
          suppressFilterTrigger = true
          return () => { suppressFilterTrigger = false }
        }), t)
      } else if (options.contextMenus === undefined) {
        injectWorkspaceMenuActions(selectWorkspaceMenus(menus, menuContextFresh, menuWorkspaceIds), dom, menuContextFresh ? activeMenuWorkspaceId : undefined, workspaceIds, menuWorkspaceIds, (workspaceId) => updateVisibility(workspaceId, true), t)
      }
      // 点击触发器与 Portal 菜单挂载不是同一个同步阶段。菜单尚未出现时
      // 必须保留上下文，否则后续 MutationObserver 扫描无法判断这是筛选菜单。
      if (menus.length === 0 && !menuContextPending) {
        activeMenuWorkspaceId = undefined
        activeMenuKind = undefined
        activeFilterTrigger = undefined
      }
      if (showHiddenWorkspaces) {
        injectHiddenWorkspaceFooter(dom, headers, workspaces, hiddenWorkspaceIds, (workspaceId) => updateVisibility(workspaceId, false), t)
        hasVisibilityEntries = true
      }
    } finally {
      if (!disposed && observer !== undefined && dom.documentElement !== null) {
        observer.observe(dom.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] })
      }
    }
  }

  const scheduleScan = (mutations: readonly MutationRecord[] = []): void => {
    if (disposed) return
    // 工具栏可与树分批提交；即使已排队也要保留这次查找与残留恢复请求。
    if (!findFilterTrigger) {
      findFilterTrigger = [...boundFilterTriggers.keys()].some(trigger => !isNodeInDocument(dom, trigger))
        || (boundFilterTriggers.size === 0 && (mutations.length === 0 || mutations.some(mayAddFilterTrigger)))
    }
    const reinsertedHidden = mutations.some((mutation) => (
      mutation.type === 'childList' && hasReinsertedHiddenNode(mutation.addedNodes)
    ))
    if (reinsertedHidden) forceRestoreHidden = true
    if (scanQueued) return
    // 展开恢复列表也使用 aria-expanded；忽略插件自身的属性变化，避免每次
    // 点击列表都被观察器重建成收起状态。
    if (mutations.length > 0 && !reinsertedHidden && mutations.every((mutation) => (
      isVisibilityMutation(mutation.target) || isNativeMenuMutation(mutation.target, knownNativeMenus)
    ))) return
    const watchTree = options.contextMenus === undefined
      || hiddenWorkspaceIds.size > 0
      || hasHiddenNodes
      || showHiddenWorkspaces
    if (!findFilterTrigger && !reinsertedHidden && mutations.length > 0 && !hasRelevantVisibilityMutation(
      mutations,
      menuContextPending || activeMenuKind !== undefined || knownNativeMenus.size > 0,
      options.contextMenus === undefined,
      watchTree,
    )) return
    scanQueued = true
    queueMicrotask(() => {
      scanQueued = false
      scan()
    })
  }

  const scheduleMenuRescan = (): void => {
    if (menuRescanTimer !== undefined) globalThis.clearTimeout(menuRescanTimer)
    menuRescanTimer = globalThis.setTimeout(() => {
      menuRescanTimer = undefined
      scheduleScan()
    }, 50)
  }

  const observer = dom === undefined || Observer === undefined
    ? undefined
    : new Observer(scheduleScan)
  if (observer !== undefined && dom !== undefined) {
    observer.observe(dom.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] })
  }

  scan()
  void refreshData()

  return {
    refresh() {
      forceRestoreHidden = true
      scheduleScan()
      void refreshData()
    },
    setHiddenWorkspaceIds(ids) {
      changeSequence += 1
      hiddenWorkspaceIds = new Set(normalizeIds(ids))
      forceRestoreHidden = true
      scheduleScan()
    },
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      if (menuRescanTimer !== undefined) globalThis.clearTimeout(menuRescanTimer)
      knownNativeMenus = new Set()
      for (const [trigger, listener] of boundFilterTriggers) {
        trigger.removeEventListener?.('click', listener)
        trigger.removeAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE)
      }
      boundFilterTriggers.clear()
      for (const [trigger, listener] of boundWorkspaceMenuTriggers) {
        trigger.removeEventListener?.('click', listener)
        trigger.removeAttribute('data-codingns-hidden-menu-bound')
      }
      boundWorkspaceMenuTriggers.clear()
      for (const tracked of hiddenContainers) {
        if (tracked.hasAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE)) restoreHiddenWorkspaceNode(tracked)
      }
      hiddenContainers.clear()
      if (dom !== undefined) {
        clearHiddenWorkspaceNodes(dom)
        removeVisibilityEntries(dom)
        removeMenuEntries(dom)
      }
      contextMenuDispose?.()
    },
  }
}

function isVisibilityMutation(target: Node): boolean {
  return typeof Element !== 'undefined' && target instanceof Element
    && (target.closest(`[${WORKSPACE_SESSION_HIDDEN_LIST_ATTRIBUTE}]`) !== null
      || target.closest(`[${WORKSPACE_SESSION_HIDDEN_MENU_ATTRIBUTE}]`) !== null)
}

function isNativeMenuMutation(target: Node, knownMenus: ReadonlySet<HTMLElement>): boolean {
  return typeof Element !== 'undefined'
    && target instanceof Element
    && (target.closest('[role="menu"], [role="listbox"], [data-menu-content], [data-radix-menu-content]') !== null
      || [...knownMenus].some((menu) => menu.contains(target)))
}

function normalizeIds(ids: readonly string[]): string[] {
  return [...new Set(ids.flatMap((value) => {
    const normalized = typeof value === 'string' ? value.trim() : ''
    return normalized === '' ? [] : [normalized]
  }))]
}

function bindWorkspaceMenuTriggers(
  header: HTMLElement,
  workspaceId: string,
  boundTriggers: Map<HTMLElement, () => void>,
  rememberWorkspace: () => void,
): void {
  const elements = [header, ...header.querySelectorAll<HTMLElement>('button,[role="button"]')]
  for (const element of elements) {
    if (element === header || !isWorkspaceMenuTrigger(element)) continue
    if (element.getAttribute('data-codingns-hidden-menu-bound') === workspaceId && boundTriggers.has(element)) continue
    const previous = boundTriggers.get(element)
    if (previous !== undefined) element.removeEventListener?.('click', previous)
    element.setAttribute('data-codingns-hidden-menu-bound', workspaceId)
    element.addEventListener('click', rememberWorkspace)
    boundTriggers.set(element, rememberWorkspace)
  }
}

function isWorkspaceMenuTrigger(element: HTMLElement): boolean {
  if (element.getAttribute(MENU_ATTRIBUTE) === 'menu') return true
  const label = `${element.textContent ?? ''} ${element.getAttribute('aria-label') ?? ''} ${element.title}`.replace(/\s+/gu, ' ')
  return WORKSPACE_MENU_PATTERN.test(label)
}

function mayAddFilterTrigger(record: MutationRecord): boolean {
  if (record.type !== 'childList' || isWorkspaceDecorationMutation(record)) return false
  const excluded = '[data-conversation-session], [data-sidebar-right-panel], .workbench-auxiliary, [role="tree"], [role="treeitem"]'
  if ((record.target as Element).closest?.(excluded)) return false
  for (const node of record.addedNodes ?? []) {
    if (!isElementLike(node) || node.closest?.(excluded)) continue
    if (node.tagName === 'BUTTON' || node.getAttribute?.('role') === 'button'
      || node.querySelector?.('button,[role="button"]') != null) return true
  }
  return false
}

function hasRelevantVisibilityMutation(
  mutations: readonly MutationRecord[],
  watchingMenus: boolean,
  bindMenuButtons: boolean,
  watchTree = true,
): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'attributes') {
      const target = mutation.target
      if (isElementLike(target) && target.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
      if (!isElementLike(target) || typeof target.getAttribute !== 'function') return true
      if ((watchTree && target.getAttribute('role') === 'treeitem')
        || target.getAttribute(MENU_ATTRIBUTE) === 'menu'
        || target.getAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE) === 'true'
        || target.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE) !== null) return true
      continue
    }
    if (mutation.type !== 'childList' || isWorkspaceDecorationMutation(mutation)) continue
    const target = isElementLike(mutation.target)
      ? mutation.target
      : (mutation.target as { parentElement?: Element | null } | null)?.parentElement ?? null
    if (target !== null && isInsideNonSidebarPane(target)) continue
    if (watchingMenus) return true
    const inRow = target?.closest?.('[role="treeitem"]') != null
    if (!watchTree && (inRow || target?.closest?.('[role="tree"]') != null)) continue
    if (!inRow && target !== null && isSidebarOrMenuContext(target, watchTree)) return true
    if (hasVisibilityRelevantNodes(mutation.addedNodes, inRow && bindMenuButtons, watchTree)
      || hasVisibilityRelevantNodes(mutation.removedNodes, inRow && bindMenuButtons, watchTree)) return true
  }
  return false
}

/** 即使当前未启用树观察，若外部把带残留隐藏属性的节点插回树中仍需恢复其可见性。 */
function hasReinsertedHiddenNode(nodes: NodeList | readonly Node[] | undefined): boolean {
  if (nodes === undefined || nodes.length === 0) return false
  for (const node of nodes) {
    if (!isElementLike(node)) continue
    if (typeof node.getAttribute === 'function' && node.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE) !== null) return true
    if (typeof node.querySelector === 'function' && node.querySelector(`[${WORKSPACE_SESSION_HIDDEN_ATTRIBUTE}]`) !== null) return true
  }
  return false
}

function isElementLike(node: unknown): node is Element {
  return typeof node === 'object' && node !== null && (
    (node as { nodeType?: unknown }).nodeType === 1
    || typeof (node as { tagName?: unknown }).tagName === 'string'
  )
}

function isInsideNonSidebarPane(element: Element): boolean {
  if (typeof element.closest !== 'function') return false
  if (element.closest('[data-sidebar-right-panel], .workbench-auxiliary') != null) return true
  if (element.closest('[role="tree"], [role="menu"], [role="listbox"], [data-menu-content], [data-radix-menu-content]') !== null) return false
  return element.closest('[data-conversation-session]') !== null
}

function isSidebarOrMenuContext(element: Element, watchTree = true): boolean {
  if (typeof element.closest !== 'function') return true
  const selector = watchTree
    ? '[role="tree"], [role="treeitem"], [role="menu"], [role="listbox"], [data-menu-content], [data-radix-menu-content]'
    : '[role="menu"], [role="listbox"], [data-menu-content], [data-radix-menu-content]'
  return element.closest(selector) !== null
}

const VISIBILITY_MENU_ONLY_SELECTOR = `[role="menu"], [role="listbox"], [data-menu-content], [data-radix-menu-content], [${WORKSPACE_SESSION_HIDDEN_ATTRIBUTE}], [${WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE}]`
const VISIBILITY_RELEVANT_NODE_SELECTOR = `[role="tree"], [role="treeitem"], ${VISIBILITY_MENU_ONLY_SELECTOR}`

function hasVisibilityRelevantNodes(nodes: NodeList | readonly Node[] | undefined, checkButtons: boolean, watchTree = true): boolean {
  if (nodes === undefined || nodes.length === 0) return false
  const selector = watchTree ? VISIBILITY_RELEVANT_NODE_SELECTOR : VISIBILITY_MENU_ONLY_SELECTOR
  for (const node of nodes) {
    if (!isElementLike(node) || node.matches?.('[data-sidebar-right-panel], .workbench-auxiliary')) continue
    if (typeof node.getAttribute === 'function') {
      const role = node.getAttribute('role')
      if ((watchTree && (role === 'tree' || role === 'treeitem')) || role === 'menu' || role === 'listbox'
        || node.getAttribute('data-menu-content') !== null
        || node.getAttribute('data-radix-menu-content') !== null
        || node.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE) !== null
        || node.getAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE) !== null
        || node.getAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE) === 'true') return true
    }
    if (typeof node.querySelector === 'function') {
      if (node.querySelector(selector) !== null) return true
      if (node.querySelector(`[${WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE}]`) !== null) return true
    }
    if (checkButtons) {
      if ((node.tagName === 'BUTTON' || node.getAttribute('role') === 'button') && isWorkspaceMenuTrigger(node as HTMLElement)) return true
      for (const button of node.querySelectorAll?.<HTMLElement>('button,[role="button"]') ?? []) {
        if (isWorkspaceMenuTrigger(button)) return true
      }
    }
  }
  return false
}

function bindWorkspaceFilterTriggers(
  dom: Pick<Document, 'querySelectorAll'>,
  boundTriggers: Map<HTMLElement, () => void>,
  rememberFilter: (trigger: HTMLElement) => void,
): void {
  for (const element of dom.querySelectorAll<HTMLElement>('button,[role="button"]')) {
    if (element.closest?.('[data-conversation-session], [data-sidebar-right-panel]')) continue
    if (!isWorkspaceFilterTrigger(element)) continue
    if (element.getAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE) === 'true' && boundTriggers.has(element)) continue
    const previous = boundTriggers.get(element)
    if (previous !== undefined) element.removeEventListener?.('click', previous)
    const listener = (): void => rememberFilter(element)
    element.setAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_BOUND_ATTRIBUTE, 'true')
    element.addEventListener('click', listener)
    boundTriggers.set(element, listener)
  }
}

function isWorkspaceFilterTrigger(element: HTMLElement): boolean {
  const label = `${element.textContent ?? ''} ${element.getAttribute('aria-label') ?? ''} ${element.title}`.replace(/\s+/gu, ' ')
  return WORKSPACE_FILTER_PATTERN.test(label)
}

/**
 * 筛选按钮和它的提示文字都在标题行里。标题行、操作按钮栏因此也会带上
 * “视图选项”，但不能把它们当成展开后的筛选菜单。
 */
function containsFilterTrigger(element: HTMLElement): boolean {
  return [...element.querySelectorAll<HTMLElement>('button,[role="button"]')].some((button) => {
    if (button.getAttribute('role') === 'menuitem' || button.getAttribute('role') === 'menuitemcheckbox') return false
    const label = `${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''} ${button.title}`.replace(/\s+/gu, ' ')
    return WORKSPACE_FILTER_TOOLBAR_PATTERN.test(label)
  })
}

function findWorkspaceMenus(dom: Pick<Document, 'querySelectorAll'>, allowFallback = false): HTMLElement[] {
  const explicit = [...dom.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"], [data-menu-content], [data-radix-menu-content]')]
  if (explicit.length > 0 || !allowFallback) return explicit
  // 某些 DSH 构建不会给 Portal 菜单设置 role。只在用户刚打开工作区/筛选菜单时
  // 才启用回退聚合，并跳过页面根容器、工作区树和长对话流，避免读取整棵消息树文本。
  const itemSelector = 'button,[role="menuitem"],[role="menuitemcheckbox"]'
  const counts = new Map<HTMLElement, number>()
  for (const item of dom.querySelectorAll<HTMLElement>(itemSelector)) {
    let current = item.parentElement
    for (let depth = 0; depth < 8 && current !== null; depth += 1, current = current.parentElement) {
      if (isNonMenuContainer(current)) break
      counts.set(current, (counts.get(current) ?? 0) + 1)
    }
  }
  const candidates = [...counts.keys()].filter((element) => {
    const count = counts.get(element) ?? 0
    return count >= 3
      && count <= 40
      && isWorkspaceFilterMenu(element)
      && !containsFilterTrigger(element)
  })
  return candidates.filter((element) => !candidates.some((other) => other !== element && element.contains(other)))
}

function isNonMenuContainer(element: HTMLElement): boolean {
  if (element.tagName === 'HTML' || element.tagName === 'BODY' || element.tagName === 'MAIN') return true
  if (element.getAttribute('role') === 'tree') return true
  return element.hasAttribute('data-conversation-session') || element.hasAttribute('data-sidebar-right-panel')
}

/**
 * 菜单 Portal 在关闭时可能短暂保留旧节点。先过滤不可见节点，再按菜单内容
 * 区分筛选菜单和工作区操作菜单，避免旧筛选菜单抢走当前工作区菜单的注入目标。
 */
function selectFilterMenus(
  menus: readonly HTMLElement[],
  menuWorkspaceIds: WeakMap<HTMLElement, string>,
  activeWorkspaceId: string | undefined,
  allowUnidentified: boolean,
): HTMLElement[] {
  // 隐藏的 Portal 旧节点不能作为回退目标，否则筛选动作会重新挂到已经关闭的菜单。
  const visible = menus.filter(isVisibleMenu)
  const candidates = visible.filter((menu) => isWorkspaceFilterMenu(menu) && !containsFilterTrigger(menu))
  const owned = candidates.filter((menu) => menu.querySelector(`[${WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE}]`) !== null)
  if (owned.length > 0) return [owned[owned.length - 1]!]
  if (allowUnidentified && candidates.length > 0) return [candidates[candidates.length - 1]!]
  if (!allowUnidentified) return []
  const fallback = visible.filter((menu) => (
    !containsFilterTrigger(menu)
      && menuWorkspaceIds.get(menu) === undefined
      && (activeWorkspaceId === undefined || resolveWorkspaceId(menu) !== activeWorkspaceId)
      && menu.querySelector(`[${WORKSPACE_SESSION_HIDDEN_MENU_ATTRIBUTE}]`) === null
  ))
  return fallback.length > 0 ? [fallback[fallback.length - 1]!] : []
}

function selectWorkspaceMenus(
  menus: readonly HTMLElement[],
  allowUnidentified: boolean,
  menuWorkspaceIds: WeakMap<HTMLElement, string>,
): HTMLElement[] {
  const visible = menus.filter(isVisibleMenu)
  const candidates = visible.filter((menu) => !isWorkspaceFilterMenu(menu) && (
    allowUnidentified
      || resolveWorkspaceId(menu) !== undefined
      || menuWorkspaceIds.get(menu) !== undefined
  ))
  return candidates.length > 0 ? [candidates[candidates.length - 1]!] : []
}

function isVisibleMenu(menu: HTMLElement): boolean {
  if (menu.hasAttribute('hidden') || menu.getAttribute('aria-hidden') === 'true' || menu.getAttribute('data-state') === 'closed') return false
  const style = menu.style
  return style.display !== 'none' && style.visibility !== 'hidden'
}

function isWorkspaceFilterMenu(element: HTMLElement): boolean {
  const label = `${element.textContent ?? ''} ${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`
  return WORKSPACE_FILTER_PATTERN.test(label)
}

/** 标题行里的副本不由 React 菜单持有，可以直接移除；菜单内的条目留给宿主卸载。 */
function removeStrayFilterActions(dom: Pick<Document, 'querySelectorAll'>): void {
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE}]`)) {
    const host = node.parentElement
    if (host !== null && isWorkspaceFilterMenu(host) && !containsFilterTrigger(host)) continue
    if (node.closest('[role="menu"], [role="listbox"], [data-menu-content], [data-radix-menu-content]') !== null) continue
    node.remove()
  }
}

function injectWorkspaceMenuActions(
  menus: readonly HTMLElement[],
  dom: Pick<Document, 'querySelectorAll' | 'createElement'>,
  activeWorkspaceId: string | undefined,
  workspaceIds: ReadonlySet<string>,
  menuWorkspaceIds: WeakMap<HTMLElement, string>,
  onHide: (workspaceId: string) => void,
  t: CodingNsTranslator,
): void {
  for (const menu of menus) {
    for (const stale of menu.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE}]`)) stale.remove()
    const workspaceId = activeWorkspaceId ?? resolveWorkspaceId(menu) ?? menuWorkspaceIds.get(menu)
    if (workspaceId === undefined) continue
    if (!workspaceIds.has(workspaceId)) continue
    menuWorkspaceIds.set(menu, workspaceId)
    const existing = menu.querySelector<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_MENU_ATTRIBUTE}]`)
    if (existing?.getAttribute(WORKSPACE_SESSION_HIDDEN_MENU_WORKSPACE_ATTRIBUTE) === workspaceId) continue
    existing?.remove()
    const action = dom.createElement('button')
    action.type = 'button'
    action.setAttribute('role', 'menuitem')
    action.setAttribute(WORKSPACE_SESSION_HIDDEN_MENU_ATTRIBUTE, '')
    action.setAttribute(WORKSPACE_SESSION_HIDDEN_MENU_WORKSPACE_ATTRIBUTE, workspaceId)
    action.setAttribute('aria-label', t('workspaceVisibility.hide'))
    applyNativeMenuItemStyle(action, menu)
    action.textContent = t('workspaceVisibility.hide')
    const actionIcon = createHiddenIcon(dom)
    action.insertBefore(actionIcon, action.firstChild)
    action.addEventListener('click', () => {
      // 先让 DSH 完成原生菜单的 click 处理，再修改工作区 DOM；同步扫描会
      // 与宿主 React 菜单的提交阶段竞争，表现为点击后整个页面卡住。
      globalThis.setTimeout(() => {
        onHide(workspaceId)
      }, 0)
    })
    menu.appendChild(action)
  }
}

function injectFilterMenuAction(
  dom: Pick<Document, 'querySelectorAll' | 'createElement'>,
  menus: readonly HTMLElement[],
  checked: boolean,
  onChange: () => void,
  onClose: (menu: HTMLElement) => void,
  t: CodingNsTranslator,
): void {
  // 没有可读文本时，Portal 最近追加的菜单就是当前视图菜单；避免把选项
  // 错注入到页面中其他仍然存在的菜单。包含筛选按钮的标题行和操作栏不是菜单。
  const menu = menus.find((candidate) => isWorkspaceFilterMenu(candidate) && !containsFilterTrigger(candidate))
    ?? [...menus].reverse().find((candidate) => !containsFilterTrigger(candidate))
  if (menu === undefined) return
  for (const stale of menu.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_MENU_ATTRIBUTE}]`)) stale.remove()
  const existing = menu.querySelector<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE}]`)
  if (existing !== null) {
    existing.setAttribute('aria-checked', String(checked))
    updateFilterMenuCheckmark(dom, existing, checked)
    return
  }
  const action = dom.createElement('button')
  action.type = 'button'
  // DSH 菜单只会把 role=menuitem 视为可选择并在点击后正确收起；
  // aria-checked 仍保留筛选项的选中语义。
  action.setAttribute('role', 'menuitem')
  action.setAttribute('aria-checked', String(checked))
  action.setAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE, '')
  action.setAttribute('aria-label', t('workspaceVisibility.showHidden'))
  applyNativeMenuItemStyle(action, menu)
  action.textContent = t('workspaceVisibility.showHidden')
  const actionIcon = createHiddenIcon(dom)
  action.insertBefore(actionIcon, action.firstChild)
  updateFilterMenuCheckmark(dom, action, checked)
  action.addEventListener('click', () => {
    globalThis.setTimeout(() => {
      onChange()
      // Portal 菜单由 DSH React 持有，不能直接 remove()，否则 React 后续
      // 卸载时会对同一节点再次 removeChild 并抛出 NotFoundError。
      onClose(menu)
    }, 0)
  })
  menu.appendChild(action)
}

function closeFilterMenu(
  trigger: HTMLElement | undefined,
  menu: HTMLElement,
  suppressTrigger: () => () => void,
): void {
  if (trigger === undefined || !isDomNodeConnected(menu) || typeof trigger.click !== 'function') return
  const release = suppressTrigger()
  try {
    trigger.click()
  } finally {
    release()
  }
}

function isDomNodeConnected(node: HTMLElement): boolean {
  if (typeof node.isConnected === 'boolean') return node.isConnected
  return node.parentElement !== null
}

function isNodeInDocument(dom: Document | undefined, node: HTMLElement): boolean {
  if (typeof node.isConnected === 'boolean') return node.isConnected
  const root = dom?.documentElement ?? dom?.body ?? null
  if (root !== null && typeof root.contains === 'function') return root.contains(node)
  return node.parentElement !== null
}

function updateFilterMenuCheckmark(
  dom: Pick<Document, 'createElement'>,
  action: HTMLElement,
  checked: boolean,
): void {
  const existing = action.querySelector<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_FILTER_CHECK_ATTRIBUTE}]`)
  if (!checked) {
    existing?.remove()
    return
  }
  if (existing !== null) return
  const check = createCheckIcon(dom)
  check.setAttribute(WORKSPACE_SESSION_HIDDEN_FILTER_CHECK_ATTRIBUTE, '')
  action.appendChild(check)
}

function applyNativeMenuItemStyle(action: HTMLElement, menu: HTMLElement): void {
  const reference = menu.querySelector<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"], button')
  if (reference !== null && reference.className !== '') {
    action.className = reference.className
    return
  }
  Object.assign(action.style, menuItemStyle)
}

function injectHiddenWorkspaceFooter(
  dom: Pick<Document, 'body' | 'querySelectorAll' | 'createElement'>,
  headers: readonly HTMLElement[],
  workspaces: readonly Pick<WorkspaceRecord, 'workspaceId' | 'title' | 'path'>[],
  hiddenWorkspaceIds: ReadonlySet<string>,
  onRestore: (workspaceId: string) => void,
  t: CodingNsTranslator,
): void {
  const recordsById = new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace]))
  for (const header of headers) {
    const workspaceId = resolveWorkspaceId(header)
    if (workspaceId !== undefined && !recordsById.has(workspaceId)) {
      recordsById.set(workspaceId, { workspaceId, title: workspaceId })
    }
  }
  // 新近隐藏的工作区排在前面，恢复入口更符合用户刚刚完成的操作顺序。
  const hidden = [...hiddenWorkspaceIds].reverse().flatMap((workspaceId) => {
    const workspace = recordsById.get(workspaceId)
    return workspace === undefined ? [] : [workspace]
  })
  const host = findWorkspaceListContainer(dom, headers)
  const existing = dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_LIST_ATTRIBUTE}]`)[0] ?? null
  if (hidden.length === 0 || host === null) {
    existing?.remove()
    return
  }
  const state = hidden.map((workspace) => `${workspace.workspaceId}\u0000${workspace.title}\u0000${workspace.path ?? ''}`).join('\u0001')
  if (existing !== null
    && existing.parentElement === host
    && existing.getAttribute(WORKSPACE_SESSION_HIDDEN_LIST_STATE_ATTRIBUTE) === state) return
  existing?.remove()
  const entry = dom.createElement('div')
  entry.setAttribute(WORKSPACE_SESSION_HIDDEN_LIST_ATTRIBUTE, '')
  entry.setAttribute(WORKSPACE_SESSION_HIDDEN_LIST_STATE_ATTRIBUTE, state)
  Object.assign(entry.style, footerStyle)
  const toggle = dom.createElement('button')
  toggle.type = 'button'
  toggle.setAttribute('aria-expanded', 'false')
  toggle.setAttribute('aria-label', t('workspaceVisibility.hiddenCount', { count: hidden.length }))
  Object.assign(toggle.style, menuItemStyle)
  toggle.textContent = t('workspaceVisibility.hiddenCount', { count: hidden.length })
  const toggleIcon = createHiddenIcon(dom)
  toggle.insertBefore(toggleIcon, toggle.firstChild)
  const list = dom.createElement('div')
  list.hidden = true
  Object.assign(list.style, { display: 'none', flexDirection: 'column', gap: '2px', marginTop: '2px' })
  for (const workspace of hidden) {
    const restore = dom.createElement('button')
    restore.type = 'button'
    restore.setAttribute('role', 'menuitem')
    restore.setAttribute('aria-label', t('workspaceVisibility.restore', { title: workspace.title }))
    restore.textContent = workspace.title
    restore.title = workspace.path ?? workspace.workspaceId
    Object.assign(restore.style, menuItemStyle, { paddingLeft: '28px' })
    restore.addEventListener('click', () => onRestore(workspace.workspaceId))
    list.appendChild(restore)
  }
  toggle.addEventListener('click', () => {
    const expanded = toggle.getAttribute('aria-expanded') === 'true'
    toggle.setAttribute('aria-expanded', expanded ? 'false' : 'true')
    list.hidden = expanded
    list.style.display = expanded ? 'none' : 'flex'
  })
  entry.append(toggle, list)
  host.appendChild(entry)
}

function createHiddenIcon(dom: Pick<Document, 'createElement'>): Node {
  const createElementNS = (dom as Document).createElementNS
  if (typeof createElementNS === 'function') {
    const icon = createElementNS.call(dom, 'http://www.w3.org/2000/svg', 'svg') as SVGSVGElement
    icon.setAttribute('width', '16')
    icon.setAttribute('height', '16')
    icon.setAttribute('viewBox', '0 0 24 24')
    icon.setAttribute('fill', 'none')
    icon.setAttribute('stroke', 'currentColor')
    icon.setAttribute('stroke-width', '1.8')
    icon.setAttribute('stroke-linecap', 'round')
    icon.setAttribute('stroke-linejoin', 'round')
    icon.setAttribute('aria-hidden', 'true')
    const path = createElementNS.call(dom, 'http://www.w3.org/2000/svg', 'path') as SVGPathElement
    path.setAttribute('d', 'M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 4.2A10.7 10.7 0 0 1 12 4c5 0 9 4 10 8-.4 1.5-1.2 2.8-2.2 3.9M6.1 6.1C4.5 7.2 3.3 8.8 2 12c1 4 5 8 10 8 1 0 2-.2 2.9-.5')
    icon.append(path)
    Object.assign(icon.style, hiddenIconStyle)
    return icon
  }
  const icon = dom.createElement('span')
  icon.textContent = '⊘'
  icon.setAttribute('aria-hidden', 'true')
  Object.assign(icon.style, hiddenIconStyle)
  return icon
}

function createCheckIcon(dom: Pick<Document, 'createElement'>): Element {
  const createElementNS = (dom as Document).createElementNS
  if (typeof createElementNS === 'function') {
    const icon = createElementNS.call(dom, 'http://www.w3.org/2000/svg', 'svg') as SVGSVGElement
    icon.setAttribute('width', '16')
    icon.setAttribute('height', '16')
    icon.setAttribute('viewBox', '0 0 16 16')
    icon.setAttribute('fill', 'none')
    icon.setAttribute('stroke', 'currentColor')
    icon.setAttribute('stroke-width', '1.5')
    icon.setAttribute('stroke-linecap', 'round')
    icon.setAttribute('stroke-linejoin', 'round')
    icon.setAttribute('aria-hidden', 'true')
    const path = createElementNS.call(dom, 'http://www.w3.org/2000/svg', 'path') as SVGPathElement
    path.setAttribute('d', 'm3 8 3 3 7-7')
    icon.append(path)
    Object.assign(icon.style, checkIconStyle)
    return icon
  }
  const icon = dom.createElement('span')
  icon.textContent = '✓'
  icon.setAttribute('aria-hidden', 'true')
  Object.assign(icon.style, checkIconStyle)
  return icon
}

function markWorkspaceHidden(container: HTMLElement, workspaceId: string): void {
  if (container.getAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE) === workspaceId
    && container.hidden === true
    && container.style.display === 'none') return
  if (!container.hasAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE)) {
    container.dataset.codingnsHiddenDisplay = container.style.display
    container.dataset.codingnsHiddenValue = container.hidden ? 'true' : 'false'
  }
  container.setAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE, workspaceId)
  container.hidden = true
  container.style.display = 'none'
}

function narrowWorkspaceContainer(
  header: HTMLElement,
  workspaceId: string,
  resolveId: (element: Element) => string | undefined = resolveWorkspaceId,
): HTMLElement {
  const candidate = findWorkspaceContainer(header, workspaceId, resolveId)
  if (candidate === null) return header
  const nestedHeaders = candidate.querySelectorAll('[role="treeitem"][aria-expanded]').length
  const isBroadContainer = candidate.tagName === 'BODY'
    || candidate.tagName === 'HTML'
    || candidate.getAttribute('role') === 'tree'
    || nestedHeaders > 1
  return isBroadContainer ? closestWorkspaceContainer(header) : candidate
}

function closestWorkspaceContainer(header: HTMLElement): HTMLElement {
  const parent = header.parentElement
  if (parent === null
    || parent.tagName === 'BODY'
    || parent.tagName === 'HTML'
    || parent.getAttribute('role') === 'tree'
    || parent.querySelectorAll('[role="treeitem"][aria-expanded]').length > 1) return header
  return parent
}

function restoreHiddenWorkspaceNode(node: HTMLElement): void {
  const display = node.dataset.codingnsHiddenDisplay ?? ''
  const hidden = node.dataset.codingnsHiddenValue === 'true'
  node.hidden = hidden
  node.style.display = display
  delete node.dataset.codingnsHiddenDisplay
  delete node.dataset.codingnsHiddenValue
  node.removeAttribute(WORKSPACE_SESSION_HIDDEN_ATTRIBUTE)
}

function restoreUnneededHiddenWorkspaceNodes(
  dom: Pick<Document, 'querySelectorAll'>,
  desiredHiddenContainers: ReadonlySet<HTMLElement>,
): void {
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_ATTRIBUTE}]`)) {
    if (!desiredHiddenContainers.has(node)) restoreHiddenWorkspaceNode(node)
  }
}

function clearHiddenWorkspaceNodes(dom: Pick<Document, 'querySelectorAll'>): void {
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_ATTRIBUTE}]`)) {
    restoreHiddenWorkspaceNode(node)
  }
}

function removeVisibilityEntries(dom: Pick<Document, 'querySelectorAll'>): void {
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_LIST_ATTRIBUTE}]`)) node.remove()
}

function removeMenuEntries(dom: Pick<Document, 'querySelectorAll'>): void {
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_MENU_ATTRIBUTE}]`)) node.remove()
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_HIDDEN_FILTER_ATTRIBUTE}]`)) node.remove()
}

function findWorkspaceListContainer(
  dom: Pick<Document, 'body' | 'querySelectorAll'>,
  headers: readonly HTMLElement[],
): HTMLElement | null {
  const first = headers[0]
  if (first !== undefined) {
    let current: HTMLElement | null = first.parentElement
    // 只有一个工作区时，header 的直接父节点往往就是该工作区容器；
    // 再向上一层才能把恢复入口放到工作区列表本身，而不是隐藏容器内。
    if (headers.length === 1 && current?.getAttribute('role') !== 'tree') current = current?.parentElement ?? null
    for (let depth = 0; depth < 10 && current !== null; depth += 1) {
      if (current.getAttribute('role') === 'tree') return current
      if (headers.every((header) => current?.contains(header))) return current
      current = current.parentElement
    }
  }
  return dom.body ?? null
}

const menuItemStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  width: '100%',
  minHeight: '36px',
  boxSizing: 'border-box',
  padding: '6px 10px',
  border: '0',
  borderRadius: '6px',
  color: 'inherit',
  background: 'transparent',
  textAlign: 'left',
  cursor: 'pointer',
  fontFamily: 'inherit',
  fontSize: '14px',
  fontWeight: '400',
  lineHeight: '20px',
}

const hiddenIconStyle = {
  display: 'inline-flex',
  width: '16px',
  height: '16px',
  flex: '0 0 16px',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'currentColor',
  fontSize: '16px',
  lineHeight: '16px',
}

const checkIconStyle = {
  display: 'inline-flex',
  width: '16px',
  height: '16px',
  flex: '0 0 16px',
  marginLeft: 'auto',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'currentColor',
}

const footerStyle = {
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  boxSizing: 'border-box',
  marginTop: '4px',
  paddingTop: '4px',
  borderTop: '1px solid var(--dsw-alias-border-l3, rgba(128,128,128,.18))',
}
