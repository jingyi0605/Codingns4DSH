import { DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS, normalizeMobileAccessSettings, normalizeSubscriptionUsageSettings } from '../../shared/contracts/config.js'
import { parseVirtualSessionId } from '../../shared/contracts/peer-host.js'
import { debugWarn } from '../../shared/debug.js'
import { callCodingNsRpcResult } from '../rpc-call.js'
import {
  clearSessionAdapters,
  fetchSessionAdapters,
  removeSessionAdapter,
  replaceSessionAdapters,
  sessionRoleSnapshot,
} from '../session-adapter-cache.js'
import { startSessionDeletionUi, type SessionDeletionControllerHandle } from '../session-deletion.js'
import { createSessionAdapterRecheck } from '../session-adapter-recheck.js'
import {
  readNativeWorkspaceListStore,
  readNativeWorkspaceSnapshot,
  type NativeWorkspaceRecord,
  type NativeWorkspaceSnapshot,
} from '../native-workspace-store.js'
import { requestPeerHostAggregateRefresh } from '../peer-host-aggregate-refresh.js'
import { startWorkspaceSessionLogoDom, type WorkspaceSessionLogoDomController } from '../workspace-session-logo-dom.js'
import { startWorkspaceSessionArchiveDom, type WorkspaceSessionArchiveDomController } from '../workspace-session-archive-dom.js'
import { startWorkspaceSessionVisibilityDom, type WorkspaceSessionVisibilityDomController } from '../workspace-session-visibility-dom.js'
import { WorkspaceSessionEnhancementPanel } from './workspace-session-enhancement-panel.js'
import type { CodingNsClientFeatureModule, CodingNsClientServices } from './types.js'
import { registerSubscriptionSlot } from '../subscription-slot.js'
import { registerQuickPhraseSlot } from '../quick-phrase-slot.js'
import { startWorkspaceSessionRightbarDom, type WorkspaceSessionRightbarDomController } from '../workspace-session-rightbar-dom.js'
import { resolveCodingNsTranslator } from '../locale.js'
import { registerSkillCommand } from '../skill-command.js'
import { startSkillReferenceDom, type SkillReferenceDomController } from '../skill-reference-dom.js'
import { startDesktopRefreshButton, type DesktopRefreshButtonController } from '../desktop-refresh-button.js'
import { startWorkspaceSessionCleanupDom, type WorkspaceSessionCleanupDomController } from '../workspace-session-cleanup-dom.js'
import { startWorkspaceSidebarUnifiedScrollDom, type WorkspaceSidebarUnifiedScrollDomController } from '../workspace-sidebar-unified-scroll-dom.js'

/** descriptor 的 label/description 只是词典缺失时的兜底，取内置中文词典。 */
const fallbackT = resolveCodingNsTranslator()

