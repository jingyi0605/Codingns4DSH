import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { createSessionDeletionUiRefreshAdapter } from '../dsh-capabilities/client/session-deletion-adapter.js'
import {
  SESSION_CLEANUP_WORKSPACE_NONE,
  type SessionCleanupArchiveFilter,
  type SessionCleanupClearFinishedJobsResult,
  type SessionCleanupEvictMemoryResult,
  type SessionCleanupItem,
  type SessionCleanupJobView,
  type SessionCleanupListJobsResult,
  type SessionCleanupListRequest,
  type SessionCleanupListResult,
  type SessionCleanupListTrashResult,
  type SessionCleanupPreviewTrashResult,
  type SessionTrashEntryView,
} from '../shared/contracts/session-cleanup.js'
import type {
  SessionDeletionCommitResult,
  SessionDeletionPrepareResult,
} from '../shared/contracts/session-deletion.js'
import { CODINGNS_RPC_CHANNEL } from '../shared/contracts/transport.js'
import type { FeaturePanelProps } from './features/types.js'
import { uiFontSize } from './font-scale.js'
import { useCodingNsTranslator } from './locale.js'
import { dshThemeColor } from './theme.js'

type CleanupTab = 'sessions' | 'trash' | 'tasks'
type ArchiveTimePreset = 'all' | '7d' | '30d' | '90d' | 'custom'

const DIALOG_STYLE_ID = 'codingns4dsh-session-cleanup-dialog-style'
const JOB_POLL_INTERVAL_MS = 400
const PREVIEW_DETAIL_MAX_SESSIONS = 30

const BROOM_PATHS = [
  'M12 2.5v7',
  'M8 9.5h8a1.5 1.5 0 0 1 1.5 1.5v1.5h-11V11A1.5 1.5 0 0 1 8 9.5Z',
  'M6.5 12.5 4.4 19.6a1.2 1.2 0 0 0 1.15 1.55h12.9a1.2 1.2 0 0 0 1.15-1.55l-2.1-7.1',
  'M9.5 21.1v-3.6',
  'M14.5 21.1v-3.6',
] as const

export const SESSION_CLEANUP_DIALOG_CSS = `
.codingns-cleanup-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: ${dshThemeColor.overlay};
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}
.codingns-cleanup-dialog {
  width: min(820px, calc(100vw - 32px));
  height: min(680px, calc(100vh - 48px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--dsw-radius-lg, 16px);
  border: 0.5px solid var(--dsw-alias-border-l3, ${dshThemeColor.border});
  background: var(--dsw-alias-bg-layer-2, ${dshThemeColor.menuBackground});
  color: ${dshThemeColor.labelPrimary};
  box-shadow: ${dshThemeColor.prominentShadow};
  font-family: var(--dsw-font-family, inherit);
  font-size: ${uiFontSize(13)};
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
.codingns-cleanup-dialog button,
.codingns-cleanup-dialog input,
.codingns-cleanup-dialog select {
  font-family: inherit;
}
.codingns-cleanup-header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 14px 18px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l3, ${dshThemeColor.border});
}
.codingns-cleanup-header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.codingns-cleanup-header-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
  color: ${dshThemeColor.labelPrimary};
}
.codingns-cleanup-header-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
}
.codingns-cleanup-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: ${dshThemeColor.labelSecondary};
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.codingns-cleanup-icon-btn:hover:not(:disabled) {
  background: ${dshThemeColor.hoverBackground};
  color: ${dshThemeColor.labelPrimary};
}
.codingns-cleanup-icon-btn:active:not(:disabled) {
  background: ${dshThemeColor.activeBackground};
}
.codingns-cleanup-icon-btn:focus-visible {
  outline: ${dshThemeColor.focusRing};
  outline-offset: -2px;
}
.codingns-cleanup-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.codingns-cleanup-subheader {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 18px 0;
}
.codingns-cleanup-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.1));
  border: 0.5px solid var(--dsw-alias-border-l4, ${dshThemeColor.border});
}
.codingns-cleanup-seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: ${dshThemeColor.labelSecondary};
  font-size: ${uiFontSize(12)};
  font-weight: 500;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.codingns-cleanup-seg-btn:hover:not(:disabled):not([aria-selected="true"]) {
  color: ${dshThemeColor.labelPrimary};
}
.codingns-cleanup-seg-btn[aria-selected="true"] {
  background: var(--dsw-alias-bg-layer-3, rgba(255, 255, 255, 0.1));
  color: ${dshThemeColor.labelPrimary};
  box-shadow: ${dshThemeColor.subtleShadow};
}
.codingns-cleanup-seg-btn:focus-visible {
  outline: ${dshThemeColor.focusRing};
  outline-offset: -2px;
}
.codingns-cleanup-seg-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.codingns-cleanup-seg-count {
  font-size: ${uiFontSize(11)};
  font-variant-numeric: tabular-nums;
  padding: 0 5px;
  height: 16px;
  line-height: 16px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14));
  color: ${dshThemeColor.labelSecondary};
}
.codingns-cleanup-seg-btn[aria-selected="true"] .codingns-cleanup-seg-count {
  color: ${dshThemeColor.labelPrimary};
}
.codingns-cleanup-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 18px 12px;
  overflow: hidden;
}
.codingns-cleanup-filters {
  flex: none;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 680px) {
  .codingns-cleanup-filters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.codingns-cleanup-field {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.codingns-cleanup-field-label {
  font-size: ${uiFontSize(11)};
  font-weight: 500;
  color: ${dshThemeColor.labelTertiary};
  padding-left: 2px;
}
.codingns-cleanup-control {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  box-sizing: border-box;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 0.5px solid var(--dsw-alias-border-l4, ${dshThemeColor.fieldBorder});
  background: var(--dsw-alias-bg-layer-1, ${dshThemeColor.inputBackground});
  color: ${dshThemeColor.labelPrimary};
  font-size: ${uiFontSize(12)};
  outline: none;
  transition: border-color 140ms ease, background 140ms ease;
}
.codingns-cleanup-control:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l2, ${dshThemeColor.border});
}
.codingns-cleanup-control:focus-visible {
  border-color: ${dshThemeColor.accent};
  outline: ${dshThemeColor.focusRing};
  outline-offset: -1px;
}
.codingns-cleanup-control:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.codingns-cleanup-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.codingns-cleanup-search-icon {
  position: absolute;
  left: 10px;
  color: ${dshThemeColor.labelTertiary};
  pointer-events: none;
  display: inline-flex;
}
.codingns-cleanup-search-input {
  padding-left: 30px;
}
.codingns-cleanup-list-box {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-radius: var(--dsw-radius-md, 12px);
  border: 0.5px solid var(--dsw-alias-border-l3, ${dshThemeColor.border});
  background: var(--dsw-alias-bg-layer-1, ${dshThemeColor.cardBackground});
  overflow: hidden;
}
.codingns-cleanup-list-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.codingns-cleanup-list-scroll::-webkit-scrollbar {
  width: 6px;
}
.codingns-cleanup-list-scroll::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
}
.codingns-cleanup-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l4, ${dshThemeColor.border});
  cursor: pointer;
  transition: background 120ms ease;
}
.codingns-cleanup-row:last-child {
  border-bottom: none;
}
.codingns-cleanup-row:hover {
  background: ${dshThemeColor.hoverBackground};
}
.codingns-cleanup-row[data-selected="true"] {
  background: color-mix(in srgb, ${dshThemeColor.accent} 10%, transparent);
}
.codingns-cleanup-checkbox {
  flex: none;
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: ${dshThemeColor.accent};
  cursor: pointer;
}
.codingns-cleanup-row-main {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 3px;
}
.codingns-cleanup-row-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}
.codingns-cleanup-row-title {
  font-size: ${uiFontSize(12.5)};
  font-weight: 500;
  line-height: 1.35;
  color: ${dshThemeColor.labelPrimary};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 380px;
}
.codingns-cleanup-row-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  font-size: ${uiFontSize(11.5)};
  line-height: 1.35;
  color: ${dshThemeColor.labelTertiary};
  font-variant-numeric: tabular-nums;
}
.codingns-cleanup-row-right {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.codingns-cleanup-size {
  font-size: ${uiFontSize(11.5)};
  font-variant-numeric: tabular-nums;
  color: ${dshThemeColor.labelSecondary};
  white-space: nowrap;
}
.codingns-cleanup-pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: ${uiFontSize(11)};
  font-weight: 500;
  line-height: 1;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14));
  color: ${dshThemeColor.labelSecondary};
  white-space: nowrap;
}
.codingns-cleanup-pill-subtle {
  background: transparent;
  border: 0.5px solid var(--dsw-alias-border-l3, ${dshThemeColor.border});
  color: ${dshThemeColor.labelTertiary};
}
.codingns-cleanup-pill-warn {
  background: color-mix(in srgb, ${dshThemeColor.warning} 16%, transparent);
  color: ${dshThemeColor.warning};
}
.codingns-cleanup-pill-accent {
  background: color-mix(in srgb, ${dshThemeColor.accent} 16%, transparent);
  color: ${dshThemeColor.accent};
}
.codingns-cleanup-pill-success {
  background: color-mix(in srgb, ${dshThemeColor.success} 16%, transparent);
  color: ${dshThemeColor.success};
}
.codingns-cleanup-pill-danger {
  background: color-mix(in srgb, ${dshThemeColor.error} 16%, transparent);
  color: ${dshThemeColor.error};
}
.codingns-cleanup-pulse-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: ${dshThemeColor.accent};
  flex: none;
  animation: codingns-cleanup-pulse 1.4s ease-in-out infinite;
}
@keyframes codingns-cleanup-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.82); }
}
@media (prefers-reduced-motion: reduce) {
  .codingns-cleanup-pulse-dot {
    animation: none;
  }
}
.codingns-cleanup-live-banner {
  flex: none;
  display: grid;
  gap: 6px;
  padding: 9px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 0.5px solid color-mix(in srgb, ${dshThemeColor.accent} 40%, transparent);
  background: color-mix(in srgb, ${dshThemeColor.accent} 8%, transparent);
}
.codingns-cleanup-live-banner-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.codingns-cleanup-live-banner-text {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: ${uiFontSize(12)};
  color: ${dshThemeColor.labelPrimary};
}
.codingns-cleanup-progress-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.codingns-cleanup-progress-track {
  flex: 1;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.18));
  overflow: hidden;
}
.codingns-cleanup-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: ${dshThemeColor.accent};
  transition: width 220ms ease;
}
.codingns-cleanup-progress-fill[data-tone="success"] {
  background: ${dshThemeColor.success};
}
.codingns-cleanup-progress-fill[data-tone="warn"] {
  background: ${dshThemeColor.warning};
}
.codingns-cleanup-progress-fill[data-tone="danger"] {
  background: ${dshThemeColor.error};
}
.codingns-cleanup-progress-num {
  flex: none;
  font-size: ${uiFontSize(11.5)};
  font-variant-numeric: tabular-nums;
  color: ${dshThemeColor.labelSecondary};
  white-space: nowrap;
}
.codingns-cleanup-job-card {
  display: grid;
  gap: 7px;
  padding: 11px 13px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l4, ${dshThemeColor.border});
}
.codingns-cleanup-job-card:last-child {
  border-bottom: none;
}
.codingns-cleanup-job-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.codingns-cleanup-job-title-group {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex-wrap: wrap;
}
.codingns-cleanup-job-title {
  font-size: ${uiFontSize(12.5)};
  font-weight: 600;
  color: ${dshThemeColor.labelPrimary};
}
.codingns-cleanup-job-phase {
  font-size: ${uiFontSize(11.5)};
  color: ${dshThemeColor.labelSecondary};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.codingns-cleanup-job-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: ${uiFontSize(11.5)};
  color: ${dshThemeColor.labelTertiary};
  font-variant-numeric: tabular-nums;
}
.codingns-cleanup-job-details {
  display: grid;
  gap: 5px;
  margin-top: 2px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 0.5px solid var(--dsw-alias-border-l4, ${dshThemeColor.border});
  background: var(--dsw-alias-bg-layer-2, ${dshThemeColor.surfaceSubtle});
  max-height: 170px;
  overflow-y: auto;
}
.codingns-cleanup-job-detail-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: ${uiFontSize(11.5)};
  color: ${dshThemeColor.labelSecondary};
}
.codingns-cleanup-footer {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 18px 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l3, ${dshThemeColor.border});
  background: var(--dsw-alias-bg-layer-2, ${dshThemeColor.menuBackground});
}
.codingns-cleanup-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, ${dshThemeColor.border});
  background: var(--dsw-alias-button-elevated-fill, transparent);
  color: ${dshThemeColor.labelPrimary};
  font-size: ${uiFontSize(12)};
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
}
.codingns-cleanup-btn:hover:not(:disabled) {
  background: ${dshThemeColor.hoverBackground};
}
.codingns-cleanup-btn:active:not(:disabled) {
  background: ${dshThemeColor.activeBackground};
}
.codingns-cleanup-btn:focus-visible {
  outline: ${dshThemeColor.focusRing};
  outline-offset: -2px;
}
.codingns-cleanup-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.codingns-cleanup-btn-sm {
  height: 24px;
  padding: 0 8px;
  font-size: ${uiFontSize(11)};
}
.codingns-cleanup-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: ${dshThemeColor.labelSecondary};
}
.codingns-cleanup-btn-ghost:hover:not(:disabled) {
  background: ${dshThemeColor.hoverBackground};
  color: ${dshThemeColor.labelPrimary};
}
.codingns-cleanup-btn-primary {
  border-color: transparent;
  background: ${dshThemeColor.primaryBackground};
  color: ${dshThemeColor.primaryForeground};
}
.codingns-cleanup-btn-primary:hover:not(:disabled) {
  background: ${dshThemeColor.primaryHoverBackground};
}
.codingns-cleanup-btn-danger {
  border-color: color-mix(in srgb, ${dshThemeColor.error} 40%, transparent);
  background: color-mix(in srgb, ${dshThemeColor.error} 10%, transparent);
  color: ${dshThemeColor.error};
}
.codingns-cleanup-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, ${dshThemeColor.error} 18%, transparent);
}
.codingns-cleanup-callout {
  flex: none;
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 0.5px solid var(--dsw-alias-border-l3, ${dshThemeColor.border});
  background: var(--dsw-alias-bg-layer-1, ${dshThemeColor.surfaceSubtle});
  font-size: ${uiFontSize(12)};
  line-height: 1.5;
}
.codingns-cleanup-callout-accent {
  border-color: color-mix(in srgb, ${dshThemeColor.accent} 45%, transparent);
  background: color-mix(in srgb, ${dshThemeColor.accent} 8%, transparent);
}
.codingns-cleanup-callout-danger {
  border-color: color-mix(in srgb, ${dshThemeColor.error} 45%, transparent);
  background: color-mix(in srgb, ${dshThemeColor.error} 8%, transparent);
}
.codingns-cleanup-callout-warn {
  border-color: color-mix(in srgb, ${dshThemeColor.warning} 45%, transparent);
  background: color-mix(in srgb, ${dshThemeColor.warning} 8%, transparent);
  color: ${dshThemeColor.warning};
}
.codingns-cleanup-empty {
  padding: 36px 16px;
  text-align: center;
  font-size: ${uiFontSize(12.5)};
  color: ${dshThemeColor.labelTertiary};
}
`

