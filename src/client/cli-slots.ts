import { createLayoutFrame } from './layout-frame.js'
import { registerZcodeWorkflowApprovalPresentation } from './zcode-workflow-approval-card.js'
import { canChangeNativeApproval, nativeApprovalCatalog, nativeApprovalHintKey, nativeApprovalModeForValue, nativeApprovalCurrentValue } from './native-approval-selector.js'
import { registerAgentPermissionPresentation } from '../dsh-capabilities/client/agent-permission-presentation-adapter.js'
import { watchAdapterCatalog, subscribeAdapterCatalogChanged } from './adapter-catalog-watch.js'
import { createElement, Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useDismissOnOutsidePointer } from './popup-dismiss.js'
import type { ReactElement } from 'react'
import type { CSSProperties, ChangeEvent as ReactChangeEvent, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CodingNsCliAdapterDescriptor, CodingNsCliModel, CodingNsCliModelCatalog, CodingNsCliSessionConfig } from '../shared/contracts/cli-adapter.js'
import { hasConcreteModels, isZcodeReplyLanguage, supportsModelRetry } from '../shared/contracts/cli-adapter.js'
import { antigravityOrchestratorOptions, isAntigravityOrchestratorModel, type AntigravityOrchestratorSelection } from '../shared/contracts/antigravity-orchestrator.js'
import type { CodingNsClientServices, CodingNsRpcClient } from './features/types.js'
import { adapterCatalogWithDsh, adapterDetectionLabel, callCliRpc, findModel, firstModel } from './cli-catalog.js'
import {
  activeServiceTier,
  canSelectServiceTier,
  carriedServiceTierId,
  modelServiceTiers,
  needsServiceTierRevalidation,
  STANDARD_SERVICE_TIER_ID,
} from './service-tier.js'
import { DshButton, DshInput, DshModal, DshRiskConfirmation, rankModelByName, resolveControlIcon, resolveCloseFillIcon, resolveDataIcon } from '../dsh-capabilities/client/primitives-adapter.js'
import { composerSlotSelector } from '../dsh-capabilities/client/composer-slot-selectors.js'
import { providerIconUrl, providerVisual } from './provider-icons.js'
import { publishSessionSelection, sessionAdapterId, sessionRoleSnapshot, subscribeSessionAdapters } from './session-adapter-cache.js'
import {
  getModelCatalogCache,
  invalidateModelCatalogCache,
  loadModelCatalog,
  shouldRevalidateModelCatalog,
} from './model-catalog-cache.js'
import { createRoleSnapshot, isBuiltinRoleAvatar, roleAvatarUrl, sameRoleSnapshot, type AgentRole, type RoleAvatar } from '../shared/contracts/agent-role.js'
import { fromCliProviderId } from '../shared/cli-provider-route.js'
import { useAgentRoles } from './roles/store.js'
import { agentHostIdForSession, getHostCatalog, prefetchHostCatalog, rememberHostAgents, useHostCatalog } from './agent-host-catalog.js'
import {
  ROLE_ACCENT_ATTR,
  ROLE_WORKING_ATTR,
  buildRoleComposerAccentCss,
  resolveRoleComposerState,
} from './roles/composer-accent.js'
import { dshPopupSurfaceStyle, dshThemeColor } from './theme.js'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { useCodingNsTranslator, type CodingNsLocale } from './locale.js'
import { loadCliSessionConfig, rememberCliSessionConfig, subscribeCliSessionConfig, trackCliSessionConfigUpdate } from './cli-session-config-cache.js'
import { uiFontSize } from './font-scale.js'
import { DSH_NATIVE_SESSION_ADAPTER_ID, supportsSessionTranslation } from '../shared/contracts/session-translation.js'
import { supportsCrossHostAdapter } from '../shared/contracts/cross-host-agent.js'
import { getCrossHostBinding } from './cross-host-bindings-store.js'
import { clearAgentMenuReopen, pendingAgentMenuReopenSessionId, shouldReopenAgentMenu, useCrossHostAgentHost, type CrossHostAgentHostChoice } from './cross-host-agent-selector.js'
import { requestPeerHostAggregateRefresh } from './peer-host-aggregate-refresh.js'
import { readNativeTranslationDefault, subscribeNativeTranslationDefault } from './native-translation-default.js'
import { watchNativeModelMenu, type NativeModelCatalogEntry } from './native-model-translation-menu.js'
import { MagpieModelTag } from './magpie-model-tag.js'
import { ConversationTranslationSettings } from './conversation-translation-settings.js'
import { settingsIconButtonStyle } from './settings-controls.js'
import { shouldAutoFocusSearchInput } from './touch-input-focus.js'

const claudeModelAliases = ['provider-default', 'sonnet', 'opus', 'haiku', 'fable']
const claudeModelCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base', ignorePunctuation: true })

function compareModelProviderAndName(left: CodingNsCliModel, right: CodingNsCliModel): number {
  // Compare the model name separately from provider/context decorations so variants stay adjacent.
  const baseName = (model: CodingNsCliModel): string => model.name.replace(/\[1m\]/gu, '').split(' · ')[0]!.trim()
  return claudeModelCollator.compare(left.magpieProviderId ?? '', right.magpieProviderId ?? '')
    || claudeModelCollator.compare(baseName(left), baseName(right))
    || Number(left.id.endsWith('[1m]')) - Number(right.id.endsWith('[1m]'))
    || left.id.localeCompare(right.id, 'en')
}

function compareClaudeModelOptions(left: CodingNsCliModel, right: CodingNsCliModel): number {
  const aliasRank = (id: string): number => {
    const index = claudeModelAliases.indexOf(id)
    return index < 0 ? claudeModelAliases.length : index
  }
  return aliasRank(left.id) - aliasRank(right.id) || compareModelProviderAndName(left, right)
}

function compareAntigravityModelOptions(left: CodingNsCliModel, right: CodingNsCliModel): number {
  const aliasRank = (id: string): number => id === 'provider-default' ? 0 : 1
  return aliasRank(left.id) - aliasRank(right.id) || compareModelProviderAndName(left, right)
}

function antigravityModelMenuGroups(
  catalog: CodingNsCliModelCatalog,
  selectedId: string | undefined,
): CodingNsCliModelCatalog['groups'] {
  const isNativeOrchestrator = (model: CodingNsCliModel): boolean =>
    model.source !== 'magpie' && isAntigravityOrchestratorModel(model.id)
  const variants = catalog.groups.flatMap(group => group.models.filter(isNativeOrchestrator))
  // Keep the session's native preset when possible; only the menu label is unified.
  const preferred = variants.find(model => model.id === selectedId)
    ?? variants.find(model => model.id === catalog.currentModel)
    ?? variants.find(model => model.id === 'gemini-pro-orchestrator')
    ?? variants[0]
  if (preferred === undefined) return catalog.groups
  return catalog.groups.map(group => ({
    ...group,
    models: group.models.flatMap(model => model === preferred ? [{ ...model, name: 'Orchestrator' }]
      : isNativeOrchestrator(model) ? [] : [model]),
  })).filter(group => group.models.length > 0)
}

interface SessionSnapshot {
  readonly sessionId?: string
  readonly modelSelection?: unknown
  readonly blank?: boolean
  readonly promptAttempted?: boolean
  readonly awaitingFirstTurn?: boolean
  readonly running?: boolean
  readonly queue?: readonly unknown[]
}

type SessionSelector = <Selected>(selector: (session: SessionSnapshot) => Selected) => Selected

/** DSH Web 当前版本的对话工具栏 Slot 契约。Slot 包没有预声明这些业务名称，插件在此补齐类型。 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'conversation.input.left': { kind: 'list'; scope: 'session' }
    'conversation.input.right': { kind: 'list'; scope: 'session' }
  }
  interface SessionStandardProps {
    sessionId: string
    useSession: SessionSelector
  }
}

const CLI_STYLE_ID = 'codingns4dsh-cli-composer-style'
const CIRCULAR_PROVIDER_ICON_IDS = new Set(['gemini', 'grok'])

function installComposerStyles(): void {
  if (typeof document === 'undefined' || document.querySelector(`style[data-plugin-css="${CLI_STYLE_ID}"]`) !== null) return
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = CLI_STYLE_ID
  const modelSlot = composerSlotSelector('conversation.input.model')
  const rightSlot = composerSlotSelector('conversation.input.right')
  const modelPicker = `:is(${rightSlot} > .codingns4dsh-model-root, ${rightSlot} > [data-slot-item] > .codingns4dsh-model-root)`
  style.textContent = [
    // 每个输入框只读取自己的适配器；主会话与右侧子会话可以同时使用不同 Agent。
    `[data-composer-card]:has([data-codingns-agent]:not([data-codingns-agent="dsh"])) ${modelSlot}{display:none!important}`,
    // DSH 在控制行放不下时给行加 data-model-compact，原生模型席位据此把文本收成图标。
    // 这里不再强制工具行 nowrap：保留原生 flex-wrap 语义，DSH 的测量口径才能反映真实占用，
    // 放不下时先收起模型，而不是把左侧工具组（权限/规划组）压到内容溢出与相邻按钮重叠。
    // 插件模型选择器跟随同一判定：紧凑时收起名称与思考等级，只留图标与下拉箭头。
    '.codingns4dsh-model-icon{display:none}',
    '[data-composer-card] [data-model-compact] .codingns4dsh-model-root .codingns4dsh-model-name,',
    '[data-composer-card] [data-model-compact] .codingns4dsh-model-root .codingns4dsh-model-effort{display:none!important}',
    '[data-composer-card] [data-model-compact] .codingns4dsh-model-root .codingns4dsh-model-icon{display:block!important;flex:none}',
    `[data-composer-card] > div:has(${rightSlot}) > div:has(> ${rightSlot}){min-width:0;width:0;flex:1 1 0}`,
    `[data-composer-card] > div:has(${rightSlot}) ${modelPicker}{min-width:0;max-width:min(360px,45cqw);flex:1 1 min(360px,45cqw)}`,
    `[data-composer-card] > div:has(${rightSlot}) ${modelSlot} > select{width:100%;min-width:0;max-width:min(150px,45cqw);flex:1 1 min(150px,45cqw);overflow:hidden;white-space:nowrap}`,
    `[data-composer-card] > div:has(${rightSlot}) ${modelSlot} > button{width:100%;min-width:0;max-width:min(360px,45cqw);overflow:hidden;white-space:nowrap}`,
    // 与 DSH 原生同类控件一致（权限选择器 460px、预设标签 540px 都用容器查询）：
    // composer 控制行收窄到 650px 以内时，适配器按钮让出名称与右侧状态图标（下拉箭头/锁形），
    // 只保留适配器图标；行宽恢复后名称自动回来。这是纯 CSS 判定，不随任何折叠状态摆动。
    // 650 取自实测「适配器名称开始与左侧控件冲突」的临界宽度（容器查询按行的内容盒计，
    // 比输入框的可见宽度小左右各 8px 内边距）。
    '@container (width<=650px){[data-composer-card] .codingns4dsh-agent-trigger > .codingns4dsh-agent-label{display:none}[data-composer-card] .codingns4dsh-agent-trigger > svg{display:none!important}[data-composer-card] .codingns4dsh-agent-trigger{padding-left:4px;padding-right:4px;gap:0}}',
    // Agent 跑在 Peerhost 上时，按钮在宽屏和窄屏都是一体胶囊，底色取该主机配色的淡色：
    // 宽屏是「主机名 + 适配器图标 + 名称 + 箭头」，窄屏名称和箭头收起后只剩「主机名 + 适配器图标」。
    // 本机会话不套胶囊。按钮自身是内联样式，这里需要 !important 才能覆盖。
    '[data-composer-card] .codingns4dsh-agent-trigger[data-agent-host-remote="true"]{height:28px!important;padding:0 8px 0 10px!important;gap:6px!important;border-radius:999px!important;border:0.5px solid color-mix(in srgb,var(--codingns4dsh-agent-host-color) 32%,transparent)!important;background:color-mix(in srgb,var(--codingns4dsh-agent-host-color) 12%,transparent)!important}',
    '[data-composer-card] .codingns4dsh-agent-trigger[data-agent-host-remote="true"]:hover:not(:disabled){background:color-mix(in srgb,var(--codingns4dsh-agent-host-color) 18%,transparent)!important}',
    // 主机名往当前文字色靠一点：浅色主题略深、深色主题略亮，保证两种主题下都看得清。
    '.codingns4dsh-agent-host-chip{display:inline-block;color:color-mix(in srgb,var(--codingns4dsh-agent-host-color) 60%,currentColor)}',
    // 窄屏只剩图标时右侧留得窄一些，图标贴近胶囊右边缘。
    '@container (width<=650px){[data-composer-card] .codingns4dsh-agent-trigger[data-agent-host-remote="true"]{padding:0 3px 0 10px!important}}',
    // 移动端工具栏空间有限，收掉控件组自身的间距；控件组按 CSS Modules 本地名匹配，
    // 不绑定构建哈希（npm 分发的 Web 构建是 uV2eYG_*，Desktop 内嵌构建是 yhfFVG_*）。
    `@media (max-width: 768px){[data-composer-card] > div:has(${rightSlot}) > div:has(> ${rightSlot}),[data-composer-card] ${rightSlot},[data-composer-card] [class*="_standardControls"],[data-composer-card] [class*="_trailing"]{gap:0!important;column-gap:0!important}}`,
    '@media(max-width:768px){[data-codingns-approval] button{min-width:44px;min-height:44px;touch-action:manipulation}}',
    // ContextMeter 在 pressure 尚未合并时会暂时返回 null；dock 保留同样的行高，数值回来时只更新内容。
    '[data-composer-card] + div{box-sizing:border-box;min-height:26px;align-items:center}',
    '[data-composer-card] + div svg[viewBox="0 0 14 14"] circle:last-child{transition:stroke-dasharray .18s ease,stroke .18s ease}',
    '@keyframes codingns4dsh-cli-spin{to{transform:rotate(360deg)}}',
    '@keyframes codingns4dsh-cli-model-scroll{0%,18%{transform:translateX(0)}82%,100%{transform:translateX(var(--codingns4dsh-model-scroll-offset))}}',
    '.codingns4dsh-cli-spinner{animation:codingns4dsh-cli-spin .8s linear infinite}',
    '.codingns4dsh-model-name[data-overflow="true"]>span{animation:codingns4dsh-cli-model-scroll 6s ease-in-out infinite alternate;will-change:transform}',
    '.codingns4dsh-agent-trigger:hover:not(:disabled){background:color-mix(in srgb,currentColor 7%,transparent)}',
    '.codingns4dsh-agent-option:hover:not(:disabled){background:color-mix(in srgb,currentColor 7%,transparent)!important}',
    '.codingns4dsh-agent-option[data-selected="true"]{background:color-mix(in srgb,currentColor 10%,transparent)!important}',
    // 执行主机横滑栏：隐藏横向滚动条，未选中项悬停时给一点底色。
    '.codingns4dsh-agent-host-carousel{scrollbar-width:none}',
    '.codingns4dsh-agent-host-carousel::-webkit-scrollbar{display:none}',
    '.codingns4dsh-agent-host-item:hover:not([aria-disabled="true"]):not([aria-checked="true"]){background:color-mix(in srgb,currentColor 7%,transparent)}',
    '@media (prefers-reduced-motion:reduce){.codingns4dsh-agent-host-carousel{scroll-behavior:auto}}',
    // 模型搜索与内置 DSH 模型选择器（ui-model-selection 的 ModelSelect）使用同一套
    // 结构与令牌：固定在菜单顶部、透明无边框的 12px 输入框，右侧 24px 圆形清除按钮，
    // 下方模型分组独立滚动。内联样式无法表达 :hover/:focus-within，因此放在这里。
    '.codingns4dsh-model-search-row{flex:none;margin:2px 0 3px;position:relative}',
    '.codingns4dsh-model-search-row .codingns4dsh-model-search{border-radius:var(--dsw-radius-md,8px);background:transparent;border:0 solid transparent;height:auto;padding:5px 7px;display:flex}',
    '.codingns4dsh-model-search-row .codingns4dsh-model-search-with-query{padding-right:34px}',
    `.codingns4dsh-model-search-row .codingns4dsh-model-search input{padding:0;font-size:${uiFontSize(12)};line-height:normal}`,
    '.codingns4dsh-model-search-row .codingns4dsh-model-search input::placeholder{color:var(--dsw-alias-label-caption,GrayText)}',
    '.codingns4dsh-model-search-row .codingns4dsh-model-search:focus-within{border-color:transparent}',
    '.codingns4dsh-model-search-clear{corner-shape:round;width:24px;height:24px;color:var(--dsw-alias-label-secondary,GrayText);cursor:pointer;background:transparent;border:none;border-radius:50%;justify-content:center;align-items:center;padding:0;display:inline-flex;position:absolute;top:50%;right:4px;transform:translateY(-50%)}',
    '.codingns4dsh-model-search-clear:hover,.codingns4dsh-model-search-clear:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08));outline:none}',
    '.codingns4dsh-model-groups{box-sizing:border-box;width:100%;max-width:100%;min-width:0;min-height:0;overflow-x:hidden;overflow-y:auto}',
    '.codingns4dsh-model-groups>section{min-width:0;max-width:100%}',
    '.codingns4dsh-model-option{box-sizing:border-box;min-width:0;max-width:100%;overflow:hidden}',
    '.codingns4dsh-model-option[data-highlighted="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}',
    '@media (prefers-reduced-motion:reduce){.codingns4dsh-cli-spinner{animation-duration:1.6s}.codingns4dsh-model-name[data-overflow="true"]>span{animation:none;transform:translateX(0)}}',
    buildRoleComposerAccentCss(),
  ].join('')
  document.head.appendChild(style)
}

interface CliSlotProps {
  readonly settings?: CodingNsClientServices['settings'] | undefined
  readonly sessionId?: string
  readonly useSession?: SessionSelector
  /** DSH 会话投影读取；`agentTeam` 投影保存当前会话的 Team 开关。 */
  readonly useProjection?: (key: string) => unknown
  readonly rpc: CodingNsRpcClient
  readonly locale: CodingNsLocale
  /** 会话未单独设置翻译开关时是否跟随「DSH 原生会话」总开关。 */
  readonly readNativeTranslationEnabled?: () => boolean | undefined
}

