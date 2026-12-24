import { open as openFile } from 'node:fs/promises'
import type { CodingNsAgentToolEvent } from '../../shared/contracts/cli-adapter.js'
import type {
  ExternalTerminalJobListResponse,
  ExternalTerminalJobOutputResponse,
  ExternalTerminalJobStatus,
  ExternalTerminalJobStopResponse,
  ExternalTerminalJobView,
} from '../../shared/contracts/external-terminal-jobs.js'

const LIVE_OUTPUT_MAX_BYTES = 256 * 1024
const SETTLED_OUTPUT_MAX_BYTES = 64 * 1024
const OUTPUT_FILE_TAIL_MAX_BYTES = 256 * 1024
const MAX_SETTLED_JOBS_PER_SESSION = 20
const MAX_TRACKED_SESSIONS = 256
const MAX_LABEL_CHARS = 512
const MAX_EXITED_RUNTIMES_PER_SESSION = 32
const MAX_FOLLOWUP_CALLS_PER_SESSION = 128

/** Driver-reported lifecycle update for an external background shell/terminal task. */
export interface CodingNsExternalBackgroundTaskUpdate {
  readonly sessionId: string
  readonly adapterId: string
  readonly taskId: string
  readonly toolUseId?: string
  readonly kind?: string
  readonly label?: string
  readonly description?: string
  readonly status?: ExternalTerminalJobStatus
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  /** Host-only path to the task's output log; never exposed to Clients. */
  readonly outputFile?: string
  readonly outputAppend?: string
  readonly stoppable?: boolean
}

/** Authoritative snapshot of live background tasks reported by a driver (e.g. Claude `background_tasks_changed`). */
export interface CodingNsExternalBackgroundTaskSnapshot {
  readonly sessionId: string
  readonly adapterId: string
  readonly tasks: readonly Omit<CodingNsExternalBackgroundTaskUpdate, 'sessionId' | 'adapterId'>[]
}

interface InternalJobRecord {
  id: string
  readonly sessionId: string
  readonly adapterId: string
  /** Optional external task id (e.g. Claude task_id, Antigravity TaskId, Codex session ID). */
  taskId?: string
  /** Exact key stored in `bucket.byTaskId` for 1:1 cleanup on rebind/remove. */
  taskKey?: string | undefined
  /** Optional originating tool call id linked to this job. */
  toolUseId?: string
  /** Exact key stored in `bucket.byToolUseId` for 1:1 cleanup on merge/remove. */
  toolUseKey?: string
  /** Process runtime instance active when this job was observed. */
  runtimeId?: string
  kind: string
  label: string
  description?: string
  status: ExternalTerminalJobStatus
  progress?: string | undefined
  detail?: string | undefined
  exitCode?: number | undefined
  startedAt: number
  finishedAt?: number
  /** Internal timestamp used to prune inactive detached jobs alongside settled ones. */
  detachedAt?: number | undefined
  background: boolean
  stoppable: boolean
  output: string
  outputTruncated: boolean
  outputFile?: string
}

interface ExitedRuntimeRecord {
  readonly adapterId: string
  readonly outcome: 'failed' | 'detached'
  readonly reason?: string
}

interface FollowupCallContext {
  readonly adapterId: string
  readonly runtimeId?: string
  readonly callId: string
  readonly key: string
  readonly refId?: string
  readonly action?: string
}

interface SessionJobBucket {
  revision: number
  readonly jobs: Map<string, InternalJobRecord>
  readonly byTaskId: Map<string, string>
  readonly byToolUseId: Map<string, string>
  readonly followupCalls: Map<string, FollowupCallContext>
  updatedAt: number
}

export interface AdapterProcessExitOptions {
  readonly reason?: string
  readonly outcome?: 'failed' | 'detached'
  readonly runtimeId?: string
}

export interface CodingNsExternalTerminalJobRegistryOptions {
  readonly now?: () => number
  readonly stopTask?: (sessionId: string, adapterId: string, taskId: string) => Promise<boolean> | boolean
  readonly readFileTail?: (filePath: string, maxBytes: number) => Promise<{ readonly text: string; readonly truncated: boolean } | null>
}

const SHELL_TOOL_KEYS = new Set([
  'bash',
  'shell',
  'shell_command',
  'run_shell_command',
  'run_command',
  'command_execution',
  'run_terminal_command',
  'exec_command',
  'execute_command',
  'terminal',
  'run_in_terminal',
  'command',
  'pwsh',
  'powershell',
  'run_powershell',
  'monitor',
])

const FOLLOWUP_STATUS_TOOL_KEYS = new Set([
  'command_status',
  'manage_task',
  'write_stdin',
  'task_output',
  'taskoutput',
  'bash_output',
  'bashoutput',
  'task_stop',
  'taskstop',
  'kill_shell',
  'killshell',
])

/**
 * Host-side registry tracking running and backgrounded external Agent terminal
 * calls per DSH session. Mirrors DSH native `dsh-tool-bash` semantics without
 * writing into `ctx.jobs` (avoiding native `tool-jobs` inbox wakeups and
 * remaining compatible with PeerHost and unloaded sessions).
 */
export class CodingNsExternalTerminalJobRegistry {
  private readonly buckets = new Map<string, SessionJobBucket>()
  /**
   * Runtime lifecycle state kept separate from evictable job buckets so pure-chat
   * turns do not consume bucket slots and bucket eviction cannot drop pending exit state.
   */
  private readonly activeRuntimes = new Map<string, Map<string, string>>()
  private readonly exitedRuntimes = new Map<string, Map<string, ExitedRuntimeRecord>>()
  private readonly now: () => number
  private readonly readFileTailImpl: (filePath: string, maxBytes: number) => Promise<{ readonly text: string; readonly truncated: boolean } | null>
  private readonly stopTaskImpl?: (sessionId: string, adapterId: string, taskId: string) => Promise<boolean> | boolean

  constructor(options: CodingNsExternalTerminalJobRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.readFileTailImpl = options.readFileTail ?? readFileTailBytes
    if (options.stopTask !== undefined) this.stopTaskImpl = options.stopTask
  }

