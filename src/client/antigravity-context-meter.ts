import { createElement, Fragment, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { AntigravityContextDetails } from '../shared/contracts/cli-adapter.js'
import type { CodingNsRpcClient } from './features/types.js'
import { uiFontSize } from './font-scale.js'
import { useCodingNsTranslator, type CodingNsLocale } from './locale.js'
import { callCodingNsRpcResult } from './rpc-call.js'
import { dshThemeColor } from './theme.js'

interface AntigravityContextMeterProps {
  readonly sessionId?: string
  readonly pressureTokens?: number
  readonly contextWindow?: number
  readonly locale: CodingNsLocale
  readonly rpc?: CodingNsRpcClient
}

function validTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** 只给 DSH 原生的上下文圆环弹窗补充 agy 的压缩阈值和构成估算，自己不渲染任何可见入口。 */
export function AntigravityContextMeter(props: AntigravityContextMeterProps): ReactElement {
  return createElement(NativeCompactionThreshold, props)
}

function NativeCompactionThreshold(props: AntigravityContextMeterProps): ReactElement {
  const anchor = useRef<HTMLSpanElement>(null)
  const [panel, setPanel] = useState<Element | null>(null)
  useEffect(() => {
    const dock = anchor.current?.closest('[data-composer-dock]')
    if (dock === undefined || dock === null) return
    const portalObservers = new Map<Element, MutationObserver>()
    let disposed = false
    let queued = false
    let currentPanel: Element | null = null
    const findPanel = () => {
      if (disposed) return
      const anchorNames = new Set(Array.from(dock.querySelectorAll<HTMLElement>('[style]'), element =>
        element.style.getPropertyValue('anchor-name')).filter(name => name.startsWith('--dsh-context-')))
      const portals = new Set<Element>()
      let next: Element | null = null
      const matchesPanel = (element: Element): boolean => (
        element.getAttribute('role') === 'dialog'
        && anchorNames.has((element as HTMLElement).style.getPropertyValue('position-anchor'))
      )
      for (const child of Array.from(document.body.children)) {
        if (child.getAttribute('data-document-portal') !== null) {
          portals.add(child)
          if (!portalObservers.has(child)) {
            const portalObserver = new MutationObserver(onMutations)
            portalObserver.observe(child, { childList: true })
            portalObservers.set(child, portalObserver)
          }
          if (next === null) next = Array.from(child.children).find(matchesPanel) ?? null
        } else if (next === null && matchesPanel(child)) {
          next = child
        }
      }
      for (const [portal, portalObserver] of portalObservers) {
        if (portals.has(portal)) continue
        portalObserver.disconnect()
        portalObservers.delete(portal)
      }
      currentPanel = next
      setPanel(next)
    }
    const touchesContextPortalOrDialog = (node: Node): boolean => {
      if (node.nodeType !== 1) return false
      const element = node as Element
      return element.getAttribute('role') === 'dialog'
        || element.getAttribute('data-document-portal') !== null
    }
    const scheduleFindPanel = () => {
      if (disposed || queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        findPanel()
      })
    }
    const onMutations = (records: readonly MutationRecord[] = []) => {
      if (disposed || queued) return
      if (records.length === 0 || (currentPanel !== null && !currentPanel.isConnected)) {
        scheduleFindPanel()
        return
      }
      const relevant = records.some((record) => (
        Array.from(record.addedNodes ?? []).some(touchesContextPortalOrDialog)
        || Array.from(record.removedNodes ?? []).some(touchesContextPortalOrDialog)
      ))
      if (relevant) scheduleFindPanel()
    }
    findPanel()
    const observer = new MutationObserver(onMutations)
    observer.observe(document.body, { childList: true })
    return () => {
      disposed = true
      observer.disconnect()
      for (const portalObserver of portalObservers.values()) portalObserver.disconnect()
      portalObservers.clear()
    }
  }, [])
  return createElement('span', { ref: anchor, hidden: true, 'data-codingns-antigravity-compaction-anchor': '' },
    panel === null ? null : createPortal(createElement(ContextSummary, props), panel))
}

