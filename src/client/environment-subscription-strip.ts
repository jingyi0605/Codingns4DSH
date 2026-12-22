import { watchAnchorLayout } from './layout-frame.js'
import { createElement, useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import {
  hasDisplayableSubscriptionUsage,
  isSubscriptionUsageFresh,
  type CliSubscriptionGroup,
  type CliSubscriptionGroupWindow,
  type CliSubscriptionOverviewAdapterResult,
  type CliSubscriptionOverviewCandidatesResult,
  type CliSubscriptionOverviewEntry,
  type CliSubscriptionOverviewSnapshot,
  type CliSubscriptionQuotaWindowKind,
  type CliSubscriptionUsage,
  type CliSubscriptionWindow,
  type DeepseekUsage,
  type ProviderBalanceUsage,
  type Sub2ApiUsage,
} from '../shared/contracts/subscription.js'
import { parseVirtualSessionId, parseVirtualWorkspaceId } from '../shared/contracts/peer-host.js'
import { callCliRpc } from './cli-catalog.js'
import {
  affectsEnvironment, detectActiveDshSessionId, environmentAttributes, findEnvironmentCardAnchor, mutationElement, workspaceTree,
} from './cloud-computer-session-preview.js'
import { getCrossHostBinding, subscribeCrossHostBindings } from './cross-host-bindings-store.js'
import { subscribeAdapterCatalogChanged } from './adapter-catalog-watch.js'
import type { CodingNsRpcClient } from './features/types.js'
import { uiFontSize } from './font-scale.js'
import { resolveCodingNsTranslator, useCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'
import { providerIconUrl, providerVisual } from './provider-icons.js'
import { dshThemeColor } from './theme.js'

export const ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE = 'data-codingns-env-subscription-strip'
export const ENVIRONMENT_SUBSCRIPTION_CACHE_KEY = 'codingns4dsh:env-subscription-overview:v1'
const ENVIRONMENT_SUBSCRIPTION_STYLE_ID = 'codingns4dsh-env-subscription-strip-style'
const POPOVER_Z_INDEX = 10_020
const POPOVER_WIDTH = 312
const POPOVER_MAX_HEIGHT = 520
const POPOVER_MARGIN = 10
const TIP_WIDTH = 264
const TIP_GAP = 8
const TIP_SHOW_DELAY_MS = 60
const TIP_FLIP_MIN_ROOM = 200
const DEFAULT_REFRESH_INTERVAL_MINS = 15
/** Far-future sentinel timestamps (e.g., year 9999 "never expires") are omitted from countdowns. */
const MAX_COUNTDOWN_HORIZON_MS = 10 * 365 * 24 * 60 * 60 * 1000

const FALLBACK_LOCALE = {
  bind: () => resolveCodingNsTranslator(undefined),
  getSnapshot: () => ({ active: 'zh-CN', locales: [], revision: 0 }),
  subscribe: () => () => undefined,
  register: () => () => undefined,
} as unknown as CodingNsLocale

interface NativeUiWorkspaceContext {
  get(name: string): unknown
}

interface NativeSelectionStore {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readNativeSelectionStore(uiContext?: NativeUiWorkspaceContext): NativeSelectionStore | undefined {
  try {
    const service = asRecord(uiContext?.get('uiWorkspace'))
    const store = asRecord(service?.selection)
    if (typeof store?.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return undefined
    return store as unknown as NativeSelectionStore
  } catch {
    return undefined
  }
}

/**
 * Resolves the target Host identity (`'local'` or a remote PeerHost ID) that owns
 * subscription quotas for the active session, matching `createPeerHostPageTransport`.
 */
export function resolveEnvironmentSubscriptionHostId(
  sessionId?: string,
  options: { readonly uiContext?: NativeUiWorkspaceContext; readonly document?: Document } = {},
): string {
  const trimmedSessionId = sessionId?.trim() ?? ''
  if (trimmedSessionId !== '') {
    const virtualSession = parseVirtualSessionId(trimmedSessionId)
    if (virtualSession !== null) return virtualSession.hostId
    const crossHost = getCrossHostBinding(trimmedSessionId)
    if (crossHost !== undefined) return crossHost.agentHostId
  }

  const selectionStore = readNativeSelectionStore(options.uiContext)
  if (selectionStore !== undefined) {
    const selected = asRecord(selectionStore.getSnapshot())
    const selectedSessionId = typeof selected?.sessionId === 'string'
      ? selected.sessionId
      : typeof asRecord(selected?.subagentAddress)?.parentSessionId === 'string'
        ? String(asRecord(selected?.subagentAddress)?.parentSessionId)
        : undefined
    if (selectedSessionId !== undefined && selectedSessionId.trim() !== '') {
      const crossHost = getCrossHostBinding(selectedSessionId)
      if (crossHost !== undefined) return crossHost.agentHostId
      const virtualSelected = parseVirtualSessionId(selectedSessionId)
      if (virtualSelected !== null) return virtualSelected.hostId
    }
    if (typeof selected?.workspaceId === 'string' && selected.workspaceId.trim() !== '') {
      const virtualWorkspace = parseVirtualWorkspaceId(selected.workspaceId)
      if (virtualWorkspace !== null) return virtualWorkspace.targetHostId ?? 'local'
    }
    return 'local'
  }

  const pathname = options.document?.defaultView?.location?.pathname
    ?? (typeof window !== 'undefined' ? window.location.pathname : undefined)
  if (typeof pathname === 'string') {
    const match = pathname.match(/\/workspaces\/([^/]+)/u)
    if (match?.[1] !== undefined) {
      try {
        const parsedWorkspace = parseVirtualWorkspaceId(decodeURIComponent(match[1]))
        if (parsedWorkspace !== null) return parsedWorkspace.targetHostId ?? 'local'
      } catch {
        // Ignore malformed workspace URI segments.
      }
    }
  }

  return 'local'
}

/** Separates persisted usage snapshots by Host scope so PeerHost data cannot bleed across views. */
export function environmentSubscriptionCacheKey(scope?: string): string {
  const normalized = scope?.trim() ?? ''
  return normalized !== ''
    ? `${ENVIRONMENT_SUBSCRIPTION_CACHE_KEY}:${encodeURIComponent(normalized)}`
    : ENVIRONMENT_SUBSCRIPTION_CACHE_KEY
}

function subscriptionOverviewPayload(dom: Document, payload: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const sessionId = detectActiveDshSessionId(dom)?.trim()
  // Keep the active session marker on both native and projected sessions. The
  // PeerHost router uses virtual IDs directly and falls back to the foreground
  // navigation Host for ordinary IDs rendered by the active SessionPanel.
  return sessionId !== undefined && sessionId !== ''
    ? { ...payload, sessionId }
    : { ...payload }
}

export type QuotaSeverity = 'healthy' | 'warning' | 'critical'

export interface PresentedQuotaWindow {
  readonly key: string
  readonly label: string
  readonly remainingPercent: number
  readonly resetsAt: number | null
  readonly detail?: string
  readonly kind?: CliSubscriptionQuotaWindowKind
}

export interface PresentedBalanceRow {
  readonly key: string
  readonly label: string
  readonly value: string
}

export interface PresentedAdapterOverview {
  readonly adapterId: string
  readonly displayName: string
  readonly iconUrl: string | undefined
  readonly fallbackInitial: string
  readonly accountName: string | null
  readonly planLabel: string | null
  readonly windows: readonly PresentedQuotaWindow[]
  readonly balances: readonly PresentedBalanceRow[]
  /** Up to two representative remaining percentages for single or concentric dual rings. */
  readonly ringPercents: readonly number[]
  readonly tooltip: string
}

export interface OverviewPopoverPlacement {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly maxHeight: number
}

export interface AdapterTipPlacement {
  readonly left: number
  readonly width: number
  /** Distance from the viewport top when the tip opens below the badge. */
  readonly top?: number
  /** Distance from the viewport bottom when the tip opens above the badge. */
  readonly bottom?: number
}

interface AdapterTipTarget {
  readonly adapterId: string
  readonly placement: AdapterTipPlacement
}

export interface EnvironmentSubscriptionStripOptions {
  readonly rpc: CodingNsRpcClient
  readonly locale?: CodingNsLocale
  readonly getRefreshIntervalMins?: () => number
  readonly uiContext?: NativeUiWorkspaceContext
  readonly resolveHostId?: (sessionId?: string) => string
  readonly document?: Document
}

export interface EnvironmentSubscriptionStripController {
  refresh(force?: boolean): void
  dispose(): void
}

const STRIP_CSS = `
[${ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE}] {
  width: 100%;
  box-sizing: border-box;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid ${dshThemeColor.fieldBorder};
}
[${ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE}] .codingns-env-quota-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px;
  margin: 0 -6px;
  width: calc(100% + 12px);
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
  transition: background 140ms ease;
  box-sizing: border-box;
}
[${ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE}] .codingns-env-quota-trigger:hover,
[${ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE}] .codingns-env-quota-trigger[aria-expanded="true"] {
  background: ${dshThemeColor.hoverBackground};
}
[${ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE}] .codingns-env-quota-trigger:focus-visible {
  outline: 2px solid ${dshThemeColor.accent};
  outline-offset: 2px;
}
[${ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE}] .codingns-env-quota-rings {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  overflow-x: auto;
  scrollbar-width: none;
}
[${ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE}] .codingns-env-quota-rings::-webkit-scrollbar {
  display: none;
}
.codingns-env-quota-popover {
  box-sizing: border-box;
  font-family: inherit;
}
.codingns-env-quota-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: ${dshThemeColor.labelSecondary};
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.codingns-env-quota-refresh:hover:not(:disabled) {
  background: ${dshThemeColor.hoverBackground};
  color: ${dshThemeColor.labelPrimary};
}
.codingns-env-quota-refresh:focus-visible {
  outline: 2px solid ${dshThemeColor.accent};
  outline-offset: 2px;
}
.codingns-env-quota-refresh:disabled {
  opacity: 0.55;
  cursor: default;
}
.codingns-env-quota-refresh[data-busy="true"] svg {
  animation: codingnsEnvQuotaSpin 0.9s linear infinite;
}
@keyframes codingnsEnvQuotaSpin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .codingns-env-quota-refresh[data-busy="true"] svg {
    animation: none;
  }
}
`

function installStripStyles(dom: Document): void {
  if (dom.querySelector(`style[data-plugin-css="${ENVIRONMENT_SUBSCRIPTION_STYLE_ID}"]`) !== null) return
  const style = dom.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = ENVIRONMENT_SUBSCRIPTION_STYLE_ID
  style.textContent = STRIP_CSS
  ;(dom.head ?? dom.documentElement).appendChild(style)
}

/** Remaining-quota severity thresholds aligned with standard 70% warning / 90% critical usage bands. */
export function classifyQuotaSeverity(remainingPercent: number): QuotaSeverity {
  if (remainingPercent <= 10) return 'critical'
  if (remainingPercent <= 30) return 'warning'
  return 'healthy'
}

export function quotaToneColor(remainingPercent: number): string {
  const severity = classifyQuotaSeverity(remainingPercent)
  if (severity === 'critical') return 'var(--dsw-alias-state-error-primary, #dc2626)'
  if (severity === 'warning') return 'var(--dsw-alias-state-warning-primary, #d9822b)'
  return 'var(--dsw-alias-state-success-primary, #22a06b)'
}

/** Compact inline reset countdown (e.g., `58m`, `1d16h`, `4d21h`, or `即将重置` / `Resets soon`). */
export function formatCompactResetCountdown(
  resetsAtUnixSeconds: number | null,
  t: CodingNsTranslator,
  nowMs: number = Date.now(),
): string | null {
  if (resetsAtUnixSeconds === null || !Number.isFinite(resetsAtUnixSeconds) || resetsAtUnixSeconds <= 0) return null
  const deltaMs = resetsAtUnixSeconds * 1000 - nowMs
  if (deltaMs > MAX_COUNTDOWN_HORIZON_MS) return null
  if (deltaMs <= 60_000) return t('usage.overviewResetsSoon')
  const totalMinutes = Math.ceil(deltaMs / 60_000)
  if (totalMinutes >= 24 * 60) {
    const days = Math.floor(totalMinutes / (24 * 60))
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
    return hours > 0 ? `${days}d${hours}h` : `${days}d`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`
  return `${minutes}m`
}

/** Computes a non-clipping viewport placement anchored to the horizontal Environment strip. */
export function computeOverviewPopoverPosition(
  triggerRect: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number },
  viewportWidth: number,
  viewportHeight: number,
  popoverWidth: number = POPOVER_WIDTH,
  maxPopoverHeight: number = POPOVER_MAX_HEIGHT,
): OverviewPopoverPlacement {
  const safeViewportW = Math.max(240, viewportWidth)
  const safeViewportH = Math.max(240, viewportHeight)
  const width = Math.min(popoverWidth, safeViewportW - POPOVER_MARGIN * 2)
  const maxHeight = Math.min(maxPopoverHeight, safeViewportH - POPOVER_MARGIN * 2)

  // Prefer opening to the left of a right-docked Environment card when room allows (like Image 1).
  if (triggerRect.left >= width + POPOVER_MARGIN * 2) {
    const left = Math.max(POPOVER_MARGIN, Math.round(triggerRect.left - width - POPOVER_MARGIN))
    const preferredTop = Math.round(triggerRect.top - 12)
    const top = Math.max(
      POPOVER_MARGIN,
      Math.min(safeViewportH - Math.min(maxHeight, 360) - POPOVER_MARGIN, preferredTop),
    )
    return { left, top, width, maxHeight }
  }

  // Fallback: open below or above the Environment strip, clamped horizontally inside the viewport.
  const left = Math.max(
    POPOVER_MARGIN,
    Math.min(safeViewportW - width - POPOVER_MARGIN, Math.round(triggerRect.right - width)),
  )
  const roomBelow = safeViewportH - triggerRect.bottom - POPOVER_MARGIN
  if (roomBelow >= 220 || roomBelow >= triggerRect.top - POPOVER_MARGIN) {
    const top = Math.max(POPOVER_MARGIN, Math.round(triggerRect.bottom + 8))
    return { left, top, width, maxHeight: Math.max(160, Math.min(maxHeight, safeViewportH - top - POPOVER_MARGIN)) }
  }
  const availableAbove = Math.max(160, Math.min(maxHeight, triggerRect.top - POPOVER_MARGIN * 2))
  const top = Math.max(POPOVER_MARGIN, Math.round(triggerRect.top - availableAbove - 8))
  return { left, top, width, maxHeight: availableAbove }
}

/** Places the hover tip centered under a ring badge, flipping above it when the space below is tight. */
export function computeAdapterTipPlacement(
  badgeRect: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number },
  viewportWidth: number,
  viewportHeight: number,
  tipWidth: number = TIP_WIDTH,
): AdapterTipPlacement {
  const safeViewportW = Math.max(240, viewportWidth)
  const width = Math.min(tipWidth, safeViewportW - POPOVER_MARGIN * 2)
  const center = (badgeRect.left + badgeRect.right) / 2
  const left = Math.max(POPOVER_MARGIN, Math.min(safeViewportW - width - POPOVER_MARGIN, Math.round(center - width / 2)))
  const roomBelow = viewportHeight - badgeRect.bottom - TIP_GAP - POPOVER_MARGIN
  if (roomBelow >= TIP_FLIP_MIN_ROOM || roomBelow >= badgeRect.top) {
    return { left, width, top: Math.round(badgeRect.bottom + TIP_GAP) }
  }
  return { left, width, bottom: Math.round(viewportHeight - badgeRect.top + TIP_GAP) }
}

/** Projects one Host overview entry into normalized windows, balances, and ring percentages. */
export function presentAdapterOverview(
  entry: CliSubscriptionOverviewEntry,
  t: CodingNsTranslator,
): PresentedAdapterOverview | null {
  if (!hasDisplayableSubscriptionUsage(entry.usage)) return null
  const usage = entry.usage
  const visual = providerVisual(entry.adapterId, t)
  const displayName = visual.adapterId === null ? (entry.adapterName || entry.adapterId) : visual.displayName
  const iconUrl = usage.provider?.logoDataUrl?.trim()
    || providerIconUrl(entry.adapterId)
    || (usage.provider?.id ? providerIconUrl(usage.provider.id) : undefined)
    || visual.iconUrl
  const fallbackInitial = (displayName.trim()[0] ?? entry.adapterId[0] ?? '?').toUpperCase()
  const accountName = usage.accountName?.trim() || null
  const planLabel = resolvePlanBadge(usage)

  const windows: PresentedQuotaWindow[] = []
  const balances: PresentedBalanceRow[] = []

  if (usage.groups !== undefined && usage.groups.length > 0) {
    for (const group of usage.groups) {
      const groupName = formatGroupLabel(group, t)
      const ordered = orderGroupWindows(group.windows)
      for (const item of ordered) {
        const winLabel = formatGroupWindowShortLabel(item, t)
        windows.push({
          key: `group:${group.id}:${item.kind}:${item.label ?? ''}`,
          label: winLabel === '' ? groupName : `${groupName} · ${winLabel}`,
          remainingPercent: clampPercent(item.window.remainingPercent),
          resetsAt: item.window.resetsAt,
          kind: item.kind,
        })
      }
    }
  } else {
    if (usage.primary !== null) {
      const creditDetail = formatWindowCreditsDetail(usage.primary)
      const isCreditPool = usage.primary.windowDurationMins === null && creditDetail !== undefined
      windows.push({
        key: 'primary',
        label: isCreditPool
          ? t('usage.creditBalanceLabel')
          : formatFlatWindowLabel(usage.primary, t('usage.windowFiveHour'), t),
        remainingPercent: clampPercent(usage.primary.remainingPercent),
        resetsAt: usage.primary.resetsAt,
        kind: 'five-hour',
        ...(creditDetail === undefined ? {} : { detail: creditDetail }),
      })
    }
    if (usage.secondary !== null) {
      windows.push({
        key: 'secondary',
        label: formatFlatWindowLabel(usage.secondary, t('usage.windowWeekly'), t),
        remainingPercent: clampPercent(usage.secondary.remainingPercent),
        resetsAt: usage.secondary.resetsAt,
        kind: 'weekly',
      })
    }
    if (usage.monthly !== null) {
      windows.push({
        key: 'monthly',
        label: formatFlatWindowLabel(usage.monthly, t('usage.windowMonthly'), t),
        remainingPercent: clampPercent(usage.monthly.remainingPercent),
        resetsAt: usage.monthly.resetsAt,
        kind: 'monthly',
      })
    }
  }

  if (windows.length === 0) {
    if (usage.providerBalance !== undefined) {
      appendProviderBalancePresentation(usage.providerBalance, planLabel, windows, balances, t)
    } else if (usage.deepseek !== undefined) {
      appendDeepseekPresentation(usage.deepseek, balances, t)
    } else if (usage.sub2api !== undefined) {
      appendSub2ApiPresentation(usage.sub2api, balances, t)
    }
  }

  const resetCredits = usage.resetCredits ?? null
  if (resetCredits !== null && resetCredits.availableCount > 0) {
    balances.push({
      key: 'reset-credits',
      label: t('usage.resetCreditsLabel'),
      value: t('usage.resetCreditsCount', { count: resetCredits.availableCount }),
    })
  }

  if (windows.length === 0 && balances.length === 0) return null

  const ringPercents = pickRingPercents(windows)
  const identityParts = [planLabel, accountName].filter((part): part is string => part !== null)
  const tooltipHead = identityParts.length > 0 ? `${displayName} (${identityParts.join(' · ')})` : displayName
  const tooltipSummary = windows.length > 0
    ? windows.slice(0, 2).map((w) => `${w.label} ${formatWholePercent(w.remainingPercent)}%`).join(' · ')
    : balances.slice(0, 2).map((b) => `${b.label} ${b.value}`).join(' · ')

  return {
    adapterId: entry.adapterId,
    displayName,
    iconUrl,
    fallbackInitial,
    accountName,
    planLabel,
    windows,
    balances,
    ringPercents,
    tooltip: tooltipSummary === '' ? tooltipHead : `${tooltipHead} · ${tooltipSummary}`,
  }
}

const WINDOW_KIND_ORDER: readonly CliSubscriptionQuotaWindowKind[] = [
  'five-hour',
  'weekly',
  'monthly',
  'other',
]

const WINDOW_KIND_RANK: Readonly<Record<CliSubscriptionQuotaWindowKind, number>> = {
  'five-hour': 0,
  weekly: 1,
  monthly: 2,
  other: 3,
}

function pickRingPercents(windows: readonly PresentedQuotaWindow[]): readonly number[] {
  if (windows.length === 0) return []
  if (windows.length === 1) return [windows[0]!.remainingPercent]
  // Keep concentric ring slots aligned across every adapter: outer ring = shorter
  // window (e.g., 5h), inner ring = longer window (e.g., 7d/weekly). When multiple
  // groups share a window kind (e.g., Antigravity Gemini + Claude/GPT), pick the most
  // constrained remaining percentage within each kind rather than swapping outer/inner.
  const minByKind = new Map<CliSubscriptionQuotaWindowKind, number>()
  for (const win of windows) {
    const kind = win.kind ?? 'other'
    const prev = minByKind.get(kind)
    if (prev === undefined || win.remainingPercent < prev) {
      minByKind.set(kind, win.remainingPercent)
    }
  }
  const ordered: number[] = []
  for (const kind of WINDOW_KIND_ORDER) {
    const value = minByKind.get(kind)
    if (value !== undefined) {
      ordered.push(value)
      if (ordered.length === 2) break
    }
  }
  return ordered
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

function formatWholePercent(value: number): string {
  return String(Math.round(clampPercent(value)))
}

/** Formats raw upstream plan identifiers into clean subscription tier badges. */
export function formatOverviewPlanBadge(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  if (trimmed === '' || trimmed.toLowerCase() === 'unknown') return null
  const lower = trimmed.toLowerCase()
  if (lower === 'prolite') return 'Pro 5x'
  if (lower === 'max_5x' || lower === 'max-5x') return 'Max 5x'
  if (lower === 'max_20x' || lower === 'max-20x') return 'Max 20x'
  // Preserve non-ASCII (e.g. Chinese labels) or already mixed-case display names with spaces.
  if (/[^\x20-\x7e]/u.test(trimmed) || (trimmed.includes(' ') && /[A-Z]/u.test(trimmed))) {
    return trimmed
  }
  return trimmed
    .replace(/^individual[-_]/iu, '')
    .split(/[-_\s]+/u)
    .filter((token) => token !== '')
    .map((token) => (/^\d+x$/iu.test(token) ? token.toLowerCase() : `${token[0]!.toUpperCase()}${token.slice(1)}`))
    .join(' ')
}

function resolvePlanBadge(usage: CliSubscriptionUsage): string | null {
  const primary = formatOverviewPlanBadge(
    usage.planType?.trim() || usage.providerBalance?.planName?.trim() || usage.sub2api?.planName?.trim() || null,
  )
  const paid = formatOverviewPlanBadge(usage.paidPlanType)
  if (primary === null) return paid
  if (paid === null || paid.toLowerCase() === primary.toLowerCase()) return primary
  return `${primary} · ${paid}`
}

function formatWindowCreditsDetail(window: CliSubscriptionWindow): string | undefined {
  const remaining = window.remainingCredits
  const total = window.totalCredits
  if (remaining !== undefined && total !== undefined && Number.isFinite(remaining) && Number.isFinite(total) && total > 0) {
    return `${formatCompactNumber(remaining)} / ${formatCompactNumber(total)}`
  }
  return undefined
}

function formatGroupLabel(group: CliSubscriptionGroup, t: CodingNsTranslator): string {
  if (group.id === 'all-models') return t('usage.quotaGroupAllModels')
  if (group.id === 'gemini') return t('usage.quotaGroupGemini')
  if (group.id === 'third-party') return t('usage.quotaGroupThirdParty')
  return group.displayName
}

function formatGroupWindowShortLabel(entry: CliSubscriptionGroupWindow, t: CodingNsTranslator): string {
  if (entry.kind === 'five-hour') return t('usage.overviewWindowFiveHourShort')
  if (entry.kind === 'weekly') return t('usage.overviewWindowWeeklyShort')
  if (entry.kind === 'monthly') return t('usage.overviewWindowMonthlyShort')
  return entry.label?.trim() ?? ''
}

function orderGroupWindows(windows: readonly CliSubscriptionGroupWindow[]): readonly CliSubscriptionGroupWindow[] {
  return [...windows].sort((left, right) => WINDOW_KIND_RANK[left.kind] - WINDOW_KIND_RANK[right.kind])
}

function formatFlatWindowLabel(window: CliSubscriptionWindow, fallback: string, t: CodingNsTranslator): string {
  const mins = window.windowDurationMins
  if (mins === null || !Number.isFinite(mins) || mins <= 0) return fallback
  if (mins === 300) return t('usage.windowFiveHour')
  if (mins % (24 * 60) === 0) return t('usage.windowDays', { count: mins / (24 * 60) })
  if (mins % 60 === 0) return t('usage.windowHours', { count: mins / 60 })
  return t('usage.windowMinutes', { count: mins })
}

function appendProviderBalancePresentation(
  balance: ProviderBalanceUsage,
  planLabel: string | null,
  windows: PresentedQuotaWindow[],
  balances: PresentedBalanceRow[],
  t: CodingNsTranslator,
): void {
  const rawLabel = balance.planName?.trim() ?? ''
  const isDuplicatePlanLabel = rawLabel !== '' && planLabel !== null && rawLabel.toLowerCase() === planLabel.toLowerCase()
  const resolvedBarLabel = rawLabel !== '' && !isDuplicatePlanLabel ? rawLabel : t('usage.officialRemaining')
  const resolvedBalanceLabel = rawLabel !== '' && !isDuplicatePlanLabel ? rawLabel : t('usage.accountBalance')
  if (
    balance.remaining !== null
    && balance.total !== null
    && Number.isFinite(balance.remaining)
    && Number.isFinite(balance.total)
    && balance.total > 0
  ) {
    const remainingPercent = clampPercent((balance.remaining / balance.total) * 100)
    const unit = balance.unit ? ` ${balance.unit}` : ''
    windows.push({
      key: 'provider-balance',
      label: resolvedBarLabel,
      remainingPercent,
      resetsAt: normalizeExpiresAtUnixSeconds(balance.expiresAt),
      detail: `${formatCompactNumber(balance.remaining)} / ${formatCompactNumber(balance.total)}${unit}`,
      kind: 'other',
    })
    return
  }
  if (balance.remaining !== null && Number.isFinite(balance.remaining)) {
    balances.push({
      key: 'provider-balance',
      label: resolvedBalanceLabel,
      value: formatAmountWithUnit(balance.remaining, balance.unit),
    })
    return
  }
  if (balance.used !== null && Number.isFinite(balance.used)) {
    balances.push({
      key: 'provider-balance-used',
      label: t('usage.newApiUsed'),
      value: formatAmountWithUnit(balance.used, balance.unit),
    })
  }
}

function appendDeepseekPresentation(
  deepseek: DeepseekUsage,
  balances: PresentedBalanceRow[],
  t: CodingNsTranslator,
): void {
  const rows = deepseek.balances.length > 0 ? deepseek.balances : []
  if (rows.length === 0) {
    balances.push({
      key: 'deepseek-empty',
      label: t('usage.accountBalance'),
      value: deepseek.isAvailable === false ? t('usage.unavailable') : '--',
    })
    return
  }
  for (const item of rows) {
    balances.push({
      key: `deepseek-${item.currency}`,
      label: item.currency,
      value: formatCurrency(item.totalBalance, item.currency),
    })
  }
}

function appendSub2ApiPresentation(
  sub2api: Sub2ApiUsage,
  balances: PresentedBalanceRow[],
  t: CodingNsTranslator,
): void {
  balances.push({
    key: 'sub2api-balance',
    label: t('usage.accountBalance'),
    value: formatAmountWithUnit(sub2api.balance, sub2api.unit),
  })
  if (Number.isFinite(sub2api.today.cost) && sub2api.today.cost > 0) {
    balances.push({
      key: 'sub2api-today',
      label: t('usage.statTodayCost'),
      value: formatAmountWithUnit(sub2api.today.cost, sub2api.unit),
    })
  }
}

function normalizeExpiresAtUnixSeconds(value: number | string | null | undefined): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return value > 1e11 ? Math.floor(value / 1000) : Math.floor(value)
  }
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/u, '')
}

function formatAmountWithUnit(amount: number, unit: string | null | undefined): string {
  const trimmed = (unit ?? '').trim()
  const formatted = formatCompactNumber(amount)
  if (trimmed === '$' || trimmed === 'USD') return `$${amount.toFixed(2)}`
  if (trimmed === '¥' || trimmed === 'CNY' || trimmed === 'RMB') return `¥${amount.toFixed(2)}`
  return trimmed === '' ? formatted : `${formatted} ${trimmed}`
}

function formatCurrency(amount: number, currency: string): string {
  const code = currency.trim().toUpperCase()
  if (code === 'CNY' || code === 'RMB') return `¥${amount.toFixed(2)}`
  if (code === 'USD') return `$${amount.toFixed(2)}`
  return `${amount.toFixed(2)} ${code}`.trim()
}

/** Circular ring badge representing one adapter's remaining quota (single or concentric dual rings). */
function AdapterRingBadge({
  item,
  onTipEnter,
  onTipLeave,
}: {
  readonly item: PresentedAdapterOverview
  readonly onTipEnter?: (adapterId: string, badge: HTMLElement) => void
  readonly onTipLeave?: (adapterId: string) => void
}): ReactElement {
  const size = 28
  const center = size / 2
  const outerR = 12.2
  const innerR = 9.3
  const hasDual = item.ringPercents.length >= 2
  const hasSingle = item.ringPercents.length === 1
  const outerPercent = item.ringPercents[0]
  const innerPercent = item.ringPercents[1]
  const iconSize = hasDual ? 13 : 15

  return createElement('span', {
    className: 'codingns-env-quota-badge',
    'aria-label': item.tooltip,
    'data-adapter-id': item.adapterId,
    style: ringBadgeStyle,
    onPointerEnter: (event: { readonly pointerType?: string; readonly currentTarget: HTMLElement }) => {
      if (event.pointerType === 'touch') return
      onTipEnter?.(item.adapterId, event.currentTarget)
    },
    onPointerLeave: () => onTipLeave?.(item.adapterId),
  },
    createElement('svg', {
      width: size,
      height: size,
      viewBox: `0 0 ${size} ${size}`,
      'aria-hidden': true,
      style: ringSvgStyle,
    },
      hasDual && outerPercent !== undefined && innerPercent !== undefined
        ? [
            renderSvgRingTrack('outer-track', center, outerR, 2.0),
            renderSvgRingArc('outer-arc', center, outerR, 2.0, outerPercent),
            renderSvgRingTrack('inner-track', center, innerR, 1.5),
            renderSvgRingArc('inner-arc', center, innerR, 1.5, innerPercent),
          ]
        : hasSingle && outerPercent !== undefined
          ? [
              renderSvgRingTrack('single-track', center, outerR, 2.2),
              renderSvgRingArc('single-arc', center, outerR, 2.2, outerPercent),
            ]
          : renderSvgRingTrack('neutral-track', center, outerR, 1.8, 'rgba(127, 127, 127, 0.30)'),
    ),
    item.iconUrl !== undefined
      ? createElement('img', {
          src: item.iconUrl,
          alt: '',
          width: iconSize,
          height: iconSize,
          style: {
            width: iconSize,
            height: iconSize,
            borderRadius: '50%',
            objectFit: 'contain',
            position: 'relative',
            zIndex: 1,
            pointerEvents: 'none',
          },
        })
      : createElement('span', {
          'aria-hidden': true,
          style: {
            position: 'relative',
            zIndex: 1,
            fontSize: uiFontSize(10),
            fontWeight: 600,
            lineHeight: 1,
            color: dshThemeColor.labelPrimary,
          },
        }, item.fallbackInitial),
  )
}

function renderSvgRingTrack(
  key: string,
  center: number,
  radius: number,
  strokeWidth: number,
  stroke: string = 'rgba(127, 127, 127, 0.16)',
): ReactElement {
  return createElement('circle', {
    key,
    cx: center,
    cy: center,
    r: radius,
    fill: 'none',
    stroke,
    strokeWidth,
  })
}

function renderSvgRingArc(
  key: string,
  center: number,
  radius: number,
  strokeWidth: number,
  remainingPercent: number,
): ReactElement {
  const clamped = clampPercent(remainingPercent)
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - clamped / 100)
  return createElement('circle', {
    key,
    cx: center,
    cy: center,
    r: radius,
    fill: 'none',
    stroke: quotaToneColor(clamped),
    strokeWidth,
    strokeLinecap: 'round',
    strokeDasharray: `${circumference.toFixed(2)}`,
    strokeDashoffset: `${dashOffset.toFixed(2)}`,
    transform: `rotate(-90 ${center} ${center})`,
  })
}

function RefreshIcon(): ReactElement {
  return createElement('svg', {
    width: 14,
    height: 14,
    viewBox: '0 0 20 20',
    fill: 'none',
    'aria-hidden': true,
  },
    createElement('path', {
      d: 'M16 8.5A6.2 6.2 0 1 0 16.1 12',
      stroke: 'currentColor',
      strokeWidth: 1.65,
      strokeLinecap: 'round',
    }),
    createElement('path', {
      d: 'M16 4.5v4h-4',
      stroke: 'currentColor',
      strokeWidth: 1.65,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

function ChevronIcon({ expanded }: { readonly expanded: boolean }): ReactElement {
  return createElement('svg', {
    width: 12,
    height: 12,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': true,
    style: {
      flex: 'none',
      color: dshThemeColor.labelTertiary,
      transform: expanded ? 'rotate(90deg)' : 'none',
      transition: 'transform 140ms ease',
    },
  },
    createElement('path', {
      d: 'M6 3.5L10.5 8L6 12.5',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

/** Lightweight hover card showing just one subscription; never takes pointer events itself. */
export function AdapterHoverTip({
  item,
  placement,
  nowMs,
  t,
}: {
  readonly item: PresentedAdapterOverview
  readonly placement: AdapterTipPlacement
  readonly nowMs: number
  readonly t: CodingNsTranslator
}): ReactElement {
  return createElement('div', {
    className: 'codingns-env-quota-tip',
    role: 'tooltip',
    'data-quota-tip': item.adapterId,
    style: {
      ...tipSurfaceStyle,
      left: placement.left,
      width: placement.width,
      ...(placement.top === undefined ? {} : { top: placement.top }),
      ...(placement.bottom === undefined ? {} : { bottom: placement.bottom }),
    },
  },
    createElement(AdapterOverviewSection, { item, variant: 'tip', nowMs, t }),
  )
}

/** One adapter's identity, quota windows, and balances; shared by the full popover and the hover tip. */
function AdapterOverviewSection({
  item,
  variant,
  nowMs,
  t,
}: {
  readonly item: PresentedAdapterOverview
  readonly variant: 'first' | 'following' | 'tip'
  readonly nowMs: number
  readonly t: CodingNsTranslator
}): ReactElement {
  return createElement('section', {
    'data-quota-adapter': item.adapterId,
    style: variant === 'tip' ? adapterTipSectionStyle : variant === 'first' ? adapterSectionFirstStyle : adapterSectionStyle,
  },
    createElement('div', { style: adapterHeadingRowStyle },
      item.iconUrl !== undefined
        ? createElement('img', {
            src: item.iconUrl,
            alt: '',
            width: 17,
            height: 17,
            style: adapterHeadingIconStyle,
          })
        : createElement('span', { 'aria-hidden': true, style: adapterHeadingFallbackIconStyle }, item.fallbackInitial),
      createElement('div', { style: adapterHeadingMetaStyle },
        createElement('div', { style: adapterHeadingTitleLineStyle },
          createElement('strong', { style: adapterHeadingNameStyle }, item.displayName),
          item.planLabel !== null && createElement('span', {
            'data-quota-plan': item.planLabel,
            title: item.planLabel,
            style: adapterHeadingPlanBadgeStyle,
          }, item.planLabel),
        ),
        item.accountName !== null && createElement('div', {
          'data-quota-account': item.accountName,
          title: item.accountName,
          style: adapterHeadingAccountStyle,
        }, item.accountName),
      ),
    ),
    ...item.windows.map((window) => {
      const countdown = formatCompactResetCountdown(window.resetsAt, t, nowMs)
      const severity = classifyQuotaSeverity(window.remainingPercent)
      const percentColor = severity === 'healthy' ? dshThemeColor.labelPrimary : quotaToneColor(window.remainingPercent)
      const percentText = `${formatWholePercent(window.remainingPercent)}%`
      return createElement('div', { key: window.key, style: windowItemStyle },
        createElement('div', { style: windowLabelRowStyle },
          createElement('span', { style: windowLabelGroupStyle },
            createElement('span', { style: windowNameStyle }, window.label),
            countdown !== null && createElement('span', { style: windowCountdownStyle }, countdown),
            countdown === null && window.detail !== undefined && createElement('span', { style: windowCountdownStyle }, window.detail),
          ),
          createElement('span', { style: { ...windowPercentStyle, color: percentColor } }, percentText),
        ),
        createElement('div', {
          role: 'progressbar',
          'aria-label': t('usage.windowRemaining', { label: window.label, percent: formatWholePercent(window.remainingPercent) }),
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': Math.round(window.remainingPercent),
          style: progressTrackStyle,
        },
          createElement('span', {
            style: {
              ...progressFillStyle,
              width: `${clampPercent(window.remainingPercent)}%`,
              background: quotaToneColor(window.remainingPercent),
            },
          }),
        ),
      )
    }),
    ...item.balances.map((balance) => createElement('div', { key: balance.key, style: balanceRowStyle },
      createElement('span', { style: windowNameStyle }, balance.label),
      createElement('strong', { style: balanceValueStyle }, balance.value),
    )),
  )
}

export function EnvironmentSubscriptionPopover({
  items,
  refreshing,
  nowMs,
  t,
  placement,
  popoverRef,
  onRefresh,
}: {
  readonly items: readonly PresentedAdapterOverview[]
  readonly refreshing: boolean
  readonly nowMs: number
  readonly t: CodingNsTranslator
  readonly placement: OverviewPopoverPlacement
  readonly popoverRef?: { current: HTMLDivElement | null }
  readonly onRefresh: () => void
}): ReactElement {
  return createElement('div', {
    ref: popoverRef,
    className: 'codingns-env-quota-popover',
    role: 'dialog',
    'aria-label': t('usage.overviewTitle'),
    style: {
      ...popoverSurfaceStyle,
      left: placement.left,
      top: placement.top,
      width: placement.width,
      maxHeight: placement.maxHeight,
    },
  },
    createElement('div', { style: popoverHeaderStyle },
      createElement('div', { style: popoverHeaderTitleGroupStyle },
        createElement('strong', { style: popoverTitleStyle }, t('usage.overviewTitle')),
        createElement('span', { style: popoverSubtitleStyle }, t('usage.overviewRemainingTag')),
      ),
      createElement('button', {
        type: 'button',
        className: 'codingns-env-quota-refresh',
        disabled: refreshing,
        'data-busy': refreshing ? 'true' : 'false',
        'aria-label': t('usage.overviewRefresh'),
        title: t('usage.overviewRefresh'),
        onClick: onRefresh,
      }, createElement(RefreshIcon, undefined)),
    ),
    createElement('div', { style: popoverBodyStyle },
      items.length === 0
        ? createElement('div', { style: popoverEmptyStyle }, t('usage.overviewEmpty'))
        : items.map((item, index) => createElement(AdapterOverviewSection, {
            key: item.adapterId,
            item,
            variant: index === 0 ? 'first' : 'following',
            nowMs,
            t,
          })),
    ),
  )
}

export interface OverviewStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

function resolveBrowserStorage(dom?: Document): OverviewStorageLike | null {
  try {
    const candidate = dom?.defaultView?.localStorage ?? (typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined)
    if (candidate !== undefined && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function') {
      return candidate
    }
  } catch {
    // Restricted storage contexts (private browsing / Node tests) safely skip persistence.
  }
  return null
}

/** Reads the last persisted multi-adapter overview snapshot from localStorage. */
export function readCachedOverviewSnapshot(
  storage: OverviewStorageLike | null,
  cacheKey: string = ENVIRONMENT_SUBSCRIPTION_CACHE_KEY,
): CliSubscriptionOverviewSnapshot | null {
  if (storage === null) return null
  try {
    const raw = storage.getItem(cacheKey)
    if (raw === null || raw.trim() === '') return null
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (!Array.isArray(record.entries)) return null
    const entries: CliSubscriptionOverviewEntry[] = []
    const seen = new Set<string>()
    for (const item of record.entries) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const candidate = item as Record<string, unknown>
      const adapterId = typeof candidate.adapterId === 'string' ? candidate.adapterId.trim() : ''
      const adapterName = typeof candidate.adapterName === 'string' ? candidate.adapterName.trim() : adapterId
      const usage = candidate.usage as CliSubscriptionUsage | null | undefined
      if (adapterId === '' || seen.has(adapterId) || !hasDisplayableSubscriptionUsage(usage)) continue
      seen.add(adapterId)
      entries.push({ adapterId, adapterName: adapterName || adapterId, usage })
    }
    if (entries.length === 0) return null
    const capturedAt = typeof record.capturedAt === 'string' && record.capturedAt.trim() !== ''
      ? record.capturedAt
      : new Date().toISOString()
    return { entries, capturedAt }
  } catch {
    return null
  }
}

/** Persists the current overview snapshot to localStorage (or clears it when empty). */
export function writeCachedOverviewSnapshot(
  snapshot: CliSubscriptionOverviewSnapshot | null,
  storage: OverviewStorageLike | null,
  cacheKey: string = ENVIRONMENT_SUBSCRIPTION_CACHE_KEY,
): void {
  if (storage === null) return
  try {
    if (snapshot === null || snapshot.entries.length === 0) {
      storage.removeItem?.(cacheKey)
      return
    }
    storage.setItem(cacheKey, JSON.stringify(snapshot))
  } catch {
    // Ignore storage quota or restricted context failures.
  }
}

function stableUsageSignature(entry: CliSubscriptionOverviewEntry): string {
  const { capturedAt: _ignored, ...rest } = entry.usage
  return JSON.stringify([entry.adapterId, entry.adapterName, rest])
}

/** Structural comparison ignoring volatile capturedAt so unchanged refreshes avoid re-renders. */
export function areOverviewEntriesEquivalent(
  left: CliSubscriptionOverviewEntry,
  right: CliSubscriptionOverviewEntry,
): boolean {
  if (left === right) return true
  if (left.adapterId !== right.adapterId || left.adapterName !== right.adapterName) return false
  return stableUsageSignature(left) === stableUsageSignature(right)
}

function orderEntriesByCandidates(
  entries: readonly CliSubscriptionOverviewEntry[],
  candidateIds: readonly string[],
): CliSubscriptionOverviewEntry[] {
  if (candidateIds.length === 0) return [...entries]
  const order = new Map<string, number>(candidateIds.map((id, index) => [id, index]))
  return [...entries].sort((left, right) => {
    const leftIdx = order.get(left.adapterId) ?? Number.MAX_SAFE_INTEGER
    const rightIdx = order.get(right.adapterId) ?? Number.MAX_SAFE_INTEGER
    if (leftIdx !== rightIdx) return leftIdx - rightIdx
    return left.adapterId.localeCompare(right.adapterId)
  })
}

/** Removes cached entries whose adapter is no longer enabled/installed and aligns canonical order. */
export function pruneOverviewEntries(
  prev: CliSubscriptionOverviewSnapshot | null,
  candidateIds: readonly string[],
): CliSubscriptionOverviewSnapshot | null {
  if (prev === null || prev.entries.length === 0) return prev
  const allowed = new Set(candidateIds)
  const filtered = orderEntriesByCandidates(
    prev.entries.filter((entry) => allowed.has(entry.adapterId)),
    candidateIds,
  )
  if (
    filtered.length === prev.entries.length
    && filtered.every((entry, index) => entry === prev.entries[index])
  ) {
    return prev
  }
  return {
    entries: filtered,
    capturedAt: prev.capturedAt,
  }
}

/**
 * Incrementally merges a single adapter's refresh result into the cached snapshot.
 *
 * - `'error'` and `'empty'` preserve an existing cached entry for an enabled candidate so
 *   transient upstream rate limits (e.g. Anthropic HTTP 429) or timeouts never wipe the card;
 *   disabled/uninstalled adapters are removed by `pruneOverviewEntries`.
 * - `'ok'` updates only the changed adapter in place while preserving object identity for unchanged rows.
 */
export function mergeOverviewAdapterResult(
  prev: CliSubscriptionOverviewSnapshot | null,
  result: CliSubscriptionOverviewAdapterResult,
  candidateIds: readonly string[],
): CliSubscriptionOverviewSnapshot | null {
  if (result.status === 'error') return prev
  const prevEntries = prev?.entries ?? []
  const existingIndex = prevEntries.findIndex((item) => item.adapterId === result.adapterId)

  if (result.status === 'empty' || result.entry === null || !hasDisplayableSubscriptionUsage(result.entry.usage)) {
    return prev
  }

  const incoming = result.entry
  if (existingIndex !== -1 && areOverviewEntriesEquivalent(prevEntries[existingIndex]!, incoming)) {
    return prev
  }

  const replaced = existingIndex === -1
    ? [...prevEntries, incoming]
    : prevEntries.map((item, index) => (index === existingIndex ? incoming : item))
  const ordered = orderEntriesByCandidates(replaced, candidateIds)
  return {
    entries: ordered,
    capturedAt: result.capturedAt,
  }
}

/** Flicker-free merge for full-snapshot responses (backward compatibility with older Hosts). */
export function mergeFullOverviewSnapshot(
  prev: CliSubscriptionOverviewSnapshot | null,
  next: CliSubscriptionOverviewSnapshot,
): CliSubscriptionOverviewSnapshot {
  const prevMap = new Map<string, CliSubscriptionOverviewEntry>(
    (prev?.entries ?? []).map((entry) => [entry.adapterId, entry]),
  )
  let changed = prev === null || prev.entries.length !== next.entries.length
  const entries = next.entries.map((incoming, index) => {
    const existing = prevMap.get(incoming.adapterId)
    if (existing !== undefined && areOverviewEntriesEquivalent(existing, incoming)) {
      if (prev?.entries[index] !== existing) changed = true
      return existing
    }
    changed = true
    return incoming
  })
  if (!changed && prev !== null) return prev
  return {
    entries,
    capturedAt: next.capturedAt,
  }
}

export function EnvironmentSubscriptionOverview({
  rpc,
  locale,
  getRefreshIntervalMins,
  hostEl,
  dom,
  storage,
  resolveHostId,
  subscribeHostChange,
  onVisibilityChange,
  registerExternalRefresh,
  registerExternalSyncHost,
}: {
  readonly rpc: CodingNsRpcClient
  readonly locale?: CodingNsLocale
  readonly getRefreshIntervalMins?: () => number
  readonly hostEl: HTMLElement
  readonly dom: Document
  readonly storage?: OverviewStorageLike | null
  readonly resolveHostId?: (sessionId?: string) => string
  readonly subscribeHostChange?: (listener: () => void) => () => void
  readonly onVisibilityChange?: (visible: boolean) => void
  readonly registerExternalRefresh?: (fn: ((force?: boolean) => void) | null) => void
  readonly registerExternalSyncHost?: (fn: (() => void) | null) => void
}): ReactElement | null {
  const t = useCodingNsTranslator(locale ?? FALLBACK_LOCALE)
  const resolvedStorage = storage === undefined ? resolveBrowserStorage(dom) : storage
  const resolveActiveHostId = useCallback((): string => {
    const activeSessionId = detectActiveDshSessionId(dom)
    return resolveHostId !== undefined
      ? resolveHostId(activeSessionId)
      : resolveEnvironmentSubscriptionHostId(activeSessionId, { document: dom })
  }, [dom, resolveHostId])

  const initialHostIdRef = useRef<string | null>(null)
  if (initialHostIdRef.current === null) {
    initialHostIdRef.current = resolveActiveHostId()
  }
  const initialHostId = initialHostIdRef.current
  const initialCacheKey = environmentSubscriptionCacheKey(initialHostId)
  const hostIdRef = useRef(initialHostId)
  const cacheKeyRef = useRef(initialCacheKey)
  const [snapshot, setSnapshot] = useState<CliSubscriptionOverviewSnapshot | null>(() =>
    readCachedOverviewSnapshot(resolvedStorage, initialCacheKey),
  )
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const loadedHostRef = useRef<string | null>(snapshot !== null ? initialHostId : null)
  const lastVerifiedAtRef = useRef<Map<string, number>>(
    snapshot !== null && Number.isFinite(Date.parse(snapshot.capturedAt))
      ? new Map([[initialHostId, Date.parse(snapshot.capturedAt)]])
      : new Map(),
  )
  const inFlightHostRef = useRef<string | null>(null)
  const [open, setOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [placement, setPlacement] = useState<OverviewPopoverPlacement>(() => ({
    left: POPOVER_MARGIN,
    top: POPOVER_MARGIN,
    width: POPOVER_WIDTH,
    maxHeight: POPOVER_MAX_HEIGHT,
  }))
  const [tipTarget, setTipTarget] = useState<AdapterTipTarget | null>(null)
  const tipTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const requestIdRef = useRef(0)
  const disposedRef = useRef(false)

  const items: PresentedAdapterOverview[] = []
  if (snapshot !== null) {
    for (const entry of snapshot.entries) {
      const presented = presentAdapterOverview(entry, t)
      if (presented !== null) items.push(presented)
    }
  }
  const hasItems = items.length > 0

  useEffect(() => {
    hostEl.hidden = !hasItems
    hostEl.style.display = hasItems ? '' : 'none'
    if (!hasItems) setOpen(false)
    onVisibilityChange?.(hasItems)
  }, [hasItems, hostEl, onVisibilityChange])

  const commitSnapshotUpdate = useCallback((
    targetCacheKey: string,
    updater: (prev: CliSubscriptionOverviewSnapshot | null) => CliSubscriptionOverviewSnapshot | null,
  ): void => {
    setSnapshot((prev) => {
      const next = updater(prev)
      if (next === prev) return prev
      snapshotRef.current = next
      writeCachedOverviewSnapshot(next, resolvedStorage, targetCacheKey)
      return next
    })
  }, [resolvedStorage])

  const isSnapshotFreshForInterval = useCallback((
    hostId: string,
    candidate: CliSubscriptionOverviewSnapshot | null,
  ): boolean => {
    if (candidate === null || candidate.entries.length === 0) return false
    const mins = getRefreshIntervalMins?.() ?? DEFAULT_REFRESH_INTERVAL_MINS
    const parsedCaptured = Date.parse(candidate.capturedAt)
    const verifiedAt = lastVerifiedAtRef.current.get(hostId)
    const latestMs = Number.isFinite(parsedCaptured)
      ? Math.max(parsedCaptured, verifiedAt ?? 0)
      : (verifiedAt ?? Number.NaN)
    return isSubscriptionUsageFresh(latestMs, Date.now(), mins)
  }, [getRefreshIntervalMins])

  const loadOverview = useCallback((force: boolean = false, explicitHostId?: string): void => {
    const id = ++requestIdRef.current
    const targetHostId = explicitHostId ?? resolveActiveHostId()
    const targetCacheKey = environmentSubscriptionCacheKey(targetHostId)
    if (hostIdRef.current !== targetHostId || cacheKeyRef.current !== targetCacheKey) {
      hostIdRef.current = targetHostId
      cacheKeyRef.current = targetCacheKey
      const cached = readCachedOverviewSnapshot(resolvedStorage, targetCacheKey)
      snapshotRef.current = cached
      setSnapshot(cached)
      loadedHostRef.current = cached !== null ? targetHostId : null
    }
    inFlightHostRef.current = targetHostId
    if (force) {
      setRefreshing(true)
    }
    void (async () => {
      try {
        const discovery = await callCliRpc<CliSubscriptionOverviewCandidatesResult | CliSubscriptionOverviewSnapshot>(
          rpc,
          'subscription/overview',
          subscriptionOverviewPayload(dom, { mode: 'candidates' }),
        )
        if (disposedRef.current || requestIdRef.current !== id) return

        // Older Host fallback: returned a full snapshot instead of candidates list.
        if (discovery !== null && typeof discovery === 'object' && 'entries' in discovery && Array.isArray(discovery.entries)) {
          loadedHostRef.current = targetHostId
          const verifiedMs = Date.now()
          lastVerifiedAtRef.current.set(targetHostId, verifiedMs)
          commitSnapshotUpdate(targetCacheKey, (prev) => mergeFullOverviewSnapshot(prev, discovery))
          if (snapshotRef.current !== null) {
            writeCachedOverviewSnapshot(
              { ...snapshotRef.current, capturedAt: new Date(verifiedMs).toISOString() },
              resolvedStorage,
              targetCacheKey,
            )
          }
          return
        }

        const candidates = discovery !== null && typeof discovery === 'object' && 'candidates' in discovery && Array.isArray(discovery.candidates)
          ? discovery.candidates
          : []
        const candidateIds = candidates.map((candidate) => candidate.id)

        // Prune adapters that were disabled/uninstalled while keeping all remaining rows intact.
        commitSnapshotUpdate(targetCacheKey, (prev) => pruneOverviewEntries(prev, candidateIds))
        loadedHostRef.current = targetHostId

        if (candidates.length === 0) {
          lastVerifiedAtRef.current.set(targetHostId, Date.now())
          return
        }

        let anySucceeded = false
        // Query every candidate independently and merge each result incrementally as it arrives.
        await Promise.allSettled(
          candidates.map(async (candidate) => {
            try {
              const result = await callCliRpc<CliSubscriptionOverviewAdapterResult>(
                rpc,
                'subscription/overview',
                subscriptionOverviewPayload(dom, {
                  adapterId: candidate.id,
                  adapterName: candidate.name,
                  ...(force ? { refresh: true } : {}),
                }),
              )
              if (disposedRef.current || requestIdRef.current !== id) return
              if (result !== null && typeof result === 'object' && typeof result.status === 'string') {
                if (result.status === 'ok') anySucceeded = true
                commitSnapshotUpdate(targetCacheKey, (prev) => mergeOverviewAdapterResult(prev, result, candidateIds))
              }
            } catch {
              // Keep cached entry on transient single-adapter RPC failure.
            }
          }),
        )
        if (!disposedRef.current && requestIdRef.current === id && anySucceeded) {
          const verifiedMs = Date.now()
          lastVerifiedAtRef.current.set(targetHostId, verifiedMs)
          if (snapshotRef.current !== null && snapshotRef.current.entries.length > 0) {
            writeCachedOverviewSnapshot(
              { ...snapshotRef.current, capturedAt: new Date(verifiedMs).toISOString() },
              resolvedStorage,
              targetCacheKey,
            )
          }
        }
      } catch {
        // Keep cached snapshot intact on transient discovery failure.
      } finally {
        if (inFlightHostRef.current === targetHostId && requestIdRef.current === id) {
          inFlightHostRef.current = null
        }
        if (!disposedRef.current && requestIdRef.current === id) {
          setRefreshing(false)
        }
      }
    })()
  }, [commitSnapshotUpdate, dom, resolveActiveHostId, resolvedStorage, rpc])

  const syncHostScope = useCallback((): void => {
    const nextHostId = resolveActiveHostId()
    const nextCacheKey = environmentSubscriptionCacheKey(nextHostId)
    const mins = getRefreshIntervalMins?.() ?? DEFAULT_REFRESH_INTERVAL_MINS

    if (hostIdRef.current === nextHostId && cacheKeyRef.current === nextCacheKey) {
      // Switching sessions on the same Host must never clear rings or force upstream fetches.
      if (loadedHostRef.current === nextHostId && snapshotRef.current !== null) {
        if (!Number.isFinite(mins) || mins <= 0 || isSnapshotFreshForInterval(nextHostId, snapshotRef.current)) {
          return
        }
      }
      if (inFlightHostRef.current === nextHostId) return
      loadOverview(false, nextHostId)
      return
    }

    // Active session moved to a different Host: swap immediately to that Host's cached snapshot.
    hostIdRef.current = nextHostId
    cacheKeyRef.current = nextCacheKey
    const cached = readCachedOverviewSnapshot(resolvedStorage, nextCacheKey)
    snapshotRef.current = cached
    setSnapshot(cached)
    loadedHostRef.current = cached !== null ? nextHostId : null

    if (cached !== null && isSnapshotFreshForInterval(nextHostId, cached)) {
      requestIdRef.current += 1
      inFlightHostRef.current = null
      setRefreshing(false)
      return
    }
    loadOverview(false, nextHostId)
  }, [getRefreshIntervalMins, isSnapshotFreshForInterval, loadOverview, resolveActiveHostId, resolvedStorage])

  useEffect(() => {
    disposedRef.current = false
    registerExternalRefresh?.((force = false) => loadOverview(force))
    registerExternalSyncHost?.(() => syncHostScope())
    if (!isSnapshotFreshForInterval(hostIdRef.current, snapshotRef.current)) {
      loadOverview(false, hostIdRef.current)
    }
    const unsubscribeCatalog = subscribeAdapterCatalogChanged(rpc, () => {
      loadOverview(false)
    })
    const unsubscribeHost = subscribeHostChange?.(() => {
      syncHostScope()
    })
    return () => {
      disposedRef.current = true
      registerExternalRefresh?.(null)
      registerExternalSyncHost?.(null)
      unsubscribeCatalog()
      unsubscribeHost?.()
    }
  }, [isSnapshotFreshForInterval, loadOverview, registerExternalRefresh, registerExternalSyncHost, rpc, subscribeHostChange, syncHostScope])

  useEffect(() => {
    const mins = getRefreshIntervalMins?.() ?? DEFAULT_REFRESH_INTERVAL_MINS
    if (!Number.isFinite(mins) || mins <= 0) return
    const timer = globalThis.setInterval(() => {
      if (dom.visibilityState === 'hidden') return
      loadOverview(false)
    }, mins * 60_000)
    return () => globalThis.clearInterval(timer)
  }, [dom, getRefreshIntervalMins, loadOverview])

  const clearTipTimer = useCallback((): void => {
    if (tipTimerRef.current === null) return
    globalThis.clearTimeout(tipTimerRef.current)
    tipTimerRef.current = null
  }, [])

  const handleTipEnter = useCallback((adapterId: string, badge: HTMLElement): void => {
    clearTipTimer()
    tipTimerRef.current = globalThis.setTimeout(() => {
      tipTimerRef.current = null
      const win = dom.defaultView
      const viewW = win?.innerWidth || dom.documentElement?.clientWidth || 1280
      const viewH = win?.innerHeight || dom.documentElement?.clientHeight || 800
      setNowMs(Date.now())
      setTipTarget({ adapterId, placement: computeAdapterTipPlacement(badge.getBoundingClientRect(), viewW, viewH) })
    }, TIP_SHOW_DELAY_MS)
  }, [clearTipTimer, dom])

  const handleTipLeave = useCallback((adapterId: string): void => {
    clearTipTimer()
    setTipTarget((current) => (current !== null && current.adapterId === adapterId ? null : current))
  }, [clearTipTimer])

  useEffect(() => clearTipTimer, [clearTipTimer])

  useEffect(() => {
    if (!open) return
    clearTipTimer()
    setTipTarget(null)
  }, [open, clearTipTimer])

  const updatePlacement = useCallback((): void => {
    const trigger = triggerRef.current
    if (trigger === null) return
    const rect = trigger.getBoundingClientRect()
    const win = dom.defaultView
    const viewW = win?.innerWidth || dom.documentElement?.clientWidth || 1280
    const viewH = win?.innerHeight || dom.documentElement?.clientHeight || 800
    setPlacement(computeOverviewPopoverPosition(rect, viewW, viewH))
  }, [dom])

  useEffect(() => {
    if (!open) return
    updatePlacement()
    setNowMs(Date.now())
    const clockTimer = globalThis.setInterval(() => setNowMs(Date.now()), 60_000)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      setOpen(false)
    }
    const stopLayout = watchAnchorLayout(() => triggerRef.current, updatePlacement, dom.defaultView)
    dom.addEventListener('keydown', onKeyDown)
    dom.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      globalThis.clearInterval(clockTimer)
      dom.removeEventListener('keydown', onKeyDown)
      dom.removeEventListener('pointerdown', onPointerDown, true)
      stopLayout()
    }
  }, [dom, open, updatePlacement])

  if (!hasItems) return null

  const portalTarget = dom.body ?? dom.documentElement
  const tipItem = !open && tipTarget !== null ? items.find((item) => item.adapterId === tipTarget.adapterId) : undefined
  const tip = tipItem !== undefined && tipTarget !== null
    ? createElement(AdapterHoverTip, { item: tipItem, placement: tipTarget.placement, nowMs, t })
    : null
  const popover = open
    ? createElement(EnvironmentSubscriptionPopover, {
        items,
        refreshing,
        nowMs,
        t,
        placement,
        popoverRef,
        onRefresh: () => loadOverview(true),
      })
    : null

  return createElement('div', { style: stripContainerStyle },
    createElement('button', {
      ref: triggerRef,
      type: 'button',
      className: 'codingns-env-quota-trigger',
      'aria-label': t('usage.overviewTriggerLabel'),
      'aria-expanded': open,
      onClick: () => {
        if (!open) updatePlacement()
        setOpen((value) => !value)
      },
    },
      createElement('span', { className: 'codingns-env-quota-rings' },
        ...items.map((item) => createElement(AdapterRingBadge, {
          key: item.adapterId,
          item,
          onTipEnter: handleTipEnter,
          onTipLeave: handleTipLeave,
        })),
      ),
      createElement(ChevronIcon, { expanded: open }),
    ),
    popover !== null && portalTarget !== null && createPortal(popover, portalTarget),
    tip !== null && portalTarget !== null && createPortal(tip, portalTarget),
  )
}

function isInsideOverviewPopover(target: Node): boolean {
  let cursor: Node | null = target
  while (cursor !== null) {
    if (
      'classList' in cursor
      && (cursor as HTMLElement).classList !== undefined
      && (cursor as HTMLElement).classList.contains('codingns-env-quota-popover')
    ) {
      return true
    }
    cursor = cursor.parentNode ?? null
  }
  return false
}

/**
 * Mounts the horizontal multi-adapter subscription quota strip at the bottom of
 * DSH's Environment ("环境") card inside the active SessionPanel.
 */
export function startEnvironmentSubscriptionStrip(
  options: EnvironmentSubscriptionStripOptions,
): EnvironmentSubscriptionStripController {
  const dom = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (dom === undefined) {
    return {
      refresh() {},
      dispose() {},
    }
  }

  installStripStyles(dom)

  const storage = resolveBrowserStorage(dom)
  const resolveHostId = options.resolveHostId
    ?? ((sessionId?: string) => resolveEnvironmentSubscriptionHostId(sessionId, {
      ...(options.uiContext === undefined ? {} : { uiContext: options.uiContext }),
      document: dom,
    }))
  const initialHostId = resolveHostId(detectActiveDshSessionId(dom))
  const initialCached = readCachedOverviewSnapshot(storage, environmentSubscriptionCacheKey(initialHostId))
  const hasInitialCached = initialCached !== null && initialCached.entries.length > 0

  const hostEl = dom.createElement('div')
  hostEl.setAttribute(ENVIRONMENT_SUBSCRIPTION_STRIP_ATTRIBUTE, 'true')
  hostEl.hidden = !hasInitialCached
  hostEl.style.display = hasInitialCached ? '' : 'none'

  const subscribeHostChange = (listener: () => void): (() => void) => {
    const unsubBindings = subscribeCrossHostBindings(listener)
    const selectionStore = readNativeSelectionStore(options.uiContext)
    const unsubSelection = selectionStore?.subscribe(listener)
    return () => {
      unsubBindings()
      unsubSelection?.()
    }
  }

  let disposed = false
  let externalRefresh: ((force?: boolean) => void) | null = null
  let externalSyncHost: (() => void) | null = null
  let root: Root | null = createRoot(hostEl)

  root.render(
    createElement(EnvironmentSubscriptionOverview, {
      rpc: options.rpc,
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.getRefreshIntervalMins === undefined ? {} : { getRefreshIntervalMins: options.getRefreshIntervalMins }),
      hostEl,
      dom,
      storage,
      resolveHostId,
      subscribeHostChange,
      registerExternalRefresh: (fn) => {
        externalRefresh = fn
      },
      registerExternalSyncHost: (fn) => {
        externalSyncHost = fn
      },
    }),
  )

  const mount = observeEnvironmentMount(dom, hostEl, {
    onSessionChange: () => externalSyncHost?.(),
  })
  return {
    refresh(force = false) {
      if (disposed) return
      mount.refresh()
      externalRefresh?.(force)
    },
    dispose() {
      if (disposed) return
      disposed = true
      mount.dispose()
      root?.unmount()
      root = null
      hostEl.remove()
    },
  }
}

export function observeEnvironmentMount(
  dom: Document,
  hostEl: HTMLElement,
  options: { readonly onSessionChange?: () => void } = {},
): EnvironmentSubscriptionStripController {
  let disposed = false
  let scheduledSync: number | ReturnType<typeof setTimeout> | null = null
  let mountedAnchor: HTMLElement | null = null
  let mountedSessionId: string | undefined
  let hasSyncedSession = false

  const syncMount = (): void => {
    if (disposed) return
    const nextSessionId = detectActiveDshSessionId(dom)
    const previousSessionId = mountedSessionId
    mountedSessionId = nextSessionId
    if (hasSyncedSession && previousSessionId !== nextSessionId) options.onSessionChange?.()
    hasSyncedSession = true
    const anchor = findEnvironmentCardAnchor(dom, mountedSessionId)
    mountedAnchor = anchor
    if (anchor === null) {
      if (hostEl.parentElement !== null) hostEl.remove()
      return
    }
    if (hostEl.parentElement !== anchor || anchor.lastElementChild !== hostEl) {
      anchor.appendChild(hostEl)
    }
  }

  const scheduleSync = (): void => {
    if (disposed || scheduledSync !== null) return
    const win = dom.defaultView
    if (win !== null && typeof win.requestAnimationFrame === 'function') {
      scheduledSync = win.requestAnimationFrame(() => {
        scheduledSync = null
        syncMount()
      })
    } else {
      scheduledSync = setTimeout(() => {
        scheduledSync = null
        syncMount()
      }, 16)
    }
  }

  const relevant = (record: MutationRecord): boolean => {
    const target = mutationElement(record.target)
    if (!target || hostEl.contains(target) || target.closest?.(workspaceTree) || isInsideOverviewPopover(target)) return false
    if (record.attributeName === 'data-conversation-session' && target.contains?.(mountedAnchor)) {
      return target.getAttribute('data-conversation-session') !== mountedSessionId
    }
    return affectsEnvironment(record, target, dom, mountedAnchor, true)
  }
  const observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver((records = []) => {
    if (disposed || scheduledSync !== null) return
    const detached = mountedAnchor !== null && (mountedAnchor.isConnected === false
      || hostEl.parentElement !== mountedAnchor || mountedAnchor.lastElementChild !== hostEl)
    if (records.length === 0 || detached || records.some(relevant)) scheduleSync()
  })

  const observeTarget = dom.body ?? dom.documentElement
  if (observer !== undefined && observeTarget !== null) {
    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: environmentAttributes,
    })
  }

  syncMount()

  return {
    refresh: syncMount,
    dispose() {
      if (disposed) return
      disposed = true
      if (scheduledSync !== null) {
        const win = dom.defaultView
        if (typeof scheduledSync === 'number' && win !== null && typeof win.cancelAnimationFrame === 'function') {
          win.cancelAnimationFrame(scheduledSync)
        } else {
          clearTimeout(scheduledSync)
        }
        scheduledSync = null
      }
      observer?.disconnect()
    },
  }
}

const stripContainerStyle: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
}

const ringBadgeStyle: CSSProperties = {
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 28,
  height: 28,
  flex: 'none',
  borderRadius: '50%',
}

const ringSvgStyle: CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: 28,
  height: 28,
  pointerEvents: 'none',
}

const popoverSurfaceStyle: CSSProperties = {
  position: 'fixed',
  zIndex: POPOVER_Z_INDEX,
  display: 'flex',
  flexDirection: 'column',
  background: dshThemeColor.menuBackground,
  color: dshThemeColor.labelPrimary,
  border: `1px solid ${dshThemeColor.menuBorder}`,
  borderRadius: 14,
  boxShadow: dshThemeColor.prominentShadow,
  overflow: 'hidden',
}

const tipSurfaceStyle: CSSProperties = {
  position: 'fixed',
  zIndex: POPOVER_Z_INDEX + 1,
  boxSizing: 'border-box',
  padding: '10px 12px',
  background: dshThemeColor.menuBackground,
  color: dshThemeColor.labelPrimary,
  border: `1px solid ${dshThemeColor.menuBorder}`,
  borderRadius: 10,
  boxShadow: dshThemeColor.prominentShadow,
  pointerEvents: 'none',
}

const popoverHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '13px 14px 10px 16px',
  flex: 'none',
}

const popoverHeaderTitleGroupStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 8,
  minWidth: 0,
}

const popoverTitleStyle: CSSProperties = {
  fontSize: uiFontSize(14),
  fontWeight: 600,
  lineHeight: 1.3,
  color: dshThemeColor.labelPrimary,
}

const popoverSubtitleStyle: CSSProperties = {
  fontSize: uiFontSize(12),
  lineHeight: 1.3,
  color: dshThemeColor.labelTertiary,
}

const popoverBodyStyle: CSSProperties = {
  overflowY: 'auto',
  padding: '0 16px 14px',
  display: 'flex',
  flexDirection: 'column',
}

const popoverEmptyStyle: CSSProperties = {
  padding: '12px 0',
  fontSize: uiFontSize(12),
  color: dshThemeColor.labelTertiary,
  textAlign: 'center',
}

const adapterSectionFirstStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  padding: '6px 0 12px',
}

const adapterTipSectionStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
}

const adapterSectionStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  padding: '12px 0',
  borderTop: `1px solid ${dshThemeColor.fieldBorder}`,
}

const adapterHeadingRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  minWidth: 0,
}

const adapterHeadingIconStyle: CSSProperties = {
  width: 17,
  height: 17,
  marginTop: 1,
  flex: 'none',
  objectFit: 'contain',
  borderRadius: 4,
}

const adapterHeadingFallbackIconStyle: CSSProperties = {
  width: 17,
  height: 17,
  marginTop: 1,
  flex: 'none',
  borderRadius: 4,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: dshThemeColor.surfaceSubtle,
  color: dshThemeColor.labelSecondary,
  fontSize: uiFontSize(10),
  fontWeight: 600,
}

const adapterHeadingMetaStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  minWidth: 0,
  flex: '1 1 auto',
}

const adapterHeadingTitleLineStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
}

const adapterHeadingNameStyle: CSSProperties = {
  fontSize: uiFontSize(13),
  fontWeight: 600,
  lineHeight: 1.3,
  color: dshThemeColor.labelPrimary,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const adapterHeadingPlanBadgeStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  maxWidth: 140,
  padding: '1px 6px',
  borderRadius: 999,
  background: dshThemeColor.surfaceSubtle,
  border: `1px solid ${dshThemeColor.fieldBorder}`,
  fontSize: uiFontSize(11),
  fontWeight: 500,
  lineHeight: 1.35,
  color: dshThemeColor.labelSecondary,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  flex: '0 1 auto',
}

const adapterHeadingAccountStyle: CSSProperties = {
  fontSize: uiFontSize(11),
  lineHeight: 1.3,
  color: dshThemeColor.labelTertiary,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const windowItemStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 5,
}

const windowLabelRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 10,
  fontSize: uiFontSize(12),
  lineHeight: 1.3,
}

const windowLabelGroupStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 6,
  minWidth: 0,
  flex: '1 1 auto',
  overflow: 'hidden',
}

const windowNameStyle: CSSProperties = {
  color: dshThemeColor.labelSecondary,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const windowCountdownStyle: CSSProperties = {
  color: dshThemeColor.labelTertiary,
  fontSize: uiFontSize(11),
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  flex: 'none',
}

const windowPercentStyle: CSSProperties = {
  fontWeight: 600,
  fontSize: uiFontSize(12),
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  flex: 'none',
}

const progressTrackStyle: CSSProperties = {
  width: '100%',
  height: 5,
  borderRadius: 999,
  background: 'rgba(127, 127, 127, 0.16)',
  overflow: 'hidden',
}

const progressFillStyle: CSSProperties = {
  display: 'block',
  height: '100%',
  borderRadius: 999,
  transition: 'width 180ms ease',
}

const balanceRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 10,
  fontSize: uiFontSize(12),
  lineHeight: 1.35,
}

const balanceValueStyle: CSSProperties = {
  fontWeight: 600,
  fontVariantNumeric: 'tabular-nums',
  color: dshThemeColor.labelPrimary,
  whiteSpace: 'nowrap',
}