/** DSH 0.1.6 原生会话行增强：Logo 与归档会话入口共用同一生命周期。 */
export const workspaceSessionEnhancementFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'workspaceSessionEnhancement',
    version: '0.1.1',
    enabledByDefault: false,
    dependencies: ['cliAdapters'],
    runtime: 'client',
    requires: [{ capability: 'ui.context-menu', required: false, fallback: 'degrade' }],
    nativeReplacement: {
      dshFeature: 'DSH native session list, session search, plugin icons, and working-directory presentation',
      since: '0.2.2-alpha.2',
      coverage: 'partial',
      note: 'Native DSH now covers several session-list and navigation enhancements; plugin-specific workspace/archive presentation remains.',
    },
    ui: {
      label: fallbackT('feature.workspaceSession.label'),
      description: fallbackT('feature.workspaceSession.description'),
      labelKey: 'feature.workspaceSession.label',
      descriptionKey: 'feature.workspaceSession.description',
      order: 35,
      defaultOpen: false,
      legacyFallback: true,
      legacyFallbackKey: 'feature.workspaceSession.legacyFallback',
    },
  },
  start(context) {
    let generation = 0
    let logoDom: WorkspaceSessionLogoDomController | undefined
    let archiveDom: WorkspaceSessionArchiveDomController | undefined
    let visibilityDom: WorkspaceSessionVisibilityDomController | undefined
    let rightbarDom: WorkspaceSessionRightbarDomController | undefined
    let disposeAdapterRefresh: (() => void) | undefined
    let triggerAdapterRefresh: (() => void) | undefined
    let disposeVisibilityRefresh: (() => void) | undefined
    let disposeSubscription: (() => void) | undefined
    let disposeQuickPhrases: (() => void) | undefined
    let disposeSkillCommand: (() => void) | undefined
    let skillReferenceDom: SkillReferenceDomController | undefined
    let sessionDeletionHandle: SessionDeletionControllerHandle | undefined
    let desktopRefreshButton: DesktopRefreshButtonController | undefined
    let sessionCleanupDom: WorkspaceSessionCleanupDomController | undefined
    let unifiedSidebarScrollDom: WorkspaceSidebarUnifiedScrollDomController | undefined
    let lastSubscriptionUsageSignature: string | null = null
    let lastAgentRolesEnabled: boolean | undefined
    let lastMobileViewportMaxPx: number | undefined

    const disableLogo = (): void => {
      generation += 1
      logoDom?.dispose()
      logoDom = undefined
      disposeAdapterRefresh?.()
      disposeAdapterRefresh = undefined
      triggerAdapterRefresh = undefined
      clearSessionAdapters()
    }
    const enableArchive = (): void => {
      if (archiveDom === undefined) {
        archiveDom = startWorkspaceSessionArchiveDom({
          remote: context.services.remote,
          readNativeWorkspaceSnapshot: () => readNativeWorkspaceSnapshot(context.services.uiContext),
          readArchiveTimestamps: () => fetchArchiveTimestamps(context.services.rpc),
          locale: context.services.locale,
          isPendingDeletion: (sessionId) => sessionDeletionHandle?.coordinator.isQueued(sessionId) ?? false,
          onCancelPendingDeletion: (sessionId, title) => sessionDeletionHandle?.coordinator.cancelQueuedBySessionId(sessionId, title)
            ?? Promise.resolve({ cancelled: false, unarchived: false }),
          onSessionUnarchived: async (sessionId) => {
            // 远端虚拟会话的归档状态只存在于聚合投影里，取消归档后同步一次再重读入口。
            if (parseVirtualSessionId(sessionId) === null) return
            await requestPeerHostAggregateRefresh()
          },
        })
      }
    }
    const enableWorkspaceVisibility = (hiddenWorkspaceIds: readonly string[]): void => {
      if (visibilityDom === undefined) {
        visibilityDom = startWorkspaceSessionVisibilityDom({
          remote: context.services.remote,
          readNativeWorkspaceSnapshot: () => readNativeWorkspaceSnapshot(context.services.uiContext),
          hiddenWorkspaceIds,
          ...(context.services.contextMenus === undefined ? {} : { contextMenus: context.services.contextMenus }),
          locale: context.services.locale,
          onHiddenWorkspaceIdsChange: async (ids) => {
            await context.services.settings.mutate([{
              op: 'set',
              path: ['workspaceSessionEnhancement', 'hiddenWorkspaceIds'],
              value: [...ids],
            }])
          },
        })
        const visibilityStore = readNativeWorkspaceListStore(context.services.uiContext)
        let lastVisibilityRawSnapshot = visibilityStore?.getSnapshot()
        let lastVisibilityKey = workspaceVisibilitySnapshotKey(
          readNativeWorkspaceSnapshot(context.services.uiContext),
        )
        disposeVisibilityRefresh = visibilityStore?.subscribe(() => {
          const raw = visibilityStore.getSnapshot()
          if (raw === lastVisibilityRawSnapshot) return
          lastVisibilityRawSnapshot = raw
          const nextKey = workspaceVisibilitySnapshotKey(readNativeWorkspaceSnapshot(context.services.uiContext))
          if (nextKey === lastVisibilityKey) return
          lastVisibilityKey = nextKey
          visibilityDom?.refresh()
        })
        return
      }
      visibilityDom.setHiddenWorkspaceIds(hiddenWorkspaceIds)
    }
    const disableWorkspaceVisibility = (): void => {
      disposeVisibilityRefresh?.()
      disposeVisibilityRefresh = undefined
      visibilityDom?.dispose()
      visibilityDom = undefined
    }
    const enableRightbarMemory = (): void => {
      if (rightbarDom === undefined) rightbarDom = startWorkspaceSessionRightbarDom()
    }
    const disableRightbarMemory = (): void => {
      rightbarDom?.dispose()
      rightbarDom = undefined
    }
    const enableSubscription = (): void => {
      if (disposeSubscription !== undefined || context.services.slots === undefined) return
      // 查询间隔对所有适配器统一生效：slot 内部的自动刷新定时器读取同一份设置。
      disposeSubscription = registerSubscriptionSlot(context.services.slots, context.services.rpc, () => (
        normalizeSubscriptionUsageSettings(context.services.settings.getSnapshot().value?.subscriptionUsage).refreshIntervalMins
      ))
    }
    const disableSubscription = (): void => {
      disposeSubscription?.()
      disposeSubscription = undefined
    }
    const enableQuickPhrases = (): void => {
      if (disposeQuickPhrases !== undefined || context.services.slots === undefined || context.services.locale === undefined) return
      disposeQuickPhrases = registerQuickPhraseSlot(context.services.slots, context.services.settings, context.services.locale)
    }
    const disableQuickPhrases = (): void => {
      disposeQuickPhrases?.()
      disposeQuickPhrases = undefined
    }
    const enableSkillQuickReference = (): void => {
      if (skillReferenceDom === undefined) skillReferenceDom = startSkillReferenceDom()
      if (disposeSkillCommand !== undefined || context.services.uiContext === undefined) return
      disposeSkillCommand = registerSkillCommand(context.services.uiContext, {
        rpc: context.services.rpc,
        locale: context.services.locale,
      })
    }
    const disableSkillQuickReference = (): void => {
      disposeSkillCommand?.()
      disposeSkillCommand = undefined
      skillReferenceDom?.dispose()
      skillReferenceDom = undefined
    }
    const enableSessionDeletion = (): void => {
      if (sessionDeletionHandle !== undefined || context.services.contextMenus === undefined) return
      sessionDeletionHandle = startSessionDeletionUi({
        contextMenus: context.services.contextMenus,
        rpc: context.services.rpc,
        locale: context.services.locale,
        sessions: context.services.sessions,
        uiWorkspace: context.services.uiWorkspace,
        ...(context.services.slots === undefined ? {} : { slots: context.services.slots }),
        onSessionDeleted: (sessionId) => {
          removeSessionAdapter(sessionId)
          logoDom?.refresh()
          archiveDom?.refresh()
        },
        onQueueChanged: () => {
          logoDom?.refresh()
          archiveDom?.refresh()
        },
      })
    }
    const disableSessionDeletion = (): void => {
      sessionDeletionHandle?.dispose()
      sessionDeletionHandle = undefined
    }
    const enableDesktopRefreshButton = (): void => {
      // 浏览器页面里该控制器是空操作；只有 Desktop 页面才会真的放按钮。
      if (desktopRefreshButton === undefined) desktopRefreshButton = startDesktopRefreshButton({ locale: context.services.locale })
    }
    const disableDesktopRefreshButton = (): void => {
      desktopRefreshButton?.dispose()
      desktopRefreshButton = undefined
    }
    const enableSessionCleanupToolbar = (): void => {
      if (sessionCleanupDom !== undefined) return
      sessionCleanupDom = startWorkspaceSessionCleanupDom({
        services: context.services,
        onSessionsChanged: (removedIds) => {
          for (const id of removedIds) removeSessionAdapter(id)
          logoDom?.refresh()
          archiveDom?.refresh()
        },
      })
    }
    const disableSessionCleanupToolbar = (): void => {
      sessionCleanupDom?.dispose()
      sessionCleanupDom = undefined
    }
    const readMobileViewportMaxPx = (): number => (
      normalizeMobileAccessSettings(context.services.settings.getSnapshot().value?.mobileAccess).mobileViewportMaxPx
    )
    const enableUnifiedSidebarScroll = (): void => {
      if (unifiedSidebarScrollDom === undefined) {
        unifiedSidebarScrollDom = startWorkspaceSidebarUnifiedScrollDom({
          mobileViewportMaxPx: readMobileViewportMaxPx,
        })
      }
    }
    const disableUnifiedSidebarScroll = (): void => {
      unifiedSidebarScrollDom?.dispose()
      unifiedSidebarScrollDom = undefined
    }
    const disposeAll = (): void => {
      disableLogo()
      archiveDom?.dispose()
      archiveDom = undefined
      disableWorkspaceVisibility()
      disableRightbarMemory()
      disableSubscription()
      disableQuickPhrases()
      disableSkillQuickReference()
      disableSessionDeletion()
      disableDesktopRefreshButton()
      disableSessionCleanupToolbar()
      disableUnifiedSidebarScroll()
    }
    const enableLogo = (): void => {
      if (logoDom !== undefined) return
      const currentGeneration = ++generation
      // 新建的外部 Agent 会话常常比它的绑定早一步出现在列表里：这里对仍显示默认 DSH
      // 的会话做有限次补读，Host 写入绑定后图标在几秒内就能切换到正确的 Agent。
      const recheck = createSessionAdapterRecheck({
        refresh: async () => {
          const bindings = await fetchSessionAdapters(context.services.rpc)
          if (generation !== currentGeneration || logoDom === undefined) return undefined
          replaceSessionAdapters(bindings)
          logoDom.refresh()
          archiveDom?.refresh()
          return new Set(bindings.map((binding) => binding.sessionId))
        },
      })
      logoDom = startWorkspaceSessionLogoDom({
        locale: context.services.locale,
        roleSnapshotForSession: (sessionId) => (
          context.services.settings.getSnapshot().value?.modules?.agentRoles === false
            ? undefined
            : sessionRoleSnapshot(sessionId)
        ),
        onUnconfirmedSession: (sessionId) => recheck.note(sessionId),
      })
      let refreshing = false
      let dirty = false
      const refreshAdapters = (): void => {
        if (refreshing) { dirty = true; return }
        refreshing = true
        void fetchSessionAdapters(context.services.rpc)
        .then((bindings) => {
          if (generation !== currentGeneration || logoDom === undefined) return
          replaceSessionAdapters(bindings)
          logoDom.refresh()
          archiveDom?.refresh()
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false
          if (dirty && generation === currentGeneration) { dirty = false; refreshAdapters() }
        })
      }
      triggerAdapterRefresh = refreshAdapters
      refreshAdapters()
      // 工作区成员变化、切换会话和页面恢复时重读轻量索引，移除两秒定时扫描。
      const store = readNativeWorkspaceListStore(context.services.uiContext)
      let lastRawSnapshot = store?.getSnapshot()
      let lastMembership = readNativeWorkspaceSnapshot(context.services.uiContext)?.items
      const removeStore = store?.subscribe(() => {
        const raw = store.getSnapshot()
        if (raw === lastRawSnapshot) return
        lastRawSnapshot = raw
        const nextItems = readNativeWorkspaceSnapshot(context.services.uiContext)?.items
        if (sameWorkspaceMembership(lastMembership, nextItems)) return
        lastMembership = nextItems
        refreshAdapters()
      })
      globalThis.addEventListener?.('popstate', refreshAdapters)
      globalThis.addEventListener?.('focus', refreshAdapters)
      disposeAdapterRefresh = () => {
        triggerAdapterRefresh = undefined
        recheck.dispose()
        removeStore?.()
        globalThis.removeEventListener?.('popstate', refreshAdapters)
        globalThis.removeEventListener?.('focus', refreshAdapters)
      }
    }
    const sync = (): void => {
      const workspaceSettings = context.services.settings.getSnapshot().value?.workspaceSessionEnhancement
      const showArchivedSessions = workspaceSettings?.showArchivedSessions
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showArchivedSessions
      if (showArchivedSessions) enableArchive()
      else {
        archiveDom?.dispose()
        archiveDom = undefined
      }
      const showWorkspaceHiding = workspaceSettings?.showWorkspaceHiding
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showWorkspaceHiding
      const hiddenWorkspaceIds = workspaceSettings?.hiddenWorkspaceIds
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.hiddenWorkspaceIds
      if (showWorkspaceHiding) enableWorkspaceVisibility(hiddenWorkspaceIds)
      else disableWorkspaceVisibility()
      const showAdapterLogo = workspaceSettings?.showAdapterLogo
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showAdapterLogo
      if (showAdapterLogo) enableLogo()
      else disableLogo()
      const showSubscriptionUsage = workspaceSettings?.showSubscriptionUsage
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showSubscriptionUsage
      if (showSubscriptionUsage) enableSubscription()
      else disableSubscription()
      const showQuickPhrases = workspaceSettings?.showQuickPhrases
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showQuickPhrases
      if (showQuickPhrases) enableQuickPhrases()
      else disableQuickPhrases()
      const showSkillQuickReference = workspaceSettings?.showSkillQuickReference
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showSkillQuickReference
      if (showSkillQuickReference) enableSkillQuickReference()
      else disableSkillQuickReference()
      const rememberConversationRightbarRatio = workspaceSettings?.rememberConversationRightbarRatio
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.rememberConversationRightbarRatio
      if (rememberConversationRightbarRatio) enableRightbarMemory()
      else disableRightbarMemory()
      const enableSessionDeletionSetting = workspaceSettings?.enableSessionDeletion
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.enableSessionDeletion
      if (enableSessionDeletionSetting) enableSessionDeletion()
      else disableSessionDeletion()
      const showDesktopRefreshButton = workspaceSettings?.showDesktopRefreshButton
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.showDesktopRefreshButton
      if (showDesktopRefreshButton) enableDesktopRefreshButton()
      else disableDesktopRefreshButton()
      const unifySidebarScroll = workspaceSettings?.unifySidebarScroll
        ?? DEFAULT_WORKSPACE_SESSION_ENHANCEMENT_SETTINGS.unifySidebarScroll
      const mobileViewportMaxPx = readMobileViewportMaxPx()
      if (unifySidebarScroll) {
        enableUnifiedSidebarScroll()
        if (lastMobileViewportMaxPx !== undefined && lastMobileViewportMaxPx !== mobileViewportMaxPx) {
          unifiedSidebarScrollDom?.refresh()
        }
      } else {
        disableUnifiedSidebarScroll()
      }
      lastMobileViewportMaxPx = mobileViewportMaxPx
      enableSessionCleanupToolbar()
      // 用量查询间隔变更后立即重挂 slot，让新间隔马上生效，而不是等下一次开关切换。
      const subscriptionUsageSignature = JSON.stringify(context.services.settings.getSnapshot().value?.subscriptionUsage ?? null)
      if (lastSubscriptionUsageSignature === null) {
        lastSubscriptionUsageSignature = subscriptionUsageSignature
      } else if (subscriptionUsageSignature !== lastSubscriptionUsageSignature) {
        lastSubscriptionUsageSignature = subscriptionUsageSignature
        if (disposeSubscription !== undefined) {
          disableSubscription()
          if (showSubscriptionUsage) enableSubscription()
        }
      }
      const agentRolesEnabled = context.services.settings.getSnapshot().value?.modules?.agentRoles !== false
      if (lastAgentRolesEnabled === undefined) {
        lastAgentRolesEnabled = agentRolesEnabled
      } else if (agentRolesEnabled !== lastAgentRolesEnabled) {
        lastAgentRolesEnabled = agentRolesEnabled
        if (logoDom !== undefined) {
          logoDom.refresh()
          if (agentRolesEnabled) triggerAdapterRefresh?.()
        }
      }
    }

    sync()
    const unsubscribe = context.services.settings.subscribe(sync)
    context.resources.add(unsubscribe)
    context.resources.add(disposeAll)
  },
  settingsPanel: WorkspaceSessionEnhancementPanel,
}

