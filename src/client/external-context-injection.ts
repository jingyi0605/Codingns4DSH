import { createElement, useCallback, useSyncExternalStore } from 'react'
import type { ComponentType, ReactElement } from 'react'
import { fromCliProviderId } from '../shared/cli-provider-route.js'
import { followPresentationEntry, type PresentationSlots } from '../dsh-capabilities/client/slot-presentation-mirror.js'
import { sessionAdapterId, subscribeSessionAdapters } from './session-adapter-cache.js'
import type { CodingNsClientServices } from './features/types.js'

const CHAT_NODE_SLOT = 'conversation.chat.node'
const EXTERNAL_CONTEXT_STYLE_ID = 'codingns-external-context-injection'

/**
 * DSH-native context injection kinds that are never forwarded to external Agent
 * providers on ordinary turns. User-authored recalls (`session-reference`),
 * explicit skill invocations, and tool registry diffs stay visible.
 */
const HIDDEN_EXTERNAL_CONTEXT_KINDS = new Set([
  'agent-instructions',
  'ptc-mode',
  'runtime-context',
  'skill-catalog',
  'time-context',
])

interface EventSourceLike {
  getSnapshot(): { readonly entries?: readonly unknown[] }
  subscribe(listener: () => void): () => void
}

interface SessionSnapshotLike {
  readonly modelSelection?: { readonly provider?: unknown }
}

interface ContextNodeProps {
  readonly node?: unknown
  readonly sessionId?: string
  readonly __codingnsSessionId?: string
  readonly useSession?: <T>(select: (session: SessionSnapshotLike | undefined) => T) => T
  readonly [key: string]: unknown
}

interface TurnProviderIndex {
  /** Resolved per-turn external status (`true` = external Agent, `false` = native DSH). */
  readonly turns: ReadonlyMap<number, boolean>
}

const EMPTY_TURN_INDEX: TurnProviderIndex = {
  turns: new Map(),
}

const turnIndexCache = new WeakMap<readonly unknown[], TurnProviderIndex>()

/** Return whether a chat `context` node represents one of DSH's 4 boilerplate injections. */
export function isHiddenExternalContextNode(node: unknown): boolean {
  const record = asRecord(node)
  const data = asRecord(record?.data)
  const source = asRecord(data?.source)
  const kind = typeof source?.kind === 'string' ? source.kind : undefined
  return kind !== undefined && HIDDEN_EXTERNAL_CONTEXT_KINDS.has(kind)
}

/** Extract the numeric turn number from a ConversationNode's location, if present. */
export function readContextNodeTurn(node: unknown): number | undefined {
  const record = asRecord(node)
  const location = asRecord(record?.location)
  if (location === undefined) return undefined
  if (location.kind === 'turn' || location.kind === 'step') {
    const turnObj = asRecord(location.turn)
    if (typeof turnObj?.turn === 'number' && Number.isFinite(turnObj.turn)) return turnObj.turn
  }
  return undefined
}

/**
 * Build (and cache per `entries` array reference) a per-turn map of whether each
 * turn ran on an external Agent (`true`) or native DSH (`false`).
 */
export function indexTurnExternalStates(entries: readonly unknown[] | undefined): TurnProviderIndex {
  if (entries === undefined || entries.length === 0) return EMPTY_TURN_INDEX
  const cached = turnIndexCache.get(entries)
  if (cached !== undefined) return cached

  const turns = new Map<number, boolean>()
  let currentTurn: number | undefined

  for (const rawEntry of entries) {
    const event = readEntryEvent(rawEntry)
    if (event === undefined) continue
    const type = event.type
    const data = asRecord(event.data)

    if (type === 'turn/start') {
      const turn = readTurnNumber(data?.turn)
      if (turn !== undefined) currentTurn = turn
      continue
    }

    if (type === 'step/start') {
      const turn = readTurnNumber(data?.turn)
      if (turn !== undefined) currentTurn = turn
      continue
    }

    if (type === 'turn/end') {
      const turn = readTurnNumber(data?.turn) ?? currentTurn
      if (turn !== undefined && currentTurn === turn) currentTurn = undefined
      continue
    }

    if (type === 'request/header') {
      if (currentTurn === undefined) continue
      const header = asRecord(data?.header)
      const config = asRecord(header?.config)
      const external = isExternalProviderValue(config?.provider)
      if (external !== undefined) turns.set(currentTurn, external)
      continue
    }

    if (type === 'request/context') {
      if (currentTurn === undefined) continue
      const external = isExternalProviderValue(data?.provider)
      if (external !== undefined) turns.set(currentTurn, external)
      continue
    }

    if (type === 'assistant/message') {
      const turn = readTurnNumber(data?.turn) ?? currentTurn
      if (turn === undefined) continue
      const message = asRecord(data?.message)
      const source = asRecord(message?.source)
      const external = isExternalAssistantSource(source, data?.provider)
      if (external !== undefined) turns.set(turn, external)
      continue
    }
  }

  const index: TurnProviderIndex = { turns }
  turnIndexCache.set(entries, index)
  return index
}