const retainedDialogStyles = new WeakMap<Document, { element: HTMLStyleElement; users: number }>()

function retainSessionCleanupDialogStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const dom = document
  let state = retainedDialogStyles.get(dom)
  if (state === undefined) {
    const existing = dom.getElementById(DIALOG_STYLE_ID)
    const element = existing instanceof HTMLStyleElement ? existing : dom.createElement('style')
    element.id = DIALOG_STYLE_ID
    element.dataset.plugin = 'codingns4dsh'
    element.textContent = SESSION_CLEANUP_DIALOG_CSS
    if (element.parentElement === null) dom.head?.append(element)
    state = { element, users: 0 }
    retainedDialogStyles.set(dom, state)
  }
  state.users += 1
  return () => {
    const current = retainedDialogStyles.get(dom)
    if (current === undefined) return
    current.users -= 1
    if (current.users > 0) return
    current.element.remove()
    retainedDialogStyles.delete(dom)
  }
}

export interface SessionCleanupDialogProps {
  readonly services: FeaturePanelProps['services']
  readonly notify: FeaturePanelProps['notify']
  readonly onSessionsChanged?: (removedSessionIds: readonly string[]) => void
  readonly onActiveJobsChange?: (activeCount: number) => void
  readonly onClose: () => void
}