  /** Observe any unified `tool-event` from an external Agent turn. */
  observeToolEvent(sessionId: string, adapterId: string, event: CodingNsAgentToolEvent): void {
    const sid = sessionId.trim()
    if (sid === '') return
    const key = normalizeToolKey(event.toolName)
    if (FOLLOWUP_STATUS_TOOL_KEYS.has(key)) {
      this.observeFollowupToolEvent(sid, adapterId, event, key)
      return
    }
    if (!SHELL_TOOL_KEYS.has(key)) return

    const bucket = this.ensureBucket(sid)
    const callId = event.callId?.trim() || undefined
    const activeRuntimeId = this.activeRuntimes.get(sid)?.get(adapterId)
    const callLookupKey = callId === undefined ? undefined : makeToolUseLookupKey(adapterId, activeRuntimeId, callId)
    const parsedInput = parseJsonRecord(event.input)
    const command = extractCommandText(parsedInput, event.input)
    const description = extractDescriptionText(parsedInput, event.detail)
    const kind = inferJobKind(key, command)
    const explicitBackground = isExplicitBackgroundTool(key, parsedInput)
    const resultText = event.output ?? event.error
    const callExistingId = callLookupKey === undefined ? undefined : bucket.byToolUseId.get(callLookupKey)
    let record = callExistingId === undefined ? undefined : bucket.jobs.get(callExistingId)
    const knownBackground = explicitBackground || record?.background === true
    const bgSignal = extractBackgroundSignalFromOutput(resultText, adapterId, knownBackground)
    const taskExistingId = bgSignal?.taskId === undefined ? undefined : bucket.byTaskId.get(makeTaskLookupKey(adapterId, bgSignal.taskId))
    if (record === undefined && taskExistingId !== undefined) {
      const candidate = bucket.jobs.get(taskExistingId)
      // Reuse an existing task record only when it belongs to the same adapter and is not a hard terminal record.
      if (candidate !== undefined && candidate.adapterId === adapterId && !isTerminalStatus(candidate.status)) {
        record = candidate
      }
    }
    const isBackground = knownBackground || bgSignal !== null || record?.background === true

    const terminalEvent = event.status === 'completed' || event.status === 'failed'
    if (record === undefined) {
      // Ignore already-settled foreground-only events that never ran in the background.
      if (terminalEvent && !isBackground) return
      let jobId = bgSignal?.taskId !== undefined
        ? makeTaskJobId(adapterId, bgSignal.taskId)
        : makeToolJobId(adapterId, callId ?? `${this.now()}-${bucket.jobs.size + 1}`)
      if (bucket.jobs.has(jobId)) {
        const suffix = activeRuntimeId ?? `${this.now()}-${bucket.jobs.size + 1}`
        jobId = `${jobId}#${suffix}`
        let counter = 2
        while (bucket.jobs.has(jobId)) {
          jobId = `${jobId}-${counter}`
          counter += 1
        }
      }
      const taskKey = bgSignal?.taskId === undefined ? undefined : makeTaskLookupKey(adapterId, bgSignal.taskId)
      record = {
        id: jobId,
        sessionId: sid,
        adapterId,
        ...(bgSignal?.taskId === undefined ? {} : { taskId: bgSignal.taskId }),
        ...(taskKey === undefined ? {} : { taskKey }),
        ...(callId === undefined ? {} : { toolUseId: callId }),
        ...(callLookupKey === undefined ? {} : { toolUseKey: callLookupKey }),
        ...(activeRuntimeId === undefined ? {} : { runtimeId: activeRuntimeId }),
        kind,
        label: trimLabel(command ?? description ?? event.toolName),
        ...(description !== undefined ? { description } : {}),
        status: 'running',
        startedAt: this.now(),
        background: isBackground,
        stoppable: bgSignal?.taskId !== undefined && adapterId === 'claude-code',
        output: '',
        outputTruncated: false,
        ...(bgSignal?.outputFile === undefined ? {} : { outputFile: bgSignal.outputFile }),
      }
      bucket.jobs.set(record.id, record)
      if (callLookupKey !== undefined) bucket.byToolUseId.set(callLookupKey, record.id)
      if (taskKey !== undefined) bucket.byTaskId.set(taskKey, record.id)
    } else {
      if (callId !== undefined && callLookupKey !== undefined && record.toolUseKey === undefined) {
        record.toolUseId = callId
        record.toolUseKey = callLookupKey
        bucket.byToolUseId.set(callLookupKey, record.id)
      }
      if (record.runtimeId === undefined && activeRuntimeId !== undefined) record.runtimeId = activeRuntimeId
      if (command !== undefined && (record.label === '' || record.label === record.description || isGenericLabel(record.label))) {
        record.label = trimLabel(command)
      }
      if (description !== undefined && record.description === undefined) record.description = description
      if (kind !== 'bash' && record.kind === 'bash') record.kind = kind
      if (isBackground) record.background = true
    }

    if (bgSignal !== null) {
      if (bgSignal.outputFile !== undefined) record.outputFile = bgSignal.outputFile
      if (bgSignal.taskId !== undefined && record.taskId !== bgSignal.taskId) {
        record = this.linkTaskId(bucket, record, bgSignal.taskId)
        if (adapterId === 'claude-code') record.stoppable = true
      }
    }

    if (event.output !== undefined) {
      // For backgrounded tool_result notices ("Command running in background..."),
      // do not overwrite actual live/output-file stream with the launcher ack unless empty.
      const isLauncherAck = terminalEvent && record.background && bgSignal !== null
      if (!isLauncherAck) {
        applyOutput(record, event.output, event.outputMode ?? 'snapshot', LIVE_OUTPUT_MAX_BYTES)
      }
    }
    if (event.error !== undefined && event.status === 'failed') {
      applyOutput(record, event.error, 'snapshot', LIVE_OUTPUT_MAX_BYTES)
    }

    if (terminalEvent) {
      if (record.background) {
        // Tool call itself failed (e.g. spawn error / denied) → background process never started.
        if (event.status === 'failed') {
          this.settleRecord(bucket, record, 'failed', {
            detail: firstLine(event.error) ?? 'failed',
          })
        } else if (adapterId === 'antigravity' && bgSignal === null && event.output !== undefined) {
          // An Antigravity command originally flagged background (e.g. IsDaemon) may still
          // report an explicit exit code directly in its terminal tool output.
          const exited = detectCommandExitFromOutput(event.output)
          if (exited !== null) {
            this.settleRecord(bucket, record, exited.status, {
              exitCode: exited.exitCode,
              detail: exited.detail,
            })
          }
        }
        // Otherwise keep `running` until the driver reports background task settlement.
      } else {
        // Foreground command finished synchronously: remove just like DSH native `dsh-tool-bash`.
        this.removeRecord(bucket, record.id)
      }
    }

    // If the owning process already exited before this buffered tool event was drained,
    // immediately reconcile the newly observed background record so it cannot stay stuck running.
    if (record.runtimeId !== undefined && isLiveStatus(record.status) && bucket.jobs.has(record.id)) {
      const exited = this.exitedRuntimes.get(sid)?.get(record.runtimeId)
      if (exited !== undefined && exited.adapterId === adapterId) {
        if (!record.background) {
          this.removeRecord(bucket, record.id)
        } else {
          this.applyProcessExitToRecord(bucket, record, exited.outcome, exited.reason)
        }
      }
    }

    this.pruneSettled(bucket)
    this.touchBucket(bucket)
  }

