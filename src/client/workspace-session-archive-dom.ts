import { dshThemeColor } from './theme.js'
import { isWorkspaceDecorationMutation } from './workspace-row-decoration.js'
import { providerVisual } from './provider-icons.js'
import { sessionAdapterId } from './session-adapter-cache.js'
import type { NativeWorkspaceSnapshot } from './native-workspace-store.js'
import { resolveCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'

/** 归档入口和模态框节点使用的标记，便于重复扫描与停用时完整清理。 */
export const WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE = 'data-codingns-session-archive'
export const WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE = 'data-codingns-session-archive-modal'
/** 模态框内每个会话行上的 Agent 彩色标签标记。 */
export const WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE = 'data-codingns-session-archive-agent'
export const WORKSPACE_SESSION_ARCHIVE_PENDING_DELETE_ATTRIBUTE = 'data-codingns-session-archive-pending-delete'
const WORKSPACE_SESSION_ARCHIVE_WORKSPACE_ATTRIBUTE = 'data-codingns-archive-workspace'
const WORKSPACE_SESSION_ARCHIVE_COUNT_ATTRIBUTE = 'data-codingns-archive-count'
const WORKSPACE_SESSION_ARCHIVE_EXPANDED_ATTRIBUTE = 'data-codingns-archive-expanded'

const MORE_SESSION_PATTERN = /(?:展开|显示|expand|show).*(?:其余|更多|remaining|more).*(?:会话|sessions?)/iu

interface RemoteWorkspaceApi {
  readonly follow?: () => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>
  readonly unarchiveSession?: (request: { readonly sessionId: string }) => Promise<unknown> | unknown
}

interface RemoteSessionApi {
  readonly list?: (request: { readonly cursor?: string }) => Promise<unknown>
  readonly projections?: (request: { readonly sessionId: string }) => Promise<unknown>
  readonly follow?: (request: {
    readonly address: { readonly kind: 'session'; readonly sessionId: string }
    readonly maxMessages?: number
  }) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>
}

interface CodingNsRemote {
  readonly workspace?: RemoteWorkspaceApi
  readonly session?: RemoteSessionApi
}

export interface ArchivedSessionItem {
  readonly sessionId: string
  readonly title: string
  readonly blank?: boolean
  readonly createdAt?: number
  readonly archivedAt: number
  readonly workspaceId?: string
}

export interface WorkspaceSessionArchiveDomController {
  refresh(): void
  dispose(): void
}

export interface WorkspaceSessionArchiveDomOptions {
  readonly document?: Document
  readonly MutationObserver?: typeof MutationObserver
  readonly remote?: unknown
  readonly now?: () => number
  /** 会话到 Agent 的映射；默认读取与侧栏 Logo 同源的会话绑定缓存。 */
  readonly adapterIdForSession?: (sessionId: string) => string | undefined
  /**
   * 原生 Workspace 列表快照。
   *
   * 远端虚拟工作区只存在于原生 Store 投影里，`workspace/follow` 首帧只覆盖本机，
   * 因此有原生快照时以它为准。
   */
  readonly readNativeWorkspaceSnapshot?: () => NativeWorkspaceSnapshot | undefined
  /** 读取 Host 本地记录的精确归档时间戳（sessionId -> epoch ms）；缺失或失败时平滑回退到 session.updatedAt。 */
  readonly readArchiveTimestamps?: () => Promise<Readonly<Record<string, number>>> | Readonly<Record<string, number>>
  /** 会话取消归档成功后的通知；返回的 Promise 会在远端聚合同步完成后兑现。 */
  readonly onSessionUnarchived?: (sessionId: string) => void | Promise<void>
  /** DSH 语言运行时；归档入口、模态框和 Agent 兜底展示名都从它取词。 */
  readonly locale?: CodingNsLocale
  /** 判断归档会话是否已排队等待下次重启后彻底删除。 */
  readonly isPendingDeletion?: (sessionId: string) => boolean
  /** 从归档弹窗直接取消排队删除；返回是否成功取消以及是否同时移出归档。 */
  readonly onCancelPendingDeletion?: (sessionId: string, title: string) => Promise<{ readonly cancelled: boolean; readonly unarchived: boolean }>
}

/** 读取当前 DSH Workspace 的归档会话摘要，独立导出供契约测试和宿主探测使用。 */
export async function loadWorkspaceArchivedSessions(
  remote: unknown,
  now: () => number = Date.now,
  readArchiveTimestamps?: WorkspaceSessionArchiveDomOptions['readArchiveTimestamps'],
): Promise<ReadonlyMap<string, readonly ArchivedSessionItem[]>> {
  return (await loadArchiveSnapshot(normalizeRemote(remote), now, undefined, true, readArchiveTimestamps)).byWorkspace
}

/**
 * 在原生工作区会话列表的“展开更多会话”按钮前插入归档入口。
 *
 * DSH 0.1.6 的侧栏没有可供插件追加内容的 Slot，因此这里只读 DOM 和 Fiber
 * 身份；真正的归档和取消归档仍交给 DSH Workspace Controller，避免旁路修改存储。
 */
export function startWorkspaceSessionArchiveDom(
  options: WorkspaceSessionArchiveDomOptions = {},
): WorkspaceSessionArchiveDomController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const Observer = options.MutationObserver
    ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver)
  const remote = normalizeRemote(options.remote)
  const now = options.now ?? Date.now
  const t = resolveCodingNsTranslator(options.locale)
  // SessionStore 只记录显式选择；没有外部绑定时，DSH Registry 的权威默认值就是 dsh。
  const adapterIdForSession = options.adapterIdForSession
    ?? ((sessionId: string): string => sessionAdapterId(sessionId) ?? 'dsh')
  const readNativeWorkspaceSnapshot = options.readNativeWorkspaceSnapshot
  const readArchiveTimestamps = options.readArchiveTimestamps
  const onSessionUnarchived = options.onSessionUnarchived
  const isPendingDeletion = options.isPendingDeletion
  const onCancelPendingDeletion = options.onCancelPendingDeletion
  let disposed = false
  let scanQueued = false
  let loading: Promise<void> | undefined
  let snapshot: ArchiveSnapshot = emptyArchiveSnapshot()

  const refreshData = async (force = false): Promise<void> => {
    if (disposed || remote.workspace?.follow === undefined || remote.session?.list === undefined) return
    if (loading !== undefined) {
      await loading
      if (!force || disposed) return
    }
    loading = loadArchiveSnapshot(remote, now, readNativeWorkspaceSnapshot, false, readArchiveTimestamps).then((next) => {
      if (disposed) return
      snapshot = next
      scan()
    }).catch(() => undefined).finally(() => {
      loading = undefined
    })
    await loading
  }

  const scan = (): void => {
    if (disposed || dom === undefined) return
    let observerPaused = false
    const mutateDom = (action: () => void): void => {
      if (!observerPaused) {
        observer?.disconnect()
        observerPaused = true
      }
      action()
    }
    try {
      const existingNodes = [...dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`)]
      if (snapshot.byWorkspace.size === 0) {
        if (existingNodes.length > 0) mutateDom(() => { for (const node of existingNodes) node.remove() })
        return
      }
      const reusableByWorkspace = new Map<string, HTMLElement>()
      const staleEntries = new Set<HTMLElement>(existingNodes)
      for (const node of existingNodes) {
        const id = node.getAttribute(WORKSPACE_SESSION_ARCHIVE_WORKSPACE_ATTRIBUTE)
        if (id !== null && id !== '' && !reusableByWorkspace.has(id)) reusableByWorkspace.set(id, node)
      }
      const workspaceIdCache = new Map<Element, string | undefined>()
      const resolveCachedWorkspaceId = (element: Element): string | undefined => {
        if (workspaceIdCache.has(element)) return workspaceIdCache.get(element)
        const id = resolveWorkspaceId(element)
        workspaceIdCache.set(element, id)
        return id
      }
      const onlyWorkspaceId = snapshot.workspaceIds.length === 1
        ? snapshot.workspaceIds[0]
        : undefined
      const headers = findWorkspaceHeaders(dom)
      if (existingNodes.length === 0 && headers.length > 0 && headers.every((header) => header.getAttribute('aria-expanded') === 'false')) {
        return
      }
      const buttons = findMoreSessionButtons(dom)
      const useWorkspaceOrder = buttons.length === snapshot.workspaceIds.length
      const syncedWorkspaceIds = new Set<string>()
      const expandedByWorkspace = new Map<string, boolean>()
      for (const header of headers) {
        const workspaceId = resolveCachedWorkspaceId(header)
        if (workspaceId !== undefined) expandedByWorkspace.set(workspaceId, header.getAttribute('aria-expanded') !== 'false')
      }
      const openModalFor = (workspaceId: string): (() => void) => () => {
        void refreshData(true).then(() => openArchiveModal(snapshot.byWorkspace.get(workspaceId) ?? [], {
          dom,
          remote,
          adapterIdForSession,
          t,
          onChanged: () => { void refreshData() },
          onSessionUnarchived,
          ...(isPendingDeletion === undefined ? {} : { isPendingDeletion }),
          ...(onCancelPendingDeletion === undefined ? {} : { onCancelPendingDeletion }),
        }))
      }
      const syncCollapsedEntry = (workspaceId: string, items: readonly ArchivedSessionItem[]): void => {
        // 折叠态且尚未挂载归档入口时无需向上查找容器或创建不可见节点；
        // 已有节点则原地隐藏保留，避免重建和重复容器扫描。
        const existing = reusableByWorkspace.get(workspaceId)
        if (existing !== undefined) {
          staleEntries.delete(existing)
          const expectedCount = String(items.length)
          const expectedText = t('archive.entryCount', { count: items.length })
          if (existing.getAttribute(WORKSPACE_SESSION_ARCHIVE_COUNT_ATTRIBUTE) !== expectedCount
            || existing.getAttribute(WORKSPACE_SESSION_ARCHIVE_EXPANDED_ATTRIBUTE) !== 'false'
            || existing.textContent !== expectedText) {
            mutateDom(() => {
              applyArchiveEntryState(existing, items.length, false, expectedText, t)
            })
          }
        }
        syncedWorkspaceIds.add(workspaceId)
      }
      for (const [index, button] of buttons.entries()) {
        const workspaceId = resolveCachedWorkspaceId(button)
          ?? onlyWorkspaceId
          ?? (useWorkspaceOrder ? snapshot.workspaceIds[index] : undefined)
        if (workspaceId === undefined || syncedWorkspaceIds.has(workspaceId)) continue
        const items = snapshot.byWorkspace.get(workspaceId) ?? []
        if (items.length === 0) continue
        if (expandedByWorkspace.get(workspaceId) === false) {
          syncCollapsedEntry(workspaceId, items)
          continue
        }
        const container = findWorkspaceContainer(button, workspaceId, resolveCachedWorkspaceId)
        if (container === null) continue
        const anchor = directChildFor(container, button)
        if (anchor === null) continue
        reconcileArchiveEntry({
          existing: reusableByWorkspace.get(workspaceId),
          staleEntries,
          container,
          beforeNode: anchor,
          workspaceId,
          items,
          expanded: true,
          onOpen: openModalFor(workspaceId),
          dom,
          t,
          mutateDom,
        })
        syncedWorkspaceIds.add(workspaceId)
      }

      // 某些窗口高度下 DSH 不渲染“展开其余会话”按钮。归档入口仍必须
      // 按工作区显示，此时放到该工作区会话列表的最底部。
      for (const header of headers) {
        const workspaceId = resolveCachedWorkspaceId(header)
        if (workspaceId === undefined || syncedWorkspaceIds.has(workspaceId)) continue
        const items = snapshot.byWorkspace.get(workspaceId) ?? []
        if (items.length === 0) continue
        if (header.getAttribute('aria-expanded') === 'false') {
          syncCollapsedEntry(workspaceId, items)
          continue
        }
        const container = findWorkspaceContainer(header, workspaceId, resolveCachedWorkspaceId)
        if (container === null) continue
        const moreButton = [...container.querySelectorAll<HTMLElement>('button')].find(isMoreSessionButton)
        const anchor = moreButton === undefined ? null : directChildFor(container, moreButton)
        if (moreButton !== undefined && anchor === null) continue
        reconcileArchiveEntry({
          existing: reusableByWorkspace.get(workspaceId),
          staleEntries,
          container,
          beforeNode: anchor,
          workspaceId,
          items,
          expanded: true,
          onOpen: openModalFor(workspaceId),
          dom,
          t,
          mutateDom,
        })
        syncedWorkspaceIds.add(workspaceId)
      }

      if (staleEntries.size > 0) {
        mutateDom(() => {
          for (const node of staleEntries) node.remove()
        })
      }
    } finally {
      if (observerPaused && !disposed && observer !== undefined && dom.documentElement !== null) {
        observer.observe(dom.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['aria-expanded'],
        })
      }
    }
  }

  const scheduleScan = (mutations: readonly MutationRecord[] = []): void => {
    if (disposed || scanQueued) return
    if (mutations.length > 0 && !hasRelevantArchiveMutation(mutations)) return
    scanQueued = true
    queueMicrotask(() => {
      scanQueued = false
      scan()
    })
  }

  const observer = dom === undefined || Observer === undefined
    ? undefined
    : new Observer((mutations) => { scheduleScan(mutations) })
  if (observer !== undefined && dom !== undefined) {
    observer.observe(dom.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded'],
    })
  }

  scan()
  void refreshData()

  return {
    refresh() {
      scheduleScan()
      void refreshData()
    },
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      if (dom !== undefined) {
        removeArchiveEntries(dom)
        closeArchiveModal(dom)
      }
    },
  }
}

interface ArchiveSnapshot {
  readonly byWorkspace: ReadonlyMap<string, readonly ArchivedSessionItem[]>
  readonly workspaceIds: readonly string[]
}

function emptyArchiveSnapshot(): ArchiveSnapshot {
  return { byWorkspace: new Map(), workspaceIds: [] }
}

async function loadArchiveSnapshot(
  remote: CodingNsRemote,
  now: () => number,
  readNativeSnapshot?: () => NativeWorkspaceSnapshot | undefined,
  resolveTitles = true,
  readArchiveTimestamps?: WorkspaceSessionArchiveDomOptions['readArchiveTimestamps'],
): Promise<ArchiveSnapshot> {
  const [workspaces, sessions, recordedArchiveTimestamps] = await Promise.all([
    readWorkspaceRecords(remote.workspace, readNativeSnapshot),
    readSessionList(remote.session),
    loadRecordedArchiveTimestamps(readArchiveTimestamps),
  ])
  const projectedTitles = resolveTitles ? await loadMissingSessionTitles(remote.session, sessions) : new Map<string, SessionTitleMetadata>()
  const byId = new Map(sessions.map((item) => [item.sessionId, item]))
  const result = new Map<string, ArchivedSessionItem[]>()
  for (const workspace of workspaces) {
    const items: ArchivedSessionItem[] = []
    for (const sessionId of workspace.archivedSessionIds) {
      const session = byId.get(sessionId)
      if (session === undefined || !belongsToWorkspace(session, workspace, workspaces)) continue
      const recordedArchivedAt = recordedArchiveTimestamps.get(sessionId) ?? 0
      items.push({
        sessionId,
        title: projectedTitles.get(sessionId)?.title ?? session.title,
        ...(projectedTitles.get(sessionId)?.blank === true || session.blank === true ? { blank: true } : {}),
        ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
        archivedAt: recordedArchivedAt > 0
          ? recordedArchivedAt
          : session.archivedAt > 0
            ? session.archivedAt
            : session.updatedAt > 0
              ? session.updatedAt
              : now(),
        ...(workspace.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
      })
    }
    items.sort((left, right) => right.archivedAt - left.archivedAt)
    if (items.length > 0) result.set(workspace.workspaceId, items)
  }
  return { byWorkspace: result, workspaceIds: workspaces.map((workspace) => workspace.workspaceId) }
}

async function loadRecordedArchiveTimestamps(
  reader: WorkspaceSessionArchiveDomOptions['readArchiveTimestamps'],
): Promise<ReadonlyMap<string, number>> {
  if (reader === undefined) return new Map()
  try {
    const raw = await reader()
    const record = asRecord(raw)
    if (record === undefined) return new Map()
    const result = new Map<string, number>()
    for (const [sessionId, timestamp] of Object.entries(record)) {
      if (sessionId.trim() !== '' && typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
        result.set(sessionId.trim(), Math.trunc(timestamp))
      }
    }
    return result
  } catch {
    return new Map()
  }
}

export interface WorkspaceRecord {
  readonly workspaceId: string
  readonly path?: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly archivedSessionIds: readonly string[]
}

interface SessionRecord {
  readonly sessionId: string
  readonly updatedAt: number
  readonly archivedAt: number
  readonly title: string
  readonly blank?: boolean
  readonly createdAt?: number
  readonly cwd?: string
  readonly workspaceId?: string
}

/** 读取 DSH 当前工作区基线；隐藏工作区控制器与归档控制器共用这份解析。 */
export async function loadWorkspaceRecords(remote: unknown): Promise<readonly WorkspaceRecord[]> {
  return readWorkspaceBaseline(normalizeRemote(remote).workspace)
}

/**
 * 读取工作区基线。
 *
 * 有原生 Store 快照时以它为准：远端虚拟工作区与虚拟归档集合只存在于这层投影里，
 * `workspace/follow` 首帧只覆盖本机工作区。两者都不可用时保持空表。
 */
async function readWorkspaceRecords(
  api: RemoteWorkspaceApi | undefined,
  readNativeSnapshot?: () => NativeWorkspaceSnapshot | undefined,
): Promise<WorkspaceRecord[]> {
  const native = readNativeSnapshot?.()
  if (native !== undefined && native.items.length > 0) {
    // 原生归档集合是 Registry 级的一份列表，按工作区分发后由 workspaces 归属过滤。
    return native.items.map((item) => ({ ...item, archivedSessionIds: native.archivedSessionIds }))
  }
  return readWorkspaceBaseline(api)
}

async function readWorkspaceBaseline(api: RemoteWorkspaceApi | undefined): Promise<WorkspaceRecord[]> {
  if (api?.follow === undefined) return []
  const source = await api.follow()
  const iterator = source[Symbol.asyncIterator]()
  const first = await iterator.next()
  await iterator.return?.()
  const frame = asRecord(first.value)
  const value = asRecord(frame?.value)
  const records = Array.isArray(value?.items) ? value.items : []
  const globalArchived = readStringArray(value?.archivedSessionIds)
  return records.flatMap((item) => {
    const record = asRecord(item)
    const workspaceId = readString(record?.workspaceId)
    if (workspaceId === undefined) return []
    const path = readString(record?.path)
    const title = readString(record?.title) ?? path ?? workspaceId
    return [{
      workspaceId,
      ...(path === undefined ? {} : { path }),
      title,
      sessionIds: readStringArray(record?.sessionIds),
      archivedSessionIds: globalArchived,
    }]
  })
}

async function readSessionList(api: RemoteSessionApi | undefined): Promise<SessionRecord[]> {
  if (api?.list === undefined) return []
  const result = asRecord(unwrapRemoteValue(await api.list({})))
  const items = Array.isArray(result?.items) ? result.items : []
  return items.flatMap((item) => {
    const record = asRecord(item)
    const sessionId = readString(record?.sessionId)
    if (sessionId === undefined) return []
    const titleValue = readSessionTitle(record)
    const cwd = readString(record?.cwd)
    const workspaceIdValue = readString(record?.workspaceId)
    const archivedAt = typeof record?.archivedAt === 'number' && Number.isFinite(record.archivedAt) ? record.archivedAt : 0
    const createdAt = typeof record?.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : undefined
    return [{
      sessionId,
      updatedAt: typeof record?.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
      archivedAt,
      title: titleValue ?? sessionId,
      ...(record?.blank === true ? { blank: true } : {}),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(workspaceIdValue === undefined ? {} : { workspaceId: workspaceIdValue }),
    }]
  })
}

/** 兼容不同 DSH 版本的 session/list 标题字段。 */
function readSessionTitle(record: Record<string, any> | undefined): string | undefined {
  const projections = asRecord(record?.projections)
  const projected = readString(asRecord(projections?.values)?.title)
    ?? readString(asRecord(record?.projectionValues)?.title)
    ?? readString(record?.displayTitle)
    ?? readString(record?.title)
  return projected
}

/** 归档会话可能没有在 session/list 中加载 title，直接读取其持久化投影。 */
interface SessionTitleMetadata {
  readonly title?: string
  readonly blank?: boolean
}

async function loadMissingSessionTitles(
  api: RemoteSessionApi | undefined,
  sessions: readonly Pick<SessionRecord, 'sessionId' | 'title'>[],
): Promise<ReadonlyMap<string, SessionTitleMetadata>> {
  const projections = api?.projections
  if (projections === undefined) return new Map()
  const missing = sessions.filter((session) => session.title === session.sessionId)
  const result = new Map<string, SessionTitleMetadata>()
  let nextIndex = 0
  await Promise.all(Array.from({ length: Math.min(4, missing.length) }, async () => {
    while (nextIndex < missing.length) {
      const session = missing[nextIndex]
      nextIndex += 1
      if (session === undefined) continue
      try {
        const response = asRecord(unwrapRemoteValue(await withArchiveTimeout(projections({ sessionId: session.sessionId }), 2_000)))
        const values = asRecord(response?.values)
        const title = readString(values?.title) ?? readString(response?.title)
        const blank = asRecord(values?.sessionListMetadata)?.blank === true
        const follow = title === undefined && !blank ? await readSessionTitleFromFollow(api, session.sessionId) : undefined
        if (title !== undefined || blank || follow !== undefined) {
          result.set(session.sessionId, {
            ...(title === undefined ? {} : { title }),
            ...(blank ? { blank: true } : {}),
            ...(follow === undefined ? {} : follow),
          })
        }
      } catch {
        // A missing projection must not prevent the rest of the archive list from rendering.
      }
    }
  }))
  return result
}

async function readSessionTitleFromFollow(api: RemoteSessionApi | undefined, sessionId: string): Promise<SessionTitleMetadata | undefined> {
  if (api?.follow === undefined) return undefined
  try {
    const stream = await withArchiveTimeout(Promise.resolve(api.follow({
      address: { kind: 'session', sessionId },
      maxMessages: 1,
    })), 2_000)
    const iterator = stream[Symbol.asyncIterator]()
    try {
      const first = await withArchiveTimeout(iterator.next(), 2_000)
      const frame = asRecord(first.value)
      const projectionValues = asRecord(asRecord(frame?.projections)?.values)
      const snapshotTitle = readString(projectionValues?.title)
        ?? readString(asRecord(frame?.projections)?.title)
      const snapshotBlank = asRecord(projectionValues?.sessionListMetadata)?.blank === true
      if (snapshotTitle !== undefined || snapshotBlank) {
        return {
          ...(snapshotTitle === undefined ? {} : { title: snapshotTitle }),
          ...(snapshotBlank ? { blank: true } : {}),
        }
      }
      const records = Array.isArray(frame?.records) ? frame.records : []
      for (let index = records.length - 1; index >= 0; index -= 1) {
        const event = asRecord(asRecord(records[index])?.event)
        if (event?.type !== 'session/title') continue
        const title = readString(asRecord(event.data)?.title) ?? readString(event?.title)
        if (title !== undefined) return { title }
      }
      return undefined
    } finally {
      await iterator.return?.()
    }
  } catch {
    return undefined
  }
}

function withArchiveTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error('读取归档会话标题超时')), timeoutMs)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function belongsToWorkspace(session: SessionRecord, workspace: WorkspaceRecord, workspaces: readonly WorkspaceRecord[]): boolean {
  if (workspace.sessionIds.includes(session.sessionId)) return true
  if (session.workspaceId !== undefined) return session.workspaceId === workspace.workspaceId
  if (session.cwd !== undefined && workspace.path !== undefined) return isPathWithin(session.cwd, workspace.path)
  return workspaces.length === 1
}

function isPathWithin(candidate: string, parent: string): boolean {
  const normalizedCandidate = candidate.replaceAll('\\', '/').replace(/\/+$/u, '')
  const normalizedParent = parent.replaceAll('\\', '/').replace(/\/+$/u, '')
  return normalizedCandidate === normalizedParent || normalizedCandidate.startsWith(`${normalizedParent}/`)
}

function findMoreSessionButtons(dom: Pick<Document, 'querySelectorAll'>): HTMLElement[] {
  const areas = dom.querySelectorAll<HTMLElement>('[data-sidebar-list-area]')
  const roots = areas.length > 0 ? areas : dom.querySelectorAll<HTMLElement>('[role="tree"]')
  if (roots.length === 0) return [...dom.querySelectorAll<HTMLElement>('button')].filter(isMoreSessionButton)
  const buttons = new Set<HTMLElement>()
  for (const root of roots) {
    if (root.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
    for (const button of root.querySelectorAll<HTMLElement>('button')) buttons.add(button)
  }
  return [...buttons].filter(isMoreSessionButton)
}

export function findWorkspaceHeaders(dom: Pick<Document, 'querySelectorAll'>): HTMLElement[] {
  return [...dom.querySelectorAll<HTMLElement>('[role="treeitem"][aria-expanded]')]
    .filter((row) => row.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') == null)
}

export function resolveWorkspaceId(element: Element): string | undefined {
  let current: Element | null = element
  for (let depth = 0; depth < 8 && current !== null; depth += 1) {
    const rowKey = current.getAttribute('data-row-key')
    if (rowKey !== null && rowKey.startsWith('workspace:')) {
      const value = rowKey.slice('workspace:'.length).trim()
      if (value !== '') return value
    }
    for (const key of ['data-workspace-id', 'data-workspaceid', 'data-workspace']) {
      const value = current.getAttribute(key)
      if (value?.trim()) return value.trim()
    }
    const fiberKey = Object.getOwnPropertyNames(current).find((key) => key.startsWith('__reactFiber$'))
    const fiber = fiberKey === undefined ? undefined : (current as unknown as Record<string, unknown>)[fiberKey]
    const id = findWorkspaceIdInFiber(fiber)
    if (id !== undefined) return id
    current = current.parentElement
  }
  return undefined
}

function findWorkspaceIdInFiber(value: unknown): string | undefined {
  let current = value
  for (let depth = 0; depth < 24 && isRecord(current); depth += 1) {
    for (const props of [current.memoizedProps, current.pendingProps]) {
      const id = findWorkspaceIdInProps(props)
      if (id !== undefined) return id
    }
    current = current.return
  }
  return undefined
}

function findWorkspaceIdInProps(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  for (const key of ['workspaceId', 'workspaceID']) {
    const id = readString(value[key])
    if (id !== undefined) return id
  }
  for (const key of ['workspace', 'group', 'row', 'item', 'value', 'data'] as const) {
    const workspace = asRecord(value[key])
    const id = readString(workspace?.workspaceId) ?? readString(workspace?.workspaceID) ?? readString(workspace?.id)
    if (id !== undefined) return id
  }
  return undefined
}

interface ReconcileArchiveEntryInput {
  readonly existing: HTMLElement | undefined
  readonly staleEntries: Set<HTMLElement>
  readonly container: HTMLElement
  readonly beforeNode: HTMLElement | null
  readonly workspaceId: string
  readonly items: readonly ArchivedSessionItem[]
  readonly expanded: boolean
  readonly onOpen: () => void
  readonly dom: Pick<Document, 'body' | 'createElement' | 'querySelector'>
  readonly t: CodingNsTranslator
  readonly mutateDom: (action: () => void) => void
}

/**
 * 就地复用已有归档入口，只在位置或内容实际变化时写入 DOM。
 * 避免流式输出或侧栏微调期间反复删除并重建左侧工作区节点，引起滚动容器抖动。
 */
function reconcileArchiveEntry(input: ReconcileArchiveEntryInput): void {
  const { existing, staleEntries, container, beforeNode, workspaceId, items, expanded, onOpen, dom, t, mutateDom } = input
  const expectedCount = String(items.length)
  const expectedExpanded = expanded ? 'true' : 'false'
  const expectedText = t('archive.entryCount', { count: items.length })
  if (existing !== undefined) {
    staleEntries.delete(existing)
    if (!isArchiveEntryPositioned(container, existing, beforeNode)) {
      mutateDom(() => {
        if (beforeNode !== null) container.insertBefore(existing, beforeNode)
        else container.appendChild(existing)
      })
    }
    if (existing.getAttribute(WORKSPACE_SESSION_ARCHIVE_COUNT_ATTRIBUTE) !== expectedCount
      || existing.getAttribute(WORKSPACE_SESSION_ARCHIVE_EXPANDED_ATTRIBUTE) !== expectedExpanded
      || existing.textContent !== expectedText) {
      mutateDom(() => {
        applyArchiveEntryState(existing, items.length, expanded, expectedText, t)
      })
    }
    return
  }
  const entry = createArchiveEntry(workspaceId, items, dom, expanded, onOpen, t)
  mutateDom(() => {
    if (beforeNode !== null) container.insertBefore(entry, beforeNode)
    else container.appendChild(entry)
  })
}

function isArchiveEntryPositioned(container: HTMLElement, entry: HTMLElement, beforeNode: HTMLElement | null): boolean {
  if (entry.parentElement !== container) return false
  const children = Array.from(container.children)
  if (beforeNode !== null) {
    const entryIndex = children.indexOf(entry)
    const beforeIndex = children.indexOf(beforeNode)
    return entryIndex >= 0 && beforeIndex === entryIndex + 1
  }
  return children.length > 0 && children[children.length - 1] === entry
}

function hasRelevantArchiveMutation(mutations: readonly MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'attributes') {
      const target = mutation.target
      if (isElementLike(target) && target.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
      if (isElementLike(target) && typeof target.getAttribute === 'function') {
        if (target.getAttribute('role') === 'treeitem') return true
        continue
      }
      return true
    }
    if (mutation.type !== 'childList' || isWorkspaceDecorationMutation(mutation)) continue
    const target = isElementLike(mutation.target) ? mutation.target : (mutation.target as { parentElement?: Element | null } | null)?.parentElement ?? null
    if (target !== null && isInsideNonWorkspacePane(target)) continue
    const inRow = target?.closest?.('[role="treeitem"]') != null
    if (!inRow && target !== null && isWorkspaceTreeContext(target)) return true
    if (inRow && target?.tagName === 'BUTTON' && isMoreSessionButton(target)) return true
    if (hasArchiveRelevantNodes(mutation.addedNodes, inRow) || hasArchiveRelevantNodes(mutation.removedNodes, inRow)) return true
  }
  return false
}

function isElementLike(node: unknown): node is Element {
  return typeof node === 'object' && node !== null && (
    (node as { nodeType?: unknown }).nodeType === 1
    || typeof (node as { tagName?: unknown }).tagName === 'string'
  )
}

function isInsideNonWorkspacePane(element: Element): boolean {
  if (typeof element.closest !== 'function') return false
  if (element.closest('[data-sidebar-right-panel], .workbench-auxiliary') != null) return true
  if (element.closest('[role="tree"]') !== null) return false
  return element.closest('[data-conversation-session]') !== null
}

function isWorkspaceTreeContext(element: Element): boolean {
  if (typeof element.closest !== 'function') return true
  return element.closest('[role="tree"], [role="treeitem"]') !== null
}

function hasArchiveRelevantNodes(nodes: NodeList | readonly Node[] | undefined, inRow: boolean): boolean {
  if (nodes === undefined || nodes.length === 0) return false
  for (const node of nodes) {
    if (!isElementLike(node) || node.matches?.('[data-sidebar-right-panel], .workbench-auxiliary')) continue
    if (typeof node.getAttribute === 'function') {
      const role = node.getAttribute('role')
      if (role === 'tree' || role === 'treeitem' || node.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null) return true
    }
    if (node.tagName === 'BUTTON' && isMoreSessionButton(node)) return true
    if (inRow) {
      for (const button of node.querySelectorAll?.('button') ?? []) {
        if (isMoreSessionButton(button)) return true
      }
    }
    if (typeof node.querySelector === 'function'
      && node.querySelector(`[role="tree"], [role="treeitem"], [${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`) !== null) {
      return true
    }
  }
  return false
}

export function findWorkspaceContainer(
  anchor: HTMLElement,
  workspaceId: string,
  resolveId: (element: Element) => string | undefined = resolveWorkspaceId,
): HTMLElement | null {
  let current = anchor.parentElement
  let fallback: HTMLElement | null = null
  for (let depth = 0; depth < 8 && current !== null; depth += 1) {
    // 找不到明确的工作区边界时不能继续向上回退到整个侧栏；一旦包含其他工作区
    // header，更上层祖先必然同样包含它们，直接停止避免继续向上重复扫描整棵树。
    if (containsForeignWorkspaceHeader(current, anchor, workspaceId, resolveId)) {
      break
    }
    fallback = current
    for (const button of current.querySelectorAll<HTMLElement>('button')) {
      if (isMoreSessionButton(button) && (button === anchor || resolveId(button) === workspaceId)) return current
    }
    for (const row of current.querySelectorAll<HTMLElement>('[role="treeitem"]')) {
      if (row.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
      if (row !== anchor && row.getAttribute('aria-expanded') === null) return current
    }
    current = current.parentElement
  }
  return fallback
}

function containsForeignWorkspaceHeader(
  container: HTMLElement,
  anchor: HTMLElement,
  workspaceId: string,
  resolveId: (element: Element) => string | undefined,
): boolean {
  for (const row of container.querySelectorAll<HTMLElement>('[role="treeitem"]')) {
    if (row.closest?.('[data-sidebar-right-panel], .workbench-auxiliary') != null) continue
    if (row === anchor || row.getAttribute('aria-expanded') === null) continue
    const rowWorkspaceId = resolveId(row)
    // 未能解析的另一个工作区也不能被当成当前工作区的容器处理。
    if (rowWorkspaceId === undefined || rowWorkspaceId !== workspaceId) return true
  }
  return false
}

function directChildFor(container: HTMLElement, descendant: HTMLElement): HTMLElement | null {
  let current: HTMLElement = descendant
  while (current.parentElement !== null && current.parentElement !== container) {
    current = current.parentElement
  }
  return current.parentElement === container ? current : null
}

function applyArchiveEntryState(
  entry: HTMLElement,
  count: number,
  expanded: boolean,
  label: string,
  t: CodingNsTranslator,
): void {
  entry.setAttribute('aria-label', t('archive.title'))
  entry.setAttribute(WORKSPACE_SESSION_ARCHIVE_COUNT_ATTRIBUTE, String(count))
  entry.setAttribute(WORKSPACE_SESSION_ARCHIVE_EXPANDED_ATTRIBUTE, expanded ? 'true' : 'false')
  entry.hidden = !expanded
  entry.setAttribute('aria-hidden', expanded ? 'false' : 'true')
  entry.textContent = label
  entry.style.display = expanded ? 'block' : 'none'
}

function createArchiveEntry(
  workspaceId: string,
  items: readonly ArchivedSessionItem[],
  dom: Pick<Document, 'body' | 'createElement' | 'querySelector'>,
  expanded: boolean,
  onOpen: () => void,
  t: CodingNsTranslator,
): HTMLElement {
  const entry = dom.createElement('button')
  entry.type = 'button'
  entry.setAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE, '')
  entry.setAttribute(WORKSPACE_SESSION_ARCHIVE_WORKSPACE_ATTRIBUTE, workspaceId)
  Object.assign(entry.style, {
    width: '100%',
    margin: '2px 0',
    padding: '7px 12px 7px 42px',
    border: '0',
    color: 'var(--dsw-alias-label-secondary, GrayText)',
    background: 'transparent',
    textAlign: 'left',
    cursor: 'pointer',
    font: 'inherit',
    fontSize: '12px',
  })
  applyArchiveEntryState(entry, items.length, expanded, t('archive.entryCount', { count: items.length }), t)
  entry.addEventListener('click', onOpen)
  return entry
}

function isMoreSessionButton(button: Element): boolean {
  const label = `${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`.replace(/\s+/gu, ' ')
  if (MORE_SESSION_PATTERN.test(label)) return true
  // React 文本节点可能被拆分或带换行，按三个稳定语义片段兜底识别。
  return /(?:展开|显示|expand|show)/iu.test(label)
    && /(?:其余|更多|remaining|more)/iu.test(label)
    && /(?:会话|sessions?)/iu.test(label)
}

function removeArchiveEntries(dom: Pick<Document, 'querySelectorAll'>): void {
  for (const node of dom.querySelectorAll<HTMLElement>(`[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`)) node.remove()
}

/**
 * 模态框渲染所需的最小 DOM 面：真实 Document 与测试假实现都满足。
 *
 * `createElementNS` 在部分测试假实现里缺失，取消归档图标据此退回字符占位。
 */
type ArchiveModalDom = Pick<Document, 'body' | 'createElement' | 'querySelector'>
  & Partial<Pick<Document, 'createElementNS'>>

/** 归档模态框的渲染上下文；工作区入口与行创建共用同一份依赖。 */
interface ArchiveModalContext {
  readonly dom: ArchiveModalDom
  readonly remote: CodingNsRemote
  readonly adapterIdForSession: (sessionId: string) => string | undefined
  readonly t: CodingNsTranslator
  readonly onChanged: () => void
  readonly onSessionUnarchived: ((sessionId: string) => void | Promise<void>) | undefined
  readonly isPendingDeletion?: (sessionId: string) => boolean
  readonly onCancelPendingDeletion?: (sessionId: string, title: string) => Promise<{ readonly cancelled: boolean; readonly unarchived: boolean }>
}

function openArchiveModal(
  items: readonly ArchivedSessionItem[],
  context: ArchiveModalContext,
): void {
  const { dom } = context
  closeArchiveModal(dom)
  if (dom.body === null || dom.body === undefined) return
  const t = context.t
  const overlay = dom.createElement('div')
  overlay.setAttribute(WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE, '')
  Object.assign(overlay.style, {
    position: 'fixed', inset: '0', zIndex: '9999', display: 'flex', alignItems: 'center', justifyContent: 'center',
    // 窄屏用视口比例收紧留白，给会话行留出「标签 + 归档时间」同排所需的宽度。
    padding: 'min(24px, 4vw)', boxSizing: 'border-box', background: 'var(--dsw-alias-bg-mask-1, rgba(0,0,0,.45))',
  })
  const surface = dom.createElement('section')
  surface.setAttribute('role', 'dialog')
  surface.setAttribute('aria-modal', 'true')
  surface.setAttribute('aria-label', t('archive.title'))
  Object.assign(surface.style, {
    width: 'min(860px, 100%)', maxHeight: 'min(720px, 90vh)', overflow: 'auto', boxSizing: 'border-box',
    padding: 'min(28px, 5vw) min(32px, 4vw)', borderRadius: '16px', color: dshThemeColor.labelPrimary,
    background: dshThemeColor.menuBackground, boxShadow: dshThemeColor.prominentShadow,
  })
  const header = dom.createElement('div')
  Object.assign(header.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', marginBottom: '18px' })
  const title = dom.createElement('h2')
  title.textContent = t('archive.title')
  Object.assign(title.style, { margin: '0', fontSize: '22px', fontWeight: '600' })
  const close = dom.createElement('button')
  close.type = 'button'
  close.setAttribute('aria-label', t('archive.close'))
  close.textContent = '×'
  Object.assign(close.style, { border: '0', background: 'transparent', color: 'inherit', fontSize: '30px', lineHeight: '1', cursor: 'pointer' })
  header.append(title, close)
  const search = dom.createElement('input')
  search.type = 'search'
  search.placeholder = t('archive.searchPlaceholder')
  search.setAttribute('aria-label', t('archive.searchPlaceholder'))
  Object.assign(search.style, { width: '100%', boxSizing: 'border-box', padding: '11px 14px', marginBottom: '16px', border: '1px solid var(--dsw-alias-border-l2, #d9d9d9)', borderRadius: '8px', color: 'inherit', background: 'var(--dsw-specific-input-major, Canvas)', font: 'inherit' })
  const list = dom.createElement('div')
  Object.assign(list.style, { display: 'flex', flexDirection: 'column', gap: '4px' })
  let displayItems = items
  const render = (): void => {
    list.replaceChildren()
    const keyword = search.value.trim().toLocaleLowerCase()
    const filtered = displayItems.filter((item) => archiveItemDisplayTitle(item, t).toLocaleLowerCase().includes(keyword))
    for (const item of filtered) list.appendChild(createArchiveRow(item, context))
    if (filtered.length === 0) {
      const empty = dom.createElement('p')
      empty.textContent = t('archive.empty')
      Object.assign(empty.style, { margin: '20px 0', color: 'var(--dsw-alias-label-secondary, GrayText)', textAlign: 'center' })
      list.appendChild(empty)
    }
  }
  close.addEventListener('click', () => closeArchiveModal(dom))
  // 与插件其它弹层一致：按下遮罩即关闭，点在面板内部不关闭。
  overlay.addEventListener('pointerdown', (event) => { if (event.target === overlay) closeArchiveModal(dom) })
  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeArchiveModal(dom)
  })
  search.addEventListener('input', render)
  surface.append(header, search, list)
  overlay.appendChild(surface)
  dom.body.appendChild(overlay)
  render()
  search.focus()
  void Promise.all([
    loadMissingSessionCreationTimes(items, context.remote.session),
    loadMissingSessionTitles(context.remote.session, items),
  ]).then(([creationTimes, projectedTitles]) => {
    if (creationTimes.size === 0 && projectedTitles.size === 0 || dom.querySelector(`[${WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE}]`) !== overlay) return
    displayItems = items.map((item) => {
      const createdAt = creationTimes.get(item.sessionId)
      const metadata = projectedTitles.get(item.sessionId)
      return {
        ...item,
        ...(item.createdAt !== undefined || createdAt === undefined ? {} : { createdAt }),
        ...(metadata?.title === undefined ? {} : { title: metadata.title }),
        ...(metadata?.blank === true ? { blank: true } : {}),
      }
    })
    render()
  })
}

async function loadMissingSessionCreationTimes(
  items: readonly ArchivedSessionItem[],
  api: RemoteSessionApi | undefined,
): Promise<ReadonlyMap<string, number>> {
  if (api?.follow === undefined) return new Map()
  const missing = items.filter((item) => item.createdAt === undefined)
  const creationTimes = new Map<string, number>()
  let nextIndex = 0
  await Promise.all(Array.from({ length: Math.min(4, missing.length) }, async () => {
    while (nextIndex < missing.length) {
      const item = missing[nextIndex]
      nextIndex += 1
      if (item === undefined) continue
      const createdAt = await readSessionCreationTime(api, item.sessionId)
      if (createdAt !== undefined) creationTimes.set(item.sessionId, createdAt)
    }
  }))
  return creationTimes
}

async function readSessionCreationTime(api: RemoteSessionApi, sessionId: string): Promise<number | undefined> {
  try {
    const stream = await api.follow!({
      address: { kind: 'session', sessionId },
      maxMessages: 1,
    })
    const iterator = stream[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      const header = asRecord(asRecord(first.value)?.header)
      return typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : undefined
    } finally {
      await iterator.return?.()
    }
  } catch {
    return undefined
  }
}

function createArchiveRow(
  item: ArchivedSessionItem,
  context: ArchiveModalContext,
): HTMLElement {
  const { dom, adapterIdForSession, t, isPendingDeletion, onCancelPendingDeletion, onChanged } = context
  const pendingDeletion = isPendingDeletion?.(item.sessionId) === true
  const displayTitle = archiveItemDisplayTitle(item, t)
  const row = dom.createElement('div')
  Object.assign(row.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '12px 0', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08))' })
  const content = dom.createElement('div')
  Object.assign(content.style, { minWidth: '0', flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: '4px' })
  // 移动端窄屏下第一行只保留标题，独占整行以避免被标签与时间挤压截断。
  const name = dom.createElement('strong')
  name.textContent = displayTitle
  name.title = displayTitle
  Object.assign(name.style, { minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '15px' })
  // Metadata wraps as needed so both timestamps remain readable on narrow screens.
  const meta = dom.createElement('div')
  Object.assign(meta.style, { minWidth: '0', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 12px' })
  meta.append(createAgentBadge(adapterIdForSession(item.sessionId), dom, t))
  const pendingBadge = pendingDeletion ? createPendingDeletionBadge(item.sessionId, dom, t) : undefined
  if (pendingBadge !== undefined) meta.append(pendingBadge)
  if (item.createdAt !== undefined) meta.append(createArchiveTimestamp('archive.createdAt', item.createdAt, dom, t))
  meta.append(createArchiveTimestamp('archive.archivedAt', item.archivedAt, dom, t))
  content.append(name, meta)
  if (pendingDeletion && onCancelPendingDeletion !== undefined) {
    const cancelBtn = dom.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.setAttribute('data-codingns-session-archive-cancel-delete', item.sessionId)
    cancelBtn.textContent = t('archive.cancelPendingDeletion')
    Object.assign(cancelBtn.style, {
      flex: '0 0 auto',
      padding: '4px 10px',
      borderRadius: '6px',
      border: `1px solid ${dshThemeColor.border}`,
      background: 'transparent',
      color: dshThemeColor.labelPrimary,
      fontSize: '12px',
      cursor: 'pointer',
      font: 'inherit',
    })
    cancelBtn.addEventListener('click', async () => {
      cancelBtn.disabled = true
      cancelBtn.textContent = t('archive.processing')
      const result = await onCancelPendingDeletion(item.sessionId, displayTitle)
      if (!result.cancelled) {
        cancelBtn.disabled = false
        cancelBtn.textContent = t('archive.cancelPendingDeletion')
        return
      }
      if (result.unarchived) {
        row.remove()
      } else {
        pendingBadge?.remove()
        cancelBtn.replaceWith(createRestoreButton(item, row, context))
      }
      onChanged()
    })
    row.append(content, cancelBtn)
    return row
  }
  const restore = createRestoreButton(item, row, context)
  row.append(content, restore)
  return row
}

function archiveItemDisplayTitle(item: ArchivedSessionItem, t: CodingNsTranslator): string {
  return item.blank === true ? t('sessionDeletion.untitled') : item.title
}

function createPendingDeletionBadge(
  sessionId: string,
  dom: Pick<Document, 'createElement'>,
  t: CodingNsTranslator,
): HTMLElement {
  const badge = dom.createElement('span')
  badge.setAttribute(WORKSPACE_SESSION_ARCHIVE_PENDING_DELETE_ATTRIBUTE, sessionId)
  badge.textContent = t('archive.pendingDeletionTag')
  Object.assign(badge.style, {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '1px 7px',
    borderRadius: '999px',
    border: `1px solid ${dshThemeColor.error}`,
    background: 'rgba(220, 38, 38, 0.12)',
    color: dshThemeColor.error,
    fontSize: '12px',
    fontWeight: '500',
    lineHeight: '1.4',
  })
  return badge
}

function createArchiveTimestamp(
  key: 'archive.createdAt' | 'archive.archivedAt',
  timestamp: number,
  dom: Pick<Document, 'createElement'>,
  t: CodingNsTranslator,
): HTMLElement {
  const time = dom.createElement('span')
  time.textContent = t(key, { time: formatArchiveTime(timestamp) })
  Object.assign(time.style, {
    minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    color: 'var(--dsw-alias-label-secondary, GrayText)', fontSize: '13px',
  })
  return time
}

/**
 * 行尾的取消归档按钮：图标按钮，不再占用一整行宽度。
 *
 * 图形沿用 DSH 原生归档行的 `IconUnarchiveOutlineRegular`，让插件模态框与原生
 * 界面语言一致；文字只保留在 `aria-label` 与 `title` 里。
 */
function createRestoreButton(
  item: ArchivedSessionItem,
  row: HTMLElement,
  context: ArchiveModalContext,
): HTMLButtonElement {
  const { dom, remote, t, onChanged, onSessionUnarchived } = context
  const unarchive = remote.workspace?.unarchiveSession
  const canUnarchive = typeof unarchive === 'function'
  const label = canUnarchive ? t('archive.restore') : t('archive.restoreUnsupported')
  const restore = dom.createElement('button')
  restore.type = 'button'
  restore.disabled = !canUnarchive
  restore.setAttribute('aria-label', label)
  restore.title = canUnarchive ? t('archive.restore') : t('archive.restoreUnsupportedTitle')
  Object.assign(restore.style, {
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    padding: '0',
    border: '0',
    borderRadius: '8px',
    color: 'var(--dsw-alias-label-secondary, GrayText)',
    background: 'transparent',
    cursor: canUnarchive ? 'pointer' : 'not-allowed',
    opacity: canUnarchive ? '1' : '0.55',
    font: 'inherit',
  })
  restore.append(createUnarchiveIcon(dom))
  // 内联 style 表达不了 :hover，与插件其它自绘按钮一致用监听器补齐交互态。
  if (canUnarchive) {
    restore.addEventListener('mouseenter', () => {
      restore.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08))'
    })
    restore.addEventListener('mouseleave', () => {
      restore.style.background = 'transparent'
    })
  }
  restore.addEventListener('click', async () => {
    if (!canUnarchive || unarchive === undefined) return
    restore.disabled = true
    restore.style.opacity = '0.55'
    restore.setAttribute('aria-label', t('archive.processing'))
    try {
      await unarchive({ sessionId: item.sessionId })
      row.remove()
      await onSessionUnarchived?.(item.sessionId)
      onChanged()
    } catch {
      restore.disabled = false
      restore.style.opacity = '1'
      restore.setAttribute('aria-label', label)
    }
  })
  return restore
}

/**
 * DSH 官方“取消归档”图标几何。
 *
 * 取值自 `@deepseek-ai/dsh-client-ui-primitives` 的 `IconUnarchiveOutlineRegular`
 * （DSH 0.2.0-rc.2，20×20 viewBox）。不 import primitives 的原因与
 * `mobile-sidebar-logo.ts` 相同：本模块是纯 DOM 控制器，要在没有 React 的 Node
 * 测试里直接运行；内联同一份路径才能保持与原生归档行的视觉一致。
 */
const UNARCHIVE_ICON_VIEWBOX = '0 0 20 20'
const UNARCHIVE_ICON_BOX_PATH = 'M15.8659 2.05975C17.2603 2.05995 18.3913 3.19096 18.3914 4.58527V5.4874C18.3914 6.02747 18.2192 6.52672 17.9303 6.93735C17.9336 6.96524 17.9388 6.99318 17.9388 7.02195V12.8884C17.9388 13.6345 17.9395 14.2379 17.8996 14.7254C17.8642 15.1593 17.7936 15.5499 17.6373 15.9141L17.5654 16.0685C17.278 16.6328 16.8405 17.1046 16.3038 17.434L16.0679 17.5661C15.66 17.7739 15.2196 17.8598 14.7237 17.9003C14.2362 17.9401 13.6327 17.9405 12.8867 17.9405H7.11122C6.36511 17.9405 5.76171 17.9401 5.27418 17.9003C4.84051 17.8649 4.44949 17.7952 4.08545 17.6391L3.93104 17.5661C3.36673 17.2785 2.89392 16.8414 2.56465 16.3044L2.43245 16.0685C2.22473 15.6608 2.13878 15.2211 2.09825 14.7254C2.05841 14.2379 2.05912 13.6345 2.05912 12.8884V7.02195C2.05912 6.99284 2.06422 6.96449 2.06758 6.93629C1.77931 6.52592 1.60858 6.02687 1.60858 5.4874V4.58527C1.60876 3.19084 2.73962 2.05975 4.1341 2.05975H15.8659ZM16.4984 7.92936C16.296 7.98169 16.0847 8.01288 15.8659 8.01291H4.1341C3.91478 8.01291 3.70246 7.98194 3.49955 7.92936V12.8884C3.49955 13.6582 3.50053 14.1927 3.53445 14.608C3.56769 15.0146 3.62923 15.244 3.71635 15.415L3.7925 15.5514C3.98339 15.8627 4.25749 16.1165 4.58464 16.2833L4.72529 16.3435C4.88095 16.3993 5.08638 16.4402 5.39158 16.4651C5.80685 16.4991 6.34138 16.5001 7.11122 16.5001H12.8867C13.6564 16.5001 14.1911 16.499 14.6063 16.4651C15.0128 16.432 15.2423 16.3703 15.4133 16.2833L15.5508 16.2061C15.8618 16.0152 16.116 15.7419 16.2827 15.415L16.3429 15.2732C16.3985 15.1177 16.4396 14.9128 16.4645 14.608C16.4985 14.1927 16.4984 13.6583 16.4984 12.8884V7.92936ZM4.1341 3.50019C3.53511 3.50019 3.0492 3.98631 3.04902 4.58527V5.4874C3.04902 6.08649 3.535 6.57248 4.1341 6.57248H15.8659C16.4648 6.57228 16.951 6.08638 16.951 5.4874V4.58527C16.9509 3.98644 16.4647 3.50038 15.8659 3.50019H4.1341Z'
const UNARCHIVE_ICON_ARROW_PATH = 'M10 14.1V10.1M7.85 12.05L10 9.9L12.15 12.05'

/** 内联取消归档 SVG；`createElementNS` 不可用时退回字符占位。 */
function createUnarchiveIcon(dom: ArchiveModalDom): Element {
  const createElementNS = dom.createElementNS?.bind(dom)
  if (createElementNS === undefined) {
    const fallback = dom.createElement('span')
    fallback.textContent = '↩'
    fallback.setAttribute('aria-hidden', 'true')
    return fallback
  }
  const svg = createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', UNARCHIVE_ICON_VIEWBOX)
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.style.display = 'block'
  svg.style.pointerEvents = 'none'
  const box = createElementNS('http://www.w3.org/2000/svg', 'path')
  box.setAttribute('fill-rule', 'evenodd')
  box.setAttribute('clip-rule', 'evenodd')
  box.setAttribute('fill', 'currentColor')
  box.setAttribute('d', UNARCHIVE_ICON_BOX_PATH)
  const arrow = createElementNS('http://www.w3.org/2000/svg', 'path')
  arrow.setAttribute('d', UNARCHIVE_ICON_ARROW_PATH)
  arrow.setAttribute('stroke', 'currentColor')
  arrow.setAttribute('stroke-width', '1')
  arrow.setAttribute('stroke-linecap', 'round')
  arrow.setAttribute('stroke-linejoin', 'round')
  svg.append(box, arrow)
  return svg
}

function createAgentBadge(
  adapterId: string | undefined,
  dom: Pick<Document, 'createElement'>,
  t: CodingNsTranslator,
): HTMLElement {
  const visual = providerVisual(adapterId, t)
  const badge = dom.createElement('span')
  badge.setAttribute(WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE, visual.adapterId ?? '')
  badge.textContent = visual.displayName
  Object.assign(badge.style, {
    flex: '0 0 auto',
    padding: '1px 8px',
    borderRadius: '999px',
    // 与插件其它徽章一致：实心文字色 + 同色低透明度底，深浅主题下都可读。
    color: visual.color,
    background: `color-mix(in srgb, ${visual.color} 14%, transparent)`,
    fontSize: '11px',
    fontWeight: '600',
    lineHeight: '18px',
    whiteSpace: 'nowrap',
  })
  return badge
}

function formatArchiveTime(timestamp: number): string {
  const value = timestamp < 10_000_000_000 ? timestamp * 1000 : timestamp
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function closeArchiveModal(dom: Pick<Document, 'querySelector'>): void {
  dom.querySelector<HTMLElement>(`[${WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE}]`)?.remove()
}

function normalizeRemote(value: unknown): CodingNsRemote {
  if (!isRecord(value)) return {}
  // DSH Client Remote 通常按 namespace 暴露；兼容部分宿主直接使用 service 名称。
  const workspace = asRecord(readRemoteProperty(value, 'workspace'))
    ?? asRecord(readRemoteProperty(value, 'workspaceController'))
  const session = asRecord(readRemoteProperty(value, 'session'))
    ?? asRecord(readRemoteProperty(value, 'sessionController'))
  return {
    ...(workspace ? { workspace: workspace as unknown as RemoteWorkspaceApi } : {}),
    ...(session ? { session: session as unknown as RemoteSessionApi } : {}),
  }
}

/** Cordis Remote 是受注入约束的代理，读取未声明的可选 namespace 会抛异常。 */
function readRemoteProperty(value: Record<string, any>, key: string): unknown {
  try {
    return value[key]
  } catch {
    return undefined
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((item) => { const result = readString(item); return result === undefined ? [] : [result] }) : []
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return isRecord(value) ? value : undefined
}

/** DSH Remote 的直接调用返回 RemoteResult；测试桩和旧宿主可能直接返回 value。 */
function unwrapRemoteValue(value: unknown): unknown {
  const record = asRecord(value)
  if (record === undefined || typeof record.ok !== 'boolean') return value
  return record.ok ? record.value : undefined
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
