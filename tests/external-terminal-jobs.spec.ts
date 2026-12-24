import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { CodingNsExternalTerminalJobRegistry } from '../src/host/cli-adapters/external-terminal-jobs.js'
import { parseClaudeBackgroundTaskEvent } from '../src/host/cli-adapters/claude-background.js'
import { ClaudeCodeDriver } from '../src/host/cli-adapters/claude-driver.js'
import { AntigravityDriver } from '../src/host/cli-adapters/antigravity-driver.js'
import type { CodingNsExternalBackgroundTaskEvent } from '../src/host/cli-adapters/driver.js'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import type { DshSessionPanelActivitiesAdapter, DshSessionPanelActivity } from '../src/dsh-capabilities/client/session-panel-activities-adapter.js'
import {
  EXTERNAL_TERMINAL_JOBS_ACTIVITY_ID,
  projectExternalTerminalJobActivities,
  registerExternalTerminalJobsUi,
} from '../src/client/external-terminal-jobs.js'
import type { CodingNsCliTurnInput } from '../src/shared/contracts/cli-adapter.js'
import type { ExternalTerminalJobListResponse, ExternalTerminalJobView } from '../src/shared/contracts/external-terminal-jobs.js'

test('foreground external terminal calls show while running, stream output deltas, and clear on completion', async () => {
  let clock = 1000
  const registry = new CodingNsExternalTerminalJobRegistry({ now: () => (clock += 100) })

  registry.observeToolEvent('sess-1', 'codex', {
    type: 'tool-event',
    toolName: 'command_execution',
    callId: 'cmd-1',
    status: 'running',
    input: JSON.stringify({ command: 'pnpm test' }),
  })
  registry.observeToolEvent('sess-1', 'codex', {
    type: 'tool-event',
    toolName: 'command_execution',
    callId: 'cmd-1',
    status: 'running',
    output: 'line 1\n',
    outputMode: 'delta',
  })
  registry.observeToolEvent('sess-1', 'codex', {
    type: 'tool-event',
    toolName: 'command_execution',
    callId: 'cmd-1',
    status: 'running',
    output: 'line 2\n',
    outputMode: 'delta',
  })

  const listed = registry.list('sess-1')
  assert.equal(listed.jobs.length, 1)
  assert.equal(listed.jobs[0]!.label, 'pnpm test')
  assert.equal(listed.jobs[0]!.kind, 'bash')
  assert.equal(listed.jobs[0]!.status, 'running')
  assert.equal(listed.jobs[0]!.background, false)

  const output = await registry.readOutput('sess-1', listed.jobs[0]!.id)
  assert.equal(output?.text, 'line 1\nline 2\n')

  registry.observeToolEvent('sess-1', 'codex', {
    type: 'tool-event',
    toolName: 'command_execution',
    callId: 'cmd-1',
    status: 'completed',
    output: 'line 1\nline 2\ndone\n',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('sess-1').jobs.length, 0, 'settled foreground call should clear like native dsh-tool-bash')
})

test('Claude Code background task merges tool_use + background_tasks_changed + task_started + tool_result into one job and tails output_file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-ext-job-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const outputFile = join(dir, 'task-b1.output')
  await writeFile(outputFile, 'attempt 1 downloading metal...\nattempt 2 ok\n', 'utf8')

  const stopped: Array<{ sessionId: string; adapterId: string; taskId: string }> = []
  const registry = new CodingNsExternalTerminalJobRegistry({
    stopTask: (sessionId, adapterId, taskId) => {
      stopped.push({ sessionId, adapterId, taskId })
      return true
    },
  })

  // Exact Claude Code packet arrival order from capture:
  // 1. Bash tool_use with run_in_background: true
  registry.observeToolEvent('s-claude', 'claude-code', {
    type: 'tool-event',
    toolName: 'Bash',
    callId: 'toolu_1',
    status: 'running',
    input: JSON.stringify({
      command: 'for i in 1 2 3; do xcodebuild -downloadComponent MetalToolchain && break; done',
      description: 'Retry Metal toolchain download',
      run_in_background: true,
    }),
  })
  // 2. background_tasks_changed arrives BEFORE task_started and without tool_use_id
  const snapshot = parseClaudeBackgroundTaskEvent('s-claude', {
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [
      { task_id: 'b1', task_type: 'local_bash' },
      { task_id: 'agent-1', task_type: 'local_agent', description: 'ignored subagent' },
    ],
  })
  assert.equal(snapshot?.type, 'snapshot')
  if (snapshot?.type === 'snapshot') {
    assert.equal(snapshot.snapshot.tasks.length, 1, 'non-terminal local_agent task must be excluded')
    registry.reconcileBackgroundTasks(snapshot.snapshot)
  }
  // 3. task_started links task_id b1 with tool_use_id toolu_1
  const started = parseClaudeBackgroundTaskEvent('s-claude', {
    type: 'system',
    subtype: 'task_started',
    task_id: 'b1',
    tool_use_id: 'toolu_1',
    task_type: 'local_bash',
    is_backgrounded: true,
  })
  assert.equal(started?.type, 'upsert')
  if (started?.type === 'upsert') registry.upsertBackgroundTask(started.task)
  // 4. tool_result returns immediately with output_file path
  registry.observeToolEvent('s-claude', 'claude-code', {
    type: 'tool-event',
    toolName: 'Bash',
    callId: 'toolu_1',
    status: 'completed',
    output: `Command running in background with ID: b1. Output is being written to: ${outputFile}`,
    outputMode: 'snapshot',
  })
  // 5. Foreground turn ends — background job MUST survive
  registry.onTurnSettled('s-claude')

  const live = registry.list('s-claude')
  assert.equal(live.jobs.length, 1, 'must merge into exactly one row regardless of event arrival order')
  const job = live.jobs[0]!
  assert.equal(job.label, 'for i in 1 2 3; do xcodebuild -downloadComponent MetalToolchain && break; done')
  assert.equal(job.description, 'Retry Metal toolchain download')
  assert.equal(job.status, 'running')
  assert.equal(job.background, true)
  assert.equal(job.stoppable, true)
  assert.equal('outputFile' in job, false, 'host filesystem path must never leak to client views')

  const liveOut = await registry.readOutput('s-claude', job.id)
  assert.equal(liveOut?.text, 'attempt 1 downloading metal...\nattempt 2 ok\n')
  assert.equal(liveOut?.truncated, false)

  // 6. Task progress update
  const progress = parseClaudeBackgroundTaskEvent('s-claude', {
    type: 'system',
    subtype: 'task_progress',
    task_id: 'b1',
    summary: 'Retry 2/6',
  })
  if (progress?.type === 'upsert') registry.upsertBackgroundTask(progress.task)
  assert.equal(registry.list('s-claude').jobs[0]!.progress, 'Retry 2/6')

  // 7. Task finishes via task_notification
  const notif = parseClaudeBackgroundTaskEvent('s-claude', {
    type: 'system',
    subtype: 'task_notification',
    task_id: 'b1',
    status: 'completed',
    summary: 'Background command finished (exit code 0)',
    output_file: outputFile,
  })
  if (notif?.type === 'upsert') registry.upsertBackgroundTask(notif.task)

  const settled = registry.list('s-claude').jobs[0]!
  assert.equal(settled.status, 'completed')
  assert.equal(settled.exitCode, 0)
  assert.equal(settled.progress, undefined)
  assert.equal(settled.stoppable, false)
  assert.ok(settled.finishedAt !== undefined)
})