  /** Apply an incremental background task lifecycle event from a driver (e.g. Claude Code). */
  upsertBackgroundTask(update: CodingNsExternalBackgroundTaskUpdate): void {
    const sid = update.sessionId.trim()
    const taskId = update.taskId.trim()
    if (sid === '' || taskId === '') return
    const bucket = this.ensureBucket(sid)

    let record: InternalJobRecord | undefined
    const taskKey = makeTaskLookupKey(update.adapterId, taskId)
    const byTask = bucket.byTaskId.get(taskKey)
    if (byTask !== undefined) record = bucket.jobs.get(byTask)

    const toolUseId = update.toolUseId?.trim() || undefined
    const activeRuntimeId = this.activeRuntimes.get(sid)?.get(update.adapterId)
    const toolUseKey = toolUseId === undefined ? undefined : makeToolUseLookupKey(update.adapterId, activeRuntimeId, toolUseId)
    if (toolUseId !== undefined && toolUseKey !== undefined) {
      const byTool = bucket.byToolUseId.get(toolUseKey)
      const toolRecord = byTool === undefined ? undefined : bucket.jobs.get(byTool)
      if (record === undefined && toolRecord !== undefined) {
        record = this.linkTaskId(bucket, toolRecord, taskId)
      } else if (record !== undefined && toolRecord !== undefined && toolRecord.id !== record.id) {
        this.mergeInto(bucket, record, toolRecord)
      }
    }

    if (record === undefined) {
      const id = makeTaskJobId(update.adapterId, taskId)
      const status = update.status ?? 'running'
      record = {
        id,
        sessionId: sid,
        adapterId: update.adapterId,
        taskId,
        taskKey,
        ...(toolUseId === undefined ? {} : { toolUseId }),
        ...(toolUseKey === undefined ? {} : { toolUseKey }),
        ...(activeRuntimeId === undefined ? {} : { runtimeId: activeRuntimeId }),
        kind: normalizeJobKind(update.kind),
        label: trimLabel(update.label ?? update.description ?? taskId),
        ...(update.description !== undefined ? { description: update.description } : {}),
        status,
        ...(update.progress !== undefined ? { progress: update.progress } : {}),
        ...(update.detail !== undefined ? { detail: update.detail } : {}),
        ...(update.exitCode !== undefined ? { exitCode: update.exitCode } : {}),
        startedAt: this.now(),
        ...(isTerminalStatus(status) ? { finishedAt: this.now() } : {}),
        background: true,
        stoppable: update.stoppable ?? update.adapterId === 'claude-code',
        output: '',
        outputTruncated: false,
        ...(update.outputFile === undefined ? {} : { outputFile: update.outputFile }),
      }
      bucket.jobs.set(record.id, record)
      bucket.byTaskId.set(taskKey, record.id)
      if (toolUseKey !== undefined) bucket.byToolUseId.set(toolUseKey, record.id)
    } else {
      record.background = true
      if (toolUseId !== undefined && toolUseKey !== undefined && record.toolUseKey === undefined) {
        record.toolUseId = toolUseId
        record.toolUseKey = toolUseKey
        bucket.byToolUseId.set(toolUseKey, record.id)
      }
      if (update.kind !== undefined && (record.kind === 'bash' || update.kind !== 'bash')) {
        record.kind = normalizeJobKind(update.kind)
      }
      if (update.label !== undefined && update.label.trim() !== '' && (isGenericLabel(record.label) || record.label === taskId || record.label === record.description)) {
        record.label = trimLabel(update.label)
      }
      if (update.description !== undefined && update.description.trim() !== '') {
        record.description = update.description.trim()
        if (record.label === taskId || isGenericLabel(record.label)) record.label = trimLabel(record.description)
      }
      if (update.outputFile !== undefined && update.outputFile.trim() !== '') {
        record.outputFile = update.outputFile.trim()
      }
      if (update.stoppable !== undefined) record.stoppable = update.stoppable
      if (update.progress !== undefined && isLiveStatus(record.status)) {
        record.progress = update.progress
      }
      if (update.outputAppend !== undefined && update.outputAppend !== '') {
        applyOutput(record, update.outputAppend, 'delta', LIVE_OUTPUT_MAX_BYTES)
      }
      if (update.status !== undefined) {
        if (isTerminalStatus(update.status)) {
          this.settleRecord(bucket, record, update.status, {
            ...(update.detail === undefined ? {} : { detail: update.detail }),
            ...(update.exitCode === undefined ? {} : { exitCode: update.exitCode }),
          })
        } else if (update.status === 'detached') {
          this.detachRecord(bucket, record, update.detail)
        } else if (!isTerminalStatus(record.status)) {
          record.status = update.status
          record.detachedAt = undefined
        }
      }
    }

    this.pruneSettled(bucket)
    this.touchBucket(bucket)
  }

  /** Reconcile live background tasks for one session/adapter against an authoritative snapshot. */
  reconcileBackgroundTasks(snapshot: CodingNsExternalBackgroundTaskSnapshot): void {
    const sid = snapshot.sessionId.trim()
    if (sid === '') return
    const liveTaskIds = new Set<string>()
    for (const item of snapshot.tasks) {
      const taskId = item.taskId.trim()
      if (taskId === '') continue
      liveTaskIds.add(taskId)
      this.upsertBackgroundTask({
        ...item,
        sessionId: sid,
        adapterId: snapshot.adapterId,
        taskId,
        status: item.status ?? 'running',
      })
    }
    const bucket = this.buckets.get(sid)
    if (bucket === undefined) return
    let changed = false
    for (const record of bucket.jobs.values()) {
      if (record.adapterId !== snapshot.adapterId || !record.background || record.taskId === undefined) continue
      if (!isLiveStatus(record.status)) continue
      if (liveTaskIds.has(record.taskId)) continue
      // Task vanished from authoritative running list without an explicit notification.
      const finalStatus: ExternalTerminalJobStatus = record.status === 'stopping' ? 'killed' : 'completed'
      this.settleRecord(bucket, record, finalStatus, {
        ...(finalStatus === 'killed' ? { detail: 'cancelled by the user' } : {}),
      })
      changed = true
    }
    if (changed) {
      this.pruneSettled(bucket)
      this.touchBucket(bucket)
    }
  }

  /** Clean up foreground-only running entries when a turn finishes (not when suspended for next step). */
  onTurnSettled(sessionId: string): void {
    const sid = sessionId.trim()
    // Release active-runtime protection for runtimes whose process already exited and whose turn stream has now drained.
    const active = this.activeRuntimes.get(sid)
    const exited = this.exitedRuntimes.get(sid)
    if (active !== undefined && exited !== undefined) {
      for (const [adapterId, runtimeId] of active) {
        if (exited.has(runtimeId)) active.delete(adapterId)
      }
      if (active.size === 0) this.activeRuntimes.delete(sid)
    }
    const bucket = this.buckets.get(sid)
    if (bucket === undefined) return
    bucket.followupCalls.clear()
    let changed = false
    for (const [id, record] of [...bucket.jobs.entries()]) {
      if (record.background || !isLiveStatus(record.status)) continue
      this.removeRecord(bucket, id)
      changed = true
    }
    if (changed) this.touchBucket(bucket)
  }