function ContextSummary({ contextWindow, pressureTokens, locale, rpc, sessionId }: AntigravityContextMeterProps): ReactElement {
  const t = useCodingNsTranslator(locale)
  const [response, setResponse] = useState<{
    readonly rpc: CodingNsRpcClient
    readonly sessionId: string
    readonly details: AntigravityContextDetails | null
  }>()
  const details = response !== undefined && response.rpc === rpc && response.sessionId === sessionId
    ? response.details : undefined
  useEffect(() => {
    setResponse(previous => previous?.rpc === rpc && previous?.sessionId === sessionId ? previous : undefined)
    if (rpc === undefined || sessionId === undefined) return
    const controller = new AbortController()
    const read = async () => {
      try {
        const result = await callCodingNsRpcResult(rpc, 'cli/session/antigravity-context', { sessionId }, controller.signal)
        if (controller.signal.aborted) return
        const details = result.ok && result.value !== null && typeof result.value === 'object'
          ? result.value as AntigravityContextDetails : null
        setResponse({ rpc, sessionId, details })
      } catch {
        if (!controller.signal.aborted) setResponse({ rpc, sessionId, details: null })
      }
    }
    void read()
    return () => controller.abort()
  }, [rpc, sessionId, pressureTokens])

  return createElement('div', { 'data-codingns-antigravity-summary': '', style: summaryStyle },
    createElement('style', undefined, nativeSummaryCss),
    contextWindow === undefined
      ? createElement('div', undefined,
          createElement('div', undefined, validTokenCount(pressureTokens)
            ? t('cli.antigravityContextUsed', { count: pressureTokens.toLocaleString() })
            : t('cli.antigravityContextPending')),
          createElement('div', undefined, t('cli.antigravityContextUnknownCapacity')))
      : createElement(ProgressRow, {
          label: t('cli.antigravityContextUsage'),
          used: pressureTokens, limit: contextWindow, color: dshThemeColor.accent, breakdown: details?.breakdown,
        }),
    createElement(ContextDetails, { details, pressureTokens, locale }))
}

function ContextDetails({ details, pressureTokens, locale }: {
  readonly details: AntigravityContextDetails | null | undefined
  readonly pressureTokens: number | undefined
  readonly locale: CodingNsLocale
}): ReactElement | null {
  const t = useCodingNsTranslator(locale)
  if (details === undefined) return null
  const threshold = details?.compactionThreshold
  const rows = breakdownParts.flatMap(({ key, label, color }) => {
    const tokens = details?.breakdown?.[key]
    if (!validTokenCount(tokens)) return []
    return [createElement('div', { key, style: progressLabelStyle },
      createElement('dt', { style: breakdownLabelStyle },
        createElement('span', { 'aria-hidden': true, style: { ...breakdownSwatchStyle, background: color } }), t(label)),
      createElement('dd', { style: breakdownValueStyle, title: tokens.toLocaleString() }, `~${compactTokens.format(tokens)}`))]
  })
  return createElement(Fragment, undefined,
    threshold == null
      ? createElement('div', undefined, t('cli.antigravityCompactionUnknown'))
      : createElement('div', { 'data-codingns-antigravity-compaction': '' },
          createElement(ProgressRow, {
            label: t('cli.antigravityCompactionThreshold'),
            used: pressureTokens, limit: threshold, color: dshThemeColor.warning, breakdown: details?.breakdown,
          })),
    createElement('div', { 'data-codingns-antigravity-breakdown': '' },
      rows.length === 0 ? createElement('div', { style: breakdownCaptionStyle }, t('cli.antigravityBreakdownUnavailable'))
        : createElement('dl', { style: breakdownListStyle }, rows)))
}

