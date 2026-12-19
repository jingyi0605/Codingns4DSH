import { ROLE_ACCENT_PALETTE, roleAvatarUrl, type SessionRoleSnapshot } from '../shared/contracts/agent-role.js'
import { providerVisual, type ProviderVisual } from './provider-icons.js'
import { sessionAdapterId, sessionRoleSnapshot, subscribeSessionAdapters } from './session-adapter-cache.js'
import { resolveDshSessionId } from './workspace-session-fiber.js'
import { resolveCodingNsTranslator, type CodingNsLocale } from './locale.js'

export const WORKSPACE_SESSION_ROW_SELECTOR = '[role="treeitem"]'
export const WORKSPACE_SESSION_LOGO_ATTRIBUTE = 'data-codingns-session-logo'

export interface WorkspaceSessionLogoDomController {
  /** 映射变化或测试场景可显式触发一次扫描。 */
  refresh(): void
  /** 断开观察器并移除当前文档中的所有插件节点。 */
  dispose(): void
}

export interface WorkspaceSessionLogoDomOptions {
  readonly document?: Document
  readonly MutationObserver?: typeof MutationObserver
  readonly adapterIdForSession?: (sessionId: string) => string | undefined
  readonly roleSnapshotForSession?: (sessionId: string) => SessionRoleSnapshot | undefined
  readonly visualForAdapter?: (adapterId: string | undefined) => ProviderVisual
  /** 某行当前按默认 DSH 显示时通知调用方；新建的外部 Agent 会话可能还没拿到绑定，需要补读。 */
  readonly onUnconfirmedSession?: (sessionId: string) => void
  /** DSH 语言运行时；只影响未知 Agent 兜底展示名的语言。 */
  readonly locale?: CodingNsLocale
}

/**
 * 为 DSH 0.1.6-alpha.2 会话行安装兼容注入器。
 *
 * 该版本没有 leading Slot，也没有把 sessionId 写进 DOM。这里仅读取 React
 * Fiber 上 `node.id`/`result.id` 两个已验证字段；任何不匹配都直接跳过。
 */
