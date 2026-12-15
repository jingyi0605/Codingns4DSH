import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { CodexProgressService } from '../data/build/dist/host/cli-adapters/codex-progress.js'
import { CodingNsDshMessageProjector } from '../data/build/dist/host/cli-adapters/dsh-message-projector.js'
import type { CodingNsAgentEvent } from '../src/shared/contracts/cli-adapter.js'

const goal = { objective: 'Verify the export', status: 'active' }
const plan = [{ step: 'Read', status: 'completed' }, { step: 'Run', status: 'inProgress' }, { step: 'Review', status: 'pending' }]
const todos = [{ content: 'Read', status: 'completed' }, { content: 'Run', status: 'in_progress' }, { content: 'Review', status: 'pending' }]

test('Codex reopens the current goal without provider ids from the browser or starting a DSH goal', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-progress-'))
  const file = join(home, 'goals_1.sqlite')
  const bindings = {
    current: { adapterId: 'codex', providerSessionId: 'new' },
    history: { adapterId: 'codex', providerSessionId: 'original' },
    archived: { adapterId: 'codex', providerSessionId: 'original', status: 'archived' },
    other: { adapterId: 'zcode', providerSessionId: 'original' },
  }
  let now = 0
  const service = new CodexProgressService({ get: (id: keyof typeof bindings) => bindings[id] } as never, home, () => now)
  const request = { sessionId: 'current', providerSessionId: 'original' }
  assert.equal(service.readProgress(request), null)
  service.observe('new', goal)
  assert.deepEqual(service.readProgress(request), { goal })
  const db = new DatabaseSync(file)
  try {
    db.exec("CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY, objective TEXT, status TEXT); INSERT INTO thread_goals VALUES ('new','Verify the export','usage_limited'),('original','Before fork','paused')")
    assert.equal(service.readProgress({ sessionId: 'archived' }), null)
    assert.equal(service.readProgress({ sessionId: 'other' }), null)
    assert.equal(service.readProgress({ sessionId: 'history' })?.goal?.status, 'paused')
    now += 6000
    assert.deepEqual(service.readProgress(request), { goal: { ...goal, status: 'usageLimited' } })
    db.exec("UPDATE thread_goals SET status='budget_limited' WHERE thread_id='new'")
    assert.equal(service.readProgress(request)?.goal?.status, 'budgetLimited')
    service.observe('new', null)
    assert.deepEqual(service.readProgress(request), { goal: null })
    db.exec("DELETE FROM thread_goals WHERE thread_id='new'")
    now += 6000
    assert.deepEqual(service.readProgress(request), { goal: null })
  } finally {
    db.close()
    unlinkSync(file)
    rmdirSync(home)
  }
})

for (const splitToolSteps of [false, true]) {
  test('Codex goal and steps reach the bound session, split=' + splitToolSteps, async () => {
    const threadId = 'provider-thread', turnId = 'current'
    const driver = new CodexAppServerDriver({
      binaries: ['fixture-codex'],
      spawnSync: (() => ({ status: 0, stdout: 'codex 0.177.1', stderr: '' })) as never,
      spawn: (() => {
        const stdout = new PassThrough(), stderr = new PassThrough()
        const send = (value: unknown) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value as object }) + '\n')
        const stdin = { write(line: string) {
          const request = JSON.parse(line)
          if (request.id === undefined) return
          if (request.method !== 'turn/start') {
            send({ id: request.id, result: request.method === 'thread/start' ? { thread: { id: threadId } } : {} })
            return
          }
          const update = (method: string, params: object) => send({ method, params: { threadId, turnId, ...params } })
          update('thread/goal/updated', { turnId: null, goal: { threadId, ...goal, tokensUsed: 52 } })
          update('turn/plan/updated', { plan })
          send({ id: request.id, result: { turn: { id: turnId, status: 'inProgress' } } })
          update('turn/plan/updated', { threadId: 'child', plan: [] })
          update('turn/plan/updated', { turnId: 'previous', plan: [] })
          update('turn/plan/updated', { plan: [{ step: 'Broken', status: 'unknown' }] })
          update('thread/goal/updated', { goal: { threadId: 'child', ...goal } })
          update('thread/goal/cleared', { threadId: 'child', turnId: null })
          update('thread/goal/updated', { goal: { threadId, ...goal, status: 'blocked' } })
          update('turn/plan/updated', { plan: [] })
          update('thread/goal/cleared', { turnId: null })
          update('turn/completed', { turn: { id: turnId, status: 'completed' } })
        } }
        return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
      }) as never,
    })
    const written: unknown[] = [], goals: unknown[] = []
    const projector = new CodingNsDshMessageProjector({
      sessionId: 'local', adapterId: 'codex',
      nativeSessions: { appendPlan(id, items) { assert.equal(id, 'local'); written.push(items); return true } },
      onGoal: (value, id) => { assert.equal(id, threadId); goals.push(value) },
    })
    try {
      const output = []
      for await (const event of driver.executeTurn({ sessionId: 'local', prompt: 'Test', messages: [], splitToolSteps })) {
        output.push(...await projector.push(event))
      }
      assert.deepEqual(written, [todos, []])
      assert.deepEqual(goals, [goal, { ...goal, status: 'blocked' }, null])
      assert.deepEqual(output.map(value => value.type), ['finish'])
    } finally { driver.dispose() }
  })
}

test('Only confirmed full tool snapshots update the native checklist, even with split arguments and results', async () => {
  const written: unknown[] = []
  const projector = new CodingNsDshMessageProjector({
    sessionId: 'local', adapterId: 'claude-code',
    nativeSessions: { appendPlan(_id, items) { written.push(items); return true } },
  })
  const events: CodingNsAgentEvent[] = [
    { type: 'tool-event', callId: 'a', toolName: 'TodoWrite', status: 'running', input: JSON.stringify({ todos }) },
    { type: 'tool-event', callId: 'b', toolName: 'TodoWrite', status: 'failed', input: '{"todos":[]}' },
    { type: 'tool-event', callId: 'a', toolName: 'tool', status: 'completed' },
    { type: 'tool-event', callId: 'a', toolName: 'tool', status: 'completed' },
    { type: 'tool-event', callId: 'c', toolName: 'TodoWrite', status: 'completed', input: '{"todos":[{}]}' },
    { type: 'tool-event', callId: 'child', agentId: 'other', toolName: 'TodoWrite', status: 'running', input: '{"todos":[]}' },
    { type: 'tool-event', callId: 'child', toolName: 'tool', status: 'completed' },
    { type: 'tool-event', callId: 'd', toolName: 'write_todos', status: 'completed', input: '{"todos":[]}' },
    { type: 'tool-event', callId: 'e', toolName: 'update_plan', status: 'completed', input: JSON.stringify({ plan }) },
    { type: 'tool-event', callId: 'f', toolName: 'todowrite', status: 'running', input: '{"todos":[]}' },
    { type: 'finish', reason: 'stop' },
  ]
  for (const event of events) await projector.push(event)
  assert.deepEqual(written, [todos, [], todos])
})