export function SessionCleanupDialog({
  services,
  notify,
  onSessionsChanged,
  onActiveJobsChange,
  onClose,
}: SessionCleanupDialogProps): ReactElement {
  const t = useCodingNsTranslator(services.locale)
  useEffect(() => retainSessionCleanupDialogStyles(), [])

  const uiRefresh = useMemo(
    () => createSessionDeletionUiRefreshAdapter(services.sessions, services.uiWorkspace),
    [services.sessions, services.uiWorkspace],
  )

  const [tab, setTab] = useState<CleanupTab>('sessions')
  const [workspaceId, setWorkspaceId] = useState<string>('')
  const [archiveFilter, setArchiveFilter] = useState<SessionCleanupArchiveFilter>('all')
  const [timePreset, setTimePreset] = useState<ArchiveTimePreset>('all')
  const [customFrom, setCustomFrom] = useState<string>('')
  const [customTo, setCustomTo] = useState<string>('')
  const [adapterId, setAdapterId] = useState<string>('')
  const [query, setQuery] = useState<string>('')
  const [includeExternal, setIncludeExternal] = useState<boolean>(true)

  const [catalog, setCatalog] = useState<SessionCleanupListResult | null>(null)
  const [trashList, setTrashList] = useState<SessionCleanupListTrashResult | null>(null)
  const [jobs, setJobs] = useState<readonly SessionCleanupJobView[]>([])
  const [jobsTrashCount, setJobsTrashCount] = useState<number | null>(null)
  const [catalogLoading, setCatalogLoading] = useState<boolean>(false)
  const [trashLoading, setTrashLoading] = useState<boolean>(false)
  const [jobsLoading, setJobsLoading] = useState<boolean>(false)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const [selectedSessionIds, setSelectedSessionIds] = useState<ReadonlySet<string>>(() => new Set())
  const [selectedTrashIds, setSelectedTrashIds] = useState<ReadonlySet<string>>(() => new Set())

  const [preview, setPreview] = useState<SessionCleanupPreviewTrashResult | null>(null)
  const [previewLoading, setPreviewLoading] = useState<boolean>(false)
  const [previewOpen, setPreviewOpen] = useState<boolean>(false)
  const [queuedRestartIds, setQueuedRestartIds] = useState<ReadonlySet<string>>(() => new Set())
  const [queuingRestartId, setQueuingRestartId] = useState<string | null>(null)

  const [purgeConfirm, setPurgeConfirm] = useState<{ readonly trashIds?: readonly string[]; readonly emptyAll?: boolean; readonly count: number } | null>(null)
  const [expandedJobIds, setExpandedJobIds] = useState<ReadonlySet<string>>(() => new Set())
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null)
  const [evictingMemory, setEvictingMemory] = useState<boolean>(false)
  const [evictingSessionId, setEvictingSessionId] = useState<string | null>(null)

  const jobsPollPromiseRef = useRef<Promise<void> | null>(null)
  const catalogRequestSeqRef = useRef(0)
  const trashRequestSeqRef = useRef(0)
  const seenRemovedIdsRef = useRef<Set<string>>(new Set())
  const activeJobsMapRef = useRef<Map<string, SessionCleanupJobView>>(new Map())

  const buildListRequest = useCallback((): SessionCleanupListRequest => {
    const req: Record<string, unknown> = {}
    if (workspaceId !== '') req.workspaceId = workspaceId
    if (archiveFilter !== 'all') req.archiveFilter = archiveFilter
    if (adapterId !== '') req.adapterId = adapterId
    if (query.trim() !== '') req.query = query.trim()

    const now = Date.now()
    if (timePreset === '7d') req.archivedBefore = now - 7 * 86_400_000
    else if (timePreset === '30d') req.archivedBefore = now - 30 * 86_400_000
    else if (timePreset === '90d') req.archivedBefore = now - 90 * 86_400_000
    else if (timePreset === 'custom') {
      if (customFrom !== '') {
        const ts = Date.parse(`${customFrom}T00:00:00`)
        if (Number.isFinite(ts)) req.archivedAfter = ts
      }
      if (customTo !== '') {
        const ts = Date.parse(`${customTo}T23:59:59.999`)
        if (Number.isFinite(ts)) req.archivedBefore = ts
      }
    }
    return req as SessionCleanupListRequest
  }, [workspaceId, archiveFilter, adapterId, query, timePreset, customFrom, customTo])

  const loadCatalog = useCallback(async (opts?: { readonly silent?: boolean }): Promise<void> => {
    const seq = ++catalogRequestSeqRef.current
    if (!opts?.silent) setCatalogLoading(true)
    if (!opts?.silent) setErrorMessage(null)
    try {
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/list', buildListRequest())
      if (seq !== catalogRequestSeqRef.current) return
      if (!res.ok) {
        if (!opts?.silent) setErrorMessage(res.error.message)
        return
      }
      const value = res.value as SessionCleanupListResult
      setCatalog(value)
      setJobsTrashCount(value.trashSummary.count)
      const visibleIds = new Set(value.items.map((item) => item.sessionId))
      setSelectedSessionIds((prev) => new Set([...prev].filter((id) => visibleIds.has(id))))
    } catch (cause) {
      if (seq === catalogRequestSeqRef.current && !opts?.silent) {
        setErrorMessage(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (seq === catalogRequestSeqRef.current && !opts?.silent) setCatalogLoading(false)
    }
  }, [services.rpc, buildListRequest])

  const loadTrash = useCallback(async (opts?: { readonly silent?: boolean }): Promise<void> => {
    const seq = ++trashRequestSeqRef.current
    if (!opts?.silent) setTrashLoading(true)
    if (!opts?.silent) setErrorMessage(null)
    try {
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/listTrash', {})
      if (seq !== trashRequestSeqRef.current) return
      if (!res.ok) {
        if (!opts?.silent) setErrorMessage(res.error.message)
        return
      }
      const value = res.value as SessionCleanupListTrashResult
      setTrashList(value)
      setJobsTrashCount(value.items.length)
      const existingIds = new Set(value.items.map((item) => item.trashId))
      setSelectedTrashIds((prev) => new Set([...prev].filter((id) => existingIds.has(id))))
    } catch (cause) {
      if (seq === trashRequestSeqRef.current && !opts?.silent) {
        setErrorMessage(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (seq === trashRequestSeqRef.current && !opts?.silent) setTrashLoading(false)
    }
  }, [services.rpc])

  const loadCatalogRef = useRef(loadCatalog)
  loadCatalogRef.current = loadCatalog
  const loadTrashRef = useRef(loadTrash)
  loadTrashRef.current = loadTrash

  const applyJobsUpdate = useCallback((nextJobs: readonly SessionCleanupJobView[]): void => {
    setJobs(nextJobs)
    const activeCount = nextJobs.filter(isActiveJob).length
    onActiveJobsChange?.(activeCount)

    // Detect transitions from active -> finished so lists and toasts update automatically.
    const nextActiveMap = new Map<string, SessionCleanupJobView>()
    const finishedNow: SessionCleanupJobView[] = []
    for (const job of nextJobs) {
      if (isActiveJob(job)) {
        nextActiveMap.set(job.jobId, job)
      } else if (activeJobsMapRef.current.has(job.jobId)) {
        finishedNow.push(job)
      }
    }
    activeJobsMapRef.current = nextActiveMap

    // Propagate newly trashed session IDs locally (O(1) per ID without per-ID RPC storms).
    const newlyRemoved: string[] = []
    for (const job of [...nextActiveMap.values(), ...finishedNow]) {
      if (job.kind !== 'trash') continue
      for (const sid of job.removedSessionIds) {
        if (!seenRemovedIdsRef.current.has(sid)) {
          seenRemovedIdsRef.current.add(sid)
          newlyRemoved.push(sid)
          uiRefresh.clearMainViewIfMatching(sid)
          uiRefresh.notifySessionRemoved(sid)
        }
      }
    }
    if (newlyRemoved.length > 0) {
      onSessionsChanged?.(newlyRemoved)
    }

    if (finishedNow.length > 0) {
      let needsSidebarResync = false
      let restoredAny = false
      for (const job of finishedNow) {
        const kindLabel = t(`sessionCleanup.jobKind.${job.kind}`)
        if ((job.kind === 'trash' || job.kind === 'restore') && job.succeeded > 0) needsSidebarResync = true
        if (job.kind === 'restore' && job.succeeded > 0) restoredAny = true
        if (job.status === 'failed') {
          notify({
            kind: 'error',
            message: t('sessionCleanup.jobFailedToast', { kind: kindLabel, error: job.error ?? 'Unknown error' }),
          })
        } else if (job.status === 'cancelled') {
          notify({
            kind: 'info',
            message: t('sessionCleanup.jobCancelledToast', {
              kind: kindLabel,
              completed: String(job.completed),
              total: String(job.total),
            }),
          })
        } else {
          notify({
            kind: job.failed > 0 ? 'info' : 'success',
            message: t('sessionCleanup.jobCompletedToast', {
              kind: kindLabel,
              succeeded: String(job.succeeded),
              skipped: String(job.skipped),
              failed: String(job.failed),
            }),
          })
        }
      }
      if (needsSidebarResync) {
        uiRefresh.refreshSessionListNow()
      }
      if (restoredAny) {
        onSessionsChanged?.([])
      }
      void loadCatalogRef.current({ silent: true })
      void loadTrashRef.current({ silent: true })
    }
  }, [notify, onActiveJobsChange, onSessionsChanged, t, uiRefresh])

  const loadJobs = useCallback(async (opts?: { readonly silent?: boolean }): Promise<void> => {
    if (jobsPollPromiseRef.current !== null) {
      if (opts?.silent) return
      setJobsLoading(true)
      try {
        await jobsPollPromiseRef.current
      } finally {
        setJobsLoading(false)
      }
      return
    }
    if (!opts?.silent) setJobsLoading(true)
    const run = (async (): Promise<void> => {
      try {
        const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/listJobs', {})
        if (!res.ok) {
          if (!opts?.silent) setErrorMessage(res.error.message)
          return
        }
        const value = res.value as SessionCleanupListJobsResult
        setJobsTrashCount(value.trashSummary.count)
        applyJobsUpdate(value.jobs)
      } catch (cause) {
        if (!opts?.silent) setErrorMessage(cause instanceof Error ? cause.message : String(cause))
      }
    })()
    jobsPollPromiseRef.current = run
    try {
      await run
    } finally {
      if (jobsPollPromiseRef.current === run) jobsPollPromiseRef.current = null
      if (!opts?.silent) setJobsLoading(false)
    }
  }, [services.rpc, applyJobsUpdate])

  useEffect(() => {
    void loadJobs({ silent: true })
  }, [loadJobs])

  useEffect(() => {
    if (tab === 'sessions') void loadCatalog()
    else if (tab === 'trash') void loadTrash()
    else void loadJobs()
  }, [tab, loadCatalog, loadTrash, loadJobs])

  const activeJobs = useMemo(() => jobs.filter(isActiveJob), [jobs])
  const activeJobCount = activeJobs.length
  const runningJob = useMemo(
    () => activeJobs.find((j) => j.status === 'running') ?? activeJobs[0] ?? null,
    [activeJobs],
  )

  useEffect(() => {
    if (activeJobCount === 0) return
    const timer = globalThis.setInterval(() => {
      void loadJobs({ silent: true })
    }, JOB_POLL_INTERVAL_MS)
    return () => globalThis.clearInterval(timer)
  }, [activeJobCount, loadJobs])

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (previewOpen) { setPreviewOpen(false); return }
      if (purgeConfirm !== null) { setPurgeConfirm(null); return }
      onClose()
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => document.removeEventListener('keydown', closeOnEscape)
  }, [previewOpen, purgeConfirm, onClose])

  const openTrashPreview = async (): Promise<void> => {
    const ids = [...selectedSessionIds]
    if (ids.length === 0) return
    setPreviewOpen(true)
    setPreview(null)
    setErrorMessage(null)
    if (ids.length > PREVIEW_DETAIL_MAX_SESSIONS) {
      setPreviewLoading(false)
      return
    }
    setPreviewLoading(true)
    try {
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/previewTrash', {
        sessionIds: ids,
        includeExternal,
      })
      if (res.ok) {
        setPreview(res.value as SessionCleanupPreviewTrashResult)
      }
    } catch {
      // Quick catalog summary remains visible even if detailed preview cannot run.
    } finally {
      setPreviewLoading(false)
    }
  }

  const startTrashJob = async (): Promise<void> => {
    const ids = [...selectedSessionIds]
    if (ids.length === 0) return
    setSubmitting(true)
    setErrorMessage(null)
    try {
      const titles: Record<string, string> = {}
      for (const item of catalog?.items ?? []) {
        if (selectedSessionIds.has(item.sessionId)) titles[item.sessionId] = item.title
      }
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/startTrash', {
        sessionIds: ids,
        includeExternal,
        titles,
      })
      if (!res.ok) {
        setErrorMessage(res.error.message)
        return
      }
      const created = res.value as SessionCleanupJobView
      setPreviewOpen(false)
      setPreview(null)
      setSelectedSessionIds(new Set())
      applyJobsUpdate([created, ...jobs.filter((j) => j.jobId !== created.jobId)])
      notify({ kind: 'info', message: t('sessionCleanup.jobQueuedToast') })
      setTab('tasks')
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }

  const queueRestartDeletion = async (sessionId: string): Promise<void> => {
    setQueuingRestartId(sessionId)
    setErrorMessage(null)
    try {
      const prepRes = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionDeletion/prepare', { sessionId })
      if (!prepRes.ok) {
        setErrorMessage(prepRes.error.message)
        return
      }
      const prepared = prepRes.value as SessionDeletionPrepareResult
      if (prepared.mode !== 'restart-required' || !prepared.operationId) {
        setErrorMessage(prepared.reasonMessage ?? 'Restart-time deletion is unavailable for this session')
        return
      }
      const commitRes = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionDeletion/commit', {
        operationId: prepared.operationId,
        mode: 'restart-required',
      })
      if (!commitRes.ok) {
        setErrorMessage(commitRes.error.message)
        return
      }
      const committed = commitRes.value as SessionDeletionCommitResult
      if (committed.status === 'queued') {
        setQueuedRestartIds((prev) => new Set([...prev, sessionId]))
        notify({ kind: 'success', message: t('sessionCleanup.queueRestartQueued') })
      } else {
        setErrorMessage(committed.message ?? 'Failed to schedule restart deletion')
      }
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setQueuingRestartId(null)
    }
  }

  const startRestoreJob = async (trashIds: readonly string[]): Promise<void> => {
    if (trashIds.length === 0) return
    setSubmitting(true)
    setErrorMessage(null)
    try {
      const idSet = new Set(trashIds)
      const titles: Record<string, string> = {}
      for (const entry of trashList?.items ?? []) {
        if (idSet.has(entry.trashId)) titles[entry.trashId] = entry.title
      }
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/startRestore', {
        trashIds,
        titles,
      })
      if (!res.ok) {
        setErrorMessage(res.error.message)
        return
      }
      const created = res.value as SessionCleanupJobView
      setSelectedTrashIds(new Set())
      applyJobsUpdate([created, ...jobs.filter((j) => j.jobId !== created.jobId)])
      notify({ kind: 'info', message: t('sessionCleanup.jobQueuedToast') })
      setTab('tasks')
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }

  const startPurgeJob = async (): Promise<void> => {
    if (purgeConfirm === null) return
    setSubmitting(true)
    setErrorMessage(null)
    try {
      const titles: Record<string, string> = {}
      for (const entry of trashList?.items ?? []) {
        titles[entry.trashId] = entry.title
      }
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/startPurge', {
        ...(purgeConfirm.emptyAll ? { emptyAll: true } : { trashIds: purgeConfirm.trashIds }),
        titles,
      })
      if (!res.ok) {
        setErrorMessage(res.error.message)
        return
      }
      const created = res.value as SessionCleanupJobView
      setPurgeConfirm(null)
      setSelectedTrashIds(new Set())
      applyJobsUpdate([created, ...jobs.filter((j) => j.jobId !== created.jobId)])
      notify({ kind: 'info', message: t('sessionCleanup.jobQueuedToast') })
      setTab('tasks')
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }

  const cancelJob = async (jobId: string): Promise<void> => {
    setCancellingJobId(jobId)
    setErrorMessage(null)
    try {
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/cancelJob', { jobId })
      if (!res.ok) {
        setErrorMessage(res.error.message)
        return
      }
      const updated = res.value as SessionCleanupJobView
      applyJobsUpdate(jobs.map((j) => (j.jobId === updated.jobId ? updated : j)))
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCancellingJobId(null)
    }
  }

  const clearFinishedJobs = async (): Promise<void> => {
    setErrorMessage(null)
    try {
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/clearFinishedJobs', {})
      if (!res.ok) {
        setErrorMessage(res.error.message)
        return
      }
      const value = res.value as SessionCleanupClearFinishedJobsResult
      applyJobsUpdate(value.jobs)
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const releaseMemorySessions = async (sessionIds: readonly string[], singleSessionId?: string): Promise<void> => {
    if (sessionIds.length === 0) return
    setEvictingMemory(true)
    setEvictingSessionId(singleSessionId ?? null)
    setErrorMessage(null)
    try {
      const res = await services.rpc.call(CODINGNS_RPC_CHANNEL, 'sessionCleanup/evictMemory', { sessionIds })
      if (!res.ok) {
        setErrorMessage(res.error.message)
        return
      }
      const value = res.value as SessionCleanupEvictMemoryResult
      if (!value.supported) {
        notify({ kind: 'info', message: t('sessionCleanup.releaseMemoryUnsupported') })
        return
      }
      if (value.evictedCount > 0) {
        uiRefresh.refreshSessionListNow()
      }
      if (value.evictedCount > 0 && value.skippedRunningCount === 0 && value.failedCount === 0) {
        notify({ kind: 'success', message: t('sessionCleanup.releaseMemoryToastSuccess', { count: String(value.evictedCount) }) })
      } else if (value.evictedCount > 0 || value.skippedRunningCount > 0 || value.failedCount > 0) {
        notify({
          kind: value.failedCount > 0 ? 'info' : 'success',
          message: t('sessionCleanup.releaseMemoryToastPartial', {
            evicted: String(value.evictedCount),
            skipped: String(value.skippedRunningCount),
            failed: String(value.failedCount),
          }),
        })
      } else {
        notify({ kind: 'info', message: t('sessionCleanup.releaseMemoryToastNone') })
      }
      await loadCatalog({ silent: true })
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setEvictingMemory(false)
      setEvictingSessionId(null)
    }
  }

  const items = catalog?.items ?? []
  const trashItems = trashList?.items ?? []
  const trashCount = jobsTrashCount ?? trashList?.items.length ?? catalog?.trashSummary.count ?? 0
  const sessionsCount = catalog?.totalCount ?? items.length
  const selectedItems = useMemo(
    () => items.filter((item) => selectedSessionIds.has(item.sessionId)),
    [items, selectedSessionIds],
  )
  const selectedSessionBytes = selectedItems.reduce((sum, item) => sum + item.dshBytes + (item.externalBytes ?? 0), 0)
  const selectedSubagents = selectedItems.reduce((sum, item) => sum + item.subagentCount, 0)
  const selectedDshBytes = selectedItems.reduce((sum, item) => sum + item.dshBytes, 0)
  const selectedExtBytes = selectedItems.reduce((sum, item) => sum + (item.externalBytes ?? 0), 0)
  const selectedAutoEvictCount = selectedItems.filter((item) => item.active && item.canEvictMemory === true).length
  const selectedActiveCount = selectedItems.filter((item) => item.active && item.canEvictMemory !== true).length
  const evictableIds = useMemo(
    () => items.filter((item) => item.canEvictMemory === true).map((item) => item.sessionId),
    [items],
  )
  const selectedEvictableIds = useMemo(
    () => selectedItems.filter((item) => item.canEvictMemory === true).map((item) => item.sessionId),
    [selectedItems],
  )
  const allSessionsSelected = items.length > 0 && selectedSessionIds.size === items.length
  const allTrashSelected = trashItems.length > 0 && selectedTrashIds.size === trashItems.length
  const finishedJobCount = jobs.length - activeJobCount

  const toggleSessionSelection = (sessionId: string): void => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  const toggleTrashSelection = (trashId: string): void => {
    setSelectedTrashIds((prev) => {
      const next = new Set(prev)
      if (next.has(trashId)) next.delete(trashId)
      else next.add(trashId)
      return next
    })
  }

  const toggleJobDetails = (jobId: string): void => {
    setExpandedJobIds((prev) => {
      const next = new Set(prev)
      if (next.has(jobId)) next.delete(jobId)
      else next.add(jobId)
      return next
    })
  }

  return createElement('div', {
    className: 'codingns-cleanup-overlay',
    role: 'presentation',
    onPointerDown: onClose,
  },
    createElement('div', {
      className: 'codingns-cleanup-dialog',
      role: 'dialog',
      'aria-modal': true,
      'aria-label': t('sessionCleanup.dialogTitle'),
      onPointerDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    },
      // Header
      createElement('div', { className: 'codingns-cleanup-header' },
        createElement('div', { className: 'codingns-cleanup-header-left' },
          createElement('span', { className: 'codingns-cleanup-header-icon', 'aria-hidden': true }, createBroomReactIcon()),
          createElement('div', { style: { display: 'grid', gap: 1, minWidth: 0 } },
            createElement('strong', { style: { fontSize: uiFontSize(14), fontWeight: 600, lineHeight: 1.35 } }, t('sessionCleanup.dialogTitle')),
            createElement('span', { style: { fontSize: uiFontSize(11.5), color: dshThemeColor.labelTertiary, lineHeight: 1.4 } }, t('sessionCleanup.dialogSubtitle')),
          ),
        ),
        createElement('div', { className: 'codingns-cleanup-header-actions' },
          createElement('button', {
            type: 'button',
            className: 'codingns-cleanup-icon-btn',
            'aria-label': t('sessionCleanup.refresh'),
            title: t('sessionCleanup.refresh'),
            disabled: tab === 'sessions' ? catalogLoading : tab === 'trash' ? trashLoading : jobsLoading,
            onClick: () => {
              if (tab === 'sessions') void loadCatalog()
              else if (tab === 'trash') void loadTrash()
              else void loadJobs()
            },
          }, createRefreshReactIcon()),
          createElement('button', {
            type: 'button',
            className: 'codingns-cleanup-icon-btn',
            'aria-label': t('sessionCleanup.close'),
            title: t('sessionCleanup.close'),
            onClick: onClose,
          }, createCloseReactIcon()),
        ),
      ),

      // Segmented tab switcher
      createElement('div', { className: 'codingns-cleanup-subheader' },
        createElement('div', { role: 'tablist', className: 'codingns-cleanup-segmented' },
          createElement('button', {
            type: 'button',
            role: 'tab',
            className: 'codingns-cleanup-seg-btn',
            'aria-selected': tab === 'sessions',
            onClick: () => setTab('sessions'),
          },
            createElement('span', null, t('sessionCleanup.tabSessions', { count: String(sessionsCount) }).replace(/[（(]\d+[）)]$/u, '').trim()),
            createElement('span', { className: 'codingns-cleanup-seg-count' }, String(sessionsCount)),
          ),
          createElement('button', {
            type: 'button',
            role: 'tab',
            className: 'codingns-cleanup-seg-btn',
            'aria-selected': tab === 'trash',
            onClick: () => setTab('trash'),
          },
            createElement('span', null, t('sessionCleanup.tabTrash', { count: String(trashCount) }).replace(/[（(]\d+[）)]$/u, '').trim()),
            createElement('span', { className: 'codingns-cleanup-seg-count' }, String(trashCount)),
          ),
          createElement('button', {
            type: 'button',
            role: 'tab',
            className: 'codingns-cleanup-seg-btn',
            'aria-selected': tab === 'tasks',
            onClick: () => setTab('tasks'),
          },
            activeJobCount > 0 && createElement('span', { className: 'codingns-cleanup-pulse-dot', 'aria-hidden': true }),
            createElement('span', null, t('sessionCleanup.tabTasks', { count: String(jobs.length) }).replace(/[（(]\d+[）)]$/u, '').trim()),
            createElement('span', { className: 'codingns-cleanup-seg-count' }, String(jobs.length)),
          ),
        ),
        tab === 'trash' && createElement('span', { style: { fontSize: uiFontSize(12), color: dshThemeColor.labelTertiary, fontVariantNumeric: 'tabular-nums' } },
          t('sessionCleanup.trashSummary', {
            count: String(trashItems.length),
            size: formatBytes(trashList?.totalBytes ?? 0),
          }),
        ),
        tab === 'tasks' && createElement('span', { style: { fontSize: uiFontSize(12), color: dshThemeColor.labelTertiary, fontVariantNumeric: 'tabular-nums' } },
          t('sessionCleanup.tasksSummary', {
            active: String(activeJobCount),
            total: String(jobs.length),
          }),
        ),
      ),

      // Main body
      createElement('div', { className: 'codingns-cleanup-body' },
        errorMessage !== null && createElement('div', {
          role: 'alert',
          className: 'codingns-cleanup-callout codingns-cleanup-callout-danger',
          style: { color: dshThemeColor.error },
        }, errorMessage),

        // Compact live background task banner on Sessions / Trash tabs
        tab !== 'tasks' && runningJob !== null && renderLiveBanner({
          job: runningJob,
          onViewTasks: () => setTab('tasks'),
          t,
        }),

        // TAB 1: Sessions
        tab === 'sessions' && createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1 } },
          catalog !== null && !catalog.backendSupported && createElement('div', { className: 'codingns-cleanup-callout codingns-cleanup-callout-warn' },
            t('sessionCleanup.backendUnsupportedBanner', { reason: catalog.backendReason ?? '' }),
          ),

          // Filter grid
          createElement('div', { className: 'codingns-cleanup-filters' },
            createElement('label', { className: 'codingns-cleanup-field' },
              createElement('span', { className: 'codingns-cleanup-field-label' }, t('sessionCleanup.filterWorkspace')),
              createElement('select', {
                className: 'codingns-cleanup-control',
                value: workspaceId,
                onChange: (e: { target: { value: string } }) => setWorkspaceId(e.target.value),
              },
                createElement('option', { value: '' }, t('sessionCleanup.filterWorkspaceAll')),
                ...(catalog?.workspaces ?? []).map((ws) =>
                  createElement('option', { key: ws.id, value: ws.id }, `${ws.title} (${ws.sessionCount})`),
                ),
                createElement('option', { value: SESSION_CLEANUP_WORKSPACE_NONE }, t('sessionCleanup.filterWorkspaceNone')),
              ),
            ),
            createElement('label', { className: 'codingns-cleanup-field' },
              createElement('span', { className: 'codingns-cleanup-field-label' }, t('sessionCleanup.filterArchive')),
              createElement('select', {
                className: 'codingns-cleanup-control',
                value: archiveFilter,
                onChange: (e: { target: { value: string } }) => setArchiveFilter(e.target.value as SessionCleanupArchiveFilter),
              },
                createElement('option', { value: 'all' }, t('sessionCleanup.filterArchiveAll')),
                createElement('option', { value: 'archived' }, t('sessionCleanup.filterArchiveArchived')),
                createElement('option', { value: 'active' }, t('sessionCleanup.filterArchiveActive')),
              ),
            ),
            createElement('label', { className: 'codingns-cleanup-field' },
              createElement('span', { className: 'codingns-cleanup-field-label' }, t('sessionCleanup.filterArchiveTime')),
              createElement('select', {
                className: 'codingns-cleanup-control',
                value: timePreset,
                onChange: (e: { target: { value: string } }) => {
                  const next = e.target.value as ArchiveTimePreset
                  setTimePreset(next)
                  if (next !== 'all' && archiveFilter === 'active') setArchiveFilter('archived')
                },
              },
                createElement('option', { value: 'all' }, t('sessionCleanup.filterTimeAll')),
                createElement('option', { value: '7d' }, t('sessionCleanup.filterTime7d')),
                createElement('option', { value: '30d' }, t('sessionCleanup.filterTime30d')),
                createElement('option', { value: '90d' }, t('sessionCleanup.filterTime90d')),
                createElement('option', { value: 'custom' }, t('sessionCleanup.filterTimeCustom')),
              ),
            ),
            createElement('label', { className: 'codingns-cleanup-field' },
              createElement('span', { className: 'codingns-cleanup-field-label' }, t('sessionCleanup.filterAdapter')),
              createElement('select', {
                className: 'codingns-cleanup-control',
                value: adapterId,
                onChange: (e: { target: { value: string } }) => setAdapterId(e.target.value),
              },
                createElement('option', { value: '' }, t('sessionCleanup.filterAdapterAll')),
                ...(catalog?.adapters ?? []).map((a) =>
                  createElement('option', { key: a.id, value: a.id }, `${a.name} (${a.count})`),
                ),
              ),
            ),
          ),

          timePreset === 'custom' && createElement('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
            createElement('label', { className: 'codingns-cleanup-field', style: { flex: '1 1 160px' } },
              createElement('span', { className: 'codingns-cleanup-field-label' }, t('sessionCleanup.filterTimeFrom')),
              createElement('input', {
                type: 'date',
                className: 'codingns-cleanup-control',
                value: customFrom,
                onChange: (e: { target: { value: string } }) => setCustomFrom(e.target.value),
              }),
            ),
            createElement('label', { className: 'codingns-cleanup-field', style: { flex: '1 1 160px' } },
              createElement('span', { className: 'codingns-cleanup-field-label' }, t('sessionCleanup.filterTimeTo')),
              createElement('input', {
                type: 'date',
                className: 'codingns-cleanup-control',
                value: customTo,
                onChange: (e: { target: { value: string } }) => setCustomTo(e.target.value),
              }),
            ),
          ),

          // Search input
          createElement('div', { className: 'codingns-cleanup-search-wrap' },
            createElement('span', { className: 'codingns-cleanup-search-icon', 'aria-hidden': true }, createSearchReactIcon()),
            createElement('input', {
              type: 'search',
              className: 'codingns-cleanup-control codingns-cleanup-search-input',
              value: query,
              placeholder: t('sessionCleanup.filterSearchPlaceholder'),
              onChange: (e: { target: { value: string } }) => setQuery(e.target.value),
            }),
          ),

          // Preview confirmation callout (confirmable immediately; enriches details asynchronously for small batches)
          previewOpen && createElement('div', { className: 'codingns-cleanup-callout codingns-cleanup-callout-accent' },
            createElement('strong', { style: { fontSize: uiFontSize(13) } }, t('sessionCleanup.previewTitle')),
            createElement('div', { style: { display: 'grid', gap: 6 } },
              preview !== null
                ? createElement('span', null, t('sessionCleanup.previewSummary', {
                  sessions: String(preview.totalSessions),
                  subagents: String(preview.totalSubagents),
                  dshSize: formatBytes(preview.totalDshBytes),
                  extSize: formatBytes(preview.totalExternalBytes),
                  attCount: String(preview.attachmentCount),
                  attSize: formatBytes(preview.totalAttachmentBytes),
                }))
                : createElement('span', null, t('sessionCleanup.previewQuickSummary', {
                  sessions: String(selectedSessionIds.size),
                  subagents: String(selectedSubagents),
                  dshSize: formatBytes(selectedDshBytes),
                  extSize: formatBytes(selectedExtBytes),
                })),
              previewLoading && createElement('span', { style: { fontSize: uiFontSize(11.5), color: dshThemeColor.labelTertiary } },
                t('sessionCleanup.previewLoading'),
              ),
              (preview?.autoEvictCount ?? selectedAutoEvictCount) > 0 && createElement('span', { style: { fontSize: uiFontSize(12), color: dshThemeColor.accent } },
                t('sessionCleanup.previewAutoEvictInfo', { count: String(preview?.autoEvictCount ?? selectedAutoEvictCount) }),
              ),
              (preview?.skippedActiveCount ?? selectedActiveCount) > 0 && createElement('span', { style: { color: dshThemeColor.warning } },
                t('sessionCleanup.previewActiveWarning', { count: String(preview?.skippedActiveCount ?? selectedActiveCount) }),
              ),
              createElement('span', { style: { fontSize: uiFontSize(12), color: dshThemeColor.labelSecondary } }, t('sessionCleanup.previewHint')),
              createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 2 } },
                createElement('button', {
                  type: 'button',
                  className: 'codingns-cleanup-btn',
                  disabled: submitting,
                  onClick: () => { setPreviewOpen(false); setPreview(null) },
                }, t('sessionCleanup.cancel')),
                createElement('button', {
                  type: 'button',
                  className: 'codingns-cleanup-btn codingns-cleanup-btn-primary',
                  disabled: submitting,
                  onClick: () => { void startTrashJob() },
                }, submitting ? t('sessionCleanup.movingToTrash') : t('sessionCleanup.confirmTrash')),
              ),
            ),
          ),

          // Unified list box
          createElement('div', { className: 'codingns-cleanup-list-box' },
            createElement('div', { className: 'codingns-cleanup-list-scroll' },
              catalogLoading
                ? createElement('div', { className: 'codingns-cleanup-empty' }, t('sessionCleanup.loading'))
                : items.length === 0
                  ? createElement('div', { className: 'codingns-cleanup-empty' }, t('sessionCleanup.emptySessions'))
                  : items.map((item) => renderSessionRow({
                    item,
                    checked: selectedSessionIds.has(item.sessionId),
                    disabled: submitting || evictingMemory || catalog?.backendSupported === false,
                    evicting: evictingSessionId === item.sessionId,
                    onToggle: () => toggleSessionSelection(item.sessionId),
                    onEvictMemory: () => { void releaseMemorySessions([item.sessionId], item.sessionId) },
                    t,
                  })),
            ),
          ),
        ),

        // TAB 2: Trash
        tab === 'trash' && createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1 } },
          trashList !== null && trashList.corruptedCount > 0 && createElement('div', { className: 'codingns-cleanup-callout codingns-cleanup-callout-warn' },
            t('sessionCleanup.trashCorruptedNotice', { count: String(trashList.corruptedCount) }),
          ),

          purgeConfirm !== null && createElement('div', { className: 'codingns-cleanup-callout codingns-cleanup-callout-danger' },
            createElement('strong', { style: { fontSize: uiFontSize(13), color: dshThemeColor.error } }, t('sessionCleanup.confirmPurgeTitle')),
            createElement('span', null, t('sessionCleanup.confirmPurgeBody', { count: String(purgeConfirm.count) })),
            createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 2 } },
              createElement('button', {
                type: 'button',
                className: 'codingns-cleanup-btn',
                disabled: submitting,
                onClick: () => setPurgeConfirm(null),
              }, t('sessionCleanup.cancel')),
              createElement('button', {
                type: 'button',
                className: 'codingns-cleanup-btn codingns-cleanup-btn-danger',
                disabled: submitting,
                onClick: () => { void startPurgeJob() },
              }, submitting ? t('sessionCleanup.purging') : t('sessionCleanup.confirmPurgeAction')),
            ),
          ),

          createElement('div', { className: 'codingns-cleanup-list-box' },
            createElement('div', { className: 'codingns-cleanup-list-scroll' },
              trashLoading
                ? createElement('div', { className: 'codingns-cleanup-empty' }, t('sessionCleanup.loadingTrash'))
                : trashItems.length === 0
                  ? createElement('div', { className: 'codingns-cleanup-empty' }, t('sessionCleanup.trashEmpty'))
                  : trashItems.map((entry) => renderTrashRow({
                    entry,
                    checked: selectedTrashIds.has(entry.trashId),
                    disabled: submitting,
                    onToggle: () => toggleTrashSelection(entry.trashId),
                    onRestore: () => { void startRestoreJob([entry.trashId]) },
                    onPurge: () => setPurgeConfirm({ trashIds: [entry.trashId], count: 1 }),
                    t,
                  })),
            ),
          ),
        ),

        // TAB 3: Background Tasks
        tab === 'tasks' && createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1 } },
          createElement('div', { className: 'codingns-cleanup-list-box' },
            createElement('div', { className: 'codingns-cleanup-list-scroll' },
              jobsLoading && jobs.length === 0
                ? createElement('div', { className: 'codingns-cleanup-empty' }, t('sessionCleanup.loadingTasks'))
                : jobs.length === 0
                  ? createElement('div', { className: 'codingns-cleanup-empty' }, t('sessionCleanup.tasksEmpty'))
                  : jobs.map((job) => renderJobCard({
                    job,
                    expanded: expandedJobIds.has(job.jobId),
                    cancelling: cancellingJobId === job.jobId,
                    queuedRestartIds,
                    queuingRestartId,
                    onToggleExpand: () => toggleJobDetails(job.jobId),
                    onCancel: () => { void cancelJob(job.jobId) },
                    onQueueRestart: (sid) => { void queueRestartDeletion(sid) },
                    t,
                  })),
            ),
          ),
        ),
      ),

      // Sticky footer action bar
      tab === 'sessions'
        ? createElement('div', { className: 'codingns-cleanup-footer' },
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } },
            createElement('button', {
              type: 'button',
              className: 'codingns-cleanup-btn codingns-cleanup-btn-ghost',
              disabled: submitting || items.length === 0,
              onClick: () => setSelectedSessionIds(
                allSessionsSelected ? new Set() : new Set(items.map((item) => item.sessionId)),
              ),
            }, allSessionsSelected
              ? t('sessionCleanup.clearSelection')
              : t('sessionCleanup.selectAll', { count: String(items.length) })),
            createElement('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: uiFontSize(12), color: dshThemeColor.labelSecondary, cursor: 'pointer' } },
              createElement('input', {
                type: 'checkbox',
                className: 'codingns-cleanup-checkbox',
                checked: includeExternal,
                disabled: submitting,
                onChange: (e: { target: { checked: boolean } }) => setIncludeExternal(e.target.checked),
              }),
              createElement('span', null, t('sessionCleanup.includeExternal')),
            ),
          ),
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            selectedSessionIds.size > 0 && createElement('span', {
              style: { fontSize: uiFontSize(12), color: dshThemeColor.labelSecondary, fontVariantNumeric: 'tabular-nums' },
            }, t('sessionCleanup.selectedSummary', {
              count: String(selectedSessionIds.size),
              size: formatBytes(selectedSessionBytes),
            })),
            (selectedEvictableIds.length > 0 || evictableIds.length > 0) && createElement('button', {
              type: 'button',
              className: 'codingns-cleanup-btn',
              disabled: submitting || evictingMemory,
              onClick: () => {
                const targets = selectedEvictableIds.length > 0 ? selectedEvictableIds : evictableIds
                void releaseMemorySessions(targets)
              },
            }, evictingMemory
              ? t('sessionCleanup.releasingMemory')
              : selectedEvictableIds.length > 0
                ? t('sessionCleanup.releaseMemorySelected', { count: String(selectedEvictableIds.length) })
                : t('sessionCleanup.releaseMemoryAll', { count: String(evictableIds.length) })),
            createElement('button', {
              type: 'button',
              className: 'codingns-cleanup-btn codingns-cleanup-btn-primary',
              disabled: submitting || evictingMemory || selectedSessionIds.size === 0 || catalog?.backendSupported === false,
              onClick: () => { void openTrashPreview() },
            }, submitting ? t('sessionCleanup.movingToTrash') : t('sessionCleanup.moveToTrash')),
          ),
        )
        : tab === 'trash'
          ? createElement('div', { className: 'codingns-cleanup-footer' },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              trashItems.length > 0 && createElement('button', {
                type: 'button',
                className: 'codingns-cleanup-btn codingns-cleanup-btn-ghost',
                disabled: submitting,
                onClick: () => setSelectedTrashIds(
                  allTrashSelected ? new Set() : new Set(trashItems.map((i) => i.trashId)),
                ),
              }, allTrashSelected
                ? t('sessionCleanup.clearSelection')
                : t('sessionCleanup.selectAll', { count: String(trashItems.length) })),
            ),
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              selectedTrashIds.size > 0 && createElement('button', {
                type: 'button',
                className: 'codingns-cleanup-btn',
                disabled: submitting,
                onClick: () => { void startRestoreJob([...selectedTrashIds]) },
              }, submitting ? t('sessionCleanup.restoring') : t('sessionCleanup.restoreSelected', { count: String(selectedTrashIds.size) })),
              selectedTrashIds.size > 0 && createElement('button', {
                type: 'button',
                className: 'codingns-cleanup-btn codingns-cleanup-btn-danger',
                disabled: submitting,
                onClick: () => setPurgeConfirm({ trashIds: [...selectedTrashIds], count: selectedTrashIds.size }),
              }, t('sessionCleanup.purgeSelected', { count: String(selectedTrashIds.size) })),
              trashItems.length > 0 && createElement('button', {
                type: 'button',
                className: 'codingns-cleanup-btn codingns-cleanup-btn-danger',
                disabled: submitting,
                onClick: () => setPurgeConfirm({ emptyAll: true, count: trashItems.length }),
              }, submitting ? t('sessionCleanup.purging') : t('sessionCleanup.emptyTrash')),
            ),
          )
          : createElement('div', { className: 'codingns-cleanup-footer' },
            createElement('span', { style: { fontSize: uiFontSize(12), color: dshThemeColor.labelTertiary, fontVariantNumeric: 'tabular-nums' } },
              t('sessionCleanup.tasksSummary', {
                active: String(activeJobCount),
                total: String(jobs.length),
              }),
            ),
            createElement('button', {
              type: 'button',
              className: 'codingns-cleanup-btn',
              disabled: finishedJobCount === 0,
              onClick: () => { void clearFinishedJobs() },
            }, t('sessionCleanup.tasksClearFinished')),
          ),
    ),
  )
}