/**
 * Resolve whether a context node's turn belongs to an external Agent.
 *
 * Returns `true` / `false` only when turn-associated history events prove the
 * provider for that specific turn; otherwise returns `undefined` so the caller
 * falls back to live session selection instead of inheriting a prior turn.
 */
export function resolveTurnExternalFromEntries(
  entries: readonly unknown[] | undefined,
  turn: number | undefined,
): boolean | undefined {
  if (turn === undefined) return undefined
  return indexTurnExternalStates(entries).turns.get(turn)
}

/**
 * Decide whether a `context` node should be hidden, given turn-level history
 * evidence and live session selection fallbacks.
 */
export function shouldHideExternalContextInjection(params: {
  readonly node: unknown
  readonly turnExternal: boolean | undefined
  readonly liveProvider: unknown
  readonly cachedAdapterId: string | undefined
}): boolean {
  if (!isHiddenExternalContextNode(params.node)) return false
  if (params.turnExternal !== undefined) return params.turnExternal
  const liveExternal = isExternalProviderValue(params.liveProvider)
  if (liveExternal !== undefined) return liveExternal
  return params.cachedAdapterId !== undefined && params.cachedAdapterId !== 'dsh'
}

/**
 * Wrap DSH's native `conversation.chat.node` (`key: 'context'`) renderer so that
 * DSH's 4 unused boilerplate context injections (`agent-instructions`,
 * `runtime-context`, `skill-catalog`, `time-context`) are hidden on turns run by
 * external Agents while staying visible on native DSH turns.
 */
export function registerExternalContextInjectionFilter(services: CodingNsClientServices): () => void {
  const slots = services.slots as Partial<PresentationSlots> | undefined
  if (slots === undefined
    || typeof slots.inject !== 'function'
    || typeof slots.register !== 'function'
    || typeof slots.entries !== 'function'
    || typeof slots.subscribe !== 'function') {
    return () => undefined
  }
  const registry = slots as PresentationSlots
  const wrappers = new Set<unknown>()
  const removeStyles = installExternalContextStyles()

  const removeSlot = followPresentationEntry(
    registry,
    CHAT_NODE_SLOT,
    entry => entry.options.key === 'context' && !wrappers.has(entry.component),
    native => {
      const NativeContextView = native.component as ComponentType<any>
      const nativeInject = typeof native.inject === 'function'
        ? native.inject as (sessionId: string) => Record<string, unknown>
        : undefined

      function GuardedContextNodeView(props: ContextNodeProps): ReactElement | null {
        const sessionId = typeof props.__codingnsSessionId === 'string'
          ? props.__codingnsSessionId
          : typeof props.sessionId === 'string'
            ? props.sessionId
            : ''
        const turn = readContextNodeTurn(props.node)
        const eventSource = sessionId === '' ? undefined : readEventSource(services, sessionId)

        const subscribeEventSource = useCallback(
          (onStoreChange: () => void) => eventSource === undefined ? () => undefined : eventSource.subscribe(onStoreChange),
          [eventSource],
        )
        const turnExternal = useSyncExternalStore(
          subscribeEventSource,
          () => resolveTurnExternalFromEntries(eventSource?.getSnapshot().entries, turn),
          () => resolveTurnExternalFromEntries(eventSource?.getSnapshot().entries, turn),
        )
        const liveProvider = typeof props.useSession === 'function'
          ? props.useSession(selectModelSelectionProvider)
          : undefined
        const cachedAdapterId = useSyncExternalStore(
          subscribeSessionAdapters,
          () => sessionId === '' ? undefined : sessionAdapterId(sessionId),
          () => sessionId === '' ? undefined : sessionAdapterId(sessionId),
        )

        if (shouldHideExternalContextInjection({
          node: props.node,
          turnExternal,
          liveProvider,
          cachedAdapterId,
        })) {
          return null
        }
        return createElement(NativeContextView, stripInternalProps(props))
      }

      function ExternalContextNodeFilter(props: ContextNodeProps): ReactElement | null {
        if (!isHiddenExternalContextNode(props.node)) {
          return createElement(NativeContextView, stripInternalProps(props))
        }
        return createElement(GuardedContextNodeView, props)
      }

      wrappers.add(ExternalContextNodeFilter)
      const remove = registry.register({
        name: CHAT_NODE_SLOT,
        ...native.options,
        priority: (native.options.priority ?? 0) - 1,
        ...(native.locale === undefined ? {} : { locale: native.locale }),
        ...(native.store === undefined ? {} : { store: native.store }),
        ...(native.select === undefined ? {} : { select: native.select }),
        ...(native.children === undefined ? {} : { children: native.children }),
        inject: (sessionId: string) => ({
          ...(nativeInject === undefined ? {} : nativeInject(sessionId)),
          __codingnsSessionId: sessionId,
        }),
      }, ExternalContextNodeFilter)
      let removed = false
      return () => {
        if (removed) return
        removed = true
        remove()
        wrappers.delete(ExternalContextNodeFilter)
      }
    },
  )
  return () => {
    removeSlot()
    removeStyles()
  }
}