test('ClaudeCodeDriver emits background task updates and forwards stopBackgroundTask to retained holder', async (t) => {
  const receivedControls: Record<string, unknown>[] = []
  const driver = new ClaudeCodeDriver({
    binaries: ['fake-claude'],
    spawnSync: (() => ({ status: 0, stdout: 'claude 2.1.337', stderr: '' })) as never,
    spawn: (() => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          if (parsed.type === 'control_request') receivedControls.push(parsed)
          if (parsed.type === 'user') {
            stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'prov-1' })}\n`)
            stdout.write(`${JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't-stop', task_type: 'local_bash', command: 'sleep 60' }] })}\n`)
            stdout.write(`${JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't-stop', task_type: 'local_bash', is_backgrounded: true })}\n`)
            stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'started', session_id: 'prov-1' })}\n`)
          }
        }
      })
      return Object.assign(new EventEmitter(), {
        stdin, stdout, stderr,
        kill() { stdout.end(); stderr.end(); return true },
      })
    }) as never,
  })
  t.after(() => driver.dispose())

  const registry = new CodingNsExternalTerminalJobRegistry({
    stopTask: (sessionId, _adapterId, taskId) => driver.stopBackgroundTask(sessionId, taskId),
  })
  driver.subscribeBackgroundTasks((event) => {
    if (event.type === 'upsert') registry.upsertBackgroundTask(event.task)
    else if (event.type === 'snapshot') registry.reconcileBackgroundTasks(event.snapshot)
    else if (event.type === 'process-start') registry.onAdapterProcessStarted(event.sessionId, event.adapterId, event.runtimeId)
    else registry.onAdapterProcessExited(event.sessionId, event.adapterId, event)
  })

  for await (const _event of driver.executeTurn({
    sessionId: 'sess-stop',
    messages: [],
    prompt: 'run sleep',
    modelId: 'sonnet',
    permission: { sandboxMode: 'workspace-write', approvalPolicy: 'never' },
  } as CodingNsCliTurnInput)) {
    // drain turn
  }

  const jobs = registry.list('sess-stop').jobs
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]!.label, 'sleep 60')
  assert.equal(jobs[0]!.status, 'running')

  const stopRes = await registry.stop('sess-stop', jobs[0]!.id)
  assert.equal(stopRes.ok, true)
  assert.equal(stopRes.status, 'stopping')
  assert.ok(receivedControls.some((msg) => (msg.request as Record<string, unknown>)?.subtype === 'stop_task' && (msg.request as Record<string, unknown>)?.task_id === 't-stop'))
})

