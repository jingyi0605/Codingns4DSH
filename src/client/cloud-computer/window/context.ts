import type {
  CloudComputerClientRecord,
  CloudComputerVersionCheckResult,
  ComputerDesktopAppName,
  DesktopActionStep,
  DesktopSessionInfo,
  SnapshotRecord,
} from '../../../shared/contracts/cloud-computer.js'
import type { CloudComputerManagementApi } from '../../cloud-computer-api.js'
import type { CodingNsTranslator } from '../../locale.js'

export type ToolbarPopoverName = 'keyboard' | 'clipboard' | 'sessions' | 'snapshots'
export type NoticeTone = 'info' | 'success' | 'error'

/** 窗口的全部可变界面状态；只有 window/ 下的模块会读写它。 */
export interface CloudComputerUiState {
  computers: readonly CloudComputerClientRecord[]
  /** 云电脑列表至少完整请求过一次（成功或失败都算）；在此之前画面区显示“加载中”，而不是“请先选择”。 */
  listLoaded: boolean
  selectedComputerId: string | undefined
  sessions: readonly DesktopSessionInfo[]
  sessionsByComputer: Map<string, readonly DesktopSessionInfo[]>
  versionByComputer: Map<string, CloudComputerVersionCheckResult>
  expandedComputers: Set<string>
  knownComputers: Set<string>
  selectedSessionId: string
  snapshots: readonly SnapshotRecord[]
  streamMode: 'mjpeg' | 'png'
  streamSequence: number
  streamSuspended: boolean
  pngSequence: number
  zoom: number
  controlling: boolean
  controlBusy: boolean
  expectedRevision: number | undefined
  sidebarCollapsed: boolean
  activePopover: ToolbarPopoverName | null
  notice: string
  snapshotStatus: string
  disposed: boolean
}

/**
 * 各模块在创建时把自己的能力登记到这里，其他模块通过它互相调用。
 * 这样模块之间不会互相 import（避免循环依赖），调用方只依赖这份接口。
 */
export interface WindowHooks {
  // 提示条
  setNotice(message: string, tone?: NoticeTone, options?: { readonly autoClear?: boolean }): void
  clearNoticeTimer(): void
  // 渲染
  renderComputers(): void
  renderSessions(): void
  renderSnapshots(): void
  renderViewerStatus(): void
  renderSidebarVisibility(): void
  setActivePopover(next: ToolbarPopoverName | null): void
  setSnapshotStatus(message: string): void
  // 画面与缩放
  syncFrameStream(force?: boolean): void
  restartMjpegStream(): void
  stopPngPolling(): void
  setCanvasTransitionOverlay(content: { readonly title: string; readonly detail: string } | null): void
  waitForFreshFrameOrTimeout(minVisibleMs: number, startedAt: number): Promise<void>
  applyCanvasZoom(preserveCenter?: boolean): void
  setZoom(nextZoom: number): void
  stepZoom(direction: -1 | 1): void
  // 控制权与桌面操作
  stopHeartbeat(): void
  sendDesktopSteps(steps: readonly DesktopActionStep[]): Promise<void>
  takeover(): Promise<void>
  release(): Promise<void>
  openApp(app: ComputerDesktopAppName): Promise<void>
  readClipboard(): Promise<void>
  writeClipboard(): Promise<void>
  // 桌面会话与快照
  createSession(): Promise<void>
  closeSession(sessionId: string, computerId?: string): Promise<void>
  createSnapshot(): Promise<void>
  jumpSnapshot(snapshot: SnapshotRecord): Promise<void>
  deleteSnapshot(snapshot: SnapshotRecord): Promise<void>
  // 数据
  currentSession(): DesktopSessionInfo | undefined
  refreshAll(): Promise<void>
  refreshSelectedComputerDetails(): Promise<void>
  refreshComputerSessions(computerId: string): Promise<void>
  // 对话框入口
  openPairDialog(): void
  openInstallDialog(): void
}

export interface WindowTimings {
  readonly pollIntervalMs: number
  readonly pngPollIntervalMs: number
  readonly heartbeatIntervalMs: number
}

export interface WindowContext {
  readonly dom: Document
  readonly t: CodingNsTranslator
  readonly api: CloudComputerManagementApi
  /** 主窗口遮罩层；所有弹窗都挂在它下面，一起随窗口关闭。 */
  readonly overlay: HTMLElement
  readonly viewerId: string
  readonly lifetime: AbortController
  readonly timings: WindowTimings
  readonly state: CloudComputerUiState
  readonly hooks: WindowHooks
  /** 视口是否按手机布局；窗口缩放时由 layout 更新。 */
  readonly view: { isMobile: boolean }
  readonly requestClose: () => void
}

/**
 * 给按钮套上“处理中”状态：期间禁用并显示旋转图标，结束后恢复并刷新工具栏。
 * 同一个按钮正在处理时，重复点击会被忽略。
 */
export async function runWithButtonBusy<T>(
  ctx: WindowContext,
  button: HTMLButtonElement,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  if (button.disabled || button.getAttribute('data-busy') === 'true') return undefined
  const previouslyDisabled = button.disabled
  button.disabled = true
  button.setAttribute('data-busy', 'true')
  try {
    return await fn()
  } finally {
    button.removeAttribute('data-busy')
    if (!ctx.state.disposed) {
      button.disabled = previouslyDisabled
      ctx.hooks.renderViewerStatus()
    }
  }
}
