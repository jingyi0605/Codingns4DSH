import { startSerialPolling } from './serial-polling.js'
import { createElement, Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { UseSessions } from '@deepseek-ai/dsh-client-ui-session/client'
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { GitBranchSnapshot, GitChangeItem, GitCommitChangedFile, GitCommitDiff, GitDiff, GitHistoryItem, GitHistoryOrigin, GitHistoryRef, GitHistoryScope, GitStatus } from '../shared/contracts/git.js'
import type { CodingNsClientFeatureModule, CodingNsClientServices, CodingNsRpcClient, CodingNsRpcResult } from './features/types.js'
import { MAX_GIT_COMMIT_MESSAGE_CHARS, type GitCommitMessageDraft } from '../shared/contracts/git.js'
import { GitManagementSettingsPanel } from './git-management-settings.js'
import { buildHistoryGraph, GRAPH_DASH_ARRAY, GRAPH_LANE_WIDTH, GRAPH_ROW_HEIGHT, laneCenterX, laneColor, laneStroke, laneDashed, isUnpushed, segmentStroke } from './git-history-graph.js'
import type { GitGraphLane, GitGraphRow } from './git-history-graph.js'
import { CODINGNS_RPC_CHANNEL } from '../shared/contracts/transport.js'
import { backdropPointerDownHandler, useDismissOnOutsidePointer } from './popup-dismiss.js'
import { debugWarn } from '../shared/debug.js'
import { dshSettingsToastStyle, dshThemeColor } from './theme.js'
import { gitPanelClass, installGitPanelStyles } from './git-panel-styles.js'
import { resolveCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'
import type { SettingsNotice } from './features/types.js'
import { notifyGitWorkspaceChanged } from './git-workspace-events.js'
import { parseNativeWorkspaceSnapshot, readNativeService, readNativeWorkspaceListStore, readNativeWorkspaceSnapshot } from './native-workspace-store.js'
import { parseVirtualSessionId, parseVirtualWorkspaceId } from '../shared/contracts/peer-host.js'
import { uiFontSize } from './font-scale.js'
import type { GitSessionWorktree, GitWorktreeItem, GitWorktreeSnapshot } from '../shared/contracts/git.js'
import { branchOptionValue, buildBranchOptions, followKey, groupBranchOptions, isSameWorktreePath, parseBranchOptionValue, pickWorktree, recommendWorktree, sameWorktreeList, worktreeOptionValue, worktreeRequestPath, type BranchOption, type ManualWorktreeChoice } from './git-worktree-selection.js'

// 单列 Git 视图需要一个稳定的分段控件；这里保持 React 结构简单，避免引入额外依赖。
function SegmentedControl<Value extends string>({ id, value, options, onChange, label, disabled }: { readonly id: string; readonly value: Value; readonly options: readonly { readonly value: Value; readonly label: string; readonly title?: string; readonly disabled?: boolean }[]; readonly onChange: (next: Value) => void; readonly label: string; readonly disabled?: boolean }): ReactElement {
  const index = Math.max(0, options.findIndex((option) => option.value === value))
  return createElement('div', { role: 'tablist', 'aria-label': label, className: gitPanelClass.segmented, style: { '--dsh-segment-count': options.length, '--dsh-segment-index': index } as CSSProperties },
    createElement('span', { 'aria-hidden': 'true', className: gitPanelClass.segmentedIndicator }),
    ...options.map((option) => createElement('button', {
      key: option.value, type: 'button', role: 'tab', id: `${id}-${option.value}`, 'aria-selected': option.value === value,
      tabIndex: option.value === value ? 0 : -1, disabled: disabled === true || option.disabled === true,
      className: gitPanelClass.segment, title: option.title, onClick: () => onChange(option.value),
    }, option.label)),
  )
}

export const GIT_PROVIDER_ID = 'codingns4dsh/git'
export const GIT_KIND = 'git'
const INITIAL_HISTORY_LIMIT = 50
const HISTORY_PAGE_SIZE = 100
/** 兼容早期调用方使用的面板标识；实际注册已迁移到右侧 Sidebar。 */
export const GIT_PANEL_ID = GIT_PROVIDER_ID

type GitTabProps = {
  readonly sessionId: string
  readonly useTabInfo: UseSidebarRightTabInfo
  readonly rpc: CodingNsRpcClient
  readonly remote?: unknown
  readonly uiContext?: Context
  readonly settings?: CodingNsClientServices['settings'] | undefined
  readonly t: CodingNsTranslator
}
type GitTabTitleProps = { readonly useTabInfo: UseSidebarRightTabInfo; readonly t: CodingNsTranslator }
type GitServices = { readonly rpc: CodingNsRpcClient; readonly remote?: unknown; readonly locale?: CodingNsLocale; readonly settings?: CodingNsClientServices['settings'] }
type GitOperation = 'fetch' | 'pull' | 'push' | 'undo' | 'refresh'

function gitOperationLabel(operation: GitOperation, t: CodingNsTranslator): string {
  return operation === 'fetch' ? t('git.opFetch') : operation === 'pull' ? t('git.opPull') : operation === 'push' ? t('git.opPush') : operation === 'undo' ? t('git.opUndo') : t('git.refresh')
}

interface GitSidebarTab {
  readonly id: string
  readonly kind: string
  readonly contentId?: string
}

interface GitSidebarOpenTabs {
  readonly getSnapshot: () => readonly { readonly sessionId: string; readonly tabId: string; readonly kind: string }[]
  readonly subscribe?: (listener: () => void) => () => void
}

interface GitSidebarRuntime {
  readonly openTabs?: GitSidebarOpenTabs
  readonly tabsIn?: (sessionId: string) => readonly GitSidebarTab[]
  readonly openTabIn?: (sessionId: string, kind: string) => void
  readonly closeIn?: (sessionId: string, tabId: string) => void
  readonly registerCloseHandler?: (kind: string, handler: (sessionId: string, tab: GitSidebarTab) => void) => () => void
}

interface GitPanelCache {
  readonly status: GitStatus
  readonly history: readonly GitHistoryItem[]
  readonly historyTotalCount: number
  readonly branches: GitBranchSnapshot | null
}

interface GitWorkspaceRecoveryProps {
  readonly useSessions: UseSessions
  readonly remote?: unknown
  readonly uiContext?: Context
  readonly sidebarRight: GitSidebarRuntime
}

interface GitTreeDirectory {
  readonly kind: 'directory'
  readonly name: string
  readonly path: string
  readonly fileCount: number
  readonly children: readonly GitTreeNode[]
}

interface GitTreeFile {
  readonly kind: 'file'
  readonly name: string
  readonly path: string
  readonly item: GitChangeItem
}

type GitTreeNode = GitTreeDirectory | GitTreeFile

interface MutableGitTreeDirectory {
  readonly kind: 'directory'
  readonly name: string
  readonly path: string
  readonly children: Map<string, MutableGitTreeDirectory | GitTreeFile>
}

/** 注册 DSH 右侧 Sidebar 的 Git 标签类型，数据按 Workspace 复用。 */
export function registerGitManagementUi(ctx: Context, services: GitServices): () => void {
  const t = resolveCodingNsTranslator(services.locale)
  const disposers: Array<() => void> = []
  disposers.push(installGitPanelStyles())
  const sidebarRight = ctx.sidebarRight as typeof ctx.sidebarRight & GitSidebarRuntime
  try {
    disposers.push(ctx.sidebarRightTabs.register({
      id: GIT_PROVIDER_ID,
      kind: GIT_KIND,
      multiple: false,
      priority: 'extension',
      title: () => t('git.tabTitle'),
      guide: [{ id: 'git', order: 40, title: () => t('git.tabTitle'), description: () => t('git.guideDescription'), icon: createGitPanelIcon(t) }],
    }))
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab', key: GIT_PROVIDER_ID,
      inject: () => ({ rpc: services.rpc, remote: services.remote, uiContext: ctx, settings: services.settings, t }),
    }, GitPanel)))
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title', key: GIT_PROVIDER_ID,
      inject: () => ({ t }),
    }, GitTabTitle)))
    disposers.push(ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay', id: 'codingns4dsh-git-workspace-recovery', order: 990,
      inject: () => ({ remote: services.remote, uiContext: ctx, sidebarRight }),
    }, GitWorkspaceRecovery)))
    if (typeof sidebarRight.registerCloseHandler === 'function') {
      disposers.push(sidebarRight.registerCloseHandler(GIT_KIND, (sessionId, tab) => closeGitWorkspaceTabs(sidebarRight, services.remote, sessionId, tab, ctx)))
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose()
    if (isDuplicateGitRegistration(error)) {
      debugWarn(`codingns4dsh: Git Sidebar 已注册，跳过重复注册: ${GIT_PROVIDER_ID}`)
      return () => {}
    }
    throw error
  }
  return () => { for (const dispose of disposers.reverse()) dispose() }
}

function isDuplicateGitRegistration(error: unknown): boolean {
  return error instanceof Error && /sidebarRight: (?:tab type id|tab kind) .* already registered/u.test(error.message)
}

function createGitPanelIcon(t: CodingNsTranslator): (props: { readonly size?: number | undefined }) => ReactElement {
  return function GitPanelIcon({ size = 16 }: { readonly size?: number | undefined }): ReactElement {
    return createElement('span', {
      title: t('git.panelLabel'), 'aria-label': t('git.panelLabel'), style: { display: 'inline-flex', width: size, height: size, alignItems: 'center', justifyContent: 'center', color: dshThemeColor.labelSecondary, fontSize: Math.max(12, size - 2), fontWeight: 700 },
    }, '⑂')
  }
}

function GitTabTitle({ useTabInfo, t }: GitTabTitleProps): ReactElement {
  useTabInfo()
  return createElement('span', { title: t('git.panelLabel'), 'aria-label': t('git.panelLabel'), style: tabTitleStyle }, t('git.tabTitle'))
}

/** Git RPC 和缓存只含 JSON 数据。按字段比较，避免为每次空轮询序列化整个仓库。 */
function sameGitData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameGitData(item, b[i]))
  const left = asRecord(a)
  const right = asRecord(b)
  if (!left || !right || Array.isArray(b)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameGitData(left[key], right[key]))
}

/** 事件回调使用最近一次提交的状态，避免仅因父组件重绘使整棵文件树和历史图失效。 */
function usePanelAction<Args extends unknown[]>(action: (...args: Args) => void): (...args: Args) => void {
  const latest = useRef(action)
  useLayoutEffect(() => { latest.current = action }, [action])
  return useCallback((...args: Args) => latest.current(...args), [])
}

