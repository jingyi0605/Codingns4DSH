import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ClaudeCodeDriver } from '../src/host/cli-adapters/claude-driver.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsDshMessageProjector } from '../src/host/cli-adapters/dsh-message-projector.js'
import { createCodingNsNativeSessionBridge } from '../src/host/native-session-bridge.js'

type RecordValue = Record<string, any>
const firstUsage = { input_tokens: 100, output_tokens: 114, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 }
const lastUsage = { input_tokens: 200, output_tokens: 57, cache_read_input_tokens: 60, cache_creation_input_tokens: 10 }
const totalUsage = { input_tokens: 300, output_tokens: 171, cache_read_input_tokens: 100, cache_creation_input_tokens: 15 }
const mainModel = 'claude-sonnet-4-6'
const childModel = 'claude-haiku-4-5'
const assistant = (id: string, usage: object | undefined, tools: readonly string[] = [], model = mainModel): RecordValue => ({
  type: 'assistant', message: { id, model, ...(usage === undefined ? {} : { usage }),
    content: tools.map(tool => ({ type: 'tool_use', id: tool, name: 'Read', input: { file_path: 'fixture.txt' } })),
  },
})
const toolResult = (id: string): RecordValue => ({ type: 'user', message: { content: [
  { type: 'tool_result', tool_use_id: id, content: 'Fixture contents' },
] } })

function transcript(options: { parallel?: boolean; aggregate?: boolean; perRequest?: boolean; error?: boolean; duplicate?: boolean } = {}): RecordValue[] {
  const tools = options.parallel ? ['read-1', 'read-2'] : ['read-1']
  const first = assistant('message-1', options.perRequest === false ? undefined : firstUsage, tools)
  return [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'message-1', model: 'claude-sonnet-4-6',
      ...(options.perRequest === false ? {} : { usage: { ...firstUsage, output_tokens: 0 } }),
    } } },
    first, ...(options.duplicate ? [first] : []), ...tools.map(toolResult),
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Finished' } } },
    assistant('message-2', options.perRequest === false ? undefined : lastUsage),
    { type: 'result', ...(options.aggregate === false ? {} : { usage: totalUsage }),
      modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200000 } },
      ...(options.error ? { is_error: true, errors: ['Request failed'] } : {}),
    },
  ]
}

