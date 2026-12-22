/**
 * 委派消息卡片：把 Host 改写出的内部指令画成带状态的任务卡片。
 *
 * 状态全部来自 DSH 的真实数据：父会话是否在运行、子会话目录、子会话运行状态。
 */
import { createElement as h, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { createDshCapabilityRegistry } from '../dsh-capabilities/routes.js'
import type { UserTextBridge, UserTextRuleDefinition } from '../dsh-capabilities/client/user-text-adapter.js'
import { findDelegationCarrier } from '../shared/delegation-carrier.js'
import { delegationTaskParts, parseDelegationInstruction, type DelegationInstruction, type DelegationInstructionTarget } from '../shared/delegation-instruction.js'
import { useCodingNsTranslator, type CodingNsLocale } from './locale.js'
import { providerIconUrl } from './provider-icons.js'

export const DELEGATION_TEXT_ID = 'codingns.delegation'
const STYLE_ID = 'codingns4dsh-delegation-card'

export const delegationTextRule: UserTextRuleDefinition = {
  id: DELEGATION_TEXT_ID,
  order: 5,
  match(text, from, context) {
    // 队列预览是单行文本（折叠空白），那里不画卡片。
    if (from !== 0 || context.read('collapseWhitespace') === true) return undefined
    const instruction = parseDelegationInstruction(text)
    return instruction === undefined ? undefined : { id: DELEGATION_TEXT_ID, start: 0, end: text.length, data: instruction }
  },
}

export const DELEGATION_TARGET_TEXT_ID = 'codingns.delegate-target'

/** 还没被 Host 改写的消息：`@名称` 加隐藏标记整体显示成带图标的 Agent chip。 */
export const delegationTargetRule: UserTextRuleDefinition = {
  id: DELEGATION_TARGET_TEXT_ID,
  // 必须先于 DSH 的会话引用规则：它会把开头的 `@名称` 单独认成引用，留下孤立的标记。
  order: 5,
  match(text, from) {
    const found = findDelegationCarrier(text, from)
    return found === undefined ? undefined : { id: DELEGATION_TARGET_TEXT_ID, ...found, data: { adapterId: found.adapterId, label: found.label } }
  },
}

export function DelegationTargetChip(props: any): ReactElement {
  const { adapterId, label } = props.node.data as { adapterId: string; label: string }
  const icon = providerIconUrl(adapterId)
  return h('span', { 'data-codingns-delegation-target': adapterId, title: `@${label}` },
    icon ? h('img', { src: icon, alt: '', 'aria-hidden': true }) : null,
    h('span', null, `@${label}`))
}

export type DelegationChildState = 'running' | 'done' | 'failed' | 'stopped'
export type DelegationState = DelegationChildState | 'preparing' | 'summarizing' | 'skipped'

export interface DelegationChild {
  readonly id: string
  readonly label: string
  readonly mode: string
  readonly state: DelegationChildState
}

interface ChatUserTimesCacheEntry {
  readonly order: unknown
  readonly nodes: unknown
  readonly orderLength: number
  readonly nodesSize: number
  readonly lastKey: unknown
  readonly times: readonly number[]
}

const chatUserTimesCache = new WeakMap<object, ChatUserTimesCacheEntry>()

function readChatUserTimes(chat: any): readonly number[] {
  if (typeof chat !== 'object' || chat === null) return []
  const order = chat.order
  const nodes = chat.nodes
  const orderLength = Array.isArray(order) ? order.length : -1
  const nodesSize = typeof nodes?.size === 'number' ? nodes.size : -1
  const lastKey = orderLength > 0 ? order[orderLength - 1] : undefined
  const cached = chatUserTimesCache.get(chat)
  if (cached !== undefined
    && cached.order === order
    && cached.nodes === nodes
    && cached.orderLength === orderLength
    && cached.nodesSize === nodesSize
    && cached.lastKey === lastKey) {
    return cached.times
  }
  const times: number[] = []
  for (const key of order ?? []) {
    const node = nodes?.get?.(key)
    const time = node?.data?.time
    if ((node?.kind === 'user' || node?.kind === 'steering') && typeof time === 'number') {
      times.push(time)
    }
  }
  times.sort((a, b) => a - b)
  if (orderLength >= 0 && nodesSize >= 0) {
    chatUserTimesCache.set(chat, { order, nodes, orderLength, nodesSize, lastKey, times })
    // 仅在同一轮同步渲染/通知内跨多张卡片复用，微任务结束后释放，避免长期持有并免疫跨帧原地修改。
    queueMicrotask(() => {
      const current = chatUserTimesCache.get(chat)
      if (current?.times === times) chatUserTimesCache.delete(chat)
    })
  }
  return times
}

/** 本条消息的时间范围 `开始|下一条用户消息时间`；范围内创建的子会话属于本次委派。 */
export function delegationWindow(chat: any, nodeKey: string | undefined): string | undefined {
  const start = nodeKey === undefined ? undefined : chat?.nodes?.get(nodeKey)?.data?.time
  if (typeof start !== 'number') return undefined
  const userTimes = readChatUserTimes(chat)
  let low = 0
  let high = userTimes.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (userTimes[mid]! <= start) low = mid + 1
    else high = mid
  }
  const end = low < userTimes.length ? userTimes[low] : undefined
  return `${start}|${end ?? ''}`
}