function GitPanel(props: GitTabProps): ReactElement {
  const sessionId = String(props.sessionId)
  const t = props.t
  const settingsStore = useMemo(() => ({
    subscribe: (listener: () => void) => props.settings?.subscribe(listener) ?? (() => undefined),
    read: () => props.settings?.getSnapshot(),
  }), [props.settings])
  const settingsSnapshot = useSyncExternalStore(settingsStore.subscribe, settingsStore.read, settingsStore.read)
  const generationEnabled = settingsSnapshot?.value?.gitManagement?.commitMessageEnabled !== false
  const tabInfo = props.useTabInfo()
  // 聚合摘要晚到时重新解析归属；普通状态更新不应清空已经展开的 Git 视图。
  const projectedWorkspaceId = useGitWorkspaceSnapshot(props.uiContext, sessionId)
  const [workspaceId, setWorkspaceId] = useState<string | undefined>()
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [history, setHistory] = useState<readonly GitHistoryItem[]>([])
  const [branches, setBranches] = useState<GitBranchSnapshot | null>(null)
  const draft = useRef('')
  const [operationBusy, setBusy] = useState(false)
  const [generating, setGenerating] = useState(false)
  const busy = operationBusy || generating
  const [activeOperation, setActiveOperation] = useState<GitOperation | null>(null)
  const [toast, setToast] = useState<SettingsNotice | null>(null)
  const [diffView, setDiffView] = useState<GitCommitDiff | null>(null)
  const [fileDiff, setFileDiff] = useState<{ readonly path: string; readonly staged: boolean; readonly diff: GitDiff } | null>(null)
  const [activeColumn, setActiveColumn] = useState<'files' | 'history'>('files')
  const [worktrees, setWorktrees] = useState<readonly GitWorktreeItem[]>([])
  // 会话目录再次变化时，用户的手动选择作废，重新跟随会话。
  const sessionDirectory = useSessionWorkingDirectory(props.uiContext, sessionId)
  const [manualWorktree, setManualWorktree] = useState<ManualWorktreeChoice | null>(null)
  // 外部 Agent 不会更新会话目录；Host 根据它最近写入的文件推断所在检出。
  const [inferredWorktreePath, setInferredWorktreePath] = useState<string | null>(null)
  const follow = { directory: sessionDirectory, inferredPath: inferredWorktreePath }
  const selectedWorktree = pickWorktree(worktrees, follow, manualWorktree)
  const worktreePath = worktreeRequestPath(selectedWorktree)
  // 轮询任务在 Effect 闭包里运行，通过 ref 读取最新的会话目录和手动选择。
  const selectionRef = useRef({ follow, manual: manualWorktree })
  selectionRef.current = { follow, manual: manualWorktree }
  const pollRef = useRef<{ refresh(options?: { readonly afterPending?: boolean }): Promise<void> } | null>(null)
  const [historyScope, setHistoryScope] = useState<GitHistoryScope>('all')
  const [historyTotalCount, setHistoryTotalCount] = useState(0)
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false)
  const historyExpanded = useRef(false)
  const historyRequest = useRef(0)
  const refreshSucceeded = useRef(false)
  const gridVisible = status !== null && status.snapshot.enabled !== false

  useEffect(() => {
    if (toast === null) return
    const timer = globalThis.setTimeout(() => setToast(null), 3200)
    return () => globalThis.clearTimeout(timer)
  }, [toast])

  const notify = (kind: SettingsNotice['kind'], message: string): void => setToast({ kind, message })

  useEffect(() => {
    let disposed = false
    let cleanupTimer: (() => void) | undefined
    setToast(null)
    setWorkspaceId(undefined)
    setStatus(null)
    setHistory([])
    setHistoryTotalCount(0)
    historyExpanded.current = false
    setBranches(null)
    setDiffView(null)
    setFileDiff(null)
    historyRequest.current++
    setHistoryLoadingMore(false)
    let activeScope: string | undefined
    let previous: GitPanelCache | null = null
    let previousWorktrees: readonly GitWorktreeItem[] | undefined
    let previousInferred: string | null | undefined
    const apply = (next: GitPanelCache, persist: boolean): void => {
      const statusChanged = !sameGitData(previous?.status, next.status)
      const historyChanged = !sameGitData(previous?.history, next.history)
      const countChanged = previous?.historyTotalCount !== next.historyTotalCount
      const branchesChanged = !sameGitData(previous?.branches, next.branches)
      if (statusChanged) setStatus(next.status)
      if (historyChanged) setHistory(next.history)
      if (countChanged) setHistoryTotalCount(next.historyTotalCount)
      if (branchesChanged) setBranches(next.branches)
      previous = next
      if (persist && activeScope !== undefined && (statusChanged || historyChanged || countChanged || branchesChanged)) writeCache(activeScope, next)
    }
    const load = async (resolvedWorkspaceId: string, signal: AbortSignal): Promise<boolean | void> => {
      refreshSucceeded.current = false
      // 旧 Host 没有 git/worktrees：读取失败按「只有主检出」处理。
      const nextWorktrees = await call<GitWorktreeSnapshot>(props.rpc, 'git/worktrees', { workspaceId: resolvedWorkspaceId }, signal).then((value) => value.worktrees, () => [] as readonly GitWorktreeItem[])
      if (disposed) return
      if (!previousWorktrees || !sameWorktreeList(previousWorktrees, nextWorktrees)) {
        previousWorktrees = nextWorktrees
        setWorktrees(nextWorktrees)
      }
      // 只有仓库存在多个检出、且是本机会话时才需要推断；推断失败只是没有额外线索。
      const inferredPath = nextWorktrees.length > 1 && parseVirtualSessionId(sessionId) === null
        ? await call<GitSessionWorktree>(props.rpc, 'git/session-worktree', { workspaceId: resolvedWorkspaceId, sessionId }, signal).then((value) => value.path, () => null)
        : null
      if (disposed) return
      if (previousInferred !== inferredPath) {
        previousInferred = inferredPath
        setInferredWorktreePath(inferredPath)
      }
      const targetPath = worktreeRequestPath(pickWorktree(nextWorktrees, { directory: selectionRef.current.follow.directory, inferredPath }, selectionRef.current.manual))
      const cacheScope = cacheId(resolvedWorkspaceId, targetPath)
      if (activeScope !== cacheScope) {
        activeScope = cacheScope
        historyRequest.current++
        setHistoryLoadingMore(false)
        historyExpanded.current = false
        previous = null
        const cached = historyScope === 'all' ? readCache(cacheScope) : null
        if (cached) apply(cached, false)
        else {
          setStatus(null)
          setHistory([])
          setHistoryTotalCount(0)
          setBranches(null)
        }
      }
      try {
        const nextStatus = await call<GitStatus>(props.rpc, 'git/status', scoped(resolvedWorkspaceId, targetPath), signal)
        if (disposed) return
        if (nextStatus.snapshot.enabled === false) {
          if (historyExpanded.current) {
            historyExpanded.current = false
            historyRequest.current++
            setHistoryLoadingMore(false)
          }
          refreshSucceeded.current = true
          apply({ status: nextStatus, history: [], historyTotalCount: 0, branches: null }, historyScope === 'all')
          return
        }
        const [nextHistory, nextBranches] = await Promise.all([
          historyExpanded.current ? Promise.resolve(null) : call<{ items: readonly GitHistoryItem[]; totalCount: number }>(props.rpc, 'git/history', { ...scoped(resolvedWorkspaceId, targetPath), limit: INITIAL_HISTORY_LIMIT, offset: 0, scope: historyScope }, signal),
          call<GitBranchSnapshot>(props.rpc, 'git/branches', scoped(resolvedWorkspaceId, targetPath), signal),
        ])
        if (disposed) return
        const page = historyExpanded.current ? null : nextHistory
        apply({
          status: nextStatus,
          history: page?.items ?? previous?.history ?? [],
          historyTotalCount: page?.totalCount ?? previous?.historyTotalCount ?? 0,
          branches: normalizeBranchSnapshot(nextBranches),
        }, historyScope === 'all')
        refreshSucceeded.current = true
      } catch (error) {
        if (!disposed) notify('error', error instanceof Error ? error.message : String(error))
        return false
      }
    }
    void resolveGitWorkspaceId(props.remote, sessionId, props.uiContext).then((resolvedWorkspaceId) => {
      if (disposed) return
      if (resolvedWorkspaceId === undefined) { notify('error', t('git.noWorkspace')); return }
      rememberGitWorkspaceSession(sessionId, resolvedWorkspaceId)
      writeGitWorkspaceOpen(resolvedWorkspaceId, true)
      setWorkspaceId(resolvedWorkspaceId)
      const poll = startSerialPolling((signal) => load(resolvedWorkspaceId, signal), 5_000)
      pollRef.current = poll
      cleanupTimer = () => { pollRef.current = null; poll.dispose() }
    }).catch((error: unknown) => { if (!disposed) notify('error', error instanceof Error ? error.message : String(error)) })
    return () => { disposed = true; historyRequest.current++; cleanupTimer?.() }
  }, [props.remote, props.rpc, props.uiContext, sessionId, historyScope, projectedWorkspaceId])

  useEffect(() => {
    const close = (): void => {
      if (!tabInfo.tab.signal.aborted) return
      const resolvedWorkspaceId = workspaceBySession.get(sessionId)
      if (resolvedWorkspaceId !== undefined) writeGitWorkspaceOpen(resolvedWorkspaceId, false)
    }
    if (tabInfo.tab.signal.aborted) close()
    else tabInfo.tab.signal.addEventListener('abort', close, { once: true })
    return () => tabInfo.tab.signal.removeEventListener('abort', close)
  }, [sessionId, tabInfo.tab.signal])

  const run = async (action: string, payload: Record<string, unknown>, onSuccess?: (value: unknown) => void, operation?: GitOperation): Promise<void> => {
    if (workspaceId === undefined) { notify('error', t('git.noWorkspace')); return }
    setBusy(true)
    if (operation !== undefined) {
      setActiveOperation(operation)
      setToast({ kind: 'info', message: t('git.operationRunning', { operation: gitOperationLabel(operation, t) }) })
    } else {
      setToast(null)
    }
    const targetWorkspaceId = workspaceId
    const poll = pollRef.current
    try {
      if (action !== 'git/status') {
        const value = await call(props.rpc, action, { ...scoped(targetWorkspaceId, worktreePath), ...payload })
        notifyGitWorkspaceChanged(targetWorkspaceId)
        if (poll !== pollRef.current) return
        onSuccess?.(value)
        if (historyExpanded.current) {
          historyRequest.current++
          setHistoryLoadingMore(false)
          historyExpanded.current = false
          setHistory((current) => current.slice(0, INITIAL_HISTORY_LIMIT))
        }
      }
      await poll?.refresh({ afterPending: true })
      if (poll !== pollRef.current || !refreshSucceeded.current) return
      notify('success', operation === undefined ? t('git.operationCompleted') : t('git.operationDone', { operation: gitOperationLabel(operation, t) }))
    }
    catch (error) { notify('error', error instanceof Error ? error.message : String(error)) }
    finally {
      setBusy(false)
      if (operation !== undefined) {
        setActiveOperation(null)
      }
    }
  }

  const copyCommitHash = (commitHash: string): void => {
    void copyText(commitHash).then((copied) => notify(copied ? 'success' : 'error', copied ? t('git.commitHashCopied') : t('git.copyUnsupported')))
  }
  const copyCommitMessage = (value: string): void => {
    void copyText(value).then((copied) => notify(copied ? 'success' : 'error', copied ? t('git.commitMessageCopied') : t('git.copyUnsupported')))
  }
  const openCommitDiff = (commitHash: string): void => {
    if (workspaceId === undefined) return
    setBusy(true)
    notify('info', t('git.readingCommitDiff'))
    void call<GitCommitDiff>(props.rpc, 'git/commit-diff', { ...scoped(workspaceId, worktreePath), commitHash }).then((value) => {
      setDiffView(value)
      setToast(null)
    }).catch((error: unknown) => notify('error', error instanceof Error ? error.message : String(error))).finally(() => setBusy(false))
  }
  const openFileDiff = (path: string, staged: boolean): void => {
    if (workspaceId === undefined) return
    setBusy(true)
    notify('info', t('git.readingFileDiff'))
    void call<GitDiff>(props.rpc, 'git/diff', { ...scoped(workspaceId, worktreePath), path, staged }).then((value) => {
      setFileDiff({ path, staged, diff: value })
      setToast(null)
    }).catch((error: unknown) => notify('error', error instanceof Error ? error.message : String(error))).finally(() => setBusy(false))
  }
  const loadMoreHistory = (): void => {
    if (workspaceId === undefined || historyLoadingMore || history.length >= historyTotalCount) return
    const request = ++historyRequest.current
    setHistoryLoadingMore(true)
    historyExpanded.current = true
    void call<{ items: readonly GitHistoryItem[]; totalCount: number }>(props.rpc, 'git/history', { ...scoped(workspaceId, worktreePath), limit: HISTORY_PAGE_SIZE, offset: history.length, scope: historyScope }).then((page) => {
      if (request !== historyRequest.current) return
      setHistory((current) => {
        const known = new Set(current.map((item) => item.commitHash))
        return [...current, ...page.items.filter((item) => !known.has(item.commitHash))]
      })
      setHistoryTotalCount(page.totalCount)
    }).catch((error: unknown) => {
      if (request !== historyRequest.current) return
      historyExpanded.current = history.length > INITIAL_HISTORY_LIMIT
      notify('error', error instanceof Error ? error.message : String(error))
    }).finally(() => { if (request === historyRequest.current) setHistoryLoadingMore(false) })
  }
  // 一个下拉框同时表达分支与检出目录；会话所在目录对应的检出带「自动」标签。
  const followedWorktree = recommendWorktree(worktrees, follow)
  const branchOptions = useMemo(() => buildBranchOptions(branches?.local.map((branch) => branch.name) ?? [], worktrees, followedWorktree), [branches, worktrees, followedWorktree])
  const activeWorktree = selectedWorktree ?? worktrees.find((item) => item.branch !== null && item.branch === branches?.currentBranch) ?? worktrees.find((item) => item.main)
  const branchValue = worktrees.length > 1 && activeWorktree !== undefined ? worktreeOptionValue(activeWorktree) : branchOptionValue(branches?.currentBranch ?? '')
  const switchBranchOption = (value: string): void => {
    const parsed = parseBranchOptionValue(value)
    if (parsed === undefined) return
    if (parsed.kind === 'branch') { void run('git/switch', { branchName: parsed.key, create: false }); return }
    // 选回自动推荐的检出等于恢复跟随会话；选别的检出则只在当前会话目录下有效。
    const next = followedWorktree !== undefined && isSameWorktreePath(parsed.key, followedWorktree.path) ? null : { path: parsed.key, forKey: followKey(follow) }
    selectionRef.current = { follow, manual: next }
    setManualWorktree(next)
    void pollRef.current?.refresh({ afterPending: true })
  }
  const changes = useMemo(() => status?.changes ?? [], [status])
  const staged = useMemo(() => changes.filter(hasStagedChanges), [changes])
  const unstaged = useMemo(() => changes.filter(hasUnstagedChanges), [changes])
  const runGitOperation = (action: GitOperation): void => {
    if (action === 'refresh') { void run('git/status', {}, undefined, action); return }
    void run(`git/${action}`, {}, undefined, action)
  }
  const stageAll = (): void => { void run('git/stage', { targets: unstaged.map((item) => item.path) }) }
  const discardAll = (): void => { void run('git/discard', { targets: changes.map((item) => item.path) }) }
  const changeActions = {
    onOpenDiff: usePanelAction(openFileDiff),
    onAction: usePanelAction((action: string, path: string) => void run(`git/${action}`, { targets: [path] })),
    onBatchAction: usePanelAction((action: string, paths: readonly string[]) => void run(`git/${action}`, { targets: paths })),
  }
  const unstageAll = usePanelAction(() => void run('git/unstage', { targets: staged.map((item) => item.path) }))
  const stageRemaining = usePanelAction(stageAll)
  const historyActions = {
    onLoadMore: usePanelAction(loadMoreHistory),
    onSwitch: usePanelAction(switchBranchOption),
    onCopy: usePanelAction(copyCommitHash),
    onCopyMessage: usePanelAction(copyCommitMessage),
    onViewDiff: usePanelAction(openCommitDiff),
    onUndo: usePanelAction(() => runGitOperation('undo')),
  }
  const closeDiff = useCallback(() => setDiffView(null), [])
  const closeFileDiff = useCallback(() => setFileDiff(null), [])
  const panel = createElement('section', { className: gitPanelClass.panel, style: panelStyle, 'data-git-management-panel': 'true' },
    // 面板标题已由 Sidebar 标签页渲染，这里不再重复；只保留单列时的视图切换与摘要行内的操作菜单。
    gridVisible ? createElement('header', { className: gitPanelClass.columnSwitch, style: columnSwitchStyle },
      createElement(SegmentedControl<'files' | 'history'>, {
        id: 'codingns4dsh-git-view', value: activeColumn, onChange: setActiveColumn, label: t('git.viewSwitcherLabel'),
        options: [
          { value: 'files', label: t('git.switchToFiles'), title: t('git.switchToFiles') },
          { value: 'history', label: t('git.switchToHistory'), title: t('git.switchToHistory') },
        ],
      }),
    ) : null,
    toast === null ? null : createElement('div', { role: toast.kind === 'error' ? 'alert' : 'status', 'aria-live': 'polite', style: { ...dshSettingsToastStyle, position: 'absolute', top: 8, right: 'auto', left: '50%', transform: 'translateX(-50%)', width: 'min(300px, calc(100% - 24px))', pointerEvents: 'none', borderColor: toast.kind === 'error' ? dshThemeColor.error : toast.kind === 'success' ? dshThemeColor.success : dshThemeColor.border } }, toast.message),
    status === null ? createElement('div', { style: emptyStyle }, t('git.readingStatus')) : null,
    status !== null && status.snapshot.enabled === false ? createElement('section', { style: sectionStyle },
      createElement('strong', undefined, t('git.noRepository')),
      createElement('div', { style: mutedStyle }, t('git.initHint')),
      createElement('button', { type: 'button', disabled: busy, onClick: () => void run('git/init', {}), className: `${gitPanelClass.button} ${gitPanelClass.buttonPrimary}`, style: primaryButtonStyle }, t('git.init')),
    ) : null,
    status !== null ? createElement('div', { style: summaryRowStyle },
      // 操作菜单与摘要同处一行并靠右：双列时它留在全宽摘要行，不再被挤到标题行末尾。
      createElement('div', { style: summaryStyle }, t('git.summary', { staged: staged.length, unstaged: unstaged.length, total: historyTotalCount, scope: historyScope === 'all' ? t('git.allBranches') : t('git.currentBranch') })),
      createElement(GitOperationsMenu, { busy, activeOperation, hasRemote: Boolean(status.snapshot.hasRemote || branches?.remote.length), canUndo: history.length > 0, hasMoreVersions: history.length < historyTotalCount, stagedCount: staged.length, unstagedCount: unstaged.length, onStageAll: stageAll, onDiscardAll: discardAll, onLoadMore: loadMoreHistory, onOperation: runGitOperation, t }),
    ) : null,
    status !== null && status.snapshot.enabled !== false ? createElement('div', { className: gitPanelClass.contentGrid, style: contentGridStyle, 'data-active-column': activeColumn },
      createElement('div', { className: gitPanelClass.column, style: columnStyle, 'data-git-column': 'files' },
        createElement(CommitEditor, { draft, workspaceId, worktreePath, rpc: props.rpc, stagedCount: staged.length, busy, generating, generationEnabled, setGenerating, setToast, run, t }),
        staged.length > 0 ? createElement(ChangeSection, { title: t('git.stagedFiles'), staged: true, items: staged, busy, ...changeActions, onBulkAction: unstageAll, t }) : null,
        unstaged.length > 0 ? createElement(ChangeSection, { title: t('git.unstagedFiles'), staged: false, items: unstaged, busy, ...changeActions, onBulkAction: stageRemaining, t }) : null,
      ),
      createElement('div', { className: gitPanelClass.column, style: columnStyle, 'data-git-column': 'history' },
        createElement(HistorySection, { history, totalCount: historyTotalCount, hasMore: history.length < historyTotalCount, loadingMore: historyLoadingMore, ...historyActions, branches, branchOptions, branchValue, busy, scope: historyScope, hasRemote: Boolean(status?.snapshot.hasRemote || branches?.remote.length), onScopeChange: setHistoryScope, t }),
      ),
    ) : null,
  )
  // Fixed overlays must stay outside the layout containment used by container queries.
  return createElement(Fragment, undefined, panel,
    diffView !== null ? createElement(DiffViewer, { diff: diffView, onClose: closeDiff, t }) : null,
    fileDiff !== null ? createElement(FileDiffViewer, { path: fileDiff.path, staged: fileDiff.staged, diff: fileDiff.diff, onClose: closeFileDiff, t }) : null,
  )
}

