import type { AggregateHostResult } from '../shared/contracts/peer-host.js'
import { createVirtualWorkspaceId, parseVirtualWorkspaceId } from '../shared/contracts/peer-host.js'
import {
  getCrossHostAgentHosts,
  getCrossHostBindings,
  subscribeCrossHostAgentHosts,
  subscribeCrossHostBindings,
} from './cross-host-bindings-store.js'
import { peerHostTagStyle, resolvePeerHostColor } from './peer-host-color.js'
import { isWorkspaceDecorationMutation } from './workspace-row-decoration.js'
import { resolveCodingNsTranslator, type CodingNsLocale } from './locale.js'

/**
 * 在工作区名称后注入彩色 Host 标签。
 *
 * DSH 的工作区行（`ProjectRowItem`）内部没有任何插槽，标题是纯文本，因此只能走
 * DOM 注入——这也是仓库里 `workspace-session-archive-dom` 已经在用的做法。注入点
 * 必须是 `projectText` 容器内、`title` 之后的兄弟节点：`title` 带
 * `overflow:hidden` + `text-overflow:ellipsis`，插进它内部会被直接裁掉。
 *
 * 标签是纯展示：`pointer-events:none` + `aria-hidden`，避免抢走行的点击，也避免
 * 被移动端横滑手势的 `preventDefault` 吞掉。
 */
export const PEER_HOST_WORKSPACE_TAG_ATTRIBUTE = 'data-codingns-peer-host-tag'
export const PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE = 'data-codingns-cross-host-agent-tag'
export const PEER_HOST_DISCONNECTED_ATTRIBUTE = 'data-codingns-peer-host-disconnected'
export const PEER_HOST_DISMISS_ATTRIBUTE = 'data-codingns-peer-host-dismiss'

/** 工作区行：DSH 只给工作区行加 `aria-expanded`，会话行只有 `aria-selected`。 */
const WORKSPACE_ROW_SELECTOR = '[role="treeitem"][aria-expanded]'
/** 会话行：用于为跨 Host 会话渲染 Agent 执行主机小徽章。 */
const SESSION_ROW_SELECTOR = '[role="treeitem"][aria-selected]'

/** 标签需要插入的标题容器；找不到时跳过该行，不做兜底猜测。 */
const TITLE_CONTAINER_SELECTOR = '[class*="_projectText"]'

/**
 * Host 标签的最大宽度（像素）。
 *
 * Host 名与工作区名在同一行竞争空间：不给标签设上限时，长 Host 名会把工作区名压到
 * 几乎不可读。超过上限的部分由 `text-overflow: ellipsis` 截断。
 */
export const PEER_HOST_TAG_MAX_WIDTH_PX = 50

export interface PeerHostWorkspaceTagController {
  /** 用新的聚合快照刷新标签；同一工作区只保留一个标签。 */
  setAggregate(results: readonly AggregateHostResult[]): void
  /** 断开观察器并移除所有注入节点。 */
  dispose(): void
}

export interface PeerHostWorkspaceTagOptions {
  readonly document?: Document
  readonly MutationObserver?: typeof MutationObserver
  readonly locale?: CodingNsLocale
  readonly onDismissDisconnectedWorkspace?: (virtualWorkspaceId: string) => Promise<void>
}

interface HostTagStyle {
  readonly label: string
  readonly color: string
  readonly disconnected: boolean
}

/**
 * 启动工作区 Host 标签注入。
 *
 * 只有远端（`targetHostId !== null`）工作区才加标签：本机工作区不需要用颜色区分
 * 自己，给每个本地工作区都加一个标签只会制造噪音。
 */
