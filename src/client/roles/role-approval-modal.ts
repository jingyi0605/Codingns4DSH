import { createElement, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ReactElement } from 'react'
import {
  isRoleAvatar,
  roleAvatarUrl,
  type RoleApprovalChangedEvent,
  type RoleUpdateApprovalDecision,
  type RoleUpdateApprovalRequest,
  type RoleUpdateFieldDiff,
} from '../../shared/contracts/agent-role.js'
import type { CodingNsRpcClient } from '../features/types.js'
import { uiFontSize } from '../font-scale.js'
import { useCodingNsTranslator, type CodingNsLocale } from '../locale.js'
import { dshThemeColor } from '../theme.js'
import { listPendingRoleApprovalsRpc, resolveRoleApprovalRpc, watchPendingRoleApprovalsRpc } from './api.js'
import { ensureRolesStyles } from './roles-styles.js'
import { refreshAgentRoles } from './store.js'

export interface RoleApprovalModalState {
  readonly queue: readonly RoleUpdateApprovalRequest[]
  readonly submittingId: string | null
  readonly error: string | null
}

/** Client-side state coordinator for pending Agent role update approval popups. */
export class RoleApprovalClientCoordinator {
  private readonly rpc: CodingNsRpcClient
  private readonly locale: CodingNsLocale
  private state: RoleApprovalModalState = { queue: [], submittingId: null, error: null }
  private readonly listeners = new Set<() => void>()
  private disposed = false
  private watchAbort: AbortController | undefined
  private revision: number | undefined

  constructor(rpc: CodingNsRpcClient, locale: CodingNsLocale) {
    this.rpc = rpc
    this.locale = locale
  }

  getState(): RoleApprovalModalState {
    return this.state
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async refresh(): Promise<void> {
    if (this.disposed) return
    try {
      const result = await listPendingRoleApprovalsRpc(this.rpc)
      if (this.disposed) return
      const requests = Array.isArray(result.requests) ? result.requests : []
      if (typeof result.revision === 'number') this.revision = result.revision
      this.setState({ ...this.state, queue: requests })
    } catch {
      // Ignore transient startup refresh errors; live watch loop will retry.
    }
  }

  startWatching(waitMs = 25_000): void {
    if (this.disposed || this.watchAbort !== undefined) return
    const controller = new AbortController()
    this.watchAbort = controller
    void this.runWatchLoop(controller.signal, waitMs)
  }

  private async runWatchLoop(signal: AbortSignal, waitMs: number): Promise<void> {
    let consecutiveFailures = 0
    while (!this.disposed && !signal.aborted) {
      try {
        const result = await watchPendingRoleApprovalsRpc(
          this.rpc,
          {
            ...(this.revision === undefined ? {} : { sinceRevision: this.revision }),
            waitMs,
          },
          signal,
        )
        if (this.disposed || signal.aborted) return
        consecutiveFailures = 0
        if (typeof result.revision === 'number') this.revision = result.revision
        const requests = Array.isArray(result.requests) ? result.requests : []
        const hasSubmitting = this.state.submittingId !== null && requests.some((item) => item.requestId === this.state.submittingId)
        this.setState({
          queue: requests,
          submittingId: hasSubmitting ? this.state.submittingId : null,
          error: requests.length === 0 ? null : this.state.error,
        })
      } catch {
        if (this.disposed || signal.aborted) return
        consecutiveFailures += 1
        const delayMs = Math.min(2_000 * consecutiveFailures, 10_000)
        await waitWithAbort(delayMs, signal)
      }
    }
  }

  applyEvent(raw: unknown): void {
    if (this.disposed || typeof raw !== 'object' || raw === null) return
    const event = raw as Partial<RoleApprovalChangedEvent>
    const requestId = typeof event.requestId === 'string' ? event.requestId : ''
    if (requestId === '') return

    if (event.type === 'requested' && event.request !== undefined) {
      const exists = this.state.queue.some((item) => item.requestId === requestId)
      const nextQueue = exists
        ? this.state.queue.map((item) => (item.requestId === requestId ? event.request! : item))
        : [...this.state.queue, event.request]
      this.setState({ ...this.state, queue: nextQueue, error: null })
      return
    }

    if (event.type === 'resolved') {
      const nextQueue = this.state.queue.filter((item) => item.requestId !== requestId)
      const submittingId = this.state.submittingId === requestId ? null : this.state.submittingId
      this.setState({ queue: nextQueue, submittingId, error: null })
    }
  }

  async decide(requestId: string, decision: RoleUpdateApprovalDecision): Promise<void> {
    if (this.disposed || this.state.submittingId !== null) return
    this.setState({ ...this.state, submittingId: requestId, error: null })
    try {
      const result = await resolveRoleApprovalRpc(this.rpc, { requestId, decision })
      if (this.disposed) return
      const nextQueue = this.state.queue.filter((item) => item.requestId !== requestId)
      this.setState({ queue: nextQueue, submittingId: null, error: null })
      if (result.status === 'approved') {
        void refreshAgentRoles(this.rpc, { force: true, locale: this.locale.getSnapshot().active })
      }
    } catch (error) {
      if (this.disposed) return
      const message = error instanceof Error ? error.message : String(error)
      // Refresh pending list in case the request was already consumed/cancelled on the Host.
      this.setState({ ...this.state, submittingId: null, error: message })
      void this.refresh()
    }
  }

  dispose(): void {
    this.disposed = true
    this.watchAbort?.abort()
    this.watchAbort = undefined
    this.listeners.clear()
  }

  private setState(next: RoleApprovalModalState): void {
    this.state = next
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // Ignore subscriber errors during UI updates.
      }
    }
  }
}