export function delegationChildren(sessions: any, statuses: any, sessionId: string, range: string | undefined): readonly DelegationChild[] {
  const entries = selectDelegationCatalogEntries(sessions, sessionId, range)
  return resolveDelegationChildren(entries, statuses)
}

interface DelegationCatalogEntrySnapshot {
  readonly id: string
  readonly label: string
  readonly mode: string
  readonly summaryRunning: boolean
  readonly completed: boolean
}

function selectDelegationCatalogEntries(sessions: any, sessionId: string, range: string | undefined): readonly DelegationCatalogEntrySnapshot[] {
  if (range === undefined) return []
  const [start, end] = range.split('|').map((part) => part === '' ? Number.POSITIVE_INFINITY : Number(part)) as [number, number]
  const entries: readonly any[] = sessions?.projectionsBySession?.[sessionId]?.values?.subagentCatalog ?? []
  return entries
    .filter((entry) => entry.mode !== 'external' && entry.createdAt >= start && entry.createdAt < end)
    .map((entry) => {
      const summary = sessions.byId?.[entry.id]
      const timing = summary?.projectionValues?.subagentTiming ?? sessions.projectionsBySession?.[entry.id]?.values?.subagentTiming
      return {
        id: entry.id,
        label: entry.label ?? '',
        mode: entry.mode,
        summaryRunning: summary?.running === true,
        completed: timing?.lastTurnCompleted === true,
      }
    })
}

function resolveDelegationChildren(entries: readonly DelegationCatalogEntrySnapshot[], statuses: any): readonly DelegationChild[] {
  return entries.map((entry) => {
    const status = statuses?.get?.(entry.id)
    const state: DelegationChildState = (status?.running ?? entry.summaryRunning) === true ? 'running'
      : status?.completionFailed === true ? 'failed'
        : entry.completed ? 'done' : 'stopped'
    return { id: entry.id, label: entry.label, mode: entry.mode, state }
  })
}

export function delegationCatalogSnapshotKey(sessions: any, sessionId: string, range: string | undefined): string {
  const ready = sessions?.projectionsBySession?.[sessionId]?.values?.subagentCatalog !== undefined
  const entries = selectDelegationCatalogEntries(sessions, sessionId, range)
  return JSON.stringify({ ready, entries })
}

function parseDelegationCatalogSnapshot(raw: string | undefined): {
  readonly ready: boolean
  readonly entries: readonly DelegationCatalogEntrySnapshot[]
} {
  if (raw === undefined) return { ready: false, entries: [] }
  try {
    return JSON.parse(raw) as { ready: boolean; entries: readonly DelegationCatalogEntrySnapshot[] }
  } catch {
    return { ready: false, entries: [] }
  }
}

