import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { formatForkHistoryPrompt, isFullSessionFork } from '../data/build/dist/host/cli-adapters/fork-history.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../data/build/dist/host/cli-adapters/session-store.js'
import { PiAgentDriver } from '../data/build/dist/host/cli-adapters/pi-driver.js'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { ClaudeCodeDriver } from '../data/build/dist/host/cli-adapters/claude-driver.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'

function createFakeProcess(onStdinLine: (line: string, stdout: PassThrough, child: EventEmitter) => void) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    killed: boolean
    kill: () => boolean
  }
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.kill = () => {
    if (!child.killed) {
      child.killed = true
      child.stdout.end()
      child.stderr.end()
      child.emit('exit', 0, null)
    }
    return true
  }
  let buffer = ''
  child.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim() !== '') onStdinLine(line, child.stdout, child)
    }
  })
  return child
}

test('formatForkHistoryPrompt formats user, assistant, and tool history while skipping system, notices, and thinking', () => {
  const formatted = formatForkHistoryPrompt([
    { role: 'system', content: 'DSH internal system prompt' },
    { role: 'user', source: { kind: 'plugin', form: 'notice' }, content: 'internal notice' },
    {
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'Change strata-qwen4.json to use --ple-io direct' },
        { type: 'file', attachment: { name: 'strata-qwen4.json' } },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private chain of thought that should be omitted' },
        { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: { path: '/mnt/secache/strata-qwen4.json' } },
        { type: 'text', text: 'I verified the config and can switch it to --ple-io direct.' },
      ],
    },
    { role: 'tool', toolCallId: 'call-1', content: '{"ple_io":"ram"}' },
  ], 'Can you see what we discussed?')

  assert.notEqual(formatted, undefined)
  assert.match(formatted!, /<forked_session_history>/)
  assert.match(formatted!, /Change strata-qwen4\.json to use --ple-io direct/)
  assert.match(formatted!, /\[File attachment: strata-qwen4\.json\]/)
  assert.match(formatted!, /\[Tool call: read_file\(.*"\/mnt\/secache\/strata-qwen4\.json".*\)\]/)
  assert.match(formatted!, /I verified the config and can switch it to --ple-io direct\./)
  assert.match(formatted!, /\[Tool Result \(call-1\)\]/)
  assert.match(formatted!, /<current_user_message>\nCan you see what we discussed\?\n<\/current_user_message>/)
  assert.doesNotMatch(formatted!, /DSH internal system prompt/)
  assert.doesNotMatch(formatted!, /internal notice/)
  assert.doesNotMatch(formatted!, /private chain of thought/)
})

test('formatForkHistoryPrompt returns undefined when there are no meaningful prior messages', () => {
  assert.equal(formatForkHistoryPrompt([], 'Hello'), undefined)
  assert.equal(formatForkHistoryPrompt([
    { role: 'system', content: 'sys' },
    { role: 'user', source: { form: 'notice' }, content: 'step continuation' },
    { role: 'user', source: { kind: 'agent-instructions', form: 'instructions' }, content: '<system-reminder>AGENTS.md</system-reminder>' },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: '<system-reminder>cwd</system-reminder>' },
    { role: 'user', source: { kind: 'skill-catalog', form: 'catalog' }, content: '<system-reminder>skills</system-reminder>' },
    { role: 'user', source: { kind: 'time-context', form: 'snapshot' }, content: '<system-reminder>time</system-reminder>' },
    { role: 'user', source: { kind: 'skill-invocation', form: 'instructions' }, content: '<skill_content>demo</skill_content>' },
  ], 'Hello'), undefined)
})