function replayDriver(transcripts: readonly (readonly RecordValue[])[]) {
  let spawns = 0
  const driver = new ClaudeCodeDriver({
    binaries: ['fake-claude.exe'], sessionRoots: [],
    spawnSync: (() => ({ status: 0, stdout: 'claude 2.1.288', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(), stderr = new PassThrough()
      const rows = transcripts[spawns++]!
      queueMicrotask(() => {
        for (const row of rows) stdout.write(JSON.stringify(row) + '\n')
        stdout.end(); stderr.end()
      })
      return Object.assign(new EventEmitter(), { stdout, stderr, kill() { return true } })
    }) as never,
  })
  return { driver, spawns: () => spawns }
}

/** Exercise the public driver and the Registry's real continuation boundaries. */
async function settle(registry: CodingNsCliAdapterRegistry, splitToolSteps = true) {
  const chunks: RecordValue[] = []
  const settlements: { step: number; usage: RecordValue }[] = []
  const samples: RecordValue[] = []
  const nativeSessions = { appendUsageSample(_sessionId: string, sample: RecordValue) { samples.push(sample); return true } }
  let continued: boolean
  let steps = 0
  do {
    continued = false
    assert.ok(++steps < 10, 'A continuation must make progress')
    const projector = new CodingNsDshMessageProjector({ adapterId: 'claude-code', sessionId: 'accounting', nativeSessions: nativeSessions as never })
    const stepChunks: RecordValue[] = []
    for await (const event of registry.execute({ adapterId: 'claude-code', sessionId: 'accounting', messages: [], prompt: 'Read the fixture', splitToolSteps })) {
      if (event.type === 'step-boundary') continued = true
      stepChunks.push(...await projector.push(event))
    }
    stepChunks.push(...await projector.complete())
    chunks.push(...stepChunks)
    settlements.push(...stepChunks.filter(chunk => chunk.type === 'usage').map(chunk => ({ step: steps, usage: chunk.usage })))
  } while (continued)
  return { steps, settlements, usages: settlements.map(value => value.usage), lastSample: samples.at(-1), finish: chunks.at(-1) }
}

const mainModelUsage = { inputTokens: 250, outputTokens: 154, cacheReadInputTokens: 60, cacheCreationInputTokens: 10, contextWindow: 200_000 }
const childModelUsage = { inputTokens: 50, outputTokens: 17, cacheReadInputTokens: 40, cacheCreationInputTokens: 5, contextWindow: 100_000 }
const multiModelUsage = { [mainModel]: mainModelUsage, [childModel]: childModelUsage }
const lastMainUsage = { input_tokens: 150, output_tokens: 40, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 }
const latestMainRequest = assistant('message-2', lastMainUsage)
const childRequest = {
  ...assistant('child-message', { input_tokens: 50, output_tokens: 17, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 }, [], childModel),
  parent_tool_use_id: 'agent-1',
}
const projectedTurnUsage = { inputTokens: 300, outputTokens: 171, cacheReadTokens: 100, cacheWriteTokens: 15, totalTokens: 586 }

for (const [name, aggregate, modelUsage] of [
  ['trusted result totals', { usage: totalUsage }, multiModelUsage],
  ['trusted result totals with partial model details', { usage: totalUsage }, { [mainModel]: mainModelUsage, [childModel]: { contextWindow: 100_000 } }],
  ['missing result cache fields', { usage: { input_tokens: 300, output_tokens: 171 } }, multiModelUsage],
  ['zero result cache placeholders', { usage: { ...totalUsage, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, total_tokens: 471, context_tokens: 471 } }, multiModelUsage],
  ['model details only', {}, multiModelUsage],
  ['legacy single-model result', { usage: totalUsage }, undefined],
] as const) test(`Claude projects full-turn usage from ${name} and keeps the latest main context`, async () => {
  const replay = replayDriver([[
    assistant('message-1', firstUsage), latestMainRequest, childRequest,
    { type: 'result', ...aggregate, ...(modelUsage === undefined ? {} : { modelUsage }) },
  ]])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry, false)
    assert.deepEqual({ usages: result.usages, cacheHitRate: result.lastSample?.cacheHitRate, contextTokens: result.lastSample?.contextTokens }, {
      usages: [projectedTurnUsage], cacheHitRate: 24.0964, contextTokens: 175,
    })
    if (modelUsage !== undefined) assert.equal(result.lastSample?.contextWindow, 200_000)
  } finally { await registry.dispose() }
})

function multiModelToolTranscript(): RecordValue[] {
  return [
    assistant('message-1', firstUsage, ['read-1']), toolResult('read-1'), latestMainRequest, childRequest,
    { type: 'result', usage: totalUsage, modelUsage: multiModelUsage },
  ]
}

test('Claude deducts settled tool-step buckets from the entire multi-model result', async () => {
  const replay = replayDriver([multiModelToolTranscript()])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.deepEqual(result.usages, [
      { inputTokens: 100, outputTokens: 114, cacheReadTokens: 40, cacheWriteTokens: 5, totalTokens: 259 },
      { inputTokens: 200, outputTokens: 57, cacheReadTokens: 60, cacheWriteTokens: 10, totalTokens: 327 },
    ])
    assert.equal(result.lastSample?.cacheHitRate, 22.2222)
    assert.equal(result.lastSample?.contextTokens, 175)
    assert.equal(replay.spawns(), 1)
  } finally { await registry.dispose() }
})

test('Claude tool-step accounting does not add an earlier request to the cumulative result twice', async () => {
  const replay = replayDriver([transcript()])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.equal(result.steps, 2)
    assert.equal(replay.spawns(), 1, 'Both steps resume the same provider invocation')
    assert.deepEqual(result.usages.map(usage => usage.outputTokens), [114, 57])
    assert.deepEqual(result.usages.map(usage => usage.inputTokens), [100, 200])
    assert.deepEqual(result.usages.map(usage => usage.cacheReadTokens), [40, 60])
    assert.deepEqual(result.usages.map(usage => usage.cacheWriteTokens), [5, 10])
    assert.equal(result.usages.reduce((sum, usage) => sum + usage.outputTokens, 0), 171)
    assert.equal(result.usages.reduce((sum, usage) => sum + usage.totalTokens, 0), 586)
  } finally { await registry.dispose() }
})