export function startWorkspaceSessionLogoDom(
  options: WorkspaceSessionLogoDomOptions = {},
): WorkspaceSessionLogoDomController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const Observer = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  // SessionStore 只记录显式选择；没有外部绑定时，DSH Registry 的权威默认值就是 dsh。
  const adapterIdForSession = options.adapterIdForSession
    ?? ((sessionId: string): string => sessionAdapterId(sessionId) ?? 'dsh')
  const roleSnapshotForSession = options.roleSnapshotForSession ?? sessionRoleSnapshot
  const t = resolveCodingNsTranslator(options.locale)
  const visualForAdapter = options.visualForAdapter ?? ((adapterId: string | undefined): ProviderVisual => providerVisual(adapterId, t))
  let disposed = false
  let scanQueued = false
  let fullScanPending = false
  const pendingRows = new Set<HTMLElement>()

  const scanRows = (rows: Iterable<HTMLElement>): void => {
    if (disposed || dom === undefined) return
    for (const row of rows) {
      if (row.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
      if (row.isConnected === false) continue
      const sessionId = resolveDshSessionId(row)
      if (sessionId === undefined) continue
      const adapterId = adapterIdForSession(sessionId)
      const roleSnapshot = roleSnapshotForSession(sessionId)
      const visual = roleSnapshot !== undefined
        ? {
            adapterId: `role:${roleSnapshot.slug}:${roleSnapshot.avatar}`,
            displayName: roleSnapshot.name,
            color: ROLE_ACCENT_PALETTE[roleSnapshot.accentColor]?.accent ?? '#5c7fa3',
            iconUrl: roleAvatarUrl(roleSnapshot.avatar),
          }
        : visualForAdapter(adapterId)
      upsertSessionLogo(row, sessionId, visual, dom, roleSnapshot !== undefined)
      if ((adapterId === undefined || adapterId === 'dsh') && roleSnapshot === undefined) options.onUnconfirmedSession?.(sessionId)
    }
  }

  const scan = (): void => {
    if (disposed || dom === undefined) return
    // DSH 原生工作区会话行和搜索结果都声明为 treeitem。只读这个稳定语义
    // 标记，禁止把对话区里的按钮、复制按钮或适配器选择按钮当成会话行。
    scanRows(dom.querySelectorAll<HTMLElement>(WORKSPACE_SESSION_ROW_SELECTOR))
  }

  const flushScan = (): void => {
    scanQueued = false
    if (disposed || dom === undefined) {
      fullScanPending = false
      pendingRows.clear()
      return
    }
    if (fullScanPending) {
      fullScanPending = false
      pendingRows.clear()
      scan()
      return
    }
    if (pendingRows.size === 0) return
    const rows = [...pendingRows]
    pendingRows.clear()
    scanRows(rows)
  }

  const enqueueFlush = (): void => {
    if (disposed || scanQueued) return
    scanQueued = true
    queueMicrotask(flushScan)
  }

  const scheduleScan = (): void => {
    if (disposed) return
    fullScanPending = true
    pendingRows.clear()
    enqueueFlush()
  }

  const onMutations = (mutations: readonly MutationRecord[]): void => {
    if (disposed) return
    if (mutations.length === 0) {
      scheduleScan()
      return
    }
    const collected = collectAffectedSessionRows(mutations)
    if (collected === 'full') {
      scheduleScan()
      return
    }
    if (collected.size === 0) return
    if (!fullScanPending) {
      for (const row of collected) pendingRows.add(row)
    }
    enqueueFlush()
  }

  const observer = dom === undefined || Observer === undefined
    ? undefined
    : new Observer(onMutations)
  if (observer !== undefined && dom !== undefined) {
    observer.observe(dom.documentElement, { childList: true, subtree: true })
  }
  const unsubscribe = subscribeSessionAdapters(scheduleScan)
  scan()

  return {
    refresh: scheduleScan,
    dispose() {
      if (disposed) return
      disposed = true
      fullScanPending = false
      pendingRows.clear()
      observer?.disconnect()
      unsubscribe()
      if (dom !== undefined) removeWorkspaceSessionLogos(dom)
    },
  }
}

function collectAffectedSessionRows(mutations: readonly MutationRecord[]): Set<HTMLElement> | 'full' {
  const rows = new Set<HTMLElement>()
  for (const mutation of mutations) {
    if (mutation.type !== 'childList') continue
    if (isLogoOnlyMutation(mutation)) continue
    const target = asElement(mutation.target)
    if (target !== null && isInsideNonTreePane(target)) continue
    if (target !== null) {
      if (typeof target.closest === 'function') {
        const closestRow = target.closest<HTMLElement>(WORKSPACE_SESSION_ROW_SELECTOR)
        if (closestRow !== null) rows.add(closestRow)
      } else if (typeof target.getAttribute === 'function') {
        if (target.getAttribute('role') === 'treeitem') rows.add(target as HTMLElement)
        else return 'full'
      } else {
        return 'full'
      }
    }
    for (const node of Array.from(mutation.addedNodes ?? [])) {
      const element = asElement(node)
      if (element === null || element.matches?.('[data-sidebar-right-panel], .workbench-auxiliary') || isLogoNode(element)) continue
      if (typeof element.getAttribute === 'function' && element.getAttribute('role') === 'treeitem') {
        rows.add(element as HTMLElement)
      }
      if (typeof element.querySelectorAll === 'function') {
        for (const nested of element.querySelectorAll<HTMLElement>(WORKSPACE_SESSION_ROW_SELECTOR)) rows.add(nested)
      } else if (typeof element.getAttribute !== 'function') {
        return 'full'
      }
    }
  }
  return rows
}