test('formatForkHistoryPrompt omits DSH context injections while retaining human, reference, and team relay messages', () => {
  const formatted = formatForkHistoryPrompt([
    { role: 'user', source: { kind: 'agent-instructions', form: 'instructions' }, content: 'INJECTED_AGENTS_MD' },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: 'INJECTED_RUNTIME_CONTEXT' },
    { role: 'user', source: { kind: 'skill-catalog', form: 'catalog' }, content: 'INJECTED_SKILL_CATALOG' },
    { role: 'user', source: { kind: 'time-context', form: 'snapshot' }, content: 'INJECTED_TIME_CONTEXT' },
    { role: 'user', source: { kind: 'user' }, content: 'REAL_HUMAN_QUESTION' },
    { role: 'user', source: { kind: 'session-reference', form: 'recall' }, content: 'REFERENCED_SNIPPET' },
    { role: 'user', source: { kind: 'agent-message', form: 'relay' }, content: 'TEAM_PEER_RELAY' },
    { role: 'assistant', content: 'ASSISTANT_ANSWER' },
  ], 'Follow up')

  assert.notEqual(formatted, undefined)
  assert.match(formatted!, /REAL_HUMAN_QUESTION/)
  assert.match(formatted!, /\[Referenced Context\]\nREFERENCED_SNIPPET/)
  assert.match(formatted!, /TEAM_PEER_RELAY/)
  assert.match(formatted!, /ASSISTANT_ANSWER/)
  assert.doesNotMatch(formatted!, /INJECTED_AGENTS_MD/)
  assert.doesNotMatch(formatted!, /INJECTED_RUNTIME_CONTEXT/)
  assert.doesNotMatch(formatted!, /INJECTED_SKILL_CATALOG/)
  assert.doesNotMatch(formatted!, /INJECTED_TIME_CONTEXT/)
})

test('formatForkHistoryPrompt enforces character budget while keeping opening goal and latest turns', () => {
  const messages = [
    { role: 'user' as const, content: 'OPENING_GOAL: Configure Qwen4 memory budget' },
    ...Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `MIDDLE_TURN_${i}: ${'x'.repeat(300)}`,
    })),
    { role: 'assistant' as const, content: 'LATEST_PROPOSAL: Use --ple-io direct + --conversation-cache-mib 10240' },
  ]
  const formatted = formatForkHistoryPrompt(messages, 'Proceed', { maxChars: 1200 })
  assert.notEqual(formatted, undefined)
  assert.match(formatted!, /OPENING_GOAL: Configure Qwen4 memory budget/)
  assert.match(formatted!, /earlier message\(s\) omitted due to length/)
  assert.match(formatted!, /LATEST_PROPOSAL: Use --ple-io direct/)
  assert.match(formatted!, /<current_user_message>\nProceed\n<\/current_user_message>/)
})

test('isFullSessionFork distinguishes full-tip forks from partial atSeq forks', () => {
  const session = {
    snapshotEvents: () => [
      { type: 'user/message', seq: 1 },
      { type: 'assistant/message', seq: 2 },
      { type: 'user/message', seq: 3 },
      { type: 'assistant/message', seq: 4 },
      { type: 'session/title', seq: 5 },
    ],
  }
  assert.equal(isFullSessionFork(session, undefined), true)
  assert.equal(isFullSessionFork(session, 4), true)
  assert.equal(isFullSessionFork(session, 5), true)
  assert.equal(isFullSessionFork(session, 2), false)
  assert.equal(isFullSessionFork(undefined, 2), false)
})

