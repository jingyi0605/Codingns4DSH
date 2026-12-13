import type { ReactNode } from 'react'

export type DshSessionPanelActivityStatus =
  | 'running'
  | 'attention'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'canceled'
  | 'inactive'

export interface DshSessionPanelActivityItemDetails {
  readonly title?: string | null
  readonly statusText?: string
  readonly description?: readonly string[]
  readonly usage?: { readonly tokens?: number; readonly durationMs?: number }
}

export interface DshSessionPanelActivityItem {
  readonly id: string
  readonly status: DshSessionPanelActivityStatus
  readonly text: string
  readonly time?: number | string | null
  readonly action?: { readonly kind: 'expand' } | { readonly kind: 'goto'; readonly onClick: () => void }
  readonly onStop?: () => Promise<boolean> | Promise<void> | boolean | void
  readonly details?: DshSessionPanelActivityItemDetails
  readonly weight?: number
}

export interface DshSessionPanelObservableSnapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface DshSessionPanelActivity {
  readonly id: string
  readonly title: () => string
  readonly order?: number
  readonly uncounted?: boolean
  readonly showOnIsland?: boolean
  readonly observe: (sessionId: string) => DshSessionPanelObservableSnapshot<readonly DshSessionPanelActivityItem[]>
}

export interface DshSessionPanelActivitySlots {
  readonly icon?: () => ReactNode
  readonly itemDetails?: (props: { readonly sessionId: string; readonly itemId: string }) => ReactNode
  readonly itemContent?: (props: { readonly sessionId: string; readonly itemId: string }) => ReactNode
}

/** Stable CodingNS boundary over DSH's Session panel activity hub and keyed slots. */
export interface DshSessionPanelActivitiesAdapter {
  register(activity: DshSessionPanelActivity, slots?: DshSessionPanelActivitySlots): () => void
}

interface NativeActivityHub {
  register(activity: unknown): () => void
}

interface NativeSlots {
  inject(name: string, callback: () => () => void): () => void
  register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => ReactNode): () => void
}

interface CordisLikeContext {
  get?(name: string): unknown
  inject?(deps: readonly string[], callback: (scope: unknown) => void): unknown
}

function readService(context: unknown, name: string): unknown {
  if (typeof context !== 'object' || context === null) return undefined
  try {
    const getter = Reflect.get(context, 'get')
    if (typeof getter === 'function') return getter.call(context, name)
    return Reflect.get(context, name)
  } catch {
    return undefined
  }
}

function isActivityHub(value: unknown): value is NativeActivityHub {
  return typeof value === 'object' && value !== null && typeof (value as NativeActivityHub).register === 'function'
}

function isNativeSlots(value: unknown): value is NativeSlots {
  return typeof value === 'object'
    && value !== null
    && typeof (value as NativeSlots).inject === 'function'
    && typeof (value as NativeSlots).register === 'function'
}

function hasCordisInject(context: unknown): context is CordisLikeContext & { inject: NonNullable<CordisLikeContext['inject']> } {
  return typeof context === 'object' && context !== null && typeof (context as CordisLikeContext).inject === 'function'
}

/** Detect DSH 0.3+ `sessionPanelActivities` (direct or lazy Cordis injection with `slots`). */
export function supportsSessionPanelActivities(context: unknown): boolean {
  if (isActivityHub(readService(context, 'sessionPanelActivities'))) return true
  // Client plugins may boot before `dsh-client-ui-session-panel` provides `sessionPanelActivities`.
  // When both Cordis `inject` and `slots` exist on 0.3.0+, register lazily via `ctx.inject`.
  return hasCordisInject(context) && isNativeSlots(readService(context, 'slots'))
}

/** Detect DSH 0.2.3-alpha.x legacy `sessionActivities` service name. */
export function supportsLegacySessionActivities(context: unknown): boolean {
  return isActivityHub(readService(context, 'sessionActivities'))
}

export function createSessionPanelActivitiesAdapter(
  context: unknown,
  serviceName: 'sessionPanelActivities' | 'sessionActivities' = 'sessionPanelActivities',
): DshSessionPanelActivitiesAdapter {
  return {
    register(activity, activitySlots) {
      const disposers: Array<() => void> = []
      const slots = readService(context, 'slots')
      if (isNativeSlots(slots) && activitySlots !== undefined) {
        if (activitySlots.icon !== undefined) {
          const renderIcon = activitySlots.icon
          disposers.push(slots.inject('conversation.session.panel.activity.icon', () => slots.register({
            name: 'conversation.session.panel.activity.icon',
            key: activity.id,
          }, () => renderIcon())))
        }
        if (activitySlots.itemDetails !== undefined) {
          const renderDetails = activitySlots.itemDetails
          disposers.push(slots.inject('conversation.session.panel.activity.item.details', () => slots.register({
            name: 'conversation.session.panel.activity.item.details',
            key: activity.id,
          }, (props) => renderDetails({
            sessionId: String(props.sessionId ?? ''),
            itemId: String(props.itemId ?? ''),
          }))))
        }
        if (activitySlots.itemContent !== undefined) {
          const renderContent = activitySlots.itemContent
          disposers.push(slots.inject('conversation.session.panel.activity.item.content', () => slots.register({
            name: 'conversation.session.panel.activity.item.content',
            key: activity.id,
          }, (props) => renderContent({
            sessionId: String(props.sessionId ?? ''),
            itemId: String(props.itemId ?? ''),
          }))))
        }
      }

      const direct = readService(context, serviceName)
      if (isActivityHub(direct)) {
        disposers.push(direct.register(activity))
      } else if (hasCordisInject(context)) {
        let disposed = false
        let unregister: (() => void) | undefined
        const fork = context.inject([serviceName], (scope) => {
          if (disposed) return
          const hub = readService(scope, serviceName)
          if (!isActivityHub(hub)) return
          unregister?.()
          unregister = hub.register(activity)
          const effect = typeof scope === 'object' && scope !== null ? Reflect.get(scope, 'effect') : undefined
          if (typeof effect === 'function') {
            effect.call(scope, () => () => {
              const current = unregister
              unregister = undefined
              current?.()
            }, `codingns:${activity.id}`)
          }
        })
        disposers.push(() => {
          disposed = true
          const current = unregister
          unregister = undefined
          current?.()
          if (typeof fork === 'object' && fork !== null) {
            const disposeFork = Reflect.get(fork, 'dispose')
            if (typeof disposeFork === 'function') disposeFork.call(fork)
          }
        })
      }

      return () => {
        for (const dispose of disposers.reverse()) {
          try { dispose() } catch { /* Best-effort teardown on plugin reload. */ }
        }
      }
    },
  }
}