export function delegationStatusSnapshotKey(statuses: any, childIds: readonly string[]): string {
  if (childIds.length === 0 || statuses === undefined || statuses === null) return ''
  return childIds.map((id) => {
    const status = statuses.get?.(id)
    const running = status?.running === undefined ? '' : status.running ? '1' : '0'
    const failed = status?.completionFailed === true ? '1' : '0'
    return `${running}:${failed}`
  }).join('|')
}

function resolveDelegationChildrenFromSnapshots(
  entries: readonly DelegationCatalogEntrySnapshot[],
  statusSnapshot: string | undefined,
): readonly DelegationChild[] {
  if (entries.length === 0) return []
  const parts = statusSnapshot ? statusSnapshot.split('|') : []
  return entries.map((entry, index) => {
    const [runningFlag, failedFlag] = (parts[index] ?? '').split(':')
    const statusRunning = runningFlag === '1' ? true : runningFlag === '0' ? false : undefined
    const state: DelegationChildState = (statusRunning ?? entry.summaryRunning) === true ? 'running'
      : failedFlag === '1' ? 'failed'
        : entry.completed ? 'done' : 'stopped'
    return { id: entry.id, label: entry.label, mode: entry.mode, state }
  })
}

/** 整张卡片的状态；子会话目录还没读到时返回 undefined，不猜。 */
export function delegationState(children: readonly DelegationChild[], parentActive: boolean, catalogReady: boolean): DelegationState | undefined {
  if (children.some((child) => child.state === 'running')) return 'running'
  if (parentActive) return children.length === 0 ? 'preparing' : 'summarizing'
  if (!catalogReady) return undefined
  if (children.length === 0) return 'skipped'
  if (children.some((child) => child.state === 'failed')) return 'failed'
  return children.every((child) => child.state === 'done') ? 'done' : 'stopped'
}

export interface DelegationCardServices {
  readonly locale: CodingNsLocale
  openChild(address: { readonly parentSessionId: string; readonly childSessionId: string; readonly mode: string }): void
  refresh(sessionId: string): void
}

function targetChip(target: DelegationInstructionTarget, key: number): ReactElement {
  const icon = providerIconUrl(target.adapterId)
  return h('span', { key, 'data-part': 'target' },
    icon ? h('img', { src: icon, alt: '', 'aria-hidden': true }) : null,
    h('span', { 'data-part': 'target-name' }, target.label),
    target.modelId === undefined ? null : h('span', { 'data-part': 'model', title: target.modelId }, target.modelId),
    target.effortId === undefined ? null : h('span', { 'data-part': 'effort' }, target.effortId))
}

