import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { CodingNsAgentEvent, CodingNsCliAttachment, CodingNsCliTurnInput } from '../src/shared/contracts/cli-adapter.js'
import type { CodingNsCliDriver } from '../src/host/cli-adapters/driver.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { PiAgentDriver, PI_NO_ACTIVE_TURN_CODE } from '../src/host/cli-adapters/pi-driver.js'
import { OpenCodeDriver } from '../src/host/cli-adapters/opencode-driver.js'
import { KimiCliDriver } from '../src/host/cli-adapters/kimi-driver.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { FeatureRegistry } from '../src/features/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import type { CodingNsNativeSessionBridge } from '../src/host/native-session-bridge.js'

interface FakeRpcProcess {
  readonly child: EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    killed: boolean
    kill: () => boolean
  }
  readonly received: Array<Record<string, unknown>>
  send(message: Record<string, unknown>): void
}

function createFakePiProcess(): FakeRpcProcess {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    killed: false,
    kill() {
      child.killed = true
      child.emit('exit', 0, null)
      return true
    },
  })
  const received: Array<Record<string, unknown>> = []
  let buffer = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    buffer += chunk
    while (true) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      const parsed = JSON.parse(line) as Record<string, unknown>
      received.push(parsed)
      const id = parsed.id
      const type = parsed.type
      if (type === 'get_state') {
        stdout.write(`${JSON.stringify({ type: 'response', id, command: 'get_state', success: true, data: { sessionId: 'pi-session-1' } })}\n`)
      } else if (type === 'get_session_stats') {
        stdout.write(`${JSON.stringify({ type: 'response', id, command: 'get_session_stats', success: true, data: {} })}\n`)
      } else if (type === 'steer' || type === 'clear_queue' || type === 'abort') {
        stdout.write(`${JSON.stringify({ type: 'response', id, command: type, success: true, data: { disposition: 'queued' } })}\n`)
      } else if (type === 'prompt') {
        stdout.write(`${JSON.stringify({ type: 'response', id, command: 'prompt', success: true, data: { disposition: 'started' } })}\n`)
      }
    }
  })
  return {
    child,
    received,
    send(message) {
      stdout.write(`${JSON.stringify(message)}\n`)
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('waitFor timed out')
}

test('PiAgentDriver forwards user steer at step-boundary and resumes the same RPC stream', async () => {
  const proc = createFakePiProcess()
  const driver = new PiAgentDriver({
    binaries: ['pi'],
    spawnSync: (() => ({ status: 0, stdout: 'pi 1.5.0', stderr: '' })) as never,
    spawn: (() => proc.child) as never,
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    const firstTurn = registry.execute({
      adapterId: 'pi',
      sessionId: 'pi-step-steer',
      splitToolSteps: true,
      messages: [{ id: 'msg-1', role: 'user', content: '先跑工具再继续原任务', source: { kind: 'user', rpcId: 'rpc-1' } }],
      prompt: '先跑工具再继续原任务',
    })
    const step1Promise = (async () => {
      const collected: CodingNsAgentEvent[] = []
      for await (const event of firstTurn) {
        collected.push(event)
        if (event.type === 'step-boundary') break
      }
      return collected
    })()

    await waitFor(() => proc.received.some((m) => m.type === 'prompt'))
    proc.send({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: { command: 'sleep 1' } })
    proc.send({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash', result: 'ok', isError: false })
    const step1 = await step1Promise
    assert.equal(step1.at(-1)?.type, 'step-boundary')

    const step2Events: CodingNsAgentEvent[] = []
    const step2Promise = (async () => {
      for await (const event of registry.execute({
        adapterId: 'pi',
        sessionId: 'pi-step-steer',
        splitToolSteps: true,
        messages: [
          { id: 'msg-1', role: 'user', content: '先跑工具再继续原任务', source: { kind: 'user', rpcId: 'rpc-1' } },
          { id: 'msg-2', role: 'user', content: '立刻转向只回复 STEER_OK', source: { kind: 'user', rpcId: 'rpc-2' } },
        ],
        prompt: '立刻转向只回复 STEER_OK',
      })) {
        step2Events.push(event)
      }
    })()

    await waitFor(() => proc.received.some((m) => m.type === 'steer'))
    const steerCalls = proc.received.filter((m) => m.type === 'steer')
    assert.equal(steerCalls.length, 1)
    assert.equal(steerCalls[0]?.message, '立刻转向只回复 STEER_OK')

    proc.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'STEER_OK' } })
    proc.send({ type: 'agent_settled' })
    await step2Promise

    assert.equal(proc.received.filter((m) => m.type === 'prompt').length, 1, '应复用同一 Pi RPC 回合而非重新发 prompt')
    assert.ok(step2Events.some((e) => e.type === 'text-delta' && e.text === 'STEER_OK'))
    assert.equal(step2Events.at(-1)?.type, 'finish')
  } finally {
    await registry.dispose()
  }
})

test('PiAgentDriver live steer during active tool executes before tool completion and deduplicates at step-boundary', async () => {
  const proc = createFakePiProcess()
  const driver = new PiAgentDriver({
    binaries: ['pi'],
    spawnSync: (() => ({ status: 0, stdout: 'pi 1.5.0', stderr: '' })) as never,
    spawn: (() => proc.child) as never,
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    const step1Promise = (async () => {
      const collected: CodingNsAgentEvent[] = []
      for await (const event of registry.execute({
        adapterId: 'pi',
        sessionId: 'pi-live-steer',
        splitToolSteps: true,
        messages: [{ id: 'msg-1', role: 'user', content: '原任务', source: { kind: 'user', rpcId: 'rpc-1' } }],
        prompt: '原任务',
      })) {
        collected.push(event)
        if (event.type === 'step-boundary') break
      }
      return collected
    })()

    await waitFor(() => proc.received.some((m) => m.type === 'prompt'))
    assert.equal(registry.canDeliverLiveSteer('pi-live-steer'), false, '无活跃工具时不提前抢跑')

    proc.send({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash', args: { command: 'sleep 5' } })
    await waitFor(() => registry.canDeliverLiveSteer('pi-live-steer'))

    const delivered = await registry.deliverLiveSteer('pi-live-steer', 'msg-steer-1', async () => ({
      prompt: '工具中途插队转向',
    }))
    assert.equal(delivered, true)
    assert.equal(proc.received.filter((m) => m.type === 'steer').length, 1, '工具完成前即已实时发送 steer')

    proc.send({ type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash', result: 'done', isError: false })
    const step1 = await step1Promise
    assert.equal(step1.at(-1)?.type, 'step-boundary')

    const step2Events: CodingNsAgentEvent[] = []
    const step2Promise = (async () => {
      for await (const event of registry.execute({
        adapterId: 'pi',
        sessionId: 'pi-live-steer',
        splitToolSteps: true,
        messages: [
          { id: 'msg-1', role: 'user', content: '原任务', source: { kind: 'user', rpcId: 'rpc-1' } },
          { id: 'msg-steer-1', role: 'user', content: '工具中途插队转向', source: { kind: 'user', rpcId: 'rpc-steer-1' } },
        ],
        prompt: '工具中途插队转向',
      })) {
        step2Events.push(event)
      }
    })()

    proc.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '已按插队执行' } })
    proc.send({ type: 'agent_settled' })
    await step2Promise

    assert.equal(proc.received.filter((m) => m.type === 'steer').length, 1, 'step-boundary 必须按 messageKey 去重，不能重复发 steer')
    assert.ok(step2Events.some((e) => e.type === 'text-delta' && e.text === '已按插队执行'))
  } finally {
    await registry.dispose()
  }
})

test('PiAgentDriver idle-race steer falls back cleanly to a fresh executeTurn without stranding the queue', async () => {
  const proc = createFakePiProcess()
  const driver = new PiAgentDriver({
    binaries: ['pi'],
    spawnSync: (() => ({ status: 0, stdout: 'pi 1.5.0', stderr: '' })) as never,
    spawn: (() => proc.child) as never,
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    const step1Promise = (async () => {
      const collected: CodingNsAgentEvent[] = []
      for await (const event of registry.execute({
        adapterId: 'pi',
        sessionId: 'pi-idle-race',
        splitToolSteps: true,
        messages: [{ id: 'm1', role: 'user', content: '第一轮', source: { kind: 'user' } }],
        prompt: '第一轮',
      })) {
        collected.push(event)
        if (event.type === 'step-boundary') break
      }
      return collected
    })()

    await waitFor(() => proc.received.some((m) => m.type === 'prompt'))
    proc.send({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' })
    proc.send({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: 'ok' })
    await step1Promise

    // 模拟在 step-boundary 切换瞬间 Pi 已经自然结束（agent_settled），变为 idle
    proc.send({ type: 'agent_settled' })
    await new Promise((resolve) => setTimeout(resolve, 20))

    // 直接对已结束的 Pi 调 steer 必须拒绝并给出可识别的 NO_ACTIVE_TURN 码
    await assert.rejects(
      driver.steer('pi-idle-race', '迟到插话'),
      (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: unknown }).code === PI_NO_ACTIVE_TURN_CODE,
    )

    // Registry 收到该错误后应自动放弃旧迭代器，以新 prompt 重开回合
    const step2Events: CodingNsAgentEvent[] = []
    const step2Promise = (async () => {
      for await (const event of registry.execute({
        adapterId: 'pi',
        sessionId: 'pi-idle-race',
        splitToolSteps: true,
        messages: [
          { id: 'm1', role: 'user', content: '第一轮', source: { kind: 'user' } },
          { id: 'm2', role: 'user', content: '兜底新回合插话', source: { kind: 'user' } },
        ],
        prompt: '兜底新回合插话',
      })) {
        step2Events.push(event)
      }
    })()

    await waitFor(() => proc.received.filter((m) => m.type === 'prompt').length === 2)
    assert.equal(proc.received.filter((m) => m.type === 'steer').length, 0, 'idle 状态下不得向 Pi 发裸 steer')
    assert.equal(proc.received.filter((m) => m.type === 'prompt')[1]?.message, '兜底新回合插话')

    proc.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '兜底成功' } })
    proc.send({ type: 'agent_settled' })
    await step2Promise
    assert.ok(step2Events.some((e) => e.type === 'text-delta' && e.text === '兜底成功'))
  } finally {
    await registry.dispose()
  }
})

test('Non-steer segmented external agents (Claude/OpenCode/ACP/Grok/CommandCode) cancel old segment and restart with new steer prompt while preserving providerSessionId', async () => {
  const cases = [
    { name: 'tool-split (Claude/OpenCode/ACP/Qoder/CodeBuddy/Antigravity)', mode: 'tool-split' as const },
    { name: 'stream-split (Grok)', mode: 'stream-split' as const },
    { name: 'driver-segmented (CommandCode legacy)', mode: 'driver-segmented' as const },
  ]

  for (const scenario of cases) {
    const prompts: Array<{ prompt: string; providerSessionId?: string; resumeSegmentedTurn?: boolean }> = []
    let closedOld = 0
    let interrupted = 0
    let discarded = 0
    const fakeDriver: CodingNsCliDriver = {
      descriptor: { id: `ext-${scenario.mode}`, name: scenario.name, protocol: 'stream-json', capabilities: ['stream', 'resume', 'interrupt', 'tool-events'] },
      ...(scenario.mode === 'tool-split' ? { supportsToolStepSplitting: true } : {}),
      ...(scenario.mode === 'stream-split' ? { supportsStreamStepSplitting: true } : {}),
      ...(scenario.mode === 'driver-segmented' ? { supportsSegmentedTurns: true } : {}),
      async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
      async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
      discardSegmentedTurn() { discarded += 1 },
      async interrupt() { interrupted += 1 },
      async *executeTurn(turnInput: CodingNsCliTurnInput) {
        prompts.push({
          prompt: turnInput.prompt,
          ...(turnInput.providerSessionId === undefined ? {} : { providerSessionId: turnInput.providerSessionId }),
          ...(turnInput.resumeSegmentedTurn === undefined ? {} : { resumeSegmentedTurn: turnInput.resumeSegmentedTurn }),
        })
        if (prompts.length === 1) {
          try {
            yield { type: 'session-binding', providerSessionId: `prov-${scenario.mode}-1` }
            if (scenario.mode === 'tool-split') {
              yield { type: 'tool-event', toolName: 'bash', callId: 'c1', status: 'completed', output: 'step1' }
              yield { type: 'text-delta', text: '不应该被继续执行的旧任务正文' }
            } else {
              yield { type: 'text-delta', text: '第一段输出' }
              yield { type: 'step-boundary' }
              yield { type: 'text-delta', text: '不应该被继续执行的旧任务正文' }
            }
            yield { type: 'finish', reason: 'stop' }
          } finally {
            closedOld += 1
          }
          return
        }
        yield { type: 'text-delta', text: `已转向:${turnInput.prompt}` }
        yield { type: 'finish', reason: 'stop' }
      },
    }

    const registry = new CodingNsCliAdapterRegistry([fakeDriver])
    try {
      const step1: CodingNsAgentEvent[] = []
      for await (const event of registry.execute({
        adapterId: fakeDriver.descriptor.id,
        sessionId: 's-ext',
        splitToolSteps: true,
        messages: [{ id: 'u1', role: 'user', content: '原任务', source: { kind: 'user' } }],
        prompt: '原任务',
      })) {
        step1.push(event)
        if (event.type === 'step-boundary') break
      }
      assert.equal(step1.at(-1)?.type, 'step-boundary', scenario.name)

      // 即使新插话文案相同，只要 messageKey 不同也必须识别为新插话；这里测不同新指令
      const step2: CodingNsAgentEvent[] = []
      for await (const event of registry.execute({
        adapterId: fakeDriver.descriptor.id,
        sessionId: 's-ext',
        splitToolSteps: true,
        messages: [
          { id: 'u1', role: 'user', content: '原任务', source: { kind: 'user' } },
          { id: 'u2', role: 'user', content: '立刻改做新任务', source: { kind: 'user' } },
        ],
        prompt: '立刻改做新任务',
      })) {
        step2.push(event)
      }

      assert.equal(interrupted, 1, `${scenario.name}: 必须调用 driver.interrupt 中止旧回合`)
      if (scenario.mode === 'driver-segmented') {
        assert.equal(discarded, 1, `${scenario.name}: 驱动自行分段时必须调用 discardSegmentedTurn`)
      } else {
        assert.equal(closedOld, 1, `${scenario.name}: 必须关闭旧迭代器释放子进程/流`)
      }
      assert.equal(prompts.length, 2, `${scenario.name}: 必须启动新回合执行插队指令`)
      assert.equal(prompts[1]?.prompt, '立刻改做新任务')
      assert.equal(prompts[1]?.providerSessionId, `prov-${scenario.mode}-1`, `${scenario.name}: 新回合必须继承首轮绑定的 providerSessionId`)
      assert.equal(prompts[1]?.resumeSegmentedTurn, false)
      assert.ok(step2.some((e) => e.type === 'text-delta' && e.text === '已转向:立刻改做新任务'))
      assert.ok(!step2.some((e) => e.type === 'text-delta' && e.text.includes('不应该被继续执行')))
    } finally {
      await registry.dispose()
    }
  }
})

test('Same-text steer with distinct message id triggers steering while internal step notice does not', async () => {
  const steers: string[] = []
  const fakeDriver: CodingNsCliDriver = {
    descriptor: { id: 'pi-like', name: 'Pi Like', protocol: 'json-rpc', capabilities: ['stream', 'steer'] },
    supportsToolStepSplitting: true,
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    steer(_sessionId: string, prompt: string) { steers.push(prompt) },
    async *executeTurn() {
      yield { type: 'tool-event', toolName: 'bash', callId: 'c1', status: 'completed' }
      yield { type: 'tool-event', toolName: 'bash', callId: 'c2', status: 'completed' }
      yield { type: 'text-delta', text: 'done' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const registry = new CodingNsCliAdapterRegistry([fakeDriver])
  try {
    // Step 1
    for await (const event of registry.execute({
      adapterId: 'pi-like',
      sessionId: 's-same-text',
      splitToolSteps: true,
      messages: [{ id: 'u-1', role: 'user', content: '继续', source: { kind: 'user' } }],
      prompt: '继续',
    })) {
      if (event.type === 'step-boundary') break
    }
    // Step 2: 内部 step notice，不得触发 steer
    for await (const event of registry.execute({
      adapterId: 'pi-like',
      sessionId: 's-same-text',
      splitToolSteps: true,
      messages: [
        { id: 'u-1', role: 'user', content: '继续', source: { kind: 'user' } },
        { id: 'codingns-external-step-1', role: 'user', content: 'The external tool has finished. Continue the current task.', source: { kind: 'model-selection', form: 'notice' } },
      ],
      prompt: 'The external tool has finished. Continue the current task.',
    })) {
      if (event.type === 'step-boundary') break
    }
    assert.deepEqual(steers, [], '内部 step notice 不得误触发 steer')

    // Step 3: 文案仍为“继续”，但 message.id 是全新用户消息 u-2，必须触发 steer
    for await (const _event of registry.execute({
      adapterId: 'pi-like',
      sessionId: 's-same-text',
      splitToolSteps: true,
      messages: [
        { id: 'u-1', role: 'user', content: '继续', source: { kind: 'user' } },
        { id: 'u-2', role: 'user', content: '继续', source: { kind: 'user' } },
      ],
      prompt: '继续',
    })) { /* consume */ }
    assert.deepEqual(steers, ['继续'])
  } finally {
    await registry.dispose()
  }
})

test('ZCode stream-split does not pre-deliver live steer during tools, and falls back if steer reports no active turn', async () => {
  const prompts: string[] = []
  let failSteer = true
  const zcode: CodingNsCliDriver = {
    descriptor: { id: 'zcode', name: 'ZCode', protocol: 'json-rpc', capabilities: ['stream', 'steer'] },
    supportsStreamStepSplitting: true,
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    steer() {
      if (failSteer) throw new Error('ZCode 没有可插话的前台回合')
    },
    async *executeTurn(turnInput) {
      prompts.push(turnInput.prompt)
      if (prompts.length === 1) {
        yield { type: 'tool-event', toolName: 'bash', callId: 't1', status: 'running' }
        yield { type: 'tool-event', toolName: 'bash', callId: 't1', status: 'completed' }
        yield { type: 'step-boundary' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      yield { type: 'text-delta', text: `zcode-new:${turnInput.prompt}` }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const registry = new CodingNsCliAdapterRegistry([zcode])
  try {
    let sawToolRunning = false
    for await (const event of registry.execute({
      adapterId: 'zcode',
      sessionId: 's-zcode',
      splitToolSteps: true,
      messages: [{ id: 'z1', role: 'user', content: '旧任务', source: { kind: 'user' } }],
      prompt: '旧任务',
    })) {
      if (event.type === 'tool-event' && event.status === 'running') {
        sawToolRunning = true
        assert.equal(registry.canDeliverLiveSteer('s-zcode'), false, 'ZCode 走 step-boundary steer，不得抢跑绕过 step-boundary')
      }
      if (event.type === 'step-boundary') break
    }
    assert.equal(sawToolRunning, true)

    const step2: CodingNsAgentEvent[] = []
    for await (const event of registry.execute({
      adapterId: 'zcode',
      sessionId: 's-zcode',
      splitToolSteps: true,
      messages: [
        { id: 'z1', role: 'user', content: '旧任务', source: { kind: 'user' } },
        { id: 'z2', role: 'user', content: '新插话', source: { kind: 'user' } },
      ],
      prompt: '新插话',
    })) {
      step2.push(event)
    }
    assert.deepEqual(prompts, ['旧任务', '新插话'])
    assert.ok(step2.some((e) => e.type === 'text-delta' && e.text === 'zcode-new:新插话'))
  } finally {
    failSteer = false
    await registry.dispose()
  }
})

test('OpenCode V2 sends /interrupt when a suspended tool-split iterator is closed early for steering', { timeout: 5_000 }, async () => {
  const requests: Array<{ url: string; method: string }> = []
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined
  let sseEnded = false
  const encoder = new TextEncoder()
  const model = { id: 'alias/review', modelID: 'upstream-model', providerID: 'custom', name: '代码模型', enabled: true, variants: [{ id: 'none' }], limit: { context: 200 } }
  const provider = { id: 'custom', name: '自定义提供商', activation: 'enabled' }
  const emitSse = (type: string, data: Record<string, unknown> = {}): void => {
    if (!sseEnded) sseController?.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'evt_test', type, data })}\n\n`))
  }
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input)
    const parsedUrl = new URL(url)
    const path = parsedUrl.pathname
    const method = init?.method ?? 'GET'
    requests.push({ url, method })
    if (path === '/api/info') {
      return new Response(JSON.stringify({ version: '2.0.24', pid: 123, urls: [], paths: { tmp: '/tmp' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (path === '/api/model/default') {
      return new Response(JSON.stringify({ data: model }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (path === '/api/model') {
      return new Response(JSON.stringify({ data: [model] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (path === '/api/provider') {
      return new Response(JSON.stringify({ data: [provider] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (path === '/api/session' && method === 'POST') {
      return new Response(JSON.stringify({ data: { id: 'oc-v2-session-1' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (path === '/api/event') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          sseController = controller
          sseEnded = false
          emitSse('server.connected')
          init?.signal?.addEventListener('abort', () => {
            if (!sseEnded) {
              sseEnded = true
              controller.error(init.signal?.reason)
            }
          }, { once: true })
        },
        cancel() { sseEnded = true },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (path.endsWith('/prompt') || path.endsWith('/interrupt') || path.endsWith('/model')) {
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const driver = new OpenCodeDriver({
    serverUrls: ['http://127.0.0.1:19999'],
    fetch: fetchMock,
    spawnSync: (() => ({ status: 1, stdout: '', stderr: '' })) as never,
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  try {
    const step1Promise = (async () => {
      const collected: CodingNsAgentEvent[] = []
      for await (const event of registry.execute({
        adapterId: 'opencode',
        sessionId: 'oc-steer-session',
        splitToolSteps: true,
        cwd: '/tmp/oc-test',
        messages: [{ id: 'm1', role: 'user', content: '先跑工具', source: { kind: 'user' } }],
        prompt: '先跑工具',
      })) {
        collected.push(event)
        if (event.type === 'step-boundary') break
      }
      return collected
    })()

    await waitFor(() => requests.some((r) => r.url.endsWith('/api/session/oc-v2-session-1/prompt')))
    emitSse('session.tool.success', {
      sessionID: 'oc-v2-session-1',
      callID: 'call-1',
      tool: 'bash',
      input: { command: 'ls' },
      output: 'a.txt',
    })
    emitSse('session.step.ended', { sessionID: 'oc-v2-session-1' })
    const step1 = await step1Promise
    assert.equal(step1.at(-1)?.type, 'step-boundary')

    // Step 2: 用户插队新指令，应关闭旧 SSE 并发 /interrupt，随后用同一 oc-v2-session-1 发新 prompt
    const step2Promise = (async () => {
      const collected: CodingNsAgentEvent[] = []
      for await (const event of registry.execute({
        adapterId: 'opencode',
        sessionId: 'oc-steer-session',
        splitToolSteps: true,
        cwd: '/tmp/oc-test',
        messages: [
          { id: 'm1', role: 'user', content: '先跑工具', source: { kind: 'user' } },
          { id: 'm2', role: 'user', content: '转向新方向', source: { kind: 'user' } },
        ],
        prompt: '转向新方向',
      })) {
        collected.push(event)
      }
      return collected
    })()

    await waitFor(() => requests.filter((r) => r.url.endsWith('/api/session/oc-v2-session-1/prompt')).length === 2)
    assert.ok(requests.some((r) => r.url.endsWith('/api/session/oc-v2-session-1/interrupt')), '中止旧分段时必须向 OpenCode V2 发送 /interrupt')
    emitSse('session.execution.succeeded', { sessionID: 'oc-v2-session-1' })
    await step2Promise
  } finally {
    await registry.dispose()
  }
})

test('KimiCliDriver does not advertise unimplemented steer capability', () => {
  const kimi = new KimiCliDriver()
  assert.equal((kimi.descriptor.capabilities as readonly string[]).includes('steer'), false)
})

test('CLI feature forwards native agent/inbox/spliced next-step user steer live during tool execution and ignores plugin notices', async () => {
  const steers: Array<{ prompt: string; attachments?: readonly CodingNsCliAttachment[] }> = []
  let finishTool!: () => void
  const toolGate = new Promise<void>((resolve) => { finishTool = resolve })
  const fakePi: CodingNsCliDriver = {
    descriptor: { id: 'pi', name: 'Pi Agent', protocol: 'json-rpc', capabilities: ['stream', 'steer', 'tool-events'] },
    supportsToolStepSplitting: true,
    async detect() { return { installed: true, version: '1.5.0', command: 'pi' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    steer(_sessionId, prompt, attachments) {
      steers.push({ prompt, ...(attachments === undefined ? {} : { attachments }) })
    },
    async *executeTurn() {
      yield { type: 'tool-event', toolName: 'bash', callId: 'c-live', status: 'running' }
      await toolGate
      yield { type: 'tool-event', toolName: 'bash', callId: 'c-live', status: 'completed', output: 'done' }
      yield { type: 'text-delta', text: '转向回复' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const registry = new CodingNsCliAdapterRegistry([fakePi])
  registry.setSession('s-feature-live', { adapterId: 'pi' })

  let onNativeEvent: ((session: unknown, event: unknown) => void) | undefined
  const nativeSessions: CodingNsNativeSessionBridge = {
    available: true,
    supportsEvents: true,
    store: undefined,
    controller: undefined,
    get(id: string) { return id === 's-feature-live' ? { id } : undefined },
    list() { return [] },
    async listRemote() { return [] },
    async ensure(id) { return id },
    async flush() {},
    subscribe(handlers) {
      onNativeEvent = handlers.onEvent
      return () => { onNativeEvent = undefined }
    },
  }
  const rpc = new CodingNsRpcTable()
  const features = new FeatureRegistry({ rpc, nativeSessions } as never)
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    const step1Promise = (async () => {
      for await (const event of registry.execute({
        adapterId: 'pi',
        sessionId: 's-feature-live',
        splitToolSteps: true,
        messages: [{ id: 'm1', role: 'user', content: '原任务', source: { kind: 'user', rpcId: 'r1' } }],
        prompt: '原任务',
      })) {
        if (event.type === 'step-boundary') break
      }
    })()

    await waitFor(() => registry.canDeliverLiveSteer('s-feature-live'))

    // 1) 插件/内部 notice 放入 next-step 不得误发给驱动
    onNativeEvent?.({ id: 's-feature-live' }, {
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-step',
        inserted: [{ id: 'notice-1', role: 'user', content: [{ type: 'text', text: 'internal notice' }], source: { kind: 'model-selection', form: 'notice' } }],
      },
    })
    // 2) next-turn 排队消息不得触发 steer
    onNativeEvent?.({ id: 's-feature-live' }, {
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-turn',
        inserted: [{ id: 'queued-1', role: 'user', content: [{ type: 'text', text: '排队消息' }], source: { kind: 'user', rpcId: 'r-q1' } }],
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(steers, [])

    // 3) 真实用户 next-step 插话立即实时送达驱动
    onNativeEvent?.({ id: 's-feature-live' }, {
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-step',
        inserted: [{ id: 'steer-live-1', role: 'user', content: [{ type: 'text', text: '立即转向新方案' }], source: { kind: 'user', rpcId: 'r-s1' } }],
      },
    })
    await waitFor(() => steers.length === 1)
    assert.equal(steers[0]?.prompt, '立即转向新方案')

    // 工具完成后到达 step-boundary，下一步带同一 message.id 必须去重不再重复 steer
    finishTool()
    await step1Promise
    const step2: CodingNsAgentEvent[] = []
    for await (const event of registry.execute({
      adapterId: 'pi',
      sessionId: 's-feature-live',
      splitToolSteps: true,
      messages: [
        { id: 'm1', role: 'user', content: '原任务', source: { kind: 'user', rpcId: 'r1' } },
        { id: 'steer-live-1', role: 'user', content: '立即转向新方案', source: { kind: 'user', rpcId: 'r-s1' } },
      ],
      prompt: '立即转向新方案',
    })) {
      step2.push(event)
    }
    assert.equal(steers.length, 1, '已实时透传的插话在 step-boundary 不得重复发送')
    assert.ok(step2.some((e) => e.type === 'text-delta' && e.text === '转向回复'))
  } finally {
    await features.dispose('cliAdapters')
    await registry.dispose()
  }
})

test('PiAgentDriver steer forwards image attachments and clears idle queue if agent_settled lands mid-flight', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-steer-attach-'))
  const imgPath = join(dir, 'sample.png')
  writeFileSync(imgPath, Buffer.from('89504e470d0a1a0a', 'hex'))

  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    killed: false,
    kill() { child.killed = true; child.emit('exit', 0, null); return true },
  })
  const received: Array<Record<string, unknown>> = []
  let buffer = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    buffer += chunk
    while (true) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      const parsed = JSON.parse(line) as Record<string, unknown>
      received.push(parsed)
      const id = parsed.id
      const type = parsed.type
      if (type === 'get_state') {
        stdout.write(`${JSON.stringify({ type: 'response', id, command: 'get_state', success: true, data: { sessionId: 'pi-img-1' } })}\n`)
      } else if (type === 'get_session_stats' || type === 'clear_queue' || type === 'prompt') {
        stdout.write(`${JSON.stringify({ type: 'response', id, command: type, success: true, data: { disposition: 'started' } })}\n`)
      } else if (type === 'steer') {
        // 模拟 steer 请求飞行途中 Pi 恰好发出 agent_settled，再返回 steer 响应
        stdout.write(`${JSON.stringify({ type: 'agent_settled' })}\n`)
        setTimeout(() => {
          stdout.write(`${JSON.stringify({ type: 'response', id, command: 'steer', success: true, data: { disposition: 'queued' } })}\n`)
        }, 15)
      }
    }
  })

  const driver = new PiAgentDriver({
    binaries: ['pi'],
    spawnSync: (() => ({ status: 0, stdout: 'pi 1.5.0', stderr: '' })) as never,
    spawn: (() => child) as never,
  })
  try {
    const turnPromise = (async () => {
      for await (const _event of driver.executeTurn({
        sessionId: 'pi-midflight',
        messages: [],
        prompt: '初始任务',
      })) { /* consume */ }
    })()

    await waitFor(() => received.some((m) => m.type === 'prompt'))
    await assert.rejects(
      driver.steer('pi-midflight', '看这张图', [{ kind: 'image', path: imgPath, mimeType: 'image/png', name: 'sample.png' }]),
      (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: unknown }).code === PI_NO_ACTIVE_TURN_CODE,
    )
    await turnPromise

    const steerMsg = received.find((m) => m.type === 'steer')
    assert.ok(steerMsg, '应发出 steer 请求')
    assert.ok(Array.isArray(steerMsg.images) && steerMsg.images.length === 1, 'steer 必须透传图片附件')
    assert.ok(received.some((m) => m.type === 'clear_queue'), '飞行中撞上 agent_settled 时必须调用 clear_queue 清理滞留队列')
  } finally {
    driver.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Driver-segmented steer-capable adapter (Codex pattern) receives steerAlreadyDelivered after live steer to prevent duplicate steer', async () => {
  const liveSteers: string[] = []
  const resumeCalls: Array<{ resumeSegmentedTurn?: boolean; steerAlreadyDelivered?: boolean; prompt: string }> = []
  let finishTool!: () => void
  const toolGate = new Promise<void>((resolve) => { finishTool = resolve })
  const codexLike: CodingNsCliDriver = {
    descriptor: { id: 'codex-like', name: 'Codex Like', protocol: 'json-rpc', capabilities: ['stream', 'steer'] },
    supportsSegmentedTurns: true,
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    steer(_sessionId, prompt) { liveSteers.push(prompt) },
    async *executeTurn(turnInput) {
      resumeCalls.push({
        ...(turnInput.resumeSegmentedTurn === undefined ? {} : { resumeSegmentedTurn: turnInput.resumeSegmentedTurn }),
        ...(turnInput.steerAlreadyDelivered === undefined ? {} : { steerAlreadyDelivered: turnInput.steerAlreadyDelivered }),
        prompt: turnInput.prompt,
      })
      if (turnInput.resumeSegmentedTurn !== true) {
        yield { type: 'tool-event', toolName: 'bash', callId: 't1', status: 'running' }
        await toolGate
        yield { type: 'tool-event', toolName: 'bash', callId: 't1', status: 'completed', output: 'ok' }
        yield { type: 'step-boundary' }
        return
      }
      yield { type: 'text-delta', text: 'codex-steered-ok' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const registry = new CodingNsCliAdapterRegistry([codexLike])
  try {
    const step1Promise = (async () => {
      for await (const event of registry.execute({
        adapterId: 'codex-like',
        sessionId: 's-codex-live',
        splitToolSteps: true,
        messages: [{ id: 'c1', role: 'user', content: '原任务', source: { kind: 'user' } }],
        prompt: '原任务',
      })) {
        if (event.type === 'step-boundary') break
      }
    })()

    await waitFor(() => registry.canDeliverLiveSteer('s-codex-live'))
    const delivered = await registry.deliverLiveSteer('s-codex-live', 'c2', async () => ({ prompt: '实时转向' }))
    assert.equal(delivered, true)
    assert.deepEqual(liveSteers, ['实时转向'])

    finishTool()
    await step1Promise

    const step2: CodingNsAgentEvent[] = []
    for await (const event of registry.execute({
      adapterId: 'codex-like',
      sessionId: 's-codex-live',
      splitToolSteps: true,
      messages: [
        { id: 'c1', role: 'user', content: '原任务', source: { kind: 'user' } },
        { id: 'c2', role: 'user', content: '实时转向', source: { kind: 'user' } },
      ],
      prompt: '实时转向',
    })) {
      step2.push(event)
    }
    assert.equal(resumeCalls.length, 2)
    assert.equal(resumeCalls[1]?.resumeSegmentedTurn, true)
    assert.equal(resumeCalls[1]?.steerAlreadyDelivered, true, '已实时 steer 的消息在续段必须标记 steerAlreadyDelivered 避免二次发送')
    assert.ok(step2.some((e) => e.type === 'text-delta' && e.text === 'codex-steered-ok'))
  } finally {
    await registry.dispose()
  }
})