test('Claude preserves complete aggregate usage when DSH does not split tool steps', async () => {
  const replay = replayDriver([transcript()])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry, false)
    assert.equal(result.steps, 1)
    assert.deepEqual(result.usages.map(usage => usage.outputTokens), [171])
    assert.equal(result.usages[0].inputTokens, 300)
  } finally { await registry.dispose() }
})

test('Claude parallel tool results and duplicate assistant snapshots settle each usage only once', async () => {
  const replay = replayDriver([transcript({ parallel: true, duplicate: true })])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.equal(result.steps, 2)
    assert.deepEqual(result.usages.map(usage => usage.outputTokens), [114, 57])
    assert.deepEqual(result.usages.map(usage => usage.inputTokens), [100, 200])
    assert.deepEqual(result.usages.map(usage => usage.totalTokens), [259, 327])
    assert.equal(replay.spawns(), 1)
  } finally { await registry.dispose() }
})

const kiroModel = 'kiro/claude-opus-5.5'
const noCacheUsage = (input: number, output = 0) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
})
const messageStart = (id: string, usage: object): RecordValue => ({
  type: 'stream_event', event: { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: kiroModel, content: [], usage } },
})
const messageDelta = (usage: object, stopReason = 'tool_use'): RecordValue => ({
  type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage },
})

test('Claude interleaved tools keep the final request billable after a higher start estimate was settled', async () => {
  // Protocol order from session-47cb219b-92b6-44a0-bee9-1eb3e835a45b (Magpie/Kiro).
  const replay = replayDriver([[
    messageStart('msg-1', noCacheUsage(77_924)),
    assistant('msg-1', noCacheUsage(77_924), ['read-1'], kiroModel), toolResult('read-1'),
    assistant('msg-1', noCacheUsage(77_924), ['read-2'], kiroModel),
    messageDelta({ input_tokens: 54_655, output_tokens: 263 }), toolResult('read-2'),
    messageStart('msg-2', noCacheUsage(86_507)),
    messageDelta({ input_tokens: 55_411, output_tokens: 469 }, 'end_turn'),
    { type: 'assistant', message: { id: 'msg-2', model: kiroModel, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Finished' }] } },
    { type: 'result', usage: noCacheUsage(110_066, 732), modelUsage: { [kiroModel]: { contextWindow: 1_000_000 } } },
  ]])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.equal(result.steps, 3)
    assert.deepEqual(result.settlements.map(({ step, usage }) => ({ step, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })), [
      { step: 1, inputTokens: 77_924, outputTokens: 0 },
      { step: 2, inputTokens: 0, outputTokens: 263 },
      { step: 3, inputTokens: 55_411, outputTokens: 469 },
    ])
    assert.equal(result.lastSample?.contextTokens, 55_411)
    assert.equal(result.lastSample?.contextWindow, 1_000_000)
    assert.equal(replay.spawns(), 1)
  } finally { await registry.dispose() }
})

test('Claude interleaved tools settle only the positive input revision for the same message', async () => {
  const replay = replayDriver([[
    messageStart('msg-1', noCacheUsage(27_298)),
    assistant('msg-1', noCacheUsage(27_298), ['read-1'], kiroModel), toolResult('read-1'),
    assistant('msg-1', noCacheUsage(27_298), ['read-2'], kiroModel),
    messageDelta({ input_tokens: 48_762, output_tokens: 32 }), toolResult('read-2'),
    { type: 'result', usage: noCacheUsage(48_762, 32) },
  ]])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.deepEqual(result.usages.map(usage => [usage.inputTokens, usage.outputTokens]), [[27_298, 0], [21_464, 32], [0, 0]])
    assert.equal(result.usages.reduce((sum, usage) => sum + usage.inputTokens, 0), 48_762)
    assert.equal(result.lastSample?.contextTokens, 48_762)
  } finally { await registry.dispose() }
})