export function createDelegationCard(services: DelegationCardServices): (props: any) => ReactElement {
  return function DelegationCard(props: any): ReactElement {
    const t = useCodingNsTranslator(services.locale)
    const instruction = props.node.data as DelegationInstruction
    const { parts, remaining } = delegationTaskParts(instruction)
    const sessionId = props.sessionId as string
    const root = useRef<HTMLSpanElement>(null)
    const [nodeKey, setNodeKey] = useState<string | undefined>(undefined)
    useLayoutEffect(() => {
      setNodeKey(root.current?.closest('[data-chat-node-key]')?.getAttribute('data-chat-node-key') ?? undefined)
    }, [])
    const range = props.useChat?.((chat: any) => delegationWindow(chat, nodeKey)) as string | undefined
    const catalogSnapshotJson = props.useSessions?.((value: any) => (
      delegationCatalogSnapshotKey(value, sessionId, range)
    )) as string | undefined
    const catalogSnapshot = parseDelegationCatalogSnapshot(catalogSnapshotJson)
    const childIds = catalogSnapshot.entries.map((entry) => entry.id)
    const statusSnapshotJson = props.useSessionStatus?.((value: any) => (
      delegationStatusSnapshotKey(value, childIds)
    )) as string | undefined
    const running = props.useSession?.((value: any) => value.running) === true
    const children = resolveDelegationChildrenFromSnapshots(catalogSnapshot.entries, statusSnapshotJson)
    const catalogReady = catalogSnapshot.ready
    const state = range === undefined ? undefined : delegationState(children, running && range.endsWith('|'), catalogReady)

    // 子会话目录和完成情况是按需读取的投影：状态变化时刷新一次，不轮询。
    useEffect(() => { services.refresh(sessionId) }, [sessionId, running])
    const childKey = children.map((child) => `${child.id}:${child.state === 'running' ? 1 : 0}`).join()
    useEffect(() => { for (const child of children) services.refresh(child.id) }, [childKey])

    return h('span', { ref: root, 'data-codingns-delegation': '', ...(state === undefined ? {} : { 'data-state': state }) },
      h('span', { 'data-part': 'head' },
        h('span', { 'data-part': 'title' }, t('delegate.cardTitle')),
        state === undefined ? null : h('span', { 'data-part': 'badge', role: 'status' }, t(`delegate.cardState.${state}`))),
      // 会话引用的传输写法 `@[名称](dsh-session:...)` 只显示名称。
      h('span', { 'data-part': 'task' }, ...parts.map((part, index) => typeof part === 'string'
        ? part.replace(/@\[([^\]\n]+)\]\(dsh-session:[^)\s]+\)/gu, '@$1')
        : targetChip(part, index))),
      remaining.length === 0 ? null : h('span', { 'data-part': 'targets' },
        h('span', { 'data-part': 'targets-label' }, t('delegate.cardTargetsLabel')),
        ...remaining.map(targetChip)),
      children.length === 0 ? null : h('span', { 'data-part': 'children' },
        ...children.map((child) => {
          const label = child.label || t('delegate.cardChildUnnamed')
          return h('button', {
            key: child.id, type: 'button', 'data-part': 'child', 'data-state': child.state,
            'aria-label': t('delegate.cardOpenChild', { name: label }),
            onClick: () => services.openChild({ parentSessionId: sessionId, childSessionId: child.id, mode: child.mode }),
          },
          h('span', { 'data-part': 'child-label' }, label),
          h('span', { 'data-part': 'child-state' }, t(`delegate.cardState.${child.state}`)))
        })))
  }
}

const card = '[data-codingns-delegation]'
const part = (name: string): string => `${card} [data-part="${name}"]`
const icon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M16 3h5v5M21 3l-8 8v10M8 3H3v5M3 3l6 6'/%3E%3C/svg%3E") center/contain no-repeat`
const primary = 'var(--dsw-alias-state-business-primary,#1677ff)'

