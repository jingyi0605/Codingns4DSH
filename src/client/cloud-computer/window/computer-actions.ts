import {
  CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  type CloudComputerClientRecord,
  type CloudComputerLocalContainerAction,
} from '../../../shared/contracts/cloud-computer.js'
import { openComputerDialog } from '../dialogs/computer-dialog.js'
import { openConfirmDialog } from '../dialogs/confirm-dialog.js'
import { openDeleteComputerDialog } from '../dialogs/delete-dialog.js'
import { openLocalInstallDialog } from '../dialogs/install-dialog.js'
import { openUpgradeComputerDialog } from '../dialogs/upgrade-dialog.js'
import { computerStatusText, errorText, iconButton } from '../ui.js'
import { runWithButtonBusy, type WindowContext } from './context.js'

export interface ComputerActions {
  openUpgradeDialog(record: CloudComputerClientRecord): void
  /** 左侧云电脑卡片底部的一排操作按钮（设为默认、启停、检查、升级、重启、编辑、移除）。 */
  createActionButtons(record: CloudComputerClientRecord, selected: boolean): HTMLButtonElement[]
}

/** 云电脑级别的操作：配对/安装、设为默认、健康检查、启停容器、重启、升级、编辑、移除。 */
export function createComputerActions(ctx: WindowContext): ComputerActions {
  const { dom, t, api, state, hooks, overlay } = ctx

  const selectCreated = (created: CloudComputerClientRecord): void => {
    state.selectedComputerId = created.id
    state.selectedSessionId = CLOUD_COMPUTER_DEFAULT_SESSION_ID
    state.controlling = false
    state.expectedRevision = undefined
  }

  const openPairDialog = (): void => {
    hooks.setActivePopover(null)
    openComputerDialog({
      dom, overlay, api, t,
      existing: undefined,
      onDone: (created) => {
        if (created !== undefined) selectCreated(created)
        void hooks.refreshAll()
      },
    })
  }

  const openInstallDialog = (): void => {
    hooks.setActivePopover(null)
    openLocalInstallDialog({
      dom, overlay, api, t,
      existingCount: state.computers.length,
      onSwitchRemote: openPairDialog,
      onDone: (created) => {
        selectCreated(created)
        hooks.setNotice(t('cloudComputer.installLocalDone', { name: created.displayName }), 'success', { autoClear: true })
        void hooks.refreshAll()
      },
    })
  }

  const openUpgradeDialog = (target: CloudComputerClientRecord): void => {
    hooks.setActivePopover(null)
    openUpgradeComputerDialog({
      dom, overlay, api, t,
      record: target,
      initialInfo: state.versionByComputer.get(target.id),
      onVersionChecked: (info) => {
        if (state.disposed) return
        state.versionByComputer.set(target.id, info)
        hooks.renderComputers()
      },
      onUpgraded: async (upgraded) => {
        if (state.disposed) return
        state.versionByComputer.delete(upgraded.id)
        if (state.selectedComputerId === upgraded.id) {
          state.controlling = false
          state.expectedRevision = undefined
          hooks.stopHeartbeat()
        }
        hooks.setNotice(
          t('cloudComputer.upgradeLocalDone', { name: upgraded.displayName, version: upgraded.daemonVersion ?? '' }),
          'success',
          { autoClear: true },
        )
        await hooks.refreshAll()
        if (!state.disposed && state.selectedComputerId === upgraded.id) hooks.restartMjpegStream()
      },
    })
  }

  const requestDelete = (target: CloudComputerClientRecord): void => {
    hooks.setActivePopover(null)
    void openDeleteComputerDialog({ dom, overlay, record: target, t }).then(async (choice) => {
      if (choice === null || state.disposed) return
      await api.remove(target.id, {
        ...(choice.removeContainer ? { removeContainer: true } : {}),
        ...(choice.removeVolumes ? { removeVolumes: true } : {}),
      })
      state.sessionsByComputer.delete(target.id)
      state.versionByComputer.delete(target.id)
      state.expandedComputers.delete(target.id)
      state.knownComputers.delete(target.id)
      if (state.selectedComputerId === target.id) {
        state.selectedComputerId = undefined
        state.controlling = false
        hooks.stopHeartbeat()
      }
      hooks.setNotice(t('cloudComputer.actionRemoved', { name: target.displayName }), 'success', { autoClear: true })
      await hooks.refreshAll()
    }).catch((error) => hooks.setNotice(errorText(error), 'error'))
  }

  /** 重启云电脑；若它正是当前画面，期间显示过渡动画，等新画面出来再撤掉。 */
  const restartComputer = async (
    target: CloudComputerClientRecord,
    resolution?: { readonly screenWidth: number; readonly screenHeight: number },
  ): Promise<CloudComputerClientRecord> => {
    const isSelected = state.selectedComputerId === target.id
    const activeSession = hooks.currentSession()
    const targetWidth = resolution?.screenWidth ?? target.screenWidth ?? activeSession?.width ?? CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
    const targetHeight = resolution?.screenHeight ?? target.screenHeight ?? activeSession?.height ?? CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
    const startedAt = Date.now()
    if (isSelected) {
      state.streamSuspended = true
      hooks.setCanvasTransitionOverlay({
        title: t('cloudComputer.restartOverlayTitle', { name: target.displayName }),
        detail: t('cloudComputer.restartOverlayStageReset', { width: String(targetWidth), height: String(targetHeight) }),
      })
    }
    try {
      const restarted = await api.restart(target.id, resolution)
      if (state.selectedComputerId === target.id) {
        state.controlling = false
        state.expectedRevision = undefined
        hooks.stopHeartbeat()
      }
      const finalWidth = restarted.screenWidth ?? targetWidth
      const finalHeight = restarted.screenHeight ?? targetHeight
      if (!state.disposed && isSelected && state.selectedComputerId === target.id) {
        hooks.setCanvasTransitionOverlay({
          title: t('cloudComputer.restartOverlayTitle', { name: restarted.displayName }),
          detail: t('cloudComputer.restartOverlayStageReconnect', { width: String(finalWidth), height: String(finalHeight) }),
        })
      }
      await hooks.refreshAll()
      if (!state.disposed && state.selectedComputerId === target.id) {
        state.streamSuspended = false
        hooks.restartMjpegStream()
        await hooks.waitForFreshFrameOrTimeout(650, startedAt)
      }
      hooks.setNotice(
        t('cloudComputer.actionRestarted', { name: restarted.displayName, width: finalWidth, height: finalHeight }),
        'success',
        { autoClear: true },
      )
      return restarted
    } finally {
      if (isSelected) {
        state.streamSuspended = false
        if (!state.disposed) hooks.setCanvasTransitionOverlay(null)
      }
    }
  }

  const openEditDialog = (record: CloudComputerClientRecord, selected: boolean): void => {
    hooks.setActivePopover(null)
    const sessions = state.sessionsByComputer.get(record.id) ?? (selected ? state.sessions : [])
    const activeSession = sessions.find((item) => item.id === CLOUD_COMPUTER_DEFAULT_SESSION_ID) ?? sessions[0]
    openComputerDialog({
      dom, overlay, api, t,
      existing: record,
      initialResolution: {
        width: record.screenWidth ?? activeSession?.width ?? CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
        height: record.screenHeight ?? activeSession?.height ?? CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
      },
      onDone: (saved, meta) => {
        if (saved && meta?.resolutionChanged) {
          hooks.setNotice(t('cloudComputer.actionSavedNeedRestart', { name: saved.displayName }), 'info', { autoClear: true })
        }
        void hooks.refreshAll()
      },
      onRestart: async (target, resolution) => {
        try {
          return await restartComputer(target, resolution)
        } catch (error) {
          hooks.setNotice(errorText(error), 'error')
          return target
        }
      },
      onRequestDelete: requestDelete,
    })
  }

  /** 点按钮后执行异步操作，成功/失败都通过提示条反馈。 */
  const withFeedback = (button: HTMLButtonElement, action: () => Promise<void>): void => {
    void runWithButtonBusy(ctx, button, async () => {
      try {
        await action()
      } catch (error) {
        hooks.setNotice(errorText(error), 'error')
      }
    })
  }

  const createActionButtons = (record: CloudComputerClientRecord, selected: boolean): HTMLButtonElement[] => {
    const buttons: HTMLButtonElement[] = []
    const add = (button: HTMLButtonElement, attribute: string): HTMLButtonElement => {
      button.setAttribute(attribute, record.id)
      buttons.push(button)
      return button
    }

    if (!record.isDefault) {
      const setDefaultBtn = iconButton(dom, 'star', t('cloudComputer.setDefault'), () => {
        withFeedback(setDefaultBtn, async () => {
          await api.setDefault(record.id)
          await hooks.refreshAll()
          hooks.setNotice(t('cloudComputer.actionSetDefaultDone', { name: record.displayName }), 'success', { autoClear: true })
        })
      }, { compact: true })
      add(setDefaultBtn, 'data-codingns-cc-set-default')
    }

    if (record.localDocker) {
      const isStopped = record.status === 'unreachable'
      const localAction: CloudComputerLocalContainerAction = isStopped ? 'start' : 'stop'
      const powerBtn = iconButton(dom, isStopped ? 'play' : 'stop', isStopped ? t('cloudComputer.localStart') : t('cloudComputer.localStop'), () => {
        withFeedback(powerBtn, async () => {
          await api.controlLocal(record.id, localAction)
          await hooks.refreshAll()
          if (!state.disposed && localAction === 'start' && state.selectedComputerId === record.id) hooks.restartMjpegStream()
          hooks.setNotice(
            t(localAction === 'start' ? 'cloudComputer.actionContainerStarted' : 'cloudComputer.actionContainerStopped', { name: record.displayName }),
            'success',
            { autoClear: true },
          )
        })
      }, { compact: true })
      add(powerBtn, 'data-codingns-cc-local-power')
    }

    const checkBtn = iconButton(dom, 'pulse', t('cloudComputer.checkHealth'), () => {
      withFeedback(checkBtn, async () => {
        const updated = await api.check(record.id)
        await hooks.refreshAll()
        hooks.setNotice(
          t('cloudComputer.actionHealthChecked', { name: updated.displayName, status: computerStatusText(updated.status, t) }),
          updated.status === 'ready' ? 'success' : 'error',
          { autoClear: updated.status === 'ready' },
        )
      })
    }, { compact: true })
    add(checkBtn, 'data-codingns-cc-check')

    if (state.versionByComputer.get(record.id)?.updateAvailable === true) {
      const upgradeBtn = iconButton(dom, 'upgrade', t('cloudComputer.versionCheckButton'), () => openUpgradeDialog(record), { compact: true, primary: true })
      add(upgradeBtn, 'data-codingns-cc-upgrade')
    }

    const restartBtn = iconButton(dom, 'restart', t('cloudComputer.restartComputer'), () => {
      hooks.setActivePopover(null)
      void openConfirmDialog({
        dom, overlay,
        title: t('cloudComputer.restartComputer'),
        message: t('cloudComputer.confirmRestart', { name: record.displayName }),
        confirmLabel: t('cloudComputer.restartComputer'),
        cancelLabel: t('cloudComputer.close'),
      }).then(async (ok) => {
        if (!ok || state.disposed) return
        withFeedback(restartBtn, async () => {
          await restartComputer(record)
        })
      })
    }, { compact: true })
    add(restartBtn, 'data-codingns-cc-restart')

    add(iconButton(dom, 'edit', t('cloudComputer.editComputer'), () => openEditDialog(record, selected), { compact: true }), 'data-codingns-cc-edit')
    add(iconButton(dom, 'trash', t('cloudComputer.removeComputer'), () => requestDelete(record), { compact: true, danger: true }), 'data-codingns-cc-remove')
    return buttons
  }

  Object.assign(hooks, { openPairDialog, openInstallDialog })
  return { openUpgradeDialog, createActionButtons }
}
