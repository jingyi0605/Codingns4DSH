import { createElement, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ReactElement } from 'react'
import {
  ROLE_ACCENT_PALETTE,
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
import { dshPopupSurfaceStyle, dshSettingsButtonStyle, dshSettingsPrimaryButtonStyle, dshThemeColor } from '../theme.js'
import { listPendingRoleApprovalsRpc, resolveRoleApprovalRpc, watchPendingRoleApprovalsRpc } from './api.js'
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
  const palette = ROLE_ACCENT_PALETTE[request.after.accentColor] ?? ROLE_ACCENT_PALETTE.mist

  return createElement('div', {
    role: 'dialog',
    'aria-modal': true,
    'aria-label': t('roles.approvalTitle'),
    'data-codingns-role-approval-modal': request.requestId,
    style: overlayStyle,
  },
    createElement('div', { style: modalStyle },
      createElement('header', { style: headerStyle },
        createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 } },
          createElement('div', {
            style: {
              width: 36,
              height: 36,
              borderRadius: 10,
              overflow: 'hidden',
              border: `1.5px solid color-mix(in srgb, ${palette.accent} 40%, ${dshThemeColor.border})`,
              flex: 'none',
            },
          }, createElement('img', {
            src: roleAvatarUrl(request.after.avatar),
            alt: '',
            'aria-hidden': true,
            style: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' },
          })),
          createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              createElement('strong', { style: { fontSize: uiFontSize(15.5), fontWeight: 650, color: dshThemeColor.labelPrimary } },
                t('roles.approvalTitle')),
              queueLength > 1
                ? createElement('span', { style: badgeStyle }, t('roles.approvalQueueBadge', { index: 1, total: queueLength }))
                : null,
            ),
            createElement('span', { style: { fontSize: uiFontSize(12.2), color: dshThemeColor.labelSecondary } },
              t('roles.approvalSubtitle', { name: request.before.name, slug: request.slug })),
          ),
        ),
        request.adapterId
          ? createElement('span', { style: sourcePillStyle }, t('roles.approvalSource', { adapter: request.adapterId }))
          : null,
      ),

      createElement('div', { style: bodyStyle },
        request.reason
          ? createElement('div', { style: reasonBoxStyle },
              createElement('span', { style: { fontSize: uiFontSize(11.5), fontWeight: 650, color: dshThemeColor.labelSecondary } },
                t('roles.approvalReasonLabel')),
              createElement('span', { style: { fontSize: uiFontSize(12.8), color: dshThemeColor.labelPrimary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
                request.reason),
            )
          : null,

        createElement('div', { style: { fontSize: uiFontSize(12), fontWeight: 650, color: dshThemeColor.labelSecondary } },
          t('roles.approvalChangesHeading', { count: request.changes.length })),

        createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          ...request.changes.map((diff) => renderFieldDiff(diff, t)),
        ),

        error
          ? createElement('div', {
              role: 'alert',
              style: {
                padding: '8px 11px',
                borderRadius: 8,
                border: `1px solid ${dshThemeColor.error}`,
                fontSize: uiFontSize(12),
                color: dshThemeColor.error,
              },
            }, t('roles.approvalFailed', { error }))
          : null,
      ),

      createElement('footer', { style: footerStyle },
        createElement('button', {
          type: 'button',
          disabled: submitting,
          'data-codingns-role-approval-action': 'reject',
          onClick: () => props.onDecision('reject'),
          style: {
            ...dshSettingsButtonStyle,
            padding: '7px 16px',
            borderRadius: 9,
            fontWeight: 600,
          },
        }, t('roles.approvalReject')),
        createElement('button', {
          type: 'button',
          disabled: submitting,
          'data-codingns-role-approval-action': 'approve',
          onClick: () => props.onDecision('approve'),
          style: {
            ...dshSettingsPrimaryButtonStyle,
            padding: '7px 18px',
            borderRadius: 9,
            border: 'none',
            background: '#4f46e5',
            color: '#ffffff',
            fontWeight: 600,
            boxShadow: '0 2px 8px rgba(79,70,229,0.24)',
          },
        }, submitting ? t('roles.approvalSubmitting') : t('roles.approvalAllow')),
      ),
    ),
  )
}