export function startPeerHostWorkspaceTag(options: PeerHostWorkspaceTagOptions = {}): PeerHostWorkspaceTagController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) return { setAggregate() {}, dispose() {} }
  const Observer = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)

  let disposed = false
  let scanQueued = false
  /** 虚拟工作区 ID -> 标签样式；聚合变化时整体替换。 */
  let tags = new Map<string, HostTagStyle>()
  let hasInjectedTags = false
  let hasInjectedSessionBadges = false
  const injectedDecorations = new Set<HTMLElement>()
  const t = resolveCodingNsTranslator(options.locale)
  // 记录原样式供重连、DOM 行复用和模块停用时恢复，不覆盖宿主已有的视觉状态。
  const disconnectedRows = new Map<HTMLElement, { opacity: string; filter: string; workspaceId: string }>()
  const restoreRow = (row: HTMLElement): void => {
    const previous = disconnectedRows.get(row)
    if (previous !== undefined) Object.assign(row.style, { opacity: previous.opacity, filter: previous.filter })
    disconnectedRows.delete(row)
    row.removeAttribute(PEER_HOST_DISCONNECTED_ATTRIBUTE)
    row.querySelector(`[${PEER_HOST_DISMISS_ATTRIBUTE}]`)?.remove()
  }

  const scan = (): void => {
    const crossBindings = getCrossHostBindings()
    if (disposed || (tags.size === 0 && disconnectedRows.size === 0 && !hasInjectedTags && crossBindings.length === 0 && !hasInjectedSessionBadges)) return
    injectedDecorations.clear()
    for (const [row, previous] of disconnectedRows) {
      const workspaceId = resolveWorkspaceIdFromRow(row)
      if (workspaceId !== previous.workspaceId || tags.get(workspaceId)?.disconnected !== true || row.isConnected === false) restoreRow(row)
    }
    for (const row of dom.querySelectorAll<HTMLElement>(WORKSPACE_ROW_SELECTOR)) {
      if (row.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
      const virtualWorkspaceId = resolveWorkspaceIdFromRow(row)
      const tag = virtualWorkspaceId === undefined ? undefined : tags.get(virtualWorkspaceId)
      if (tag === undefined || virtualWorkspaceId === undefined) {
        row.querySelector<HTMLElement>(`[${PEER_HOST_WORKSPACE_TAG_ATTRIBUTE}]`)?.remove()
        continue
      }
      upsertTag(row, virtualWorkspaceId, tag, dom)
      const label = row.querySelector<HTMLElement>(`[${PEER_HOST_WORKSPACE_TAG_ATTRIBUTE}]`)
      if (label !== null) label.title = tag.disconnected ? t('peerHostWorkspace.disconnectedHint') : ''
      if (!tag.disconnected) continue
      if (!disconnectedRows.has(row)) disconnectedRows.set(row, { opacity: row.style.opacity, filter: row.style.filter, workspaceId: virtualWorkspaceId })
      row.style.opacity = '0.55'
      row.style.filter = 'grayscale(1)'
      row.setAttribute(PEER_HOST_DISCONNECTED_ATTRIBUTE, '')
      const existingDismiss = row.querySelector<HTMLElement>(`[${PEER_HOST_DISMISS_ATTRIBUTE}]`)
      if (options.onDismissDisconnectedWorkspace === undefined) continue
      if (existingDismiss !== null) {
        injectedDecorations.add(existingDismiss)
        continue
      }
      const button = dom.createElement('button')
      button.type = 'button'
      button.textContent = '×'
      button.setAttribute(PEER_HOST_DISMISS_ATTRIBUTE, virtualWorkspaceId)
      button.setAttribute('aria-label', t('peerHostWorkspace.dismissDisconnected'))
      button.title = t('peerHostWorkspace.dismissDisconnectedHint')
      Object.assign(button.style, { flex: 'none', border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '2px 6px', fontSize: '16px' })
      button.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (button.disabled) return
        button.disabled = true
        void options.onDismissDisconnectedWorkspace!(virtualWorkspaceId).catch((error: unknown) => {
          button.disabled = false
          button.title = error instanceof Error ? error.message : String(error)
        })
      })
      row.append(button)
      injectedDecorations.add(button)
    }
    // 聚合里已经没有的工作区标签可能在折叠/重建过程中残留，统一清理一次。
    hasInjectedTags = false
    for (const node of dom.querySelectorAll<HTMLElement>(`[${PEER_HOST_WORKSPACE_TAG_ATTRIBUTE}]`)) {
      const workspaceId = node.dataset.codingnsPeerHostWorkspace
      if (workspaceId === undefined || !tags.has(workspaceId)) node.remove()
      else {
        hasInjectedTags = true
        injectedDecorations.add(node)
      }
    }
    if (crossBindings.length > 0 || hasInjectedSessionBadges) {
      hasInjectedSessionBadges = scanCrossHostSessionBadges(dom, crossBindings, t, injectedDecorations)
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

  const observer = Observer === undefined ? undefined : new Observer((records = []) => {
    if (disposed || (tags.size === 0 && disconnectedRows.size === 0 && !hasInjectedTags && getCrossHostBindings().length === 0)) return
    const relevant = records.some(record => {
      if ((record.target as Element)?.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) return false
      if (isWorkspaceDecorationMutation(record)) return false
      if (record.type === 'attributes') return record.attributeName === 'aria-expanded' || record.attributeName === 'data-row-key'
      if (touchesWorkspaceRow(record.target, true)) return true
      return [...(record.addedNodes ?? []), ...(record.removedNodes ?? [])].some(node => touchesWorkspaceRow(node, false))
    })
    if (records.length === 0 || relevant || [...disconnectedRows.keys()].some(row => row.isConnected === false)) scheduleScan()
  })
  if (observer !== undefined && dom.documentElement !== null) {
    observer.observe(dom.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded', 'data-row-key'] })
  }
  scan()

  const unsubscribeBindings = subscribeCrossHostBindings(() => scheduleScan())
  const unsubscribeAgentHosts = subscribeCrossHostAgentHosts(() => scheduleScan())

  return {
    setAggregate(results) {
      if (disposed) return
      const next = new Map<string, HostTagStyle>()
      for (const host of results) {
        if (host.targetHostId === null) continue
        const color = resolvePeerHostColor(host.hostColor, host.hostLabel)
        for (const workspace of host.workspaces) {
          // 键必须是原生列表真正持有的虚拟 ID，否则 data-row-key 反查永远落空。
          const disconnected = host.availability !== 'ready' || workspace.availability !== 'ready'
          next.set(createVirtualWorkspaceId(host.targetHostId, workspace.workspaceId), { label: host.hostLabel, color: disconnected ? '#8c8c8c' : color, disconnected })
        }
      }
      const decorationsIntact = (next.size === 0 || injectedDecorations.size > 0)
        && [...injectedDecorations].every((node) => node.isConnected !== false && node.parentElement !== null)
      if (observer !== undefined && sameHostTagMap(tags, next) && decorationsIntact) return
      tags = next
      scheduleScan()
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeBindings()
      unsubscribeAgentHosts()
      observer?.disconnect()
      injectedDecorations.clear()
      for (const row of disconnectedRows.keys()) restoreRow(row)
      dom.querySelectorAll<HTMLElement>(`[${PEER_HOST_WORKSPACE_TAG_ATTRIBUTE}]`).forEach((node) => node.remove())
      dom.querySelectorAll<HTMLElement>(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`).forEach((node) => node.remove())
    },
  }
}

function sameHostTagMap(
  left: ReadonlyMap<string, HostTagStyle>,
  right: ReadonlyMap<string, HostTagStyle>,
): boolean {
  if (left.size !== right.size) return false
  for (const [key, value] of left) {
    const other = right.get(key)
    if (other === undefined
      || other.label !== value.label
      || other.color !== value.color
      || other.disconnected !== value.disconnected) {
      return false
    }
  }
  return true
}

function touchesWorkspaceRow(node: Node, ancestors: boolean): boolean {
  if (!ancestors && (node as Element).matches?.('[data-sidebar-right-panel], .workbench-auxiliary')) return false
  let element = node as Element | null
  while (element !== null) {
    if (typeof element.getAttribute === 'function' && element.getAttribute('role') === 'treeitem') return true
    if (ancestors && typeof element.closest === 'function' && element.closest('[role="treeitem"]') !== null) return true
    if (!ancestors) return typeof element.querySelector === 'function' && element.querySelector('[role="treeitem"]') !== null
    if (typeof element.closest === 'function') return false
    element = element.parentElement ?? (element.parentNode as Element | null) ?? null
  }
  return false
}

/**
 * 从工作区行反查虚拟工作区 ID。
 *
 * `data-row-key="workspace:<id>"` 是稳定且零成本的路径；React fiber 只作为兜底，
 * 因为爬 fiber 在长列表下开销明显。
 */
export function resolveWorkspaceIdFromRow(row: HTMLElement): string | undefined {
  const rowKey = row.getAttribute('data-row-key')
  if (rowKey !== null && rowKey.startsWith('workspace:')) {
    const value = rowKey.slice('workspace:'.length).trim()
    if (value !== '') return value
  }
  return readWorkspaceIdFromFiber(row)
}

function readWorkspaceIdFromFiber(row: HTMLElement): string | undefined {
  const fiberKey = Object.getOwnPropertyNames(row).find((key) => key.startsWith('__reactFiber$'))
  if (fiberKey === undefined) return undefined
  let current: unknown = (row as unknown as Record<string, unknown>)[fiberKey]
  for (let depth = 0; depth < 24 && isRecord(current); depth += 1) {
    for (const props of [current.memoizedProps, current.pendingProps]) {
      const found = readWorkspaceIdFromProps(props)
      if (found !== undefined) return found
    }
    current = current.return
  }
  return undefined
}

function readWorkspaceIdFromProps(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  for (const key of ['workspaceId', 'workspaceID']) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  for (const key of ['workspace', 'group', 'row', 'item', 'value', 'data']) {
    const nested = value[key]
    if (!isRecord(nested)) continue
    const candidate = nested.workspaceId ?? nested.id
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

/**
 * 注入或更新标签；内容与配色都没变时不碰 DOM，避免触发无意义的 MutationObserver 回调。
 *
 * 标签必须作为 `projectText` 的**兄弟节点**插进行内：`projectText` 是
 * `flex-direction: column` 的容器，把标签 append 进去会让它掉到工作区名称的第二行
 * （用户实测到的"挤压"）。行本身是 `display:flex; align-items:center`，插成兄弟后
 * 标签与名称同行；`projectText` 带 `flex:1`，标签又是 `flex:none`，因此标签稳定停在
 * 列表最右侧，名称过长时由原生 `text-overflow:ellipsis` 截断，而不是把标签挤走。
 */
function upsertTag(row: HTMLElement, virtualWorkspaceId: string, tag: HostTagStyle, dom: Document): void {
  const existing = row.querySelector<HTMLElement>(`[${PEER_HOST_WORKSPACE_TAG_ATTRIBUTE}]`)
  if (existing !== null
    && existing.textContent === tag.label
    && existing.dataset.codingnsPeerHostColor === tag.color
    && existing.dataset.codingnsPeerHostWorkspace === virtualWorkspaceId) return

  const container = row.querySelector<HTMLElement>(TITLE_CONTAINER_SELECTOR)
  const host = container?.parentElement ?? null
  if (container === null || host === null) return
  existing?.remove()

  const element = dom.createElement('span')
  element.setAttribute(PEER_HOST_WORKSPACE_TAG_ATTRIBUTE, '')
  element.setAttribute('aria-hidden', 'true')
  element.dataset.codingnsPeerHostColor = tag.color
  element.dataset.codingnsPeerHostWorkspace = virtualWorkspaceId
  element.textContent = tag.label
  Object.assign(element.style, {
    // flex:none + margin-left:auto：标签不被压缩，并稳定贴住行尾。
    flex: 'none',
    marginLeft: 'auto',
    alignSelf: 'center',
    // Host 名与工作区名冲突时截断 Host 名；上限 50px（含内边距），超出显示省略号。
    maxWidth: `${PEER_HOST_TAG_MAX_WIDTH_PX}px`,
    ...peerHostTagStyle(tag.color),
  })
  // 插为行的最后一个子节点：`rowActions` 只在 hover 时显示（`display:none` 不占位），
  // 放在它之前会让标签在 hover 时被操作按钮向左顶开；放最后才能稳定贴住最右侧。
  host.append(element)
}

function scanCrossHostSessionBadges(
  dom: Document,
  bindings: readonly import('../shared/contracts/cross-host-agent.js').CrossHostSessionBinding[],
  t: (key: string, values?: Record<string, unknown>) => string,
  injectedDecorations?: Set<HTMLElement>,
): boolean {
  const bySession = new Map(bindings.map((item) => [item.uiSessionId, item]))
  const agentHosts = new Map(getCrossHostAgentHosts().map((host) => [host.hostId, host]))
  let injectedAny = false
  for (const row of dom.querySelectorAll<HTMLElement>(SESSION_ROW_SELECTOR)) {
    if (row.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
    const sessionId = resolveSessionIdFromRow(row)
    const binding = sessionId === undefined ? undefined : bySession.get(sessionId)
    if (binding === undefined || sessionId === undefined) {
      row.querySelector<HTMLElement>(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`)?.remove()
      continue
    }
    injectedAny = true
    const hostRecord = agentHosts.get(binding.agentHostId)
    const label = binding.agentHostId === 'local'
      ? t('peerHost.crossHostLocalHost')
      : (hostRecord?.displayName ?? binding.agentHostId)
    const color = binding.agentHostId === 'local'
      ? '#2563eb'
      : resolvePeerHostColor(hostRecord?.color, label)
    const existing = row.querySelector<HTMLElement>(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`)
    if (existing !== null && existing.textContent === label && existing.dataset.codingnsCrossHostColor === color) {
      injectedDecorations?.add(existing)
      continue
    }
    existing?.remove()
    const badge = dom.createElement('span')
    badge.setAttribute(PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE, binding.agentHostId)
    badge.setAttribute('aria-hidden', 'true')
    badge.dataset.codingnsCrossHostColor = color
    badge.textContent = label
    badge.title = t('peerHost.crossHostBadge', { host: label })
    Object.assign(badge.style, {
      flex: 'none',
      marginLeft: 'auto',
      alignSelf: 'center',
      maxWidth: `${PEER_HOST_TAG_MAX_WIDTH_PX}px`,
      ...peerHostTagStyle(color),
    })
    row.append(badge)
    injectedDecorations?.add(badge)
  }
  return injectedAny
}

function resolveSessionIdFromRow(row: HTMLElement): string | undefined {
  const rowKey = row.getAttribute('data-row-key')
  if (rowKey !== null && rowKey.startsWith('session:')) {
    const value = rowKey.slice('session:'.length).trim()
    if (value !== '') return value
  }
  const direct = row.getAttribute('data-session-id')
  if (direct !== null && direct.trim() !== '') return direct.trim()
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 判断某个虚拟工作区 ID 是否属于远端；供投影与测试复用。 */
export function isRemoteVirtualWorkspace(virtualWorkspaceId: string): boolean {
  const parsed = parseVirtualWorkspaceId(virtualWorkspaceId)
  return parsed !== null && parsed.targetHostId !== null
}