async function fetchArchiveTimestamps(
  rpc: CodingNsClientServices['rpc'],
): Promise<Readonly<Record<string, number>>> {
  try {
    const result = await callCodingNsRpcResult(rpc, 'archiveTimestamps/list', {}, AbortSignal.timeout(5_000))
    if (!result.ok) {
      debugWarn('codingns4dsh: archive timestamps rpc returned error', { error: result.error })
      return {}
    }
    if (typeof result.value !== 'object' || result.value === null || Array.isArray(result.value)) {
      return {}
    }
    return result.value as Readonly<Record<string, number>>
  } catch (error) {
    debugWarn('codingns4dsh: archive timestamps rpc failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return {}
  }
}

/** 仅提取工作区可见性关心的字段，忽略会话运行态/活跃时间等无关变动。 */
function workspaceVisibilitySnapshotKey(snapshot: NativeWorkspaceSnapshot | undefined): string {
  if (snapshot === undefined) return ''
  return snapshot.items
    .map((item) => `${item.workspaceId}\u0000${item.title}\u0000${item.workspacePath ?? ''}\u0000${item.path ?? ''}`)
    .join('\n')
}

/** 比较工作区与会话成员列表是否一致，避免每次 Store 通知都 JSON.stringify 整棵结构。 */
function sameWorkspaceMembership(
  previous: readonly NativeWorkspaceRecord[] | undefined,
  next: readonly NativeWorkspaceRecord[] | undefined,
): boolean {
  if (previous === next) return true
  if (previous === undefined || next === undefined || previous.length !== next.length) return false
  for (let i = 0; i < previous.length; i += 1) {
    const a = previous[i]!
    const b = next[i]!
    if (a.workspaceId !== b.workspaceId || a.sessionIds.length !== b.sessionIds.length) return false
    for (let j = 0; j < a.sessionIds.length; j += 1) {
      if (a.sessionIds[j] !== b.sessionIds[j]) return false
    }
  }
  return true
}