  /** Track a newly started adapter runtime instance and detach any unclosed jobs from an earlier instance. */
  onAdapterProcessStarted(sessionId: string, adapterId: string, runtimeId: string): void {
    const sid = sessionId.trim()
    const rid = runtimeId.trim()
    if (sid === '' || rid === '') return
    let sessionRuntimes = this.activeRuntimes.get(sid)
    if (sessionRuntimes === undefined) {
      sessionRuntimes = new Map()
      this.activeRuntimes.set(sid, sessionRuntimes)
    }
    const previousRuntimeId = sessionRuntimes.get(adapterId)
    sessionRuntimes.set(adapterId, rid)
    const bucket = this.buckets.get(sid)
    if (bucket === undefined || previousRuntimeId === undefined || previousRuntimeId === rid) return
    let changed = false
    for (const record of [...bucket.jobs.values()]) {
      if (record.adapterId !== adapterId || !isLiveStatus(record.status)) continue
      if (record.runtimeId !== undefined && record.runtimeId !== previousRuntimeId) continue
      if (!record.background) {
        this.removeRecord(bucket, record.id)
      } else {
        this.applyProcessExitToRecord(bucket, record, 'detached')
      }
      changed = true
    }
    if (changed) {
      this.pruneSettled(bucket)
      this.touchBucket(bucket)
    }
  }

  /** Settle or detach still-running background tasks owned by a driver process that exited. */
  onAdapterProcessExited(sessionId: string, adapterId: string, reasonOrOptions?: string | AdapterProcessExitOptions): void {
    const sid = sessionId.trim()
    if (sid === '') return
    const options: AdapterProcessExitOptions = typeof reasonOrOptions === 'string'
      ? { reason: reasonOrOptions }
      : (reasonOrOptions ?? {})
    const outcome = options.outcome ?? 'failed'
    const runtimeId = options.runtimeId?.trim() || undefined
    if (runtimeId !== undefined) {
      this.rememberExitedRuntime(sid, runtimeId, {
        adapterId,
        outcome,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      })
    }
    const bucket = this.buckets.get(sid)
    if (bucket === undefined) return
    const currentRuntimeId = this.activeRuntimes.get(sid)?.get(adapterId)
    let changed = false
    for (const record of [...bucket.jobs.values()]) {
      if (record.adapterId !== adapterId || !isLiveStatus(record.status)) continue
      if (runtimeId !== undefined) {
        if (record.runtimeId !== undefined) {
          if (record.runtimeId !== runtimeId) continue
        } else if (currentRuntimeId !== undefined && currentRuntimeId !== runtimeId) {
          // A newer runtime is already active; do not touch untagged jobs that may belong to it.
          continue
        }
      }
      if (!record.background) {
        this.removeRecord(bucket, record.id)
      } else {
        this.applyProcessExitToRecord(bucket, record, outcome, options.reason)
      }
      changed = true
    }
    if (changed) {
      this.pruneSettled(bucket)
      this.touchBucket(bucket)
    }
  }

  list(sessionId: string): ExternalTerminalJobListResponse {
    const bucket = this.buckets.get(sessionId.trim())
    if (bucket === undefined) return { revision: 0, jobs: [] }
    return {
      revision: bucket.revision,
      jobs: [...bucket.jobs.values()].map(toView),
    }
  }

  async readOutput(sessionId: string, jobId: string): Promise<ExternalTerminalJobOutputResponse | null> {
    const bucket = this.buckets.get(sessionId.trim())
    const record = bucket?.jobs.get(jobId)
    if (record === undefined) return null
    if (record.outputFile !== undefined) {
      const fromFile = await this.readFileTailImpl(record.outputFile, OUTPUT_FILE_TAIL_MAX_BYTES)
      if (fromFile !== null && (fromFile.text.length > 0 || record.output.length === 0)) {
        return {
          id: record.id,
          text: fromFile.text,
          truncated: fromFile.truncated,
          status: record.status,
          ...(record.detail === undefined ? {} : { detail: record.detail }),
          ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
        }
      }
    }
    return {
      id: record.id,
      text: record.output,
      truncated: record.outputTruncated,
      status: record.status,
      ...(record.detail === undefined ? {} : { detail: record.detail }),
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    }
  }

  async stop(sessionId: string, jobId: string): Promise<ExternalTerminalJobStopResponse> {
    const sid = sessionId.trim()
    const bucket = this.buckets.get(sid)
    const record = bucket?.jobs.get(jobId)
    if (bucket === undefined || record === undefined) {
      return { ok: false, reason: 'job not found' }
    }
    if (isTerminalStatus(record.status)) {
      return { ok: true, status: record.status }
    }
    if (!isLiveStatus(record.status)) {
      return { ok: false, status: record.status, reason: 'job is no longer tracked' }
    }
    if (!record.stoppable || record.taskId === undefined || this.stopTaskImpl === undefined) {
      return { ok: false, status: record.status, reason: 'stop is not supported for this job' }
    }
    const accepted = await this.stopTaskImpl(sid, record.adapterId, record.taskId)
    if (!accepted) {
      return { ok: false, status: record.status, reason: 'stop request was not accepted' }
    }
    if (!isTerminalStatus(record.status)) {
      record.status = 'stopping'
      this.touchBucket(bucket)
    }
    return { ok: true, status: record.status }
  }

  clearSession(sessionId: string): void {
    const sid = sessionId.trim()
    this.buckets.delete(sid)
    this.activeRuntimes.delete(sid)
    this.exitedRuntimes.delete(sid)
  }

  clear(): void {
    this.buckets.clear()
    this.activeRuntimes.clear()
    this.exitedRuntimes.clear()
  }