test('universal fork handoff injects prior history on turn 1 for unbound external agents and skips turn 2', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  let streamListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const receivedPrompts: { prompt: string; providerSessionId?: string }[] = []

  const parent = { id: 'parent-agy', header: { id: 'parent-agy', cwd: '/workspace', isSeeded: false }, snapshotEvents: () => [] }
  const child = { id: 'child-agy', header: { id: 'child-agy', cwd: '/workspace', isSeeded: true, parentSession: 'parent-agy' }, snapshotEvents: () => [] }
  const controller = { async fork(_request: { readonly sessionId: string }) { return { sessionId: 'child-agy' } } }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller,
    get(sessionId: string) { return sessionId === 'parent-agy' ? parent : sessionId === 'child-agy' ? child : undefined },
    list() { return [parent, child] },
    async listRemote() { return [parent, child] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }
  sessionStore.upsert('parent-agy', { adapterId: 'antigravity', providerSessionId: 'agy-parent-conv' })

  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'antigravity', name: 'Antigravity' },
    async detect() { return { installed: true, version: '1.0.0', command: 'agy' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      receivedPrompts.push({
        prompt: input.prompt,
        ...(input.providerSessionId === undefined ? {} : { providerSessionId: input.providerSessionId }),
      })
      yield { type: 'session-binding', providerSessionId: 'agy-child-conv' }
      yield { type: 'text-delta', text: 'I can see the prior discussion.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore })

  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      streamListener = next
      return () => { streamListener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, nativeSessions: nativeSessions as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    await controller.fork({ sessionId: 'parent-agy' })
    // Turn 1 on forked child (no native provider fork for Antigravity)
    for await (const _chunk of streamListener!({
      sessionId: 'child-agy',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: 'Use --ple-io direct with token @[API%20Key](codingns-credential:REQ-1)' },
        { role: 'assistant', source: { kind: 'model', plugin: 'codingns4dsh', provider: 'antigravity' }, content: 'Ready to update /mnt/secache/strata-qwen4.json.' },
        { role: 'user', source: { kind: 'user' }, content: 'Do you see what we discussed?' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    // Turn 2 on forked child (providerSessionId is now bound)
    for await (const _chunk of streamListener!({
      sessionId: 'child-agy',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: 'Use --ple-io direct' },
        { role: 'assistant', content: 'Ready to update /mnt/secache/strata-qwen4.json.' },
        { role: 'user', source: { kind: 'user' }, content: 'Do you see what we discussed?' },
        { role: 'assistant', content: 'I can see the prior discussion.' },
        { role: 'user', source: { kind: 'user' }, content: 'Great, apply the change now.' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    assert.equal(receivedPrompts.length, 2)
    assert.equal(receivedPrompts[0]?.providerSessionId, undefined)
    assert.match(receivedPrompts[0]!.prompt, /<forked_session_history>/)
    assert.match(receivedPrompts[0]!.prompt, /Ready to update \/mnt\/secache\/strata-qwen4\.json\./)
    assert.doesNotMatch(receivedPrompts[0]!.prompt, /codingns-credential:REQ-1/)
    assert.match(receivedPrompts[0]!.prompt, /<current_user_message>\nDo you see what we discussed\?\n<\/current_user_message>/)

    assert.equal(receivedPrompts[1]?.providerSessionId, 'agy-child-conv')
    assert.equal(receivedPrompts[1]?.prompt, 'Great, apply the change now.')
  } finally {
    await features.disable('cliAdapters')
  }
})

test('already-forked isSeeded session without parentSessionId still gets handoff, while subagents never do', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  let streamListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const received = new Map<string, string>()

  const seededChild = { id: 'legacy-seeded-child', header: { id: 'legacy-seeded-child', isSeeded: true }, snapshotEvents: () => [] }
  const subagentChild = { id: 'subagent-child', header: { id: 'subagent-child', isSeeded: false, origin: 'subagent', parentSession: 'parent-1' }, snapshotEvents: () => [] }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller: undefined,
    get(sessionId: string) {
      if (sessionId === 'legacy-seeded-child') return seededChild
      if (sessionId === 'subagent-child') return subagentChild
      return undefined
    },
    list() { return [seededChild, subagentChild] },
    async listRemote() { return [seededChild, subagentChild] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }
  sessionStore.upsert('legacy-seeded-child', { adapterId: 'gemini' })
  sessionStore.upsert('subagent-child', { adapterId: 'gemini', origin: 'subagent', parentSessionId: 'parent-1' })

  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'gemini', name: 'Gemini CLI' },
    async detect() { return { installed: true, version: '1.0.0', command: 'gemini' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      received.set(input.sessionId, input.prompt)
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore })

  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      streamListener = next
      return () => { streamListener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, nativeSessions: nativeSessions as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    for await (const _chunk of streamListener!({
      sessionId: 'legacy-seeded-child',
      messages: [
        { role: 'user', content: 'Previous user turn' },
        { role: 'assistant', content: 'Previous assistant turn' },
        { role: 'user', content: 'Follow up' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    for await (const _chunk of streamListener!({
      sessionId: 'subagent-child',
      messages: [
        { role: 'assistant', content: 'Parent context' },
        { role: 'user', content: 'Run subagent task' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    assert.match(received.get('legacy-seeded-child')!, /<forked_session_history>/)
    assert.match(received.get('legacy-seeded-child')!, /Previous assistant turn/)
    assert.equal(received.get('subagent-child'), 'Run subagent task')
  } finally {
    await features.disable('cliAdapters')
  }
})

test('installForkAdapterBinding eagerly forks provider session on full fork and skips tip-only fork on partial atSeq fork', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  let streamListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const forkCalls: unknown[] = []
  const turnInputs: { sessionId: string; prompt: string; providerSessionId?: string; rawStoreRef?: string }[] = []

  const parent = {
    id: 'pi-parent',
    header: { id: 'pi-parent', cwd: '/workspace', isSeeded: false },
    snapshotEvents: () => [
      { type: 'user/message', seq: 1 },
      { type: 'assistant/message', seq: 2 },
      { type: 'user/message', seq: 3 },
      { type: 'assistant/message', seq: 4 },
    ],
  }
  let forkSeq = 0
  const controller = {
    async fork(request: { readonly sessionId: string; readonly atSeq?: number }) {
      forkSeq += 1
      return { sessionId: request.atSeq === undefined ? `pi-full-child-${forkSeq}` : `pi-partial-child-${forkSeq}` }
    },
  }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller,
    get(sessionId: string) { return sessionId === 'pi-parent' ? parent : undefined },
    list() { return [parent] },
    async listRemote() { return [parent] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }
  sessionStore.upsert('pi-parent', {
    adapterId: 'pi',
    modelId: 'magpie/gemini-4-neon',
    effortId: 'high',
    providerSessionId: 'pi-prov-parent',
    rawStoreRef: '/tmp/pi-parent.jsonl',
    status: 'idle',
  })

  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'pi', name: 'Pi Agent' },
    async detect() { return { installed: true, version: '1.0.0', command: 'pi' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async forkProviderSession(input) {
      forkCalls.push(input)
      return { providerSessionId: 'pi-prov-child', rawStoreRef: '/tmp/pi-child.jsonl' }
    },
    async *executeTurn(input) {
      turnInputs.push({
        sessionId: input.sessionId,
        prompt: input.prompt,
        ...(input.providerSessionId === undefined ? {} : { providerSessionId: input.providerSessionId }),
        ...(input.rawStoreRef === undefined ? {} : { rawStoreRef: input.rawStoreRef }),
      })
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore })

  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      streamListener = next
      return () => { streamListener = undefined }
    },
  }
  // The native bridge and scoped Cordis injection expose two proxies of one service.
  const originalFork = controller.fork
  const dshContext = {
    get: () => undefined,
    inject(keys: string[], apply: (ctx: unknown) => undefined | (() => void)) {
      const release = keys.includes('sessionController') ? apply({ get: () => new Proxy(controller, {}) }) : undefined
      return { dispose: () => release?.() }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, nativeSessions: nativeSessions as never, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    // 1. Full fork: eagerly forks native provider session and does NOT prepend history text on turn 1
    const full = await controller.fork({ sessionId: 'pi-parent' })
    assert.equal(forkCalls.length, 1)
    assert.equal(sessionStore.get(full.sessionId)?.providerSessionId, 'pi-prov-child')
    assert.equal(sessionStore.get(full.sessionId)?.rawStoreRef, '/tmp/pi-child.jsonl')

    for await (const _chunk of streamListener!({
      sessionId: full.sessionId,
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
        { role: 'user', content: 'Next question' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    // 2. Partial atSeq fork (seq 2 < seq 4): skips tip-only native fork and hands off truncated prefix
    const partial = await controller.fork({ sessionId: 'pi-parent', atSeq: 2 })
    assert.equal(forkCalls.length, 1)
    assert.equal(sessionStore.get(partial.sessionId)?.providerSessionId, undefined)

    for await (const _chunk of streamListener!({
      sessionId: partial.sessionId,
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'assistant', content: 'Reply 1' },
        { role: 'user', content: 'Branch from turn 1' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    assert.equal(turnInputs.length, 2)
    assert.equal(turnInputs[0]?.providerSessionId, 'pi-prov-child')
    assert.equal(turnInputs[0]?.rawStoreRef, '/tmp/pi-child.jsonl')
    assert.equal(turnInputs[0]?.prompt, 'Next question')

    assert.equal(turnInputs[1]?.providerSessionId, undefined)
    assert.match(turnInputs[1]!.prompt, /<forked_session_history>/)
    assert.match(turnInputs[1]!.prompt, /Reply 1/)
    assert.match(turnInputs[1]!.prompt, /<current_user_message>\nBranch from turn 1\n<\/current_user_message>/)

    // A second intentional full fork must still reach the provider once.
    const another = await controller.fork({ sessionId: 'pi-parent' })
    assert.notEqual(another.sessionId, full.sessionId)
    assert.equal(forkCalls.length, 2)
  } finally {
    await features.disable('cliAdapters')
    assert.equal(controller.fork, originalFork)
  }
})

test('PiAgentDriver emits rawStoreRef from get_state and forks natively via --fork', async () => {
  const spawnCalls: { command: string; args: readonly string[] }[] = []
  const driver = new PiAgentDriver({
    binaries: ['pi'],
    spawnSync: (() => ({ status: 0, stdout: 'pi 1.0.0\n', stderr: '' })) as never,
    spawn: ((command: string, args: readonly string[]) => {
      spawnCalls.push({ command, args: [...args] })
      const isFork = args.includes('--fork')
      return createFakeProcess((line, stdout) => {
        const message = JSON.parse(line) as { id?: string; type?: string }
        if (message.type === 'get_state') {
          stdout.write(`${JSON.stringify({
            type: 'response',
            id: message.id,
            command: 'get_state',
            success: true,
            data: isFork
              ? { sessionId: 'pi-forked-id', sessionFile: '/tmp/pi-forked.jsonl' }
              : { sessionId: 'pi-orig-id', sessionFile: '/tmp/pi-orig.jsonl' },
          })}\n`)
          return
        }
        if (message.type === 'prompt') {
          stdout.write(`${JSON.stringify({ type: 'response', id: message.id, command: 'prompt', success: true })}\n`)
          stdout.write(`${JSON.stringify({ type: 'agent_settled' })}\n`)
          return
        }
        if (message.type === 'get_session_stats') {
          stdout.write(`${JSON.stringify({ type: 'response', id: message.id, command: 'get_session_stats', success: true, data: {} })}\n`)
        }
      })
    }) as never,
  })

  try {
    const bindings: { providerSessionId: string; rawStoreRef?: string }[] = []
    for await (const event of driver.executeTurn({ sessionId: 'dsh-pi-1', messages: [], prompt: 'hello', cwd: '/workspace' })) {
      if (event.type === 'session-binding') {
        bindings.push({
          providerSessionId: event.providerSessionId,
          ...(event.rawStoreRef === undefined ? {} : { rawStoreRef: event.rawStoreRef }),
        })
      }
    }
    assert.deepEqual(bindings, [{ providerSessionId: 'pi-orig-id', rawStoreRef: '/tmp/pi-orig.jsonl' }])

    const forked = await driver.forkProviderSession({
      sourceSessionId: 'dsh-pi-1',
      targetSessionId: 'dsh-pi-2',
      providerSessionId: 'pi-orig-id',
      rawStoreRef: '/tmp/pi-orig.jsonl',
      cwd: '/workspace',
    })
    assert.deepEqual(forked, { providerSessionId: 'pi-forked-id', rawStoreRef: '/tmp/pi-forked.jsonl' })
    const forkCall = spawnCalls.find((call) => call.args.includes('--fork'))
    assert.notEqual(forkCall, undefined)
    assert.deepEqual(forkCall!.args, ['--mode', 'rpc', '--fork', '/tmp/pi-orig.jsonl'])
  } finally {
    driver.dispose()
  }
})

test('CodexAppServerDriver forks natively via thread/fork RPC', async () => {
  const requests: { method: string; params: Record<string, unknown> }[] = []
  const driver = new CodexAppServerDriver({
    binaries: ['codex'],
    spawnSync: (() => ({ status: 0, stdout: 'codex-cli 0.120.0\n', stderr: '' })) as never,
    spawn: (() => createFakeProcess((line, stdout) => {
      const message = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> }
      if (message.method) requests.push({ method: message.method, params: message.params ?? {} })
      if (message.method === 'initialize') {
        stdout.write(`${JSON.stringify({ id: message.id, result: { userAgent: 'codex' } })}\n`)
      } else if (message.method === 'thread/fork') {
        stdout.write(`${JSON.stringify({ id: message.id, result: { thread: { id: 'thread-forked-99' }, model: 'gpt-6.1-sol' } })}\n`)
      }
    })) as never,
  })

  try {
    const forked = await driver.forkProviderSession({
      sourceSessionId: 'dsh-codex-1',
      targetSessionId: 'dsh-codex-2',
      providerSessionId: 'thread-parent-1',
      cwd: '/workspace',
      modelId: 'gpt-6.1-sol',
      serviceTierId: 'priority',
    })
    assert.deepEqual(forked, { providerSessionId: 'thread-forked-99' })
    const forkReq = requests.find((req) => req.method === 'thread/fork')
    assert.deepEqual(forkReq?.params, {
      threadId: 'thread-parent-1',
      cwd: '/workspace',
      excludeTurns: true,
      model: 'gpt-6.1-sol',
      serviceTier: 'priority',
    })
  } finally {
    driver.dispose()
  }
})

test('ClaudeCodeDriver passes --fork-session only when forkSession is true alongside providerSessionId', async () => {
  const spawnArgs: (readonly string[])[] = []
  const driver = new ClaudeCodeDriver({
    // Use native argv. Windows wrapper commands pass one quoted command line to cmd.exe.
    binaries: ['fake-claude.exe'],
    spawnSync: (() => ({ status: 0, stdout: '2.1.0 (Claude Code)\n', stderr: '' })) as never,
    spawn: ((_command: string, args: readonly string[]) => {
      spawnArgs.push([...args])
      return createFakeProcess((line, stdout, child) => {
        const message = JSON.parse(line) as { type?: string }
        if (message.type === 'user') {
          stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-new', result: 'ok' })}\n`)
          stdout.end()
          child.emit('exit', 0, null)
        }
      })
    }) as never,
  })

  for await (const _e of driver.executeTurn({ sessionId: 'c1', messages: [], prompt: 'hi', providerSessionId: 'claude-parent', forkSession: true })) { /* consume */ }
  for await (const _e of driver.executeTurn({ sessionId: 'c2', messages: [], prompt: 'hi', providerSessionId: 'claude-parent' })) { /* consume */ }

  assert.equal(spawnArgs[0]?.includes('--resume'), true)
  assert.equal(spawnArgs[0]?.includes('--fork-session'), true)
  assert.equal(spawnArgs[1]?.includes('--resume'), true)
  assert.equal(spawnArgs[1]?.includes('--fork-session'), false)
})

test('failed native provider fork does not break DSH fork and falls back to inherited-history handoff', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  let streamListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const receivedPrompts: string[] = []

  const parent = { id: 'codex-parent', header: { id: 'codex-parent', cwd: '/workspace', isSeeded: false }, snapshotEvents: () => [] }
  const controller = { async fork(_request: { readonly sessionId: string }) { return { sessionId: 'codex-fallback-child' } } }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller,
    get(sessionId: string) { return sessionId === 'codex-parent' ? parent : undefined },
    list() { return [parent] },
    async listRemote() { return [parent] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }
  sessionStore.upsert('codex-parent', {
    adapterId: 'codex',
    providerSessionId: 'thread-parent',
    status: 'idle',
  })

  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async forkProviderSession() { throw new Error('thread/fork unsupported') },
    async *executeTurn(input) {
      receivedPrompts.push(input.prompt)
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore })

  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      streamListener = next
      return () => { streamListener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, nativeSessions: nativeSessions as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    const result = await controller.fork({ sessionId: 'codex-parent' })
    assert.deepEqual(result, { sessionId: 'codex-fallback-child' })
    assert.equal(sessionStore.get('codex-fallback-child')?.adapterId, 'codex')
    assert.equal(sessionStore.get('codex-fallback-child')?.providerSessionId, undefined)

    for await (const _chunk of streamListener!({
      sessionId: 'codex-fallback-child',
      messages: [
        { role: 'user', content: 'Inspect memory usage' },
        { role: 'assistant', content: 'Memory usage is 97%.' },
        { role: 'user', content: 'What was the memory usage?' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    assert.equal(receivedPrompts.length, 1)
    assert.match(receivedPrompts[0]!, /<forked_session_history>/)
    assert.match(receivedPrompts[0]!, /Memory usage is 97%\./)
    assert.match(receivedPrompts[0]!, /<current_user_message>\nWhat was the memory usage\?\n<\/current_user_message>/)
  } finally {
    await features.disable('cliAdapters')
  }
})

test('drivers declaring inheritsHistoryFromMessages do not receive duplicated history in prompt', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  let streamListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const receivedPrompts: string[] = []

  const child = { id: 'cc-fork-child', header: { id: 'cc-fork-child', isSeeded: true }, snapshotEvents: () => [] }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller: undefined,
    get(sessionId: string) { return sessionId === 'cc-fork-child' ? child : undefined },
    list() { return [child] },
    async listRemote() { return [child] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }
  sessionStore.upsert('cc-fork-child', { adapterId: 'command-code', parentSessionId: 'cc-parent' })

  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'command-code', name: 'Command Code' },
    inheritsHistoryFromMessages: true,
    async detect() { return { installed: true, version: '1.0.0', command: 'command-code' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      receivedPrompts.push(input.prompt)
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore })

  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      streamListener = next
      return () => { streamListener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, nativeSessions: nativeSessions as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    for await (const _chunk of streamListener!({
      sessionId: 'cc-fork-child',
      messages: [
        { role: 'user', content: 'Old message' },
        { role: 'assistant', content: 'Old reply' },
        { role: 'user', content: 'New message' },
      ],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    assert.deepEqual(receivedPrompts, ['New message'])
  } finally {
    await features.disable('cliAdapters')
  }
})