// 卡片长在 DSH 的用户气泡里，气泡本身就是卡片底色。
export const DELEGATION_CARD_CSS = `[data-codingns-delegation-target]{display:inline-flex;align-items:center;vertical-align:baseline;gap:3px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary);white-space:nowrap;font-size:.95em;line-height:1.45}`
  + `[data-codingns-delegation-target] img{width:14px;height:14px;flex:none;object-fit:contain;border-radius:3px}`
  + `${card}{--tone:var(--dsw-alias-label-secondary,GrayText);display:flex;flex-direction:column;gap:10px;min-width:min(340px,68vw);max-width:100%;padding:2px 0;white-space:normal;text-align:left}`
  + `${card}[data-state="preparing"],${card}[data-state="running"],${card}[data-state="summarizing"]{--tone:${primary}}`
  + `${card}[data-state="done"]{--tone:var(--dsw-alias-state-success-primary,#16803c)}`
  + `${card}[data-state="failed"]{--tone:var(--dsw-alias-state-error-primary,#b42318)}`
  + `${part('head')}{display:flex;align-items:center;justify-content:space-between;gap:12px}`
  + `${part('title')}{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary,GrayText);font-size:var(--dsh-content-font-size-secondary,13px);font-weight:600}`
  + `${part('title')}::before{content:"";width:14px;height:14px;background:currentColor;-webkit-mask:${icon};mask:${icon}}`
  + `${part('badge')}{display:inline-flex;align-items:center;gap:6px;padding:0 10px;border-radius:999px;color:var(--tone);background:color-mix(in srgb,var(--tone) 13%,transparent);font-size:12px;font-weight:600;line-height:22px;white-space:nowrap}`
  + `${part('badge')}::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}`
  + `${card}:is([data-state="preparing"],[data-state="running"],[data-state="summarizing"]) [data-part="badge"]::before{animation:codingns-delegation-pulse 1.2s ease-in-out infinite}`
  + `@keyframes codingns-delegation-pulse{50%{opacity:.25}}`
  + `@media (prefers-reduced-motion:reduce){${card} [data-part="badge"]::before{animation:none!important}}`
  + `${part('task')}{white-space:pre-wrap;word-break:break-word}`
  + `${part('task')} [data-part="target"]{vertical-align:middle;box-sizing:border-box;margin-block:2px;font-size:var(--dsh-content-font-size-secondary,13px);line-height:1.6;white-space:normal}`
  + `${part('targets')}{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));font-size:var(--dsh-content-font-size-secondary,13px)}`
  + `${part('targets-label')}{color:var(--dsw-alias-label-secondary,GrayText)}`
  + `${part('target')}{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;padding:0 10px;border-radius:999px;background:var(--dsw-alias-bg-base,Canvas)}`
  + `${part('target')} img{flex:none;width:14px;height:14px;object-fit:contain;border-radius:3px}`
  + `${part('target-name')}{min-width:0;overflow-wrap:anywhere;font-weight:500}`
  + `${part('model')},${part('effort')}{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary,GrayText)}`
  + `${part('children')}{display:flex;flex-direction:column;gap:4px}`
  + `${part('child')}{--child:var(--dsw-alias-label-tertiary,GrayText);display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;border:0;border-radius:10px;background:var(--dsw-alias-bg-base,Canvas);color:inherit;font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);text-align:left;cursor:pointer}`
  + `${part('child')}:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}`
  + `${part('child')}[data-state="running"]{--child:${primary}}`
  + `${part('child')}[data-state="done"]{--child:var(--dsw-alias-state-success-primary,#16803c)}`
  + `${part('child')}[data-state="failed"]{--child:var(--dsw-alias-state-error-primary,#b42318)}`
  + `${part('child')}::before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:var(--child)}`
  + `${part('child')}::after{content:"›";flex:none;color:var(--dsw-alias-label-tertiary,GrayText)}`
  + `${part('child-label')}{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`
  + `${part('child-state')}{flex:none;color:var(--child)}`

function installStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const style = document.createElement('style')
  style.dataset.pluginCss = STYLE_ID
  style.textContent = DELEGATION_CARD_CSS
  document.head.appendChild(style)
  return () => style.remove()
}

interface CardContext {
  readonly sessions?: { refreshProjections?(sessionId: string): unknown }
  readonly uiWorkspace?: { openSession?(address: unknown): unknown }
}

/** 在 DSH 提供用户文本扩展点时注册卡片；缺失时保持原生显示。 */
export function mountDelegationCard(ctx: unknown, options: { readonly locale: CodingNsLocale; readonly dshVersion?: string }): () => void {
  const resolution = createDshCapabilityRegistry(options.dshVersion ?? '', 'client', ctx).getProfile(ctx).capabilities.get('conversation.user-text')
  if (resolution?.status !== 'ready') return () => undefined
  const services = ctx as CardContext
  const removeStyles = installStyles()
  const bridge = resolution.value as UserTextBridge
  const removeTarget = bridge.mount(delegationTargetRule, DelegationTargetChip)
  const remove = bridge.mount(delegationTextRule, createDelegationCard({
    locale: options.locale,
    openChild: (address) => { services.uiWorkspace?.openSession?.(address) },
    refresh: (sessionId) => { void Promise.resolve(services.sessions?.refreshProjections?.(sessionId)).catch(() => undefined) },
  }))
  return () => {
    remove()
    removeTarget()
    removeStyles()
  }
}