  private observeFollowupToolEvent(sessionId: string, adapterId: string, event: CodingNsAgentToolEvent, key: string): void {
    const bucket = this.buckets.get(sessionId)
    if (bucket === undefined) return
    const parsedInput = parseJsonRecord(event.input)
    const callId = event.callId?.trim() || undefined
    const activeRuntimeId = this.activeRuntimes.get(sessionId)?.get(adapterId)
    const callKey = callId === undefined ? undefined : makeFollowupCallKey(adapterId, activeRuntimeId, callId)
    let matchedKey = callKey
    let cached = callKey === undefined ? undefined : bucket.followupCalls.get(callKey)
    if (cached === undefined && callId !== undefined) {
      // A buffered terminal follow-up event may arrive after the runtime changed or exited;
      // fall back to an unconsumed context matching the same adapter and callId.
      for (const [candidateKey, candidate] of bucket.followupCalls) {
        if (candidate.adapterId === adapterId && candidate.callId === callId) {
          matchedKey = candidateKey
          cached = candidate
          break
        }
      }
    }
    const refId = extractFollowupTaskRef(parsedInput, key) ?? cached?.refId
    const action = (parsedInput === null ? undefined : stringField(parsedInput, 'Action', 'action')?.toLowerCase()) ?? cached?.action
    const terminal = event.status === 'completed' || event.status === 'failed'

    if (callId !== undefined) {
      if (terminal) {
        if (matchedKey !== undefined) bucket.followupCalls.delete(matchedKey)
        if (callKey !== undefined && callKey !== matchedKey) bucket.followupCalls.delete(callKey)
      } else if (callKey !== undefined && (refId !== undefined || action !== undefined)) {
        if (bucket.followupCalls.size >= MAX_FOLLOWUP_CALLS_PER_SESSION && !bucket.followupCalls.has(callKey)) {
          const oldest = bucket.followupCalls.keys().next().value
          if (oldest !== undefined) bucket.followupCalls.delete(oldest)
        }
        bucket.followupCalls.set(callKey, {
          adapterId,
          ...(activeRuntimeId === undefined ? {} : { runtimeId: activeRuntimeId }),
          callId,
          key,
          ...(refId === undefined ? {} : { refId }),
          ...(action === undefined ? {} : { action }),
        })
      }
    }

    if (refId === undefined) return
    const jobId = bucket.byTaskId.get(makeTaskLookupKey(adapterId, refId))
    if (jobId === undefined) return
    const record = bucket.jobs.get(jobId)
    if (record === undefined) return

    if (event.output !== undefined && event.output.trim() !== '') {
      applyOutput(record, event.output, 'snapshot', LIVE_OUTPUT_MAX_BYTES)
    }
    const isKillAction = key === 'task_stop' || key === 'taskstop' || key === 'kill_shell' || key === 'killshell'
      || (key === 'manage_task' && action === 'kill')
    if (event.status === 'completed' && isKillAction) {
      if (adapterId === 'antigravity' && isMissingTaskMessage(event.output, refId)) {
        if (isLiveStatus(record.status)) {
          this.detachRecord(bucket, record)
          this.pruneSettled(bucket)
        }
        this.touchBucket(bucket)
        return
      }
      if (isExplicitKillFailureOutput(event.output)
        || (event.output !== undefined && hasExplicitRunningStatus(event.output))
        || mentionsDifferentTaskId(event.output, refId)) {
        this.touchBucket(bucket)
        return
      }
      if (!isTerminalStatus(record.status)) {
        this.settleRecord(bucket, record, 'killed', { detail: 'stopped' })
      }
      this.pruneSettled(bucket)
      this.touchBucket(bucket)
      return
    }
    if (event.status === 'failed') {
      if (adapterId === 'antigravity' && key === 'manage_task') {
        const missingText = event.error ?? event.output
        if (isMissingTaskMessage(missingText, refId) && isLiveStatus(record.status)) {
          this.detachRecord(bucket, record)
          this.pruneSettled(bucket)
          this.touchBucket(bucket)
        }
      }
      return
    }
    if (event.status === 'completed' && event.output !== undefined) {
      const settled = detectFollowupSettlement(event.output, refId)
      if (settled !== null && !isTerminalStatus(record.status)) {
        this.settleRecord(bucket, record, settled.status, {
          ...(settled.exitCode === undefined ? {} : { exitCode: settled.exitCode }),
          ...(settled.detail === undefined ? {} : { detail: settled.detail }),
        })
        this.pruneSettled(bucket)
      }
      this.touchBucket(bucket)
    }
  }

  private linkTaskId(bucket: SessionJobBucket, record: InternalJobRecord, taskId: string): InternalJobRecord {
    const nextTaskKey = makeTaskLookupKey(record.adapterId, taskId)
    const existingTaskJobId = bucket.byTaskId.get(nextTaskKey)
    const existingTaskRecord = existingTaskJobId === undefined ? undefined : bucket.jobs.get(existingTaskJobId)
    if (existingTaskRecord !== undefined && existingTaskRecord.id !== record.id) {
      if (existingTaskRecord.adapterId === record.adapterId && !isTerminalStatus(existingTaskRecord.status)) {
        this.mergeInto(bucket, existingTaskRecord, record)
        return existingTaskRecord
      }
      // Never merge a fresh invocation into an already-settled record that happened to share the same TaskId.
      if (bucket.byTaskId.get(nextTaskKey) === existingTaskRecord.id) bucket.byTaskId.delete(nextTaskKey)
      existingTaskRecord.taskKey = undefined
    }
    if (record.taskKey !== undefined && record.taskKey !== nextTaskKey && bucket.byTaskId.get(record.taskKey) === record.id) {
      bucket.byTaskId.delete(record.taskKey)
    }
    const previousJobId = record.id
    let nextJobId = makeTaskJobId(record.adapterId, taskId)
    if (previousJobId !== nextJobId && bucket.jobs.has(nextJobId)) {
      const suffix = record.runtimeId ?? `${this.now()}-${bucket.jobs.size + 1}`
      let candidate = `${nextJobId}#${suffix}`
      let counter = 2
      while (bucket.jobs.has(candidate)) {
        candidate = `${nextJobId}#${suffix}-${counter}`
        counter += 1
      }
      nextJobId = candidate
    }
    record.taskId = taskId
    record.taskKey = nextTaskKey
    if (previousJobId !== nextJobId && !bucket.jobs.has(nextJobId)) {
      bucket.jobs.delete(previousJobId)
      record.id = nextJobId
      bucket.jobs.set(nextJobId, record)
      if (record.toolUseKey !== undefined) bucket.byToolUseId.set(record.toolUseKey, nextJobId)
    }
    bucket.byTaskId.set(nextTaskKey, record.id)
    return record
  }

  /** Fold a provisional tool-call record into an existing task record without losing command, description, or output. */
  private mergeInto(bucket: SessionJobBucket, target: InternalJobRecord, source: InternalJobRecord): void {
    target.background = target.background || source.background
    target.stoppable = target.stoppable || source.stoppable
    target.startedAt = Math.min(target.startedAt, source.startedAt)
    if (source.kind !== 'bash' && target.kind === 'bash') target.kind = source.kind
    if (!isGenericLabel(source.label) && source.label !== source.taskId
      && (isGenericLabel(target.label) || target.label === target.taskId || target.label === target.description)) {
      target.label = source.label
    }
    if (target.description === undefined && source.description !== undefined) target.description = source.description
    if (target.outputFile === undefined && source.outputFile !== undefined) target.outputFile = source.outputFile
    if (target.output === '' && source.output !== '') {
      target.output = source.output
      target.outputTruncated = source.outputTruncated
    }
    if (source.toolUseKey !== undefined) {
      if (target.toolUseKey !== undefined && target.toolUseKey !== source.toolUseKey && bucket.byToolUseId.get(target.toolUseKey) === target.id) {
        bucket.byToolUseId.delete(target.toolUseKey)
      }
      if (source.toolUseId !== undefined) target.toolUseId = source.toolUseId
      target.toolUseKey = source.toolUseKey
      bucket.byToolUseId.set(source.toolUseKey, target.id)
    }
    if (source.taskKey !== undefined) {
      if (target.taskKey === undefined) {
        if (source.taskId !== undefined) target.taskId = source.taskId
        target.taskKey = source.taskKey
        bucket.byTaskId.set(source.taskKey, target.id)
      } else if (source.taskKey !== target.taskKey && bucket.byTaskId.get(source.taskKey) === source.id) {
        bucket.byTaskId.delete(source.taskKey)
      }
    }
    if (target.runtimeId === undefined && source.runtimeId !== undefined) {
      target.runtimeId = source.runtimeId
    }
    bucket.jobs.delete(source.id)
  }

