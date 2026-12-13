import { CLOUD_COMPUTER_DEFAULT_SESSION_ID, type SnapshotRecord } from '../../../shared/contracts/cloud-computer.js'
import { openConfirmDialog } from '../dialogs/confirm-dialog.js'
import { errorText } from '../ui.js'
import type { WindowContext } from './context.js'
import type { ToolbarRefs } from './toolbar.js'

/** 桌面会话（新建、关闭）与快照（创建、跳转、删除）的操作。 */
export function createSessionActions(ctx: WindowContext, toolbar: ToolbarRefs): void {
  const { dom, t, api, state, hooks, overlay } = ctx

  const createSession = async (): Promise<void> => {
    if (state.selectedComputerId === undefined) return
    const name = toolbar.newSessionInput.value.trim()
    toolbar.newSessionInput.value = ''
    try {
      const created = await api.createSession(state.selectedComputerId, { ...(name !== '' ? { name } : {}) })
      state.selectedSessionId = created.id
      state.controlling = false
      hooks.stopHeartbeat()
      await hooks.refreshSelectedComputerDetails()
      hooks.syncFrameStream()
      hooks.renderViewerStatus()
      hooks.setNotice(t('cloudComputer.actionSessionCreated', { name: created.name }), 'success', { autoClear: true })
    } catch (error) {
      hooks.setNotice(errorText(error), 'error')
    }
  }

  const closeSession = async (sessionId: string, computerId = state.selectedComputerId): Promise<void> => {
    if (computerId === undefined) return
    try {
      await api.closeSession(computerId, sessionId)
      if (state.selectedComputerId === computerId && state.selectedSessionId === sessionId) {
        state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
        state.controlling = false
        hooks.stopHeartbeat()
      }
      if (computerId === state.selectedComputerId) {
        await hooks.refreshSelectedComputerDetails()
      } else {
        await hooks.refreshComputerSessions(computerId)
        hooks.renderComputers()
      }
      hooks.syncFrameStream()
      hooks.renderViewerStatus()
    } catch (error) {
      hooks.setNotice(errorText(error))
    }
  }

  const createSnapshot = async (): Promise<void> => {
    if (state.selectedComputerId === undefined) return
    const name = toolbar.snapshotNameInput.value.trim() || `snap-${Date.now().toString(36)}`
    toolbar.snapshotNameInput.value = ''
    try {
      const created = await api.createSnapshot(state.selectedComputerId, { name })
      await hooks.refreshSelectedComputerDetails()
      hooks.setNotice(t('cloudComputer.actionSnapshotCreated', { name: created.name }), 'success', { autoClear: true })
    } catch (error) {
      hooks.setNotice(errorText(error), 'error')
    }
  }

  const jumpSnapshot = async (snapshot: SnapshotRecord): Promise<void> => {
    const computerId = state.selectedComputerId
    if (computerId === undefined) return
    const confirmed = await openConfirmDialog({
      dom,
      overlay,
      title: t('cloudComputer.jumpSnapshot'),
      message: t('cloudComputer.confirmJumpSnapshot', { name: snapshot.name }),
      confirmLabel: t('cloudComputer.jumpSnapshot'),
      cancelLabel: t('cloudComputer.close'),
    })
    if (!confirmed || state.disposed) return

    hooks.setSnapshotStatus(t('cloudComputer.jumpingSnapshot', { name: snapshot.name }))
    const isSelected = state.selectedComputerId === computerId
    const startedAt = Date.now()
    if (isSelected) {
      state.streamSuspended = true
      hooks.setCanvasTransitionOverlay({
        title: t('cloudComputer.snapshotJumpOverlayTitle', { name: snapshot.name }),
        detail: t('cloudComputer.snapshotJumpOverlayDetail'),
      })
    }
    try {
      await api.jumpSnapshot(computerId, snapshot.id)
      state.controlling = false
      hooks.stopHeartbeat()
      hooks.setSnapshotStatus(t('cloudComputer.jumpedSnapshot', { name: snapshot.name }))
      await hooks.refreshSelectedComputerDetails()
      if (!state.disposed && state.selectedComputerId === computerId) {
        state.streamSuspended = false
        hooks.restartMjpegStream()
        await hooks.waitForFreshFrameOrTimeout(500, startedAt)
      }
    } catch (error) {
      hooks.setSnapshotStatus('')
      hooks.setNotice(errorText(error))
    } finally {
      if (isSelected) {
        state.streamSuspended = false
        if (!state.disposed) hooks.setCanvasTransitionOverlay(null)
      }
    }
  }

  const deleteSnapshot = async (snapshot: SnapshotRecord): Promise<void> => {
    const computerId = state.selectedComputerId
    if (computerId === undefined) return
    const confirmed = await openConfirmDialog({
      dom,
      overlay,
      title: t('cloudComputer.deleteSnapshot'),
      message: t('cloudComputer.confirmDeleteSnapshot', { name: snapshot.name }),
      confirmLabel: t('cloudComputer.deleteSnapshot'),
      cancelLabel: t('cloudComputer.close'),
    })
    if (!confirmed || state.disposed) return
    try {
      await api.deleteSnapshot(computerId, snapshot.id)
      await hooks.refreshSelectedComputerDetails()
    } catch (error) {
      hooks.setNotice(errorText(error))
    }
  }

  Object.assign(hooks, { createSession, closeSession, createSnapshot, jumpSnapshot, deleteSnapshot })
}
