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
    else registry.onAdapterProcessExited(event.sessionId, event.adapterId, event.reason)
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