interface CommitEditorProps {
  readonly draft: { current: string }
  readonly workspaceId: string | undefined
  readonly worktreePath: string | undefined
  readonly rpc: CodingNsRpcClient
  readonly stagedCount: number
  readonly busy: boolean
  readonly generating: boolean
  readonly generationEnabled: boolean
  readonly setGenerating: (value: boolean) => void
  readonly setToast: (value: SettingsNotice | null) => void
  readonly run: (action: string, payload: Record<string, unknown>, onSuccess?: () => void) => Promise<void>
  readonly t: CodingNsTranslator
}

function CommitEditor(props: CommitEditorProps): ReactElement {
  const { draft, workspaceId, worktreePath, stagedCount, busy, generating, generationEnabled, setGenerating, setToast, run, t } = props
  const [subject, updateSubject] = useState(draft.current)
  const setSubject = (message: string): void => {
    draft.current = message
    updateSubject(message)
  }
  const draftRequest = useRef<AbortController | null>(null)
  const notify = (kind: SettingsNotice['kind'], message: string): void => setToast({ kind, message })
  useEffect(() => {
    return () => {
      if (draftRequest.current === null) return
      draftRequest.current.abort()
      draftRequest.current = null
      setGenerating(false)
    }
  }, [workspaceId, generationEnabled, worktreePath, setGenerating])

  const commit = (): void => {
    const value = subject.trim()
    if (!value) { notify('error', t('git.commitMessageRequired')); return }
    void run('git/commit', { subject: value }, () => setSubject(''))
  }
  const generateMessage = async (): Promise<void> => {
    if (!generationEnabled || busy || workspaceId === undefined || draftRequest.current !== null) return
    const abort = new AbortController()
    draftRequest.current = abort
    setGenerating(true)
    notify('info', t('git.generatingMessage'))
    try {
      const draft = await call<GitCommitMessageDraft>(props.rpc, 'git/generate-message', scoped(workspaceId, worktreePath), abort.signal)
      if (abort.signal.aborted) return
      setSubject(draft.message)
      setToast(null)
    } catch (error) {
      if (!abort.signal.aborted) notify('error', error instanceof Error ? error.message : String(error))
    } finally {
      if (draftRequest.current === abort) { draftRequest.current = null; setGenerating(false) }
    }
  }
  return createElement('section', { style: commitSectionStyle },
    createElement('div', { style: sectionHeaderStyle },
      createElement('strong', undefined, t('git.commitChanges')),
      createElement('span', { style: mutedStyle }, stagedCount === 0 ? t('git.stagingEmpty') : t('git.stagedCount', { count: stagedCount })),
    ),
    createElement('div', { style: commitEditorRowStyle },
      createElement('textarea', { value: subject, disabled: busy || workspaceId === undefined, maxLength: MAX_GIT_COMMIT_MESSAGE_CHARS, className: gitPanelClass.field, onChange: (event: { currentTarget: { value: string } }) => setSubject(event.currentTarget.value), placeholder: t('git.commitPlaceholder'), rows: Math.min(8, subject.split('\n').length), style: commitSubjectStyle }),
      generationEnabled && createElement('button', { type: 'button', disabled: busy || workspaceId === undefined || stagedCount === 0, onClick: () => { void generateMessage() }, className: `${gitPanelClass.button} ${gitPanelClass.field}`, style: draftButtonStyle, title: t(generating ? 'git.generatingMessage' : 'git.draftMessage'), 'aria-label': t('git.draftMessage'), 'aria-busy': generating }, generating ? '…' : '✦'),
    ),
    createElement('div', { style: commitActionsStyle },
      createElement('button', { type: 'button', disabled: busy || workspaceId === undefined, onClick: () => void run('git/status', {}), className: `${gitPanelClass.button} ${gitPanelClass.field}`, style: refreshActionStyle }, t('git.refresh')),
      createElement('button', { type: 'button', disabled: busy || workspaceId === undefined || stagedCount === 0 || subject.trim().length === 0, onClick: commit, className: `${gitPanelClass.button} ${gitPanelClass.buttonPrimary}`, style: submitActionStyle }, t('git.commit')),
    ),
  )
}

const ChangeSection = memo(function ChangeSection({ title, staged, items, busy, onOpenDiff, onAction, onBatchAction, onBulkAction, t }: { readonly title: string; readonly staged: boolean; readonly items: readonly GitChangeItem[]; readonly busy: boolean; readonly onOpenDiff: (path: string, staged: boolean) => void; readonly onAction: (action: 'stage' | 'unstage' | 'discard', path: string) => void; readonly onBatchAction: (action: 'stage' | 'unstage' | 'discard', paths: readonly string[]) => void; readonly onBulkAction: () => void; readonly t: CodingNsTranslator }): ReactElement {
  const nodes = useMemo(() => buildChangeTree(items), [items])
  const renderNode = (node: GitTreeNode, depth: number): ReactElement => {
    if (node.kind === 'directory') {
      return createElement('details', { key: `dir:${node.path}`, open: true, style: treeDirectoryStyle },
        createElement('summary', { className: gitPanelClass.row, style: { ...treeRowStyle, paddingLeft: 8 + depth * 14 } },
          createElement('span', { style: treeChevronStyle }, '⌄'), createElement('span', { style: folderIconStyle }, '▰'), createElement('span', { style: fileNameStyle, title: node.path }, node.name), createElement('span', { style: mutedStyle }, node.fileCount),
          createElement('div', { className: gitPanelClass.rowActions, style: rowActionsStyle },
            createElement('button', { type: 'button', disabled: busy, onClick: (event: { stopPropagation: () => void; preventDefault: () => void }) => { event.preventDefault(); event.stopPropagation(); onBatchAction(staged ? 'unstage' : 'stage', collectTreeTargets(node)) }, className: gitPanelClass.action, style: iconActionStyle, title: staged ? t('git.unstageDirectory') : t('git.stageDirectory'), 'aria-label': staged ? t('git.unstageDirectory') : t('git.stageDirectory') }, staged ? '↶' : '+'),
            !staged ? createElement('button', { type: 'button', disabled: busy, onClick: (event: { stopPropagation: () => void; preventDefault: () => void }) => { event.preventDefault(); event.stopPropagation(); onBatchAction('discard', collectTreeTargets(node)) }, className: `${gitPanelClass.action} ${gitPanelClass.actionDanger}`, style: iconActionStyle, title: t('git.discardDirectory'), 'aria-label': t('git.discardDirectory') }, '×') : null,
          ),
        ),
        createElement('div', undefined, ...node.children.map((child) => renderNode(child, depth + 1))),
      )
    }
    return createElement('div', { key: `file:${node.path}`, className: gitPanelClass.row, style: { ...treeRowStyle, paddingLeft: 28 + depth * 14 }, onDoubleClick: () => onOpenDiff(node.path, staged) },
      createElement('span', { style: fileIconStyle }, fileIcon(node.name)),
      createElement('span', { title: node.path, style: fileNameStyle }, node.name),
      createElement('span', { style: fileStatusStyle }, changeStatus(node.item, staged)),
      createElement('div', { className: gitPanelClass.rowActions, style: rowActionsStyle },
        createElement('button', { type: 'button', disabled: busy, onClick: () => onAction(staged ? 'unstage' : 'stage', node.path), className: gitPanelClass.action, style: iconActionStyle, title: staged ? t('git.unstageFile') : t('git.stageFile'), 'aria-label': staged ? t('git.unstageFile') : t('git.stageFile') }, staged ? '↶' : '+'),
        !staged ? createElement('button', { type: 'button', disabled: busy, onClick: () => onAction('discard', node.path), className: `${gitPanelClass.action} ${gitPanelClass.actionDanger}`, style: iconActionStyle, title: t('git.discardFile'), 'aria-label': t('git.discardFile') }, '×') : null,
      ),
    )
  }
  return createElement('section', { style: sectionStyle },
    createElement('div', { style: sectionHeaderStyle }, createElement('strong', undefined, `${title} (${items.length})`), createElement('button', { type: 'button', disabled: busy, onClick: onBulkAction, className: gitPanelClass.action, style: iconActionStyle, title: staged ? t('git.unstageAll') : t('git.addAllToStaging'), 'aria-label': staged ? t('git.unstageAll') : t('git.addAllToStaging') }, staged ? '↶' : '+')),
    createElement('div', { style: treeStyle }, ...nodes.map((node) => renderNode(node, 0))),
  )
})