test('Antigravity IsDaemon and Codex exec_command background sessions track follow-up status/kill tools', () => {
  const registry = new CodingNsExternalTerminalJobRegistry()

  // Antigravity background command
  registry.observeToolEvent('s-agy', 'antigravity', {
    type: 'tool-event',
    toolName: 'bash',
    callId: 'agy-1',
    status: 'running',
    input: JSON.stringify({ command: 'pnpm dev', IsDaemon: true, toolSummary: 'Start dev server' }),
  })
  registry.observeToolEvent('s-agy', 'antigravity', {
    type: 'tool-event',
    toolName: 'bash',
    callId: 'agy-1',
    status: 'completed',
    output: 'Command running in background. TaskId: bg-dev-1',
    outputMode: 'snapshot',
  })
  registry.onTurnSettled('s-agy')
  assert.equal(registry.list('s-agy').jobs.length, 1)
  assert.equal(registry.list('s-agy').jobs[0]!.status, 'running')

  registry.observeToolEvent('s-agy', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'agy-2',
    status: 'completed',
    input: JSON.stringify({ Action: 'kill', TaskId: 'bg-dev-1' }),
    output: 'Task killed',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-agy').jobs[0]!.status, 'killed')

  // Codex exec_command + write_stdin
  registry.observeToolEvent('s-codex', 'codex', {
    type: 'tool-event',
    toolName: 'exec_command',
    callId: 'cx-1',
    status: 'running',
    input: JSON.stringify({ cmd: 'npm run watch' }),
  })
  registry.observeToolEvent('s-codex', 'codex', {
    type: 'tool-event',
    toolName: 'exec_command',
    callId: 'cx-1',
    status: 'completed',
    output: 'Process running with session ID 42',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-codex').jobs.length, 1)
  assert.equal(registry.list('s-codex').jobs[0]!.status, 'running')

  registry.observeToolEvent('s-codex', 'codex', {
    type: 'tool-event',
    toolName: 'write_stdin',
    callId: 'cx-2',
    status: 'completed',
    input: JSON.stringify({ session_id: 42 }),
    output: 'Build failed\nProcess exited with code 1',
    outputMode: 'snapshot',
  })
  const codexJob = registry.list('s-codex').jobs[0]!
  assert.equal(codexJob.status, 'completed')
  assert.equal(codexJob.exitCode, 1)
})

test('session.panel-activities capability resolves across 0.3.0-rc.1, 0.2.3-alpha.4, and older 0.2.2', () => {
  const registered: unknown[] = []
  const ctx030 = {
    get: (name: string) => name === 'sessionPanelActivities'
      ? { register: (activity: unknown) => { registered.push(activity); return () => undefined } }
      : undefined,
  }
  const profile030 = createDshCapabilityRegistry('0.3.0-rc.1', 'client', ctx030).getProfile(ctx030)
  assert.equal(profile030.capabilities.get('session.panel-activities')?.status, 'ready')
  assert.equal(profile030.capabilities.get('session.panel-activities')?.routeId, 'session-panel-activities-030')

  const ctx023 = {
    get: (name: string) => name === 'sessionActivities'
      ? { register: (activity: unknown) => { registered.push(activity); return () => undefined } }
      : undefined,
  }
  const profile023 = createDshCapabilityRegistry('0.2.3-alpha.4', 'client', ctx023).getProfile(ctx023)
  assert.equal(profile023.capabilities.get('session.panel-activities')?.status, 'degraded')
  assert.equal(profile023.capabilities.get('session.panel-activities')?.routeId, 'session-panel-activities-023')

  const ctx022 = { get: () => undefined }
  const profile022 = createDshCapabilityRegistry('0.2.2-alpha.2', 'client', ctx022).getProfile(ctx022)
  assert.equal(profile022.capabilities.get('session.panel-activities')?.status, 'unavailable')
})

test('Client registerExternalTerminalJobsUi registers activity, skips native DSH polling, and projects external jobs', async () => {
  let capturedActivity: DshSessionPanelActivity | undefined
  let registeredSlots = false
  const adapter: DshSessionPanelActivitiesAdapter = {
    register(activity, slots) {
      capturedActivity = activity
      registeredSlots = Boolean(slots?.icon && slots?.itemDetails && slots?.itemContent)
      return () => undefined
    },
  }

  const rpcCalls: Array<{ method: string; payload: unknown }> = []
  const jobsBySession: Record<string, readonly ExternalTerminalJobView[]> = {
    'ext-sess': [{
      id: 'ext-claude-code-task-b1',
      sessionId: 'ext-sess',
      adapterId: 'claude-code',
      kind: 'bash',
      label: 'xcodebuild -downloadComponent MetalToolchain',
      description: 'Download Metal toolchain',
      status: 'running',
      startedAt: 1_700_000_000_000,
      background: true,
      stoppable: true,
      observable: true,
    }],
  }

  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      rpcCalls.push({ method, payload })
      if (method === 'cli/terminal-jobs/list') {
        const sid = (payload as { sessionId: string }).sessionId
        return { ok: true, value: { revision: 1, jobs: jobsBySession[sid] ?? [] } satisfies ExternalTerminalJobListResponse }
      }
      if (method === 'cli/terminal-jobs/stop') return { ok: true, value: { ok: true, status: 'stopping' } }
      return { ok: true, value: null }
    },
  } as never

  const dispose = registerExternalTerminalJobsUi({
    adapter,
    rpc,
    getAdapterId: (sid) => (sid === 'native-sess' ? 'dsh' : 'claude-code'),
    subscribeAdapters: () => () => undefined,
    activePollMs: 60_000,
    idlePollMs: 60_000,
  })

  try {
    assert.ok(capturedActivity !== undefined)
    assert.equal(capturedActivity.id, EXTERNAL_TERMINAL_JOBS_ACTIVITY_ID)
    assert.equal(registeredSlots, true)

    // Native DSH session must not poll cli/terminal-jobs/list
    const nativeObs = capturedActivity.observe('native-sess')
    const unsubNative = nativeObs.subscribe(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(rpcCalls.length, 0)
    assert.deepEqual(nativeObs.getSnapshot(), [])
    unsubNative()

    // External session polls and exposes activity item with expand + stop
    const extObs = capturedActivity.observe('ext-sess')
    let notifications = 0
    const unsubExt = extObs.subscribe(() => { notifications += 1 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(notifications >= 1)
    const items = extObs.getSnapshot()
    assert.equal(items.length, 1)
    assert.equal(items[0]!.status, 'running')
    assert.equal(items[0]!.text, 'xcodebuild -downloadComponent MetalToolchain')
    assert.deepEqual(items[0]!.action, { kind: 'expand' })
    assert.equal(typeof items[0]!.onStop, 'function')

    const stopResult = await items[0]!.onStop!()
    assert.equal(stopResult, true)
    assert.ok(rpcCalls.some((c) => c.method === 'cli/terminal-jobs/stop'))
    unsubExt()
  } finally {
    dispose()
  }

  // Direct projection test for nonzero exit code -> failed status
  const projected = projectExternalTerminalJobActivities([{
    id: 'j-fail',
    sessionId: 's',
    adapterId: 'codex',
    kind: 'pwsh',
    label: 'pwsh -c exit 2',
    status: 'completed',
    exitCode: 2,
    startedAt: 1000,
    finishedAt: 3500,
    background: true,
    stoppable: false,
    observable: true,
  }], {
    stopHandler: () => async () => false,
    t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
  })
  assert.equal(projected[0]!.status, 'failed')
  assert.equal(projected[0]!.weight, 0)
  assert.equal(projected[0]!.onStop, undefined)
  assert.equal(projected[0]!.details?.usage?.durationMs, 2500)
})

test('pwsh 省略 description 时以 command 为标签并正常追踪运行与结算', () => {
  const registry = new CodingNsExternalTerminalJobRegistry({ now: () => 5000 })
  registry.observeToolEvent('sess-pwsh', 'claude-code', {
    type: 'tool-event',
    toolName: 'pwsh',
    callId: 'pwsh-1',
    input: JSON.stringify({ command: 'Get-ChildItem -Force' }),
    status: 'running',
  })
  const running = registry.list('sess-pwsh').jobs
  assert.equal(running.length, 1)
  assert.equal(running[0]!.kind, 'pwsh')
  assert.equal(running[0]!.label, 'Get-ChildItem -Force')
  assert.equal(running[0]!.description, undefined)

  registry.observeToolEvent('sess-pwsh', 'claude-code', {
    type: 'tool-event',
    toolName: 'pwsh',
    callId: 'pwsh-1',
    output: 'done',
    outputMode: 'snapshot',
    status: 'completed',
  })
  assert.equal(registry.list('sess-pwsh').jobs.length, 0)
})

test('Antigravity slash-delimited TaskIds stay distinct, handle split follow-up input/output, and guard against false settlements', () => {
  const registry = new CodingNsExternalTerminalJobRegistry()

  // Two concurrent Antigravity background tasks sharing the same conversation prefix
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-1',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'pnpm dev' }),
  })
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-1',
    status: 'completed',
    output: 'Tool is running as a background task with task id: e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-1',
    outputMode: 'snapshot',
  })

  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-2',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'pnpm watch' }),
  })
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-2',
    status: 'completed',
    output: 'Tool is running as a background task with task id: e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-2.',
    outputMode: 'snapshot',
  })

  const jobs = registry.list('s-agy-slash').jobs
  assert.equal(jobs.length, 2)
  assert.deepEqual(
    jobs.map((job) => job.id).sort(),
    [
      'ext-antigravity-task-e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-1',
      'ext-antigravity-task-e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-2',
    ],
  )

  // A failed kill (e.g. permission denied) must NOT falsely settle the job as killed
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'kill-denied',
    status: 'failed',
    input: JSON.stringify({ Action: 'kill', TaskId: 'e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-1' }),
    error: 'Permission denied',
  })
  assert.equal(
    registry.list('s-agy-slash').jobs.find((j) => j.id.endsWith('/task-1'))?.status,
    'running',
  )

  // Ordinary command logs containing words like "stopped" or "not found" must NOT falsely settle
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'status-log',
    status: 'completed',
    input: JSON.stringify({ Action: 'status', TaskId: 'e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-1' }),
    output: 'Server stopped listening on port 3000; route /health not found; killed worker 1',
    outputMode: 'snapshot',
  })
  assert.equal(
    registry.list('s-agy-slash').jobs.find((j) => j.id.endsWith('/task-1'))?.status,
    'running',
  )

  // Split manage_task events: start carries input, completion carries only output
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'kill-split',
    status: 'running',
    input: JSON.stringify({ Action: 'kill', TaskId: 'e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-1' }),
  })
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'kill-split',
    status: 'completed',
    output: 'Task cancelled.',
    outputMode: 'snapshot',
  })
  assert.equal(
    registry.list('s-agy-slash').jobs.find((j) => j.id.endsWith('/task-1'))?.status,
    'killed',
  )

  // Missing-task error detaches instead of fabricating failure
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'status-missing',
    status: 'failed',
    input: JSON.stringify({ Action: 'status', TaskId: 'e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-2' }),
    error: 'Task e9908e7c-8746-4723-b3f9-711e8c0b00fe/task-2 not found',
  })
  assert.equal(
    registry.list('s-agy-slash').jobs.find((j) => j.id.endsWith('/task-2'))?.status,
    'detached',
  )

  // Background-flagged run_command that finishes directly with explicit exit code settles immediately
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-3',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'echo done', IsDaemon: true }),
  })
  registry.observeToolEvent('s-agy-slash', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-3',
    status: 'completed',
    output: 'done\nCommand exited with code 0.',
    outputMode: 'snapshot',
  })
  const direct = registry.list('s-agy-slash').jobs.find((j) => j.id === 'ext-antigravity-call-call-3')
  assert.equal(direct?.status, 'completed')
  assert.equal(direct?.exitCode, 0)
})