  private applyProcessExitToRecord(
    bucket: SessionJobBucket,
    record: InternalJobRecord,
    outcome: 'failed' | 'detached',
    reason?: string,
  ): void {
    if (record.status === 'stopping') {
      this.settleRecord(bucket, record, 'killed', {
        ...(reason === undefined ? {} : { detail: reason }),
      })
      return
    }
    if (outcome === 'detached') {
      // Leave `detail` unset on routine process exit so the Client renders localized `detached` status text.
      this.detachRecord(bucket, record)
      return
    }
    this.settleRecord(bucket, record, 'failed', {
      ...(reason === undefined ? {} : { detail: reason }),
    })
  }

  private detachRecord(bucket: SessionJobBucket, record: InternalJobRecord, detail?: string): void {
    if (!isLiveStatus(record.status)) return
    record.status = 'detached'
    record.progress = undefined
    record.stoppable = false
    record.detachedAt = this.now()
    // Clear stale running-phase detail unless an explicit replacement detail was supplied,
    // so the Client falls back cleanly to the localized `detached` label.
    record.detail = detail !== undefined && detail.trim() !== '' ? detail.trim() : undefined
    trimOutputTail(record, SETTLED_OUTPUT_MAX_BYTES)
    bucket.updatedAt = this.now()
  }

  private settleRecord(
    bucket: SessionJobBucket,
    record: InternalJobRecord,
    status: Exclude<ExternalTerminalJobStatus, 'running' | 'stopping' | 'detached'>,
    meta: { readonly detail?: string; readonly exitCode?: number } = {},
  ): void {
    if (isTerminalStatus(record.status)) return
    record.status = status
    record.progress = undefined
    record.detachedAt = undefined
    record.finishedAt = this.now()
    if (meta.exitCode !== undefined) record.exitCode = meta.exitCode
    if (meta.detail !== undefined && meta.detail.trim() !== '') record.detail = meta.detail.trim()
    else if (meta.exitCode !== undefined && status === 'completed') record.detail = `exit code: ${meta.exitCode}`
    trimOutputTail(record, SETTLED_OUTPUT_MAX_BYTES)
    bucket.updatedAt = this.now()
  }

  private rememberExitedRuntime(sessionId: string, runtimeId: string, record: ExitedRuntimeRecord): void {
    let perSession = this.exitedRuntimes.get(sessionId)
    if (perSession === undefined) {
      if (this.exitedRuntimes.size >= MAX_TRACKED_SESSIONS) {
        // Evict sessions whose exited runtimes are no longer actively awaiting turn drain.
        for (const [candidateSessionId, candidateExited] of this.exitedRuntimes) {
          if (this.exitedRuntimes.size < MAX_TRACKED_SESSIONS) break
          const active = this.activeRuntimes.get(candidateSessionId)
          const stillDraining = active !== undefined && [...active.values()].some((id) => candidateExited.has(id))
          if (!stillDraining) {
            this.exitedRuntimes.delete(candidateSessionId)
          }
        }
      }
      perSession = new Map()
      this.exitedRuntimes.set(sessionId, perSession)
    } else {
      // Refresh LRU order for this session.
      this.exitedRuntimes.delete(sessionId)
      this.exitedRuntimes.set(sessionId, perSession)
    }
    perSession.delete(runtimeId)
    perSession.set(runtimeId, record)
    if (perSession.size > MAX_EXITED_RUNTIMES_PER_SESSION) {
      const active = this.activeRuntimes.get(sessionId)
      const protectedIds = active === undefined ? undefined : new Set(active.values())
      for (const candidateId of perSession.keys()) {
        if (perSession.size <= MAX_EXITED_RUNTIMES_PER_SESSION) break
        if (protectedIds?.has(candidateId) === true) continue
        perSession.delete(candidateId)
      }
    }
  }

  private removeRecord(bucket: SessionJobBucket, jobId: string): void {
    const record = bucket.jobs.get(jobId)
    if (record === undefined) return
    bucket.jobs.delete(jobId)
    if (record.taskKey !== undefined && bucket.byTaskId.get(record.taskKey) === jobId) bucket.byTaskId.delete(record.taskKey)
    if (record.toolUseKey !== undefined && bucket.byToolUseId.get(record.toolUseKey) === jobId) bucket.byToolUseId.delete(record.toolUseKey)
  }

  private pruneSettled(bucket: SessionJobBucket): void {
    const inactive = [...bucket.jobs.values()]
      .filter((job) => !isLiveStatus(job.status))
      .sort((left, right) => (right.finishedAt ?? right.detachedAt ?? right.startedAt) - (left.finishedAt ?? left.detachedAt ?? left.startedAt))
    for (let index = MAX_SETTLED_JOBS_PER_SESSION; index < inactive.length; index += 1) {
      const target = inactive[index]
      if (target !== undefined) this.removeRecord(bucket, target.id)
    }
  }

  private ensureBucket(sessionId: string): SessionJobBucket {
    let bucket = this.buckets.get(sessionId)
    if (bucket !== undefined) return bucket
    if (this.buckets.size >= MAX_TRACKED_SESSIONS) {
      let oldestKey: string | undefined
      let oldestTime = Infinity
      for (const [key, candidate] of this.buckets) {
        const hasLive = [...candidate.jobs.values()].some((job) => isLiveStatus(job.status))
        if (hasLive) continue
        if (candidate.updatedAt < oldestTime) {
          oldestTime = candidate.updatedAt
          oldestKey = key
        }
      }
      if (oldestKey !== undefined) this.buckets.delete(oldestKey)
    }
    bucket = {
      revision: 0,
      jobs: new Map(),
      byTaskId: new Map(),
      byToolUseId: new Map(),
      followupCalls: new Map(),
      updatedAt: this.now(),
    }
    this.buckets.set(sessionId, bucket)
    return bucket
  }

  private touchBucket(bucket: SessionJobBucket): void {
    bucket.revision += 1
    bucket.updatedAt = this.now()
  }
}

