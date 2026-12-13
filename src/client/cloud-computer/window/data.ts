import { CLOUD_COMPUTER_DEFAULT_SESSION_ID, type DesktopSessionInfo } from '../../../shared/contracts/cloud-computer.js'
import { errorText } from '../ui.js'
import type { WindowContext } from './context.js'
import { syncLockStateFromSessions } from './control.js'

/** 从后端拉取云电脑、桌面会话、快照和版本信息，并按固定间隔轮询当前选中的云电脑。 */
export function createDataLoader(ctx: WindowContext): { startPolling(): void; dispose(): void } {
  const { api, state, hooks, lifetime, timings } = ctx
  let pollTimer: ReturnType<typeof setInterval> | undefined

  const currentSession = (): DesktopSessionInfo | undefined =>
    state.sessions.find((item) => item.id === state.selectedSessionId) ?? state.sessions[0]

  /** 其他（未选中）云电脑的会话列表只做尽力刷新，失败不打扰用户。 */
  const refreshComputerSessions = async (computerId: string): Promise<void> => {
    if (state.disposed) return
    try {
      const sessions = await api.listSessions(computerId, lifetime.signal)
      if (state.disposed) return
      state.sessionsByComputer.set(computerId, sessions)
    } catch {
      // best-effort
    }
  }

  const renderAllLists = (): void => {
    hooks.renderComputers()
    hooks.renderSessions()
    hooks.renderSnapshots()
    hooks.renderViewerStatus()
  }

  const refreshSelectedComputerDetails = async (): Promise<void> => {
    if (state.disposed) return
    const computerId = state.selectedComputerId
    if (computerId === undefined) {
      state.sessions = []
      state.snapshots = []
      renderAllLists()
      return
    }
    try {
      const [sessions, snapshots] = await Promise.all([
        api.listSessions(computerId, lifetime.signal),
        api.listSnapshots(computerId, lifetime.signal),
      ])
      if (state.disposed || state.selectedComputerId !== computerId) return
      state.sessions = sessions
      state.sessionsByComputer.set(computerId, sessions)
      state.snapshots = snapshots
      if (!sessions.some((item) => item.id === state.selectedSessionId) && sessions[0] !== undefined) {
        state.selectedSessionId = sessions[0].id
      }
      syncLockStateFromSessions(ctx)
      renderAllLists()
    } catch (error) {
      if (!state.disposed && !lifetime.signal.aborted) hooks.setNotice(errorText(error))
    }
  }

  const refreshAll = async (): Promise<void> => {
    if (state.disposed) return
    try {
      const computers = await api.list(lifetime.signal)
      if (state.disposed) return
      state.computers = computers
      for (const item of computers) {
        if (!state.knownComputers.has(item.id)) {
          state.knownComputers.add(item.id)
          state.expandedComputers.add(item.id)
        }
      }
      const previous = state.selectedComputerId
      if (previous === undefined || !computers.some((item) => item.id === previous)) {
        state.selectedComputerId = (computers.find((item) => item.isDefault) ?? computers[0])?.id
        state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
        state.controlling = false
        hooks.stopHeartbeat()
      }
      state.listLoaded = true
      hooks.renderComputers()
      hooks.syncFrameStream()
      // 先把画面区切出来（带“正在连接”遮罩），不要等会话和快照拉完；机器连不上时那一步可能很慢。
      hooks.renderViewerStatus()
      await hooks.refreshSelectedComputerDetails()

      const others = computers.filter((item) => item.id !== state.selectedComputerId)
      if (others.length > 0) {
        await Promise.allSettled(others.map((item) => refreshComputerSessions(item.id)))
        if (!state.disposed) hooks.renderComputers()
      }
      if (typeof api.checkVersion === 'function' && computers.length > 0) {
        void Promise.allSettled(computers.map(async (item) => {
          const info = await api.checkVersion(item.id, { probeLive: false }, lifetime.signal)
          if (!state.disposed) state.versionByComputer.set(item.id, info)
        })).then(() => {
          if (!state.disposed) hooks.renderComputers()
        })
      }
      hooks.renderViewerStatus()
    } catch (error) {
      if (!state.disposed && !lifetime.signal.aborted) {
        state.listLoaded = true
        hooks.renderViewerStatus()
        hooks.setNotice(errorText(error))
      }
    }
  }

  Object.assign(hooks, { currentSession, refreshComputerSessions, refreshSelectedComputerDetails, refreshAll })

  return {
    startPolling() {
      if (timings.pollIntervalMs <= 0) return
      pollTimer = setInterval(() => {
        if (!state.disposed && state.selectedComputerId !== undefined) void refreshSelectedComputerDetails()
      }, timings.pollIntervalMs)
    },
    dispose() {
      if (pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
    },
  }
}