function asElement(node: unknown): Element | null {
  if (typeof node !== 'object' || node === null) return null
  if ((node as { nodeType?: unknown }).nodeType === 1 || typeof (node as { tagName?: unknown }).tagName === 'string') {
    return node as Element
  }
  const parent = (node as { parentElement?: unknown }).parentElement
  return typeof parent === 'object' && parent !== null ? parent as Element : null
}

function isLogoNode(element: Element): boolean {
  return typeof element.getAttribute === 'function' && element.getAttribute(WORKSPACE_SESSION_LOGO_ATTRIBUTE) !== null
}

function isLogoOnlyMutation(mutation: MutationRecord): boolean {
  const added = Array.from(mutation.addedNodes ?? [])
  const removed = Array.from(mutation.removedNodes ?? [])
  // 只忽略纯新增插件 Logo 的自身写入；外部移除了已注入 Logo 时必须重新扫描补回。
  if (added.length === 0 || removed.length > 0) return false
  return added.every((node) => {
    const element = asElement(node)
    return element !== null && isLogoNode(element)
  })
}

function isInsideNonTreePane(element: Element): boolean {
  if (typeof element.closest !== 'function') return false
  if (element.closest('[data-sidebar-right-panel], .workbench-auxiliary') != null) return true
  if (element.closest('[role="tree"], [role="treeitem"]') !== null) return false
  return element.closest('[data-conversation-session]') !== null
}

/** 移除当前文档中全部由本模块插入的节点。 */
export function removeWorkspaceSessionLogos(dom: Pick<Document, 'querySelectorAll'>): void {
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_LOGO_ATTRIBUTE}]`)) node.remove()
}

function upsertSessionLogo(
  row: HTMLElement,
  sessionId: string,
  visual: ProviderVisual,
  dom: Pick<Document, 'createElement'>,
  isRoleAvatar = false,
): void {
  const existing = row.querySelector<HTMLElement>(`[${WORKSPACE_SESSION_LOGO_ATTRIBUTE}]`)
  const adapterKey = visual.adapterId ?? ''
  if (existing?.dataset.codingnsSessionId === sessionId
    && existing.dataset.codingnsAdapterId === adapterKey) return

  existing?.remove()
  const logo = createLogoElement(dom, sessionId, visual, isRoleAvatar)
  const parent = row.tagName === 'BUTTON' && row.firstElementChild !== null
    ? row.firstElementChild
    : row
  parent.insertBefore(logo, parent.firstChild)
}

function createLogoElement(
  dom: Pick<Document, 'createElement'>,
  sessionId: string,
  visual: ProviderVisual,
  isRoleAvatar = false,
): HTMLElement {
  const container = dom.createElement('span')
  container.setAttribute(WORKSPACE_SESSION_LOGO_ATTRIBUTE, '')
  container.dataset.codingnsSessionId = sessionId
  container.dataset.codingnsAdapterId = visual.adapterId ?? ''
  container.title = visual.displayName
  container.setAttribute('aria-hidden', 'true')
  Object.assign(container.style, {
    width: '16px',
    height: '16px',
    flex: '0 0 16px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: '4px',
    pointerEvents: 'none',
    overflow: 'hidden',
  })

  if (visual.iconUrl !== undefined) {
    const image = dom.createElement('img')
    image.src = visual.iconUrl
    image.alt = ''
    image.setAttribute('aria-hidden', 'true')
    Object.assign(image.style, {
      width: '16px',
      height: '16px',
      display: 'block',
      objectFit: isRoleAvatar ? 'cover' : 'contain',
      ...(isRoleAvatar ? { borderRadius: '4px' } : {}),
    })
    container.appendChild(image)
    return container
  }

  container.textContent = '?'
  Object.assign(container.style, {
    boxSizing: 'border-box',
    border: '1px solid var(--dsw-alias-border-l2, currentColor)',
    borderRadius: '4px',
    color: 'var(--dsw-alias-label-tertiary, currentColor)',
    fontSize: '10px',
    fontWeight: '600',
    lineHeight: '14px',
  })
  return container
}

export { resolveDshSessionId } from './workspace-session-fiber.js'
