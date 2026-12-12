import { createElement, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { CrossHostAgentHostOption, CrossHostEndpointId, CrossHostSessionBinding } from '../shared/contracts/cross-host-agent.js'
import { parseVirtualSessionId, parseVirtualWorkspaceId } from '../shared/contracts/peer-host.js'
import {
  getCrossHostAgentHosts,
  getCrossHostBindings,
  subscribeCrossHostAgentHosts,
  subscribeCrossHostBindings,
  upsertCrossHostBinding,
} from './cross-host-bindings-store.js'
import { resolvePeerHostColor } from './peer-host-color.js'
import { useCodingNsTranslator, type CodingNsLocale } from './locale.js'
import { dshPopupSurfaceStyle, dshThemeColor } from './theme.js'
import { uiFontSize } from './font-scale.js'
import { navigateToDshSession } from './cli-catalog.js'
import { requestPeerHostAggregateRefresh } from './peer-host-aggregate-refresh.js'
import { refreshPeerHostNativeSessions } from './peer-host-native-store-projection.js'
import type { PeerHostManagementApi } from './peer-host-management-api.js'
import { readNativeWorkspaceListStore } from './native-workspace-store.js'

interface SessionSnapshotLike {
  readonly sessionId?: string
  readonly blank?: boolean
  readonly promptAttempted?: boolean
  readonly running?: boolean
}

type SessionSelectorLike = <Selected>(selector: (session: SessionSnapshotLike) => Selected) => Selected

export interface CrossHostAgentHostSelectorProps {
  readonly sessionId?: string
  readonly useSession?: SessionSelectorLike
  readonly locale: CodingNsLocale
  readonly management: Pick<PeerHostManagementApi, 'createCrossHostSession'>
  readonly uiContext?: { get(name: string): unknown }
  /** Optional test/override workspace resolver. */
  readonly resolveWorkspaceForSession?: (sessionId: string) => { readonly workspaceHostId: CrossHostEndpointId; readonly workspaceId: string } | undefined
  /** Optional test/override navigation hook. */
  readonly onNavigateSession?: (uiSessionId: string) => void
}

/**
 * Composer Agent Host selector for N-to-M Cross-Host Agent Invocation (spec024).
 *
 * - Renders nothing when no PeerHosts are configured (zero noise for single-host users).
 * - On blank sessions before the first prompt, lets the user switch the Agent execution Host
 *   to any ready Host supporting `peer-host.cross-host-agent`.
 * - After the first prompt, locks to a compact read-only badge on cross-host sessions (and
 *   renders nothing on regular same-host sessions).
 */
export function CrossHostAgentHostSelector(props: CrossHostAgentHostSelectorProps): ReactElement | null {
  const t = useCodingNsTranslator(props.locale)
  const session = props.useSession?.((value) => value)
  const sessionId = props.sessionId ?? session?.sessionId
  const bindings = useSyncExternalStore(subscribeCrossHostBindings, getCrossHostBindings, getCrossHostBindings)
  const agentHosts = useSyncExternalStore(subscribeCrossHostAgentHosts, getCrossHostAgentHosts, getCrossHostAgentHosts)

  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setOpen(false)
    setErrorMessage(null)
  }, [sessionId])

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const onPointerDown = (event: PointerEvent): void => {
      if (rootRef.current !== null && event.target instanceof Node && !rootRef.current.contains(event.target)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => { document.removeEventListener('pointerdown', onPointerDown) }
  }, [open])

  if (sessionId === undefined || sessionId.trim() === '' || agentHosts.length <= 1) {
    return null
  }

  const binding = bindings.find((item) => item.uiSessionId === sessionId)
  const workspaceInfo = resolveSessionWorkspaceInfo(sessionId, binding, props.uiContext, props.resolveWorkspaceForSession)
  const parsedVirtualSession = parseVirtualSessionId(sessionId)
  const currentAgentHostId: CrossHostEndpointId = binding?.agentHostId ?? (parsedVirtualSession?.hostId ?? 'local')
  const workspaceHostId: CrossHostEndpointId = binding?.workspaceHostId ?? workspaceInfo?.workspaceHostId ?? currentAgentHostId
  const isCrossHost = currentAgentHostId !== workspaceHostId
  const locked = session?.blank === false || session?.promptAttempted === true || session?.running === true

  const currentHostOption = agentHosts.find((item) => item.hostId === currentAgentHostId)
  const currentHostName = currentAgentHostId === 'local'
    ? t('peerHost.crossHostLocalHost')
    : (currentHostOption?.displayName ?? currentAgentHostId)
  const badgeColor = currentAgentHostId === 'local'
    ? '#2563eb'
    : resolvePeerHostColor(currentHostOption?.color, currentHostName)

  // Regular same-host active sessions stay clean and uncluttered.
  if (locked && !isCrossHost) {
    return null
  }

  if (locked && isCrossHost) {
    return createElement(
      'span',
      {
        'data-codingns-cross-host-badge': currentAgentHostId,
        title: t('peerHost.crossHostLockedHint', { host: currentHostName }),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          padding: '2px 7px',
          borderRadius: '999px',
          fontSize: uiFontSize(11),
          lineHeight: 1.4,
          color: badgeColor,
          backgroundColor: `${badgeColor}1a`,
          border: `1px solid ${badgeColor}40`,
          whiteSpace: 'nowrap',
          flex: 'none',
        },
      },
      createElement('span', {
        'aria-hidden': true,
        style: { width: '6px', height: '6px', borderRadius: '50%', backgroundColor: badgeColor, flex: 'none' },
      }),
      t('peerHost.crossHostBadge', { host: currentHostName }),
    )
  }

  const canSwitch = workspaceInfo !== undefined && !busy

  const handleSelectHost = async (target: CrossHostAgentHostOption): Promise<void> => {
    setOpen(false)
    if (target.hostId === currentAgentHostId || workspaceInfo === undefined || busy) return
    if (target.hostId === workspaceHostId) {
      // Returning to workspace host: navigate/stay on workspace host by letting user create normal session.
      return
    }
    setBusy(true)
    setErrorMessage(null)
    try {
      const discardBlankSessionId = binding === undefined
        ? (parsedVirtualSession?.sessionId ?? sessionId)
        : undefined
      const created = await props.management.createCrossHostSession({
        workspaceHostId: workspaceInfo.workspaceHostId,
        workspaceId: workspaceInfo.workspaceId,
        agentHostId: target.hostId,
        ...(discardBlankSessionId === undefined ? {} : { discardBlankSessionId }),
      })
      upsertCrossHostBinding(created)
      try { requestPeerHostAggregateRefresh() } catch { /* ignore */ }
      await refreshPeerHostNativeSessions(props.uiContext as Parameters<typeof refreshPeerHostNativeSessions>[0]).catch(() => undefined)
      if (props.onNavigateSession !== undefined) props.onNavigateSession(created.uiSessionId)
      else navigateToDshSession(created.uiSessionId)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return createElement(
    'div',
    {
      ref: rootRef,
      'data-codingns-cross-host-selector': currentAgentHostId,
      style: { position: 'relative', display: 'inline-flex', alignItems: 'center', flex: 'none' },
    },
    createElement(
      'button',
      {
        type: 'button',
        'aria-label': t('peerHost.crossHostAgentHostLabel'),
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        disabled: !canSwitch,
        title: errorMessage ?? t('peerHost.crossHostSelectHint'),
        onClick: () => setOpen((prev) => !prev),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          height: '24px',
          padding: '0 7px',
          borderRadius: '6px',
          border: isCrossHost ? `1px solid ${badgeColor}55` : '1px solid transparent',
          backgroundColor: isCrossHost ? `${badgeColor}18` : 'transparent',
          color: isCrossHost ? badgeColor : dshThemeColor.labelSecondary,
          fontSize: uiFontSize(11),
          cursor: canSwitch ? 'pointer' : 'not-allowed',
          opacity: canSwitch ? 1 : 0.55,
          whiteSpace: 'nowrap',
        },
      },
      createElement('span', {
        'aria-hidden': true,
        style: { width: '6px', height: '6px', borderRadius: '50%', backgroundColor: badgeColor, flex: 'none' },
      }),
      busy ? t('peerHost.crossHostSwitching') : t('peerHost.crossHostBadge', { host: currentHostName }),
    ),
    open && createElement(
      'div',
      {
        role: 'menu',
        'aria-label': t('peerHost.crossHostAgentHostLabel'),
        style: {
          ...dshPopupSurfaceStyle,
          position: 'absolute',
          bottom: 'calc(100% + 6px)',
          right: 0,
          minWidth: '210px',
          maxWidth: '280px',
          padding: '4px',
          zIndex: 60,
          display: 'flex',
          flexDirection: 'column',
          gap: '2px',
        },
      },
      ...agentHosts.map((host) => {
        const isCurrent = host.hostId === currentAgentHostId
        const isWorkspaceHost = host.hostId === workspaceHostId
        const hostName = host.hostId === 'local' ? t('peerHost.crossHostLocalHost') : host.displayName
        const dotColor = host.hostId === 'local' ? '#2563eb' : resolvePeerHostColor(host.color, hostName)
        const ready = host.status === 'ready'
        const supported = host.supportsCrossHost || isWorkspaceHost
        const disabled = isCurrent || !ready || !supported || isWorkspaceHost
        const hint = !ready
          ? t('peerHost.crossHostOfflineHint')
          : !supported
            ? t('peerHost.crossHostUpgradeHint')
            : isWorkspaceHost
              ? t('peerHost.crossHostWorkspaceHostTag')
              : undefined
        return createElement(
          'button',
          {
            key: host.hostId,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': isCurrent,
            disabled,
            'data-cross-host-option': host.hostId,
            onClick: () => { void handleSelectHost(host) },
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              width: '100%',
              padding: '6px 8px',
              border: 'none',
              borderRadius: '6px',
              background: isCurrent ? 'color-mix(in srgb, currentColor 10%, transparent)' : 'transparent',
              color: dshThemeColor.labelPrimary,
              fontSize: uiFontSize(12),
              textAlign: 'left',
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled && !isCurrent ? 0.5 : 1,
            },
          },
          createElement(
            'span',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            createElement('span', { 'aria-hidden': true, style: { width: '7px', height: '7px', borderRadius: '50%', backgroundColor: dotColor, flex: 'none' } }),
            createElement('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, hostName),
          ),
          hint !== undefined && createElement(
            'span',
            { style: { fontSize: uiFontSize(10), color: dshThemeColor.labelTertiary, flex: 'none' } },
            hint,
          ),
        )
      }),
    ),
  )
}

