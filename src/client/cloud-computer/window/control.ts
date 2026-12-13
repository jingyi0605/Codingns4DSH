import {
  CLOUD_COMPUTER_ERROR_CODES,
  type ComputerDesktopAppName,
  type DesktopActionStep,
} from '../../../shared/contracts/cloud-computer.js'
import { CloudComputerApiError } from '../../cloud-computer-api.js'
import { errorText, isSameUserHolder } from '../ui.js'
import { runWithButtonBusy, type WindowContext } from './context.js'
import type { ToolbarRefs } from './toolbar.js'

const ACTOR_LABEL = 'Browser User'

/** 控制权：接管/释放远端桌面、心跳保活、向桌面发送键鼠动作、剪贴板和快捷应用。 */
export function createControl(ctx: WindowContext, toolbar: ToolbarRefs): { dispose(): void } {
  const { t, api, state, hooks, viewerId, timings } = ctx
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined

  /** 所有“带锁操作”共用的请求头：谁在操作、期望的锁版本。 */
  const actor = (computerId: string) => ({
    computerId,
    sessionId: state.selectedSessionId,
    actorType: 'user' as const,
    actorId: viewerId,
    actorLabel: ACTOR_LABEL,
    ...(state.expectedRevision !== undefined ? { expectedRevision: state.expectedRevision } : {}),
  })

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const startHeartbeat = (): void => {
    stopHeartbeat()
    if (state.disposed || !state.controlling || timings.heartbeatIntervalMs <= 0) return
    heartbeatTimer = setInterval(() => {
      if (state.disposed || !state.controlling || state.selectedComputerId === undefined) return
      void api.heartbeatLock({ ...actor(state.selectedComputerId), activity: true }).then((lock) => {
        if (!state.disposed && state.controlling) state.expectedRevision = lock.revision
      }).catch((error) => {
        void handleControlError(error)
      })
    }, timings.heartbeatIntervalMs)
  }

  async function handleControlError(error: unknown): Promise<void> {
    if (error instanceof CloudComputerApiError && (
      error.code === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED ||
      error.code === CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH
    )) {
      await hooks.refreshSelectedComputerDetails()
      downgradeControl(ctx, hooks.currentSession()?.lock.holderLabel ?? 'Another controller')
      return
    }
    hooks.setNotice(errorText(error), 'error')
  }

  const takeover = async (): Promise<void> => {
    if (state.selectedComputerId === undefined || state.controlBusy) return
    state.controlBusy = true
    hooks.setNotice('')
    hooks.renderViewerStatus()
    try {
      const lock = await api.takeoverLock({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        actorType: 'user',
        actorId: viewerId,
        actorLabel: ACTOR_LABEL,
      })
      state.controlling = true
      state.expectedRevision = lock.revision
      startHeartbeat()
      await hooks.refreshSelectedComputerDetails()
    } catch (error) {
      hooks.setNotice(errorText(error), 'error')
    } finally {
      state.controlBusy = false
      hooks.renderViewerStatus()
    }
  }

  const release = async (): Promise<void> => {
    if (state.selectedComputerId === undefined || state.controlBusy) return
    state.controlBusy = true
    hooks.renderViewerStatus()
    try {
      await api.releaseLock({
        computerId: state.selectedComputerId,
        sessionId: state.selectedSessionId,
        actorType: 'user',
        actorId: viewerId,
        ...(state.expectedRevision !== undefined ? { expectedRevision: state.expectedRevision } : {}),
      })
    } catch (error) {
      if (!(error instanceof CloudComputerApiError && error.code === CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH)) {
        hooks.setNotice(errorText(error), 'error')
      }
    } finally {
      state.controlling = false
      state.controlBusy = false
      stopHeartbeat()
      await hooks.refreshSelectedComputerDetails()
      hooks.renderViewerStatus()
    }
  }

  const sendDesktopSteps = async (steps: readonly DesktopActionStep[]): Promise<void> => {
    if (!state.controlling || state.selectedComputerId === undefined) return
    try {
      const res = await api.desktopAct({ ...actor(state.selectedComputerId), steps })
      if (res.lock !== undefined) {
        state.expectedRevision = res.lock.revision
        hooks.renderViewerStatus()
      }
    } catch (error) {
      await handleControlError(error)
    }
  }

  const openApp = async (app: ComputerDesktopAppName): Promise<void> => {
    if (!state.controlling || state.selectedComputerId === undefined) return
    const computerId = state.selectedComputerId
    const entry = toolbar.appButtons.find((item) => item.app === app)
    const run = async (): Promise<void> => {
      try {
        const res = await api.openApp({ ...actor(computerId), app })
        if (res.lock !== undefined) state.expectedRevision = res.lock.revision
        hooks.renderViewerStatus()
        if (entry !== undefined) hooks.setNotice(t('cloudComputer.actionAppOpened', { app: entry.label }), 'success', { autoClear: true })
      } catch (error) {
        await handleControlError(error)
      }
    }
    if (entry !== undefined) await runWithButtonBusy(ctx, entry.button, run)
    else await run()
  }

  const readClipboard = async (): Promise<void> => {
    if (state.selectedComputerId === undefined) return
    try {
      const result = await api.readClipboard(state.selectedComputerId, state.selectedSessionId)
      toolbar.clipboardInput.value = result.text
      hooks.setNotice(t('cloudComputer.actionClipboardRead'), 'success', { autoClear: true })
    } catch (error) {
      hooks.setNotice(errorText(error), 'error')
    }
  }

  const writeClipboard = async (): Promise<void> => {
    if (!state.controlling || state.selectedComputerId === undefined) return
    try {
      const res = await api.writeClipboard({ ...actor(state.selectedComputerId), text: toolbar.clipboardInput.value })
      if (res.lock !== undefined) {
        state.expectedRevision = res.lock.revision
        hooks.renderViewerStatus()
      }
      hooks.setNotice(t('cloudComputer.actionClipboardWritten'), 'success', { autoClear: true })
    } catch (error) {
      await handleControlError(error)
    }
  }

  Object.assign(hooks, { stopHeartbeat, sendDesktopSteps, takeover, release, openApp, readClipboard, writeClipboard })
  return { dispose: stopHeartbeat }
}

/** 控制权被别人拿走时退回只读，并提示是谁拿走的。 */
export function downgradeControl(ctx: WindowContext, holder: string): void {
  const wasControlling = ctx.state.controlling
  ctx.state.controlling = false
  ctx.hooks.stopHeartbeat()
  ctx.hooks.renderViewerStatus()
  if (wasControlling) ctx.hooks.setNotice(ctx.t('cloudComputer.lockAutoDowngraded', { holder }))
}

/** 每次刷新会话列表后核对锁：如果被 Agent 或其他用户接管，自动降级；否则同步最新版本号。 */
export function syncLockStateFromSessions(ctx: WindowContext): void {
  const lock = ctx.hooks.currentSession()?.lock
  if (lock === undefined || !ctx.state.controlling) return
  const takenByOtherActor =
    lock.mode !== 'user' ||
    (lock.holderId !== null && !isSameUserHolder(lock.holderId, ctx.viewerId)) ||
    (ctx.state.expectedRevision !== undefined && lock.revision > ctx.state.expectedRevision)
  if (takenByOtherActor) {
    downgradeControl(ctx, lock.holderLabel ?? lock.holderId ?? 'Agent')
    return
  }
  ctx.state.expectedRevision = lock.revision
}