interface SelectionState extends CodingNsCliSessionConfig {}

const DEFAULT_SELECTION: SelectionState = { adapterId: 'dsh' }
const selections = new Map<string, SelectionState>()
const selectionListeners = new Map<string, Set<() => void>>()
/** Slot 会随 DSH 会话状态重挂载；保留最近选择，避免重挂载时再次闪回默认值。 */
const selectionLastUsed = new Map<string, number>()
const MAX_SELECTION_CACHE = 256
/** 记录每个会话最新的写入，旧响应不能覆盖用户较新的选择。 */
const selectionUpdates = new Map<string, { readonly revision: number; readonly promise: Promise<CodingNsCliSessionConfig> }>()
const selectionRevisions = new Map<string, number>()
/** 跟踪正在执行的 session/get 与瞬态失败重试，避免多个 Slot 重复轮询。 */
const SESSION_LOAD_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const
const selectionLoads = new Map<string, { readonly rpc: CodingNsRpcClient; readonly force: boolean; readonly promise: Promise<void> }>()
const selectionRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const selectionReconciledHints = new Map<string, string>()

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function normalizeExternalAdapterHint(adapterId: string | undefined): string | undefined {
  const trimmed = adapterId?.trim()
  return trimmed === undefined || trimmed === '' || trimmed === DSH_NATIVE_SESSION_ADAPTER_ID ? undefined : trimmed
}

/**
 * 从 DSH 会话快照的 `modelSelection` 中识别插件虚拟 Provider（`codingns-cli-*`）。
 *
 * 优先检查 `pending`/`next`/`current` 与顶层字段；如果它们明确指向原生 Provider，
 * 则不再回退读取陈旧的 `lastUsed`，避免切回 DSH 原生会话后被旧外部记录误导。
 */
export function externalAdapterFromModelSelection(modelSelection: unknown): string | undefined {
  if (typeof modelSelection === 'string') return normalizeExternalAdapterHint(fromCliProviderId(modelSelection.trim()))
  const root = asRecord(modelSelection)
  if (root === null) return undefined
  const candidates = [
    asRecord(root.pending),
    asRecord(root.next),
    asRecord(root.current),
    root,
    asRecord(root.lastUsed),
  ]
  for (const candidate of candidates) {
    if (candidate === null) continue
    const provider = typeof candidate.provider === 'string' && candidate.provider.trim() !== ''
      ? candidate.provider.trim()
      : typeof candidate.providerId === 'string' && candidate.providerId.trim() !== ''
        ? candidate.providerId.trim()
        : undefined
    if (provider !== undefined) return normalizeExternalAdapterHint(fromCliProviderId(provider))
  }
  return undefined
}

function clearSessionRetryTimer(sessionId: string): void {
  const timer = selectionRetryTimers.get(sessionId)
  if (timer === undefined) return
  clearTimeout(timer)
  selectionRetryTimers.delete(sessionId)
}

function readSelectionState(sessionId: string | undefined, hintedAdapterId?: string): SelectionState {
  if (sessionId === undefined || sessionId.trim() === '') return DEFAULT_SELECTION
  const confirmed = selections.get(sessionId)
  if (confirmed !== undefined) return confirmed
  const externalHint = normalizeExternalAdapterHint(hintedAdapterId) ?? normalizeExternalAdapterHint(sessionAdapterId(sessionId))
  return externalHint === undefined ? DEFAULT_SELECTION : { adapterId: externalHint }
}

function ensureSessionConfigLoaded(
  rpc: CodingNsRpcClient,
  sessionId: string,
  options: { readonly force?: boolean; readonly attempt?: number } = {},
): void {
  const force = options.force === true
  const attempt = options.attempt ?? 0
  const existing = selectionLoads.get(sessionId)
  if (existing !== undefined && existing.rpc === rpc && (!force || existing.force)) return
  clearSessionRetryTimer(sessionId)
  const startRevision = selectionRevisions.get(sessionId) ?? 0
  let entry: { readonly rpc: CodingNsRpcClient; readonly force: boolean; readonly promise: Promise<void> }
  const promise = loadCliSessionConfig(rpc, sessionId, force ? { force: true } : {})
    .then((value) => {
      if (selectionUpdates.has(sessionId) || (selectionRevisions.get(sessionId) ?? 0) !== startRevision) return
      publishSelection(sessionId, value, { authoritative: force })
    })
    .catch(() => {
      if (!selectionListeners.has(sessionId) || selectionUpdates.has(sessionId)) return
      if ((selectionRevisions.get(sessionId) ?? 0) !== startRevision) return
      const delay = SESSION_LOAD_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) return
      clearSessionRetryTimer(sessionId)
      const timer = setTimeout(() => {
        if (selectionRetryTimers.get(sessionId) === timer) selectionRetryTimers.delete(sessionId)
        if (!selectionListeners.has(sessionId) || selectionUpdates.has(sessionId)) return
        ensureSessionConfigLoaded(rpc, sessionId, { force: true, attempt: attempt + 1 })
      }, delay)
      selectionRetryTimers.set(sessionId, timer)
    })
    .finally(() => {
      if (selectionLoads.get(sessionId) === entry) selectionLoads.delete(sessionId)
    })
  entry = { rpc, force, promise }
  selectionLoads.set(sessionId, entry)
}

function reconcileExternalAdapterHint(rpc: CodingNsRpcClient, sessionId: string, hint: string | undefined): void {
  const externalHint = normalizeExternalAdapterHint(hint)
  if (externalHint === undefined || selectionUpdates.has(sessionId)) return
  const confirmed = selections.get(sessionId)
  if (confirmed === undefined || confirmed.adapterId === externalHint) return
  const key = `${selectionRevisions.get(sessionId) ?? 0}:${confirmed.adapterId}:${externalHint}`
  if (selectionReconciledHints.get(sessionId) === key) return
  selectionReconciledHints.set(sessionId, key)
  ensureSessionConfigLoaded(rpc, sessionId, { force: true })
}

/** 等待会话 Agent 选择写入 Host，避免切换后立即打开命令菜单仍读到旧 Agent。 */
export async function waitForCliSessionSelection(sessionId: string): Promise<void> {
  if (sessionId.trim() === '') return
  for (;;) {
    const pending = selectionUpdates.get(sessionId)
    if (pending === undefined) return
    await pending.promise
    // Agent 和模型可能连续更新；只有等待中的写入仍是最新值时才可以继续。
    if (selectionUpdates.get(sessionId) === pending) return
  }
}

/** 读取当前会话 Agent 选择版本，供按会话缓存的目录在切换 Agent 后失效。 */
export function cliSessionSelectionRevision(sessionId: string): number {
  return selectionRevisions.get(sessionId) ?? 0
}

/** Share the model menu's effective translation switch with pending message actions. */
export function useCliSessionTranslationEnabled(sessionId: string | undefined, rpc: CodingNsRpcClient): boolean {
  return useCliSessionTranslationState(sessionId, rpc).enabled
}

export function useCliSessionTranslationState(sessionId: string | undefined, rpc: CodingNsRpcClient): { adapterId: string; enabled: boolean } {
  const [selection] = useSelection(sessionId, rpc)
  const nativeDefault = useSyncExternalStore(subscribeNativeTranslationDefault, readNativeTranslationDefault, readNativeTranslationDefault)
  const enabled = supportsSessionTranslation(selection.adapterId)
    && (selection.translationEnabled ?? (selection.adapterId === DSH_NATIVE_SESSION_ADAPTER_ID && nativeDefault === true))
  return { adapterId: selection.adapterId, enabled }
}

/** 在 Agent 和模型两个 Slot 之间共享当前会话选择。 */
function useSelection(
  sessionId: string | undefined,
  rpc: CodingNsRpcClient,
  modelSelectionAdapterId?: string,
): [SelectionState, (next: SelectionState) => Promise<boolean>] {
  const cachedAdapterId = useSyncExternalStore(
    subscribeSessionAdapters,
    () => (sessionId ? normalizeExternalAdapterHint(sessionAdapterId(sessionId)) : undefined),
    () => undefined,
  )
  const hintedAdapterId = normalizeExternalAdapterHint(modelSelectionAdapterId) ?? cachedAdapterId
  const hintedAdapterRef = useRef(hintedAdapterId)
  hintedAdapterRef.current = hintedAdapterId
  const [selection, setSelection] = useState<SelectionState>(() => readSelectionState(sessionId, hintedAdapterId))

  useEffect(() => {
    if (sessionId === undefined || sessionId.trim() === '') {
      setSelection(DEFAULT_SELECTION)
      return
    }
    const listeners = selectionListeners.get(sessionId) ?? new Set<() => void>()
    selectionListeners.set(sessionId, listeners)
    const listener = (): void => setSelection(readSelectionState(sessionId, hintedAdapterRef.current))
    listeners.add(listener)
    const unsubscribeConfig = subscribeCliSessionConfig(rpc, sessionId, (value) => {
      if (selectionUpdates.has(sessionId)) return
      publishSelection(sessionId, value)
    })
    // 同一 Slot 可切换会话；缓存命中时 session/get 不再发布，需先同步当前会话。
    listener()
    const currentHint = hintedAdapterRef.current
    const forceInitialLoad = currentHint !== undefined && selections.get(sessionId)?.adapterId !== currentHint
    ensureSessionConfigLoaded(rpc, sessionId, { force: forceInitialLoad })
    return () => {
      unsubscribeConfig()
      listeners.delete(listener)
      if (listeners.size === 0) {
        selectionListeners.delete(sessionId)
        clearSessionRetryTimer(sessionId)
        selectionReconciledHints.delete(sessionId)
        // DSH 的 Slot 会因发送/切换会话短暂卸载；删除这里的状态会让下一次挂载
        // 重新走 session/get，旧响应还可能覆盖用户刚刚选中的模型。
        selectionLastUsed.set(sessionId, Date.now())
        if (selectionLastUsed.size > MAX_SELECTION_CACHE) {
          const oldest = [...selectionLastUsed.entries()].sort((left, right) => left[1] - right[1])[0]?.[0]
          if (oldest !== undefined) {
            selectionLastUsed.delete(oldest)
            selections.delete(oldest)
          }
        }
      }
    }
  }, [rpc, sessionId])

  useEffect(() => {
    if (sessionId === undefined || sessionId.trim() === '') return
    if (!selections.has(sessionId)) {
      const next = readSelectionState(sessionId, hintedAdapterId)
      setSelection((previous) => sameSelectionState(previous, next) ? previous : next)
    }
    reconcileExternalAdapterHint(rpc, sessionId, hintedAdapterId)
  }, [rpc, sessionId, hintedAdapterId, selection.adapterId])

  const update = (next: SelectionState): Promise<boolean> => {
    if (sessionId === undefined || sessionId.trim() === '') return Promise.resolve(false)
    return updateSessionSelection(rpc, sessionId, next, selection)
  }
  return [selection, update]
}

/** 保存一个会话的 Agent 选择；会话的输入框还没挂载时（例如刚切换主机新建的会话）也能直接写入。 */
function updateSessionSelection(rpc: CodingNsRpcClient, sessionId: string, next: SelectionState, fallback: SelectionState = DEFAULT_SELECTION): Promise<boolean> {
  const previous = selections.get(sessionId) ?? fallback
  const revision = (selectionRevisions.get(sessionId) ?? 0) + 1
  selectionRevisions.set(sessionId, revision)
  const promise = callCliRpc<CodingNsCliSessionConfig>(rpc, 'session/set', { sessionId, ...next })
  const settled = promise
    .then((normalized) => {
      rememberCliSessionConfig(rpc, sessionId, normalized)
      if (selectionUpdates.get(sessionId)?.revision === revision) publishSelection(sessionId, normalized, { authoritative: true })
      return true
    })
    .catch(() => {
      if (selectionUpdates.get(sessionId)?.revision === revision) publishSelection(sessionId, previous, { authoritative: true })
      return false
    })
    .finally(() => {
      if (selectionUpdates.get(sessionId)?.revision === revision) selectionUpdates.delete(sessionId)
    })
  selectionUpdates.set(sessionId, { revision, promise })
  trackCliSessionConfigUpdate(rpc, sessionId, promise)
  publishSelection(sessionId, next, { authoritative: true })
  return settled
}

/**
 * 切换执行主机期间用户已经在目标主机的列表里选好的 Agent 或角色。
 *
 * 新会话还在创建时列表就可以点；选中项先记在这里，会话建好后直接写进新会话，不用等跳转完再选一次。
 */
let pendingHostPick: { readonly hostId: string; readonly rpc: CodingNsRpcClient; readonly selection: SelectionState } | undefined
/** 最近一次切换建好的会话；跳转生效前用户才点选时，直接写进这个会话。 */
let lastSwitchedSession: { readonly hostId: string; readonly sessionId: string } | undefined

export function rememberHostPick(hostId: string, rpc: CodingNsRpcClient, selection: SelectionState): void {
  if (lastSwitchedSession?.hostId === hostId) {
    pendingHostPick = undefined
    void updateSessionSelection(rpc, lastSwitchedSession.sessionId, selection)
    return
  }
  pendingHostPick = { hostId, rpc, selection }
}

/** 切换主机开始时清掉上一轮遗留的状态。 */
export function beginHostSwitch(): void {
  pendingHostPick = undefined
  lastSwitchedSession = undefined
}

/**
 * 新会话建好（`sessionId` 为 `undefined` 表示失败）：有选好的项就写进去，失败则丢弃。
 * 返回是否因为切换失败丢掉了用户已经选好的项；这时下拉已经收起，需要重新展开让用户看到错误。
 */
export function finishHostSwitch(hostId: string, sessionId: string | undefined): boolean {
  const pick = pendingHostPick?.hostId === hostId ? pendingHostPick : undefined
  pendingHostPick = undefined
  if (sessionId === undefined) {
    lastSwitchedSession = undefined
    return pick !== undefined
  }
  lastSwitchedSession = { hostId, sessionId }
  if (pick !== undefined) void updateSessionSelection(pick.rpc, sessionId, pick.selection)
  return false
}

function sameCredentialRefs(
  left: SelectionState['credentialRefs'],
  right: SelectionState['credentialRefs'],
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (a.credentialId !== b.credentialId || a.bindings.length !== b.bindings.length) return false
    for (let bindingIndex = 0; bindingIndex < a.bindings.length; bindingIndex++) {
      if (a.bindings[bindingIndex]!.field !== b.bindings[bindingIndex]!.field
        || a.bindings[bindingIndex]!.env !== b.bindings[bindingIndex]!.env) return false
    }
  }
  return true
}

function sameSelectionState(left: SelectionState | undefined, right: SelectionState): boolean {
  if (left === undefined) return false
  return left.adapterId === right.adapterId
    && left.providerId === right.providerId
    && left.modelId === right.modelId
    && left.effortId === right.effortId
    && left.serviceTierId === right.serviceTierId
    && left.nativeApprovalMode === right.nativeApprovalMode
    && left.translationEnabled === right.translationEnabled
    && left.zcodeReplyLanguage === right.zcodeReplyLanguage
    && left.roleSlug === right.roleSlug
    && sameRoleSnapshot(left.roleSnapshot, right.roleSnapshot)
    && left.antigravityOrchestrator?.planner === right.antigravityOrchestrator?.planner
    && left.antigravityOrchestrator?.executor === right.antigravityOrchestrator?.executor
    && sameCredentialRefs(left.credentialRefs, right.credentialRefs)
}

function publishSelection(sessionId: string, next: SelectionState, options: { readonly authoritative?: boolean } = {}): void {
  const roleCleared = next.roleSlug === ''
  const normalized: SelectionState = {
    adapterId: next.adapterId,
    ...(next.providerId ? { providerId: next.providerId } : {}),
    ...(next.modelId ? { modelId: next.modelId } : {}),
    ...(next.effortId ? { effortId: next.effortId } : {}),
    ...(next.serviceTierId ? { serviceTierId: next.serviceTierId } : {}),
    ...(next.nativeApprovalMode === undefined ? {} : { nativeApprovalMode: next.nativeApprovalMode }),
    ...(next.translationEnabled === undefined ? {} : { translationEnabled: next.translationEnabled }),
    ...(next.zcodeReplyLanguage === undefined ? {} : { zcodeReplyLanguage: next.zcodeReplyLanguage }),
    ...(next.antigravityOrchestrator === undefined ? {} : { antigravityOrchestrator: next.antigravityOrchestrator }),
    ...(next.credentialRefs === undefined ? {} : { credentialRefs: next.credentialRefs }),
    ...(!roleCleared && next.roleSlug ? { roleSlug: next.roleSlug } : {}),
    ...(!roleCleared && next.roleSnapshot !== undefined ? { roleSnapshot: next.roleSnapshot } : {}),
  }
  const previous = selections.get(sessionId)
  const unchanged = sameSelectionState(previous, normalized)
  clearSessionRetryTimer(sessionId)
  selections.set(sessionId, normalized)
  selectionLastUsed.set(sessionId, Date.now())
  if (previous?.adapterId !== normalized.adapterId) selectionReconciledHints.delete(sessionId)
  const cachedAdapter = sessionAdapterId(sessionId)
  const preserveExternalCacheHint = options.authoritative !== true
    && normalized.adapterId === DSH_NATIVE_SESSION_ADAPTER_ID
    && normalizeExternalAdapterHint(cachedAdapter) !== undefined
  const expectedRole = roleCleared ? undefined : normalized.roleSnapshot
  const shouldPublishAdapterCache = !preserveExternalCacheHint
    && (!unchanged || cachedAdapter !== normalized.adapterId || !sameRoleSnapshot(sessionRoleSnapshot(sessionId), expectedRole))
  if (shouldPublishAdapterCache) {
    publishSessionSelection(sessionId, normalized.adapterId, roleCleared ? null : normalized.roleSnapshot)
  }
  if (!unchanged) {
    for (const listener of selectionListeners.get(sessionId) ?? []) listener()
  }
}