/** Register the Agent Host selector into `conversation.input.right` immediately to the left of the Agent selector. */
export function registerCrossHostAgentHostSlot(
  slots: SlotRegistry,
  options: {
    readonly management: Pick<PeerHostManagementApi, 'createCrossHostSession'>
    readonly locale: CodingNsLocale
    readonly uiContext?: { get(name: string): unknown }
  },
): () => void {
  const t = options.locale.bind('codingns')
  const dispose = slots.inject('conversation.input.right', () => slots.register({
    name: 'conversation.input.right',
    id: 'codingns4dsh-cross-host-agent-host',
    order: -25,
    label: t('peerHost.crossHostAgentHostLabel'),
    inject: (sessionId: string) => ({
      sessionId,
      locale: options.locale,
      management: options.management,
      ...(options.uiContext === undefined ? {} : { uiContext: options.uiContext }),
    }),
  }, CrossHostAgentHostSelector))
  return () => {
    if (typeof dispose === 'function') dispose()
    else if (dispose && typeof (dispose as { dispose?: () => void }).dispose === 'function') (dispose as { dispose: () => void }).dispose()
  }
}

function resolveSessionWorkspaceInfo(
  sessionId: string,
  binding: CrossHostSessionBinding | undefined,
  uiContext: { get(name: string): unknown } | undefined,
  override?: (sessionId: string) => { readonly workspaceHostId: CrossHostEndpointId; readonly workspaceId: string } | undefined,
): { readonly workspaceHostId: CrossHostEndpointId; readonly workspaceId: string } | undefined {
  if (binding !== undefined) {
    return { workspaceHostId: binding.workspaceHostId, workspaceId: binding.workspaceId }
  }
  if (override !== undefined) return override(sessionId)
  const store = readNativeWorkspaceListStore(uiContext as never)
  const snapshot = store?.getSnapshot() as { readonly items?: readonly unknown[] } | undefined
  if (Array.isArray(snapshot?.items)) {
    for (const raw of snapshot.items) {
      if (typeof raw !== 'object' || raw === null) continue
      const item = raw as { readonly workspaceId?: unknown; readonly sessionIds?: unknown }
      if (typeof item.workspaceId !== 'string' || !Array.isArray(item.sessionIds)) continue
      if (item.sessionIds.includes(sessionId)) {
        const parsed = parseVirtualWorkspaceId(item.workspaceId)
        if (parsed !== null && parsed.targetHostId !== null) {
          return { workspaceHostId: parsed.targetHostId, workspaceId: parsed.workspaceId }
        }
        return { workspaceHostId: 'local', workspaceId: item.workspaceId }
      }
    }
  }
  return undefined
}
