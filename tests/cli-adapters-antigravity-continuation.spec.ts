import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AntigravityDriver } from '../src/host/cli-adapters/antigravity-driver.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import type { CodingNsAgentEvent, CodingNsCliTurnInput } from '../src/shared/contracts/cli-adapter.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { FeatureRegistry } from '../src/features/registry.js'

const notice = 'The external tool has finished. Continue the current task.'
function fixture(events: Record<string, unknown>[]) {
  let spawns = 0
  const prompts: string[] = []
  const driver = new AntigravityDriver({
    binaries: ['fixture-agy'], resolveContextWindow: () => undefined, resolveModelId: () => null,
    autoUpdater: { check() {}, dispose() {} },
    spawnSync: (() => ({ status: 0, stdout: 'agy 1.5.9', stderr: '' })) as never,
    spawn: ((_command: string, args: string[]) => {
      spawns++
      const stdout = new PassThrough(), stderr = new PassThrough()
      if (args.includes('acp')) {
        const sessionId = 'fixture-conversation'
        const send = (body: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
        const update = (body: object) => send({ method: 'session/update', params: { sessionId, update: body } })
        return Object.assign(new EventEmitter(), {
          stdout, stderr,
          kill() { stdout.end(); stderr.end(); return true },
          stdin: { write(value: string) {
            const request = JSON.parse(value)
            if (request.id === undefined) return true
            if (request.method === 'session/prompt') {
              prompts.push(request.params.prompt.find((block: { type: string }) => block.type === 'text').text)
              queueMicrotask(() => {
                for (const index of [2, 4]) {
                  const entry = { toolCallId: String(index), name: 'read_file', kind: 'read' }
                  update({ ...entry, sessionUpdate: 'tool_call', status: 'in_progress', rawInput: { path: 'fixture.txt' } })
                  update({ ...entry, sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'ok' })
                }
                update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result.result.response } })
                send({ id: request.id, result: { stopReason: 'end_turn' } })
              })
            } else {
              send({ id: request.id, result: request.method === 'session/new' ? { sessionId } : {} })
            }
            return true
          } },
        })
      }
      return Object.assign(new EventEmitter(), { stdout, stderr, kill() { return true }, stdin: { end(value: string) {
        prompts.push(JSON.parse(value).message.content)
        queueMicrotask(() => { for (const event of events) stdout.write(JSON.stringify(event) + '\n'); stdout.end(); stderr.end() })
      } } })
    }) as never,
  })
  return { driver, prompts, spawns: () => spawns }
}
const tool = (index: number, state: string, extra: Record<string, unknown> = {}) => ({ event: 'step_update', step_update: { step_type: 'tool', step_index: index, state, tool_name: 'run_command', tool_info: { arguments: { command: 'fixture' }, ...extra } } })
const result = { event: 'result', result: { conversation_id: 'fixture-conversation', status: 'SUCCESS', response: '工具之后的最终回答' } }
const nextNotice = (id = 'fixture') => ({ role: 'user' as const, id: `codingns-external-step-${id}`, content: [{ type: 'text', text: notice }], source: { kind: 'model-selection', form: 'notice', summary: notice } })
async function drain(stream: AsyncIterable<CodingNsAgentEvent>) { const events: CodingNsAgentEvent[] = []; for await (const event of stream) events.push(event); return events }

test('AGY repeated step snapshots produce one tool identity and one continuation per completed tool', async () => {
  const fixtureRun = fixture([tool(2, 'RUNNING'), tool(2, 'RUNNING'), tool(2, 'DONE', { output: 'ok' }), tool(2, 'DONE', { output: 'ok' }), result])
  const registry = new CodingNsCliAdapterRegistry([fixtureRun.driver])
  const input = { adapterId: 'antigravity', sessionId: 'continuation', prompt: '用户任务', messages: [], splitToolSteps: true }
  try {
    const first = await drain(registry.execute(input))
    const second = await drain(registry.execute(input))
    const events = [...first, ...second]
    const tools = events.filter(event => event.type === 'tool-event')
    assert.equal(new Set(tools.map(event => event.callId)).size, 1)
    assert.ok(tools[0]?.callId, 'AGY step_index must supply a stable tool call id')
    assert.equal(events.filter(event => event.type === 'step-boundary').length, 1, 'replayed DONE must not inject another next-step')
    assert.equal(events.filter(event => event.type === 'tool-event' && event.status === 'completed').length, 1)
    assert.equal(events.at(-1)?.type, 'finish')
  } finally { await registry.dispose() }
})