export interface RoleApprovalModalProps {
  readonly request: RoleUpdateApprovalRequest
  readonly queueLength: number
  readonly submitting: boolean
  readonly error: string | null
  readonly locale: CodingNsLocale
  readonly onDecision: (decision: RoleUpdateApprovalDecision) => void
}

export function RoleApprovalModal(props: RoleApprovalModalProps): ReactElement {
  const t = useCodingNsTranslator(props.locale)
  const { request, queueLength, submitting, error } = props

  useEffect(() => {
    ensureRolesStyles()
  }, [])

  return createElement('div', {
    className: 'codingns-role-modal-root',
    'data-codingns-role-approval-modal': request.requestId,
  },
    createElement('div', { className: 'codingns-role-modal-mask', 'aria-hidden': true }),
    createElement('section', {
      className: 'codingns-role-modal',
      'data-size': 'compact',
      role: 'dialog',
      'aria-modal': true,
      'aria-label': t('roles.approvalTitle'),
    },
      createElement('header', { className: 'codingns-role-modal-header', style: { alignItems: 'flex-start', gap: 12 } },
        createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 } },
          createElement('img', {
            src: roleAvatarUrl(request.after.avatar),
            alt: '',
            'aria-hidden': true,
            style: {
              width: 40,
              height: 40,
              flex: '0 0 40px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              objectFit: 'cover',
              display: 'block',
            },
          }),
          createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              createElement('h2', { className: 'codingns-role-modal-title' }, t('roles.approvalTitle')),
              queueLength > 1
                ? createElement('span', { className: 'codingns-role-tag' }, t('roles.approvalQueueBadge', { index: 1, total: queueLength }))
                : null,
            ),
            createElement('span', { style: { fontSize: uiFontSize(13), lineHeight: '20px', color: dshThemeColor.labelSecondary } },
              t('roles.approvalSubtitle', { name: request.before.name, slug: request.slug })),
          ),
        ),
        request.adapterId
          ? createElement('span', { className: 'codingns-role-tag', 'data-tone': 'outline', style: { marginTop: 2 } },
              t('roles.approvalSource', { adapter: request.adapterId }))
          : null,
      ),

      createElement('div', { className: 'codingns-role-modal-stack' },
        request.reason
          ? createElement('div', { className: 'codingns-role-note', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              createElement('span', { className: 'codingns-role-hint' }, t('roles.approvalReasonLabel')),
              createElement('span', { style: { whiteSpace: 'pre-wrap' } }, request.reason),
            )
          : null,

        createElement('div', { className: 'codingns-role-hint', style: { marginTop: 4 } },
          t('roles.approvalChangesHeading', { count: request.changes.length })),

        ...request.changes.map((diff) => renderFieldDiff(diff, t)),

        error
          ? createElement('div', { role: 'alert', className: 'codingns-role-note', 'data-tone': 'error' },
              t('roles.approvalFailed', { error }))
          : null,
      ),

      createElement('footer', { className: 'codingns-role-modal-footer', style: { justifyContent: 'flex-end' } },
        createElement('button', {
          type: 'button',
          className: 'codingns-role-btn',
          'data-variant': 'outline',
          'data-size': 'md',
          disabled: submitting,
          'data-codingns-role-approval-action': 'reject',
          onClick: () => props.onDecision('reject'),
        }, t('roles.approvalReject')),
        createElement('button', {
          type: 'button',
          className: 'codingns-role-btn',
          'data-variant': 'primary',
          'data-size': 'md',
          disabled: submitting,
          'data-codingns-role-approval-action': 'approve',
          onClick: () => props.onDecision('approve'),
        }, submitting ? t('roles.approvalSubmitting') : t('roles.approvalAllow')),
      ),
    ),
  )
}