test('Runtime-scoped process exit isolates newer turns, reconciles buffered late tool events, and allows detached jobs to settle later', () => {
  const registry = new CodingNsExternalTerminalJobRegistry()

  // Turn 1 starts runtime-1 and launches a background job
  registry.onAdapterProcessStarted('s-iso', 'antigravity', 'rt-1')
  registry.observeToolEvent('s-iso', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c1',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'pnpm dev', IsDaemon: true }),
  })
  registry.observeToolEvent('s-iso', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c1',
    status: 'completed',
    output: 'Tool is running as a background task with task id: s/task-old',
    outputMode: 'snapshot',
  })

  // Turn 2 starts runtime-2 BEFORE runtime-1's late process-exit arrives
  registry.onAdapterProcessStarted('s-iso', 'antigravity', 'rt-2')
  assert.equal(registry.list('s-iso').jobs[0]!.status, 'detached')

  registry.observeToolEvent('s-iso', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c2',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'pnpm test', IsDaemon: true }),
  })
  registry.observeToolEvent('s-iso', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c2',
    status: 'completed',
    output: 'Tool is running as a background task with task id: s/task-new',
    outputMode: 'snapshot',
  })

  // Late exit from runtime-1 MUST NOT detach runtime-2's job
  registry.onAdapterProcessExited('s-iso', 'antigravity', { outcome: 'detached', runtimeId: 'rt-1', reason: 'late exit' })
  assert.equal(registry.list('s-iso').jobs.find((j) => j.id.endsWith('/task-new'))?.status, 'running')

  // Detached job can still reconcile to a real terminal status when a later status check reports an exit code
  registry.observeToolEvent('s-iso', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'status-reconcile',
    status: 'completed',
    input: JSON.stringify({ Action: 'status', TaskId: 's/task-old' }),
    output: 'Command exited with code 0.',
    outputMode: 'snapshot',
  })
  const reconciled = registry.list('s-iso').jobs.find((j) => j.id.endsWith('/task-old'))
  assert.equal(reconciled?.status, 'completed')
  assert.equal(reconciled?.exitCode, 0)

  // Process exit arriving BEFORE a buffered tool event still detaches that event
  registry.onAdapterProcessStarted('s-buffered', 'antigravity', 'rt-buf')
  registry.onAdapterProcessExited('s-buffered', 'antigravity', { outcome: 'detached', runtimeId: 'rt-buf', reason: 'crashed' })
  registry.observeToolEvent('s-buffered', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c-buf',
    status: 'completed',
    input: JSON.stringify({ CommandLine: 'sleep 60', IsDaemon: true }),
    output: 'Tool is running as a background task with task id: buf/task-1',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-buffered').jobs[0]!.status, 'detached')

  // Client projection maps detached to inactive with no fabricated duration
  const projected = projectExternalTerminalJobActivities([registry.list('s-buffered').jobs[0]!], {
    stopHandler: () => async () => false,
    t: (key) => key,
  })
  assert.equal(projected[0]!.status, 'inactive')
  assert.equal(projected[0]!.weight, 0)
  assert.equal(projected[0]!.onStop, undefined)
  assert.equal(projected[0]!.details?.statusText, 'externalJobs.status.detached')
  assert.equal(projected[0]!.details?.usage, undefined)
})