test('AGY host-generated next-step prompt resumes the same stream without sending the notice to a new CLI', async () => {
  const fixtureRun = fixture([tool(2, 'DONE', { output: 'ok' }), result])
  const registry = new CodingNsCliAdapterRegistry([fixtureRun.driver])
  const input: CodingNsCliTurnInput & { adapterId: string } = { adapterId: 'antigravity', sessionId: 'continuation', prompt: '用户任务', messages: [], splitToolSteps: true }
  try {
    const first = await drain(registry.execute(input))
    assert.equal(first.at(-1)?.type, 'step-boundary')
    const second = await drain(registry.execute({ ...input, prompt: notice, messages: [nextNotice()] }))
    assert.equal(fixtureRun.spawns(), 1, 'an internal continuation must not restart agy')
    assert.deepEqual(fixtureRun.prompts, ['用户任务'])
    assert.equal(second.at(-1)?.type, 'finish')
    assert.equal(second.filter(event => event.type === 'text-delta').map(event => event.text).join(''), result.result.response)
  } finally { await registry.dispose() }
})

test('AGY ACP through the llm/stream hook preserves one CLI across two tools and host-generated notices', async () => {
  const fixtureRun = fixture([tool(2, 'RUNNING'), tool(2, 'DONE', { output: 'first' }), tool(2, 'DONE', { output: 'first' }), tool(4, 'RUNNING'), tool(4, 'DONE', { output: 'second' }), result])
  const registry = new CodingNsCliAdapterRegistry([fixtureRun.driver])
  const table = new CodingNsRpcTable()
  let listener: any
  const injected: string[] = []
  const features = new FeatureRegistry({ rpc: table, events: { on(name: string, callback: any) { if (name === 'llm/stream') listener = callback; return () => {} } }, nativeSessions: {
    available: true, supportsEvents: false, get() { return { header: {} } }, list() { return [] }, async listRemote() { return [] },
    async ensure() { return null }, async flush() {}, subscribe() { return () => {} },
    injectNextStep(sessionId: string) { injected.push(sessionId); return true },
  } } as never)
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  registry.setSession('host-continuation', { adapterId: 'antigravity' })
  const messages: any[] = [{ role: 'user', content: '用户任务', source: { kind: 'user' } }]
  const chunks: any[] = []
  try {
    for (let step = 0; step < 3; step++) {
      for await (const chunk of listener({ sessionId: 'host-continuation', messages: [...messages] }, async function* () {})) chunks.push(chunk)
      if (step < 2) messages.push(nextNotice(String(step)), { role: 'user', content: 'time context', source: { kind: 'time-context' } })
    }
    assert.deepEqual(fixtureRun.prompts, ['用户任务'])
    assert.equal(fixtureRun.spawns(), 1)
    assert.equal(injected.length, 2, 'two real tools need exactly two next-step injections')
    assert.match(JSON.stringify(chunks), /工具之后的最终回答/u)
  } finally { await features.disable('cliAdapters') }
})

test('AGY human input supersedes an older notice and remains a real interruption', async () => {
  const fixtureRun = fixture([tool(2, 'DONE'), result])
  const registry = new CodingNsCliAdapterRegistry([fixtureRun.driver])
  const input = { adapterId: 'antigravity', sessionId: 'human', prompt: '用户任务', messages: [], splitToolSteps: true }
  try {
    await drain(registry.execute(input))
    await drain(registry.execute({ ...input, prompt: '新的用户要求', messages: [nextNotice(), { role: 'user', content: '新的用户要求', source: { kind: 'user' } }] }))
    assert.deepEqual(fixtureRun.prompts, ['用户任务', '新的用户要求'])
  } finally { await registry.dispose() }
})

test('AGY DONE without output still completes the same tool, and separate indices stay distinct', async () => {
  const fixtureRun = fixture([tool(0, 'RUNNING'), tool(0, 'DONE'), tool(1, 'DONE', { tool_call_id: 'native-id' }), result])
  try {
    const events = await drain(fixtureRun.driver.executeTurn({ sessionId: 'ids', prompt: 'test', messages: [] }))
    const tools = events.filter(event => event.type === 'tool-event')
    assert.equal(tools.length, 3)
    assert.match(tools[0]!.callId!, /^antigravity-.+-step-0$/u)
    assert.deepEqual(tools.map(event => [event.callId, event.status]), [[tools[0]!.callId, 'running'], [tools[0]!.callId, 'completed'], ['native-id', 'completed']])
  } finally { fixtureRun.driver.dispose() }
})

test('AGY keeps the first ID across snapshots and reads alternate argument fields', async () => {
  const run = fixture([
    tool(0, 'RUNNING', { toolCallId: 'first' }),
    tool(0, 'DONE', { toolCallId: 'later' }),
    tool(1, 'DONE', { arguments: undefined, input: { CommandLine: 'second' } }),
    tool(2, 'DONE', { parameters: { CommandLine: 'preferred' } }),
    result,
  ])
  try {
    const events = await drain(run.driver.executeTurn({ sessionId: 'arguments', prompt: 'test', messages: [] }))
    const tools = events.filter(event => event.type === 'tool-event')
    assert.deepEqual(tools.slice(0, 2).map(event => event.callId), ['first', 'first'])
    assert.deepEqual(tools.map(event => JSON.parse(event.input!).command), ['fixture', 'fixture', 'second', 'preferred'])
  } finally { run.driver.dispose() }
})
