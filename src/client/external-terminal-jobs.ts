import { createElement, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type {
  ExternalTerminalJobListResponse,
  ExternalTerminalJobOutputResponse,
  ExternalTerminalJobStopResponse,
  ExternalTerminalJobView,
} from '../shared/contracts/external-terminal-jobs.js'
import type {
  DshSessionPanelActivitiesAdapter,
  DshSessionPanelActivityItem,
  DshSessionPanelActivityStatus,
} from '../dsh-capabilities/client/session-panel-activities-adapter.js'
import {
  DshTerminalBlock,
  resolveTerminalIcon,
  type DshTerminalBlockLabels,
} from '../dsh-capabilities/client/primitives-adapter.js'
import { callCliRpc } from './cli-catalog.js'
import type { CodingNsRpcClient } from './features/types.js'
import { resolveCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from './locale.js'
import { sessionAdapterId, subscribeSessionAdapters } from './session-adapter-cache.js'
import { dshThemeColor } from './theme.js'

export const EXTERNAL_TERMINAL_JOBS_ACTIVITY_ID = 'codingns-external-terminal-jobs'
const ACTIVE_POLL_INTERVAL_MS = 1_000
const IDLE_POLL_INTERVAL_MS = 2_500
const OUTPUT_POLL_INTERVAL_MS = 1_000
const UNSUPPORTED_BACKOFF_MS = 30_000
const JOB_HOVER_COMMAND_MAX_CHARS = 200
const EMPTY_JOBS: readonly ExternalTerminalJobView[] = []

export interface ExternalTerminalJobsUiOptions {
  readonly adapter: DshSessionPanelActivitiesAdapter
  readonly rpc: CodingNsRpcClient
  readonly locale?: CodingNsLocale
  readonly getAdapterId?: (sessionId: string) => string | undefined
  readonly subscribeAdapters?: (listener: () => void) => () => void
  readonly activePollMs?: number
  readonly idlePollMs?: number
  readonly outputPollMs?: number
}

interface SessionRosterEntry {
  refs: number
  revision: number
  jobs: readonly ExternalTerminalJobView[]
  timer: ReturnType<typeof setTimeout> | undefined
  inFlight: boolean
  unsupportedUntil: number
  abort: AbortController | null
  readonly listeners: Set<() => void>
  readonly stopHandlers: Map<string, () => Promise<boolean>>
  adapterUnsubscribe?: (() => void) | undefined
  visibilityCleanup?: (() => void) | undefined
}

function isLiveJob(job: ExternalTerminalJobView): boolean {
  return job.status === 'running' || job.status === 'stopping'
}

function activityStatusOf(job: ExternalTerminalJobView): DshSessionPanelActivityStatus {
  if (job.status === 'completed' && job.exitCode !== undefined && job.exitCode !== 0) return 'failed'
  switch (job.status) {
    case 'running':
    case 'stopping':
      return 'running'
    case 'detached':
      return 'inactive'
    case 'completed':
      return 'done'
    case 'killed':
      return 'canceled'
    case 'failed':
      return 'failed'
    default:
      return 'inactive'
  }
}

function statusLabel(status: ExternalTerminalJobView['status'], t: CodingNsTranslator): string {
  switch (status) {
    case 'running': return t('externalJobs.status.running')
    case 'stopping': return t('externalJobs.status.stopping')
    case 'detached': return t('externalJobs.status.detached')
    case 'completed': return t('externalJobs.status.completed')
    case 'killed': return t('externalJobs.status.killed')
    case 'failed': return t('externalJobs.status.failed')
    default: return status
  }
}

function stateLabelOf(job: ExternalTerminalJobView, t: CodingNsTranslator): string {
  if (job.progress !== undefined) return job.progress
  if (job.detail !== undefined) return job.detail
  if (job.status === 'completed' && job.exitCode !== undefined && job.exitCode !== 0) {
    return t('externalJobs.terminal.exitCode', { code: job.exitCode })
  }
  return statusLabel(job.status, t)
}

function jobTitleOf(kind: string, t: CodingNsTranslator): string {
  if (kind === 'bash') return t('externalJobs.hover.bash')
  if (kind === 'pwsh') return t('externalJobs.hover.pwsh')
  if (kind === 'monitor') return t('externalJobs.hover.monitor')
  return t('externalJobs.hover.other', { kind })
}

function truncateJobCommand(command: string): string {
  if (command.length <= JOB_HOVER_COMMAND_MAX_CHARS) return command
  return `${command.slice(0, JOB_HOVER_COMMAND_MAX_CHARS)}…`
}

function terminalLabels(t: CodingNsTranslator): DshTerminalBlockLabels {
  return {
    commandLine: (n) => t('externalJobs.terminal.commandLine', { n }),
    signal: (signal) => t('externalJobs.terminal.signal', { signal }),
    exitCode: (code) => t('externalJobs.terminal.exitCode', { code }),
    noExitCode: t('externalJobs.terminal.noExitCode'),
    running: t('externalJobs.terminal.running'),
    failed: t('externalJobs.terminal.failed'),
    done: t('externalJobs.terminal.done'),
    copy: t('externalJobs.terminal.copy'),
    copied: t('externalJobs.terminal.copied'),
    noOutput: t('externalJobs.terminal.noOutput'),
    collapseAria: t('externalJobs.terminal.collapseAria'),
    collapse: t('externalJobs.terminal.collapse'),
    expandAria: (n) => t('externalJobs.terminal.expandAria', { n }),
    expand: (n) => t('externalJobs.terminal.expand', { n }),
  }
}

/** Project Host external terminal jobs into DSH SessionPanel activity items. */
export function projectExternalTerminalJobActivities(
  rows: readonly ExternalTerminalJobView[],
  options: {
    readonly stopHandler: (jobId: string) => () => Promise<boolean>
    readonly t: CodingNsTranslator
  },
): readonly DshSessionPanelActivityItem[] {
  const { stopHandler, t } = options
  return rows.map((job): DshSessionPanelActivityItem => {
    const live = isLiveJob(job)
    const durationMs = live || job.finishedAt === undefined ? undefined : Math.max(0, job.finishedAt - job.startedAt)
    return {
      id: job.id,
      status: activityStatusOf(job),
      text: job.label,
      time: live ? job.startedAt : (job.finishedAt ?? job.startedAt),
      ...(live ? {} : { weight: 0 }),
      ...(job.observable ? { action: { kind: 'expand' as const } } : {}),
      ...(job.status === 'running' && job.stoppable ? { onStop: stopHandler(job.id) } : {}),
      details: {
        title: jobTitleOf(job.kind, t),
        statusText: stateLabelOf(job, t),
        ...(job.description !== undefined && job.description !== job.label ? { description: [job.description] } : {}),
        ...(durationMs === undefined ? {} : { usage: { durationMs } }),
      },
    }
  })
}

function isUnknownRpcError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /未知 CLI RPC|unknown.*rpc|not allowed|unsupported/iu.test(message)
}

/**
 * Register external Agent terminal jobs into DSH's floating Session panel
 * (alongside Environment / Background jobs), using the same native icon,
 * hover command preview, and expandable TerminalBlock output drawer.
 */
export function registerExternalTerminalJobsUi(options: ExternalTerminalJobsUiOptions): () => void {
  const t = resolveCodingNsTranslator(options.locale)
  const getAdapterId = options.getAdapterId ?? sessionAdapterId
  const subscribeAdapters = options.subscribeAdapters ?? subscribeSessionAdapters
  const activePollMs = options.activePollMs ?? ACTIVE_POLL_INTERVAL_MS
  const idlePollMs = options.idlePollMs ?? IDLE_POLL_INTERVAL_MS
  const outputPollMs = options.outputPollMs ?? OUTPUT_POLL_INTERVAL_MS
  const TerminalIcon = resolveTerminalIcon()

  const sessions = new Map<string, SessionRosterEntry>()
  const globalListeners = new Set<() => void>()
  let disposed = false

  const emitSession = (entry: SessionRosterEntry): void => {
    for (const listener of entry.listeners) listener()
    for (const listener of globalListeners) listener()
  }

  const getJobs = (sessionId: string): readonly ExternalTerminalJobView[] =>
    sessions.get(sessionId)?.jobs ?? EMPTY_JOBS

  const clearTimer = (entry: SessionRosterEntry): void => {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  const scheduleNextPoll = (sessionId: string, entry: SessionRosterEntry): void => {
    clearTimer(entry)
    if (disposed || entry.refs <= 0) return
    if (typeof document !== 'undefined' && document.hidden) return
    const adapter = getAdapterId(sessionId)
    if (adapter === 'dsh' && entry.jobs.length === 0) return
    const now = Date.now()
    if (entry.unsupportedUntil > now) {
      entry.timer = setTimeout(() => { void pollSession(sessionId, entry) }, entry.unsupportedUntil - now)
      return
    }
    const delay = entry.jobs.some(isLiveJob) ? activePollMs : idlePollMs
    entry.timer = setTimeout(() => { void pollSession(sessionId, entry) }, delay)
  }

  const pollSession = async (sessionId: string, entry: SessionRosterEntry): Promise<void> => {
    if (disposed || entry.refs <= 0 || entry.inFlight) return
    clearTimer(entry)
    const adapter = getAdapterId(sessionId)
    if (adapter === 'dsh' && entry.jobs.length === 0) return
    if (entry.unsupportedUntil > Date.now()) {
      scheduleNextPoll(sessionId, entry)
      return
    }
    entry.inFlight = true
    const controller = new AbortController()
    entry.abort = controller
    try {
      const response = await callCliRpc<ExternalTerminalJobListResponse>(
        options.rpc,
        'terminal-jobs/list',
        { sessionId },
        controller.signal,
      )
      if (disposed || entry.refs <= 0 || controller.signal.aborted) return
      const nextJobs = Array.isArray(response?.jobs) ? response.jobs : EMPTY_JOBS
      const nextRevision = typeof response?.revision === 'number' ? response.revision : entry.revision + 1
      if (nextRevision !== entry.revision || !sameJobViews(entry.jobs, nextJobs)) {
        entry.revision = nextRevision
        entry.jobs = nextJobs
        emitSession(entry)
      }
    } catch (error) {
      if (!controller.signal.aborted && isUnknownRpcError(error)) {
        entry.unsupportedUntil = Date.now() + UNSUPPORTED_BACKOFF_MS
      }
    } finally {
      if (entry.abort === controller) entry.abort = null
      entry.inFlight = false
      scheduleNextPoll(sessionId, entry)
    }
  }

  const acquireSession = (sessionId: string, listener: () => void): () => void => {
    let entry = sessions.get(sessionId)
    if (entry === undefined) {
      entry = {
        refs: 0,
        revision: -1,
        jobs: EMPTY_JOBS,
        timer: undefined,
        inFlight: false,
        unsupportedUntil: 0,
        abort: null,
        listeners: new Set(),
        stopHandlers: new Map(),
      }
      sessions.set(sessionId, entry)
    }
    entry.refs += 1
    entry.listeners.add(listener)

    if (entry.refs === 1) {
      const target = entry
      target.adapterUnsubscribe = subscribeAdapters(() => {
        if (!disposed && target.refs > 0) void pollSession(sessionId, target)
      })
      if (typeof document !== 'undefined') {
        const onVisibility = (): void => {
          if (document.hidden) clearTimer(target)
          else if (!disposed && target.refs > 0) void pollSession(sessionId, target)
        }
        document.addEventListener('visibilitychange', onVisibility)
        target.visibilityCleanup = () => { document.removeEventListener('visibilitychange', onVisibility) }
      }
      void pollSession(sessionId, target)
    }

    let released = false
    return () => {
      if (released) return
      released = true
      entry.listeners.delete(listener)
      entry.refs -= 1
      if (entry.refs > 0) return
      clearTimer(entry)
      entry.abort?.abort()
      entry.abort = null
      entry.adapterUnsubscribe?.()
      entry.adapterUnsubscribe = undefined
      entry.visibilityCleanup?.()
      entry.visibilityCleanup = undefined
      if (sessions.get(sessionId) === entry) sessions.delete(sessionId)
    }
  }

  const stopJob = async (sessionId: string, jobId: string): Promise<boolean> => {
    try {
      const response = await callCliRpc<ExternalTerminalJobStopResponse>(
        options.rpc,
        'terminal-jobs/stop',
        { sessionId, jobId },
      )
      const entry = sessions.get(sessionId)
      if (entry !== undefined) void pollSession(sessionId, entry)
      return response?.ok === true
    } catch {
      return false
    }
  }

  const useSessionJob = (sessionId: string, itemId: string): ExternalTerminalJobView | undefined =>
    useSyncExternalStore(
      (listener) => {
        globalListeners.add(listener)
        return () => { globalListeners.delete(listener) }
      },
      () => getJobs(sessionId).find((candidate) => candidate.id === itemId),
      () => undefined,
    )

  function HoverCommand({ sessionId, itemId }: { readonly sessionId: string; readonly itemId: string }): ReactNode {
    const job = useSessionJob(sessionId, itemId)
    if (job === undefined) return null
    return createElement('code', {
      'data-codingns-external-job-command': '',
      style: {
        display: '-webkit-box',
        WebkitLineClamp: 4,
        WebkitBoxOrient: 'vertical',
        overflow: 'hidden',
        fontFamily: 'var(--dsw-font-family-mono, monospace)',
        fontSize: '12px',
        lineHeight: 1.45,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        color: dshThemeColor.labelSecondary,
      },
    }, truncateJobCommand(job.label))
  }

  function OutputDrawer({ sessionId, itemId }: { readonly sessionId: string; readonly itemId: string }): ReactNode {
    const job = useSessionJob(sessionId, itemId)
    const [output, setOutput] = useState<ExternalTerminalJobOutputResponse | null>(null)
    const [error, setError] = useState<string | null>(null)
    const labels = useMemo(() => terminalLabels(t), [])
    const live = job !== undefined && isLiveJob(job)
    const jobStatus = job?.status

    useEffect(() => {
      if (job === undefined) return
      let cancelled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let controller: AbortController | null = null

      const fetchOutput = async (): Promise<void> => {
        if (cancelled) return
        controller?.abort()
        controller = new AbortController()
        try {
          const result = await callCliRpc<ExternalTerminalJobOutputResponse | null>(
            options.rpc,
            'terminal-jobs/output',
            { sessionId, jobId: itemId },
            controller.signal,
          )
          if (cancelled || controller.signal.aborted) return
          if (result !== null && result !== undefined) {
            setOutput(result)
            setError(null)
          }
        } catch (err) {
          if (cancelled || controller.signal.aborted) return
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          if (!cancelled && live) {
            timer = setTimeout(() => { void fetchOutput() }, outputPollMs)
          }
        }
      }

      void fetchOutput()
      return () => {
        cancelled = true
        if (timer !== undefined) clearTimeout(timer)
        controller?.abort()
      }
    }, [sessionId, itemId, live, jobStatus])

    if (job === undefined) return null
    return createElement('div', {
      'data-codingns-external-job-output': itemId,
      style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 280, overflow: 'auto' },
    },
    output?.truncated ? createElement('div', {
      style: { fontSize: '11px', color: dshThemeColor.labelTertiary },
    }, t('externalJobs.output.truncated')) : null,
    error !== null ? createElement('div', {
      style: { fontSize: '11px', color: dshThemeColor.error },
    }, t('externalJobs.output.error', { error })) : null,
    createElement(DshTerminalBlock, {
      command: job.label,
      output: output?.text ?? '',
      running: live,
      copyText: job.label,
      runStateDot: false,
      maxLines: Number.POSITIVE_INFINITY,
      labels,
    }))
  }

  const unregister = options.adapter.register(
    {
      id: EXTERNAL_TERMINAL_JOBS_ACTIVITY_ID,
      order: 301,
      title: () => t('externalJobs.title'),
      observe: (sessionId) => {
        let cachedRows: readonly ExternalTerminalJobView[] | undefined
        let cachedLocaleRevision = -1
        let cachedItems: readonly DshSessionPanelActivityItem[] = []
        const stopHandlers = new Map<string, () => Promise<boolean>>()
        const stopHandler = (jobId: string): () => Promise<boolean> => {
          let handler = stopHandlers.get(jobId)
          if (handler === undefined) {
            handler = () => stopJob(sessionId, jobId)
            stopHandlers.set(jobId, handler)
          }
          return handler
        }
        return {
          getSnapshot: () => {
            const rows = getJobs(sessionId)
            const localeRevision = options.locale?.getSnapshot().revision ?? 0
            if (rows !== cachedRows || localeRevision !== cachedLocaleRevision) {
              cachedRows = rows
              cachedLocaleRevision = localeRevision
              cachedItems = projectExternalTerminalJobActivities(rows, { stopHandler, t })
            }
            return cachedItems
          },
          subscribe: (listener) => {
            const releaseSession = acquireSession(sessionId, listener)
            const releaseLocale = options.locale?.subscribe(listener)
            return () => {
              releaseLocale?.()
              releaseSession()
            }
          },
        }
      },
    },
    {
      icon: () => createElement(TerminalIcon, { size: 16 }),
      itemDetails: (props) => createElement(HoverCommand, props),
      itemContent: (props) => createElement(OutputDrawer, props),
    },
  )

  return () => {
    disposed = true
    unregister()
    for (const entry of sessions.values()) {
      clearTimer(entry)
      entry.abort?.abort()
      entry.adapterUnsubscribe?.()
      entry.visibilityCleanup?.()
    }
    sessions.clear()
    globalListeners.clear()
  }
}

function sameJobViews(left: readonly ExternalTerminalJobView[], right: readonly ExternalTerminalJobView[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a.id !== b.id
      || a.status !== b.status
      || a.label !== b.label
      || a.description !== b.description
      || a.progress !== b.progress
      || a.detail !== b.detail
      || a.exitCode !== b.exitCode
      || a.startedAt !== b.startedAt
      || a.finishedAt !== b.finishedAt
      || a.stoppable !== b.stoppable
      || a.observable !== b.observable) return false
  }
  return true
}