function renderFieldDiff(
  diff: RoleUpdateFieldDiff,
  t: (key: string, params?: Record<string, string | number>) => string,
): ReactElement {
  const isInstructions = diff.field === 'instructions'
  const isAvatar = diff.field === 'avatar'
  const emptyLabel = t('roles.approvalEmptyValue')

  return createElement('div', {
    key: diff.field,
    'data-codingns-role-approval-field': diff.field,
    className: 'codingns-role-diff',
  },
    createElement('span', { className: 'codingns-role-label' }, t(`roles.approvalField.${diff.field}`)),
    createElement('div', { className: 'codingns-role-diff-panes', ...(isInstructions ? { 'data-layout': 'stack' } : {}) },
      renderDiffPane(t('roles.approvalBefore'), diff.before, emptyLabel, 'before', isInstructions, isAvatar),
      renderDiffPane(t('roles.approvalAfter'), diff.after, emptyLabel, 'after', isInstructions, isAvatar),
    ),
  )
}

function renderDiffPane(
  heading: string,
  value: string,
  emptyLabel: string,
  kind: 'before' | 'after',
  isInstructions: boolean,
  isAvatar: boolean,
): ReactElement {
  const emptyStyle = value === '' ? { color: dshThemeColor.labelTertiary } : undefined
  return createElement('div', { className: 'codingns-role-diff-pane', 'data-kind': kind },
    createElement('small', null, heading),
    isAvatar && isRoleAvatar(value)
      ? createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          createElement('img', {
            src: roleAvatarUrl(value),
            alt: '',
            'aria-hidden': true,
            style: { width: 28, height: 28, borderRadius: 'var(--dsw-radius-sm, 8px)', objectFit: 'cover', flex: 'none' },
          }),
          createElement('code', { style: { fontFamily: dshThemeColor.codeFont, fontSize: uiFontSize(12), overflowWrap: 'anywhere' } }, value),
        )
      : isInstructions
        ? createElement('pre', { style: emptyStyle }, value === '' ? emptyLabel : value)
        : createElement('div', { style: emptyStyle }, value === '' ? emptyLabel : value),
  )
}

function RoleApprovalModalHost(props: {
  readonly coordinator: RoleApprovalClientCoordinator
  readonly locale: CodingNsLocale
}): ReactElement | null {
  const [state, setState] = useState<RoleApprovalModalState>(() => props.coordinator.getState())

  useEffect(() => {
    setState(props.coordinator.getState())
    return props.coordinator.subscribe(() => setState(props.coordinator.getState()))
  }, [props.coordinator])

  const current = state.queue[0]
  if (current === undefined) return null

  return createElement(RoleApprovalModal, {
    request: current,
    queueLength: state.queue.length,
    submitting: state.submittingId === current.requestId,
    error: state.error,
    locale: props.locale,
    onDecision: (decision) => {
      void props.coordinator.decide(current.requestId, decision)
    },
  })
}

export function mountRoleApprovalModalHost(options: {
  readonly rpc: CodingNsRpcClient
  readonly locale: CodingNsLocale
  readonly uiContext?: unknown
  readonly document?: Document
  readonly watch?: boolean
}): { readonly coordinator: RoleApprovalClientCoordinator; readonly dispose: () => void } {
  const doc = options.document ?? (typeof document === 'undefined' ? undefined : document)
  const coordinator = new RoleApprovalClientCoordinator(options.rpc, options.locale)
  let mountContainer: HTMLDivElement | undefined
  let mountRoot: Root | undefined

  const syncMount = (): void => {
    const current = coordinator.getState().queue[0]
    if (doc === undefined || doc.body === null) return
    if (current === undefined) {
      if (mountRoot !== undefined) {
        mountRoot.unmount()
        mountRoot = undefined
      }
      mountContainer?.remove()
      mountContainer = undefined
      return
    }
    if (mountContainer === undefined) {
      mountContainer = doc.createElement('div')
      mountContainer.dataset.codingnsRoleApprovalHost = 'true'
      doc.body.appendChild(mountContainer)
      mountRoot = createRoot(mountContainer)
    }
    mountRoot?.render(createElement(RoleApprovalModalHost, {
      coordinator,
      locale: options.locale,
    }))
  }

  const unsubscribeStore = coordinator.subscribe(syncMount)

  const onEvent = (options.uiContext as { on?: (name: string, listener: (payload: unknown) => void) => unknown } | undefined)?.on
  const disposeEvent = typeof onEvent === 'function'
    ? onEvent.call(options.uiContext, 'codingns/role-approval-changed', (payload: unknown) => {
        coordinator.applyEvent(payload)
      })
    : undefined

  if (options.watch !== false) {
    coordinator.startWatching()
  } else {
    void coordinator.refresh()
  }

  return {
    coordinator,
    dispose: () => {
      unsubscribeStore()
      if (typeof disposeEvent === 'function') (disposeEvent as () => void)()
      coordinator.dispose()
      if (mountRoot !== undefined) {
        mountRoot.unmount()
        mountRoot = undefined
      }
      mountContainer?.remove()
      mountContainer = undefined
    },
  }
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}
