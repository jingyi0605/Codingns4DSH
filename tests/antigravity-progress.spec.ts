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
