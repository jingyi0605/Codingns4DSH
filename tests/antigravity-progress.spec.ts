import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { AntigravityProgressService } from '../data/build/dist/host/cli-adapters/antigravity-progress.js'
import { AntigravityPlanTracker } from '../data/build/dist/host/cli-adapters/antigravity-plan.js'
import type { CodingNsCliSessionRecord } from '../src/shared/contracts/cli-adapter.js'

const parent = '00000000-0000-0000-0000-000000000001'
const child = '00000000-0000-0000-0000-000000000002'
test('AGY child updates cannot overwrite or clear the parent plan', () => {
  const tracker = new AntigravityPlanTracker()
  const event = { type: 'tool-event', callId: 'c1', toolName: 'update_steps', status: 'completed' } as const
  const input = JSON.stringify({ steps: [] })
  assert.equal(tracker.observe({ ...event, agentId: child, input }), undefined)
  assert.equal(tracker.observe({ ...event, input, status: 'started' }), undefined)
  assert.equal(tracker.observe({ ...event, agentId: child }), undefined)
  assert.equal(tracker.observe(event), undefined)
  assert.deepEqual(tracker.observe({ ...event, input }), [])
})

const timestamp = new Date().toISOString()
const step = (step_index: number, type: string, fields: Record<string, unknown> = {}) =>
  ({ step_index, type, created_at: timestamp, source: 'MODEL', status: 'DONE', ...fields })
const call = (name: string, args: Record<string, unknown> = {}) => ({ name, args })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'antigravity-progress-'))
  const service = new AntigravityProgressService({
    get: id => (id === 'active' ? { adapterId: 'antigravity', providerSessionId: parent }
        : id === 'other' ? { adapterId: 'codex', providerSessionId: parent } : undefined) as CodingNsCliSessionRecord | undefined,
  }, root)
  const file = (id: string) => join(root, id, '.system_generated', 'logs', 'transcript.jsonl')
  const save = async (id: string, rows: object[]) => {
    await mkdir(dirname(file(id)), { recursive: true })
    await writeFile(file(id), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  }
  return { service, file, save }
}

test('AGY progress restores only successful update_steps from the bound parent transcript', async () => {
  const { service, file, save } = await setup()
  const steps = [{ title: 'First', status: 'done' }, { title: 'Next', status: 'in_progress' }]
  await save(parent, [
    step(0, 'PLANNER_RESPONSE', { tool_calls: [call('read_file'), call('update_steps', { steps: JSON.stringify(steps) })] }),
    step(1, 'GENERIC'), step(2, 'GENERIC'),
    step(3, 'PLANNER_RESPONSE', { tool_calls: [call('update_steps', { steps: [] })] }),
    step(4, 'GENERIC', { error: 'not accepted' }),
  ])
  assert.equal(await service.readProgress({ sessionId: 'other' }), null)
  assert.deepEqual((await service.readProgress({ sessionId: 'active', providerSessionId: child }))?.todos,
    [{ content: 'First', status: 'completed' }, { content: 'Next', status: 'in_progress' }])
  await appendFile(file(parent), [
    step(5, 'PLANNER_RESPONSE', { tool_calls: [call('update_steps', { steps: [] })] }), step(6, 'GENERIC'),
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  assert.deepEqual((await service.readProgress({ sessionId: 'active' }))?.todos, [])
})

test('AGY progress scans transcripts larger than 8 MiB from the tail across UTF-8 chunk boundaries', async () => {
  const { service, file, save } = await setup()
  const largePad = '中文内容'.repeat(2000)
  const fillerRows = Array.from({ length: 420 }, (_, i) =>
    step(i, 'GENERIC', { text: `${largePad}-${i}` }))
  const planIndex = fillerRows.length
  const steps = [{ title: '完成大历史恢复', status: 'done' }, { title: '校验尾部扫描', status: 'in_progress' }]
  await save(parent, [
    ...fillerRows,
    step(planIndex, 'PLANNER_RESPONSE', { tool_calls: [call('update_steps', { steps: JSON.stringify(steps) })] }),
    step(planIndex + 1, 'GENERIC'),
  ])
  const { stat } = await import('node:fs/promises')
  const info = await stat(file(parent))
  assert.ok(info.size > 8 * 1024 * 1024, `expected > 8 MiB transcript, got ${info.size}`)
  const restored = await service.readProgress({ sessionId: 'active' })
  assert.deepEqual(restored?.todos, [
    { content: '完成大历史恢复', status: 'completed' },
    { content: '校验尾部扫描', status: 'in_progress' },
  ])
  // Repeated read with unchanged file uses compact cache and returns the same snapshot.
  assert.deepEqual((await service.readProgress({ sessionId: 'active' }))?.todos, restored?.todos)
})