function isActiveJob(job: SessionCleanupJobView): boolean {
  return job.status === 'queued' || job.status === 'running'
}

function computeJobPercent(job: SessionCleanupJobView): number {
  if (job.total <= 0) return isActiveJob(job) ? 0 : 100
  const raw = Math.round((job.completed / job.total) * 100)
  return Math.max(0, Math.min(100, raw))
}

function renderLiveBanner(input: {
  readonly job: SessionCleanupJobView
  readonly onViewTasks: () => void
  readonly t: ReturnType<typeof useCodingNsTranslator>
}): ReactElement {
  const { job, onViewTasks, t } = input
  const percent = computeJobPercent(job)
  const kindLabel = t(`sessionCleanup.jobKind.${job.kind}`)
  const phaseDetail = job.phase === 'attachment-gc'
    ? t('sessionCleanup.jobPhaseAttachmentGc')
    : job.currentItemTitle !== null
      ? t('sessionCleanup.jobRunningBannerCurrent', { title: job.currentItemTitle })
      : job.status === 'queued'
        ? t('sessionCleanup.jobPhaseQueued')
        : null

  return createElement('div', { className: 'codingns-cleanup-live-banner', 'data-codingns-cleanup-live-banner': 'true' },
    createElement('div', { className: 'codingns-cleanup-live-banner-top' },
      createElement('div', { className: 'codingns-cleanup-live-banner-text' },
        createElement('span', { className: 'codingns-cleanup-pulse-dot', 'aria-hidden': true }),
        createElement('span', { style: { fontWeight: 500, whiteSpace: 'nowrap' } },
          t('sessionCleanup.jobRunningBanner', {
            kind: kindLabel,
            completed: String(job.completed),
            total: String(job.total),
            percent: String(percent),
          }),
        ),
        phaseDetail !== null && createElement('span', {
          style: { color: dshThemeColor.labelSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          title: phaseDetail,
        }, `· ${phaseDetail}`),
      ),
      createElement('button', {
        type: 'button',
        className: 'codingns-cleanup-btn codingns-cleanup-btn-sm',
        onClick: onViewTasks,
      }, t('sessionCleanup.jobViewTasks')),
    ),
    createElement('div', { className: 'codingns-cleanup-progress-track', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': Math.max(1, job.total), 'aria-valuenow': job.completed },
      createElement('div', { className: 'codingns-cleanup-progress-fill', style: { width: `${percent}%` } }),
    ),
  )
}

function renderJobCard(input: {
  readonly job: SessionCleanupJobView
  readonly expanded: boolean
  readonly cancelling: boolean
  readonly queuedRestartIds: ReadonlySet<string>
  readonly queuingRestartId: string | null
  readonly onToggleExpand: () => void
  readonly onCancel: () => void
  readonly onQueueRestart: (sessionId: string) => void
  readonly t: ReturnType<typeof useCodingNsTranslator>
}): ReactElement {
  const { job, expanded, cancelling, queuedRestartIds, queuingRestartId, onToggleExpand, onCancel, onQueueRestart, t } = input
  const active = isActiveJob(job)
  const percent = computeJobPercent(job)
  const kindLabel = t(`sessionCleanup.jobKind.${job.kind}`)
  const statusLabel = t(`sessionCleanup.jobStatus.${job.status}`)
  const pillClass = job.status === 'running'
    ? 'codingns-cleanup-pill codingns-cleanup-pill-accent'
    : job.status === 'completed'
      ? 'codingns-cleanup-pill codingns-cleanup-pill-success'
      : job.status === 'failed'
        ? 'codingns-cleanup-pill codingns-cleanup-pill-danger'
        : job.status === 'completed_with_errors' || job.status === 'cancelled'
          ? 'codingns-cleanup-pill codingns-cleanup-pill-warn'
          : 'codingns-cleanup-pill codingns-cleanup-pill-subtle'
  const progressTone = job.status === 'completed'
    ? 'success'
    : job.status === 'failed'
      ? 'danger'
      : job.status === 'completed_with_errors' || job.status === 'cancelled'
        ? 'warn'
        : 'accent'

  const phaseText = job.cancelRequested && active
    ? t('sessionCleanup.jobCancelling')
    : job.status === 'queued'
      ? t('sessionCleanup.jobPhaseQueued')
      : job.phase === 'attachment-gc'
        ? t('sessionCleanup.jobPhaseAttachmentGc')
        : active && job.currentItemTitle !== null
          ? t('sessionCleanup.jobPhaseProcessing', { title: job.currentItemTitle })
          : job.error !== undefined
            ? job.error
            : null

  const issueItems = job.items.filter((item) => item.status !== 'trashed' && item.status !== 'restored' && item.status !== 'purged')
  const visibleDetails = expanded ? job.items : issueItems

  return createElement('div', {
    key: job.jobId,
    className: 'codingns-cleanup-job-card',
    'data-job-id': job.jobId,
    'data-job-status': job.status,
  },
    createElement('div', { className: 'codingns-cleanup-job-header' },
      createElement('div', { className: 'codingns-cleanup-job-title-group' },
        active && createElement('span', { className: 'codingns-cleanup-pulse-dot', 'aria-hidden': true }),
        createElement('span', { className: 'codingns-cleanup-job-title' }, kindLabel),
        createElement('span', { className: pillClass }, statusLabel),
        createElement('span', { style: { fontSize: uiFontSize(11.5), color: dshThemeColor.labelTertiary, fontVariantNumeric: 'tabular-nums' } },
          formatTime(job.finishedAt ?? job.startedAt ?? job.createdAt),
        ),
      ),
      active && createElement('button', {
        type: 'button',
        className: 'codingns-cleanup-btn codingns-cleanup-btn-sm',
        disabled: cancelling || job.cancelRequested,
        onClick: onCancel,
      }, t('sessionCleanup.jobCancel')),
    ),

    createElement('div', { className: 'codingns-cleanup-progress-row' },
      createElement('div', {
        className: 'codingns-cleanup-progress-track',
        role: 'progressbar',
        'aria-label': kindLabel,
        'aria-valuemin': 0,
        'aria-valuemax': Math.max(1, job.total),
        'aria-valuenow': job.completed,
      },
        createElement('div', {
          className: 'codingns-cleanup-progress-fill',
          'data-tone': progressTone,
          style: { width: `${percent}%` },
        }),
      ),
      createElement('span', { className: 'codingns-cleanup-progress-num' }, `${job.completed} / ${job.total} (${percent}%)`),
    ),

    phaseText !== null && createElement('div', {
      className: 'codingns-cleanup-job-phase',
      style: job.status === 'failed' ? { color: dshThemeColor.error } : undefined,
      title: phaseText,
    }, phaseText),

    createElement('div', { className: 'codingns-cleanup-job-meta' },
      createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        createElement('span', null, t('sessionCleanup.jobStats', {
          succeeded: String(job.succeeded),
          skipped: String(job.skipped),
          failed: String(job.failed),
        })),
        job.freedBytes > 0 && createElement('span', { 'aria-hidden': true }, '·'),
        job.freedBytes > 0 && createElement('span', null, t('sessionCleanup.jobFreed', { size: formatBytes(job.freedBytes) })),
      ),
      job.items.length > 0 && createElement('button', {
        type: 'button',
        className: 'codingns-cleanup-btn codingns-cleanup-btn-sm codingns-cleanup-btn-ghost',
        onClick: onToggleExpand,
      }, expanded
        ? t('sessionCleanup.jobHideDetails')
        : t('sessionCleanup.jobShowDetails', { count: String(job.items.length) })),
    ),

    job.attachmentGc !== undefined && createElement('div', { style: { fontSize: uiFontSize(11.5), color: dshThemeColor.labelSecondary } },
      t('sessionCleanup.purgeReportSummary', {
        purged: String(job.succeeded),
        freed: formatBytes(job.freedBytes),
        scanned: String(job.attachmentGc.scannedSessions),
        removed: String(job.attachmentGc.removedObjects),
        shared: String(job.attachmentGc.skippedShared),
      }),
      job.attachmentGc.aborted && createElement('div', { style: { color: dshThemeColor.warning, marginTop: 2 } },
        t('sessionCleanup.purgeReportAborted'),
      ),
    ),

    visibleDetails.length > 0 && createElement('div', { className: 'codingns-cleanup-job-details' },
      !expanded && issueItems.length > 0 && createElement('div', {
        style: { fontSize: uiFontSize(11), fontWeight: 500, color: dshThemeColor.warning },
      }, t('sessionCleanup.jobIssuesHeader', { count: String(issueItems.length) })),
      ...visibleDetails.map((item) => createElement('div', {
        key: `${job.jobId}-${item.id}`,
        className: 'codingns-cleanup-job-detail-row',
      },
        createElement('span', {
          style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
          title: item.message ? `${item.title}: ${item.message}` : item.title,
        }, `${item.title}${item.message ? ` — ${item.message}` : ''}`),
        createElement('div', { style: { flex: 'none', display: 'flex', alignItems: 'center', gap: 6 } },
          item.freedBytes !== undefined && item.freedBytes > 0 && createElement('span', { className: 'codingns-cleanup-size' }, formatBytes(item.freedBytes)),
          item.status === 'skipped-active' && item.canQueueRestartDeletion === true
            ? createElement('button', {
              type: 'button',
              className: 'codingns-cleanup-btn codingns-cleanup-btn-sm',
              disabled: queuingRestartId === item.sessionId || queuedRestartIds.has(item.sessionId),
              onClick: () => onQueueRestart(item.sessionId),
            }, queuedRestartIds.has(item.sessionId)
              ? t('sessionCleanup.queueRestartQueued')
              : queuingRestartId === item.sessionId
                ? t('sessionCleanup.queueRestartBusy')
                : t('sessionCleanup.queueRestartAction'))
            : createElement('span', {
              className: item.status === 'trashed' || item.status === 'restored' || item.status === 'purged'
                ? 'codingns-cleanup-pill codingns-cleanup-pill-success'
                : item.status === 'skipped-active'
                  ? 'codingns-cleanup-pill codingns-cleanup-pill-warn'
                  : 'codingns-cleanup-pill codingns-cleanup-pill-danger',
            }, item.status),
        ),
      )),
    ),
  )
}

function formatActiveReasons(
  reasons: readonly string[],
  t: ReturnType<typeof useCodingNsTranslator>,
): string {
  if (reasons.length === 0) return ''
  const labels = reasons.map((reason) => {
    const key = `sessionCleanup.reason.${reason}`
    const translated = t(key)
    return translated === key ? reason : translated
  })
  return [...new Set(labels)].join(' / ')
}

function renderSessionRow(input: {
  readonly item: SessionCleanupItem
  readonly checked: boolean
  readonly disabled: boolean
  readonly evicting: boolean
  readonly onToggle: () => void
  readonly onEvictMemory: () => void
  readonly t: ReturnType<typeof useCodingNsTranslator>
}): ReactElement {
  const { item, checked, disabled, evicting, onToggle, onEvictMemory, t } = input
  const timeText = item.archived && item.archivedAt !== null
    ? t('sessionCleanup.archivedAtLabel', { time: formatTime(item.archivedAt) })
    : t('sessionCleanup.updatedAtLabel', { time: formatTime(item.updatedAt) })
  const isMemoryResidentOnly = item.active && item.memoryResidentOnly === true
  const activeReasonsText = formatActiveReasons(item.activeReasons, t)

  return createElement('label', {
    key: item.sessionId,
    className: 'codingns-cleanup-row',
    'data-selected': checked ? 'true' : 'false',
  },
    createElement('input', {
      type: 'checkbox',
      className: 'codingns-cleanup-checkbox',
      checked,
      disabled,
      onChange: onToggle,
    }),
    createElement('div', { className: 'codingns-cleanup-row-main' },
      createElement('div', { className: 'codingns-cleanup-row-top' },
        createElement('span', { className: 'codingns-cleanup-row-title', title: `${item.title} (${item.sessionId})` }, item.title),
        createElement('span', { className: 'codingns-cleanup-pill' }, item.adapterName),
        item.workspaceTitle !== null && createElement('span', { className: 'codingns-cleanup-pill' }, item.workspaceTitle),
        item.archived && createElement('span', { className: 'codingns-cleanup-pill codingns-cleanup-pill-subtle' }, t('sessionCleanup.badgeArchived')),
        item.archivedAtSource === 'estimated' && createElement('span', { className: 'codingns-cleanup-pill codingns-cleanup-pill-subtle' }, t('sessionCleanup.badgeEstimated')),
        item.subagentCount > 0 && createElement('span', { className: 'codingns-cleanup-pill codingns-cleanup-pill-subtle' }, t('sessionCleanup.badgeSubagents', { count: String(item.subagentCount) })),
        isMemoryResidentOnly
          ? createElement('span', {
            className: 'codingns-cleanup-pill codingns-cleanup-pill-accent',
            title: t('sessionCleanup.badgeMemoryResidentTooltip'),
          }, t('sessionCleanup.badgeMemoryResident'))
          : item.active && createElement('span', {
            className: 'codingns-cleanup-pill codingns-cleanup-pill-warn',
            title: activeReasonsText !== '' ? t('sessionCleanup.badgeActiveTooltip', { reasons: activeReasonsText }) : undefined,
          }, t('sessionCleanup.badgeActive')),
      ),
      createElement('div', { className: 'codingns-cleanup-row-meta' },
        createElement('span', null, timeText),
        createElement('span', { 'aria-hidden': true }, '·'),
        createElement('span', { title: item.externalReason ?? '' }, t(`sessionCleanup.externalSupport.${item.externalSupport}`)),
      ),
    ),
    createElement('div', { className: 'codingns-cleanup-row-right' },
      item.canEvictMemory === true && createElement('button', {
        type: 'button',
        className: 'codingns-cleanup-btn codingns-cleanup-btn-sm',
        disabled,
        onClick: (event: { preventDefault(): void; stopPropagation(): void }) => {
          event.preventDefault()
          event.stopPropagation()
          onEvictMemory()
        },
      }, evicting ? t('sessionCleanup.releasingMemory') : t('sessionCleanup.releaseMemoryRow')),
      createElement('span', { className: 'codingns-cleanup-size' }, formatBytes(item.dshBytes)),
    ),
  )
}

function renderTrashRow(input: {
  readonly entry: SessionTrashEntryView
  readonly checked: boolean
  readonly disabled: boolean
  readonly onToggle: () => void
  readonly onRestore: () => void
  readonly onPurge: () => void
  readonly t: ReturnType<typeof useCodingNsTranslator>
}): ReactElement {
  const { entry, checked, disabled, onToggle, onRestore, onPurge, t } = input
  return createElement('div', {
    key: entry.trashId,
    className: 'codingns-cleanup-row',
    'data-selected': checked ? 'true' : 'false',
    style: { cursor: 'default' },
  },
    createElement('input', {
      type: 'checkbox',
      className: 'codingns-cleanup-checkbox',
      checked,
      disabled,
      onChange: onToggle,
    }),
    createElement('div', { className: 'codingns-cleanup-row-main' },
      createElement('div', { className: 'codingns-cleanup-row-top' },
        createElement('span', { className: 'codingns-cleanup-row-title', title: `${entry.title} (${entry.rootSessionId})` }, entry.title),
        createElement('span', { className: 'codingns-cleanup-pill' }, entry.adapterName),
        entry.workspaceTitle !== null && createElement('span', { className: 'codingns-cleanup-pill' }, entry.workspaceTitle),
        entry.subagentCount > 0 && createElement('span', { className: 'codingns-cleanup-pill codingns-cleanup-pill-subtle' }, t('sessionCleanup.badgeSubagents', { count: String(entry.subagentCount) })),
      ),
      createElement('div', { className: 'codingns-cleanup-row-meta' },
        createElement('span', null, t('sessionCleanup.trashedAtLabel', { time: formatTime(entry.trashedAt) })),
        createElement('span', { 'aria-hidden': true }, '·'),
        createElement('span', { title: entry.externalReason ?? '' }, t(`sessionCleanup.externalMode.${entry.externalMode}`)),
        entry.attachmentCount > 0 && createElement('span', { 'aria-hidden': true }, '·'),
        entry.attachmentCount > 0 && createElement('span', null, t('sessionCleanup.attachmentsCount', {
          count: String(entry.attachmentCount),
          size: formatBytes(entry.attachmentBytes),
        })),
      ),
    ),
    createElement('div', { className: 'codingns-cleanup-row-right' },
      createElement('span', { className: 'codingns-cleanup-size' }, formatBytes(entry.dshBytes + entry.externalBytes)),
      createElement('button', {
        type: 'button',
        className: 'codingns-cleanup-btn codingns-cleanup-btn-sm',
        disabled,
        onClick: onRestore,
      }, t('sessionCleanup.restoreRow')),
      createElement('button', {
        type: 'button',
        className: 'codingns-cleanup-btn codingns-cleanup-btn-sm codingns-cleanup-btn-danger',
        disabled,
        onClick: onPurge,
      }, t('sessionCleanup.purgeRow')),
    ),
  )
}

function createBroomReactIcon(): ReactElement {
  return createElement('svg', {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
  },
    ...BROOM_PATHS.map((d) => createElement('path', { key: d, d })),
  )
}

function createRefreshReactIcon(): ReactElement {
  return createElement('svg', {
    width: 15,
    height: 15,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
  },
    createElement('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
    createElement('path', { d: 'M21 3v6h-6' }),
  )
}

function createCloseReactIcon(): ReactElement {
  return createElement('svg', {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
  },
    createElement('path', { d: 'M18 6 6 18' }),
    createElement('path', { d: 'm6 6 12 12' }),
  )
}

function createSearchReactIcon(): ReactElement {
  return createElement('svg', {
    width: 14,
    height: 14,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
  },
    createElement('circle', { cx: 11, cy: 11, r: 7 }),
    createElement('path', { d: 'm20 20-3.5-3.5' }),
  )
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '-'
  const d = new Date(timestampMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