function GitOperationsMenu({ busy, activeOperation, hasRemote, canUndo, hasMoreVersions, stagedCount, unstagedCount, onStageAll, onDiscardAll, onLoadMore, onOperation, t }: { readonly busy: boolean; readonly activeOperation: GitOperation | null; readonly hasRemote: boolean; readonly canUndo: boolean; readonly hasMoreVersions: boolean; readonly stagedCount: number; readonly unstagedCount: number; readonly onStageAll: () => void; readonly onDiscardAll: () => void; readonly onLoadMore: () => void; readonly onOperation: (action: GitOperation) => void; readonly t: CodingNsTranslator }): ReactElement {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useDismissOnOutsidePointer(rootRef, open, () => setOpen(false))
  // 菜单项统一在点击后收起；关闭动作与具体操作解耦，避免每个按钮各写一次。
  const run = (action: () => void): (() => void) => () => { setOpen(false); action() }
  const operationText = activeOperation === null ? null : t('git.operationInProgress', { operation: gitOperationLabel(activeOperation, t) })
  const operationBadge = operationText === null ? null : createElement('span', { role: 'status', 'aria-live': 'polite', style: operationStatusStyle }, createElement('span', { className: gitPanelClass.progress, 'aria-hidden': 'true' }, '⟳'), operationText)
  return createElement('div', { ref: rootRef, style: menuStyle, 'data-git-operations-menu': 'true' },
    operationBadge,
    createElement('button', { type: 'button', disabled: busy, className: gitPanelClass.menuTrigger, style: iconActionStyle, title: t('git.operationsMenu'), 'aria-label': t('git.operationsMenu'), 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen((value) => !value) }, '⋯'),
    open && createElement('div', { role: 'menu', 'aria-label': t('git.operationsMenu'), className: gitPanelClass.menu, style: menuPopupStyle },
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy || unstagedCount === 0, onClick: run(onStageAll), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.stageAll')),
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy || stagedCount + unstagedCount === 0, onClick: run(onDiscardAll), className: `${gitPanelClass.menuItem} ${gitPanelClass.menuItemDanger}`, style: menuItemStyle }, t('git.discardAllChanges')),
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy || !hasRemote, onClick: run(() => onOperation('fetch')), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.opFetch')),
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy || !hasRemote, 'aria-busy': activeOperation === 'pull', onClick: run(() => onOperation('pull')), className: gitPanelClass.menuItem, style: menuItemStyle }, activeOperation === 'pull' ? t('git.pullRunning') : t('git.opPull')),
      // 工作区有未提交改动不影响已提交对象的 Push；Git Push 只发送提交记录。
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy || !hasRemote, 'aria-busy': activeOperation === 'push', onClick: run(() => onOperation('push')), className: gitPanelClass.menuItem, style: menuItemStyle }, activeOperation === 'push' ? t('git.pushRunning') : t('git.opPush')),
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy || !hasMoreVersions, onClick: run(onLoadMore), className: gitPanelClass.menuItem, style: menuItemStyle, title: t('git.viewAllVersions') }, t('git.loadMoreVersions')),
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy || !canUndo, onClick: run(() => onOperation('undo')), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.undoLastCommit')),
      createElement('button', { type: 'button', role: 'menuitem', disabled: busy, onClick: run(() => onOperation('refresh')), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.refresh')),
    ),
  )
}

interface ParsedDiffLine {
  readonly kind: 'context' | 'add' | 'remove' | 'hunk' | 'meta'
  readonly text: string
  readonly oldLineNo: number | null
  readonly newLineNo: number | null
}

const DiffViewer = memo(function DiffViewer({ diff, onClose, t }: { readonly diff: GitCommitDiff; readonly onClose: () => void; readonly t: CodingNsTranslator }): ReactElement {
  const files = useMemo(() => diff.files?.length ? diff.files : parseDiffFiles(diff.content), [diff.files, diff.content])
  return createElement('div', { style: diffOverlayStyle, onPointerDown: backdropPointerDownHandler(onClose) },
    createElement('section', { role: 'dialog', 'aria-modal': true, 'aria-label': t('git.commitDiff'), style: diffStyle },
      createElement('div', { style: sectionHeaderStyle }, createElement('strong', undefined, t('git.commitDiffTitle', { hash: diff.commitHash.slice(0, 8) })), createElement('button', { type: 'button', onClick: onClose, className: gitPanelClass.action, style: iconActionStyle, title: t('git.closeDiff'), 'aria-label': t('git.closeDiff') }, '×')),
      createElement('div', { style: diffBodyStyle },
        createElement('section', { style: diffFilesSectionStyle },
          createElement('div', { style: diffSectionHeaderStyle }, createElement('strong', undefined, t('git.changedFiles')), createElement('span', { style: diffCountStyle }, String(files.length))),
          files.length === 0 ? createElement('div', { style: diffEmptyStyle }, t('git.noFileChanges')) : createElement('div', { style: diffFileListStyle }, ...files.map((file) => createElement('div', { key: `${file.status}:${file.oldPath ?? ''}:${file.path}`, style: diffFileRowStyle }, createElement('span', { style: diffFileStatusStyle, 'data-status': file.status }, diffFileStatusLabel(file.status, t)), createElement('div', { style: diffFileNameStyle }, createElement('strong', undefined, file.path), file.oldPath ? createElement('span', { style: diffFileOldPathStyle }, t('git.originalPath', { path: file.oldPath })) : null), file.binary ? createElement('span', { style: diffBinaryStyle }, t('git.binary')) : null))),
        ),
        createElement('section', { style: diffDiffSectionStyle },
          createElement('div', { style: diffSectionHeaderStyle }, createElement('strong', undefined, 'Diff'), diff.truncated ? createElement('span', { style: diffTruncatedStyle }, t('git.truncated')) : null),
          createElement(DiffLines, { content: diff.content, t }),
        ),
      ),
    ),
  )
})

const DiffLines = memo(function DiffLines({ content, t }: { readonly content: string; readonly t: CodingNsTranslator }): ReactElement {
  const lines = useMemo(() => parseDiffLines(content), [content])
  if (lines.length === 0) return createElement('div', { style: diffEmptyStyle }, t('git.noTextDiff'))
  return createElement('div', { style: diffLinesStyle }, ...lines.map((line, index) => createElement('div', { key: `${index}:${line.kind}:${line.text}`, style: diffLineStyle(line.kind) }, createElement('span', { style: diffLineNumberStyle }, line.oldLineNo === null ? '' : String(line.oldLineNo)), createElement('span', { style: diffLineNumberStyle }, line.newLineNo === null ? '' : String(line.newLineNo)), createElement('code', { style: diffCodeStyle }, `${diffLinePrefix(line.kind)}${line.text}`))))
})

const FileDiffViewer = memo(function FileDiffViewer({ path, staged, diff, onClose, t }: { readonly path: string; readonly staged: boolean; readonly diff: GitDiff; readonly onClose: () => void; readonly t: CodingNsTranslator }): ReactElement {
  return createElement('div', { style: diffOverlayStyle, onPointerDown: backdropPointerDownHandler(onClose) },
    createElement('section', { role: 'dialog', 'aria-modal': true, 'aria-label': t('git.fileDiff'), style: diffStyle },
      createElement('div', { style: sectionHeaderStyle },
        createElement('strong', { style: fileDiffTitleStyle, title: path }, t('git.fileDiffTitle', { path })),
        createElement('div', { style: rowActionsStyle },
          createElement('span', { style: diffCountStyle }, staged ? t('git.staged') : t('git.unstaged')),
          createElement('button', { type: 'button', onClick: onClose, className: gitPanelClass.action, style: iconActionStyle, title: t('git.closeDiff'), 'aria-label': t('git.closeDiff') }, '×'),
        ),
      ),
      createElement('div', { style: diffBodyStyle },
        createElement('section', { style: diffDiffSectionStyle },
          createElement('div', { style: diffSectionHeaderStyle },
            createElement('strong', undefined, staged ? t('git.stagedDiffHead') : t('git.worktreeDiff')),
            diff.binary ? createElement('span', { style: diffBinaryStyle }, t('git.binaryFile')) : null,
            diff.truncated ? createElement('span', { style: diffTruncatedStyle }, t('git.truncated')) : null,
          ),
          createElement(DiffLines, { content: diff.content, t }),
        ),
      ),
    ),
  )
})