function ProgressRow({ label, used, limit, color, breakdown }: {
  readonly label: string
  readonly used: number | undefined
  readonly limit: number
  readonly color: string
  readonly breakdown?: AntigravityContextDetails['breakdown'] | undefined
}): ReactElement {
  const usedTokens = validTokenCount(used) ? used : undefined
  const validLimit = validTokenCount(limit) && limit > 0
  const value = usedTokens === undefined || !validLimit ? undefined : Math.min(usedTokens, limit)
  const percent = value === undefined ? undefined : value / limit * 100
  const figures = [
    usedTokens === undefined ? undefined : `~${compactTokens.format(usedTokens)}`,
    validLimit ? compactTokens.format(limit) : undefined,
  ].filter(part => part !== undefined).join(' / ')
  const exactFigures = [
    usedTokens?.toLocaleString(),
    validLimit ? limit.toLocaleString() : undefined,
  ].filter(part => part !== undefined).join(' / ')
  const parts = breakdownParts.flatMap(({ key, color }) => {
    const tokens = breakdown?.[key]
    return validTokenCount(tokens) && tokens > 0 ? [{ key, color, tokens }] : []
  })
  const breakdownTotal = parts.reduce((total, { tokens }) => total + tokens, 0)
  let fill: ReactElement | ReactElement[] | null = null
  if (percent !== undefined && percent > 0) {
    fill = breakdownTotal > 0
      ? parts.flatMap(({ key, color, tokens }) => {
          const width = percent * tokens / breakdownTotal
          return width > 0 ? [createElement('div', {
            key, 'data-codingns-antigravity-segment': key,
            style: { width: `${width}%`, flex: '0 1 auto', minWidth: 2, height: '100%', borderRadius: 1, background: color },
          })] : []
        })
      : createElement('div', {
          style: { width: `${percent}%`, minWidth: 2, height: '100%', borderRadius: 999, background: color },
        })
  }
  return createElement('div', undefined,
    createElement('div', { style: progressLabelStyle },
      createElement('span', undefined, label,
        percent === undefined ? null : createElement('strong', { style: progressPercentStyle }, ` ${Math.round(percent)}%`)),
      figures === '' ? null : createElement('strong', { style: progressFiguresStyle, title: exactFigures }, figures)),
    percent === undefined ? null : createElement('div', {
      role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': limit, 'aria-valuenow': value,
      style: progressTrackStyle,
    }, fill))
}

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const breakdownParts = [
  { key: 'systemTokens', label: 'magpie.context.system', color: 'var(--dsw-alias-chart-system, var(--dsw-static-neutral-bluish-400, #aeb3bc))' },
  { key: 'toolsTokens', label: 'magpie.context.nativeTools', color: 'var(--dsw-alias-chart-tools, #a78bfa)' },
  { key: 'messageTokens', label: 'magpie.context.nativeMessages', color: 'var(--dsw-alias-chart-messages, var(--dsw-static-blue-450, #4b8df8))' },
] as const
const panelWidth = 324
const responsivePanelWidth = `min(${panelWidth}px, calc(100vw - 24px))`
const nativeSummaryPanel = '[role="dialog"]:has(> [data-codingns-antigravity-summary])'
const nativeSummaryCss = `
  ${nativeSummaryPanel} { width: ${responsivePanelWidth}; }
  ${nativeSummaryPanel} > div:nth-child(-n + 2):not([data-codingns-antigravity-summary]) { display: none; }
`

const summaryStyle: CSSProperties = {
  display: 'grid', gap: 12, color: dshThemeColor.labelSecondary, fontSize: uiFontSize(13), lineHeight: 1.4,
}

const progressLabelStyle: CSSProperties = {
  display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8,
}

const progressPercentStyle: CSSProperties = { fontWeight: 600, color: dshThemeColor.labelPrimary }

const progressFiguresStyle: CSSProperties = {
  ...progressPercentStyle, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
}

const progressTrackStyle: CSSProperties = {
  height: 5, borderRadius: 999, background: dshThemeColor.hoverBackground, overflow: 'hidden', marginTop: 8,
  display: 'flex', gap: 2,
}

const breakdownCaptionStyle: CSSProperties = { fontSize: uiFontSize(12) }
const breakdownListStyle: CSSProperties = { display: 'grid', gap: 6, margin: 0 }
const breakdownLabelStyle: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6 }
const breakdownSwatchStyle: CSSProperties = { width: 9, height: 9, borderRadius: 2, flexShrink: 0 }
const breakdownValueStyle: CSSProperties = { ...progressFiguresStyle, fontWeight: 400, margin: 0 }