test('Claude output-only Anthropic deltas retain input and cache context for the final split step', async () => {
  const replay = replayDriver([[
    assistant('msg-1', firstUsage, ['read-1']), toolResult('read-1'),
    messageStart('msg-2', { ...lastUsage, output_tokens: 0 }),
    messageDelta({ output_tokens: 57 }, 'end_turn'),
    { type: 'assistant', message: { id: 'msg-2', model: kiroModel, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Finished' }] } },
    { type: 'result', usage: totalUsage, modelUsage: { [kiroModel]: { contextWindow: 1_000_000 } } },
  ]])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.deepEqual(result.usages.map(usage => [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]), [[100, 114, 40, 5], [200, 57, 60, 10]])
    assert.equal(result.lastSample?.contextTokens, 270)
    assert.equal(result.lastSample?.contextWindow, 1_000_000)
  } finally { await registry.dispose() }
})

for (const boundary of ['tool_use', 'end_turn', 'end_turn-after-split'] as const) {
  test(`Claude output-only delta retains every usage bucket without aggregate result usage at ${boundary}`, async () => {
    const startUsage = { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 5, output_tokens: 0 }
    const prefix = boundary === 'end_turn-after-split'
      ? [assistant('previous-msg', noCacheUsage(30, 1), ['previous-tool'], kiroModel), toolResult('previous-tool')] : []
    const replay = replayDriver([[
      ...prefix,
      messageStart('output-only-msg', startUsage),
      ...(boundary === 'tool_use' ? [assistant('output-only-msg', startUsage, ['read-output-only'], kiroModel)] : []),
      messageDelta({ output_tokens: 20 }, boundary === 'tool_use' ? 'tool_use' : 'end_turn'),
      ...(boundary === 'tool_use' ? [toolResult('read-output-only')] : []),
      { type: 'result', subtype: 'success' },
    ]])
    const registry = new CodingNsCliAdapterRegistry([replay.driver])
    try {
      const result = await settle(registry)
      const targetIndex = boundary === 'end_turn-after-split' ? 1 : 0
      assert.equal(result.steps, boundary === 'end_turn' ? 1 : 2)
      assert.equal(result.usages.length, targetIndex + 1, 'a usage-less result must not duplicate a settled request')
      assert.deepEqual(result.usages[targetIndex], {
        inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 5, outputTokens: 20, totalTokens: 165,
      })
      assert.equal(result.lastSample?.cacheHitRate, 27.5862)
      assert.equal(result.lastSample?.contextTokens, 145)
      assert.equal(replay.spawns(), 1)
    } finally { await registry.dispose() }
  })
}

test('Claude parallel batch waits for every tool before settling a revised usage snapshot once', async () => {
  const replay = replayDriver([[
    messageStart('msg-1', noCacheUsage(100)),
    assistant('msg-1', noCacheUsage(100), ['read-1', 'read-2'], kiroModel),
    toolResult('read-1'), messageDelta({ input_tokens: 150, output_tokens: 32 }), toolResult('read-2'),
    assistant('msg-2', noCacheUsage(200, 10), [], kiroModel),
    { type: 'result', usage: noCacheUsage(350, 42) },
  ]])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.equal(result.steps, 2)
    assert.deepEqual(result.usages.map(usage => [usage.inputTokens, usage.outputTokens]), [[150, 32], [200, 10]])
    assert.equal(replay.spawns(), 1)
  } finally { await registry.dispose() }
})

test('Claude retains request accounting when the terminal result omits usage', async () => {
  const replay = replayDriver([transcript({ aggregate: false })])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.deepEqual(result.usages.map(usage => usage.outputTokens), [114, 57])
  } finally { await registry.dispose() }
})

test('Claude aggregate-only accounting is preserved across an otherwise empty tool step', async () => {
  const replay = replayDriver([transcript({ perRequest: false })])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.equal(result.steps, 2)
    assert.deepEqual(result.usages.map(usage => usage.outputTokens), [171])
    assert.equal(result.usages[0].inputTokens, 300)
  } finally { await registry.dispose() }
})