function parseDiffLines(content: string): readonly ParsedDiffLine[] {
  const lines: ParsedDiffLine[] = []
  let oldLine = 0
  let newLine = 0
  for (const rawLine of content.replace(/\r\n/gu, '\n').split('\n')) {
    if (rawLine.startsWith('diff --git') || rawLine.startsWith('index ') || rawLine.startsWith('--- ') || rawLine.startsWith('+++ ')) {
      lines.push({ kind: 'meta', text: rawLine, oldLineNo: null, newLineNo: null })
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(rawLine)
    if (hunk !== null) {
      oldLine = Number(hunk[1]); newLine = Number(hunk[2])
      lines.push({ kind: 'hunk', text: rawLine, oldLineNo: null, newLineNo: null })
      continue
    }
    if (rawLine.startsWith(' ') || rawLine === '') {
      lines.push({ kind: 'context', text: rawLine.slice(1), oldLineNo: oldLine, newLineNo: newLine }); oldLine += 1; newLine += 1; continue
    }
    if (rawLine.startsWith('+')) {
      lines.push({ kind: 'add', text: rawLine.slice(1), oldLineNo: null, newLineNo: newLine }); newLine += 1; continue
    }
    if (rawLine.startsWith('-')) {
      lines.push({ kind: 'remove', text: rawLine.slice(1), oldLineNo: oldLine, newLineNo: null }); oldLine += 1; continue
    }
    lines.push({ kind: 'meta', text: rawLine, oldLineNo: null, newLineNo: null })
  }
  return lines
}

function parseDiffFiles(content: string): readonly GitCommitChangedFile[] {
  const result: GitCommitChangedFile[] = []
  for (const line of content.split(/\r?\n/u)) {
    const match = /^diff --git a\/(.+) b\/(.+)$/u.exec(line)
    if (match === null) continue
    const path = match[2] ?? match[1] ?? ''
    if (path === '' || result.some((file) => file.path === path)) continue
    result.push({ path, oldPath: match[1] === path ? null : match[1] ?? null, status: 'M', binary: false })
  }
  return result
}

function diffFileStatusLabel(status: string, t: CodingNsTranslator): string { return status === 'A' ? t('git.statusAdded') : status === 'D' ? t('git.statusDeleted') : status === 'R' ? t('git.statusRenamed') : status === 'C' ? t('git.statusCopied') : t('git.statusModified') }
function diffLinePrefix(kind: ParsedDiffLine['kind']): string { return kind === 'add' ? '+' : kind === 'remove' ? '-' : kind === 'context' ? ' ' : '' }
/** Diff 行的配色与 DSH 内置 DiffBlock 完全对齐：同一组状态色 + 行底色 + 左侧 3px 色条。 */
function diffLineStyle(kind: ParsedDiffLine['kind']): CSSProperties {
  if (kind === 'add') return { ...diffLineBaseStyle, color: dshThemeColor.success, background: dshThemeColor.diffAddedBackground, boxShadow: `inset 3px 0 0 ${dshThemeColor.success}` }
  if (kind === 'remove') return { ...diffLineBaseStyle, color: dshThemeColor.error, background: dshThemeColor.diffDeletedBackground, boxShadow: `inset 3px 0 0 ${dshThemeColor.error}` }
  if (kind === 'hunk') return { ...diffLineBaseStyle, color: dshThemeColor.accent, background: dshThemeColor.surfaceSubtle, fontWeight: 600 }
  if (kind === 'meta') return { ...diffLineBaseStyle, color: dshThemeColor.labelTertiary }
  return diffLineBaseStyle
}

const HistorySection = memo(function HistorySection({ history, totalCount, hasMore, loadingMore, onLoadMore, branches, busy, scope, hasRemote, onScopeChange, branchOptions, branchValue, onSwitch, onCopy, onCopyMessage, onViewDiff, onUndo, t }: { readonly history: readonly GitHistoryItem[]; readonly totalCount: number; readonly hasMore: boolean; readonly loadingMore: boolean; readonly onLoadMore: () => void; readonly branches: GitBranchSnapshot | null; readonly busy: boolean; readonly scope: GitHistoryScope; readonly hasRemote: boolean; readonly onScopeChange: (scope: GitHistoryScope) => void; readonly branchOptions: readonly BranchOption[]; readonly branchValue: string; readonly onSwitch: (value: string) => void; readonly onCopy: (commitHash: string) => void; readonly onCopyMessage: (message: string) => void; readonly onViewDiff: (commitHash: string) => void; readonly onUndo: () => void; readonly t: CodingNsTranslator }): ReactElement {
  const graph = useMemo(() => buildHistoryGraph(history), [history])
  const groups = useMemo(() => groupHistoryByDate(history, t), [history, t])
  const graphWidth = graph.laneCount * GRAPH_LANE_WIDTH
  const rows: ReactElement[] = []
  for (const group of groups) {
    const firstIndex = group.items[0]?.index ?? 0
    rows.push(createElement('div', { key: `date:${group.key}`, style: historyDateHeaderStyle },
      createElement(GitGraphRails, { lanes: graph.rows[firstIndex]?.top ?? [], width: graphWidth, minHeight: 16 }),
      createElement('time', { dateTime: group.key, style: historyDateHeaderTextStyle }, group.label),
    ))
    for (const { item, index, timeLabel } of group.items) {
      rows.push(createElement(HistoryGraphRow, {
        key: item.commitHash, item, timeLabel, row: graph.rows[index] ?? EMPTY_GRAPH_ROW, width: graphWidth,
        busy, hasRemote, isHead: hasHeadRef(item), onCopy, onCopyMessage, onViewDiff, onUndo, t,
      }))
    }
  }
  return createElement('section', { style: sectionStyle },
    createElement('div', { style: sectionHeaderStyle },
      createElement('strong', { title: t('git.graphLegend') }, t('git.versionCount', { count: totalCount })),
      createElement('div', { style: historyHeaderActionsStyle },
        createElement('select', {
          value: scope, disabled: busy, className: gitPanelClass.select, style: scopeSelectStyle, title: t('git.scopeHint'), 'aria-label': t('git.scopeLabel'),
          onChange: (event: { currentTarget: { value: string } }) => onScopeChange(event.currentTarget.value === 'all' ? 'all' : 'head'),
        },
        createElement('option', { value: 'head' }, t('git.currentBranch')),
        createElement('option', { value: 'all' }, t('git.allBranches')),
        ),
        branches === null ? null : createElement('select', { value: branchValue, disabled: busy, className: gitPanelClass.select, style: branchSelectStyle, title: t(branchOptions.some((option) => option.auto) ? 'git.branchAutoHint' : 'git.switchBranch'), 'aria-label': t('git.switchBranch'), onChange: (event: { currentTarget: { value: string } }) => onSwitch(event.currentTarget.value) }, ...groupBranchOptions(branchOptions).map((group) => {
          const items = group.options.map((option) => createElement('option', { key: option.value, value: option.value }, branchOptionLabel(option, t)))
          // 检出目录只换查看位置；空闲分支才会在当前检出里执行切换，分开展示避免混淆。
          return group.kind === null ? createElement(Fragment, { key: 'flat' }, ...items) : createElement('optgroup', { key: group.kind, label: group.kind === 'worktree' ? t('git.groupWorktrees') : t('git.groupBranches') }, ...items)
        })),
      ),
    ),
    history.length === 0
      ? createElement('div', { style: mutedStyle }, t('git.noCommits'))
      // 行间不能留间距：每行的竖线只画到行底，一旦行与行之间有缝隙，泳道就会断成一段一段。
      : createElement('div', { style: historyListStyle }, ...rows),
    hasMore ? createElement('button', { type: 'button', disabled: busy || loadingMore, onClick: onLoadMore, className: `${gitPanelClass.button} ${gitPanelClass.field}`, style: loadMoreButtonStyle }, loadingMore ? t('git.loading') : t('git.loadMoreVersions')) : null,
  )
})

const EMPTY_GRAPH_ROW: GitGraphRow = { lane: 0, color: 0, through: [], merges: [], branches: [], top: [], bottom: [] }

function HistoryGraphRow({ item, timeLabel, row, width, busy, hasRemote, isHead, onCopy, onCopyMessage, onViewDiff, onUndo, t }: { readonly item: GitHistoryItem; readonly timeLabel: string; readonly row: GitGraphRow; readonly width: number; readonly busy: boolean; readonly hasRemote: boolean; readonly isHead: boolean; readonly onCopy: (commitHash: string) => void; readonly onCopyMessage: (message: string) => void; readonly onViewDiff: (commitHash: string) => void; readonly onUndo: () => void; readonly t: CodingNsTranslator }): ReactElement {
  const refs = sortHistoryRefs(item.refs ?? [])
  const nodeTitle = describeCommitNode(item, refs, hasRemote, t)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  useDismissOnOutsidePointer(menuRef, menuOpen, () => setMenuOpen(false))
  const runMenu = (action: () => void): (() => void) => () => { setMenuOpen(false); action() }
  return createElement('div', { className: gitPanelClass.row, style: historyRowStyle },
    createElement('div', { style: { ...graphGutterStyle, width }, 'aria-hidden': 'true' },
      createElement(GitGraphTrack, { row, width, head: isHead, title: nodeTitle }),
      refs.length === 0 ? null : createElement(GitGraphRails, { lanes: row.bottom, width, fill: true }),
    ),
    createElement('div', { style: historyRowBodyStyle },
      createElement('div', { style: historyRowMainStyle },
        createElement('code', { style: hashStyle }, item.commitHash.slice(0, 8)),
        createElement('span', { style: fileNameStyle, title: item.subject }, item.subject),
        createElement('time', {
          style: historyTimeStyle, dateTime: item.authoredAt,
          title: item.authorName === '' ? item.authoredAt : t('git.authorSuffix', { date: item.authoredAt, author: item.authorName }),
        }, timeLabel),
        createElement('div', { ref: menuRef, style: menuStyle },
          createElement('button', { type: 'button', className: gitPanelClass.menuTrigger, style: iconActionStyle, title: t('git.versionMenu'), 'aria-label': t('git.versionMenu'), 'aria-haspopup': 'menu', 'aria-expanded': menuOpen, onClick: () => setMenuOpen((value) => !value) }, '⋯'),
          menuOpen && createElement('div', { role: 'menu', 'aria-label': t('git.versionMenu'), className: gitPanelClass.menu, style: menuPopupStyle },
            createElement('button', { type: 'button', role: 'menuitem', onClick: runMenu(() => onViewDiff(item.commitHash)), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.viewChangesAndDiff')),
            createElement('button', { type: 'button', role: 'menuitem', onClick: runMenu(() => onCopy(item.commitHash)), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.copyCommitHash')),
            createElement('button', { type: 'button', role: 'menuitem', onClick: runMenu(() => onCopyMessage(buildCommitMessageText(item.subject, item.body))), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.copyCommitMessage')),
            createElement('button', { type: 'button', role: 'menuitem', onClick: runMenu(() => onCopy(item.commitHash)), className: gitPanelClass.menuItem, style: menuItemStyle }, t('git.copyVersionHash')),
            isHead ? createElement('button', { type: 'button', role: 'menuitem', disabled: busy, onClick: runMenu(onUndo), className: `${gitPanelClass.menuItem} ${gitPanelClass.menuItemDanger}`, style: menuItemStyle }, t('git.undoLastCommit')) : null,
          ),
        ),
      ),
      refs.length === 0 ? null : createElement('div', { style: historyRefListStyle }, ...refs.map((ref) => createElement('span', { key: `${ref.kind}:${ref.name}`, title: refTitle(ref, t), className: gitPanelClass.ref, style: historyRefPillStyle(ref.kind, ref.remoteName) }, `${refGlyph(ref.kind)} ${ref.name}`))),
    ),
  )
}

/** 标签顺序对齐 VS Code：当前分支 → 本地分支 → 远程分支 → 标签，同一提交的多个引用顺序稳定。 */
function sortHistoryRefs(refs: readonly GitHistoryRef[]): readonly GitHistoryRef[] {
  const rank = (kind: GitHistoryRef['kind']): number => kind === 'head' ? 0 : kind === 'local' ? 1 : kind === 'remote' ? 2 : 3
  return [...refs].sort((left, right) => rank(left.kind) - rank(right.kind) || left.name.localeCompare(right.name))
}

/** 未推送的线段画虚线：颜色说明「是谁的提交」，线型说明「还没进任何远程」。 */
function dashProps(origin: GitHistoryOrigin | undefined): { readonly strokeDasharray?: string } {
  return isUnpushed(origin) ? { strokeDasharray: GRAPH_DASH_ARRAY } : {}
}

/** 提交节点与它这一行的连线；坐标按 GRAPH_ROW_HEIGHT 计算，与主行高度严格对齐。 */
function GitGraphTrack({ row, width, head, title }: { readonly row: GitGraphRow; readonly width: number; readonly head: boolean; readonly title: string | null }): ReactElement {
  const mid = GRAPH_ROW_HEIGHT / 2
  const nodeX = laneCenterX(row.lane)
  // 节点保持泳道色：颜色负责拓扑，蓝虚线负责「未推送」，两者不互相覆盖。
  const color = laneColor(row.color)
  const children: ReactElement[] = []
  if (row.top.some((lane) => lane.lane === row.lane)) {
    children.push(createElement('line', { key: 'node-in', x1: nodeX, y1: 0, x2: nodeX, y2: mid, stroke: segmentStroke(row.incomingOrigin, row.color), strokeWidth: 1.5, ...dashProps(row.incomingOrigin) }))
  }
  for (const lane of row.through) {
    const x = laneCenterX(lane.lane)
    children.push(createElement('line', { key: `through:${lane.lane}`, x1: x, y1: 0, x2: x, y2: GRAPH_ROW_HEIGHT, stroke: laneStroke(lane), strokeWidth: 1.5, ...dashProps(lane.origin) }))
  }
  for (const merge of row.merges) {
    const x = laneCenterX(merge.lane)
    children.push(createElement('path', { key: `merge:${merge.lane}`, d: `M ${x} 0 C ${x} 5 ${nodeX} ${mid - 5} ${nodeX} ${mid}`, fill: 'none', stroke: laneStroke(merge), strokeWidth: 1.5, strokeLinecap: 'round', ...dashProps(merge.origin) }))
  }
  for (const branch of row.branches) {
    const x = laneCenterX(branch.lane)
    if (branch.lane === row.lane) children.push(createElement('line', { key: `branch:${branch.lane}`, x1: x, y1: mid, x2: x, y2: GRAPH_ROW_HEIGHT, stroke: laneStroke(branch), strokeWidth: 1.5, ...dashProps(branch.origin) }))
    else children.push(createElement('path', { key: `branch:${branch.lane}`, d: `M ${nodeX} ${mid} C ${nodeX} ${mid + 5} ${x} ${GRAPH_ROW_HEIGHT - 5} ${x} ${GRAPH_ROW_HEIGHT}`, fill: 'none', stroke: laneStroke(branch), strokeWidth: 1.5, strokeLinecap: 'round', ...dashProps(branch.origin) }))
  }
  // 与 VS Code 一致：普通提交是实心圆点，当前提交（HEAD）是带外环的靶心，一眼可辨。
  const nodeTitle = title === null ? undefined : createElement('title', { key: 'node-title' }, title)
  if (head) {
    children.push(createElement('circle', { key: 'head-ring', cx: nodeX, cy: mid, r: 6, fill: 'none', stroke: color, strokeWidth: 1.5 }))
    children.push(createElement('circle', { key: 'node', cx: nodeX, cy: mid, r: 3, fill: color, stroke: dshThemeColor.menuBackground, strokeWidth: 1.5 }, nodeTitle))
  } else {
    children.push(createElement('circle', { key: 'node', cx: nodeX, cy: mid, r: 3.6, fill: color, stroke: dshThemeColor.menuBackground, strokeWidth: 1.5 }, nodeTitle))
  }
  return createElement('svg', { width, height: GRAPH_ROW_HEIGHT, viewBox: `0 0 ${width} ${GRAPH_ROW_HEIGHT}`, 'aria-hidden': 'true', style: graphTrackStyle }, ...children)
}

/** 只画竖直贯穿线：日期分隔行与分支标签行用它延续泳道，避免提交图被行高切断。 */
function GitGraphRails({ lanes, width, minHeight, fill = false }: { readonly lanes: readonly GitGraphLane[]; readonly width: number; readonly minHeight?: number; readonly fill?: boolean }): ReactElement {
  return createElement('div', { style: { ...graphRailsStyle, width, ...(minHeight === undefined ? {} : { minHeight }), ...(fill ? { flex: '1 1 auto' } : {}) }, 'aria-hidden': 'true' },
    ...lanes.map((lane) => createElement('span', { key: lane.lane, style: graphRailStyle(lane.lane, laneStroke(lane), laneDashed(lane)) })),
  )
}

function hasHeadRef(item: GitHistoryItem): boolean {
  return (item.refs ?? []).some((ref) => ref.kind === 'head')
}

function refGlyph(kind: GitHistoryRef['kind']): string {
  return kind === 'head' ? '●' : kind === 'remote' ? '☁' : kind === 'tag' ? '⚑' : '⑂'
}

function refTitle(ref: GitHistoryRef, t: CodingNsTranslator): string {
  const kind = ref.kind === 'head' ? t('git.currentBranch') : ref.kind === 'remote' ? t('git.remoteBranch') : ref.kind === 'tag' ? t('git.tag') : t('git.localBranch')
  return t('git.refTitle', { kind, name: ref.name })
}

/** 归属不单独显示文字，只作为节点 tooltip：颜色与虚实已经表达了归属，说明放在悬浮提示里。 */
function describeCommitOrigin(origin: GitHistoryOrigin | undefined, hasRemote: boolean, t: CodingNsTranslator): string | null {
  if (origin === undefined) return null
  if (origin === 'local') return hasRemote ? t('git.originLocalWithRemote') : t('git.originLocalOnly')
  if (origin === 'synced') return t('git.originSynced')
  if (origin === 'remote') return t('git.originRemote')
  return t('git.originOtherBranch')
}

/** 悬浮节点时显示：短哈希、归属状态、该提交上的分支与标签名称。 */
function describeCommitNode(item: GitHistoryItem, refs: readonly GitHistoryRef[], hasRemote: boolean, t: CodingNsTranslator): string {
  const status = describeCommitOrigin(item.origin, hasRemote, t) ?? t('git.originUnknown')
  const parts = [`${item.commitHash.slice(0, 8)} ${item.subject}`, status]
  if (refs.length > 0) parts.push(t('git.branchesAndTags', { refs: refs.map((ref) => refTitle(ref, t)).join(t('git.refSeparator')) }))
  if (item.authorName !== '') parts.push(t('git.author', { name: item.authorName }))
  return parts.join('\n')
}

function buildChangeTree(items: readonly GitChangeItem[]): readonly GitTreeNode[] {
  const root = new Map<string, MutableGitTreeDirectory | GitTreeFile>()
  for (const item of items) {
    const parts = item.path.split('/').filter(Boolean)
    if (parts.length === 0) continue
    let current = root
    let parentPath = ''
    for (let index = 0; index < parts.length - 1; index += 1) {
      const name = parts[index]!
      parentPath = parentPath ? `${parentPath}/${name}` : name
      const existing = current.get(name)
      if (existing?.kind === 'directory') current = existing.children
      else {
        const directory: MutableGitTreeDirectory = { kind: 'directory', name, path: parentPath, children: new Map() }
        current.set(name, directory)
        current = directory.children
      }
    }
    const fileName = parts.at(-1)!
    current.set(fileName, { kind: 'file', name: fileName, path: item.path, item })
  }
  // 与父仓库 CodingNS 的 Git 文件树保持一致：连续的单子目录折叠成一行，
  // 让真正有分支的目录保留展开层级，避免深层目录把面板高度撑得过长。
  return compactChangeTreeNodes(finalizeChangeTree(root))
}

function finalizeChangeTree(nodes: Map<string, MutableGitTreeDirectory | GitTreeFile>): readonly GitTreeNode[] {
  return [...nodes.values()].map((node) => {
    if (node.kind === 'file') return node
    const children = finalizeChangeTree(node.children)
    const fileCount = children.reduce((total, child) => total + (child.kind === 'file' ? 1 : child.fileCount), 0)
    return { kind: 'directory' as const, name: node.name, path: node.path, children, fileCount }
  }).sort((left, right) => left.kind === right.kind ? left.name.localeCompare(right.name) : left.kind === 'directory' ? -1 : 1)
}

/** 将只有一个子目录的连续路径合并，复用父仓库的 compactSessionTreeNodes 语义。 */
function compactChangeTreeNodes(nodes: readonly GitTreeNode[]): readonly GitTreeNode[] {
  return nodes.map((node) => {
    if (node.kind !== 'directory') return node

    const compactedChildren = compactChangeTreeNodes(node.children)
    let name = node.name
    let path = node.path
    let children = compactedChildren

    while (children.length === 1 && children[0]?.kind === 'directory') {
      const child = children[0]
      name = `${name}/${child.name}`
      path = child.path
      children = child.children
    }

    return { kind: 'directory', name, path, children, fileCount: node.fileCount }
  })
}

function collectTreeTargets(node: GitTreeNode): readonly string[] {
  if (node.kind === 'file') return [node.path]
  return node.children.flatMap((child) => collectTreeTargets(child))
}

function hasStagedChanges(item: GitChangeItem): boolean { return item.staged || item.stagedStatus !== null }
function hasUnstagedChanges(item: GitChangeItem): boolean { return !item.staged || item.worktreeStatus !== null }
function changeStatus(item: GitChangeItem, staged: boolean): string { return staged ? item.stagedStatus ?? item.status : item.worktreeStatus ?? item.status }
function fileIcon(name: string): string { return name.endsWith('/') ? '▰' : name.includes('.') ? '·' : '□' }

interface GitWorkspaceApi { readonly follow?: () => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>> }
interface GitSessionApi { readonly list?: (request: { readonly cursor?: string }) => Promise<unknown> }
interface GitRemote { readonly workspace?: GitWorkspaceApi; readonly session?: GitSessionApi }

const GIT_WORKSPACE_OPEN_PREFIX = 'codingns4dsh.git.open.'
const GIT_WORKSPACE_STATE_EVENT = 'codingns4dsh-git-workspace-state'
const workspaceBySession = new Map<string, string>()
const closingWorkspaces = new Set<string>()

function GitWorkspaceRecovery({ useSessions, remote, uiContext, sidebarRight }: GitWorkspaceRecoveryProps): ReactElement | null {
  const selectSessionIds = useMemo(() => {
    let ids: readonly string[] = []
    return (value: unknown) => {
      const next = readSessionIds(value)
      if (ids.length !== next.length || next.some((id, index) => id !== ids[index])) ids = next
      return ids
    }
  }, [])
  const sessionIds = useSessions(selectSessionIds)
  const workspaceSnapshot = useGitWorkspaceSnapshot(uiContext)
  const [workspaceRevision, setWorkspaceRevision] = useState(0)
  const openTabs = readGitOpenTabs(sidebarRight)
  const openTabSnapshot = useSyncExternalStore(
    openTabs?.subscribe ?? noSubscribe,
    openTabs?.getSnapshot ?? noOpenTabs,
    openTabs?.getSnapshot ?? noOpenTabs,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const win = window
    const refresh = (): void => setWorkspaceRevision((value) => value + 1)
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key.startsWith(GIT_WORKSPACE_OPEN_PREFIX)) refresh()
    }
    win.addEventListener(GIT_WORKSPACE_STATE_EVENT, refresh)
    win.addEventListener('storage', onStorage)
    return () => { win.removeEventListener(GIT_WORKSPACE_STATE_EVENT, refresh); win.removeEventListener('storage', onStorage) }
  }, [])
  useEffect(() => {
    if (typeof sidebarRight.openTabIn !== 'function') return
    let disposed = false
    const recover = async (): Promise<void> => {
      const api = remote as GitRemote | undefined
      const workspaceItems = await readWorkspaceItems(api?.workspace, uiContext)
      if (disposed) return
      const direct = new Map<string, string>()
      for (const item of workspaceItems) {
        for (const id of item.sessionIds) if (!direct.has(id)) direct.set(id, item.workspaceId)
      }
      const tabs = new Map<string, GitSidebarTab[]>()
      for (const tab of openTabSnapshot) {
        const id = String(tab.sessionId)
        if (!id) continue
        const group = tabs.get(id) ?? []
        group.push({ id: String(tab.tabId), kind: tab.kind })
        tabs.set(id, group)
      }
      let fallback: ReturnType<typeof createWorkspaceFallback> | undefined
      const preferences = new Map<string, boolean | undefined>()
      const allSessionIds = new Set([...sessionIds, ...tabs.keys(), ...direct.keys()])
      for (const sessionId of allSessionIds) {
        // Store 增量会启动下一轮恢复；旧任务必须停止，不能继续为剩余会话发请求。
        if (disposed) return
        let workspaceId = direct.get(sessionId)
        if (workspaceId === undefined) {
          fallback ??= createWorkspaceFallback(api?.session, workspaceItems, uiContext)
          workspaceId = await fallback(sessionId).catch(() => undefined)
        }
        if (disposed) return
        if (workspaceId === undefined) continue
        rememberGitWorkspaceSession(sessionId, workspaceId)
        if (!preferences.has(workspaceId)) preferences.set(workspaceId, readGitWorkspaceOpen(workspaceId))
        const openState = preferences.get(workspaceId)
        if (openState === undefined) continue
        const existing = readGitTabs(sidebarRight, sessionId, tabs.get(sessionId) ?? [])
        if (openState === false) {
          for (const tab of existing) if (tab.kind === GIT_KIND) sidebarRight.closeIn?.(sessionId, tab.id)
          continue
        }
        if (existing.some((tab) => tab.kind === GIT_KIND)) continue
        sidebarRight.openTabIn?.(sessionId, GIT_KIND)
      }
    }
    void recover().catch((error: unknown) => { if (!disposed) debugWarn('Git workspace recovery failed', error) })
    return () => { disposed = true }
  }, [openTabSnapshot, remote, uiContext, sessionIds, sidebarRight, workspaceRevision, workspaceSnapshot])
  return null
}

function closeGitWorkspaceTabs(sidebar: GitSidebarRuntime, remote: unknown, sessionId: string, tab: GitSidebarTab, uiContext?: Context): void {
  const knownWorkspaceId = workspaceBySession.get(sessionId)
  if (knownWorkspaceId !== undefined) {
    closeKnownGitWorkspaceTabs(sidebar, knownWorkspaceId, sessionId, tab.id)
    return
  }
  void resolveGitWorkspaceId(remote, sessionId, uiContext).then((workspaceId) => {
    if (workspaceId === undefined) return
    rememberGitWorkspaceSession(sessionId, workspaceId)
    closeKnownGitWorkspaceTabs(sidebar, workspaceId, sessionId, tab.id)
  }).catch(() => undefined)
}

function closeKnownGitWorkspaceTabs(sidebar: GitSidebarRuntime, workspaceId: string, currentSessionId: string, currentTabId: string): void {
  writeGitWorkspaceOpen(workspaceId, false)
  if (closingWorkspaces.has(workspaceId)) return
  closingWorkspaces.add(workspaceId)
  try {
    for (const entry of readGitOpenTabs(sidebar)?.getSnapshot() ?? []) {
      if (entry.kind !== GIT_KIND || entry.sessionId === currentSessionId && entry.tabId === currentTabId) continue
      if (workspaceBySession.get(String(entry.sessionId)) !== workspaceId) continue
      sidebar.closeIn?.(String(entry.sessionId), String(entry.tabId))
    }
  } finally {
    closingWorkspaces.delete(workspaceId)
  }
}

function rememberGitWorkspaceSession(sessionId: string, workspaceId: string): void {
  const normalizedSessionId = sessionId.trim()
  const normalizedWorkspaceId = workspaceId.trim()
  if (normalizedSessionId !== '' && normalizedWorkspaceId !== '') workspaceBySession.set(normalizedSessionId, normalizedWorkspaceId)
}

function gitWorkspaceOpenKey(workspaceId: string): string { return `${GIT_WORKSPACE_OPEN_PREFIX}${workspaceId}` }
function readGitWorkspaceOpen(workspaceId: string): boolean | undefined {
  try {
    const value = localStorage.getItem(gitWorkspaceOpenKey(workspaceId))
    return value === null ? undefined : value === '1'
  } catch { return undefined }
}
function writeGitWorkspaceOpen(workspaceId: string, open: boolean): void {
  try {
    localStorage.setItem(gitWorkspaceOpenKey(workspaceId), open ? '1' : '0')
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(GIT_WORKSPACE_STATE_EVENT))
  } catch { /* 浏览器禁用存储时仅失去跨会话恢复。 */ }
}

function readGitOpenTabs(sidebar: GitSidebarRuntime): GitSidebarOpenTabs | undefined {
  try { return sidebar.openTabs } catch { return undefined }
}
function readGitTabs(sidebar: GitSidebarRuntime, sessionId: string, fallback: readonly GitSidebarTab[]): readonly GitSidebarTab[] {
  try {
    if (typeof sidebar.tabsIn === 'function') return sidebar.tabsIn(sessionId)
  } catch { /* 旧版没有已装配的 Session store，回退到全局索引。 */ }
  return fallback
}
function readSessionIds(value: unknown): readonly string[] {
  const record = asRecord(value)
  if (record === undefined) return []
  const result = new Set<string>()
  const byId = asRecord(record.byId)
  if (byId !== undefined) for (const sessionId of Object.keys(byId)) if (sessionId.trim() !== '') result.add(sessionId)
  for (const key of ['sessionId', 'currentSessionId', 'selectedSessionId']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') result.add(candidate)
  }
  for (const key of ['items', 'sessions']) {
    const items = record[key]
    if (!Array.isArray(items)) continue
    for (const item of items) {
      const itemRecord = asRecord(item)
      const candidate = itemRecord?.sessionId ?? itemRecord?.id
      if (typeof candidate === 'string' && candidate.trim() !== '') result.add(candidate)
    }
  }
  return [...result]
}
function noSubscribe(): () => void { return () => undefined }
const EMPTY_GIT_OPEN_TABS: readonly { readonly sessionId: string; readonly tabId: string; readonly kind: string }[] = []
function noOpenTabs(): readonly { readonly sessionId: string; readonly tabId: string; readonly kind: string }[] { return EMPTY_GIT_OPEN_TABS }

function useGitWorkspaceSnapshot(uiContext: Context | undefined, sessionId?: string): string | undefined {
  const store = readNativeWorkspaceListStore(uiContext)
  const projection = useMemo(() => {
    let previous: unknown
    let result: string | undefined
    return {
      subscribe: (listener: () => void) => store?.subscribe(listener) ?? noSubscribe(),
      read: () => {
        const raw = store?.getSnapshot()
        if (previous === raw) return result
        previous = raw
        const items = parseNativeWorkspaceSnapshot(raw)?.items
        result = sessionId === undefined
          ? JSON.stringify(items?.map(({ workspaceId, path, sessionIds }) => [workspaceId, path, sessionIds]))
          : items?.find((item) => item.sessionIds.includes(sessionId))?.workspaceId
        return result
      },
    }
  }, [store, uiContext, sessionId])
  return useSyncExternalStore(projection.subscribe, projection.read, () => undefined)
}

export async function resolveGitWorkspaceId(remote: unknown, sessionId: string, uiContext?: Context): Promise<string | undefined> {
  const api = remote as GitRemote | undefined
  const workspaces = await readWorkspaceItems(api?.workspace, uiContext)
  const direct = workspaces.find((item) => item.sessionIds.includes(sessionId))
  return direct?.workspaceId ?? createWorkspaceFallback(api?.session, workspaces, uiContext)(sessionId)
}

/** 缺失直接映射的旧会话共用一次列表读取，目录从当前层向上查找最近的本机工作区。 */
function createWorkspaceFallback(api: GitSessionApi | undefined, workspaces: readonly WorkspaceItem[], uiContext?: Context) {
  let sessions: Promise<(id: string) => SessionItem | undefined> | undefined
  const local = workspaces.filter((item) => parseVirtualWorkspaceId(item.workspaceId) === null)
  const paths = new Map<string, WorkspaceItem>()
  for (const item of local) {
    if (item.path === undefined) continue
    const path = normalizePath(item.path)
    const previous = paths.get(path)
    if (!previous || item.path.length > (previous.path?.length ?? 0)) paths.set(path, item)
  }
  return async (sessionId: string): Promise<string | undefined> => {
    // 虚拟会话必须由聚合列表确定工作区，不能按同名目录或唯一的本机工作区猜测。
    if (parseVirtualSessionId(sessionId) !== null) return undefined
    sessions ??= readSessionLookup(api, uiContext)
    const session = (await sessions)(sessionId)
    if (session?.workspaceId !== undefined) return session.workspaceId
    if (session?.cwd !== undefined) {
      let path = normalizePath(session.cwd)
      while (path) {
        const match = paths.get(path)
        if (match) return match.workspaceId
        const slash = path.lastIndexOf('/')
        if (slash <= 0) break
        path = path.slice(0, slash)
      }
    }
    return local.length === 1 ? local[0]?.workspaceId : undefined
  }
}

async function readWorkspaceItems(api: GitWorkspaceApi | undefined, uiContext?: Context): Promise<readonly WorkspaceItem[]> {
  // 与侧栏共用已经合并 PeerHost 的 Store；旧宿主没有 Store 时保留 Remote 回退。
  const snapshot = readNativeWorkspaceSnapshot(uiContext)
  if (snapshot !== undefined) return snapshot.items
  if (api?.follow === undefined) return []
  const source = await api.follow()
  const iterator = source[Symbol.asyncIterator]()
  const first = await iterator.next()
  await iterator.return?.()
  const unwrapped = asRecord(unwrapRemoteValue(first.value))
  const value = Array.isArray(unwrapped?.items) ? unwrapped : asRecord(unwrapped?.value)
  const items = Array.isArray(value?.items) ? value.items : []
  return items.flatMap((item) => {
    const record = asRecord(item)
    const workspaceId = record?.workspaceId
    if (typeof workspaceId !== 'string' || workspaceId.trim() === '') return []
    const rawSessionIds = record?.sessionIds
    const sessionIds = Array.isArray(rawSessionIds)
      ? rawSessionIds.filter((sessionId): sessionId is string => typeof sessionId === 'string')
      : []
    const path = typeof record?.path === 'string' && record.path.trim() !== '' ? record.path : undefined
    return [{ workspaceId, sessionIds, ...(path === undefined ? {} : { path }) }]
  })
}

interface WorkspaceItem { readonly workspaceId: string; readonly path?: string; readonly sessionIds: readonly string[] }
interface SessionItem { readonly workspaceId?: string; readonly cwd?: string }
async function readSessionLookup(api: GitSessionApi | undefined, uiContext?: Context): Promise<(id: string) => SessionItem | undefined> {
  const store = asRecord(readNativeService(uiContext, 'sessions', 'list'))
  // 原生 Store 缺少某个会话也不应再向 Host 拉取完整列表。
  const snapshot = typeof store?.getSnapshot === 'function'
    ? asRecord(store.getSnapshot())
    : api?.list === undefined ? undefined : await readLegacySessionList(api)
  const byId = asRecord(snapshot?.byId)
  if (byId) return (id) => sessionItem(asRecord(byId[id]))
  const sessions = new Map<string, SessionItem>()
  for (const item of Array.isArray(snapshot?.items) ? snapshot.items : []) {
    const record = asRecord(item)
    const id = record?.sessionId
    if (typeof id === 'string' && !sessions.has(id)) sessions.set(id, sessionItem(record) ?? {})
  }
  return (id) => sessions.get(id)
}

/**
 * 读取会话"当前所在目录"。头部 cwd 不可变，进入 worktree 后只有 `workingDirectory`
 * 投影会变化；已加载的基线优先，其次是列表摘要里的值。
 */
export function readSessionWorkingDirectory(uiContext: Context | undefined, sessionId: string): string | undefined {
  const store = asRecord(readNativeService(uiContext, 'sessions', 'list'))
  const snapshot = typeof store?.getSnapshot === 'function' ? asRecord((store as { getSnapshot(): unknown }).getSnapshot()) : undefined
  if (snapshot === undefined) return undefined
  const loaded = asRecord(asRecord(asRecord(snapshot.projectionsBySession)?.[sessionId])?.values)?.workingDirectory
  const summary = asRecord(asRecord(asRecord(snapshot.byId)?.[sessionId])?.projectionValues)?.workingDirectory
  for (const value of [loaded, summary]) if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return undefined
}

function useSessionWorkingDirectory(uiContext: Context | undefined, sessionId: string): string | undefined {
  const store = asRecord(readNativeService(uiContext, 'sessions', 'list')) as { subscribe?: (listener: () => void) => () => void } | undefined
  return useSyncExternalStore(
    (listener) => typeof store?.subscribe === 'function' ? store.subscribe(listener) : noSubscribe(),
    () => readSessionWorkingDirectory(uiContext, sessionId),
    () => undefined,
  )
}

function sessionItem(session: Record<string, unknown> | undefined): SessionItem | undefined {
  if (session === undefined) return undefined
  const workspaceId = typeof session.workspaceId === 'string' && session.workspaceId.trim() !== '' ? session.workspaceId : undefined
  const cwd = typeof session.cwd === 'string' && session.cwd.trim() !== '' ? session.cwd : undefined
  return workspaceId === undefined && cwd === undefined ? {} : { ...(workspaceId === undefined ? {} : { workspaceId }), ...(cwd === undefined ? {} : { cwd }) }
}

const legacySessionLists = new WeakMap<GitSessionApi, { readonly promise: Promise<Record<string, unknown> | undefined>; expiresAt: number }>()
async function readLegacySessionList(api: GitSessionApi): Promise<Record<string, unknown> | undefined> {
  const previous = legacySessionLists.get(api)
  if (previous !== undefined && Date.now() < previous.expiresAt) return previous.promise
  const promise = Promise.resolve().then(() => api.list!({})).then((value) => asRecord(unwrapRemoteValue(value)))
  // 在途请求不受缓存时间限制，慢响应也不会被下一批恢复任务重复发起。
  const entry = { promise, expiresAt: Infinity }
  legacySessionLists.set(api, entry)
  try {
    const result = await promise
    entry.expiresAt = Date.now() + 5_000
    return result
  } catch (error) {
    if (legacySessionLists.get(api)?.promise === promise) legacySessionLists.delete(api)
    throw error
  }
}
function normalizePath(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/\/+/u, '/')
  const withoutTrailingSlash = normalized.replace(/\/+$/u, '')
  const result = withoutTrailingSlash || '/'
  return /^[A-Za-z]:\//u.test(result) ? result.toLowerCase() : result
}
function asRecord(value: unknown): Record<string, unknown> | undefined { return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined }
function unwrapRemoteValue(value: unknown): unknown {
  const record = asRecord(value)
  if (record === undefined || typeof record.ok !== 'boolean') return value
  return record.ok ? record.value : undefined
}
/** 选项文字：分支名；游离 HEAD 的检出显示「目录名 · 游离 HEAD」；自动推荐的检出名称后带「自动」。 */
function branchOptionLabel(option: BranchOption, t: CodingNsTranslator): string {
  const folder = (option.worktree?.path ?? '').replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? ''
  const name = option.name !== '' ? option.name : t('git.worktreeLinked', { name: folder, branch: t('git.worktreeDetached') })
  return option.auto ? t('git.branchAuto', { name }) : name
}
function cacheKey(scope: string): string { return `codingns4dsh.git.${scope}` }
/** 主检出沿用旧缓存键；linked worktree 按目录分开缓存，避免切换时闪出别的检出的数据。 */
function cacheId(workspaceId: string, worktreePath: string | undefined): string { return worktreePath === undefined ? workspaceId : `${workspaceId}\u0000${worktreePath}` }
function scoped(workspaceId: string, worktreePath: string | undefined): { readonly workspaceId: string; readonly worktreePath?: string } { return worktreePath === undefined ? { workspaceId } : { workspaceId, worktreePath } }
function readCache(scope: string): GitPanelCache | null { try { const value = JSON.parse(localStorage.getItem(cacheKey(scope)) ?? 'null') as { status?: GitStatus; history?: readonly GitHistoryItem[]; historyTotalCount?: number; branches?: GitBranchSnapshot | null } | null; if (!value?.status || typeof value.historyTotalCount !== 'number') return null; return { status: value.status, history: value.history ?? [], historyTotalCount: value.historyTotalCount, branches: normalizeBranchSnapshot(value.branches ?? null) } } catch { return null } }
function writeCache(scope: string, value: GitPanelCache): void { try { localStorage.setItem(cacheKey(scope), JSON.stringify(value)) } catch { /* 浏览器禁用存储时仅失去缓存 */ } }
function normalizeBranchSnapshot(value: GitBranchSnapshot | null): GitBranchSnapshot | null {
  if (value === null) return null
  const normalize = (item: GitBranchSnapshot['local'][number], fallbackRemote: boolean): GitBranchSnapshot['local'][number] | null => {
    const rawName = typeof item.name === 'string' ? item.name.trim() : ''
    if (rawName === '') return null
    const fields = rawName.split(/%x1f/iu)
    const name = (fields[0] ?? '').trim()
    if (name === '') return null
    const upstream = (fields[2] ?? item.upstream ?? '').trim()
    return { name, current: item.current || fields[1] === '*', upstream: upstream || null, remote: item.remote || fallbackRemote || name.startsWith('refs/remotes/') }
  }
  const local = value.local.flatMap((item) => {
    const normalized = normalize(item, false)
    return normalized?.remote === true ? [] : normalized === null ? [] : [normalized]
  })
  const remote = value.remote.flatMap((item) => {
    const normalized = normalize(item, true)
    return normalized === null ? [] : [normalized]
  })
  const currentFields = value.currentBranch.split(/%x1f/iu)
  const currentBranch = (currentFields[0] ?? value.currentBranch).trim() || 'HEAD'
  return { currentBranch, local, remote }
}
async function call<T = unknown>(rpc: CodingNsRpcClient, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<T> { let result: CodingNsRpcResult; try { result = await rpc.call(CODINGNS_RPC_CHANNEL, endpoint, payload, signal) } catch (error) { if (!/HTTP (?:404|405)\b/u.test(error instanceof Error ? error.message : String(error))) throw error; result = await rpc.call('/api', `codingns/${endpoint}`, payload, signal) } if (!result.ok) throw new Error(result.error.message); return result.value as T }
async function copyText(value: string): Promise<boolean> { try { if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') return false; await navigator.clipboard.writeText(value); return true } catch { return false } }
interface GitHistoryGroup {
  readonly key: string
  readonly label: string
  readonly items: readonly { readonly item: GitHistoryItem; readonly index: number; readonly timeLabel: string }[]
}

function groupHistoryByDate(history: readonly GitHistoryItem[], t: CodingNsTranslator): readonly GitHistoryGroup[] {
  const groups: Array<{ readonly key: string; readonly label: string; readonly items: Array<{ readonly item: GitHistoryItem; readonly index: number; readonly timeLabel: string }> }> = []
  for (const [index, item] of history.entries()) {
    const timestamp = formatHistoryTimestamp(item.authoredAt, t)
    const current = groups.at(-1)
    if (current?.key === timestamp.key) {
      current.items.push({ item, index, timeLabel: timestamp.timeLabel })
      continue
    }
    groups.push({ key: timestamp.key, label: timestamp.dateLabel, items: [{ item, index, timeLabel: timestamp.timeLabel }] })
  }
  return groups
}

function formatHistoryTimestamp(value: string, t: CodingNsTranslator): { readonly key: string; readonly dateLabel: string; readonly timeLabel: string } {
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return { key: 'unknown', dateLabel: t('git.unknownDate'), timeLabel: t('git.unknownTime') }
  const parts = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(timestamp)
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? ''
  return { key: `${get('year')}-${get('month')}-${get('day')}`, dateLabel: t('git.dateLabel', { month: get('month'), day: get('day') }), timeLabel: `${get('hour')}:${get('minute')}` }
}
function buildCommitMessageText(subject: string, body: string): string { const normalizedSubject = subject.trim(); const normalizedBody = body.trim(); return normalizedBody ? `${normalizedSubject}\n\n${normalizedBody}` : normalizedSubject }

const REMOTE_REF_PALETTE = ['#8b5cf6', '#ef4444', '#10b981', '#f59e0b', '#06b6d4', '#ec4899'] as const

function resolveRemotePaletteIndex(remoteName: string | null): number {
  if (remoteName === null) return 0
  let hash = 0
  for (const character of remoteName) hash = (hash * 33 + character.charCodeAt(0)) >>> 0
  return hash % REMOTE_REF_PALETTE.length
}

/**
 * 分支标签的配色按「在哪」分色，而不是按名称：当前分支＝品牌蓝，本地分支＝绿，
 * 远程分支＝按远程名散列到固定调色板，标签＝琥珀。色相拉开后，一眼就能区分本地与远程。
 */
function historyRefPillStyle(kind: GitHistoryRef['kind'], remoteName: string | null): CSSProperties {
  if (kind === 'remote') {
    const color = REMOTE_REF_PALETTE[resolveRemotePaletteIndex(remoteName)]!
    return { ...historyRefPillBaseStyle, border: `.5px solid color-mix(in srgb, ${color} 40%, transparent)`, background: `color-mix(in srgb, ${color} 14%, transparent)`, color }
  }
  if (kind === 'tag') return { ...historyRefPillBaseStyle, border: '.5px solid color-mix(in srgb, #d98324 42%, transparent)', background: 'color-mix(in srgb, #d98324 15%, transparent)', color: '#b26a12' }
  // 本地分支用绿色，与远程调色板中的绿区分开：本地分支恒为绿，远程绿只出现在同名远程上。
  if (kind === 'local') return { ...historyRefPillBaseStyle, border: '.5px solid color-mix(in srgb, #10b981 40%, transparent)', background: 'color-mix(in srgb, #10b981 14%, transparent)', color: '#0f8a63' }
  return { ...historyRefPillBaseStyle, border: '.5px solid color-mix(in srgb, #4f9cff 42%, transparent)', background: 'color-mix(in srgb, #4f9cff 16%, transparent)', color: '#2b74d8' }
}

function graphRailStyle(lane: number, stroke: string, dashed = false): CSSProperties {
  const background = dashed ? `repeating-linear-gradient(to bottom, ${stroke} 0 3px, transparent 3px 6px)` : stroke
  return { position: 'absolute', top: 0, bottom: 0, left: laneCenterX(lane) - 0.75, width: 1.5, borderRadius: dashed ? 0 : 1, background }
}

// 面板根节点不再铺底色：DSH 右侧栏的其它面板都是透明的，继承 Sidebar 表面色才不会出现色块接缝。
const panelStyle: CSSProperties = { position: 'relative', userSelect: 'none', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 12, height: '100%', minHeight: 0, padding: '12px 14px 20px', overflow: 'auto', color: dshThemeColor.labelPrimary }
const tabTitleStyle: CSSProperties = { display: 'inline-flex', alignItems: 'center', minWidth: 0, color: dshThemeColor.labelPrimary, fontSize: uiFontSize(12) }
// SegmentedControl 自带 indicator 与键盘走查；外层占满面板宽度后再将控件居中。类名负责在双列时整行隐藏。
const columnSwitchStyle: CSSProperties = { alignItems: 'center', justifyContent: 'center', width: '100%', minWidth: 0 }
// 摘要行：文本占满剩余宽度，Git 操作菜单固定贴右，双列全宽时也不会被换到下一行。
const summaryRowStyle: CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0, minHeight: 24 }
const summaryStyle: CSSProperties = { minWidth: 0, color: dshThemeColor.labelSecondary, fontSize: uiFontSize(12) }
const contentGridStyle: CSSProperties = { display: 'grid', alignItems: 'start', gap: 12 }
const columnStyle: CSSProperties = { flexDirection: 'column', gap: 12, minWidth: 0 }
// 卡片用 layer-1：与 DSH 内置卡片同层，暗色下只比侧栏表面亮一档。
const sectionStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 8, padding: 10, border: `.5px solid ${dshThemeColor.menuBorder}`, borderRadius: 8, background: dshThemeColor.cardBackground }
const sectionHeaderStyle: CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 24, fontSize: uiFontSize(12) }
const treeStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 1 }
const treeDirectoryStyle: CSSProperties = { minWidth: 0 }
const treeRowStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: 7, minHeight: 28, paddingLeft: 4, paddingRight: 2, borderRadius: 4, fontSize: uiFontSize(12) }
const treeChevronStyle: CSSProperties = { width: 12, color: dshThemeColor.labelTertiary, fontSize: uiFontSize(12) }
const folderIconStyle: CSSProperties = { color: dshThemeColor.accent, fontSize: uiFontSize(11) }
const fileIconStyle: CSSProperties = { width: 12, color: dshThemeColor.labelTertiary, fontSize: uiFontSize(12), textAlign: 'center' }
const fileNameStyle: CSSProperties = { minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
const fileStatusStyle: CSSProperties = { color: dshThemeColor.labelTertiary, fontFamily: dshThemeColor.codeFont, fontSize: uiFontSize(11) }
const historyListStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 0, minWidth: 0 }
const historyRowStyle: CSSProperties = { display: 'flex', alignItems: 'stretch', minWidth: 0, fontSize: uiFontSize(12) }
const historyRowBodyStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 auto' }
const historyRowMainStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, minHeight: 28, paddingLeft: 4, paddingRight: 2, borderRadius: 4 }
const graphGutterStyle: CSSProperties = { display: 'flex', flexDirection: 'column', flex: '0 0 auto', alignSelf: 'stretch', marginRight: 6 }
const graphTrackStyle: CSSProperties = { display: 'block', flex: '0 0 auto', overflow: 'visible' }
const graphRailsStyle: CSSProperties = { position: 'relative', flex: '0 0 auto', alignSelf: 'stretch', minHeight: 0 }
const historyHeaderActionsStyle: CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }
const historyRefListStyle: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: '4px 6px', paddingLeft: 2 }
// 尺寸对齐 DSH Pill：20px 高、11px 字号；颜色仍按来源区分，颜色是唯一的语义载体。
const historyRefPillBaseStyle: CSSProperties = { justifyContent: 'center', height: 20, padding: '0 8px', fontSize: uiFontSize(11), lineHeight: '17px' }
const historyDateHeaderStyle: CSSProperties = { display: 'flex', alignItems: 'stretch', color: dshThemeColor.labelSecondary, fontSize: uiFontSize(11), fontWeight: 600 }
const historyDateHeaderTextStyle: CSSProperties = { display: 'block', minWidth: 0, paddingTop: 8 }
const hashStyle: CSSProperties = { color: dshThemeColor.labelTertiary, fontFamily: dshThemeColor.codeFont, fontSize: uiFontSize(11) }
const rowActionsStyle: CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 2, flex: '0 0 auto' }
const mutedStyle: CSSProperties = { color: dshThemeColor.labelTertiary, fontSize: uiFontSize(11) }
const historyTimeStyle: CSSProperties = { ...mutedStyle, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' }
const emptyStyle: CSSProperties = { padding: 16, color: dshThemeColor.labelSecondary, fontSize: uiFontSize(12) }
const diffOverlayStyle: CSSProperties = { position: 'fixed', inset: 0, zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20, boxSizing: 'border-box', background: dshThemeColor.overlay }
const diffStyle: CSSProperties = { ...sectionStyle, width: 'min(1000px, 100%)', maxHeight: 'min(88vh, 760px)', overflow: 'hidden', background: dshThemeColor.menuBackground, boxShadow: dshThemeColor.prominentShadow }
const diffBodyStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflow: 'auto', paddingRight: 2 }
const diffFilesSectionStyle: CSSProperties = { ...sectionStyle, gap: 6, padding: 10, background: dshThemeColor.pageBackground }
const diffDiffSectionStyle: CSSProperties = { ...sectionStyle, gap: 6, padding: 10, background: dshThemeColor.pageBackground }
const diffSectionHeaderStyle: CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 24, fontSize: uiFontSize(12) }
const diffCountStyle: CSSProperties = { minWidth: 20, padding: '2px 6px', borderRadius: 999, color: dshThemeColor.labelSecondary, background: dshThemeColor.surfaceSubtle, fontSize: uiFontSize(11), textAlign: 'center' }
const diffFileListStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 2 }
const diffFileRowStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, minHeight: 30, padding: '4px 6px', borderRadius: 4, background: dshThemeColor.surfaceSubtle, fontSize: uiFontSize(12) }
const diffFileStatusStyle: CSSProperties = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 42, flex: '0 0 auto', color: dshThemeColor.accent, fontSize: uiFontSize(11), fontWeight: 700 }
const diffFileNameStyle: CSSProperties = { display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1, overflow: 'hidden' }
const diffFileOldPathStyle: CSSProperties = { overflow: 'hidden', color: dshThemeColor.labelTertiary, textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: uiFontSize(11) }
const diffBinaryStyle: CSSProperties = { color: dshThemeColor.labelTertiary, fontSize: uiFontSize(11) }
const fileDiffTitleStyle: CSSProperties = { ...fileNameStyle, fontSize: uiFontSize(12) }
const diffTruncatedStyle: CSSProperties = { color: dshThemeColor.labelTertiary, fontSize: uiFontSize(11) }
const diffEmptyStyle: CSSProperties = { padding: 10, color: dshThemeColor.labelTertiary, fontSize: uiFontSize(12) }
const diffLinesStyle: CSSProperties = { overflow: 'auto', border: `.5px solid ${dshThemeColor.menuBorder}`, borderRadius: 8, background: dshThemeColor.pageBackground, fontFamily: dshThemeColor.codeFont, fontSize: uiFontSize(12) }
const diffLineBaseStyle: CSSProperties = { display: 'grid', gridTemplateColumns: '42px 42px minmax(0, 1fr)', minHeight: 21, alignItems: 'stretch', padding: '0 8px', whiteSpace: 'pre', overflowWrap: 'normal', lineHeight: 1.5 }
const diffLineNumberStyle: CSSProperties = { paddingRight: 8, color: dshThemeColor.labelTertiary, borderRight: `.5px solid ${dshThemeColor.menuBorder}`, textAlign: 'right', userSelect: 'none' }
const diffCodeStyle: CSSProperties = { minWidth: 0, paddingLeft: 10, color: 'inherit', font: 'inherit', overflow: 'visible' }
const commitSectionStyle: CSSProperties = { ...sectionStyle, gap: 10 }
/** 提交框与「生成提交信息」按钮同高，输入面沿用面板的表单风格（边框 + 输入底色 + 8px 圆角）。 */
const commitEditorRowStyle: CSSProperties = { display: 'flex', alignItems: 'stretch', gap: 8, minWidth: 0 }
const commitSubjectStyle: CSSProperties = { width: '100%', minHeight: 34, boxSizing: 'border-box', resize: 'vertical', padding: '7px 10px', borderRadius: 8, font: 'inherit', fontSize: uiFontSize(12), lineHeight: '16px' }
const draftButtonStyle: CSSProperties = { width: 34, flex: '0 0 auto', padding: 0, borderRadius: 8, fontSize: uiFontSize(16), lineHeight: 1 }
const commitActionsStyle: CSSProperties = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }
const refreshActionStyle: CSSProperties = { minHeight: 32, padding: '6px 12px', borderRadius: 8, fontSize: uiFontSize(12), lineHeight: '16px' }
// 主按钮沿用 DSH 品牌填充与前景色，暗色下自动变成浅底深字，与内置主按钮一致。
const submitActionStyle: CSSProperties = { ...refreshActionStyle }
const primaryButtonStyle: CSSProperties = { minHeight: 30, padding: '5px 12px', borderRadius: 8, fontSize: uiFontSize(12) }
const branchSelectStyle: CSSProperties = { maxWidth: 170, borderRadius: 8, padding: '3px 5px', fontSize: uiFontSize(11) }
const scopeSelectStyle: CSSProperties = { ...branchSelectStyle, maxWidth: 92 }
const loadMoreButtonStyle: CSSProperties = { minHeight: 30, borderRadius: 8, padding: '4px 9px', fontSize: uiFontSize(12) }
const menuStyle: CSSProperties = { position: 'relative', flex: '0 0 auto', marginLeft: 'auto' }
const operationStatusStyle: CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 5, color: dshThemeColor.labelSecondary, fontSize: uiFontSize(11), whiteSpace: 'nowrap' }
const menuPopupStyle: CSSProperties = { position: 'absolute', right: 0, zIndex: 2, display: 'flex', flexDirection: 'column', gap: 2, minWidth: 120, padding: 4 }
const iconActionStyle: CSSProperties = { width: 28, height: 28 }
const menuItemStyle: CSSProperties = { padding: '6px 8px' }

export const gitManagementFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'gitManagement', version: '0.1.0', enabledByDefault: true, dependencies: [], runtime: 'client',
    nativeReplacement: {
      dshFeature: '@deepseek-ai/dsh-experimental-tool-worktree change requests',
      since: '0.2.2-alpha.2',
      coverage: 'partial',
      note: 'Native worktrees and change requests overlap the repository panel only for isolated change workflows.',
    },
    ui: { label: 'Git repository management', labelKey: 'feature.gitManagement.label', description: 'View changes and manage commits', descriptionKey: 'feature.gitManagement.description', order: 40, defaultOpen: false },
  },
  start(context) {
    const uiContext = context.services.uiContext
    if (uiContext === undefined) throw new Error('Git 管理模块缺少 DSH UI 上下文')
    context.resources.add(registerGitManagementUi(uiContext, { rpc: context.services.rpc, remote: context.services.remote, locale: context.services.locale, settings: context.services.settings }))
  },
  settingsPanel: GitManagementSettingsPanel,
}