/**
 * 把 Agent 与模型选择器注册到同一工具栏，使用顺序保证 Agent 始终位于模型左侧。
 *
 * `readNativeTranslationEnabled` 提供「DSH 原生会话未单独设置翻译开关时是否跟随总开关」
 * 的当前值；原生会话的翻译开关与外部 Agent 共用模型菜单里的同一行开关。
 */
export function registerCliConversationSlots(
  slots: SlotRegistry,
  rpc: CodingNsRpcClient,
  locale: CodingNsLocale,
  readNativeTranslationEnabled?: () => boolean | undefined,
  settings?: CodingNsClientServices['settings'],
): () => void {
  installComposerStyles()
  const disposeWorkflowApproval = registerZcodeWorkflowApprovalPresentation(slots, locale)
  const t = locale.bind('codingns')
  const disposeAgent = slots.inject('conversation.input.right', () => slots.register({
    name: 'conversation.input.right',
    id: 'codingns4dsh-agent',
    order: -20,
    label: t('cli.agentSelector'),
    inject: (sessionId: string) => ({ rpc, sessionId, locale, settings }),
  }, AgentSlot))
  const disposeModel = slots.inject('conversation.input.right', () => slots.register({
    name: 'conversation.input.right',
    id: 'codingns4dsh-model',
    order: -10,
    label: t('cli.modelSelector'),
    inject: (sessionId: string) => ({
      rpc,
      sessionId,
      locale,
      settings,
      ...(readNativeTranslationEnabled === undefined ? {} : { readNativeTranslationEnabled }),
    }),
  }, ModelSlot))
  const disposePermission = registerAgentPermissionPresentation(slots, NativeApprovalSlot,
    sessionId => ({ rpc, sessionId, codingnsLocale: locale }))
  return () => {
    disposePermission()
    disposeModel()
    disposeWorkflowApproval()
    disposeAgent()
  }
}

interface NativePermissionCatalogState {
  readonly value?: { readonly options: readonly { readonly value: string }[] } | null
}

function NativeApprovalSlot(props: CliSlotProps & {
  readonly codingnsLocale: CodingNsLocale
  readonly NativePermission: React.ComponentType<any>
  readonly t: (key: string, values?: Record<string, unknown>) => string
  readonly locked?: boolean
  readonly usePermissionCatalog?: <Selected>(select: (state: NativePermissionCatalogState) => Selected) => Selected
  readonly select: (value: string) => Promise<boolean>
}): ReactElement | null {
  const t = useCodingNsTranslator(props.codingnsLocale)
  const approvalSessionKey = props.useSession?.((value) => (
    value === undefined
      ? ''
      : `${value.sessionId ?? ''}\u0000${value.running === true || (value.queue?.length ?? 0) > 0 ? '1' : '0'}\u0000${externalAdapterFromModelSelection(value.modelSelection) ?? ''}`
  ))
  const approvalSessionParts = approvalSessionKey ? approvalSessionKey.split('\u0000') : undefined
  const sessionAvailable = approvalSessionParts !== undefined
  const storeSessionId = approvalSessionParts?.[0] || undefined
  const sessionId = props.sessionId ?? storeSessionId
  const modelSelectionAdapterId = approvalSessionParts?.[2] || undefined
  const [selection, update] = useSelection(sessionId, props.rpc, modelSelectionAdapterId)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const confirmChoice = useRef<((approved: boolean) => void) | null>(null)
  const inherited = props.useProjection?.('permissions') as { readonly currentValue?: string } | undefined
  const currentValue = nativeApprovalCurrentValue(selection.adapterId, selection.nativeApprovalMode, inherited?.currentValue)
  const nextTurn = approvalSessionParts?.[1] === '1'
  const approvalSession = sessionAvailable ? { running: nextTurn } : undefined
  const disabledReason = pending ? 'saving'
    : sessionId === undefined || !sessionAvailable ? 'unavailable' : undefined
  useEffect(() => { setFailed(false) }, [sessionId, selection.adapterId])
  useEffect(() => {
    setConfirming(false)
    setAcknowledged(false)
    return () => { confirmChoice.current?.(false); confirmChoice.current = null }
  }, [sessionId, selection.adapterId])
  const closeConfirmation = (approved: boolean): void => {
    confirmChoice.current?.(approved)
    confirmChoice.current = null
    setConfirming(false)
    setAcknowledged(false)
  }
  const catalog = nativeApprovalCatalog(selection.adapterId, t)
  if (catalog.options.length === 0) return createElement(props.NativePermission, { ...props, key: selection.adapterId })
  const keepNativePresets = selection.adapterId === 'claude-code'
  return createElement('div', { 'data-codingns-approval': 'override', 'data-codingns-approval-disabled': disabledReason,
    'data-codingns-approval-applies': nextTurn ? 'next-turn' : 'next-message',
    style: { position: 'relative', display: 'inline-flex', alignItems: 'center', flexShrink: 0, whiteSpace: 'nowrap' } },
    createElement(props.NativePermission, {
      ...props, key: selection.adapterId,
      locked: pending || confirming || sessionId === undefined || !canChangeNativeApproval(approvalSession) || (keepNativePresets && props.locked),
      usePermissionCatalog: (select: (state: NativePermissionCatalogState) => unknown) => {
        if (!keepNativePresets) return select({ value: catalog })
        const native = props.usePermissionCatalog?.(state => state)
        return select({ ...native, value: { ...native?.value, options: [...(native?.value?.options ?? []), ...catalog.options] } })
      },
      useProjection: (key: string) => {
        if (key !== 'permissions') return props.useProjection?.(key)
        if (keepNativePresets && selection.nativeApprovalMode !== 'full-access-confirm') return inherited
        return { ...inherited, currentValue }
      },
      t: (key: string, values?: Record<string, unknown>) => {
        if (keepNativePresets) return props.t(key, values)
        if (key === 'confirm.description') return t(nativeApprovalHintKey(selection.adapterId, 'full-access'))
        if (key === 'auto.label') return t(selection.adapterId === 'zcode' ? 'nativeApproval.zcodeAuto' : 'nativeApproval.auto-review')
        if (key === 'auto.description' || key === 'auto.confirm.description') return t(nativeApprovalHintKey(selection.adapterId, 'auto-review'))
        return props.t(key, values)
      },
      select: async (value: string): Promise<boolean> => {
        const next = nativeApprovalModeForValue(selection.adapterId, value)
        if (pending || confirmChoice.current !== null || !canChangeNativeApproval(approvalSession) || (keepNativePresets && props.locked)) return false
        if (next === undefined) {
          if (!keepNativePresets) return false
          if (selection.nativeApprovalMode !== 'full-access-confirm') return props.select(value)
        }
        if (next === 'full-access-confirm') {
          const approved = await new Promise<boolean>(resolve => {
            confirmChoice.current = resolve
            setAcknowledged(false)
            setConfirming(true)
          })
          if (!approved) return false
        }
        setPending(true)
        setFailed(false)
        try {
          const saved = next === undefined
            ? await props.select(value) && await update({ ...selection, nativeApprovalMode: 'inherit' })
            : await update({ ...selection, nativeApprovalMode: next })
          setFailed(!saved)
          return saved
        } catch { setFailed(true); return false } finally { setPending(false) }
      },
    }),
    failed && createElement('span', { role: 'alert', title: t('nativeApproval.failed'), style: { color: dshThemeColor.labelPrimary, fontSize: uiFontSize(12) } }, t('nativeApproval.failed')),
    confirming && createElement(DshRiskConfirmation, {
      open: true,
      title: t('nativeApproval.fullConfirmTitle'),
      description: t(nativeApprovalHintKey(selection.adapterId, 'full-access-confirm')),
      acknowledgeLabel: t('nativeApproval.confirmAcknowledge'),
      cancelLabel: t('nativeApproval.confirmCancel'),
      closeLabel: t('nativeApproval.confirmClose'),
      confirmLabel: t('nativeApproval.fullConfirmEnable'),
      acknowledged,
      onAcknowledgedChange: setAcknowledged,
      onCancel: () => closeConfirmation(false),
      onConfirm: () => { if (acknowledged) closeConfirmation(true) },
    }),
  )
}

function isLocalAgentRolesEnabled(settings: CodingNsClientServices['settings'] | undefined): boolean {
  return typeof settings?.getSnapshot === 'function'
    ? settings.getSnapshot().value?.modules?.agentRoles !== false
    : true
}

function useLocalAgentRolesEnabled(settings: CodingNsClientServices['settings'] | undefined): boolean {
  return useSyncExternalStore(
    (listener) => (typeof settings?.subscribe === 'function' ? settings.subscribe(listener) : () => undefined),
    () => isLocalAgentRolesEnabled(settings),
    () => isLocalAgentRolesEnabled(settings),
  )
}