test('AntigravityDriver emits runtime-scoped process-start/exit once for ACP and stream-json turns', async (t) => {
  const acpEvents: CodingNsExternalBackgroundTaskEvent[] = []
  const acpDriver = new AntigravityDriver({
    binaries: ['fake-agy'],
    autoUpdater: { check: () => undefined, dispose: () => undefined },
    readToolDetail: () => null,
    readRequestSamples: () => null,
    resolveModelId: () => null,
    resolveEffort: () => null,
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.0', stderr: '' })) as never,
    spawn: (() => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr,
        kill() {
          stdout.end()
          stderr.end()
          child.emit('close', 0)
          return true
        },
      })
      stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const message = JSON.parse(line) as { id?: number; method?: string }
          if (message.method === 'initialize') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })}\n`)
          } else if (message.method === 'session/new') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'agy-acp-1' } })}\n`)
          } else if (message.method === 'session/set_mode' || message.method === 'session/set_config_option') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`)
          } else if (message.method === 'session/prompt') {
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'acp-daemon-1',
                  name: 'run_command',
                  status: 'in_progress',
                  rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
                },
              },
            })}\n`)
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'acp-daemon-1',
                  status: 'completed',
                  rawOutput: 'Tool is running as a background task with task id: agy-acp-1/task-1',
                },
              },
            })}\n`)
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })}\n`)
          }
        }
      })
      return child
    }) as never,
  })
  t.after(() => acpDriver.dispose())

  const acpRegistry = new CodingNsExternalTerminalJobRegistry()
  acpDriver.subscribeBackgroundTasks((event) => {
    acpEvents.push(event)
    if (event.type === 'process-start') acpRegistry.onAdapterProcessStarted(event.sessionId, event.adapterId, event.runtimeId)
    else if (event.type === 'process-exit') acpRegistry.onAdapterProcessExited(event.sessionId, event.adapterId, event)
  })

  for await (const chunk of acpDriver.executeTurn({
    sessionId: 'sess-agy-acp',
    messages: [],
    prompt: 'start server',
    permission: { nativeApprovalMode: 'manual' },
  } as CodingNsCliTurnInput)) {
    if (chunk.type === 'tool-event') acpRegistry.observeToolEvent('sess-agy-acp', 'antigravity', chunk)
  }
  acpRegistry.onTurnSettled('sess-agy-acp')

  const acpJob = acpRegistry.list('sess-agy-acp').jobs[0]
  assert.equal(acpJob?.id, 'ext-antigravity-task-agy-acp-1/task-1')
  assert.equal(acpJob?.status, 'detached')
  assert.equal(acpJob?.finishedAt, undefined)
  assert.equal(acpEvents.filter((e) => e.type === 'process-start').length, 1)
  assert.equal(acpEvents.filter((e) => e.type === 'process-exit').length, 1)
  // Calling dispose afterwards must not duplicate process-exit for the already-closed runtime
  acpDriver.dispose()
  assert.equal(acpEvents.filter((e) => e.type === 'process-exit').length, 1)

  // stream-json path
  const streamEvents: CodingNsExternalBackgroundTaskEvent[] = []
  const streamDriver = new AntigravityDriver({
    binaries: ['fake-agy'],
    autoUpdater: { check: () => undefined, dispose: () => undefined },
    readToolDetail: () => null,
    readRequestSamples: () => null,
    resolveModelId: () => null,
    resolveEffort: () => null,
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.0', stderr: '' })) as never,
    spawn: (() => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr,
        kill() {
          stdout.end()
          stderr.end()
          child.emit('close', 0)
          return true
        },
      })
      stdin.resume()
      stdin.on('end', () => {
        stdout.write(`${JSON.stringify({
          event: 'step_update',
          step_update: {
            step_index: 1,
            step_type: 'tool',
            state: 'ACTIVE',
            tool_name: 'run_command',
            tool_info: { parameters: { CommandLine: 'pnpm dev', IsDaemon: true } },
          },
        })}\n`)
        stdout.write(`${JSON.stringify({
          event: 'step_update',
          step_update: {
            step_index: 1,
            step_type: 'tool',
            state: 'DONE',
            tool_name: 'run_command',
            tool_info: { output: 'Tool is running as a background task with task id: agy-stream-1/task-9' },
          },
        })}\n`)
        stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'agy-stream-1', response: 'started' } })}\n`)
        stdout.end()
        child.emit('close', 0)
      })
      return child
    }) as never,
  })
  t.after(() => streamDriver.dispose())

  const streamRegistry = new CodingNsExternalTerminalJobRegistry()
  streamDriver.subscribeBackgroundTasks((event) => {
    streamEvents.push(event)
    if (event.type === 'process-start') streamRegistry.onAdapterProcessStarted(event.sessionId, event.adapterId, event.runtimeId)
    else if (event.type === 'process-exit') streamRegistry.onAdapterProcessExited(event.sessionId, event.adapterId, event)
  })

  for await (const chunk of streamDriver.executeTurn({
    sessionId: 'sess-agy-stream',
    messages: [],
    prompt: 'start server',
    permission: { sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
  } as CodingNsCliTurnInput)) {
    if (chunk.type === 'tool-event') streamRegistry.observeToolEvent('sess-agy-stream', 'antigravity', chunk)
  }
  streamRegistry.onTurnSettled('sess-agy-stream')

  const streamJob = streamRegistry.list('sess-agy-stream').jobs[0]
  assert.equal(streamJob?.id, 'ext-antigravity-task-agy-stream-1/task-9')
  assert.equal(streamJob?.status, 'detached')
  assert.equal(streamEvents.filter((e) => e.type === 'process-start').length, 1)
  assert.equal(streamEvents.filter((e) => e.type === 'process-exit').length, 1)
  streamDriver.dispose()
  assert.equal(streamEvents.filter((e) => e.type === 'process-exit').length, 1)
})

test('Regression guards: cross-runtime callId reuse, post-exit buffered follow-up, shell stdout not found, kill missing-task, and 256-bucket eviction', () => {
  const registry = new CodingNsExternalTerminalJobRegistry()

  // 1. Reusing identical callId across two runtimes must NOT overwrite the prior job or inherit detached
  registry.onAdapterProcessStarted('s-reuse', 'antigravity', 'rt-1')
  registry.observeToolEvent('s-reuse', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c1',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'pnpm dev', IsDaemon: true }),
  })
  registry.observeToolEvent('s-reuse', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c1',
    status: 'completed',
    output: 'TaskId: abc/task-1',
    outputMode: 'snapshot',
  })
  registry.onAdapterProcessExited('s-reuse', 'antigravity', { outcome: 'detached', runtimeId: 'rt-1' })

  registry.onAdapterProcessStarted('s-reuse', 'antigravity', 'rt-2')
  registry.observeToolEvent('s-reuse', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c1',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'pnpm build', IsDaemon: true }),
  })
  registry.observeToolEvent('s-reuse', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c1',
    status: 'completed',
    output: 'TaskId: abc/task-2',
    outputMode: 'snapshot',
  })

  const reuseJobs = registry.list('s-reuse').jobs
  assert.equal(reuseJobs.length, 2)
  const firstJob = reuseJobs.find((j) => j.id === 'ext-antigravity-task-abc/task-1')
  const secondJob = reuseJobs.find((j) => j.id === 'ext-antigravity-task-abc/task-2')
  assert.equal(firstJob?.status, 'detached')
  assert.equal(firstJob?.label, 'pnpm dev')
  assert.equal(secondJob?.status, 'running')
  assert.equal(secondJob?.label, 'pnpm build')

  // 2. Process exit arriving before buffered manage_task completion must preserve cached TaskId and settle
  registry.observeToolEvent('s-reuse', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'mt-buf',
    status: 'running',
    input: JSON.stringify({ Action: 'status', TaskId: 'abc/task-2' }),
  })
  registry.onAdapterProcessExited('s-reuse', 'antigravity', { outcome: 'detached', runtimeId: 'rt-2' })
  assert.equal(registry.list('s-reuse').jobs.find((j) => j.id === 'ext-antigravity-task-abc/task-2')?.status, 'detached')
  registry.observeToolEvent('s-reuse', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'mt-buf',
    status: 'completed',
    output: 'Command exited with code 0.',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-reuse').jobs.find((j) => j.id === 'ext-antigravity-task-abc/task-2')?.status, 'completed')
  assert.equal(registry.list('s-reuse').jobs.find((j) => j.id === 'ext-antigravity-task-abc/task-2')?.exitCode, 0)

  // 3. Running shell output containing `bash: foo: command not found` must NOT detach Antigravity or Codex jobs
  registry.onAdapterProcessStarted('s-stdout', 'antigravity', 'rt-std')
  registry.observeToolEvent('s-stdout', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c-std',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'foo', IsDaemon: true }),
  })
  registry.observeToolEvent('s-stdout', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c-std',
    status: 'completed',
    output: 'Tool is running as a background task with task id: std/task-1',
    outputMode: 'snapshot',
  })
  registry.observeToolEvent('s-stdout', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'mt-running',
    status: 'completed',
    input: JSON.stringify({ Action: 'status', TaskId: 'std/task-1' }),
    output: 'Status: running\nbash: foo: command not found',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-stdout').jobs[0]!.status, 'running')

  // Same for Codex write_stdin
  registry.observeToolEvent('s-codex-stdout', 'codex', {
    type: 'tool-event',
    toolName: 'exec_command',
    callId: 'cx-1',
    status: 'completed',
    output: 'Process running with session ID 99',
    outputMode: 'snapshot',
  })
  registry.observeToolEvent('s-codex-stdout', 'codex', {
    type: 'tool-event',
    toolName: 'write_stdin',
    callId: 'cx-2',
    status: 'completed',
    input: JSON.stringify({ session_id: 99 }),
    output: 'bash: foo: command not found\nstill running',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-codex-stdout').jobs[0]!.status, 'running')

  // 4. Completed kill returning "Task <id> not found" detaches instead of fabricating `killed`; `Status: stopped` settles
  registry.observeToolEvent('s-stdout', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'mt-kill-missing',
    status: 'completed',
    input: JSON.stringify({ Action: 'kill', TaskId: 'std/task-1' }),
    output: 'Task std/task-1 not found',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-stdout').jobs[0]!.status, 'detached')

  registry.observeToolEvent('s-stdout', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'mt-status-stopped',
    status: 'completed',
    input: JSON.stringify({ Action: 'status', TaskId: 'std/task-1' }),
    output: 'Status: stopped',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-stdout').jobs[0]!.status, 'killed')

  // 5. Creating >256 other session buckets AND >256 other exited runtimes must NOT evict a draining runtime
  registry.onAdapterProcessStarted('s-evict-target', 'antigravity', 'rt-evict')
  registry.onAdapterProcessExited('s-evict-target', 'antigravity', { outcome: 'detached', runtimeId: 'rt-evict' })
  for (let i = 0; i < 270; i += 1) {
    registry.onAdapterProcessStarted(`s-filler-${i}`, 'antigravity', `rt-fill-${i}`)
    registry.observeToolEvent(`s-filler-${i}`, 'codex', {
      type: 'tool-event',
      toolName: 'command_execution',
      callId: `fill-${i}`,
      status: 'running',
      input: JSON.stringify({ command: 'echo ok' }),
    })
    registry.observeToolEvent(`s-filler-${i}`, 'codex', {
      type: 'tool-event',
      toolName: 'command_execution',
      callId: `fill-${i}`,
      status: 'completed',
      output: 'ok',
      outputMode: 'snapshot',
    })
    registry.onAdapterProcessExited(`s-filler-${i}`, 'antigravity', { outcome: 'detached', runtimeId: `rt-fill-${i}` })
    registry.onTurnSettled(`s-filler-${i}`)
  }
  registry.observeToolEvent('s-evict-target', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'c-late',
    status: 'completed',
    input: JSON.stringify({ CommandLine: 'sleep 60', IsDaemon: true }),
    output: 'Tool is running as a background task with task id: evict/task-1',
    outputMode: 'snapshot',
  })
  registry.onTurnSettled('s-evict-target')
  assert.equal(registry.list('s-evict-target').jobs[0]!.status, 'detached')

  // 6. Reusing the same TaskId in a newer runtime after the prior record settled must NOT merge into the settled record
  registry.onAdapterProcessStarted('s-rebind', 'antigravity', 'rt-old')
  registry.observeToolEvent('s-rebind', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-old',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'echo v1', IsDaemon: true }),
  })
  registry.observeToolEvent('s-rebind', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-old',
    status: 'completed',
    output: 'Tool is running as a background task with task id: dup/task-1',
    outputMode: 'snapshot',
  })
  registry.observeToolEvent('s-rebind', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'status-old',
    status: 'completed',
    input: JSON.stringify({ Action: 'status', TaskId: 'dup/task-1' }),
    output: 'Command exited with code 0.',
    outputMode: 'snapshot',
  })
  registry.onAdapterProcessExited('s-rebind', 'antigravity', { outcome: 'detached', runtimeId: 'rt-old' })
  registry.onTurnSettled('s-rebind')

  registry.onAdapterProcessStarted('s-rebind', 'antigravity', 'rt-new')
  registry.observeToolEvent('s-rebind', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-new',
    status: 'running',
    input: JSON.stringify({ CommandLine: 'echo v2', IsDaemon: true }),
  })
  registry.observeToolEvent('s-rebind', 'antigravity', {
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'call-new',
    status: 'completed',
    output: 'Tool is running as a background task with task id: dup/task-1',
    outputMode: 'snapshot',
  })
  const rebindJobs = registry.list('s-rebind').jobs
  assert.equal(rebindJobs.length, 2)
  assert.equal(rebindJobs.find((j) => j.label === 'echo v1')?.status, 'completed')
  assert.equal(rebindJobs.find((j) => j.label === 'echo v2')?.status, 'running')

  // 7. Missing-task or cancel messages naming a DIFFERENT TaskId must NOT affect the queried task
  registry.observeToolEvent('s-rebind', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'kill-wrong-id',
    status: 'failed',
    input: JSON.stringify({ Action: 'status', TaskId: 'dup/task-1' }),
    error: 'Task dup/task-999 not found',
  })
  assert.equal(registry.list('s-rebind').jobs.find((j) => j.label === 'echo v2')?.status, 'running')
  registry.observeToolEvent('s-rebind', 'antigravity', {
    type: 'tool-event',
    toolName: 'manage_task',
    callId: 'status-wrong-cancel',
    status: 'completed',
    input: JSON.stringify({ Action: 'status', TaskId: 'dup/task-1' }),
    output: 'Task "dup/task-999" was canceled.',
    outputMode: 'snapshot',
  })
  assert.equal(registry.list('s-rebind').jobs.find((j) => j.label === 'echo v2')?.status, 'running')

  // Completed kill responses naming a different task or reporting still-running must NOT fabricate `killed`
  for (const [callId, output] of [
    ['kill-wrong-not-found', 'Task dup/task-999 not found'],
    ['kill-wrong-canceled', 'Task "dup/task-999" was canceled.'],
    ['kill-still-running', 'Status: running'],
  ] as const) {
    registry.observeToolEvent('s-rebind', 'antigravity', {
      type: 'tool-event',
      toolName: 'manage_task',
      callId,
      status: 'completed',
      input: JSON.stringify({ Action: 'kill', TaskId: 'dup/task-1' }),
      output,
      outputMode: 'snapshot',
    })
    assert.equal(registry.list('s-rebind').jobs.find((j) => j.label === 'echo v2')?.status, 'running')
  }
})

test('AntigravityDriver ACP emits process-exit on init failure, active dispose, and isolates per-turn session close', async (t) => {
  // 1. Initialization failure emits exactly one process-start and one process-exit
  const initFailEvents: CodingNsExternalBackgroundTaskEvent[] = []
  const initFailDriver = new AntigravityDriver({
    binaries: ['fake-agy'],
    autoUpdater: { check: () => undefined, dispose: () => undefined },
    resolveModelId: () => null,
    resolveEffort: () => null,
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.0', stderr: '' })) as never,
    spawn: (() => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr,
        kill() { stdout.end(); stderr.end(); child.emit('close', 1); return true },
      })
      stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const message = JSON.parse(line) as { id?: number; method?: string }
          if (message.method === 'initialize') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'init boom' } })}\n`)
          }
        }
      })
      return child
    }) as never,
  })
  t.after(() => initFailDriver.dispose())
  initFailDriver.subscribeBackgroundTasks((e) => initFailEvents.push(e))
  await assert.rejects(async () => {
    for await (const _e of initFailDriver.executeTurn({
      sessionId: 'sess-init-fail',
      messages: [],
      prompt: 'hi',
      permission: { nativeApprovalMode: 'manual' },
    } as CodingNsCliTurnInput)) { /* drain */ }
  })
  assert.equal(initFailEvents.filter((e) => e.type === 'process-start').length, 1)
  assert.equal(initFailEvents.filter((e) => e.type === 'process-exit').length, 1)

  // 2. Active turn paused (simulating segmented turn) does NOT emit process-exit until closed or disposed
  let spawnCount = 0
  const suspendedEvents: CodingNsExternalBackgroundTaskEvent[] = []
  const suspendedDriver = new AntigravityDriver({
    binaries: ['fake-agy'],
    autoUpdater: { check: () => undefined, dispose: () => undefined },
    readToolDetail: () => null,
    readRequestSamples: () => null,
    resolveModelId: () => null,
    resolveEffort: () => null,
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.0', stderr: '' })) as never,
    spawn: (() => {
      spawnCount += 1
      const current = spawnCount
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr,
        kill() { stdout.end(); stderr.end(); child.emit('close', 0); return true },
      })
      stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const message = JSON.parse(line) as { id?: number; method?: string }
          if (message.method === 'initialize') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })}\n`)
          } else if (message.method === 'session/new') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: `agy-susp-${current}` } })}\n`)
          } else if (message.method === 'session/set_mode' || message.method === 'session/set_config_option') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`)
          } else if (message.method === 'session/prompt') {
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: `call-${current}`,
                  name: 'run_command',
                  status: 'in_progress',
                  rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
                },
              },
            })}\n`)
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: `call-${current}`,
                  status: 'completed',
                  rawOutput: `Tool is running as a background task with task id: susp/task-${current}`,
                },
              },
            })}\n`)
            // Keep prompt open to simulate suspended turn before completion
          }
        }
      })
      return child
    }) as never,
  })
  t.after(() => suspendedDriver.dispose())

  const suspRegistry = new CodingNsExternalTerminalJobRegistry()
  suspendedDriver.subscribeBackgroundTasks((e) => {
    suspendedEvents.push(e)
    if (e.type === 'process-start') suspRegistry.onAdapterProcessStarted(e.sessionId, e.adapterId, e.runtimeId)
    else if (e.type === 'process-exit') suspRegistry.onAdapterProcessExited(e.sessionId, e.adapterId, e)
  })

  const iter = suspendedDriver.executeTurn({
    sessionId: 'sess-susp',
    messages: [],
    prompt: 'start',
    permission: { nativeApprovalMode: 'manual' },
  } as CodingNsCliTurnInput)[Symbol.asyncIterator]()

  // Consume session-binding + running tool + completed tool, then pause iterator (as Registry does at step boundary)
  for (let steps = 0; steps < 3; steps += 1) {
    const next = await iter.next()
    if (!next.done && next.value.type === 'tool-event') {
      suspRegistry.observeToolEvent('sess-susp', 'antigravity', next.value)
    }
  }
  assert.equal(suspendedEvents.filter((e) => e.type === 'process-exit').length, 0)
  assert.equal(suspRegistry.list('sess-susp').jobs[0]!.status, 'running')

  // Closing the suspended iterator (or disposing driver) emits exactly one process-exit and detaches the job
  await iter.return?.(undefined)
  assert.equal(suspendedEvents.filter((e) => e.type === 'process-exit').length, 1)
  assert.equal(suspRegistry.list('sess-susp').jobs[0]!.status, 'detached')
  suspendedDriver.dispose()
  assert.equal(suspendedEvents.filter((e) => e.type === 'process-exit').length, 1)

  // 3. Disposing while a turn is actively running immediately detaches the job without waiting for iterator close
  const activeDisposeEvents: CodingNsExternalBackgroundTaskEvent[] = []
  const activeDisposeDriver = new AntigravityDriver({
    binaries: ['fake-agy'],
    autoUpdater: { check: () => undefined, dispose: () => undefined },
    readToolDetail: () => null,
    readRequestSamples: () => null,
    resolveModelId: () => null,
    resolveEffort: () => null,
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.0', stderr: '' })) as never,
    spawn: (() => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr,
        kill() { stdout.end(); stderr.end(); child.emit('close', 0); return true },
      })
      stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const message = JSON.parse(line) as { id?: number; method?: string }
          if (message.method === 'initialize') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })}\n`)
          } else if (message.method === 'session/new') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'agy-active-disp' } })}\n`)
          } else if (message.method === 'session/set_mode' || message.method === 'session/set_config_option') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`)
          } else if (message.method === 'session/prompt') {
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call-active',
                  name: 'run_command',
                  status: 'in_progress',
                  rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
                },
              },
            })}\n`)
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'call-active',
                  status: 'completed',
                  rawOutput: 'Tool is running as a background task with task id: active/task-1',
                },
              },
            })}\n`)
          }
        }
      })
      return child
    }) as never,
  })
  t.after(() => activeDisposeDriver.dispose())
  const activeDisposeRegistry = new CodingNsExternalTerminalJobRegistry()
  activeDisposeDriver.subscribeBackgroundTasks((e) => {
    activeDisposeEvents.push(e)
    if (e.type === 'process-start') activeDisposeRegistry.onAdapterProcessStarted(e.sessionId, e.adapterId, e.runtimeId)
    else if (e.type === 'process-exit') activeDisposeRegistry.onAdapterProcessExited(e.sessionId, e.adapterId, e)
  })
  const activeIter = activeDisposeDriver.executeTurn({
    sessionId: 'sess-active-disp',
    messages: [],
    prompt: 'start',
    permission: { nativeApprovalMode: 'manual' },
  } as CodingNsCliTurnInput)[Symbol.asyncIterator]()
  for (let steps = 0; steps < 3; steps += 1) {
    const next = await activeIter.next()
    if (!next.done && next.value.type === 'tool-event') {
      activeDisposeRegistry.observeToolEvent('sess-active-disp', 'antigravity', next.value)
    }
  }
  assert.equal(activeDisposeRegistry.list('sess-active-disp').jobs[0]!.status, 'running')
  // Dispose while the turn is still live (before closing activeIter)
  activeDisposeDriver.dispose()
  assert.equal(activeDisposeEvents.filter((e) => e.type === 'process-exit').length, 1)
  assert.equal(activeDisposeRegistry.list('sess-active-disp').jobs[0]!.status, 'detached')
  await activeIter.return?.(undefined)
  assert.equal(activeDisposeEvents.filter((e) => e.type === 'process-exit').length, 1)

  // 4. Interleaved turn close: closing an older turn iterator MUST NOT close or detach a newer turn's ACP process
  let interleavedCount = 0
  const interleavedKilled: number[] = []
  const interleavedDriver = new AntigravityDriver({
    binaries: ['fake-agy'],
    autoUpdater: { check: () => undefined, dispose: () => undefined },
    readToolDetail: () => null,
    readRequestSamples: () => null,
    resolveModelId: () => null,
    resolveEffort: () => null,
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.6.0', stderr: '' })) as never,
    spawn: (() => {
      interleavedCount += 1
      const id = interleavedCount
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin, stdout, stderr,
        kill() {
          interleavedKilled.push(id)
          stdout.end()
          stderr.end()
          child.emit('close', 0)
          return true
        },
      })
      stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const message = JSON.parse(line) as { id?: number; method?: string }
          if (message.method === 'initialize') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })}\n`)
          } else if (message.method === 'session/new') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: `agy-inter-${id}` } })}\n`)
          } else if (message.method === 'session/set_mode' || message.method === 'session/set_config_option') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`)
          } else if (message.method === 'session/prompt') {
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: `inter-call-${id}`,
                  name: 'run_command',
                  status: 'in_progress',
                  rawInput: { CommandLine: `pnpm task-${id}`, IsDaemon: true },
                },
              },
            })}\n`)
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: `inter-call-${id}`,
                  status: 'completed',
                  rawOutput: `Tool is running as a background task with task id: inter/task-${id}`,
                },
              },
            })}\n`)
          }
        }
      })
      return child
    }) as never,
  })
  t.after(() => interleavedDriver.dispose())
  const interRegistry = new CodingNsExternalTerminalJobRegistry()
  interleavedDriver.subscribeBackgroundTasks((e) => {
    if (e.type === 'process-start') interRegistry.onAdapterProcessStarted(e.sessionId, e.adapterId, e.runtimeId)
    else if (e.type === 'process-exit') interRegistry.onAdapterProcessExited(e.sessionId, e.adapterId, e)
  })

  const iter1 = interleavedDriver.executeTurn({
    sessionId: 'sess-inter',
    messages: [],
    prompt: 'turn 1',
    cwd: '/tmp/a',
    permission: { nativeApprovalMode: 'manual' },
  } as CodingNsCliTurnInput)[Symbol.asyncIterator]()
  for (let steps = 0; steps < 3; steps += 1) {
    const next = await iter1.next()
    if (!next.done && next.value.type === 'tool-event') interRegistry.observeToolEvent('sess-inter', 'antigravity', next.value)
  }

  // Turn 2 starts on a different cwd -> spawns a fresh ACP process (#2) and replaces #1
  const iter2 = interleavedDriver.executeTurn({
    sessionId: 'sess-inter',
    messages: [],
    prompt: 'turn 2',
    cwd: '/tmp/b',
    permission: { nativeApprovalMode: 'manual' },
  } as CodingNsCliTurnInput)[Symbol.asyncIterator]()
  for (let steps = 0; steps < 3; steps += 1) {
    const next = await iter2.next()
    if (!next.done && next.value.type === 'tool-event') interRegistry.observeToolEvent('sess-inter', 'antigravity', next.value)
  }

  // Closing old iterator #1 MUST NOT kill process #2 or detach task-2
  await iter1.return?.(undefined)
  assert.equal(interleavedKilled.includes(2), false)
  assert.equal(interRegistry.list('sess-inter').jobs.find((j) => j.id.endsWith('/task-1'))?.status, 'detached')
  assert.equal(interRegistry.list('sess-inter').jobs.find((j) => j.id.endsWith('/task-2'))?.status, 'running')

  await iter2.return?.(undefined)
  assert.equal(interRegistry.list('sess-inter').jobs.find((j) => j.id.endsWith('/task-2'))?.status, 'detached')
})