/**
 * Collapse DSH's `step-process` group ("已注入上下文") when every member inside it
 * is a hidden `context` node whose slot rendered empty, while keeping any group that
 * still contains visible context rows (e.g. `session-reference`) or tool/reasoning items.
 */
function installExternalContextStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  if (document.head.querySelector(`style[data-plugin-css="${EXTERNAL_CONTEXT_STYLE_ID}"]`) !== null) {
    return () => undefined
  }
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = EXTERNAL_CONTEXT_STYLE_ID
  style.textContent = `
[data-step-process="true"]:has([data-step-process-content] > [data-chat-flow-kind="context"]):not(:has([data-step-process-content] > :not([data-chat-flow-kind="context"]))):not(:has([data-step-process-content] > [data-chat-flow-kind="context"] > [data-slot="conversation.chat.node"]:not(:empty))){display:none!important}
`
  document.head.appendChild(style)
  return () => style.remove()
}

function selectModelSelectionProvider(session: SessionSnapshotLike | undefined): unknown {
  return session?.modelSelection?.provider
}

function stripInternalProps(props: ContextNodeProps): Record<string, unknown> {
  if (!Object.hasOwn(props, '__codingnsSessionId')) return props
  const { __codingnsSessionId: _internal, ...rest } = props
  return rest
}

function readEventSource(services: CodingNsClientServices, sessionId: string): EventSourceLike | undefined {
  const sessions = services.sessions as { binding?(id: string): { eventSource?: EventSourceLike } | undefined } | undefined
  try {
    return sessions?.binding?.(sessionId)?.eventSource
  } catch {
    return undefined
  }
}

function isExternalProviderValue(provider: unknown): boolean | undefined {
  if (typeof provider !== 'string' || provider.trim() === '') return undefined
  return fromCliProviderId(provider) !== undefined
}

function isExternalAssistantSource(
  source: Record<string, unknown> | undefined,
  fallbackProvider: unknown,
): boolean | undefined {
  const fromSource = isExternalProviderValue(source?.provider)
  if (fromSource !== undefined) return fromSource
  const fromFallback = isExternalProviderValue(fallbackProvider)
  if (fromFallback !== undefined) return fromFallback
  if (source?.plugin === 'codingns4dsh') return true
  return undefined
}

function readTurnNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readEntryEvent(value: unknown): Record<string, unknown> | undefined {
  const record = asRecord(value)
  const nested = asRecord(record?.event)
  if (nested !== undefined && typeof nested.type === 'string') return nested
  return typeof record?.type === 'string' ? record : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}