function AgentSlot(props: CliSlotProps): ReactElement {
  const t = useCodingNsTranslator(props.locale)
  const agentSessionKey = props.useSession?.((value) => (
    value === undefined
      ? ''
      : `${value.sessionId ?? ''}\u0000${isSessionLocked(value) ? '1' : '0'}\u0000${value.running === true ? '1' : '0'}\u0000${value.awaitingFirstTurn === true ? '1' : '0'}\u0000${externalAdapterFromModelSelection(value.modelSelection) ?? ''}`
  ))
  const agentSessionParts = agentSessionKey ? agentSessionKey.split('\u0000') : undefined
  const sessionId = props.sessionId ?? (agentSessionParts?.[0] || undefined)
  const sessionLocked = agentSessionParts?.[1] === '1'
  const roleSessionState = agentSessionParts === undefined
    ? undefined
    : { running: agentSessionParts[2] === '1', awaitingFirstTurn: agentSessionParts[3] === '1' }
  const modelSelectionAdapterId = agentSessionParts?.[4] || undefined
  const [selection, update] = useSelection(sessionId, props.rpc, modelSelectionAdapterId)
  const localRolesEnabled = useLocalAgentRolesEnabled(props.settings)
  const rolesState = useAgentRoles(props.rpc, props.locale.getSnapshot().active, localRolesEnabled)
  const [agents, setAgents] = useState<readonly CodingNsCliAdapterDescriptor[]>([{ id: 'dsh', name: 'DeepSeek Harness', installed: true, enabled: true, version: null, command: null }])
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [catalogRetry, setCatalogRetry] = useState(0)
  // 切换 Peerhost 会新建会话并跳转；带着标记进入的新会话直接展开 Agent 下拉。
  const [open, setOpen] = useState(() => shouldReopenAgentMenu(sessionId))
  const [pickerQuery, setPickerQuery] = useState('')
  // 不支持跨 Host 的 Agent 默认折叠在列表底部，点开后才列出。
  const [unsupportedOpen, setUnsupportedOpen] = useState(false)
  // 目录属于哪个会话；切换主机后，新会话的目录到达之前不能显示上一台主机的 Agent。
  const [agentsFor, setAgentsFor] = useState<string | undefined>(undefined)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  // 切换主机后输入框可能重新挂载；沿用上次算好的位置，重新展开时菜单不会先闪到默认位置。
  const [menuLeft, setMenuLeft] = useState<number | null>(() => shouldReopenAgentMenu(sessionId) ? lastAgentMenuGeometry.left : null)
  const [menuPlacement, setMenuPlacement] = useState<AgentMenuPlacement | null>(() => shouldReopenAgentMenu(sessionId) ? lastAgentMenuGeometry.placement : null)
  // 在主机之间切换后，菜单保持切换前的宽高直到关闭，列表换成另一台主机的内容时不会跳动。
  const [frozenMenuSize, setFrozenMenuSize] = useState<AgentMenuSize | null>(() => shouldReopenAgentMenu(sessionId) ? lastAgentMenuGeometry.size : null)
  // 菜单展开期间固定在屏幕上的同一个横向位置；切换主机后触发按钮变宽变窄，菜单也不会左右跳。
  const menuScreenLeftRef = useRef<number | null>(shouldReopenAgentMenu(sessionId) ? lastAgentMenuGeometry.screenLeft : null)
  // 外层容器（如桌面端的页面卡片）会裁掉超出的部分，菜单宽度不能超过它的可见宽度。
  const [menuWidthLimit, setMenuWidthLimit] = useState<number | null>(null)
  const locked = sessionLocked
  const crossHost = useCrossHostAgentHost(sessionId, props.locale)
  // 角色指令由运行 Agent 的主机读取：Agent 跑在 Peerhost 上时只列那台主机的角色。
  const agentHostId = agentHostIdForSession(sessionId)
  // 下拉里正在看的主机。横滑到另一台主机时立刻换成它的列表，新会话建好后与 agentHostId 一致。
  const [viewHostId, setViewHostId] = useState(agentHostId)
  const sessionHostCatalog = useHostCatalog(agentHostId)
  const viewCatalog = useHostCatalog(viewHostId)
  const roles = agentHostId === 'local' ? (localRolesEnabled ? rolesState.roles : []) : (sessionHostCatalog.roles ?? [])
  const listRoles = viewHostId === 'local' ? (localRolesEnabled ? rolesState.roles : []) : (viewCatalog.roles ?? [])
  const showSessionRole = agentHostId !== 'local' || localRolesEnabled
  const listRemote = viewHostId !== 'local'
  const sessionRemote = agentHostId !== 'local'

  const closeMenu = (): void => {
    setOpen(false)
    clearAgentMenuReopen()
    removeAgentMenuGhost()
  }

  useDismissOnOutsidePointer(rootRef, open, closeMenu)

  useEffect(() => {
    return watchAdapterCatalog(props.rpc, sessionId, (value) => {
      const list = adapterCatalogWithDsh(value)
      setAgents(list)
      setAgentsFor(sessionId)
      setCatalogFailed(false)
      rememberHostAgents(agentHostIdForSession(sessionId), list)
    }, () => setCatalogFailed(true))
  }, [props.rpc, sessionId, catalogRetry])
  // 会话换到另一台主机（新会话建好并跳转）后，正在看的主机跟上。
  useEffect(() => { setViewHostId(agentHostId) }, [agentHostId])
  // 切换失败时回到当前会话的主机。
  const switchError = crossHost?.errorMessage ?? null
  useEffect(() => { if (switchError !== null) setViewHostId(agentHostId) }, [switchError])
  // Agent 跑在 Peerhost 上时需要那台主机的角色，单机用户界面也一样。
  useEffect(() => {
    if (agentHostId !== 'local' && getHostCatalog(agentHostId).roles === null) void prefetchHostCatalog(props.rpc, agentHostId, props.locale)
  }, [props.rpc, agentHostId])
  // 打开下拉时预读每台可切换主机的 Agent 与角色，横滑切换时列表直接显示，不再出现加载状态。
  const prefetchHostIds = crossHost === null
    ? ''
    : crossHost.choices.filter((choice) => choice.current || !choice.disabled).map((choice) => choice.hostId).join('\n')
  useEffect(() => {
    if (!open || prefetchHostIds === '') return
    for (const hostId of prefetchHostIds.split('\n')) void prefetchHostCatalog(props.rpc, hostId, props.locale)
  }, [open, props.rpc, prefetchHostIds])

  useEffect(() => {
    if (!locked) return
    setOpen(false)
    if (shouldReopenAgentMenu(sessionId)) clearAgentMenuReopen()
  }, [locked, sessionId])
  // 输入框没有重新挂载、只是换了会话时，同样按标记重新展开。
  useEffect(() => { if (shouldReopenAgentMenu(sessionId)) setOpen(true) }, [sessionId])
  useEffect(() => {
    if (open) return
    setPickerQuery('')
    setUnsupportedOpen(false)
    setFrozenMenuSize(null)
    menuScreenLeftRef.current = null
    lastAgentMenuGeometry = { ...lastAgentMenuGeometry, size: null, screenLeft: null }
  }, [open])
  // 触发按钮在窄屏上靠右，左对齐的菜单会伸出屏幕；打开后按实际宽度把菜单推回可见区域内。
  // 在绘制前算好位置：切换主机后重新挂载的菜单直接出现在原来的位置，不会先闪到默认位置。
  useLayoutEffect(() => {
    if (!open || locked || typeof window === 'undefined' || typeof document === 'undefined') return
    const root = rootRef.current
    if (root === null) return
    // 会裁剪内容的外层容器只在展开时找一次；之后每帧只读它们的位置。
    const clippers = clippingAncestors(root)
    const card = root.closest('[data-composer-card]')
    const readBounds = (): AgentMenuBounds => {
      const viewport = window.visualViewport
      return agentMenuVisibleBounds(
        {
          left: viewport?.offsetLeft ?? 0,
          top: viewport?.offsetTop ?? 0,
          right: (viewport?.offsetLeft ?? 0) + (viewport?.width ?? document.documentElement.clientWidth),
          bottom: (viewport?.offsetTop ?? 0) + (viewport?.height ?? document.documentElement.clientHeight),
        },
        clippers.map((node) => node.getBoundingClientRect()),
        card?.getBoundingClientRect(),
      )
    }
    const updateMenuPosition = (rootRect: DOMRect, bounds: AgentMenuBounds): void => {
      const menuElement = menuRef.current
      if (menuElement === null) return
      const limit = Math.max(0, Math.floor(bounds.right - bounds.left - AGENT_MENU_EDGE_GAP * 2))
      setMenuWidthLimit((previous) => previous === limit ? previous : limit)
      const width = Math.min(menuElement.getBoundingClientRect().width, limit)
      const left = agentMenuLeftOffset(rootRect.left, width, bounds.left, bounds.right - bounds.left, menuScreenLeftRef.current ?? undefined)
      menuScreenLeftRef.current = rootRect.left + left
      setMenuLeft(left)
      // 高度按按钮上方实际可见的空间算：页面顶栏下面的内容区会裁掉超出的部分，顶部的执行主机栏会被藏住。
      const next = agentMenuPlacement(rootRect.top, rootRect.bottom, bounds.top, bounds.bottom)
      setMenuPlacement((previous) => previous?.direction === next.direction && previous.maxHeight === next.maxHeight ? previous : next)
      lastAgentMenuGeometry = { ...lastAgentMenuGeometry, left, placement: next, screenLeft: rootRect.left + left }
      // 新挂载的菜单已经就位，换掉切换期间留在原处的那份。
      removeAgentMenuGhost()
    }
    // 远端会话刚挂载时输入框里的控件还会陆续加载、改变宽度，触发按钮随之移动；窗口缩放也一样。
    // 菜单展开期间每帧比对一次几何位置，有变化才重新定位，菜单关闭后停止。
    let lastKey = ''
    let frame = 0
    const check = (): void => {
      const menuElement = menuRef.current
      if (menuElement !== null) {
        const rootRect = root.getBoundingClientRect()
        const bounds = readBounds()
        const key = [rootRect.left, rootRect.top, rootRect.bottom, menuElement.offsetWidth, bounds.left, bounds.right, bounds.top, bounds.bottom]
          .map((value) => Math.round(value)).join(',')
        if (key !== lastKey) {
          lastKey = key
          updateMenuPosition(rootRect, bounds)
        }
      }
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(check)
    }
    check()
    return () => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame) }
  }, [open, locked, agents, viewCatalog, listRoles, pickerQuery, unsupportedOpen])
  // 打开下拉时顺带刷新一次 Peerhost 候选，避免列表里残留刚被移除或下线的主机。
  const hasCrossHost = crossHost !== null
  // 列表里的 Agent：单机界面沿用会话目录；多主机时优先用会话刚读到的目录，否则用按主机预读的缓存。
  const listAgents: readonly CodingNsCliAdapterDescriptor[] | null = !hasCrossHost
    ? agents
    : viewHostId === agentHostId && agentsFor === sessionId ? agents : viewCatalog.agents
  const agentsLoading = hasCrossHost && listAgents === null && !catalogFailed
  // 横滑到另一台主机、新会话还没建好。目标主机的列表已经预读好，照常显示并可以点选，
  // 选中项等新会话建好后写进去；只有目标主机的列表还没读到时才用转圈遮罩盖住。
  const switching = crossHost?.busy === true || viewHostId !== agentHostId
  const listBusy = agentsLoading
  // 切换主机跳到远端会话时 DSH 会先卸载输入框右侧的槽位；卸载时菜单还开着、且有会话等着重新展开，
  // 就把菜单留在原处，等新会话的菜单就位后再换掉。卸载时组件不会再渲染，用 ref 读最后一次的状态。
  const menuOpenRef = useRef(false)
  menuOpenRef.current = open && !locked
  useLayoutEffect(() => () => {
    const menu = menuRef.current
    if (!menuOpenRef.current || menu === null || pendingAgentMenuReopenSessionId() === undefined) return
    leaveAgentMenuGhost(menu)
  }, [])
  const commitHost = (hostId: CrossHostAgentHostChoice['hostId']): void => {
    if (crossHost === null || hostId === viewHostId || crossHost.busy) return
    const menuRect = menuRef.current?.getBoundingClientRect()
    if (frozenMenuSize === null && menuRect !== undefined && menuRect.width > 0 && menuRect.height > 0) {
      const size = { width: Math.round(menuRect.width), height: Math.round(menuRect.height) }
      setFrozenMenuSize(size)
      lastAgentMenuGeometry = { ...lastAgentMenuGeometry, size }
    }
    setViewHostId(hostId)
    if (hostId === agentHostId) return
    beginHostSwitch()
    const finish = (createdSessionId: string | undefined): void => {
      if (finishHostSwitch(hostId, createdSessionId)) setOpen(true)
    }
    void crossHost.select(hostId).then(finish, () => finish(undefined))
  }
  useEffect(() => {
    if (!open || !hasCrossHost) return
    try { void Promise.resolve(requestPeerHostAggregateRefresh()).catch(() => undefined) } catch { /* 刷新失败不影响菜单 */ }
  }, [open, hasCrossHost])

  const matchedAgent = agents.find((agent) => agent.id === selection.adapterId)
  const fallbackVisual = matchedAgent === undefined && selection.adapterId !== 'dsh'
    ? providerVisual(selection.adapterId, t)
    : undefined
  const current = matchedAgent ?? (fallbackVisual === undefined
    ? agents[0]!
    : { id: selection.adapterId, name: fallbackVisual.displayName })
  const cachedRoleSnapshot = sessionId !== undefined && !selections.has(sessionId)
    ? sessionRoleSnapshot(sessionId)
    : undefined
  const roleComposer = resolveRoleComposerState({
    ...(showSessionRole
      ? {
          selectionRoleSlug: selection.roleSlug,
          selectionRoleSnapshot: selection.roleSnapshot,
          cachedRoleSnapshot,
        }
      : {}),
    roles,
    session: roleSessionState,
  })
  const activeRoleSnapshot = roleComposer.roleSnapshot

  // 切换主机期间点选的项属于正在新建的会话，先记下来，会话建好后再写入。
  const commitSelection = (next: SelectionState): void => {
    if (switching) rememberHostPick(viewHostId, props.rpc, next)
    else void update(next)
    closeMenu()
  }
  const choose = (agent: CodingNsCliAdapterDescriptor): void => {
    if (locked || agentsLoading || !agent.installed || !agent.enabled || sessionId === undefined) return
    commitSelection({ adapterId: agent.id, roleSlug: '' })
  }
  const chooseRole = (role: AgentRole): void => {
    if (viewHostId === 'local' && !localRolesEnabled) return
    const adapter = (listAgents ?? agents).find((item) => item.id === role.adapterId)
    if (locked || agentsLoading || sessionId === undefined || (adapter !== undefined && (!adapter.installed || !adapter.enabled))) return
    commitSelection({
      adapterId: role.adapterId,
      ...(role.providerId ? { providerId: role.providerId } : {}),
      ...(role.modelId ? { modelId: role.modelId } : {}),
      ...(role.effortId ? { effortId: role.effortId } : {}),
      ...(role.serviceTierId ? { serviceTierId: role.serviceTierId } : {}),
      roleSlug: role.slug,
      roleSnapshot: createRoleSnapshot(role),
    })
  }

  const normalizedQuery = pickerQuery.trim().toLowerCase()
  // 切到工作区以外的主机一定是跨 Host 会话（工作区所在主机不能从跨 Host 会话切回）。
  // 正在看的主机就是工作区所在主机时是普通会话，不受跨 Host 适配器限制。
  const crossHostBound = crossHost !== null && viewHostId === crossHost.workspaceHostId
    ? false
    : viewHostId !== agentHostId || (sessionId !== undefined && getCrossHostBinding(sessionId) !== undefined)
  const shownAgents = listAgents ?? []
  const selectableAgents = selectableAgentsForSession(shownAgents, crossHostBound)
  // 目录还在加载时不显示上一台主机的角色；跨 Host 会话同样隐藏绑定了不支持跨 Host 的 Agent 的角色。
  const selectableRoles = agentsLoading ? [] : selectableRolesForSession(listRoles, crossHostBound)
  // 跨 Host 会话里不支持跨 Host 的 Agent（及绑定它们的角色）单独收进底部的折叠组。
  const unsupportedAgents = agentsLoading ? [] : crossHostUnsupportedItems(shownAgents, crossHostBound, (agent) => agent.id)
  const unsupportedRoles = agentsLoading ? [] : crossHostUnsupportedItems(listRoles, crossHostBound, (role) => role.adapterId)
  const matchesRole = (role: AgentRole): boolean => normalizedQuery === ''
    || role.name.toLowerCase().includes(normalizedQuery)
    || role.slug.toLowerCase().includes(normalizedQuery)
    || role.description.toLowerCase().includes(normalizedQuery)
    || role.adapterId.toLowerCase().includes(normalizedQuery)
  const matchesAgent = (agent: CodingNsCliAdapterDescriptor): boolean => normalizedQuery === ''
    || agent.name.toLowerCase().includes(normalizedQuery)
    || agent.id.toLowerCase().includes(normalizedQuery)
  const visibleRoles = selectableRoles.filter(matchesRole)
  const visibleAgents = selectableAgents.filter(matchesAgent)
  const visibleUnsupportedRoles = unsupportedRoles.filter(matchesRole)
  const visibleUnsupportedAgents = unsupportedAgents.filter(matchesAgent)
  const unsupportedCount = visibleUnsupportedRoles.length + visibleUnsupportedAgents.length
  // 搜索时直接展开，搜到的不支持项不会藏在折叠组里。
  const unsupportedExpanded = unsupportedOpen || normalizedQuery !== ''
  const showSearch = listRoles.length + shownAgents.length > 8

  // 折叠组里的行只用来告知“有这个选项但当前会话用不了”，一律不可选。
  const renderRole = (role: AgentRole, unsupported: boolean): ReactElement => {
    // 正在切到另一台主机时，旧会话的选中状态不属于这份列表。
    const selected = !switching && selection.roleSlug === role.slug
    const boundAdapter = shownAgents.find((item) => item.id === role.adapterId)
    const available = !unsupported && (boundAdapter === undefined ? role.adapterId === 'dsh' : (boundAdapter.installed && boundAdapter.enabled))
    return createElement('button', {
      key: `${unsupported ? 'unsupported-' : ''}role:${role.slug}`,
      type: 'button',
      className: 'codingns4dsh-agent-option',
      role: 'menuitemradio',
      'aria-checked': selected,
      'data-selected': String(selected),
      disabled: !available,
      onClick: () => chooseRole(role),
      style: { ...agentOptionStyle, cursor: available ? 'pointer' : 'not-allowed', opacity: available ? 1 : 0.45 },
    },
      createElement('span', { 'aria-hidden': true, style: agentCheckStyle }, selected ? '✓' : ''),
      roleAvatarSource(role.avatar, listRemote) === undefined
        ? createElement(ProviderIconFallback, { name: role.name, size: 22 })
        : createElement('img', {
            src: roleAvatarSource(role.avatar, listRemote),
            alt: '',
            'aria-hidden': true,
            style: { ...agentOptionIconStyle, objectFit: 'cover', borderRadius: 6 },
          }),
      createElement('span', { style: { display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto' } },
        createElement('span', { style: agentOptionLabelStyle }, role.name),
        createElement('span', { style: { fontSize: uiFontSize(11), color: dshThemeColor.labelTertiary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          boundAdapter?.name ?? role.adapterId),
      ),
    )
  }
  const renderAgent = (agent: CodingNsCliAdapterDescriptor, unsupported: boolean): ReactElement => {
    const selected = !switching && (!showSessionRole || selection.roleSlug === undefined) && agent.id === selection.adapterId
    const available = !unsupported && agent.installed && agent.enabled
    const icon = providerIconUrl(agent.id)
    return createElement('button', { key: `${unsupported ? 'unsupported-' : ''}${agent.id}`, type: 'button', className: 'codingns4dsh-agent-option', role: 'menuitemradio', 'aria-checked': selected, 'data-selected': String(selected), disabled: !available, onClick: () => choose(agent), style: { ...agentOptionStyle, cursor: available ? 'pointer' : 'not-allowed', opacity: available ? 1 : 0.45 } },
      createElement('span', { 'aria-hidden': true, style: agentCheckStyle }, selected ? '✓' : ''),
      icon === undefined
        ? createElement(ProviderIconFallback, { name: agent.name, size: 22 })
        : createElement('img', { src: icon, alt: '', 'aria-hidden': true, style: applyProviderIconShape(agent.id, agentOptionIconStyle) }),
      createElement('span', { style: agentOptionLabelStyle }, agent.name),
      !unsupported && (!agent.installed || agent.detectionState === 'error' || agent.runtimeState === 'installed') && createElement('span', { style: agentStatusStyle }, t(adapterDetectionLabel(agent))),
      !unsupported && agent.installed && !agent.enabled && createElement('span', { style: agentStatusStyle }, t('cli.disabled')),
    )
  }

  const triggerLabel = activeRoleSnapshot?.name ?? current.name
  const currentIcon = activeRoleSnapshot ? roleAvatarSource(activeRoleSnapshot.avatar, sessionRemote) : providerIconUrl(current.id)
  // 只有 Agent 跑在其他 Peerhost 上才显示主机名胶囊；胶囊已经用主机配色标明主机，名称保持正常文字颜色。
  const remoteHost = crossHost?.remote === true ? crossHost : undefined
  const triggerAccessibleName = remoteHost === undefined ? triggerLabel : `${triggerLabel} · ${remoteHost.currentName}`
  const triggerIconStyle = activeRoleSnapshot
    ? { ...agentTriggerIconStyle, objectFit: 'cover' as const, borderRadius: 5 }
    : applyProviderIconShape(current.id, agentTriggerIconStyle)

  return createElement('div', {
    ref: rootRef,
    style: agentRootStyle,
    'data-codingns-agent': selection.adapterId,
    ...(crossHost === null ? {} : { 'data-codingns-agent-host': crossHost.currentHostId }),
    ...(activeRoleSnapshot ? { 'data-codingns-role': activeRoleSnapshot.slug } : {}),
    ...(roleComposer.accentColor !== undefined ? { [ROLE_ACCENT_ATTR]: roleComposer.accentColor } : {}),
    ...(roleComposer.working ? { [ROLE_WORKING_ATTR]: 'true' } : {}),
  },
    createElement('button', { type: 'button', className: 'codingns4dsh-agent-trigger', disabled: locked, onClick: () => { if (open) closeMenu(); else setOpen(true) }, 'aria-label': t('cli.currentAgent', { name: triggerAccessibleName, locked: locked ? t('cli.locked') : '' }), 'aria-haspopup': 'menu', 'aria-expanded': open, ...(remoteHost === undefined ? {} : { 'data-agent-host-remote': 'true' }), style: { ...agentTriggerStyle, cursor: locked ? 'default' : 'pointer', opacity: locked ? 0.7 : 1, ...(remoteHost === undefined ? {} : { [AGENT_HOST_COLOR_VAR]: remoteHost.color }) } },
      remoteHost !== undefined && createElement('span', {
        className: 'codingns4dsh-agent-host-chip',
        'aria-hidden': true,
        style: agentHostChipStyle,
      }, remoteHost.currentName),
      currentIcon === undefined
        ? createElement(ProviderIconFallback, { name: triggerLabel, size: 20 })
        : createElement('img', { src: currentIcon, alt: '', 'aria-hidden': true, style: triggerIconStyle }),
      createElement('span', { className: 'codingns4dsh-agent-label', style: agentTriggerLabelStyle }, triggerLabel),
      createElement(NativeDropdownChevron, { open, locked }),
    ),
    open && !locked && createElement('div', { ref: menuRef, role: 'menu', 'aria-label': t('cli.selectAgent'), style: {
      ...agentMenuStyle,
      ...(menuLeft === null ? {} : { left: menuLeft }),
      ...(menuPlacement === null ? {} : menuPlacement.direction === 'up'
        ? { maxHeight: menuPlacement.maxHeight }
        : { top: 'calc(100% + 8px)', bottom: 'auto', maxHeight: menuPlacement.maxHeight }),
      ...(frozenMenuSize === null ? {} : { width: frozenMenuSize.width, height: frozenMenuSize.height }),
      ...(menuWidthLimit === null ? {} : { minWidth: Math.min(238, menuWidthLimit), maxWidth: Math.min(320, menuWidthLimit) }),
    } },
      // 执行主机决定下面列出哪台主机的角色和 Agent，所以放在最上面并固定在顶部。
      crossHost !== null && createElement(AgentHostCarousel, {
        key: 'agent-host-carousel',
        label: t('peerHost.crossHostAgentHostLabel'),
        choices: crossHost.choices,
        focusedHostId: viewHostId,
        pending: switching,
        interactive: crossHost.canSwitch,
        status: crossHost.errorMessage,
        onCommit: commitHost,
      }),
      // 列表单独滚动；切换主机或读取目录时由遮罩盖住，菜单尺寸不变。
      createElement('div', { key: 'agent-list', style: listBusy ? { ...agentListRegionStyle, minHeight: 96 } : agentListRegionStyle },
      createElement('div', { 'data-codingns-agent-list': 'true', 'aria-busy': listBusy || switching, style: agentListScrollStyle },
      showSearch && createElement('div', { style: { padding: '2px 4px 6px' } },
        createElement('input', {
          type: 'search',
          value: pickerQuery,
          placeholder: t('roles.pickerSearchPlaceholder'),
          onChange: (event: ReactChangeEvent<HTMLInputElement>) => setPickerQuery(event.target.value),
          style: {
            width: '100%',
            boxSizing: 'border-box',
            padding: '5px 8px',
            borderRadius: 6,
            border: `1px solid ${dshThemeColor.border}`,
            background: 'transparent',
            color: 'inherit',
            fontSize: uiFontSize(12),
            outline: 'none',
          },
        }),
      ),
      catalogFailed && createElement('div', { role: 'alert', style: { padding: 8, fontSize: uiFontSize(13) } },
        createElement('div', null, t('cli.catalogLoadFailed')),
        createElement('button', {
          type: 'button', role: 'menuitem', style: { ...agentOptionStyle, minHeight: 30 },
          onClick: () => { setCatalogFailed(false); setCatalogRetry((value) => value + 1) },
        }, t('cli.retryCatalog')),
      ),
      // 远端主机的角色读不到时说明原因，不要看起来像这台主机没有角色。
      listRemote && viewCatalog.rolesUnavailable && !agentsLoading && listRoles.length === 0 && createElement('div', {
        role: 'note',
        'data-codingns-roles-unavailable': 'true',
        style: agentRolesUnavailableStyle,
      }, t('peerHost.crossHostRolesUnavailable')),
      visibleRoles.length > 0 && createElement('div', { style: pickerSectionHeadingStyle }, t('roles.pickerGroupRoles')),
      ...visibleRoles.map((role) => renderRole(role, false)),
      visibleRoles.length > 0 && visibleAgents.length > 0 && createElement('div', { style: pickerSectionHeadingStyle }, t('roles.pickerGroupAgents')),
      ...(agentsLoading ? [] : visibleAgents).map((agent) => renderAgent(agent, false)),
      unsupportedCount > 0 && createElement('button', {
        key: 'unsupported-toggle',
        type: 'button',
        role: 'menuitem',
        className: 'codingns4dsh-agent-option',
        'aria-expanded': unsupportedExpanded,
        'data-codingns-unsupported-toggle': 'true',
        disabled: normalizedQuery !== '',
        onClick: () => setUnsupportedOpen((value) => !value),
        style: { ...agentUnsupportedToggleStyle, cursor: normalizedQuery === '' ? 'pointer' : 'default' },
      },
        createElement('span', { style: agentOptionLabelStyle }, t('peerHost.crossHostUnsupportedGroup', { count: unsupportedCount })),
        createElement(NativeDropdownChevron, { open: unsupportedExpanded }),
      ),
      ...(unsupportedExpanded ? visibleUnsupportedRoles.map((role) => renderRole(role, true)) : []),
      ...(unsupportedExpanded ? visibleUnsupportedAgents.map((agent) => renderAgent(agent, true)) : []),
      !agentsLoading && visibleRoles.length === 0 && visibleAgents.length === 0 && unsupportedCount === 0 && createElement('div', {
        style: { padding: '8px 10px', fontSize: uiFontSize(12), color: dshThemeColor.labelSecondary },
      }, t('roles.pickerNoResults')),
      ),
      listBusy && createElement('div', {
        role: 'status',
        'aria-label': switching ? t('peerHost.crossHostSwitching') : t('peerHost.crossHostAgentsLoading'),
        'data-codingns-agent-list-loading': 'true',
        style: agentListOverlayStyle,
      },
        createElement('span', { className: 'codingns4dsh-cli-spinner', 'aria-hidden': true, style: agentListSpinnerStyle }),
      ),
      ),
    ),
  )
}

/** 最近一次算好的 Agent 下拉位置；切换主机后输入框重新挂载时用它作为初始位置。 */
let lastAgentMenuGeometry: {
  readonly left: number | null
  readonly placement: AgentMenuPlacement | null
  readonly size: AgentMenuSize | null
  /** 菜单左边在屏幕上的位置；重新挂载后沿用，菜单不会左右跳。 */
  readonly screenLeft: number | null
} = { left: null, placement: null, size: null, screenLeft: null }

interface AgentMenuSize {
  readonly width: number
  readonly height: number
}

/** 横滑停下后离中线最近的主机。只在可选主机里挑，离线或需要升级的主机不会成为选中项。 */
export function nearestCenteredHost(
  items: readonly { readonly hostId: string; readonly center: number }[],
  viewportCenter: number,
): string | undefined {
  let best: { readonly hostId: string; readonly distance: number } | undefined
  for (const item of items) {
    const distance = Math.abs(item.center - viewportCenter)
    if (best === undefined || distance < best.distance) best = { hostId: item.hostId, distance }
  }
  return best?.hostId
}

/**
 * Agent 下拉顶部的执行主机横滑栏。
 *
 * 所有主机横向平铺，左右滑动后停在中间的那台就是选中的执行主机；点某台主机会把它滑到中间。
 * 离线、需要升级或工作区所在的主机显示为灰色，不能停在中间。滑动停下约 160ms 后才真正切换，
 * 连续滑过的主机不会逐个新建会话。没有其他 Peerhost 时不会使用这个组件。
 */
function AgentHostCarousel(props: {
  readonly label: string
  readonly choices: readonly CrossHostAgentHostChoice[]
  readonly focusedHostId: CrossHostAgentHostChoice['hostId']
  /** 正在为选中的主机新建会话；选中项的圆点换成同样大小的转圈，不改变布局。 */
  readonly pending: boolean
  readonly interactive: boolean
  readonly status: string | null
  readonly onCommit: (hostId: CrossHostAgentHostChoice['hostId']) => void
}): ReactElement {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const latest = useRef(props)
  latest.current = props
  const centeredOnce = useRef(false)
  const [centeredId, setCenteredId] = useState(props.focusedHostId)
  const selectable = (choice: CrossHostAgentHostChoice): boolean => choice.current || !choice.disabled
  const choiceKey = props.choices.map((choice) => `${choice.hostId}:${String(selectable(choice))}`).join('|')

  const itemElements = (): HTMLElement[] => Array.from(scrollerRef.current?.querySelectorAll<HTMLElement>('[data-cross-host-option]') ?? [])
  const scrollToHost = (hostId: string, smooth: boolean): void => {
    const scroller = scrollerRef.current
    const item = itemElements().find((element) => element.dataset.crossHostOption === hostId)
    if (scroller === null || item === undefined) return
    const left = item.offsetLeft + item.offsetWidth / 2 - scroller.clientWidth / 2
    if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ left, behavior: smooth ? 'smooth' : 'auto' })
    else scroller.scrollLeft = left
  }
  const centeredSelectable = (): string | undefined => {
    const scroller = scrollerRef.current
    if (scroller === null) return undefined
    const items = itemElements()
      .filter((element) => element.dataset.crossHostSelectable === 'true')
      .map((element) => ({ hostId: element.dataset.crossHostOption ?? '', center: element.offsetLeft + element.offsetWidth / 2 }))
    return nearestCenteredHost(items, scroller.scrollLeft + scroller.clientWidth / 2)
  }

  // 打开时直接把当前主机放到中间（不做动画）；之后切换失败退回或新会话就绪时平滑滑过去。
  useLayoutEffect(() => {
    setCenteredId(props.focusedHostId)
    scrollToHost(props.focusedHostId, centeredOnce.current)
    centeredOnce.current = true
  }, [props.focusedHostId, choiceKey])
  useEffect(() => () => clearTimeout(settleTimer.current), [])
  // 菜单宽度在打开后还会按屏幕调整；宽度变了就把选中的主机重新放回中间。
  useEffect(() => {
    const scroller = scrollerRef.current
    if (scroller === null || typeof ResizeObserver === 'undefined') return
    const frame = createLayoutFrame(scroller.ownerDocument.defaultView, () => scrollToHost(latest.current.focusedHostId, false))
    const observer = new ResizeObserver(frame.schedule)
    observer.observe(scroller)
    return () => {
      observer.disconnect()
      frame.dispose()
    }
  }, [])

  const commit = (hostId: string): void => {
    if (hostId !== latest.current.focusedHostId) latest.current.onCommit(hostId)
  }
  const onScroll = (): void => {
    const hostId = centeredSelectable()
    if (hostId !== undefined) setCenteredId(hostId)
    clearTimeout(settleTimer.current)
    settleTimer.current = setTimeout(() => {
      const settled = centeredSelectable()
      if (settled !== undefined && latest.current.interactive) commit(settled)
    }, 160)
  }
  const step = (direction: 1 | -1): void => {
    const options = props.choices.filter(selectable)
    const index = options.findIndex((choice) => choice.hostId === props.focusedHostId)
    const next = options[index + direction]
    if (next === undefined) return
    scrollToHost(next.hostId, true)
    commit(next.hostId)
  }

  return createElement('div', { className: 'codingns4dsh-agent-host-bar', 'data-codingns-cross-host-carousel': props.focusedHostId, style: agentHostBarStyle },
    createElement('div', {
      ref: scrollerRef,
      className: 'codingns4dsh-agent-host-carousel',
      role: 'radiogroup',
      'aria-label': props.label,
      'aria-disabled': !props.interactive,
      tabIndex: props.interactive ? 0 : -1,
      onScroll,
      onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (!props.interactive) return
        if (event.key === 'ArrowRight') { event.preventDefault(); step(1) }
        if (event.key === 'ArrowLeft') { event.preventDefault(); step(-1) }
      },
      style: { ...agentHostCarouselStyle, pointerEvents: props.interactive ? 'auto' : 'none' },
    },
      createElement('span', { 'aria-hidden': true, style: agentHostCarouselSpacerStyle }),
      ...props.choices.map((choice) => {
        const canSelect = selectable(choice)
        const centered = choice.hostId === centeredId
        return createElement('button', {
          key: choice.hostId,
          type: 'button',
          className: 'codingns4dsh-agent-host-item',
          role: 'radio',
          'aria-checked': choice.hostId === props.focusedHostId,
          'aria-disabled': !canSelect,
          'data-cross-host-option': choice.hostId,
          'data-cross-host-selectable': String(canSelect),
          tabIndex: -1,
          title: choice.hint,
          onClick: () => {
            if (!canSelect || !props.interactive) return
            scrollToHost(choice.hostId, true)
            commit(choice.hostId)
          },
          style: {
            ...agentHostItemStyle,
            scrollSnapAlign: canSelect ? 'center' : 'none',
            cursor: canSelect ? 'pointer' : 'not-allowed',
            opacity: canSelect ? 1 : 0.45,
            color: centered ? choice.color : dshThemeColor.labelTertiary,
            fontWeight: centered ? 600 : 400,
            background: centered ? `color-mix(in srgb, ${choice.color} 10%, transparent)` : 'transparent',
          },
        },
          props.pending && choice.hostId === props.focusedHostId
            ? createElement('span', { className: 'codingns4dsh-cli-spinner', 'aria-hidden': true, 'data-codingns-cross-host-pending': 'true', style: { ...agentHostDotStyle, boxSizing: 'border-box', border: `1.5px solid ${choice.color}`, borderRightColor: 'transparent' } })
            : createElement('span', { 'aria-hidden': true, style: { ...agentHostDotStyle, backgroundColor: choice.color } }),
          createElement('span', { style: agentHostItemNameStyle }, choice.name),
          !canSelect && choice.hint !== undefined && createElement('span', { style: agentHostItemHintStyle }, choice.hint),
        )
      }),
      createElement('span', { 'aria-hidden': true, style: agentHostCarouselSpacerStyle }),
    ),
    props.status !== null && createElement('div', { role: 'status', style: agentHostErrorStyle }, props.status),
  )
}