function toView(record: InternalJobRecord): ExternalTerminalJobView {
  const live = isLiveStatus(record.status)
  return {
    id: record.id,
    sessionId: record.sessionId,
    adapterId: record.adapterId,
    kind: record.kind,
    label: record.label,
    ...(record.description !== undefined && record.description !== record.label ? { description: record.description } : {}),
    status: record.status,
    ...(record.progress === undefined ? {} : { progress: record.progress }),
    ...(record.detail === undefined ? {} : { detail: record.detail }),
    ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    startedAt: record.startedAt,
    ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
    background: record.background,
    stoppable: live && record.stoppable,
    observable: live || record.output.length > 0 || record.outputFile !== undefined,
  }
}

function isLiveStatus(status: ExternalTerminalJobStatus): boolean {
  return status === 'running' || status === 'stopping'
}

function isTerminalStatus(status: ExternalTerminalJobStatus): status is Exclude<ExternalTerminalJobStatus, 'running' | 'stopping' | 'detached'> {
  return status === 'completed' || status === 'killed' || status === 'failed'
}

function normalizeToolKey(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/[\s-]+/gu, '_')
}

function normalizeJobKind(raw: string | undefined): string {
  const key = raw?.trim().toLowerCase() ?? ''
  if (key === '' || key === 'local_bash' || key === 'local_shell' || key === 'shell' || key === 'command' || key === 'terminal') return 'bash'
  if (key === 'pwsh' || key === 'powershell' || key === 'local_pwsh') return 'pwsh'
  if (key === 'monitor') return 'monitor'
  return key
}

function inferJobKind(toolKey: string, command: string | undefined): string {
  if (toolKey === 'monitor') return 'monitor'
  if (toolKey === 'pwsh' || toolKey === 'powershell' || toolKey === 'run_powershell') return 'pwsh'
  if (command !== undefined && /^\s*(?:pwsh|powershell)(?:\.exe)?\b/iu.test(command)) return 'pwsh'
  return 'bash'
}

function isExplicitBackgroundTool(toolKey: string, input: Record<string, unknown> | null): boolean {
  if (toolKey === 'monitor') return true
  if (input === null) return false
  return input.run_in_background === true
    || input.runInBackground === true
    || input.IsDaemon === true
    || input.isDaemon === true
    || input.background === true
}

function extractCommandText(parsed: Record<string, unknown> | null, rawInput: string | undefined): string | undefined {
  if (parsed !== null) {
    const value = stringField(parsed, 'command', 'CommandLine', 'cmd', 'script', 'command_line')
    if (value !== undefined) return value
    if (Array.isArray(parsed.command) && parsed.command.every((part) => typeof part === 'string')) {
      const joined = parsed.command.join(' ').trim()
      if (joined !== '') return joined
    }
  }
  const raw = rawInput?.trim()
  if (raw === undefined || raw === '' || raw === '{}' || raw === 'null') return undefined
  if (parsed !== null) return undefined
  return raw
}

function extractDescriptionText(parsed: Record<string, unknown> | null, detail: string | undefined): string | undefined {
  const fromInput = parsed === null ? undefined : stringField(parsed, 'description', 'toolSummary', 'summary', 'title')
  if (fromInput !== undefined) return fromInput
  const fromDetail = detail?.trim()
  return fromDetail && !fromDetail.startsWith('{') ? fromDetail : undefined
}

interface BackgroundOutputSignal {
  readonly taskId?: string
  readonly outputFile?: string
}

function extractBackgroundSignalFromOutput(
  text: string | undefined,
  adapterId: string,
  explicitBackground = false,
): BackgroundOutputSignal | null {
  if (text === undefined || text.trim() === '') return null
  // Claude Code Bash `run_in_background`: "Command running in background with ID: <id>. Output is being written to: <path>"
  const claudeId = text.match(/running in background with ID:\s*([A-Za-z0-9_.:-]+)/iu)?.[1]
  const claudeFile = text.match(/Output is being written to:\s*([^\r\n]+)/iu)?.[1]?.trim()
  if (claudeId !== undefined || claudeFile !== undefined) {
    return {
      ...(claudeId === undefined ? {} : { taskId: claudeId.replace(/[.,;]+$/u, '') }),
      ...(claudeFile === undefined || claudeFile === '' ? {} : { outputFile: claudeFile.replace(/[.,;]+$/u, '') }),
    }
  }
  // Codex unified_exec (`exec_command`): "Process running with session ID 12345"
  const codexSession = text.match(/Process running with session ID\s+([A-Za-z0-9_.:-]+)/iu)?.[1]
  if (codexSession !== undefined) {
    return { taskId: `session-${codexSession}` }
  }
  // Antigravity `run_command` async backgrounding: "Command ID: <id>" / "TaskId: <id>" / "task id: <conversation>/<task>"
  if (adapterId === 'antigravity') {
    const agyId = text.match(/(?:Command ID|TaskId|Task ID)\s*:\s*([A-Za-z0-9_.:/-]+)/iu)?.[1]?.replace(/[.,;:/]+$/u, '')
    if (agyId !== undefined && agyId !== '' && (explicitBackground || /(?:background|running|async|daemon)/iu.test(text))) {
      return { taskId: agyId }
    }
  }
  return null
}

function extractFollowupTaskRef(input: Record<string, unknown> | null, key: string): string | undefined {
  if (input === null) return undefined
  const direct = stringField(input, 'task_id', 'taskId', 'TaskId', 'command_id', 'CommandId', 'bash_id', 'shell_id', 'id')
  if (direct !== undefined) return direct
  if (key === 'write_stdin') {
    const sessionId = input.session_id ?? input.sessionId
    if (typeof sessionId === 'number' || (typeof sessionId === 'string' && sessionId.trim() !== '')) {
      return `session-${String(sessionId).trim()}`
    }
  }
  return undefined
}

function hasExplicitRunningStatus(output: string): boolean {
  return /(?:^|\r?\n)\s*status:\s*(?:running|in_progress|pending|started)\s*(?:\r?\n|$)/iu.test(output)
}

function detectCommandExitFromOutput(output: string): { readonly status: 'completed'; readonly exitCode: number; readonly detail: string } | null {
  if (hasExplicitRunningStatus(output)) return null
  const exitedMatch = output.match(/(?:^|\r?\n)\s*(?:Process|Command) exited with (?:exit )?code\s*(-?\d+)\.?\s*(?:\r?\n|$)/iu)
    ?? output.match(/(?:^|\r?\n)\s*exit code[:\s]+(-?\d+)\.?\s*(?:\r?\n|$)/iu)
    ?? output.match(/(?:^|\r?\n)\s*status:\s*(?:done|completed)\b[^\r\n]*?exit(?:ed)?\s*(?:with\s*)?(?:code\s*)?(-?\d+)\.?\s*(?:\r?\n|$)/iu)
  if (exitedMatch?.[1] !== undefined) {
    const code = Number.parseInt(exitedMatch[1], 10)
    if (Number.isFinite(code)) {
      return { status: 'completed', exitCode: code, detail: `exit code: ${code}` }
    }
  }
  return null
}