function renderFieldDiff(
  diff: RoleUpdateFieldDiff,
  t: (key: string, params?: Record<string, string | number>) => string,
): ReactElement {
  const fieldLabel = t(`roles.approvalField.${diff.field}`)
  const isInstructions = diff.field === 'instructions'
  const isAvatar = diff.field === 'avatar'
  const emptyLabel = t('roles.approvalEmptyValue')

  return createElement('div', {
    key: diff.field,
    'data-codingns-role-approval-field': diff.field,
    style: diffCardStyle,
  },
    createElement('div', { style: { fontSize: uiFontSize(12), fontWeight: 650, color: dshThemeColor.labelPrimary } }, fieldLabel),
    createElement('div', {
      style: {
        display: 'grid',
        gridTemplateColumns: isInstructions ? '1fr' : 'repeat(2, minmax(0, 1fr))',
        gap: 8,
      },
    },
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
  const isBefore = kind === 'before'
  const borderColor = isBefore
    ? 'color-mix(in srgb, #e11d48 24%, transparent)'
    : 'color-mix(in srgb, #059669 28%, transparent)'
  const bgColor = isBefore
    ? 'color-mix(in srgb, #e11d48 5%, transparent)'
    : 'color-mix(in srgb, #059669 6%, transparent)'

  return createElement('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
      padding: '7px 9px',
      borderRadius: 8,
      border: `1px solid ${borderColor}`,
      background: bgColor,
      minWidth: 0,
    },
  },
    createElement('span', {
      style: {
        fontSize: uiFontSize(11),
        fontWeight: 600,
        color: isBefore ? '#be123c' : '#047857',
      },
    }, heading),
    isAvatar && isRoleAvatar(value)
      ? createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          createElement('img', {
            src: roleAvatarUrl(value),
            alt: '',
            'aria-hidden': true,
            style: { width: 26, height: 26, borderRadius: 6, objectFit: 'cover', flex: 'none' },
          }),
          createElement('code', { style: { fontSize: uiFontSize(11.5), overflowWrap: 'anywhere' } }, value),
        )
      : isInstructions
        ? createElement('pre', {
            style: {
              margin: 0,
              maxHeight: 190,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: uiFontSize(11.8),
              lineHeight: 1.5,
              color: value === '' ? dshThemeColor.labelTertiary : dshThemeColor.labelPrimary,
            },
          }, value === '' ? emptyLabel : value)
        : createElement('div', {
            style: {
              fontSize: uiFontSize(12.2),
              lineHeight: 1.45,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              color: value === '' ? dshThemeColor.labelTertiary : dshThemeColor.labelPrimary,
            },
          }, value === '' ? emptyLabel : value),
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

const overlayStyle = {
  position: 'fixed' as const,
  inset: 0,
  zIndex: 10050,
  background: 'rgba(15, 23, 42, 0.56)',
  backdropFilter: 'blur(3px)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 20,
}

const modalStyle = {
  ...dshPopupSurfaceStyle,
  width: 'min(720px, 94vw)',
  maxHeight: '86vh',
  borderRadius: 16,
  border: `1px solid ${dshThemeColor.border}`,
  boxShadow: '0 24px 64px rgba(15, 23, 42, 0.28)',
  display: 'flex',
  flexDirection: 'column' as const,
  overflow: 'hidden',
}

const headerStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  padding: '15px 18px',
  borderBottom: `1px solid ${dshThemeColor.border}`,
  flex: 'none',
}

const bodyStyle = {
  padding: '16px 18px',
  overflowY: 'auto' as const,
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 12,
  flex: '1 1 auto',
}

const footerStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: 10,
  padding: '13px 18px',
  borderTop: `1px solid ${dshThemeColor.border}`,
  flex: 'none',
}

const badgeStyle = {
  padding: '2px 8px',
  borderRadius: 999,
  fontSize: uiFontSize(11),
  fontWeight: 650,
  background: 'color-mix(in srgb, #4f46e5 14%, transparent)',
  color: '#4f46e5',
}

const sourcePillStyle = {
  padding: '3px 9px',
  borderRadius: 999,
  fontSize: uiFontSize(11.5),
  fontWeight: 600,
  border: `1px solid ${dshThemeColor.border}`,
  color: dshThemeColor.labelSecondary,
  whiteSpace: 'nowrap' as const,
  flex: 'none',
}

const reasonBoxStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 3,
  padding: '9px 11px',
  borderRadius: 10,
  border: `1px solid ${dshThemeColor.border}`,
  background: dshThemeColor.menuBackground,
}

const diffCardStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 7,
  padding: '10px 12px',
  borderRadius: 11,
  border: `1px solid ${dshThemeColor.border}`,
  background: dshThemeColor.menuBackground,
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