/**
 * 模型菜单里的「翻译对话」开关行。
 *
 * 外部 Agent 与 DSH 原生会话共用同一份样式与交互：外部会话的开关只在会话级
 * 生效，原生会话的开关写回适配器偏好；两者都复用模型菜单的行样式。
 */
function TranslationToggleRow(props: {
  readonly checked: boolean
  readonly label: string
  readonly toggleLabel: string
  readonly onChange: (next: boolean) => void
  readonly settingsLabel: string
  readonly onSettings: () => void
}): ReactElement {
  return createElement('div', { className: 'codingns4dsh-translation-toggle', style: serviceTierRowStyle },
    createElement('span', { style: { ...serviceTierLabelStyle, flex: '1 1 auto', whiteSpace: 'normal' } }, props.label),
    createElement('button', {
      type: 'button',
      'aria-label': props.settingsLabel,
      title: props.settingsLabel,
      'aria-haspopup': 'dialog',
      onClick: props.onSettings,
      style: { ...settingsIconButtonStyle, flexBasis: 24, width: 24, height: 28 },
    }, createElement(resolveControlIcon('settings'), { size: 16 })),
    createElement(Switch, {
      checked: props.checked,
      onChange: props.onChange,
      label: props.toggleLabel,
    }),
  )
}

function ProviderIconFallback(props: { readonly name: string; readonly size: number }): ReactElement {
  return createElement('span', { 'aria-hidden': true, style: { ...agentFallbackIconStyle, width: props.size, height: props.size, flexBasis: props.size } },
    props.name.trim().charAt(0).toUpperCase() || '?',
  )
}

/** Gemini 与 Grok 的原图带方形底色，只在展示时裁成圆形。 */
function applyProviderIconShape<Style extends object>(adapterId: string, style: Style): Style {
  return CIRCULAR_PROVIDER_ICON_IDS.has(adapterId) ? { ...style, borderRadius: '50%' } : style
}

/** 与 DSH 原生工具一致的下拉箭头；会话开始后改为锁形状态提示。 */
function NativeDropdownChevron({ open, locked = false }: { readonly open: boolean; readonly locked?: boolean }): ReactElement {
  return createElement('svg', {
    width: 14,
    height: 14,
    viewBox: '0 0 14 14',
    fill: 'none',
    xmlns: 'http://www.w3.org/2000/svg',
    'aria-hidden': true,
    style: { ...nativeDropdownChevronStyle, transform: !locked && open ? 'rotate(180deg)' : undefined },
  }, createElement('path', {
    d: locked
      ? 'M10.5 6V4.75a3.5 3.5 0 0 0-7 0V6H3a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-.5ZM5 4.75a2 2 0 0 1 4 0V6H5V4.75ZM7 8a.9.9 0 0 0-.5 1.648V11h1V9.648A.9.9 0 0 0 7 8Z'
      : 'M11.8486 5.5L11.4238 5.92383L8.69727 8.65137C8.44157 8.90706 8.21562 9.13382 8.01172 9.29785C7.79912 9.46883 7.55595 9.61756 7.25 9.66602C7.08435 9.69222 6.91565 9.69222 6.75 9.66602C6.44405 9.61756 6.20088 9.46883 5.98828 9.29785C5.78438 9.13382 5.55843 8.90706 5.30273 8.65137L2.57617 5.92383L2.15137 5.5L3 4.65137L3.42383 5.07617L6.15137 7.80273C6.42595 8.07732 6.59876 8.24849 6.74023 8.3623C6.87291 8.46904 6.92272 8.47813 6.9375 8.48047C6.97895 8.48703 7.02105 8.48703 7.0625 8.48047C7.07728 8.47813 7.12709 8.46904 7.25977 8.3623C7.40124 8.24849 7.57405 8.07732 7.84863 7.80273L10.5762 5.07617L11 4.65137L11.8486 5.5Z',
    fill: 'currentColor',
  }))
}

const agentRootStyle = { position: 'relative' as const, minWidth: 0, flex: '0 0 auto', display: 'inline-flex' }
const agentTriggerStyle = { height: 30, minWidth: 0, color: dshThemeColor.labelPrimary, border: 0, borderRadius: 8, padding: '0 6px', background: 'transparent', display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: uiFontSize(14), lineHeight: '20px', whiteSpace: 'nowrap' as const }
const agentTriggerIconStyle = { width: 20, height: 20, flex: '0 0 20px', objectFit: 'contain' as const }
const agentTriggerLabelStyle = { flex: '0 0 auto', whiteSpace: 'nowrap' as const }
/** 一体胶囊的底色来源：按钮上写入当前 Peerhost 的配色（与侧栏工作区 Host 标签同色）。 */
const AGENT_HOST_COLOR_VAR = '--codingns4dsh-agent-host-color'
/**
 * 一体胶囊左半边的主机名。底色由按钮本身提供，这里只负责文字与截断；
 * 显隐由注入样式表的容器查询控制，这里不写 display。
 * 移动端工具栏很挤，主机名超过 72px 就截断，避免把模型和发送按钮挤出去。
 */
