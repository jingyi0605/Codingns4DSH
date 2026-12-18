import assert from 'node:assert/strict'
import test from 'node:test'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../data/build/dist/host/cli-adapters/session-store.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { rewriteDelegationMessages } from '../data/build/dist/host/cli-adapters/delegation-mention-rewrite.js'
import { clearDelegationAuthorization, clearDelegationAuthorizations, getDelegationAttachmentContext, getDelegationAuthorizationCounts, hasDelegationAuthorization, setDelegationAuthorization, watchDelegationTurn } from '../data/build/dist/host/cli-adapters/delegation-authorization.js'
import { dispatchDelegateSubagent } from '../data/build/dist/host/cli-adapters/delegate-dispatch.js'
import { dispatchBridgeSubagent } from '../data/build/dist/host/cli-bridge/dispatch.js'
import { createSubagentBridgeRuntime, setSubagentBridge } from '../data/build/dist/host/cli-bridge/bridge-holder.js'
import { setNativeSubagents } from '../data/build/dist/host/cli-adapters/native-subagent-holder.js'
import { readNativeSubagentLifecycle, waitNativeSubagentLifecycle } from '../data/build/dist/host/cli-adapters/native-subagent-dispatch.js'
import { enqueueTeamSubagentSelection, registerNativeTeamSubagentProviders } from '../data/build/dist/host/cli-adapters/native-team-subagent.js'
import { createAgentSubagentTool } from '../data/build/dist/host/cli-adapters/subagent-tool.js'
import { encodeDelegationCarrier } from '../data/build/dist/shared/delegation-carrier.js'
import { parseDelegationTimelineCard } from '../data/build/dist/client/delegate-ui-dom.js'
import type { NativeSubagentService } from '../src/host/cli-adapters/native-team-subagent.js'
import type { CodingNsCliDriver, CodingNsCliTurnInput } from '../src/shared/contracts/cli-adapter.js'

const image = Object.freeze({ type: 'image', attachment: Object.freeze({
  attachmentId: `sha256:${'a'.repeat(64)}`, name: 'screenshot.png', bytes: 105, width: 2, height: 2, mediaType: 'image/png',
}) } as const)
const file = Object.freeze({ type: 'file', attachment: Object.freeze({
  attachmentId: `sha256:${'b'.repeat(64)}`, name: 'notes.txt', bytes: 25,
}) } as const)
const dshCarrier = encodeDelegationCarrier('dsh', 'DeepSeek Harness')
const codexCarrier = encodeDelegationCarrier('codex', 'Codex')
const text = (value: string) => ({ type: 'text' as const, text: value })
const completedChild = { snapshotEvents: () => [{ seq: 1, type: 'turn/end', data: { reason: { kind: 'completed' } } }] }
const nativeModelCatalog = {
  modelCatalog: async () => ({
    groups: [{ id: 'deepseek', models: [{ id: 'vision-model', reasoning: { efforts: [{ id: 'high' }] } }, { id: 'alternate-model' }] }],
    default: { provider: 'deepseek', model: 'alternate-model' },
  }),
}
const resolvedAttachments = [
  { kind: 'image', path: '/host/screenshot', name: 'screenshot.png', mimeType: 'image/png' },
  { kind: 'file', path: '/host/notes.txt', name: 'notes.txt' },
]

async function startHarness(translationEnabled = false, sessionStore?: CodingNsCliSessionStore, codex?: Partial<CodingNsCliDriver>) {
  const hooks = new Map<string, (...args: any[]) => any>()
  const inputs: (CodingNsCliTurnInput & { adapterId: string })[] = []
  const translationRequests: { adapterId: string; prompt: string }[] = []
  const sessionListeners = new Set<(session: unknown, event: unknown) => void>()
  const modelSelections = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()
  const nativeRecords = new Map<string, unknown>()
  const getAgent = (id: string) => ({
    id, session: { header: { id } }, model: {
      current: () => modelSelections.get(id),
      select: (selection: { provider: string; model: string }) => modelSelections.set(id, selection),
    },
  })
  const on = (name: string, handler: (...args: any[]) => any) => {
    hooks.set(name, handler)
    return () => { hooks.delete(name) }
  }
  const nativeSessions = {
    available: true, list: () => [],
    get: (id: string) => id.startsWith('delegate-test-child-') ? completedChild : nativeRecords.get(id),
    ensure: async (id: string) => id,
    ...(codex === undefined ? {} : { injectNextStep: () => true }),
    modelSelection: (id: string) => modelSelections.get(id),
    subscribe({ onEvent }: { onEvent?: (session: unknown, event: unknown) => void }) {
      if (onEvent !== undefined) sessionListeners.add(onEvent)
      return () => { if (onEvent !== undefined) sessionListeners.delete(onEvent) }
    },
    controller: nativeModelCatalog,
  } as never
  const registry = new CodingNsCliAdapterRegistry(['codex', 'claude-code', 'antigravity'].map(id => ({
    descriptor: { id, name: id },
    async detect() { return { installed: true, version: '1.0.0', command: id } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input: CodingNsCliTurnInput) {
      inputs.push({ ...input, adapterId: id })
      yield { type: 'finish', reason: 'stop' } as const
    },
    ...(id === 'codex' ? codex : undefined),
  })), undefined, { nativeSessions, ...(sessionStore === undefined ? {} : { sessionStore }) })
  const rpc = new CodingNsRpcTable()
  const features = new FeatureRegistry({
    rpc, nativeSessions,
    events: { on, emit() {} },
    dshContext: {
      get: (name: string) => name === 'attachments' ? {
        imageHostPath: (ref: unknown) => ref === image.attachment ? '/host/screenshot' : undefined,
        fileHostPath: (ref: unknown) => ref === file.attachment ? '/host/notes.txt' : undefined,
      } : name === 'agents' ? { get: getAgent } : undefined,
      on,
    } as never,
    ...(translationEnabled ? { sessionTranslation: {
      enabled: true, nativeEnabled: true, inputLanguage: 'en',
      shouldTranslate: () => false,
      async translateInputDetailed(adapterId: string, prompt: string) {
        translationRequests.push({ adapterId, prompt })
        return { translated: 'Translated task text', sourceLanguage: 'zh' }
      },
    } as never } : {}),
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  const tool = createAgentSubagentTool({ nativeSessions }) as {
    execute(args: unknown, exec: unknown): Promise<{ ok: boolean; childSessionId: string }>
  }
  return { features, getAgent, hooks, inputs, modelSelections, nativeRecords, nativeSessions, registry, rpc, sessionListeners, tool, translationRequests }
}

async function collect(stream: AsyncIterable<any>): Promise<any[]> {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('attachment-only and mixed delegation keep the admitted parent message blocks', () => {
  for (const [blocks, task] of [
    [[image, text(dshCarrier)], ''],
    [[image, text(`/ ${dshCarrier}`)], ''],
    [[file, text(`/委派 ${dshCarrier}`)], ''],
    [[text(dshCarrier), image, text('inspect the screenshot'), file], 'inspect the screenshot'],
  ] as const) {
    const message = Object.freeze({ role: 'user' as const, content: Object.freeze(blocks) })
    const result = rewriteDelegationMessages([message], [])
    assert.equal(result.kind, 'rewritten')
    if (result.kind !== 'rewritten') continue
    const { messages, attachments, instruction } = result.value
    assert.equal(result.value.task, task)
    assert.match(instruction, /automatically forwarded/u)
    if (task === '') assert.match(instruction, /Task: Review the attached content\./u)
    assert.doesNotMatch(instruction, /codingns:delegate/u)
    assert.deepEqual((messages[0]!.content as unknown[]).filter(block => block === image || block === file), attachments)
    assert.deepEqual(attachments, blocks.filter(block => block.type !== 'text'))
    assert.deepEqual(message.content, blocks)
  }
  const missing = rewriteDelegationMessages([{ role: 'user', content: dshCarrier }], [])
  assert.equal(missing.kind, 'error')
  if (missing.kind === 'error') assert.equal(missing.error.code, 'DELEGATE_TASK_EMPTY')

  const chinese = rewriteDelegationMessages([{ role: 'user', content: [image, text(dshCarrier)] }], [], 'zh')
  assert.equal(chinese.kind, 'rewritten')
  if (chinese.kind === 'rewritten') {
    assert.match(chinese.value.instruction, /^Task: 查看所附内容。\nAttachments from this message are automatically forwarded/mu)
    assert.deepEqual(chinese.value.attachments, [image])
  }
})

test('pre-step preserves producer-admitted attachments and releases delegation at each turn boundary', async () => {
  const hooks = new Map<string, (...args: any[]) => any>()
  let onEvent: (session: unknown, event: unknown) => void = () => undefined
  const nativeSessions = {
    available: true, get: () => undefined, list: () => [],
    subscribe(handlers: { onEvent: typeof onEvent }) { onEvent = handlers.onEvent; return () => undefined },
  }
  const registry = new CodingNsCliAdapterRegistry([])
  const features = new FeatureRegistry({ rpc: new CodingNsRpcTable(), nativeSessions: nativeSessions as never,
    dshContext: { get: () => undefined, on(name: string, handler: (...args: any[]) => any) { hooks.set(name, handler); return () => hooks.delete(name) } } as never,
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  const sessionId = 'delegate-attachments-parent'
  const agent = { id: sessionId }
  const source = { kind: 'user', rpcId: 'receipt-1' }
  const original = Object.freeze({ id: 'user-1', role: 'user', source, content: Object.freeze([text(`${dshCarrier} inspect`)]) })
  const admitted = Object.freeze({ ...original, content: Object.freeze([image, ...original.content, file]) })
  const instruction = { role: 'user', source: { kind: 'runtime-context' }, content: [text('context')] }
  const preStep = (signal: AbortSignal, next = async () => ({ kind: 'enter', messages: [instruction, admitted], startsRequestSeries: true })) =>
    hooks.get('agent/pre-step')!({ agent, messages: [original], turn: 1, step: 1, signal }, next)
  const context = () => getDelegationAttachmentContext(sessionId, 'dsh')
  try {
    const first = await preStep(new AbortController().signal)
    assert.equal(first.startsRequestSeries, true)
    assert.equal(first.messages[0], instruction)
    assert.equal(first.messages[1].source, source)
    assert.equal(first.messages[1].content[0], image)
    assert.match(first.messages[1].content[1].text, /Attachments from this message are automatically forwarded/u)
    assert.doesNotMatch(first.messages[1].content[1].text, /自动随首条任务消息/u)
    assert.equal(first.messages[1].content[2], file)
    assert.deepEqual(context()?.attachments, [image, file])
    assert.equal(getDelegationAttachmentContext(sessionId, 'codex'), undefined)
    assert.equal(getDelegationAttachmentContext('other-parent', 'dsh'), undefined)

    // DSH can open a queued turn without publishing an idle status in between.
    onEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal(context(), undefined)
    await hooks.get('agent/pre-step')!({ agent, messages: [admitted], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [admitted] }))
    onEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'error' } } })
    assert.equal(context(), undefined)

    const cancelled = new AbortController()
    await preStep(cancelled.signal)
    const snapshot = context()
    cancelled.abort()
    assert.equal(snapshot?.signal.aborted, true)
    assert.equal(context(), undefined)

    await preStep(new AbortController().signal)
    hooks.get('agent/disposed')!({ agent })
    assert.equal(context(), undefined)
    const rejected = await hooks.get('agent/pre-step')!({ agent, messages: [admitted], signal: new AbortController().signal }, async () => ({ kind: 'reject' }))
    assert.equal(rejected.kind, 'reject')
    assert.equal(context(), undefined)
    await assert.rejects(hooks.get('agent/pre-step')!({ agent, messages: [admitted] }, async () => { throw new Error('producer error') }), /producer error/u)
    assert.equal(context(), undefined)
    await preStep(new AbortController().signal)
    const ordinary = { ...original, id: 'user-2', content: [text('ordinary input')] }
    await hooks.get('agent/pre-step')!({ agent, messages: [ordinary], step: 1 }, async () => ({ kind: 'enter', messages: [ordinary] }))
    assert.equal(context(), undefined)
    await preStep(new AbortController().signal)
  } finally {
    await features.disable('cliAdapters')
  }
  assert.equal(context(), undefined)
})