function detectFollowupSettlement(output: string, refId?: string): { readonly status: 'completed' | 'failed' | 'killed'; readonly exitCode?: number; readonly detail?: string } | null {
  if (hasExplicitRunningStatus(output)) return null
  const exited = detectCommandExitFromOutput(output)
  if (exited !== null) return exited
  if (/(?:^|\r?\n)\s*status:\s*(?:killed|terminated|canceled|cancelled|stopped)\s*(?:\r?\n|$)/iu.test(output)) {
    return { status: 'killed', detail: 'killed' }
  }
  const taskCancelMatch = output.match(/(?:^|\r?\n)\s*Task\s+(?:"([^"\r\n]+)"|([A-Za-z0-9_.:/-]+))\s+(?:was\s+)?(?:canceled|cancelled|killed|terminated)\.?\s*(?:\r?\n|$)/iu)
  if (taskCancelMatch !== null) {
    const mentionedId = (taskCancelMatch[1] ?? taskCancelMatch[2])?.trim()
    if (refId === undefined || mentionedId === refId) {
      return { status: 'killed', detail: 'killed' }
    }
  }
  if (/(?:^|\r?\n)\s*status:\s*(?:done|completed)\s*(?:\r?\n|$)/iu.test(output)) {
    return { status: 'completed' }
  }
  if (/(?:^|\r?\n)\s*status:\s*failed\s*(?:\r?\n|$)/iu.test(output)) {
    return { status: 'failed' }
  }
  return null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isMissingTaskMessage(text: string | undefined, refId: string): boolean {
  if (text === undefined || text.trim() === '') return false
  if (hasExplicitRunningStatus(text)) return false
  const escapedRef = escapeRegExp(refId)
  // Match protocol errors that explicitly name the queried task id.
  const mentionsTarget = new RegExp(
    `(?:^|\\r?\\n)\\s*(?:error:\\s*)?(?:(?:background\\s+)?task(?:\\s+id)?\\s+["'\`]?${escapedRef}["'\`]?\\s+(?:not found|does not exist|no longer exists)|(?:no such|unknown)\\s+(?:background\\s+)?task(?:\\s+id)?\\s*[:#]?\\s*["'\`]?${escapedRef}["'\`]?)\\.?\\s*(?:\\r?\\n|$)`,
    'iu',
  )
  if (mentionsTarget.test(text)) return true
  const singleLine = text.trim()
  if (singleLine.includes('\n') || singleLine.length > 200) return false
  // Allow concise protocol errors only when no explicit task ID is named (never match a different task's ID).
  return /^(?:error:\s*)?(?:(?:no such|unknown)\s+(?:background\s+)?task(?:\s+id)?|(?:background\s+)?task(?:\s+id)?\s+(?:not found|does not exist|no longer exists))\.?$/iu.test(singleLine)
}

function isExplicitKillFailureOutput(output: string | undefined): boolean {
  if (output === undefined || output.trim() === '') return false
  return /(?:^|\r?\n)\s*(?:error:|failed to (?:kill|stop|cancel)|permission denied|unable to (?:kill|stop|cancel)|cannot (?:kill|stop|cancel))/iu.test(output)
}

function mentionsDifferentTaskId(text: string | undefined, refId: string): boolean {
  if (text === undefined || text.trim() === '') return false
  const taskLine = text.match(/(?:^|\r?\n)\s*(?:error:\s*)?(?:(?:background\s+)?task(?:\s+id)?\s+(?:"([^"\r\n]+)"|([A-Za-z0-9_.:/-]+))\s+(?:not found|does not exist|no longer exists|(?:was\s+)?(?:canceled|cancelled|killed|terminated))|(?:no such|unknown)\s+(?:background\s+)?task(?:\s+id)?\s*[:#]\s*(?:"([^"\r\n]+)"|([A-Za-z0-9_.:/-]+)))\.?\s*(?:\r?\n|$)/iu)
  if (taskLine === null) return false
  const mentioned = (taskLine[1] ?? taskLine[2] ?? taskLine[3] ?? taskLine[4])?.replace(/[.,;]+$/u, '').trim()
  return mentioned !== undefined && mentioned !== '' && mentioned !== refId
}

function applyOutput(record: InternalJobRecord, incoming: string, mode: 'delta' | 'snapshot', maxBytes: number): void {
  if (incoming === '' && mode === 'delta') return
  const combined = mode === 'snapshot' ? incoming : `${record.output}${incoming}`
  record.output = combined
  trimOutputTail(record, maxBytes)
}

function trimOutputTail(record: InternalJobRecord, maxBytes: number): void {
  const buf = Buffer.from(record.output, 'utf8')
  if (buf.byteLength <= maxBytes) return
  record.output = buf.subarray(buf.byteLength - maxBytes).toString('utf8')
  record.outputTruncated = true
}

async function readFileTailBytes(filePath: string, maxBytes: number): Promise<{ readonly text: string; readonly truncated: boolean } | null> {
  let handle: Awaited<ReturnType<typeof openFile>> | undefined
  try {
    handle = await openFile(filePath, 'r')
    const stats = await handle.stat()
    if (!stats.isFile()) return null
    const size = stats.size
    if (size <= 0) return { text: '', truncated: false }
    const length = Math.min(size, maxBytes)
    const offset = Math.max(0, size - length)
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    return {
      text: buffer.subarray(0, bytesRead).toString('utf8'),
      truncated: offset > 0,
    }
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function makeTaskJobId(adapterId: string, taskId: string): string {
  return `ext-${adapterId}-task-${taskId}`
}

function makeToolJobId(adapterId: string, callId: string): string {
  return `ext-${adapterId}-call-${callId}`
}

function makeTaskLookupKey(adapterId: string, taskId: string): string {
  return `${adapterId}\0${taskId}`
}

function makeToolUseLookupKey(adapterId: string, runtimeId: string | undefined, callId: string): string {
  return `${adapterId}\0${runtimeId ?? ''}\0${callId}`
}

function makeFollowupCallKey(adapterId: string, runtimeId: string | undefined, callId: string): string {
  return `${adapterId}\0${runtimeId ?? ''}\0${callId}`
}

function isGenericLabel(label: string): boolean {
  const normalized = normalizeToolKey(label)
  return normalized === '' || SHELL_TOOL_KEYS.has(normalized) || normalized === 'tool'
}

function trimLabel(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length <= MAX_LABEL_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_LABEL_CHARS)}…`
}

function firstLine(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  const index = trimmed.indexOf('\n')
  return index === -1 ? trimmed : trimmed.slice(0, index).trim()
}

function stringField(record: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function parseJsonRecord(value: string | undefined): Record<string, unknown> | null {
  if (value === undefined || value.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}