const agentHostChipStyle: CSSProperties = { flex: '0 1 auto', minWidth: 0, maxWidth: 72, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: uiFontSize(12), fontWeight: 500, lineHeight: '16px', pointerEvents: 'none' }
const nativeDropdownChevronStyle = { display: 'block', flex: '0 0 14px', color: dshThemeColor.labelCaption, transformOrigin: 'center' }
// 菜单本身不滚动：顶部主机栏固定，下面的列表区域单独滚动，切换主机时遮罩只盖住列表。
const agentMenuStyle = { ...dshPopupSurfaceStyle, position: 'absolute' as const, zIndex: 1100, bottom: 'calc(100% + 8px)', left: 0, boxSizing: 'border-box' as const, display: 'flex', flexDirection: 'column' as const, minWidth: 238, maxWidth: 'min(320px, calc(100vw - 32px))', maxHeight: 'min(400px, calc(100vh - 96px))', overflow: 'hidden' as const, padding: 5, border: 0, borderRadius: 8 }
const agentOptionStyle = { width: '100%', minHeight: 40, color: 'inherit', border: 0, borderRadius: 6, padding: '5px 8px 5px 4px', background: 'transparent', display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left' as const, fontSize: uiFontSize(14), lineHeight: '20px' }
const agentCheckStyle = { width: 18, flex: '0 0 18px', textAlign: 'center' as const, fontSize: uiFontSize(16), lineHeight: 1 }
const agentOptionIconStyle = { width: 22, height: 22, flex: '0 0 22px', objectFit: 'contain' as const }
const pickerSectionHeadingStyle = { padding: '6px 10px 3px', fontSize: uiFontSize(11), fontWeight: 600, color: dshThemeColor.labelTertiary, letterSpacing: '0.02em' }
// 顶部主机栏不随列表滚动；负外边距抵消菜单 5px 内边距，分隔线贯穿整个菜单。
const agentHostBarStyle: CSSProperties = { flex: '0 0 auto', margin: '-5px -5px 4px', padding: '5px 5px 4px', borderBottom: `1px solid ${dshThemeColor.border}` }
// 列表区域占满主机栏以下的空间；目录还没读到时也留出转圈的位置。
const agentListRegionStyle: CSSProperties = { position: 'relative', flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' }
const agentListScrollStyle: CSSProperties = { flex: '1 1 auto', minHeight: 0, overflowX: 'hidden', overflowY: 'auto', overscrollBehaviorY: 'contain' }
const agentListOverlayStyle: CSSProperties = { position: 'absolute', inset: 0, zIndex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6, background: `color-mix(in srgb, ${dshThemeColor.menuBackground} 78%, transparent)`, color: dshThemeColor.labelSecondary }
const agentListSpinnerStyle: CSSProperties = { display: 'block', width: 20, height: 20, boxSizing: 'border-box', border: '2px solid currentColor', borderRightColor: 'transparent', borderRadius: '50%' }
const agentUnsupportedToggleStyle: CSSProperties = { ...pickerSectionHeadingStyle, width: '100%', boxSizing: 'border-box', marginTop: 4, padding: '8px 10px 4px', border: 0, borderTop: `1px solid ${dshThemeColor.border}`, borderRadius: 0, background: 'transparent', display: 'flex', alignItems: 'center', gap: 6, textAlign: 'left', fontFamily: 'inherit' }
// 两端各留半屏空白，第一台和最后一台主机也能滑到正中；两侧渐隐提示还能继续滑动。
// width 0 + minWidth 100%：横滑栏只占菜单已有的宽度，不会因为主机多把菜单撑宽。
const agentHostCarouselStyle: CSSProperties = { position: 'relative', width: 0, minWidth: '100%', boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto', overflowY: 'hidden', scrollSnapType: 'x mandatory', overscrollBehaviorX: 'contain', padding: '4px 0', outline: 'none', maskImage: 'linear-gradient(to right, transparent, #000 18%, #000 82%, transparent)', WebkitMaskImage: 'linear-gradient(to right, transparent, #000 18%, #000 82%, transparent)' }
const agentHostCarouselSpacerStyle: CSSProperties = { flex: '0 0 50%' }
const agentHostItemStyle: CSSProperties = { flex: '0 0 auto', maxWidth: 180, minHeight: 30, border: 0, borderRadius: 8, padding: '4px 12px', display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: 'inherit', fontSize: uiFontSize(13), whiteSpace: 'nowrap', transition: 'color 120ms ease, background-color 120ms ease' }
const agentHostItemNameStyle: CSSProperties = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }
const agentHostItemHintStyle: CSSProperties = { flex: '0 0 auto', fontSize: uiFontSize(11), fontWeight: 400, color: dshThemeColor.labelTertiary }
const agentHostDotStyle = { width: 7, height: 7, flex: '0 0 7px', borderRadius: '50%' }
// 宽度由列表决定，提示文字换行而不是把菜单撑宽。
const agentRolesUnavailableStyle: CSSProperties = { width: 0, minWidth: '100%', boxSizing: 'border-box', padding: '6px 10px 4px', fontSize: uiFontSize(12), lineHeight: '17px', color: dshThemeColor.labelTertiary }
const agentHostErrorStyle = { padding: '0 10px 4px', fontSize: uiFontSize(11), color: dshThemeColor.labelSecondary, textAlign: 'center' as const }
const agentOptionLabelStyle = { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }
const agentStatusStyle = { flex: '0 0 auto', color: dshThemeColor.labelTertiary, fontSize: uiFontSize(12), whiteSpace: 'nowrap' as const }
const agentFallbackIconStyle = { flexGrow: 0, flexShrink: 0, borderRadius: 5, color: '#fff', background: dshThemeColor.labelTertiary, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: uiFontSize(11), fontWeight: 600, lineHeight: 1 }

type ModelPane = 'root' | 'model' | 'effort' | keyof AntigravityOrchestratorSelection

interface ModelCatalogState {
  readonly sessionId: string | undefined
  readonly adapterId: string
  readonly value: CodingNsCliModelCatalog
  readonly failed?: boolean
}

export function modelMenuLeftOffset(
  rootLeft: number,
  rootRight: number,
  menuWidth: number,
  viewportLeft: number,
  viewportWidth: number,
): number {
  const minLeft = viewportLeft + 12
  const maxLeft = Math.max(minLeft, viewportLeft + viewportWidth - menuWidth - 12)
  const menuLeft = Math.min(maxLeft, Math.max(minLeft, rootRight - menuWidth))
  return menuLeft - rootLeft
}

/** 跨 Host 会话里不支持跨 Host 的 Agent 直接不列出，避免长状态说明把菜单撑宽。 */
export function selectableAgentsForSession<T extends { readonly id: string }>(agents: readonly T[], crossHostBound: boolean): readonly T[] {
  return crossHostBound ? agents.filter((agent) => supportsCrossHostAdapter(agent.id)) : agents
}

/** 跨 Host 会话里不支持跨 Host 的项，放进下拉底部的折叠组；普通会话没有这类项。 */
export function crossHostUnsupportedItems<T>(items: readonly T[], crossHostBound: boolean, adapterIdOf: (item: T) => string): readonly T[] {
  return crossHostBound ? items.filter((item) => !supportsCrossHostAdapter(adapterIdOf(item))) : []
}

/** 角色跟随它绑定的 Agent：跨 Host 会话里绑定了不支持跨 Host 的 Agent 的角色同样不列出。 */
export function selectableRolesForSession<T extends { readonly adapterId: string }>(roles: readonly T[], crossHostBound: boolean): readonly T[] {
  return crossHostBound ? roles.filter((role) => supportsCrossHostAdapter(role.adapterId)) : roles
}

/**
 * 角色头像地址。内置头像是内嵌图片，任何主机都能显示；自定义头像文件只在角色所在主机上，
 * 本机地址读不到 Peerhost 的文件，这时返回 undefined，由调用方改用名称首字。
 */
export function roleAvatarSource(avatar: RoleAvatar, remote: boolean): string | undefined {
  return remote && !isBuiltinRoleAvatar(avatar) ? undefined : roleAvatarUrl(avatar)
}

export interface AgentMenuPlacement {
  readonly direction: 'up' | 'down'
  readonly maxHeight: number
}

/**
 * Agent 下拉默认向上展开，高度不超过按钮上方的可见空间（留 8px 间距和 8px 边距，最高 400px）。
 * 上方放不下 200px 且下方更宽裕时改为向下展开，避免顶部的执行主机栏被页面顶栏裁掉。
 */
export function agentMenuPlacement(rootTop: number, rootBottom: number, boundsTop: number, boundsBottom: number): AgentMenuPlacement {
  const above = Math.floor(rootTop - boundsTop - 16)
  const below = Math.floor(boundsBottom - rootBottom - 16)
  if (above < 200 && below > above) return { direction: 'down', maxHeight: Math.max(120, Math.min(400, below)) }
  return { direction: 'up', maxHeight: Math.max(120, Math.min(400, above)) }
}

/** 元素实际能显示的纵向范围：视口与所有会裁剪内容的祖先容器取交集。 */
/** 会裁掉超出内容的外层容器（overflow 不是 visible，或设置了 paint 裁剪）。 */
function clippingAncestors(element: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = []
  for (let node = element.parentElement; node !== null && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const style = window.getComputedStyle(node)
    const contain = style.contain ?? ''
    const clipsPaint = contain === 'strict' || contain === 'content' || contain.split(' ').includes('paint')
    if (style.overflowY !== 'visible' || style.overflowX !== 'visible' || clipsPaint) result.push(node)
  }
  return result
}

export interface AgentMenuBounds {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

/**
 * Agent 下拉能用的屏幕区域：窗口与所有会裁剪内容的外层容器求交。横向再收进输入框卡片的左右范围
 * （允许和卡片边缘对齐）：输入框一定在屏幕上能看到，菜单跟着它走就不会伸到页面卡片或侧栏底下。
 */
export function agentMenuVisibleBounds(
  viewport: AgentMenuBounds,
  clipRects: readonly AgentMenuBounds[],
  cardRect?: AgentMenuBounds,
): AgentMenuBounds {
  let { left, right, top, bottom } = viewport
  for (const rect of clipRects) {
    left = Math.max(left, rect.left)
    right = Math.min(right, rect.right)
    top = Math.max(top, rect.top)
    bottom = Math.min(bottom, rect.bottom)
  }
  if (cardRect !== undefined && cardRect.right > cardRect.left) {
    left = Math.max(left, cardRect.left - AGENT_MENU_EDGE_GAP)
    right = Math.min(right, cardRect.right + AGENT_MENU_EDGE_GAP)
  }
  return { left, right: Math.max(left, right), top, bottom: Math.max(top, bottom) }
}

/** 菜单离可见区域左右边缘至少留出的距离。 */
const AGENT_MENU_EDGE_GAP = 12

/**
 * Agent 下拉的横向偏移（相对触发按钮左边）。默认左对齐触发按钮；`preferredLeft` 是希望菜单停在的
 * 屏幕位置（展开期间保持不动用）。按钮靠右（如移动端）或外层容器较窄时，把菜单推回可见区域内。
 */
export function agentMenuLeftOffset(
  rootLeft: number,
  menuWidth: number,
  viewportLeft: number,
  viewportWidth: number,
  preferredLeft: number = rootLeft,
): number {
  const minLeft = viewportLeft + AGENT_MENU_EDGE_GAP
  const maxLeft = Math.max(minLeft, viewportLeft + viewportWidth - menuWidth - AGENT_MENU_EDGE_GAP)
  return Math.min(maxLeft, Math.max(minLeft, preferredLeft)) - rootLeft
}

/** 切换主机期间留在原处的菜单（见 `leaveAgentMenuGhost`）。 */
let agentMenuGhost: { readonly dispose: () => void } | undefined
/** 留在原处的菜单最多停留多久；与「重新展开 Agent 下拉」标记的有效期一致。 */
const AGENT_MENU_GHOST_TTL_MS = 10_000

export function removeAgentMenuGhost(): void {
  const ghost = agentMenuGhost
  agentMenuGhost = undefined
  ghost?.dispose()
}

/**
 * 切换到 Peerhost 后要打开远端会话，DSH 在会话输入状态就绪前不渲染输入框右侧的槽位，
 * Agent 下拉会被卸载一段时间再重新挂载。卸载时把菜单原样复制一份留在屏幕原位置（带转圈遮罩），
 * 新会话的菜单展开并就位后再移除，看上去就是同一个菜单一直在加载。
 * 复制品只用于显示：不响应点击，点页面任意位置或超时都会移除并取消重新展开。
 */
export function leaveAgentMenuGhost(menu: HTMLElement): void {
  removeAgentMenuGhost()
  if (typeof document === 'undefined' || !menu.isConnected) return
  const rect = menu.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  const ghost = menu.cloneNode(true) as HTMLElement
  ghost.removeAttribute('role')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.setAttribute('data-codingns-agent-menu-ghost', 'true')
  Object.assign(ghost.style, {
    position: 'fixed',
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    right: 'auto',
    bottom: 'auto',
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    minWidth: '0',
    maxWidth: 'none',
    maxHeight: 'none',
    margin: '0',
    pointerEvents: 'none',
  })
  document.body.appendChild(ghost)
  // 复制品不带滚动位置：横滑栏和列表滚回原来的位置，居中的主机才对得上。
  for (const selector of ['.codingns4dsh-agent-host-carousel', '[data-codingns-agent-list]']) {
    const from = menu.querySelector(selector)
    const to = ghost.querySelector(selector)
    if (from === null || to === null) continue
    to.scrollLeft = from.scrollLeft
    to.scrollTop = from.scrollTop
  }
  const dismiss = (): void => {
    clearAgentMenuReopen()
    removeAgentMenuGhost()
  }
  const timer = setTimeout(removeAgentMenuGhost, AGENT_MENU_GHOST_TTL_MS)
  document.addEventListener('pointerdown', dismiss, true)
  agentMenuGhost = {
    dispose: () => {
      clearTimeout(timer)
      document.removeEventListener('pointerdown', dismiss, true)
      ghost.remove()
    },
  }
  lastAgentMenuGeometry = { ...lastAgentMenuGeometry, screenLeft: rect.left }
}

interface ModelNameProps {
  readonly label: string
  readonly loading: boolean
}

/** 模型名称超出 150px 时，在固定视口内往返滚动展示完整文本。 */
function ModelName({ label, loading }: ModelNameProps): ReactElement {
  const viewportRef = useRef<HTMLSpanElement | null>(null)
  const contentRef = useRef<HTMLSpanElement | null>(null)
  const [scrollDistance, setScrollDistance] = useState(0)

  useEffect(() => {
    const updateOverflow = (): void => {
      const viewport = viewportRef.current
      const content = contentRef.current
      if (viewport === null || content === null) return
      const nextDistance = Math.max(0, Math.ceil(content.getBoundingClientRect().width - viewport.clientWidth))
      setScrollDistance((current) => current === nextDistance ? current : nextDistance)
    }
    updateOverflow()
    if (typeof ResizeObserver === 'undefined') return
    const frame = createLayoutFrame(window, updateOverflow)
    const observer = new ResizeObserver(frame.schedule)
    if (viewportRef.current !== null) observer.observe(viewportRef.current)
    if (contentRef.current !== null) observer.observe(contentRef.current)
    return () => {
      observer.disconnect()
      frame.dispose()
    }
  }, [label])

  const contentStyle = {
    display: 'inline-block',
    whiteSpace: 'nowrap' as const,
    '--codingns4dsh-model-scroll-offset': `-${scrollDistance}px`,
  } as CSSProperties
  return createElement('span', {
    ref: viewportRef,
    className: 'codingns4dsh-model-name',
    'data-overflow': String(scrollDistance > 0),
    role: loading ? 'status' : undefined,
    'aria-live': loading ? 'polite' : undefined,
    style: modelNameStyle,
  }, createElement('span', { ref: contentRef, style: contentStyle }, label))
}

/**
 * 外部 Agent 会话的「启用智能体团队协作」开关。
 *
 * DSH 原生开关位于被隐藏的原生模型席位里，外部 Agent 会话看不到，因此在插件菜单中
 * 提供同一个开关。开关状态只读 DSH 的 `agentTeam` 投影，不做乐观更新；写入走 Host，
 * 由 Host 调用原生 `agentTeams.setEnabled`。当前 Agent 不能承载 Team 工具时不显示。
 */
function useTeamModeToggle(props: CliSlotProps, sessionId: string | undefined, adapterId: string, sessionUsed: boolean): {
  readonly visible: boolean
  readonly enabled: boolean
  readonly pending: boolean
  readonly failure: string | null
  readonly select: (next: boolean) => void
  readonly confirmingDisable: boolean
  readonly confirmDisable: () => void
  readonly cancelDisable: () => void
} {
  const projection = props.useProjection?.('agentTeam') as { readonly enabled?: boolean } | null | undefined
  const [memberSupported, setMemberSupported] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  useEffect(() => {
    if (adapterId === DSH_NATIVE_SESSION_ADAPTER_ID) { setMemberSupported(false); return }
    return watchAdapterCatalog(props.rpc, sessionId, (catalog) => {
      setMemberSupported(catalog.find((entry) => entry.id === adapterId)?.team?.member === true)
    })
  }, [props.rpc, sessionId, adapterId])
  const [confirmingDisable, setConfirmingDisable] = useState(false)
  const write = (next: boolean): void => {
    if (sessionId === undefined || pending) return
    setPending(true)
    setFailure(null)
    void callCliRpc(props.rpc, 'team/mode', { sessionId, enabled: next })
      .catch((error: unknown) => { setFailure(error instanceof Error ? error.message : String(error)) })
      .finally(() => { setPending(false) })
  }
  // 与 DSH 原生开关一致：会话已经使用过模型后停用，要先确认缓存与 token 开销的影响。
  const select = (next: boolean): void => {
    if (!next && sessionUsed) { setConfirmingDisable(true); return }
    write(next)
  }
  return {
    visible: projection !== undefined && projection !== null && memberSupported && sessionId !== undefined,
    enabled: projection?.enabled === true,
    pending,
    failure,
    select,
    confirmingDisable,
    confirmDisable: () => { setConfirmingDisable(false); write(false) },
    cancelDisable: () => setConfirmingDisable(false),
  }
}

function ModelSlot(props: CliSlotProps): ReactElement | null {
  // 语言词典中的中文值仍保留“正在加载模型列表…”语义，切换语言时由 t() 取值。
  const t = useCodingNsTranslator(props.locale)
  const modelSessionKey = props.useSession?.((value) => (
    value === undefined
      ? ''
      : `${value.sessionId ?? ''}\u0000${isSessionLocked(value) ? '1' : '0'}\u0000${externalAdapterFromModelSelection(value.modelSelection) ?? ''}`
  ))
  const modelSessionParts = modelSessionKey ? modelSessionKey.split('\u0000') : undefined
  const sessionId = props.sessionId ?? (modelSessionParts?.[0] || undefined)
  const modelSelectionAdapterId = modelSessionParts?.[2] || undefined
  const [selection, update] = useSelection(sessionId, props.rpc, modelSelectionAdapterId)
  const teamMode = useTeamModeToggle(props, sessionId, selection.adapterId, modelSessionParts?.[1] === '1')
  const [catalogState, setCatalogState] = useState<ModelCatalogState | null>(null)
  const [refreshingAdapterId, setRefreshingAdapterId] = useState<string | null>(null)
  const [catalogRetry, setCatalogRetry] = useState(0)
  const refreshRequested = useRef(false)
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<ModelPane | 'speed'>('root')
  const [modelMenuLeft, setModelMenuLeft] = useState<number | null>(null)
  const [translationSettingsOpen, setTranslationSettingsOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState('')
  const [highlightedModelIndex, setHighlightedModelIndex] = useState<number | null>(null)
  const modelSearchRef = useRef<HTMLInputElement | null>(null)
  const modelOptionRefs = useRef<Array<HTMLButtonElement | null>>([])
  const modelMenuRef = useRef<HTMLDivElement | null>(null)
  const modelGroupsId = useId()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const nativeMagpieModelsRef = useRef<readonly NativeModelCatalogEntry[]>([])

  // 模型列表与思考档位和内置选择器一样没有返回按钮：Escape 只退出当前子面板，
  // 回到根菜单；根菜单再按 Escape 才关闭整个弹层。
  useDismissOnOutsidePointer(rootRef, open, () => { setOpen(false); setPane('root') }, { escape: pane === 'root' })

  const nativeDefault = useSyncExternalStore(
    subscribeNativeTranslationDefault,
    () => props.readNativeTranslationEnabled?.(),
    () => props.readNativeTranslationEnabled?.(),
  )
  const nativeAvailable = nativeDefault !== undefined
  const [nativeMenu, setNativeMenu] = useState<HTMLElement | null>(null)

  const catalog = catalogState?.adapterId === selection.adapterId && catalogState.sessionId === sessionId ? catalogState.value : null
  const nativeModels = selection.adapterId === DSH_NATIVE_SESSION_ADAPTER_ID
    ? (catalog?.groups ?? []).flatMap((group) => group.models.map(({ id, name, source, magpieProviderId }) => ({ id, name, ...(source === 'magpie' ? { source } : {}), ...(magpieProviderId === undefined ? {} : { magpieProviderId }) })))
    : []
  nativeMagpieModelsRef.current = nativeModels
  const nativeMagpieModelRevision = JSON.stringify(nativeModels)
  useEffect(() => {
    setNativeMenu(null)
    if (selection.adapterId !== DSH_NATIVE_SESSION_ADAPTER_ID || rootRef.current === null) return
    return watchNativeModelMenu(rootRef.current, setNativeMenu, () => nativeMagpieModelsRef.current, nativeAvailable)
  }, [selection.adapterId, sessionId, nativeAvailable, nativeMagpieModelRevision])

  // 目录必须和当前会话、适配器绑定；跨 Host 切换时不能短暂展示上一会话的目录。
  // 有 stale 目录时直接可用，后台刷新不应阻塞模型/思考强度选择；仅回退目录在刷新时显示加载态。
  const loading = (catalog === null || catalog.fallback === true) && refreshingAdapterId === selection.adapterId
  const canRetry = supportsModelRetry(selection.adapterId)
  const catalogFailed = canRetry && catalog !== null && catalogState?.failed === true
  const partial = catalogFailed && selection.adapterId === 'zcode' && catalog.fallback === true && hasConcreteModels(catalog)
  const catalogMissing = catalogFailed && catalog.fallback === true && !partial
  // 超过 4 个可选模型才出现搜索框，目录较少时保持原来的直接选择体验。
  const menuGroups = selection.adapterId === 'antigravity' && catalog !== null
    ? antigravityModelMenuGroups(catalog, selection.modelId) : catalog?.groups ?? []
  const modelChoiceCount = menuGroups.reduce((count, group) => count + group.models.length, 0)
  const showModelSearch = modelChoiceCount > 4
  useEffect(() => {
    if (selection.adapterId === DSH_NATIVE_SESSION_ADAPTER_ID) {
      let active = true
      const adapterId = selection.adapterId
      const cached = getModelCatalogCache(props.rpc, sessionId).get(adapterId)
      if (cached !== undefined) setCatalogState({ sessionId, adapterId, value: cached })
      void loadModelCatalog(props.rpc, adapterId, sessionId)
        .then((value) => { if (active) setCatalogState({ sessionId, adapterId, value }) })
        .catch(() => {
          if (active && getModelCatalogCache(props.rpc, sessionId).get(adapterId) === undefined) {
            setCatalogState({ sessionId, adapterId, value: { groups: [], currentModel: null, currentEffort: null } })
          }
        })
      return () => { active = false }
    }
    let active = true
    const adapterId = selection.adapterId
    const cached = getModelCatalogCache(props.rpc, sessionId).get(adapterId)
    if (cached !== undefined) setCatalogState({ sessionId, adapterId, value: cached })
    // 档位判定过期时先作废 Client 缓存，让本次请求真正走到 Host 的指纹比对。
    // 用节流避免真实第三方接入下每次挂载都重复探测。
    if (!refreshRequested.current && shouldRevalidateModelCatalog(props.rpc, adapterId, needsServiceTierRevalidation(cached ?? null), sessionId)) {
      invalidateModelCatalogCache(props.rpc, adapterId, sessionId)
    }
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const delays = [2_000, 6_000]
    const retryModels = (fallback?: CodingNsCliModelCatalog): void => {
      if (!active) return
      const saved = getModelCatalogCache(props.rpc, sessionId).get(adapterId) ?? cached
      const available = adapterId === 'zcode' && fallback && hasConcreteModels(fallback) ? fallback : undefined
      setCatalogState(previous => ({
        sessionId, adapterId, failed: true,
        value: saved ?? available ?? (previous?.adapterId === adapterId && previous.sessionId === sessionId ? previous.value : undefined)
          ?? { groups: [], currentModel: null, currentEffort: null, fallback: true },
      }))
      const delay = delays.shift()
      if (delay !== undefined) retryTimer = setTimeout(() => load(true), delay)
    }
    const load = (refresh: boolean): void => {
      setRefreshingAdapterId(adapterId)
      void loadModelCatalog(props.rpc, adapterId, sessionId, refresh).then((value) => {
        if (!active) return
        if (supportsModelRetry(adapterId) && value.fallback === true) return retryModels(value)
        setCatalogState({ sessionId, adapterId, value })
        const normalize = (): void => {
          if (!active) return
          // session/set 与首次 session/get 可能仍在回填真实绑定；必须等已确认配置落位后再补默认值，
          // 否则目录第一项会先写入 Host，覆盖真正的记忆选择或外部会话已有模型。
          const currentSelection = sessionId === undefined
            ? undefined
            : selections.get(sessionId)
          if (currentSelection === undefined || currentSelection.adapterId !== adapterId) return
          const model = currentSelection.modelId === undefined
            ? firstModel(value)
            : findModel(value, currentSelection.modelId)
          if (model === undefined) return
          const effort = model.efforts.includes(currentSelection.effortId ?? '') ? currentSelection.effortId : defaultEffort(model.efforts)
          // 目录就绪后的补默认值同样是“部分更新”：必须把档位一起带上，否则用户
          // 刚开的 Fast 会在目录返回的瞬间被这次规范化悄悄清掉（父仓库同源缺陷）。
          const tier = carriedServiceTierId(model, currentSelection.serviceTierId)
          if (model.id !== currentSelection.modelId
            || effort !== currentSelection.effortId
            || tier !== currentSelection.serviceTierId) {
            update({
              adapterId,
              modelId: model.id,
              // 新模型不支持旧档位时显式回落 `default`：省略会让 Host 保留旧值，
              // 继续给 Claude 这类模型下发 `--effort` 并让整轮失败。
              effortId: effort ?? 'default',
              translationEnabled: currentSelection.translationEnabled === true,
              ...(tier ? { serviceTierId: tier } : {}),
            })
          }
        }
        const pendingUpdate = sessionId === undefined ? undefined : selectionUpdates.get(sessionId)
        const pendingLoad = sessionId === undefined ? undefined : selectionLoads.get(sessionId)
        if (pendingUpdate === undefined && pendingLoad === undefined) {
          normalize()
        } else {
          void Promise.allSettled([pendingUpdate?.promise, pendingLoad?.promise]).then(normalize)
        }
      })
      .catch(() => {
        if (!active) return
        if (supportsModelRetry(adapterId)) return retryModels()
        // 已有目录时保留 stale 值；暂时探测失败不能把思考强度列表清空，
        // 否则用户会看到模型选择器反复回到“正在加载”。
        if (getModelCatalogCache(props.rpc, sessionId).get(adapterId) === undefined) {
          setCatalogState({ sessionId, adapterId, value: { groups: [], currentModel: null, currentEffort: null } })
        }
      })
      .finally(() => { if (active) setRefreshingAdapterId(null) })
    }
    load(supportsModelRetry(adapterId) && refreshRequested.current)
    refreshRequested.current = false
    return () => {
      active = false
      clearTimeout(retryTimer)
    }
  }, [props.rpc, selection.adapterId, sessionId, catalogRetry])

  useEffect(() => {
    setPane('root')
  }, [sessionId, selection.adapterId])

  useEffect(() => {
    if (!open || pane !== 'model' || typeof window === 'undefined' || typeof document === 'undefined') return
    const updateMenuPosition = (): void => {
      const root = rootRef.current
      const menuElement = modelMenuRef.current
      if (root === null || menuElement === null) return
      const rootRect = root.getBoundingClientRect()
      const viewport = window.visualViewport
      const viewportLeft = viewport?.offsetLeft ?? 0
      const viewportWidth = viewport?.width ?? document.documentElement.clientWidth
      setModelMenuLeft(modelMenuLeftOffset(
        rootRect.left,
        rootRect.right,
        menuElement.getBoundingClientRect().width,
        viewportLeft,
        viewportWidth,
      ))
    }
    updateMenuPosition()
    const frame = createLayoutFrame(window, updateMenuPosition)
    window.addEventListener('resize', frame.schedule)
    window.addEventListener('scroll', frame.schedule, true)
    window.visualViewport?.addEventListener('resize', frame.schedule)
    window.visualViewport?.addEventListener('scroll', frame.schedule)
    return () => {
      frame.dispose()
      window.removeEventListener('resize', frame.schedule)
      window.removeEventListener('scroll', frame.schedule, true)
      window.visualViewport?.removeEventListener('resize', frame.schedule)
      window.visualViewport?.removeEventListener('scroll', frame.schedule)
    }
  }, [open, pane])

  // 手动重新检测后刷新目录；日常读取沿用缓存，不定时重启探测。
  useEffect(() => subscribeAdapterCatalogChanged(props.rpc, (change) => {
    if (change.kind === 'models' && change.adapterId !== selection.adapterId) return
    setCatalogRetry((value) => value + 1)
  }), [props.rpc, selection.adapterId])

  useEffect(() => { if (selection.adapterId === 'dsh') setOpen(false) }, [selection.adapterId])

  // 进入模型列表、目录从少变多或重新打开菜单时，把焦点交给搜索框（与内置选择器一致）。
  useEffect(() => {
    if (!open || pane !== 'model' || !showModelSearch) return
    if (!shouldAutoFocusSearchInput(typeof window === 'undefined' ? undefined : window)) return
    modelSearchRef.current?.focus()
  }, [open, pane, showModelSearch])

  // 离开模型列表、搜索被关闭或关闭菜单后清空查询，下一次打开从完整目录开始。
  useEffect(() => {
    if (open && pane === 'model' && showModelSearch) return
    setModelQuery('')
    setHighlightedModelIndex(null)
  }, [open, pane, showModelSearch])

  // 模型列表与思考档位不再提供返回按钮：Escape 退回根菜单。
  useEffect(() => {
    if (!open || pane === 'root' || typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setPane('root')
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [open, pane])

  // 所有 Hooks 都先执行；原生与外部适配器切换不能改变 Hook 调用顺序。
  const translationSettings = translationSettingsOpen && props.settings !== undefined
    ? createElement(ConversationTranslationSettings, {
        key: selection.adapterId, adapterId: selection.adapterId,
        settings: props.settings, t, onClose: () => setTranslationSettingsOpen(false),
      })
    : null
  const openTranslationSettings = (): void => {
    setOpen(false)
    setTranslationSettingsOpen(true)
  }
  if (selection.adapterId === DSH_NATIVE_SESSION_ADAPTER_ID) {
    return createElement('div', { ref: rootRef, hidden: true },
      nativeMenu !== null && nativeAvailable ? createPortal(createElement(TranslationToggleRow, {
        checked: selection.translationEnabled ?? nativeDefault === true,
        label: t('cli.translationConversation'),
        toggleLabel: t('cli.translationConversationToggle'),
        onChange: (next: boolean) => update({ ...selection, translationEnabled: next }),
        settingsLabel: t('cli.translationSettings'),
        onSettings: openTranslationSettings,
      }), nativeMenu) : null,
      translationSettings,
    )
  }

  const selectedModel = catalog === null ? undefined : findModel(catalog, selection.modelId)
  // 目录未就绪时只缩短显示名称。保留完整的套餐路由与用户保存的档位。
  const pendingZcode = selection.adapterId === 'zcode' && !!selection.modelId && selectedModel === undefined
  const model = selectedModel
    ?? (selection.modelId ? {
      id: selection.modelId,
      name: pendingZcode ? selection.modelId.replace(/^[^/]+\//u, '') : selection.modelId,
      efforts: [],
    } : catalog === null ? undefined : firstModel(catalog))
  const efforts = model?.efforts ?? []
  // 目录已经加载、但当前模型不声明该档位时不能再沿用旧值：切到 Claude 这类没有
  // 思考档位的模型后，残留的 Gemini 档位既会显示错，也会被下发成 `--effort`，
  // 让 CLI 以 `invalid model selection` 直接拒绝整轮。
  const storedEffort = selection.effortId
  const effortValue = storedEffort !== undefined && (catalogMissing || pendingZcode || model === undefined || efforts.includes(storedEffort))
    ? storedEffort
    : defaultEffort(efforts) ?? 'default'
  const hasAntigravityMagpieModels = selection.adapterId === 'antigravity'
    && (catalog?.groups ?? []).some((group) => group.models.some((item) => item.id.startsWith('magpie/') || item.source === 'magpie'))
  const modelDisplayName = (item: CodingNsCliModel): string => hasAntigravityMagpieModels
    && item.id !== 'provider-default' && !item.id.startsWith('magpie/') && item.source !== 'magpie'
    ? t('cli.antigravityNativeModel', { name: item.name }) : item.name
  const orchestrator = selection.adapterId === 'antigravity' && isAntigravityOrchestratorModel(model?.id)
  const modelLabel = orchestrator ? 'Orchestrator'
    : model === undefined ? (loading ? t('cli.loadingModel') : t('cli.noModelsAvailable')) : modelDisplayName(model)
  const roleLabel = (role: keyof AntigravityOrchestratorSelection): string =>
    t(role === 'planner' ? 'cli.antigravityPlanner' : 'cli.antigravityExecutor')
  const roleSelection = selection.antigravityOrchestrator ?? {}
  const defaultRole = t('cli.antigravityRoleDefault')
  const chooseRole = (role: keyof AntigravityOrchestratorSelection, value: string | undefined): void => {
    if (model === undefined) return
    const roles = { ...roleSelection }
    if (value === undefined) delete roles[role]
    else roles[role] = value
    void update({ ...selection, modelId: model.id, antigravityOrchestrator: roles })
    setOpen(false)
    setPane('root')
  }
  const effortLabel = effortDisplayName(model, effortValue, t('cli.defaultEffort'))
  const modelUnavailable = model === undefined
  const refreshCatalog = (): void => {
    refreshRequested.current = canRetry
    setCatalogRetry(value => value + 1)
  }
  const retryFallbackCatalog = (): void => {
    if (refreshingAdapterId === selection.adapterId) return
    if (catalog?.fallback === true) refreshCatalog()
  }
  const triggerDisabled = !loading && modelUnavailable && !canRetry
  const chooseModel = (next: CodingNsCliModel): void => {
    const nextEffort = next.efforts.includes(effortValue) ? effortValue : defaultEffort(next.efforts)
    // 档位必须随模型切换一起携带：新模型不声明该档位时显式回落 `default`，
    // 不能省略——省略会让 Host 保留旧档位，继续下发该模型不支持的 serviceTier。
    // 思考档位同理：Claude 系列不支持 `--effort`，省略会让旧档位漏进命令行。
    const nextTier = carriedServiceTierId(next, selection.serviceTierId)
    update({
      adapterId: selection.adapterId,
      modelId: next.id,
      effortId: nextEffort ?? 'default',
      translationEnabled: selection.translationEnabled === true,
      ...(nextTier ? { serviceTierId: nextTier } : {}),
    })
    setOpen(false)
    setPane('root')
  }
  const chooseEffort = (effort: string): void => {
    if (model === undefined) return
    // 只改思考等级时档位必须原样保留，否则用户开了 Fast 再调等级就会掉回标准档。
    const tier = carriedServiceTierId(model, selection.serviceTierId)
    update({
      adapterId: selection.adapterId,
      modelId: model.id,
      effortId: effort,
      translationEnabled: selection.translationEnabled === true,
      ...(tier ? { serviceTierId: tier } : {}),
    })
    setOpen(false)
    setPane('root')
  }
  // 服务档位是官方订阅能力：只有目录确认官方订阅且当前模型声明了档位才展示。
  const serviceTierAvailable = canSelectServiceTier(catalog, model)
  const serviceTiers = modelServiceTiers(model)
  const activeTier = activeServiceTier(catalog, model, selection.serviceTierId)
  const tierLabel = (tier: (typeof serviceTiers)[number]): string => {
    if (tier.id === 'priority') return t('cli.serviceTierFast')
    if (tier.id === 'ultrafast') return t('cli.serviceTierUltrafast')
    return tier.name
  }
  const serviceTierLabel = activeTier === undefined ? t('cli.serviceTierStandard') : tierLabel(activeTier)
  const serviceTierValue = activeTier?.id ?? STANDARD_SERVICE_TIER_ID
  const chooseServiceTier = (serviceTierId: string): void => {
    if (model === undefined) return
    void update({ ...selection, modelId: model.id, serviceTierId })
    setOpen(false)
    setPane('root')
  }
  const translationAvailable = supportsSessionTranslation(selection.adapterId)
  const toggleTranslation = (next: boolean): void => {
    if (model === undefined) return
    update({
      adapterId: selection.adapterId,
      modelId: model.id,
      ...(selection.effortId ? { effortId: selection.effortId } : {}),
      ...(selection.serviceTierId ? { serviceTierId: selection.serviceTierId } : {}),
      translationEnabled: next,
    })
  }
  const modelComparator = selection.adapterId === 'claude-code' ? compareClaudeModelOptions
    : selection.adapterId === 'antigravity' ? compareAntigravityModelOptions
      : undefined
  const modelGroups = modelComparator === undefined ? menuGroups
    : menuGroups.map((group) => ({ ...group, models: [...group.models].sort(modelComparator) }))
  // 搜索只在模型较多时启用；过滤按 Provider 分组进行，空分组直接隐藏，
  // 与内置模型选择器的 rankByName 分组结果一致。
  const modelQueryText = showModelSearch ? modelQuery.trim() : ''
  const visibleModelGroups = modelQueryText === ''
    ? modelGroups
    : modelGroups
      .map((group) => ({ ...group, models: rankModelByName(group.models, modelQueryText) }))
      .filter((group) => group.models.length > 0)
  const visibleModels = visibleModelGroups.flatMap((group) => group.models)
  const currentVisibleModelIndex = visibleModels.findIndex((item) => item.id === model?.id)
  const activeModelIndex = visibleModels.length === 0
    ? -1
    : Math.min(highlightedModelIndex ?? Math.max(0, currentVisibleModelIndex), visibleModels.length - 1)
  // 每次渲染重建可见模型的可聚焦引用，键盘高亮移动时把目标滚入可视区。
  modelOptionRefs.current = []
  let modelOptionIndex = 0
  const changeModelQuery = (next: string): void => {
    setModelQuery(next)
    setHighlightedModelIndex(0)
  }
  const moveModelHighlight = (offset: number): void => {
    if (visibleModels.length === 0) return
    const next = (activeModelIndex + offset + visibleModels.length) % visibleModels.length
    setHighlightedModelIndex(next)
    modelOptionRefs.current[next]?.scrollIntoView?.({ block: 'nearest' })
  }
  // 搜索框聚焦时 ↑/↓ 在可见模型间移动高亮，Enter 直接选中；与内置选择器同一套键盘路径。
  const onModelSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveModelHighlight(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key !== 'Enter') return
    const highlighted = visibleModels[activeModelIndex]
    if (highlighted === undefined) return
    event.preventDefault()
    chooseModel(highlighted)
  }
  const menu = loading
    ? [
        createElement('div', { key: 'loading', role: 'status', 'aria-live': 'polite', style: modelLoadingMenuStyle },
          createElement('span', { className: 'codingns4dsh-cli-spinner', 'aria-hidden': true, style: modelSpinnerStyle }),
          createElement('span', undefined, t('cli.loadingModel')),
        ),
      ]
    : catalogMissing ? []
    : pane === 'speed'
      ? [
          createElement('div', { key: 'title', style: nativeGroupTitleStyle }, t('cli.serviceTier')),
          ...(serviceTierAvailable ? [
            { id: STANDARD_SERVICE_TIER_ID, label: t('cli.serviceTierStandard'), description: undefined },
            ...serviceTiers.map(tier => ({ id: tier.id, label: tierLabel(tier), description: tier.description })),
          ].map(({ id, label, description }) => createElement('button', {
            key: id, type: 'button', role: 'menuitemradio', title: description,
            'aria-checked': id === serviceTierValue, onClick: () => chooseServiceTier(id), style: nativeOptionStyle,
          }, createElement('span', { style: { flex: '1 1 auto' } }, label),
          id === serviceTierValue && createElement('span', { 'aria-hidden': true }, '✓'))) : []),
        ]
    : pane === 'root'
      ? [
          ...(translationAvailable
            ? [createElement(TranslationToggleRow, {
                key: 'translation',
                checked: selection.translationEnabled === true,
                label: t('cli.translationConversation'),
                toggleLabel: t('cli.translationConversationToggle'),
                onChange: toggleTranslation,
                settingsLabel: t('cli.translationSettings'),
                onSettings: openTranslationSettings,
              })]
            : []),
          ...(teamMode.visible
            ? [createElement('div', { key: 'team-mode', className: 'codingns4dsh-team-mode' },
                createElement('div', { style: serviceTierRowStyle },
                  createElement('span', { style: { ...serviceTierLabelStyle, flex: '1 1 auto', whiteSpace: 'normal' }, title: t('cli.teamModeDescription') }, t('cli.teamMode')),
                  createElement(Switch, {
                    checked: teamMode.enabled,
                    disabled: teamMode.pending,
                    onChange: teamMode.select,
                    label: t('cli.teamModeToggle'),
                  }),
                ),
                teamMode.failure !== null && createElement('div', { role: 'alert', style: { padding: '0 10px 6px', fontSize: uiFontSize(12), color: dshThemeColor.labelTertiary } },
                  t('cli.teamModeFailed', { message: teamMode.failure })),
              )]
            : []),
          ...(selection.adapterId === 'zcode' ? [
            createElement('label', { key: 'zcode-reply-language', style: serviceTierRowStyle },
              createElement('span', { style: serviceTierLabelStyle }, t('cli.zcodeReplyLanguage')),
              createElement('select', {
                value: selection.zcodeReplyLanguage ?? 'auto',
                style: { color: dshThemeColor.labelPrimary, backgroundColor: 'Canvas' },
                onChange: (event: ReactChangeEvent<HTMLSelectElement>) => {
                  const language = event.currentTarget.value
                  if (isZcodeReplyLanguage(language)) void update({ ...selection, zcodeReplyLanguage: language })
                },
              },
              createElement('option', { value: 'auto' }, t('cli.zcodeReplyAuto')),
              createElement('option', { value: 'zh-CN' }, t('cli.zcodeReplyChinese')),
              createElement('option', { value: 'en-US' }, t('cli.zcodeReplyEnglish'))),
            ),
          ] : []),
          ...(serviceTierAvailable
            ? [createElement('button', { key: 'service-tier', type: 'button', role: 'menuitem', className: 'codingns4dsh-service-tier', onClick: () => setPane('speed'), style: nativeMenuCellStyle },
                createElement('span', { style: nativeMenuLabelStyle }, t('cli.serviceTier')),
                createElement('span', { style: nativeMenuValueStyle }, serviceTierLabel),
                createElement('span', { 'aria-hidden': true, style: nativeChevronStyle }, '›'),
              )]
            : []),
          createElement('button', { key: 'model', type: 'button', role: 'menuitem', disabled: modelUnavailable, onClick: () => { retryFallbackCatalog(); setPane('model') }, style: nativeMenuCellStyle },
          createElement('span', { style: nativeMenuLabelStyle }, t('cli.model')), createElement('span', { style: nativeMenuValueStyle }, modelLabel), createElement('span', { 'aria-hidden': true, style: nativeChevronStyle }, '›')),
          ...(orchestrator
            ? (['planner', 'executor'] as const).map(role => createElement('button', {
                key: role, type: 'button', role: 'menuitem', onClick: () => setPane(role), style: nativeMenuCellStyle,
              },
                createElement('span', { style: nativeMenuLabelStyle }, roleLabel(role)),
                createElement('span', { style: nativeMenuValueStyle }, roleSelection[role] ?? defaultRole),
                createElement('span', { 'aria-hidden': true, style: nativeChevronStyle }, '›'),
              ))
            : [createElement('button', { key: 'effort', type: 'button', role: 'menuitem', disabled: modelUnavailable, onClick: () => setPane('effort'), style: nativeMenuCellStyle },
                createElement('span', undefined, t('cli.thinking')), createElement('span', { style: nativeMenuValueStyle }, effortLabel), createElement('span', { 'aria-hidden': true, style: nativeChevronStyle }, '›'))]),
      ]
    : pane === 'model'
      ? [
          // 与内置模型选择器一致：搜索行就是子面板第一项，上方不放返回按钮；
          // 返回根菜单由 Escape 完成。
          // 搜索行固定在菜单顶部，模型分组在下方独立滚动，与内置选择器结构一致。
          showModelSearch && createElement('div', { key: 'model-search', className: 'codingns4dsh-model-search-row' },
            createElement(DshInput, {
              ref: modelSearchRef,
              className: `codingns4dsh-model-search${modelQuery !== '' ? ' codingns4dsh-model-search-with-query' : ''}`,
              type: 'text',
              role: 'searchbox',
              'aria-label': t('cli.modelSearch'),
              'aria-controls': modelGroupsId,
              'aria-activedescendant': activeModelIndex < 0 ? undefined : `${modelGroupsId}-${String(activeModelIndex)}`,
              placeholder: t('cli.modelSearch'),
              value: modelQuery,
              onChange: (event: ReactChangeEvent<HTMLInputElement>) => changeModelQuery(event.currentTarget.value),
              onKeyDown: onModelSearchKeyDown,
            }),
            modelQuery !== '' && createElement('button', {
              key: 'clear',
              type: 'button',
              className: 'codingns4dsh-model-search-clear',
              'aria-label': t('cli.modelSearchClear'),
              onClick: () => {
                changeModelQuery('')
                if (shouldAutoFocusSearchInput(typeof window === 'undefined' ? undefined : window)) modelSearchRef.current?.focus()
              },
            }, createElement(resolveCloseFillIcon(), {})),
          ),
          createElement('div', { key: 'model-groups', id: modelGroupsId, className: 'codingns4dsh-model-groups' },
            ...visibleModelGroups.map((group) => createElement('section', { key: group.id, role: 'group', 'aria-label': group.name, style: { marginTop: 4 } },
              createElement('div', { style: nativeGroupTitleStyle }, group.name),
              ...group.models.map((item) => {
                const index = modelOptionIndex++
                return createElement('button', {
                  key: `${group.id}:${item.id}`,
                  ref: (element: HTMLButtonElement | null) => { modelOptionRefs.current[index] = element },
                  id: `${modelGroupsId}-${String(index)}`,
                  type: 'button',
                  role: 'menuitemradio',
                  'aria-checked': item.id === model?.id,
                  'data-highlighted': showModelSearch && index === activeModelIndex ? 'true' : undefined,
                  tabIndex: showModelSearch ? -1 : undefined,
                  className: 'codingns4dsh-model-option',
                  title: modelDisplayName(item),
                  onMouseMove: () => { if (showModelSearch && index !== activeModelIndex) setHighlightedModelIndex(index) },
                  onClick: () => chooseModel(item),
                  style: nativeOptionStyle,
                },
                  createElement('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, modelDisplayName(item)),
                  item.id === model?.id && createElement('span', { 'aria-hidden': true }, '✓'),
                  item.source === 'magpie' && createElement(MagpieModelTag, { providerId: item.magpieProviderId }),
                )
              }),
            )),
            visibleModelGroups.length === 0 && createElement('div', { key: 'model-empty', role: 'status', style: modelSearchEmptyStyle },
              t(modelGroups.length === 0 ? 'cli.noModelsAvailable' : 'cli.modelSearchEmpty')),
          ),
        ]
    : pane === 'planner' || pane === 'executor'
      ? [
          createElement('div', { key: 'title', style: nativeGroupTitleStyle }, roleLabel(pane)),
          ...(orchestrator ? [undefined, ...antigravityOrchestratorOptions(modelGroups.flatMap(group => group.models), pane)]
            .map(value => createElement('button', {
              key: value ?? 'default', type: 'button', role: 'menuitemradio', 'aria-checked': value === roleSelection[pane],
              onClick: () => chooseRole(pane, value), style: nativeOptionStyle,
            }, createElement('span', { style: { flex: '1 1 auto' } }, value ?? defaultRole),
            value === roleSelection[pane] && createElement('span', { 'aria-hidden': true }, '✓'))) : []),
        ]
      : [
          // 思考档位同样是原生式下钻面板，没有返回按钮；Escape 回到根菜单。
          createElement('div', { key: 'title', style: nativeGroupTitleStyle }, t('cli.thinkingLevelTitle', { model: modelLabel })),
          ...(efforts.length > 0 ? efforts : ['default']).map((effort) => createElement('button', { key: effort, type: 'button', role: 'menuitemradio', 'aria-checked': effort === effortValue, onClick: () => chooseEffort(effort), style: nativeOptionStyle },
            createElement('span', { style: { flex: '1 1 auto' } }, effortDisplayName(model, effort, t('cli.defaultEffort'))), effort === effortValue && createElement('span', { 'aria-hidden': true }, '✓'),
          )),
        ]
  return createElement('div', { ref: rootRef, className: 'codingns4dsh-model-root', style: { position: 'relative', minWidth: 0, maxWidth: '100%', flex: '1 1 min(360px, 45cqw)', display: 'inline-flex' } },
    createElement('button', { type: 'button', disabled: triggerDisabled, 'aria-label': t('cli.chooseModel', { model: modelLabel, effort: effortLabel }), 'aria-busy': loading, 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => { if (!open) retryFallbackCatalog(); setPane('root'); setOpen((value) => !value) }, style: nativeTriggerStyle },
      !loading && createElement(resolveDataIcon(), { className: 'codingns4dsh-model-icon', size: 16 }),
      loading && createElement('span', { className: 'codingns4dsh-cli-spinner', 'aria-hidden': true, style: modelSpinnerStyle }),
      createElement(ModelName, { label: modelLabel, loading }),
      !loading && !orchestrator && createElement('span', { className: 'codingns4dsh-model-effort', style: { color: dshThemeColor.labelCaption, whiteSpace: 'nowrap' } }, effortLabel),
      !loading && createElement(NativeDropdownChevron, { open }),
    ),
    open && createElement('div', {
      ref: pane === 'model' ? modelMenuRef : undefined,
      role: 'menu',
      'aria-label': t('cli.chooseModelMenu'),
      className: pane === 'model' ? 'codingns4dsh-model-menu' : undefined,
      style: pane === 'model'
        ? { ...nativeModelMenuStyle, ...(modelMenuLeft === null ? {} : { left: modelMenuLeft, right: 'auto' }) }
        : nativeMenuStyle,
    }, ...menu,
    canRetry && !loading && pane === 'root' && createElement(Fragment, null,
      catalogFailed && createElement('div', { role: 'status', style: nativeGroupTitleStyle },
        t(partial ? 'cli.zcodePartialModels' : !catalogMissing ? 'cli.previousModels'
          : selection.adapterId === 'zcode' ? 'cli.zcodeModelsUnavailable' : 'cli.modelsUnavailable')),
      createElement('button', {
        key: 'refresh-models', type: 'button', role: 'menuitem', disabled: refreshingAdapterId === selection.adapterId,
        onClick: refreshCatalog, style: nativeMenuCellStyle,
      }, t(refreshingAdapterId === selection.adapterId ? 'cli.loadingModel' : 'cli.refreshModels')),
    )),
    translationSettings,
    teamMode.confirmingDisable && createElement(DshModal, {
      open: true,
      title: t('cli.teamModeDisableTitle'),
      closeLabel: t('cli.teamModeDisableClose'),
      description: t('cli.teamModeDisableDescription'),
      onClose: teamMode.cancelDisable,
      footer: createElement(Fragment, null,
        createElement(DshButton, { type: 'button', variant: 'outline', ...{ 'data-modal-autofocus': true }, onClick: teamMode.cancelDisable }, t('cli.teamModeDisableCancel')),
        createElement(DshButton, { type: 'button', variant: 'primary', onClick: teamMode.confirmDisable }, t('cli.teamModeDisableConfirm')),
      ),
    }, createElement('p', { style: { margin: 0 } }, t('cli.teamModeDisableWarning'))),
  )
}

function effortDisplayName(model: CodingNsCliModel | undefined, effort: string, defaultLabel: string): string {
  if (effort === 'default') return defaultLabel
  return model?.effortLabels?.[effort] ?? effort
}

const nativeTriggerStyle = { width: '100%', minWidth: 0, maxWidth: 'min(360px, 45cqw)', height: 28, color: dshThemeColor.labelSecondary, cursor: 'pointer', background: 'transparent', border: 0, borderRadius: 24, padding: '0 4px 0 8px', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: uiFontSize(13), lineHeight: '20px' }
const modelNameStyle = { minWidth: 0, maxWidth: 150, flex: '0 1 150px', display: 'block', overflow: 'hidden', whiteSpace: 'nowrap' as const }
const nativeMenuStyle = { ...dshPopupSurfaceStyle, position: 'absolute' as const, zIndex: 1100, right: 0, bottom: 'calc(100% + 8px)', minWidth: 240, maxWidth: 'min(420px, calc(100vw - 32px))', maxHeight: 'min(360px, calc(100vh - 96px))', overflowX: 'hidden' as const, overflowY: 'auto' as const, padding: 4, border: 0, borderRadius: 20 }
// 模型列表菜单改为列布局：搜索行固定在顶部，只有模型分组区域滚动，
// 与内置模型选择器的 MenuSurface + groups 结构一致。
const nativeModelMenuStyle = {
  ...nativeMenuStyle,
  boxSizing: 'border-box' as const,
  minWidth: 'min(240px, calc(100vw - 24px))',
  width: 'min(420px, calc(100vw - 24px))',
  maxWidth: 'min(420px, calc(100vw - 24px))',
  display: 'flex' as const,
  flexDirection: 'column' as const,
  overflowY: 'hidden' as const,
}
// 菜单行同时用于 <button> 和 <div>：button 由 DSH 全局样式给了 border-box，
// div 没有，若只写 width:100%+padding，div 会按 content-box 多出左右各 10px，
// 把整行撑出面板并触发横向滚动条（档位开关因此被推到贴住右边缘）。
// 显式声明 border-box，让两种元素的内边距都算进宽度。
const nativeMenuCellStyle = { width: '100%', minHeight: 40, boxSizing: 'border-box' as const, color: 'inherit', cursor: 'pointer', background: 'transparent', border: 0, borderRadius: 10, padding: '0 10px', display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left' as const, fontSize: uiFontSize(14), lineHeight: '22px' }
// 档位行与相邻菜单行保持同一高度、内边距与盒模型，Switch 右对齐到与菜单箭头同一列。
const serviceTierRowStyle = { width: '100%', minHeight: 40, boxSizing: 'border-box' as const, color: 'inherit', borderRadius: 10, padding: '0 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: uiFontSize(14), lineHeight: '22px' }
const serviceTierLabelStyle = { flex: 'none', whiteSpace: 'nowrap' as const }
const nativeMenuLabelStyle = { flex: 'none', whiteSpace: 'nowrap' as const }
const nativeMenuValueStyle = { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, textAlign: 'right' as const, color: dshThemeColor.labelTertiary }
const nativeChevronStyle = { flex: 'none', color: dshThemeColor.labelTertiary, fontSize: uiFontSize(20), lineHeight: 1 }
const nativeGroupTitleStyle = { position: 'sticky' as const, top: 0, zIndex: 1, padding: '5px 8px 3px', color: dshThemeColor.labelTertiary, background: dshThemeColor.menuBackground, fontSize: uiFontSize(12), fontWeight: 500, lineHeight: '18px' }
const nativeOptionStyle = { width: '100%', minWidth: 0, minHeight: 38, boxSizing: 'border-box' as const, color: 'inherit', cursor: 'pointer', textAlign: 'left' as const, background: 'transparent', border: 0, borderRadius: 10, padding: '6px 8px', display: 'flex', alignItems: 'center', gap: 8, fontSize: uiFontSize(14), lineHeight: '20px' }
const modelSpinnerStyle = { width: 12, height: 12, flex: '0 0 12px', boxSizing: 'border-box' as const, border: '2px solid currentColor', borderRightColor: 'transparent', borderRadius: '50%' }
const modelLoadingMenuStyle = { minHeight: 56, padding: '0 12px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, color: dshThemeColor.labelTertiary, fontSize: uiFontSize(13) }
const modelSearchEmptyStyle = { margin: 0, padding: 8, color: dshThemeColor.labelTertiary, fontSize: uiFontSize(12), lineHeight: '18px' }

function defaultEffort(efforts: readonly string[]): string | undefined {
  if (efforts.length === 0) return undefined
  return efforts.length > 2 ? efforts[efforts.length - 2] : efforts[efforts.length - 1]
}

/** 会话离开空白新建态后，适配器选择器不可再修改。 */
function isSessionLocked(session: SessionSnapshot | undefined): boolean {
  return session !== undefined
    && (!session.blank || Boolean(session.promptAttempted) || Boolean(session.running) || (session.queue?.length ?? 0) > 0)
}

export { AgentSlot, ModelSlot }
export type { SessionSnapshot }