test('Claude deducts only the output-only snapshot actually settled in a preceding step', async () => {
  const rows = transcript()
  rows.splice(2, 0, { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 114 } } })
  const replay = replayDriver([rows])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.deepEqual(result.usages.map(usage => usage.outputTokens), [114, 57])
    assert.equal(result.usages.reduce((sum, usage) => sum + usage.inputTokens, 0), 300)
    assert.equal(result.usages.reduce((sum, usage) => sum + (usage.cacheReadTokens ?? 0), 0), 100)
    assert.equal(result.usages.reduce((sum, usage) => sum + (usage.cacheWriteTokens ?? 0), 0), 15)
  } finally { await registry.dispose() }
})

test('Claude emits a zero remainder when the aggregate contains only an already-settled request', async () => {
  const replay = replayDriver([[assistant('message-1', firstUsage, ['read-1']), toolResult('read-1'), { type: 'result', usage: firstUsage }]])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    assert.deepEqual(result.usages.map(usage => usage.outputTokens), [114, 0])
    assert.equal(result.usages[1].inputTokens, 0)
    assert.equal(result.usages[1].cacheReadTokens, 0)
    assert.equal(result.usages[1].cacheWriteTokens, 0)
    assert.equal(result.usages[1].cacheHitRate, undefined)
  } finally { await registry.dispose() }
})

test('Claude does not subtract one user turn\'s accounting from the next turn or an error result', async () => {
  const replay = replayDriver([transcript(), transcript({ error: true })])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const first = await settle(registry)
    const next = await settle(registry)
    assert.deepEqual(first.usages.map(usage => usage.outputTokens), [114, 57])
    assert.deepEqual(next.usages.map(usage => usage.outputTokens), [114, 57])
    assert.equal(replay.spawns(), 2)
    assert.equal(typeof next.finish?.reason, 'object')
    assert.match(JSON.stringify(next.finish), /Request failed/)
  } finally { await registry.dispose() }
})

// Load pinned DSH libraries into memory; no server, profile, or provider is started.
const runtime = process.env.CODINGNS_STAGE0_RUNTIME_DIR
  ?? join(homedir(), '.local/share/codingns/deepseek-harness/0.2.1-alpha.3/node_modules/@deepseek-ai')
test('real DSH billing projection records the Claude multi-model turn aggregate exactly once', { skip: !existsSync(join(runtime, 'dsh-token-meter/lib/index.js')) }, async () => {
  const [{ Context }, { SessionProjectionRegistry }, { Session }, { TokenMeter }] = await Promise.all([
    'cordis/lib/index.js', 'dsh-session-projection/lib/index.js', 'dsh-session/lib/index.js', 'dsh-token-meter/lib/index.js',
  ].map(path => import(pathToFileURL(join(runtime, path)).href)))
  const ctx = new Context(), projections = new SessionProjectionRegistry(ctx)
  new TokenMeter(ctx)
  const replay = replayDriver([multiModelToolTranscript()])
  const registry = new CodingNsCliAdapterRegistry([replay.driver])
  try {
    const result = await settle(registry)
    const session = new Session('claude-accounting-fixture')
    session.append('turn/start', { turn: 1 })
    const bridge = createCodingNsNativeSessionBridge({ get: (key: string) => key === 'sessions' ? { get: () => session, list: () => [session] } : undefined } as never)
    for (const { step, usage } of result.settlements) {
      session.append('step/start', { turn: 1, step })
      assert.equal(bridge.appendUsageSample?.(session.id, usage as never), true)
      session.append('assistant/message', { turn: 1, step, message: { role: 'assistant', content: [] }, stream: [], usage }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step })
    }
    const expected = { uncachedInputTokens: 300, outputTokens: 171, cacheReadTokens: 100, cacheWriteTokens: 15 }
    assert.deepEqual(projections.snapshot(session).values.tokenUsage, expected)
    const checkpoint = JSON.parse(JSON.stringify(projections.checkpoint(session)))
    assert.deepEqual(projections.viewCheckpoint(checkpoint).tokenUsage, expected)
    assert.deepEqual(projections.restore({}, session.snapshotEvents(), 0, session.header, 0).snapshot.values.tokenUsage, expected)
  } finally { await registry.dispose() }
})