test('separate assignments reject a second Claude start for Antigravity work before creating a child', async () => {
  const store = new CodingNsCliSessionStore()
  const { features, hooks, getAgent, nativeSessions, nativeRecords, tool, registry, inputs } = await startHarness(false, store)
  const sessionId = 'split-review-implementation'
  setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
  const agent = getAgent(sessionId)
  const deps = { agents: { get: getAgent }, nativeSessions }
  const review = encodeDelegationCarrier('claude-code', 'Claude Code', 'opus', 'high')
  const implementation = encodeDelegationCarrier('antigravity', 'Antigravity', 'gemini-4-neon', 'high')
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [
    text(`先 ${review} 复核一下spec是否完善；\n然后让 ${implementation} 完成所有开发工作`),
  ] }]
  const starts: unknown[] = []
  const sent: string[] = []
  setNativeSubagents({
    namesOf: () => ({ self: 'lead' }), rootOf: () => agent,
    sendMessage: async (_parent: unknown, id: string) => {
      sent.push(id)
      nativeRecords.set(id, { snapshotEvents: () => [
        ...completedChild.snapshotEvents(), { seq: 2, type: 'user/message', data: { id: 'follow-up' } },
        { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ] })
      return 'follow-up'
    },
    startActivation: async ({ agentOptions, prompt }: { agentOptions: unknown; prompt: unknown }) => {
      starts.push({ agentOptions, prompt })
      const childId = `split-child-${starts.length}`
      nativeRecords.set(childId, completedChild)
      return { childId, messageId: 'first' }
    },
  } as never)
  try {
    registry.setSession(sessionId, { adapterId: 'claude-code' })
    const decision = await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    const instruction = decision.messages[0].content[0].text
    assert.match(instruction, /assignment_id="A1" agent="claude-code"/u)
    assert.match(instruction, /assignment_id="A2" agent="antigravity"/u)
    await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, async function* () {
      assert.fail('the Claude parent must use its registered driver')
    }))
    assert.ok(inputs[0]?.prompt.includes(instruction))
    assert.match(store.get(sessionId)?.title ?? '', /先 @Claude Code .*然后让 @Antigravity 完成所有开发工作/su)
    const request = { sessionId, runInBackground: true, agent: 'claude-code', model: 'opus' }
    const first = await dispatchBridgeSubagent({ ...request, assignmentId: 'A1', prompt: 'Review spec' }, deps)
    assert.equal(first.ok, true, first.error)
    const wait = { sessionId, action: 'wait' as const, childSessionId: first.childSessionId, prompt: '' }
    const report = await dispatchBridgeSubagent(wait, deps)
    assert.equal(report.completed, true)
    assert.match(report.text, /Still unstarted: assignment_id="A2" agent="antigravity"/u)
    assert.doesNotMatch(readNativeSubagentLifecycle(first.childSessionId!)?.text ?? '', /Still unstarted/u)
    const next = { ...request, description: 'S2 implementation', prompt: 'Implement changes' }
    const reused = await dispatchBridgeSubagent({ ...next, assignmentId: 'A1' }, deps)
    assert.match(reused.error ?? '', /DELEGATE_ASSIGNMENT_HANDOFF.*A2.*antigravity/u)
    await assert.rejects(tool.execute({ ...next, assignment_id: 'A1' }, { agent }), /DELEGATE_ASSIGNMENT_HANDOFF/u)
    for (const assignmentId of [undefined, 'A2', 'A99']) {
      const wrong = await dispatchBridgeSubagent({ ...next, assignmentId }, deps)
      assert.match(wrong.error ?? '', /DELEGATE_ASSIGNMENT_MISMATCH.*A2.*antigravity/u)
    }
    await assert.rejects(tool.execute({ ...next, assignment_id: 'A2' }, { agent }), /DELEGATE_ASSIGNMENT_MISMATCH/u)
    const direct = await dispatchDelegateSubagent({ ...next, adapterId: 'claude-code', assignmentId: 'A2' }, deps)
    assert.match(direct.error ?? '', /DELEGATE_ASSIGNMENT_MISMATCH/u)
    assert.equal(starts.length, 1)
    const corrected = await dispatchBridgeSubagent({ ...next, agent: 'antigravity', assignmentId: 'A2' }, deps)
    assert.equal(corrected.ok, true, corrected.error)
    assert.doesNotMatch((await dispatchBridgeSubagent(wait, deps)).text, /Still unstarted/u)
    assert.deepEqual(starts, [
      { agentOptions: { provider: 'codingns-cli-claude-code', model: 'opus' }, prompt: [text('Review spec')] },
      { agentOptions: { provider: 'codingns-cli-antigravity', model: 'gemini-4-neon' }, prompt: [text('Implement changes')] },
    ])
    const send = { sessionId, action: 'send' as const, assignmentId: 'A2', prompt: 'Continue implementation' }
    const wrongChild = await dispatchBridgeSubagent({ ...send, childSessionId: first.childSessionId }, deps)
    assert.match(wrongChild.error ?? '', /DELEGATE_ASSIGNMENT_MISMATCH/u)
    assert.equal((await dispatchBridgeSubagent({ ...send, childSessionId: corrected.childSessionId }, deps)).ok, true)
    assert.deepEqual(sent, [corrected.childSessionId])
    const anotherStep = await dispatchBridgeSubagent({
      sessionId, runInBackground: true, assignmentId: 'A2', prompt: 'Implement the client',
    }, deps)
    assert.equal(anotherStep.ok, true, anotherStep.error)
    assert.deepEqual(starts[2], {
      agentOptions: { provider: 'codingns-cli-antigravity', model: 'gemini-4-neon' }, prompt: [text('Implement the client')],
    })
    clearDelegationAuthorization(sessionId)
    const stale = await dispatchBridgeSubagent({ ...next, assignmentId: 'A1' }, deps)
    assert.match(stale.error ?? '', /DELEGATE_ASSIGNMENT_EXPIRED/u)
    setDelegationAuthorization(sessionId, [
      { adapterId: 'codex', roleSlug: 'reviewer', modelId: 'review', assignmentIds: ['A1'] },
      { adapterId: 'codex', roleSlug: 'developer', modelId: 'dev', assignmentIds: ['A2'] },
    ])
    const roleTask = { agent: 'codex', assignment_id: 'A2', prompt: 'Develop' }
    await assert.rejects(tool.execute({ ...roleTask, role: 'reviewer' }, { agent }), /DELEGATE_ASSIGNMENT_MISMATCH/u)
    const parallel = await Promise.all([
      tool.execute({ ...roleTask, role: 'developer' }, { agent }),
      tool.execute({ ...roleTask, assignment_id: 'A1', role: 'reviewer', prompt: 'Review' }, { agent }),
    ])
    assert.ok(parallel.every(result => result.ok))
    assert.deepEqual(starts.slice(3), [
      { agentOptions: { provider: 'codingns-cli-codex', model: 'dev' }, prompt: [text('Develop')] },
      { agentOptions: { provider: 'codingns-cli-codex', model: 'review' }, prompt: [text('Review')] },
    ])
  } finally {
    setSubagentBridge(undefined)
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('both authorized targets can start in parallel and an attachment survives the next step of the same turn', { timeout: 8000 }, async (t) => {
  const { features, hooks, sessionListeners, tool } = await startHarness()
  const sessionId = 'delegate-multi-step-parent'
  const agent = { id: sessionId }
  const signal = new AbortController().signal
  const starts: { provider: string; prompt: readonly unknown[] }[] = []
  const bothStarted = Promise.withResolvers<void>()
  const releaseStarts = Promise.withResolvers<void>()
  const start = async ({ provider, request: { prompt } }: { provider: string; request: { prompt: readonly unknown[] } }) => {
    const index = starts.push({ provider, prompt })
    if (index === 2) bothStarted.resolve()
    await releaseStarts.promise
    return { childId: `delegate-test-child-parallel-${index}`, messageId: `message-${index}` }
  }
  t.signal.addEventListener('abort', () => bothStarted.resolve(), { once: true })
  setNativeSubagents({ startActivation: start } as never)
  const message = { id: 'delegate-message', role: 'user', source: { kind: 'user' }, content: [text(`${dshCarrier} ${codexCarrier} 请检查附件`), image] }
  const preStep = (messages: readonly unknown[], step: number) => hooks.get('agent/pre-step')!(
    { agent, messages, turn: 1, step, signal }, async () => ({ kind: 'enter', messages }),
  )
  const invoke = (target: string, prompt: string) => tool.execute({ agent: target, prompt }, { agent, signal })
  try {
    await preStep([message], 1)
    const pending = Promise.all([invoke('dsh', 'first native task'), invoke('codex', 'first CLI task')])
    pending.catch(() => bothStarted.resolve())
    await bothStarted.promise
    assert.equal(starts.length, 2)
    await assert.rejects(invoke('gemini', 'unauthorized task'), /DELEGATE_TARGET_NOT_ALLOWED/u)
    releaseStarts.resolve()
    assert.deepEqual((await pending).map(result => result.ok), [true, true])
    assert.deepEqual(starts.slice(0, 2).sort((a, b) => a.provider.localeCompare(b.provider)), [
      { provider: 'codingns-external-codex', prompt: [text('first CLI task'), image] },
      { provider: 'spawn', prompt: [text('first native task'), image] },
    ])

    const nextStep = [{ role: 'assistant', content: [text('First step done')] }]
    await preStep(nextStep, 2)
    assert.equal((await invoke('codex', 'second step task')).ok, true)
    assert.deepEqual(starts[2]?.prompt, [text('second step task'), image])

    for (const boundary of ['turn/end', 'idle', 'next-step-1']) {
      await preStep([message], 1)
      const context = getDelegationAttachmentContext(sessionId, 'codex')
      assert.ok(context)
      if (boundary === 'turn/end') {
        for (const onEvent of sessionListeners) onEvent({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
      else if (boundary === 'idle') hooks.get('agent/status')!({ agent, status: 'idle' })
      else await preStep([{ role: 'user', source: { kind: 'user' }, content: [text('new turn')] }], 1)
      assert.equal(context.signal.aborted, true, boundary)
      assert.equal(hasDelegationAuthorization(sessionId), false, boundary)
      assert.equal((await invoke('codex', `task after ${boundary}`)).ok, true)
      assert.deepEqual(starts.at(-1)?.prompt, [text(`task after ${boundary}`)])
    }
  } finally {
    releaseStarts.resolve()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

for (const parentAdapter of ['dsh', 'codex'] as const) {
  test(`${parentAdapter} input translation preserves the parent image and original child attachments`, async () => {
    const store = new CodingNsCliSessionStore()
    const { features, hooks, inputs, registry, tool, translationRequests } = await startHarness(true, store)
    const sessionId = `delegate-translation-${parentAdapter}`
    const agent = { id: sessionId }
    const starts: (readonly unknown[])[] = []
    registry.setSession(sessionId, { adapterId: parentAdapter, translationEnabled: true })
    if (parentAdapter === 'codex') setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
    setNativeSubagents({ startActivation: async ({ request: { prompt } }: { request: { prompt: readonly unknown[] } }) => {
      starts.push(prompt)
      return { childId: `delegate-test-child-translation-${parentAdapter}`, messageId: 'child-message' }
    } } as never)
    try {
      const message = { id: 'translated-parent-input', role: 'user', source: { kind: 'user' }, content: [text(`${codexCarrier} 检查截图与文件`), image, file] }
      const decision = await hooks.get('agent/pre-step')!({ agent, messages: [message], step: 1 }, async () => ({ kind: 'enter', messages: [message] }))
      const parentMessage = decision.messages[0]
      assert.equal(parentMessage.content[1], image)
      assert.equal(parentMessage.content[2], file)
      assert.match(parentMessage.source.codingnsTranslationInput.translated, /Translated task text/u)
      const card = parseDelegationTimelineCard(parentMessage.content[0].text)
      assert.equal(card?.task, parentAdapter === 'dsh' ? 'Translated task text' : '检查截图与文件')
      assert.deepEqual(card?.targets, [{ adapterId: 'codex', label: 'Codex' }])
      assert.equal(translationRequests.length, 1)
      assert.equal(translationRequests[0]?.adapterId, parentAdapter)
      assert.equal(translationRequests[0]?.prompt, '检查截图与文件')
      if (parentAdapter === 'dsh') assert.equal(parentMessage.source.codingnsTranslationInput.original, '检查截图与文件')

      const next = async function* () {
        if (parentAdapter === 'codex') assert.fail('external parent must use its registered driver')
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, next))
      if (parentAdapter === 'codex') {
        assert.match(inputs[0]?.prompt ?? '', /Translated task text/u)
        assert.deepEqual(inputs[0]?.attachments, resolvedAttachments)
        assert.equal(store.get(sessionId)?.title, '检查截图与文件')
      }
      assert.equal(translationRequests.length, 1)
      assert.equal((await tool.execute({ agent: 'codex', prompt: 'Inspect both attachments' }, { agent })).ok, true)
      assert.deepEqual(starts, [[text('Inspect both attachments'), image, file]])
    } finally {
      setNativeSubagents(undefined)
      await features.disable('cliAdapters')
    }
  })
}

test('delegate rejects bound and virtual external parents when Managed subagents is off', async () => {
  const { features, hooks, inputs, modelSelections, registry, rpc, translationRequests } = await startHarness(true)
  setNativeSubagents({ startActivation: async () => { assert.fail('delegation must not start a child') } } as never)
  const capability = rpc.resolve('cli/delegate/capability')!
  const checkCapability = (payload: unknown) => capability.handler(capability.action, payload) as Promise<{ supported: boolean; code: string; message: string }>
  const nativeStream = async function* () { assert.fail('external delegation must not reach a Provider') }
  const adapters = ['claude-code', 'codex', 'antigravity'] as const
  try {
    for (const adapterId of adapters) {
      const sessionId = `bound-${adapterId}`
      registry.setSession(sessionId, { adapterId, translationEnabled: true })
      const result = await checkCapability({ sessionId })
      assert.equal(result.supported, false, adapterId)
      assert.equal(result.code, 'CODINGNS_DELEGATE_UNAVAILABLE')
      assert.match(result.message, /子代理托管/u)
      for (const route of ['bound', 'virtual'] as const) {
        const provider = `codingns-cli-${adapterId}`
        const id = route === 'bound' ? sessionId : `virtual-${adapterId}`
        const agent = { id, ...(route === 'virtual' ? { model: { current: () => ({ provider, model: 'test-model' }) } } : {}) }
        const carrier = Object.freeze(text(`${codexCarrier} 检查截图`))
        const message = Object.freeze({ role: 'user', source: Object.freeze({ kind: 'user' }), content: Object.freeze([image, carrier]) })
        const messages = Object.freeze([message])
        const decision = { kind: 'enter', messages }
        setDelegationAuthorization(id, ['dsh'], [file])
        assert.equal(await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => decision), decision, `${route} ${adapterId}`)
        assert.equal(hasDelegationAuthorization(id), false)

        setDelegationAuthorization(id, ['dsh'], [file])
        const chunks = await collect(hooks.get('llm/stream')!({ sessionId: id, messages, ...(route === 'virtual' ? { provider } : {}) }, nativeStream))
        assert.equal(chunks.at(-1)?.reason.failure.code, 'DELEGATE_BRIDGE_UNAVAILABLE', `${route} ${adapterId}`)
        assert.match(chunks.at(-1)?.reason.failure.message, /子代理托管/u)
        assert.equal(hasDelegationAuthorization(id), false)
        assert.equal(decision.messages[0], message)
        assert.equal(message.content[0], image)
        assert.equal(message.content[1], carrier)
      }
      const virtualSession = `live-model-${adapterId}`
      modelSelections.set(virtualSession, { provider: `codingns-cli-${adapterId}`, model: 'test-model' })
      assert.equal((await checkCapability({ sessionId: virtualSession })).supported, false)
    }
    assert.deepEqual(inputs, [])
    assert.deepEqual(translationRequests, [])
    registry.setSession('native-parent', { adapterId: 'dsh' })
    for (const payload of [{ sessionId: 'native-parent' }, {}, undefined]) {
      const { supported, code } = await checkCapability(payload)
      assert.deepEqual({ supported, code }, { supported: true, code: 'CODINGNS_DELEGATE_READY' })
    }
    setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
    for (const adapterId of adapters) {
      for (const prefix of ['bound', 'live-model']) {
        const { supported, code } = await checkCapability({ sessionId: `${prefix}-${adapterId}` })
        assert.deepEqual({ supported, code }, { supported: true, code: 'CODINGNS_DELEGATE_READY' }, `${prefix} ${adapterId}`)
      }
    }
  } finally {
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('stream rejects a rewritten delegation after turn/end cleared authorization and the bridge closed', async () => {
  const { features, hooks, inputs, registry, sessionListeners } = await startHarness()
  const sessionId = 'rewritten-delegation-bridge-off'
  const agent = { id: sessionId }
  registry.setSession(sessionId, { adapterId: 'codex' })
  setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [text(`${dshCarrier} inspect this image`), image] }]
  try {
    const decision = await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.equal(parseDelegationTimelineCard(decision.messages[0].content[0].text)?.task, 'inspect this image')
    assert.equal(hasDelegationAuthorization(sessionId), true)
    for (const listener of sessionListeners) listener(agent, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal(hasDelegationAuthorization(sessionId), false)
    setSubagentBridge(undefined)

    const chunks = await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, async function* () {
      assert.fail('external session must not reach the native Provider')
    }))
    assert.equal(chunks.at(-1)?.reason.failure?.code, 'DELEGATE_BRIDGE_UNAVAILABLE')
    assert.deepEqual(inputs, [])
  } finally {
    await features.disable('cliAdapters')
  }
})

test('a suspended continuation rechecks the bridge before steering delegation attachments', { timeout: 5000 }, async () => {
  const probeStarted = Promise.withResolvers<void>()
  const releaseProbe = Promise.withResolvers<void>()
  const steers: unknown[] = []
  let starts = 0
  const store = new CodingNsCliSessionStore()
  const { features, hooks, registry } = await startHarness(false, store, {
    supportsToolStepSplitting: true,
    async *executeTurn() {
      starts++
      yield { type: 'session-binding', providerSessionId: 'external-thread' }
      yield { type: 'tool-event', toolName: 'read', callId: 'tool', status: 'running' }
      yield { type: 'tool-event', toolName: 'read', callId: 'tool', status: 'completed' }
      yield { type: 'finish', reason: 'stop' }
    },
    async probeSession() {
      probeStarted.resolve()
      await releaseProbe.promise
      return { state: 'available' }
    },
    steer(...args) { steers.push(args) },
  })
  const sessionId = 'suspended-delegation-bridge-off'
  registry.setSession(sessionId, { adapterId: 'codex' })
  setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
  const stream = (messages: readonly unknown[]) => collect(hooks.get('llm/stream')!({ sessionId, messages }, async function* () {
    assert.fail('external session must not reach the native Provider')
  }))
  try {
    await stream([{ id: 'original', role: 'user', content: [text('read a file')] }])
    assert.equal(starts, 1)
    assert.equal(store.get(sessionId)?.providerSessionId, 'external-thread')
    const continuation = stream([{ id: 'delegation', role: 'user', content: [text(`${dshCarrier} inspect this image`), image] }])
    await probeStarted.promise
    setSubagentBridge(undefined)
    releaseProbe.resolve()
    const chunks = await continuation
    assert.equal(chunks.at(-1)?.reason.failure?.code, 'DELEGATE_BRIDGE_UNAVAILABLE')
    assert.deepEqual(steers, [])
    assert.equal(starts, 1)
  } finally {
    releaseProbe.resolve()
    await features.disable('cliAdapters')
  }
})

test('live inbox steering skips carriers and rewritten delegation instructions while the bridge is off', { timeout: 5000 }, async () => {
  const toolRunning = Promise.withResolvers<void>()
  const finishTool = Promise.withResolvers<void>()
  const ordinarySteered = Promise.withResolvers<void>()
  const steers: unknown[] = []
  const { features, hooks, registry, sessionListeners } = await startHarness(false, undefined, {
    supportsToolStepSplitting: true,
    async *executeTurn() {
      yield { type: 'tool-event', toolName: 'read', callId: 'tool', status: 'running' }
      toolRunning.resolve()
      await finishTool.promise
      yield { type: 'finish', reason: 'stop' }
    },
    steer(_sessionId, prompt, attachments) {
      steers.push({ prompt, attachments })
      if (prompt === 'ordinary steering') ordinarySteered.resolve()
    },
  })
  const sessionId = 'live-delegation-bridge-off'
  registry.setSession(sessionId, { adapterId: 'codex' })
  setSubagentBridge(undefined)
  const stream = collect(hooks.get('llm/stream')!({ sessionId, messages: [{ id: 'original', role: 'user', content: 'read a file' }] }, async function* () {
    assert.fail('external session must not reach the native Provider')
  }))
  try {
    await toolRunning.promise
    assert.equal(registry.canDeliverLiveSteer(sessionId), true)
    const carrier = { id: 'carrier', role: 'user', content: [text(`${dshCarrier} inspect this image`), image] }
    const rewritten = rewriteDelegationMessages([carrier], [])
    assert.equal(rewritten.kind, 'rewritten')
    if (rewritten.kind !== 'rewritten') return
    const splice = (inserted: readonly unknown[]) => {
      for (const listener of sessionListeners) listener({ id: sessionId }, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted } })
    }
    splice([carrier, { ...rewritten.value.messages[0], id: 'rewritten' }])
    setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
    splice([{ ...carrier, id: 'bridge-closing' }])
    setSubagentBridge(undefined)
    splice([{ id: 'ordinary', role: 'user', content: 'ordinary steering' }])
    await ordinarySteered.promise
    assert.deepEqual(steers, [{ prompt: 'ordinary steering', attachments: undefined }])
  } finally {
    finishTool.resolve()
    await stream
    await features.disable('cliAdapters')
  }
})

for (const mode of ['existing record', 'on demand'] as const) {
  test(`translated live delegation steering keeps the instructions and attachments (${mode})`, { timeout: 5000 }, async () => {
    const toolRunning = Promise.withResolvers<void>()
    const finishTool = Promise.withResolvers<void>()
    const steered = Promise.withResolvers<{ prompt: string; attachments: unknown }>()
    const { features, hooks, registry, sessionListeners, translationRequests } = await startHarness(true, undefined, {
      supportsToolStepSplitting: true,
      async *executeTurn() {
        yield { type: 'tool-event', toolName: 'read', callId: 'tool', status: 'running' }
        toolRunning.resolve()
        await finishTool.promise
        yield { type: 'finish', reason: 'stop' }
      },
      steer(_sessionId, prompt, attachments) { steered.resolve({ prompt, attachments }) },
    })
    const sessionId = 'live-translated-delegation'
    registry.setSession(sessionId, { adapterId: 'codex', translationEnabled: false })
    setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
    const stream = collect(hooks.get('llm/stream')!({ sessionId, messages: [{ role: 'user', content: 'read a file' }] }, async function* () {
      assert.fail('external session must not reach the native Provider')
    }))
    try {
      await toolRunning.promise
      if (mode === 'on demand') registry.setSession(sessionId, { adapterId: 'codex', translationEnabled: true })
      const rewritten = rewriteDelegationMessages([{ role: 'user', content: [text(`${dshCarrier} 检查图片`), image] }], [])
      assert.equal(rewritten.kind, 'rewritten')
      const instruction = rewritten.value.instruction
      const translated = 'Translated task text'
      const inserted = [{ ...rewritten.value.messages[0], id: 'translated-delegation', source: {
        kind: 'user', ...(mode === 'existing record' ? { codingnsTranslationInput: { original: '检查图片', translated, targetLanguage: 'en' } } : {}),
      } }]
      for (const listener of sessionListeners) listener({ id: sessionId }, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted } })
      const delivered = await steered.promise
      assert.deepEqual(translationRequests, mode === 'on demand' ? [{ adapterId: 'codex', prompt: '检查图片' }] : [])
      assert.deepEqual(delivered, {
        prompt: instruction.replace('Task: 检查图片', `Task: ${translated}`),
        attachments: [resolvedAttachments[0]],
      })
    } finally {
      finishTool.resolve()
      await stream
      await features.disable('cliAdapters')
    }
  })
}

test('queued cli/delegate rechecks the external parent bridge before starting a child', { timeout: 5000 }, async () => {
  const { features, registry, rpc } = await startHarness()
  const sessionId = 'queued-delegate-bridge-off'
  const firstStarted = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  const starts: unknown[] = []
  registry.setSession(sessionId, { adapterId: 'codex' })
  setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
  setNativeSubagents({ async startActivation({ request }: { request: { prompt: unknown } }) {
    starts.push(request.prompt)
    firstStarted.resolve()
    await releaseFirst.promise
    return { childId: `delegate-test-child-queued-${starts.length}`, messageId: 'child-message' }
  } } as never)
  const delegate = rpc.resolve('cli/delegate')!
  const dispatch = (prompt: string) => delegate.handler(delegate.action, { sessionId, adapterId: 'codex', prompt }) as ReturnType<typeof dispatchDelegateSubagent>
  try {
    const first = dispatch('first task')
    await firstStarted.promise
    const second = dispatch('second task')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(starts, [[text('first task')]])
    setSubagentBridge(undefined)
    releaseFirst.resolve()

    assert.equal((await first).ok, true)
    const result = await second
    assert.equal(result.ok, false)
    assert.equal(result.status, 'failed')
    assert.match(result.error ?? '', /子代理托管/u)
    assert.deepEqual(starts, [[text('first task')]])
  } finally {
    releaseFirst.resolve()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('all delegation entry points honor the live native selection over a saved Codex binding', async () => {
  const { features, getAgent, hooks, inputs, modelSelections, registry, rpc } = await startHarness()
  const sessionId = 'delegate-live-native-over-binding'
  const agent = getAgent(sessionId)
  registry.setSession(sessionId, { adapterId: 'codex' })
  modelSelections.set(sessionId, { provider: 'deepseek', model: 'vision-model' })
  setSubagentBridge(undefined)
  setNativeSubagents({ async startActivation() {
    return { childId: 'delegate-test-child-live-native', messageId: 'child-message' }
  } } as never)
  const capability = rpc.resolve('cli/delegate/capability')!
  const delegate = rpc.resolve('cli/delegate')!
  const messages = [{ role: 'user', content: [text(`${dshCarrier} inspect this image`), image] }]
  try {
    assert.equal((await capability.handler(capability.action, { sessionId }) as { supported: boolean }).supported, true)
    assert.equal((await delegate.handler(delegate.action, { sessionId, adapterId: 'dsh', prompt: 'direct task' }) as { ok: boolean }).ok, true)

    const decision = await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.equal(parseDelegationTimelineCard(decision.messages[0].content[0].text)?.task, 'inspect this image')
    assert.equal(agent.model.current()?.provider, 'deepseek')
    assert.equal(registry.getSession(sessionId).adapterId, 'codex')
    const selection = agent.model.current()
    const payloadAgent = { ...agent, model: { current: () => selection } }
    for (const context of [{ sessionId }, { agent: payloadAgent }]) {
      if ('agent' in context) modelSelections.delete(sessionId)
      const reply = { type: 'text-delta', index: 0, text: 'native reply' }
      const chunks = await collect(hooks.get('llm/stream')!({ ...context, messages: decision.messages }, async function* () { yield reply }))
      assert.deepEqual(chunks, [reply])
    }
    assert.deepEqual(inputs, [])
  } finally {
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

for (const { adapterId, model, reasoningEffort, saved } of [
  { adapterId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'xhigh', saved: false },
  { adapterId: 'claude-code', model: 'claude-sonnet-4-6', reasoningEffort: 'medium', saved: true },
]) {
  test(`stream dispatches to the live ${adapterId} model and effort without a request provider`, async () => {
    const { features, getAgent, hooks, inputs, modelSelections, registry } = await startHarness()
    const sessionId = `live-model-and-effort-${adapterId}`
    if (saved) registry.setSession(sessionId, {
      adapterId: 'codex', modelId: 'old-model', effortId: 'high', providerSessionId: 'old-thread',
    })
    assert.equal(registry.getSession(sessionId).adapterId, saved ? 'codex' : 'dsh')
    modelSelections.set(sessionId, { provider: `codingns-cli-${adapterId}`, model, reasoningEffort })
    try {
      const messages = [{ role: 'user', content: 'Continue' }]
      const decision = await hooks.get('agent/pre-step')!({ agent: getAgent(sessionId), messages, step: 1 }, async () => ({ kind: 'enter', messages }))
      const chunks = await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, async function* () {
        assert.fail('external selection must not reach the native Provider')
      }))
      assert.equal(chunks.at(-1)?.reason.kind, 'stop')
      assert.deepEqual(inputs.map(input => [input.adapterId, input.modelId, input.effortId, input.providerSessionId]), [
        [adapterId, model, reasoningEffort, undefined],
      ])
      assert.equal(registry.getSession(sessionId).adapterId, adapterId)
    } finally {
      await features.disable('cliAdapters')
    }
  })
}

test('DSH freezes the child model before pre-step, including concurrent Codex children and cold resumes', async () => {
  const { features, getAgent, hooks, inputs, modelSelections, registry } = await startHarness()
  const inherited = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
  const parentSessionId = 'native-lead'
  modelSelections.set(parentSessionId, inherited)
  const dispose = registerNativeTeamSubagentProviders({ registerProvider() {} }, { dshContext: {
    get: (name: string) => name === 'agents' ? { get: getAgent } : undefined,
    on: (name: string, handler: (...args: any[]) => void) => { hooks.set(name, handler) },
  } as never })
  try {
    const start = hooks.get('subagent/start')!
    const launch = (id: string, model?: string) => enqueueTeamSubagentSelection(parentSessionId, 'codex', model, async () => {
      modelSelections.set(id, inherited)
      start({ id, parentSessionId, provider: 'codingns-external-codex', local: true })
    })
    await Promise.all([launch('child-default'), launch('child-selected', 'gpt-6.3-astra')])
    modelSelections.set('child-selected', inherited)
    start({ id: 'child-selected', parentSessionId, provider: 'codingns-external-codex', local: true })
    for (const sessionId of ['child-default', 'child-selected']) {
      const agent = getAgent(sessionId)
      const modelSelection = agent.model.current()!
      const messages = [{ role: 'user', content: 'Check route' }]
      await hooks.get('agent/pre-step')!({ agent, messages, step: 1, modelSelection }, async () => ({ kind: 'enter', messages }))
      await collect(hooks.get('llm/stream')!({ sessionId, messages, ...modelSelection }, async function* () {
        assert.fail('Codex child reached the inherited native provider')
      }))
      assert.deepEqual(modelSelection, { provider: 'codingns-cli-codex', model: sessionId === 'child-default' ? 'provider-default' : 'gpt-6.3-astra' })
      assert.equal(registry.getSession(sessionId).adapterId, 'codex')
    }
    // Older hosts may pass a stale native snapshot even after the child is bound.
    await collect(hooks.get('llm/stream')!({
      sessionId: 'child-selected', messages: [{ role: 'user', content: 'Follow up' }], ...inherited,
    }, async function* () { assert.fail('stale parent snapshot replaced the child binding') }))
    assert.deepEqual(inputs.map(input => input.adapterId), ['codex', 'codex', 'codex'])
    assert.equal(inputs.at(-1)?.modelId, 'gpt-6.3-astra')
    modelSelections.set('native-child', inherited)
    start({ id: 'native-child', parentSessionId, provider: 'spawn', local: true })
    assert.deepEqual(modelSelections.get('native-child'), inherited)
    assert.deepEqual(modelSelections.get(parentSessionId), inherited)
  } finally {
    dispose()
    await features.disable('cliAdapters')
  }
})

test('pre-step preserves the live native selection for rewritten delegation over a saved Codex binding', async () => {
  const { features, getAgent, hooks, inputs, modelSelections, registry } = await startHarness()
  const sessionId = 'rewritten-delegation-live-native'
  const agent = getAgent(sessionId)
  registry.setSession(sessionId, { adapterId: 'codex' })
  modelSelections.set(sessionId, { provider: 'deepseek', model: 'vision-model' })
  setSubagentBridge(undefined)
  try {
    const rewritten = rewriteDelegationMessages([{ role: 'user', content: [text(`${dshCarrier} inspect this image`), image] }], [])
    assert.equal(rewritten.kind, 'rewritten')
    const { messages } = rewritten.value
    const decision = await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.deepEqual(agent.model.current(), { provider: 'deepseek', model: 'vision-model' })
    const reply = { type: 'text-delta', index: 0, text: 'native reply' }
    const chunks = await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, async function* () { yield reply }))
    assert.deepEqual(chunks, [reply])
    assert.deepEqual(inputs, [])
  } finally {
    await features.disable('cliAdapters')
  }
})

for (const [parentAdapter, childAdapter] of [['claude-code', 'antigravity'], ['antigravity', 'claude-code']] as const) {
  test(`${parentAdapter} delegates an image to ${childAdapter} with Managed subagents enabled`, async () => {
    const { features, hooks, inputs, nativeSessions, registry, translationRequests } = await startHarness(true)
    const sessionId = `delegate-bridge-image-${parentAdapter}`
    const agent = { id: sessionId }
    registry.setSession(sessionId, { adapterId: parentAdapter, translationEnabled: true })
    setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
    const childId = `delegate-test-child-${childAdapter}-image`
    const starts: { provider: string; prompt: readonly unknown[] }[] = []
    setNativeSubagents({ startActivation: async ({ provider, request: { prompt } }: { provider: string; request: { prompt: readonly unknown[] } }) => {
      starts.push({ provider, prompt })
      return { childId, messageId: 'child-message' }
    } } as never)
    try {
      const carrier = encodeDelegationCarrier(childAdapter, childAdapter === 'claude-code' ? 'Claude Code' : 'Antigravity')
      const messages = [{ id: 'parent-image-message', role: 'user', source: { kind: 'user' }, content: [text(`${carrier} 检查截图`), image] }]
      const decision = await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
      assert.equal(decision.messages[0].content[1], image)
      assert.deepEqual(getDelegationAttachmentContext(sessionId, childAdapter)?.attachments, [image])
      const chunks = await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, async function* () {
        assert.fail('the external parent must use its registered driver')
      }))
      assert.equal(chunks.at(-1)?.reason.kind, 'stop')
      assert.equal(inputs.length, 1)
      assert.deepEqual(inputs[0]?.attachments, [resolvedAttachments[0]])
      assert.deepEqual(translationRequests.map(request => request.adapterId), [parentAdapter])

      const result = await dispatchBridgeSubagent({ sessionId, agent: childAdapter, prompt: 'Inspect the screenshot', runInBackground: true }, {
        agents: { get: id => id === sessionId ? agent : undefined }, nativeSessions,
      })
      assert.equal(result.ok, true, result.error)
      assert.equal(result.childSessionId, childId)
      assert.deepEqual(starts, [{ provider: `codingns-external-${childAdapter}`, prompt: [text('Inspect the screenshot'), image] }])
    } finally {
      setNativeSubagents(undefined)
      await features.disable('cliAdapters')
    }
  })
}

test('capability, pre-step and stream agree on a native selection and a history-recovered CLI route', async () => {
  const { features, hooks, inputs, modelSelections, nativeRecords, rpc } = await startHarness()
  const history = { role: 'assistant', source: { kind: 'model', provider: 'codingns-cli-codex' }, content: 'Previous reply' }
  const message = { role: 'user', content: [image, text(`${dshCarrier} inspect the image`)] }
  const messages = [history, message]
  const capability = rpc.resolve('cli/delegate/capability')!
  setNativeSubagents({ startActivation: async () => assert.fail('unexpected child start') } as never)
  try {
    for (const provider of ['deepseek', undefined]) {
      const sessionId = provider === undefined ? 'history-route' : 'explicit-native-route'
      nativeRecords.set(sessionId, { id: sessionId, snapshotEvents: () => [{ type: 'assistant/message', data: { message: history } }] })
      if (provider !== undefined) modelSelections.set(sessionId, { provider, model: 'native-model' })
      const capabilityReply = await capability.handler(capability.action, { sessionId }) as { supported: boolean }
      assert.equal(capabilityReply.supported, provider !== undefined)
      const decision = await hooks.get('agent/pre-step')!({ agent: { id: sessionId }, provider, messages }, async () => ({ kind: 'enter', messages }))
      assert.equal(decision.messages[1].content[0], image)
      if (provider !== undefined) {
        assert.equal(parseDelegationTimelineCard(decision.messages[1].content[1].text)?.task, 'inspect the image')
        assert.equal(hasDelegationAuthorization(sessionId), true)
      } else {
        assert.equal(decision.messages[1], message)
        assert.equal(hasDelegationAuthorization(sessionId), false)
      }
      let nativeCalls = 0
      const chunks = await collect(hooks.get('llm/stream')!({ sessionId, provider, messages: decision.messages }, async function* () {
        nativeCalls++
        yield { type: 'text-delta', index: 1, text: 'native reply' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }))
      assert.equal(nativeCalls, provider === undefined ? 0 : 1)
      assert.equal(chunks.at(-1)?.reason.failure?.code, provider === undefined ? 'DELEGATE_BRIDGE_UNAVAILABLE' : undefined)
    }
    assert.deepEqual(inputs, [])
  } finally {
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('direct cli/delegate RPC gates an external parent and admits a native parent with bridge off', async () => {
  const { features, registry, rpc } = await startHarness()
  const started: string[] = []
  setNativeSubagents({ startActivation: async ({ provider }: { provider: string }) => {
    started.push(provider)
    return { childId: 'delegate-test-child-direct-rpc', messageId: 'child-message' }
  } } as never)
  registry.setSession('direct-external-parent', { adapterId: 'claude-code' })
  const delegate = rpc.resolve('cli/delegate')!
  const invoke = (sessionId: string) => delegate.handler(delegate.action, { sessionId, adapterId: 'dsh', prompt: 'Inspect' })
  try {
    const blocked = await invoke('direct-external-parent') as { ok: boolean; error: string }
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /子代理托管/u)
    assert.deepEqual(started, [])
    assert.equal((await invoke('direct-native-parent') as { ok: boolean }).ok, true)
    assert.deepEqual(started, ['spawn'])
  } finally {
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

for (const boundary of ['turn/end', 'turn/start', 'idle', 'disposed', 'clear-all', 'bridge-off'] as const) {
  test(`pending pre-step and stream cannot authorize after ${boundary}`, { timeout: 8000 }, async () => {
    const { features, hooks, inputs, registry, sessionListeners } = await startHarness()
    const pending = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const original = registry.catalogForUse.bind(registry)
    const preId = `waiting-pre-step-${boundary}`
    const streamId = `waiting-stream-${boundary}`
    const messages = [{ role: 'user', content: [image, text(`${dshCarrier} inspect`)] }]
    const decision = { kind: 'enter', messages }
    let calls = 0
    registry.catalogForUse = async ids => {
      if (++calls === 2) entered.resolve()
      await pending.promise
      return original(ids)
    }
    setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
    for (const sessionId of [preId, streamId]) registry.setSession(sessionId, { adapterId: 'codex' })
    try {
      const pre = hooks.get('agent/pre-step')!({ agent: { id: preId }, messages }, async () => decision)
      const stream = collect(hooks.get('llm/stream')!({ sessionId: streamId, messages }, async function* () {
        assert.fail('invalidated delegation must not reach a Provider')
      }))
      await entered.promise
      if (boundary === 'bridge-off') setSubagentBridge(undefined)
      else if (boundary === 'clear-all') clearDelegationAuthorizations()
      else for (const id of [preId, streamId]) {
        if (boundary === 'idle') hooks.get('agent/status')!({ agent: { id }, status: 'idle' })
        else if (boundary === 'disposed') hooks.get('agent/disposed')!({ agent: { id } })
        else for (const listener of sessionListeners) listener({ id }, { type: boundary })
      }
      pending.resolve()
      assert.deepEqual(await pre, boundary === 'bridge-off' ? decision : { kind: 'reject' })
      const chunks = await stream
      assert.equal(chunks.at(-1)?.reason.kind, boundary === 'bridge-off' ? 'error' : 'cancel')
      if (boundary === 'bridge-off') assert.equal(chunks.at(-1)?.reason.failure.code, 'DELEGATE_BRIDGE_UNAVAILABLE')
      assert.equal(hasDelegationAuthorization(preId), false)
      assert.equal(hasDelegationAuthorization(streamId), false)
      assert.deepEqual(inputs, [])
    } finally {
      pending.resolve()
      await features.disable('cliAdapters')
    }
  })
}

test('an external delegation accepted by pre-step fails if the bridge stops before streaming', async () => {
  const { features, hooks, inputs, registry } = await startHarness()
  const sessionId = 'bridge-stops-after-pre-step'
  registry.setSession(sessionId, { adapterId: 'codex' })
  setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
  try {
    const messages = [{ role: 'user', content: [image, text(`${dshCarrier} inspect`)] }]
    const decision = await hooks.get('agent/pre-step')!({ agent: { id: sessionId }, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.match(decision.messages[0].content[1].text, /CodingNS delegation instructions/u)
    assert.equal(hasDelegationAuthorization(sessionId), true)
    setSubagentBridge(undefined)
    const chunks = await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, async function* () {
      assert.fail('external delegation must not reach a Provider')
    }))
    assert.equal(chunks.at(-1)?.reason.failure.code, 'DELEGATE_BRIDGE_UNAVAILABLE')
    assert.equal(hasDelegationAuthorization(sessionId), false)
    assert.deepEqual(inputs, [])
  } finally {
    await features.disable('cliAdapters')
  }
})

test('external delegation checks the bridge again after asynchronous driver preparation', { timeout: 8000 }, async () => {
  const { features, hooks, inputs, nativeSessions, registry } = await startHarness()
  const entering = Promise.withResolvers<void>()
  const prepared = Promise.withResolvers<void>()
  nativeSessions.ensure = async (id: string) => {
    entering.resolve()
    await prepared.promise
    return id
  }
  const sessionId = 'bridge-stops-during-driver-preparation'
  registry.setSession(sessionId, { adapterId: 'codex' })
  setSubagentBridge(createSubagentBridgeRuntime({ baseUrl: 'http://127.0.0.1', token: 'test' }))
  try {
    const messages = [{ role: 'user', content: [image, text(`${dshCarrier} inspect`)] }]
    const stream = collect(hooks.get('llm/stream')!({ sessionId, messages }, async function* () {
      assert.fail('external delegation must not reach a Provider')
    }))
    await entering.promise
    setSubagentBridge(undefined)
    prepared.resolve()
    assert.equal((await stream).at(-1)?.reason.failure.code, 'DELEGATE_BRIDGE_UNAVAILABLE')
    assert.equal(hasDelegationAuthorization(sessionId), false)
    assert.deepEqual(inputs, [])
  } finally {
    prepared.resolve()
    await features.disable('cliAdapters')
  }
})

test('invalid and unavailable carriers cannot carry prior attachments or trigger translation or a provider call', async () => {
  const { features, hooks, inputs, tool, translationRequests } = await startHarness(true)
  const sessionId = 'delegate-errors-parent'
  const agent = { id: sessionId }
  const starts: (readonly unknown[])[] = []
  setNativeSubagents({ startActivation: async ({ request: { prompt } }: { request: { prompt: readonly unknown[] } }) => {
    starts.push(prompt)
    return { childId: `delegate-test-child-error-${starts.length}`, messageId: 'child-message' }
  } } as never)
  try {
    for (const [code, carrier] of [
      ['DELEGATE_TARGET_UNAVAILABLE', `${dshCarrier} ${encodeDelegationCarrier('gemini', 'Gemini')}`],
      ['DELEGATE_CARRIER_INVALID', `${dshCarrier} <!--codingns:delegate:v1:codex:%E0%A4%A-->`],
    ]) {
      for (const usePreStep of [true, false]) {
        const previous = setDelegationAuthorization(sessionId, ['dsh'], [file])
        const priorContext = getDelegationAttachmentContext(sessionId, 'dsh')!
        const rejected = { id: 'invalid-input', role: 'user', source: { kind: 'user' }, content: [text(`${carrier} 检查附件`), image] }
        let messages = [rejected]
        try {
          if (usePreStep) {
            const decision = await hooks.get('agent/pre-step')!({ agent, messages, step: 2 }, async () => ({ kind: 'enter', messages }))
            messages = decision.messages
            assert.equal(messages[0], rejected)
            assert.equal(hasDelegationAuthorization(sessionId), false)
          }
          const next = async function* () { assert.fail('rejected delegation must not reach the Provider') }
          const chunks = await collect(hooks.get('llm/stream')!({ sessionId, messages }, next))
          assert.equal(chunks.at(-1)?.reason.kind, 'error')
          assert.match(chunks.at(-1)?.reason.failure.message, new RegExp(code, 'u'))
          assert.doesNotMatch(JSON.stringify(chunks), /sha256:|\/host\//u)
          assert.equal(priorContext.signal.aborted, true)
          assert.equal(hasDelegationAuthorization(sessionId), false)
          assert.deepEqual(starts, [])
        } finally {
          previous()
        }
      }
    }
    assert.deepEqual(translationRequests, [])
    assert.deepEqual(inputs, [])
    assert.equal((await tool.execute({ agent: 'dsh', prompt: 'ordinary followup' }, { agent })).ok, true)
    assert.deepEqual(starts, [[text('ordinary followup')]])
  } finally {
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('native tool, CLI bridge and direct dispatch pass durable references through all startup shapes', async () => {
  const parentId = 'delegate-attachments-dispatch'
  const parent = { id: parentId, session: { header: { id: parentId } } }
  const starts: { provider: string; prompt: readonly unknown[] }[] = []
  const sessions = {
    available: true, list: () => [],
    get: (id: string) => id === parentId ? undefined : completedChild,
    subscribe: () => () => undefined,
    controller: nativeModelCatalog,
  } as never
  const tool = createAgentSubagentTool({ nativeSessions: sessions }) as { execute(args: unknown, exec: unknown): Promise<{ ok: boolean }> }
  const deps = { agents: { get: (id: string) => id === parentId ? parent : undefined }, nativeSessions: sessions }
  const controller = new AbortController()
  const release = setDelegationAuthorization(parentId, ['dsh', 'codex'], [image, file], controller.signal)
  const start = async (spec: { provider: string; prompt?: readonly unknown[]; request?: { prompt: readonly unknown[] } }) => {
    starts.push({ provider: spec.provider, prompt: spec.prompt ?? spec.request!.prompt })
    return { childId: `attached-child-${starts.length}`, messageId: `child-message-${starts.length}` }
  }
  try {
    setNativeSubagents({ registerProvider: () => undefined, namesOf: () => [], rootOf: () => parent, startActivation: start } as never)
    const wrongTarget = await dispatchBridgeSubagent({ sessionId: parentId, agent: 'gemini', prompt: 'wrong target' }, deps)
    assert.match(wrongTarget.error ?? '', /DELEGATE_TARGET_NOT_ALLOWED/u)
    assert.equal((await tool.execute({ agent: 'dsh', prompt: 'native target' }, { agent: parent, signal: controller.signal })).ok, true)
    setNativeSubagents({ registerProvider: () => undefined, startActivation: start } as never)
    assert.equal((await dispatchBridgeSubagent({ sessionId: parentId, agent: 'codex', prompt: 'CLI target', runInBackground: true }, deps)).ok, true)
    setNativeSubagents({ registerProvider: () => undefined, startContinuable: start } as never)
    assert.equal((await dispatchDelegateSubagent({ sessionId: parentId, adapterId: 'dsh', prompt: 'legacy target' }, deps)).ok, true)
    release()
    assert.equal((await tool.execute({ agent: 'dsh', prompt: 'ordinary start' }, { agent: parent })).ok, true)
    assert.deepEqual(starts, [
      { provider: 'spawn', prompt: [text('native target'), image, file] },
      { provider: 'codingns-external-codex', prompt: [text('CLI target'), image, file] },
      { provider: 'spawn', prompt: [text('legacy target'), image, file] },
      { provider: 'spawn', prompt: [text('ordinary start')] },
    ])
  } finally {
    release()
    setNativeSubagents(undefined)
  }
})

test('all delegation entry points prefer the carrier model when forwarding attachments', async () => {
  const { features, hooks, nativeSessions, tool } = await startHarness()
  const sessionId = 'delegate-authorized-model'
  const agent = { id: sessionId }
  const deps = { agents: { get: () => agent }, nativeSessions }
  const starts: { prompt: readonly unknown[]; effort?: string; model: string }[] = []
  setNativeSubagents({ startActivation: async ({ request }: {
    request: { prompt: readonly unknown[]; agentOptions: { reasoningEffort: string; model: string } }
  }) => {
    starts.push({ prompt: request.prompt, model: request.agentOptions.model, effort: request.agentOptions.reasoningEffort })
    return { childId: `delegate-test-child-model-${starts.length}`, messageId: 'child-message' }
  } } as never)
  try {
    const carrier = encodeDelegationCarrier('dsh', 'DeepSeek Harness', 'deepseek/vision-model', 'high')
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [text(carrier), image] }]
    await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.equal((await tool.execute({ agent: 'dsh', prompt: 'tool task', model: 'alternate-model' }, { agent })).ok, true)
    assert.equal((await dispatchBridgeSubagent({ sessionId, agent: 'dsh', prompt: 'bridge task', model: 'alternate-model', runInBackground: true }, deps)).ok, true)
    assert.equal((await dispatchDelegateSubagent({ sessionId, adapterId: 'dsh', prompt: 'direct task', modelId: 'alternate-model' }, deps)).ok, true)
    assert.deepEqual(starts, ['tool task', 'bridge task', 'direct task'].map(task => ({ prompt: [text(task), image], model: 'vision-model', effort: 'high' })))
  } finally {
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('Codex provider receives the selected model and effort before the child starts', async () => {
  const { features, hooks, registry, nativeSessions, tool } = await startHarness()
  let parent = { id: 'delegate-codex-effort' }
  const deps = { agents: { get: () => parent }, nativeSessions }
  const tree = { namesOf: () => ({ self: 'lead' }), rootOf: () => parent }
  type Provider = Parameters<NonNullable<NativeSubagentService['registerProvider']>>[0]
  const providers = new Map<string, Provider>()
  const dispose = registerNativeTeamSubagentProviders({
    ...tree,
    startActivation: async () => ({ childId: 'test-child' }),
    registerProvider: provider => { providers.set(provider.name, provider) },
  })
  const selections: unknown[] = []
  const routes: unknown[] = []
  setNativeSubagents({ ...tree, startActivation: async ({ signal, agentOptions }: { signal: AbortSignal; agentOptions: unknown }) => {
    routes.push(agentOptions)
    const childId = `delegate-effort-child-${selections.length}`
    await providers.get('codingns-external-codex')!.prepareContinuable({ sessionId: childId, parent, signal })
    const { modelId, effortId } = registry.getSession(childId)
    selections.push({ modelId, effortId })
    return { childId, messageId: 'child-message' }
  } } as never)
  try {
    const carrier = encodeDelegationCarrier('codex', 'Codex', 'hl/gpt-6.1-sol', 'max')
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [text(`review ${carrier}`)] }]
    await hooks.get('agent/pre-step')!({ agent: parent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    const request = { sessionId: parent.id, agent: 'codex', prompt: 'review', model: 'other', runInBackground: true }
    assert.equal((await tool.execute({ ...request, prompt: 'tool review' }, { agent: parent })).ok, true)
    const bridge = await dispatchBridgeSubagent(request, deps)
    assert.equal(bridge.ok, true, JSON.stringify(bridge))
    assert.equal((await dispatchDelegateSubagent({ sessionId: parent.id, adapterId: 'codex', prompt: 'direct review' }, deps)).ok, true)
    clearDelegationAuthorization(parent.id)
    assert.equal((await dispatchBridgeSubagent({ ...request, prompt: 'another model' }, deps)).ok, true)
    const selected = { modelId: 'hl/gpt-6.1-sol', effortId: 'max' }
    assert.deepEqual(selections, [selected, selected, selected, { modelId: 'other', effortId: undefined }])
    assert.equal(providers.get('codingns-external-codex')?.capabilities.agentOptions, true)
    assert.deepEqual(routes, [selected.modelId, selected.modelId, selected.modelId, 'other'].map(model => ({
      provider: 'codingns-cli-codex', model,
    })))
    const reviewer = { modelId: 'review-model', effortId: 'low' }
    const role = { adapterId: 'codex', roleSlug: 'reviewer', ...reviewer }
    const plain = { adapterId: 'codex', ...selected }
    const roleDeps = { ...deps, agentRoles: { getCached: () => ({
      ...role, slug: role.roleSlug, name: 'Reviewer', instructions: '', modelId: 'edited-after-submit', effortId: 'medium',
    }) } as never }
    for (const [index, targets] of [[plain, role], [role, plain]].entries()) {
      parent = { id: `mixed-effort-${index}` }
      const mixed = { ...request, sessionId: parent.id }
      const release = setDelegationAuthorization(parent.id, targets)
      try {
        registry.recordDelegatedTargets(parent.id, targets)
        assert.deepEqual(registry.getDelegatedTargets(parent.id), targets)
        const result = await dispatchBridgeSubagent({ ...mixed, role: 'reviewer', prompt: 'bridge review as role' }, roleDeps)
        assert.equal(result.ok, true, JSON.stringify(result))
        assert.equal((await dispatchDelegateSubagent({ sessionId: parent.id, adapterId: 'codex', roleSlug: 'reviewer', prompt: 'review as role' }, roleDeps)).ok, true)
        assert.equal((await dispatchBridgeSubagent(mixed, roleDeps)).ok, true)
        assert.deepEqual(selections.slice(-3), [reviewer, reviewer, selected])
      } finally { release() }
    }
  } finally {
    dispose()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('disabling cliAdapters clears active delegation and prevents in-flight hooks from registering it again', { timeout: 8000 }, async () => {
  const { features, hooks, registry, inputs } = await startHarness()
  const downstream = Promise.withResolvers<void>()
  const catalogEntered = Promise.withResolvers<void>()
  const catalogReleased = Promise.withResolvers<void>()
  let catalogCalls = 0
  const originalCatalog = registry.catalogForUse.bind(registry)
  const preStep = hooks.get('agent/pre-step')!
  const stream = hooks.get('llm/stream')!
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [text(codexCarrier), image] }]
  const enter = () => ({ kind: 'enter', messages })
  const turnSignal = new AbortController().signal
  try {
    await preStep({ agent: { id: 'active-delegation' }, messages, signal: turnSignal }, async () => enter())
    const active = getDelegationAttachmentContext('active-delegation', 'codex')!
    assert.ok(active)
    registry.catalogForUse = async ids => {
      const catalog = await originalCatalog(ids)
      if (++catalogCalls === 2) catalogEntered.resolve()
      await catalogReleased.promise
      return catalog
    }
    const latePreStep = preStep({ agent: { id: 'late-pre-step' }, messages, signal: turnSignal }, async () => {
      await downstream.promise
      return enter()
    })
    const latePreStepCatalog = preStep({ agent: { id: 'late-pre-step-catalog' }, messages }, async () => enter())
    const lateStream = assert.rejects(collect(stream({ sessionId: 'late-stream', messages, signal: turnSignal }, async function* () {
      assert.fail('disabled stream must not reach the provider')
    })), { name: 'AbortError' })
    await catalogEntered.promise
    await features.disable('cliAdapters')
    assert.equal(active.signal.aborted, true)
    assert.equal(turnSignal.aborted, false)
    downstream.resolve()
    catalogReleased.resolve()
    assert.deepEqual(await latePreStep, { kind: 'reject' })
    assert.deepEqual(await latePreStepCatalog, { kind: 'reject' })
    await lateStream
    for (const id of ['active-delegation', 'late-pre-step', 'late-pre-step-catalog', 'late-stream']) {
      assert.equal(hasDelegationAuthorization(id), false)
    }
    assert.deepEqual(inputs, [])
  } finally {
    downstream.resolve()
    catalogReleased.resolve()
    await features.disable('cliAdapters')
  }
})

test('CLI bridge rechecks the turn after waiting for the adapter catalog', { timeout: 8000 }, async () => {
  const { features, nativeSessions, registry } = await startHarness()
  const sessionId = 'delegate-catalog-parent'
  const deps = { agents: { get: () => ({ id: sessionId }) }, nativeSessions }
  const catalogEntered = Promise.withResolvers<void>()
  const catalogReleased = Promise.withResolvers<void>()
  const originalCatalog = registry.catalogForUse.bind(registry)
  registry.catalogForUse = async ids => {
    catalogEntered.resolve()
    await catalogReleased.promise
    return originalCatalog(ids)
  }
  let starts = 0
  setNativeSubagents({ startActivation: async () => { starts += 1; return { childId: 'delegate-test-child-catalog' } } } as never)
  const release = setDelegationAuthorization(sessionId, ['codex'], [image])
  try {
    const pending = dispatchBridgeSubagent({ sessionId, agent: 'codex', prompt: 'old task', runInBackground: true }, deps)
    await catalogEntered.promise
    const nextTurn = setDelegationAuthorization(sessionId, ['dsh'], [file])
    try {
      catalogReleased.resolve()
      const result = await pending
      assert.equal(result.ok, false)
      assert.match(result.error ?? '', /DELEGATE_TARGET_NOT_ALLOWED/u)
      assert.equal(starts, 0)
      assert.deepEqual(getDelegationAttachmentContext(sessionId, 'dsh')?.attachments, [file])
    } finally {
      nextTurn()
    }
  } finally {
    catalogReleased.resolve()
    release()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('turn/end blocks queued starts and lets an admitted background child complete', { timeout: 8000 }, async () => {
  const { features, hooks, sessionListeners, tool } = await startHarness()
  const sessionId = 'delegate-parent-turn-end'
  const childId = 'background-child-turn-end'
  const agent = { id: sessionId }
  const starts: unknown[] = []
  const queueHeld = Promise.withResolvers<void>()
  const queueReleased = Promise.withResolvers<void>()
  let admittedSignal: AbortSignal | undefined
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [text(codexCarrier), image] }]
  const emit = (session: unknown, event: unknown) => {
    for (const listener of sessionListeners) listener(session, event)
  }
  setNativeSubagents({ startActivation: async ({ request, signal }: { request: { prompt: readonly unknown[] }; signal: AbortSignal }) => {
    starts.push(request.prompt)
    admittedSignal = signal
    return { childId, messageId: 'admitted-child-message' }
  } } as never)
  try {
    await hooks.get('agent/pre-step')!({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.equal((await tool.execute({ agent: 'codex', prompt: 'admitted task' }, { agent })).ok, true)
    assert.equal(readNativeSubagentLifecycle(childId)?.status, 'running')
    assert.equal(getDelegationAuthorizationCounts().watchedSessions, 0)

    const hold = enqueueTeamSubagentSelection(sessionId, 'codex', undefined, async () => {
      queueHeld.resolve()
      await queueReleased.promise
    })
    await queueHeld.promise
    const queued = assert.rejects(tool.execute({ agent: 'codex', prompt: 'queued task' }, { agent }), /DELEGATE_AUTHORIZATION_CHANGED/u)
    emit({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal(hasDelegationAuthorization(sessionId), false)
    assert.equal(readNativeSubagentLifecycle(childId)?.status, 'running')
    assert.equal(admittedSignal?.aborted, false)
    queueReleased.resolve()
    await hold
    await queued
    assert.deepEqual(starts, [[text('admitted task'), image]])

    emit({ header: { id: childId } }, { type: 'turn/end', seq: 1, data: { reason: { kind: 'completed' } } })
    assert.equal((await waitNativeSubagentLifecycle(childId, 1000))?.status, 'completed')
  } finally {
    queueReleased.resolve()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('clearing 2000 ordinary sessions retains no authorizations or watchers', async () => {
  const { features, hooks, sessionListeners } = await startHarness()
  const prefix = 'delegate-release-fixture-'
  try {
    for (let index = 0; index < 2000; index++) {
      const agent = { id: `${prefix}${index}` }
      clearDelegationAuthorization(agent.id)
      for (const listener of sessionListeners) {
        listener(agent, { type: 'turn/start' })
        listener(agent, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
      hooks.get('agent/disposed')!({ agent })
    }
    assert.deepEqual(getDelegationAuthorizationCounts(), { authorizations: 0, watchedSessions: 0 })
  } finally {
    await features.disable('cliAdapters')
  }

  const sessionId = `${prefix}0`
  const release = setDelegationAuthorization(sessionId, ['dsh'], [image])
  try {
    const watcher = watchDelegationTurn(sessionId)
    assert.equal(watcher.signal.aborted, false)
    assert.deepEqual(getDelegationAttachmentContext(sessionId, 'dsh')?.attachments, [image])
    assert.deepEqual(getDelegationAuthorizationCounts(), { authorizations: 1, watchedSessions: 1 })
    watcher.dispose()
    assert.deepEqual(getDelegationAuthorizationCounts(), { authorizations: 1, watchedSessions: 0 })
    const pending = watchDelegationTurn(sessionId)
    release()
    assert.equal(watcher.signal.aborted, false)
    assert.equal(pending.signal.aborted, true)
    pending.dispose()
    assert.deepEqual(getDelegationAuthorizationCounts(), { authorizations: 0, watchedSessions: 0 })
  } finally {
    release()
  }
})

test('switching turns cancels an ordinary startActivation awaiting host admission', { timeout: 8000 }, async () => {
  const { features, hooks, tool } = await startHarness()
  const sessionId = 'delegate-during-native-admission'
  const agent = { id: sessionId }
  const entered = Promise.withResolvers<AbortSignal>()
  const admission = Promise.withResolvers<void>()
  let admitted = false
  setNativeSubagents({ startActivation: async ({ signal }: { signal: AbortSignal }) => {
    entered.resolve(signal)
    const rejectOnAbort = () => admission.reject(signal.reason)
    signal.addEventListener('abort', rejectOnAbort, { once: true })
    try {
      await admission.promise
      signal.throwIfAborted()
      admitted = true
      return { childId: 'delegate-test-child-pending-admission' }
    } finally {
      signal.removeEventListener('abort', rejectOnAbort)
    }
  } } as never)
  try {
    assert.equal(hasDelegationAuthorization(sessionId), false)
    const rejected = assert.rejects(tool.execute({ agent: 'codex', prompt: 'pending admission' }, { agent }), /DELEGATE_AUTHORIZATION_CHANGED/u)
    const signal = await entered.promise
    assert.equal(signal.aborted, false)
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [text(`${dshCarrier} use DSH`)] }]
    const nextTurn = hooks.get('agent/pre-step')!({ agent, messages, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.equal(signal.aborted, true)
    await nextTurn
    assert.equal(hasDelegationAuthorization(sessionId), true)
    await rejected
    assert.equal(admitted, false)
  } finally {
    admission.resolve()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('ending the parent turn during provider catalog lookup leaves no child binding', { timeout: 8000 }, async () => {
  const persistedSessionIds = new Set<string>()
  const sessionStore = new CodingNsCliSessionStore({ persistence: {
    async write(records) {
      for (const record of records) persistedSessionIds.add(record.dshSessionId)
    },
  } })
  const { features, registry, sessionListeners } = await startHarness(false, sessionStore)
  const catalogEntered = Promise.withResolvers<void>()
  const catalogReleased = Promise.withResolvers<void>()
  const originalCatalog = registry.catalogForUse.bind(registry)
  registry.catalogForUse = async ids => {
    catalogEntered.resolve()
    await catalogReleased.promise
    return originalCatalog(ids)
  }
  type Provider = Parameters<NonNullable<NativeSubagentService['registerProvider']>>[0]
  const providers = new Map<string, Provider>()
  const dispose = registerNativeTeamSubagentProviders({
    registerProvider: provider => { providers.set(provider.name, provider) },
  })
  const parent = { id: 'provider-catalog-parent' }
  const childId = 'provider-catalog-child'
  const turnWatcher = watchDelegationTurn(parent.id)
  try {
    const provider = providers.get('codingns-external-codex')
    assert.ok(provider)
    const preparationError = provider.prepareContinuable({ sessionId: childId, parent, signal: turnWatcher.signal })
      .then(() => undefined, (error: unknown) => error)
    await catalogEntered.promise
    for (const listener of sessionListeners) {
      listener(parent, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    assert.equal(turnWatcher.signal.aborted, true)
    catalogReleased.resolve()
    const error = await preparationError
    assert.equal(sessionStore.get(childId), undefined)
    assert.equal((await registry.listSessions()).some(record => record.dshSessionId === childId), false)
    assert.equal(persistedSessionIds.has(childId), false)
    assert.equal(error, turnWatcher.signal.reason)
  } finally {
    catalogReleased.resolve()
    turnWatcher.dispose()
    dispose()
    await features.disable('cliAdapters')
  }
})

test('native dispatch rechecks target authorization when its creation queue opens', { timeout: 8000 }, async () => {
  const { features, tool } = await startHarness()
  const sessionId = 'delegate-queue-next-target'
  const agent = { id: sessionId }
  const queueHeld = Promise.withResolvers<void>()
  const queueReleased = Promise.withResolvers<void>()
  const hold = enqueueTeamSubagentSelection(sessionId, 'codex', undefined, async () => {
    queueHeld.resolve()
    await queueReleased.promise
  })
  let starts = 0
  setNativeSubagents({ startActivation: async () => { starts += 1; return { childId: 'delegate-test-child-queued' } } } as never)
  try {
    await queueHeld.promise
    const queued = assert.rejects(tool.execute({ agent: 'codex', prompt: 'queued task' }, { agent }), /DELEGATE_AUTHORIZATION_CHANGED/u)
    const release = setDelegationAuthorization(sessionId, ['dsh'], [image])
    try {
      queueReleased.resolve()
      await hold
      await queued
      assert.equal(starts, 0)
    } finally {
      release()
    }
  } finally {
    queueReleased.resolve()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('ordinary dispatches cannot cross an intervening delegation while waiting for the catalog or queue', { timeout: 8000 }, async () => {
  const { features, hooks, nativeSessions, registry, sessionListeners, tool } = await startHarness()
  const sessionId = 'delegate-between-ordinary-turns'
  const agent = { id: sessionId }
  const deps = { agents: { get: () => agent }, nativeSessions }
  const catalogEntered = Promise.withResolvers<void>()
  const queueHeld = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const originalCatalog = registry.catalogForUse.bind(registry)
  registry.catalogForUse = async ids => {
    if (ids.includes('codex')) {
      catalogEntered.resolve()
      await resume.promise
    }
    return originalCatalog(ids)
  }
  const hold = enqueueTeamSubagentSelection(sessionId, 'codex', undefined, async () => {
    queueHeld.resolve()
    await resume.promise
  })
  const starts: string[] = []
  setNativeSubagents({ startActivation: async ({ label }: { label: string }) => {
    starts.push(label)
    return { childId: `delegate-test-child-aba-${starts.length}` }
  } } as never)
  const preStep = (turn: number, prompt: string) => {
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [text(prompt)] }]
    return hooks.get('agent/pre-step')!({ agent, messages, turn, step: 1 }, async () => ({ kind: 'enter', messages }))
  }
  const endTurn = () => {
    for (const listener of sessionListeners) listener({ id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  try {
    await preStep(1, 'first ordinary turn')
    assert.equal(hasDelegationAuthorization(sessionId), false)
    await queueHeld.promise
    const catalogDispatch = dispatchBridgeSubagent({ sessionId, agent: 'codex', prompt: 'waiting on catalog', runInBackground: true }, deps)
    const queuedDispatch = tool.execute({ agent: 'codex', prompt: 'waiting in queue' }, { agent })
      .then(() => undefined, error => String(error))
    await catalogEntered.promise

    endTurn()
    await preStep(2, `${dshCarrier} delegate only to DSH`)
    assert.equal(hasDelegationAuthorization(sessionId), true)
    await assert.rejects(tool.execute({ agent: 'codex', prompt: 'disallowed in turn two' }, { agent }), /DELEGATE_TARGET_NOT_ALLOWED/u)
    endTurn()
    await preStep(3, 'third ordinary turn')
    assert.equal(hasDelegationAuthorization(sessionId), false)

    resume.resolve()
    await hold
    const [bridgeResult, queuedError] = await Promise.all([catalogDispatch, queuedDispatch])
    assert.deepEqual(starts, [])
    assert.equal(bridgeResult.ok, false)
    assert.match(bridgeResult.error ?? '', /DELEGATE_TARGET_NOT_ALLOWED/u)
    assert.match(queuedError ?? '', /DELEGATE_AUTHORIZATION_CHANGED/u)
    assert.equal((await tool.execute({ agent: 'codex', prompt: 'fresh ordinary dispatch' }, { agent })).ok, true)
    assert.deepEqual(starts, ['fresh ordinary dispatch'])
  } finally {
    resume.resolve()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})

test('a queued child start cannot carry an expired turn attachment into the next turn', { timeout: 5000 }, async () => {
  const parentId = 'delegate-attachments-queued'
  const parent = { id: parentId }
  const controller = new AbortController()
  const release = setDelegationAuthorization(parentId, ['dsh'], [image], controller.signal)
  const firstStarted = Promise.withResolvers<void>()
  const firstFinished = Promise.withResolvers<{ childId: string; messageId: string }>()
  const sessions = {
    available: true, subscribe: () => () => undefined,
    get: () => completedChild, controller: nativeModelCatalog,
  } as never
  const deps = { agents: { get: () => parent }, nativeSessions: sessions }
  const prompts: unknown[] = []
  setNativeSubagents({ startContinuable: async (spec: { request: { prompt: unknown }; signal: AbortSignal }) => {
    prompts.push(spec.request.prompt)
    firstStarted.resolve()
    await firstFinished.promise
    spec.signal.throwIfAborted()
    return { childId: 'queued-attachment-child', messageId: 'child-message' }
  } } as never)
  try {
    const first = dispatchDelegateSubagent({ sessionId: parentId, adapterId: 'dsh', prompt: 'first task' }, deps)
    await firstStarted.promise
    const second = dispatchDelegateSubagent({ sessionId: parentId, adapterId: 'dsh', prompt: 'second task' }, deps)
    controller.abort(new Error('parent cancelled'))
    firstFinished.resolve({ childId: 'queued-attachment-child', messageId: 'child-message' })
    for (const result of await Promise.all([first, second])) {
      assert.equal(result.ok, false)
      assert.match(result.error ?? '', /parent cancelled/u)
    }
    assert.deepEqual(prompts, [[text('first task'), image]])
    assert.equal((await dispatchDelegateSubagent({ sessionId: parentId, adapterId: 'dsh', prompt: 'second task' }, deps)).ok, true)
    assert.deepEqual(prompts[1], [text('second task')])
  } finally {
    firstFinished.resolve({ childId: 'queued-attachment-child', messageId: 'child-message' })
    release()
    setNativeSubagents(undefined)
  }
})

test('the external driver receives attachments from both native start APIs and parent relay messages', async () => {
  const { features, hooks, inputs, registry, tool } = await startHarness()
  const parentId = 'delegate-start-parent'
  const release = setDelegationAuthorization(parentId, ['codex'], [image, file])
  const childTurn = async (sessionId: string, source: object, content: readonly unknown[]) => {
    registry.setSession(sessionId, { adapterId: 'codex', origin: 'subagent', parentSessionId: parentId })
    const messages = [{ id: 'child-message', role: 'user', source, content }]
    const decision = await hooks.get('agent/pre-step')!({ agent: { id: sessionId }, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
    assert.deepEqual(decision.messages, messages)
    await collect(hooks.get('llm/stream')!({ sessionId, messages: decision.messages }, async function* () {
      assert.fail('external child must use the registered driver')
    }))
  }
  try {
    for (const api of ['startActivation', 'startContinuable']) {
      const childId = `delegate-test-child-${api}`
      const instruction = `inspect the screenshot via ${api}`
      setNativeSubagents({ [api]: async ({ request: { prompt } }: { request: { prompt: readonly unknown[] } }) => {
        assert.deepEqual(prompt, [text(instruction), image, file])
        await childTurn(childId, { kind: 'user' }, prompt)
        return { childId, messageId: 'child-message' }
      } } as never)
      const result = await tool.execute({ agent: 'codex', prompt: instruction }, { agent: { id: parentId } })
      assert.equal(result.childSessionId, childId)
    }
    await childTurn('delegate-test-child-relay', { kind: 'agent-message', form: 'relay', senderSessionId: parentId },
      [text('Agent parent sent a message: '), text('inspect the screenshot via relay'), image, file])
    assert.deepEqual(inputs.map(input => input.attachments), [resolvedAttachments, resolvedAttachments, resolvedAttachments])
    for (const [index, shape] of ['startActivation', 'startContinuable', 'relay'].entries()) {
      assert.ok(inputs[index]?.prompt.includes(`inspect the screenshot via ${shape}`))
    }
  } finally {
    release()
    setNativeSubagents(undefined)
    await features.disable('cliAdapters')
  }
})
