import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { setImmediate as nextTick } from 'node:timers/promises'
import { ZcodeTurnTelemetry } from '../data/build/dist/host/cli-adapters/zcode-telemetry.js'
import { ZcodeAppServerDriver } from '../data/build/dist/host/cli-adapters/zcode-driver.js'
import { CodingNsDshMessageProjector } from '../data/build/dist/host/cli-adapters/dsh-message-projector.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'

// 实机有两种带 usage 的通知；只有带 stopReason 的模型完成事件应计费。
function event(eventId: string, payload: object, type = 'session.updated', sessionId = 'sess-probe') {
  return { method: 'session/event', params: { sessionId, eventId, type, payload } }
}

for (const action of ['complete-tool', 'late-state', 'cancel', 'timeout'] as const) {
  test(`ZCode steer preserves the active tool until ${action}`, { timeout: 5000 }, async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
    const state = (status: string) => notify({ method: 'state.updated', params: { sessionId: 'sess-probe', patch: { status } } })
    const turn = (type: 'turn.started' | 'turn.completed', turnId: string) => notify({
      method: 'session/event', params: { sessionId: 'sess-probe', type, turnId, eventId: `${turnId}-${type}` },
    })
    const commands: string[] = []
    const prompts: string[] = []
    const signal = new AbortController()
    const toolStarted = Promise.withResolvers<void>()
    const keepAlive = setInterval(() => {}, 1000)
    const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
      ...(action === 'timeout' ? { steerToolWaitMs: 100 } : {}),
      spawnSync: (() => ({ status: 0, stdout: '3.14.4', stderr: '' })) as never,
      spawn: (() => ({ stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        if (request.method === 'session/send') {
          commands.push('send')
          prompts.push(request.params.content)
          if (prompts.length === 2) {
            notify({ id: request.id, error: { code: -32010, message: 'A prompt is already running' } })
            return
          }
        }
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method === 'session/stop') {
          commands.push('stop')
          if (action === 'late-state') turn('turn.completed', 'original')
          else state('idle')
        } else if (request.method === 'session/send') {
          state('running')
          if (prompts.length === 1) {
            if (action === 'late-state') turn('turn.started', 'original')
            notify(event('tool-start', { kind: 'started', toolCallId: 'call-1', toolName: 'Bash' }, 'tool.updated'))
          } else {
            if (action === 'late-state') {
              turn('turn.started', 'replacement')
              // A real stop emits this unscoped notification after replacement has started.
              notify({ method: 'state.updated', params: { sessionId: 'sess-probe', reason: 'prompt_failed', patch: {} } })
            }
            notify(event('new-answer', { kind: 'text_delta', delta: '插话已执行', assistantMessageId: 'new' }, 'model.streaming'))
            if (action === 'late-state') turn('turn.completed', 'replacement')
            else state('idle')
          }
        }
      } } })) as never })
    const run = (async () => {
      const events = []
      for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '跑工具', signal: signal.signal })) {
        if (chunk.type === 'tool-event' && chunk.status === 'started') toolStarted.resolve()
        events.push(chunk)
      }
      return events
    })()
    try {
      await Promise.race([toolStarted.promise, run.then(() => assert.fail('The turn ended before the tool started'))])
      driver.steer('dsh', '换个做法')
      await nextTick()
      assert.deepEqual(commands, ['send'], 'An in-flight tool must finish before stopping the turn')
      if (action === 'cancel') {
        signal.abort()
        assert.deepEqual((await run).at(-1), { type: 'finish', reason: 'cancel' })
        assert.equal(prompts.length, 1, 'Cancellation discards pending steer')
      } else {
        if (action !== 'timeout') notify(event('tool-finished', { kind: 'result', toolCallId: 'call-1', result: { success: true } }, 'tool.updated'))
        const events = await run
        assert.deepEqual(commands, ['send', 'stop', 'send', 'send'])
        assert.equal(prompts[1], prompts[2])
        assert.match(prompts[2], /^换个做法/u)
        assert.ok(events.some(chunk => chunk.type === 'text-delta' && chunk.text === '插话已执行'))
        assert.deepEqual(events.at(-1), { type: 'finish', reason: 'stop' })
      }
    } finally { clearInterval(keepAlive); driver.dispose() }
  })
}

test('ZCode 汇总当前回合请求并使用最后一次主请求上下文，忽略网络镜像和重放', () => {
  const telemetry = new ZcodeTurnTelemetry('sess-probe')
  const usage = { inputTokens: 1000, outputTokens: 30, cacheReadTokens: 800, cacheWriteTokens: 50, totalTokens: 1030 }
  telemetry.observe(event('network', { type: 'model_request_completed', usage }))
  const complete = event('main-1', { stopReason: 'tool_use', querySource: 'main_turn', contextWindow: 1_000_000, usage })
  telemetry.observe(complete)
  telemetry.observe(complete)
  telemetry.observe(event('other-session', { stopReason: 'stop', usage }, 'session.updated', 'sess-other'))
  telemetry.observe(event('child', { stopReason: 'stop', querySource: 'subagent', contextWindow: 200_000,
    usage: { inputTokens: 500, outputTokens: 20, cacheReadTokens: 0, totalTokens: 520 } }))
  telemetry.observe(event('main-2', { stopReason: 'stop', querySource: 'main_turn', contextWindow: 1_000_000,
    usage: { inputTokens: 1200, outputTokens: 40, cacheReadTokens: 1100, totalTokens: 1240 } }))
  telemetry.readContextSnapshot({ projection: { contextWindow: 200_000, contextUsed: 99_999 } })
  // 实际请求的 1M 窗口比目录/投影里的 200k 更权威；无需读取快照。
  assert.equal(telemetry.needsContextSnapshot, false)
  const result = telemetry.finish({ inputTokens: 3_000_000, outputTokens: 4000 }, undefined)
  assert.equal(result?.type, 'usage')
  if (result?.type !== 'usage') return
  assert.equal(result.inputTokens, 2700)
  assert.equal(result.outputTokens, 90)
  assert.equal(result.totalTokens, 2790)
  assert.equal(result.cacheReadTokens, 1900)
  assert.equal(result.cacheWriteTokens, 50)
  assert.equal(result.uncachedInputTokens, 750)
  assert.equal(result.contextTokens, 1240)
  assert.equal(result.contextWindow, 1_000_000)
  assert.equal(result.contextUsageRatio, 0.00124)
  assert.equal(result.cacheHitRate, 70.3704)
})

test('ZCode 旧版累计用量只取本轮增量，累计计数重置后从零计费', () => {
  const telemetry = new ZcodeTurnTelemetry('s')
  assert.deepEqual(telemetry.finish({ inputTokens: 150, outputTokens: 25 }, { inputTokens: 100, outputTokens: 20 }),
    { type: 'usage', inputTokens: 50, outputTokens: 5 })
  assert.deepEqual(telemetry.finish({ inputTokens: 30, outputTokens: 4 }, { inputTokens: 100, outputTokens: 20 }),
    { type: 'usage', inputTokens: 30, outputTokens: 4 })
  assert.equal(telemetry.finish({ inputTokens: 200, outputTokens: 5, inputBaselineBySource: { main_turn: 5000 } }, undefined), null,
    '新版 session/usage 的去重输入口径不能冒充真实请求账单')
})

test('ZCode 流式工具输入、参数校验失败和成功重试保留不同调用 ID', async () => {
  const telemetry = new ZcodeTurnTelemetry('sess-probe')
  const calls: any[] = []
  const results: any[] = []
  const projector = new CodingNsDshMessageProjector({ adapterId: 'zcode', sessionId: 'dsh', nativeSessions: {
    appendToolCall: (_session: string, call: any) => { calls.push(call); return { callId: call.callId } },
    appendToolResult: (handle: any, result: any) => { results.push({ ...handle, ...result }); return true },
  } as never })
  for (const callId of ['invalid', 'retry']) {
    const messages = [
      event(`${callId}-start`, { kind: 'tool_input_start', toolCallId: callId, toolName: 'AskUserQuestion' }, 'model.streaming'),
      event(`${callId}-delta`, { kind: 'tool_input_delta', toolCallId: callId, delta: '{"questions":[]}' }, 'model.streaming'),
      event(`${callId}-end`, { kind: 'tool_input_end', toolCallId: callId }, 'model.streaming'),
      event(`${callId}-scheduled`, { kind: 'scheduled', toolCallId: callId, toolName: 'AskUserQuestion', inputOmitted: true }, 'tool.updated'),
      event(`${callId}-result`, callId === 'invalid'
        ? { kind: 'error', toolCallId: callId, error: { type: 'InputValidationError', message: 'options.0.description: Required' } }
        : { kind: 'result', toolCallId: callId, result: { success: true, content: '用户选择了 408' } }, 'tool.updated'),
    ]
    for (const message of messages) { const chunk = telemetry.observe(message); if (chunk !== null) await projector.push(chunk) }
  }
  assert.deepEqual(calls.map((call) => [call.callId, call.name]), [['invalid', 'question'], ['retry', 'question']])
  assert.deepEqual(results.map((result) => [result.callId, result.isError]), [['invalid', true], ['retry', false]])
  assert.match(results[0].error, /description/u)
})

test('ZCode 驱动两轮用量不串账，原生上下文进入 DSH，会话不查询全局统计', async () => {
  const calls: any[] = []
  let turn = 0
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.14.4', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line); calls.push(request)
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } }
          : request.method === 'session/usage' ? { inputTokens: turn * 5000, outputTokens: turn * 10, inputBaselineBySource: { main_turn: 5000 } } : {} })
        if (request.method !== 'session/send') return
        turn++
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        notify(event(`complete-${turn}`, { querySource: 'main_turn', stopReason: 'stop', contextWindow: 1_000_000,
          usage: { inputTokens: 5000 + turn, outputTokens: 10, cacheReadTokens: 4500, totalTokens: 5010 + turn } }))
        notify({ method: 'state.updated', params: { patch: { status: 'idle' } } })
      } } }
    }) as never })
  const contexts: any[] = []; const samples: any[] = []
  try {
    for (let index = 1; index <= 2; index++) {
      const projector = new CodingNsDshMessageProjector({ adapterId: 'zcode', sessionId: 'dsh', modelId: 'deepseek/deepseek-flash',
        nativeSessions: { appendRequestContext: (_id: string, context: any) => contexts.push(context),
          appendUsageSample: (_id: string, sample: any) => samples.push(sample) } as never })
      for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '测试提问' })) await projector.push(chunk)
    }
    assert.equal(calls.filter((call) => call.method === 'session/create').length, 1)
    assert.equal(calls.some((call) => call.method.includes('usage/stats')), false)
    assert.match(calls.find((call) => call.method === 'session/send').params.content, /label、description/u)
    const billed = samples.filter(sample => sample.contextObservation === undefined)
    const observations = samples.filter(sample => sample.contextObservation !== undefined)
    assert.deepEqual(billed.map((sample) => sample.inputTokens), [501, 502])
    assert.deepEqual(billed.map((sample) => sample.contextTokens), [5011, 5012])
    assert.deepEqual(observations.map(sample => sample.contextTokens), [5011, 5012])
    assert.ok(observations.every(sample => sample.inputTokens === 0 && sample.outputTokens === 0), 'live occupancy does not add billable tokens')
    assert.ok(contexts.every((context) => context.contextWindow === 1_000_000 && context.confirmed))
  } finally { driver.dispose() }
})

test('ZCode 每次模型请求按真实规模上报上下文，不被整步累加放大', async () => {
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.18.2', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        // 一个 step 里两次模型请求：第二次的 prompt 仍只有十万量级，而不是
        // 「两次 cacheRead 累加」造成的百万级假象。
        for (const inputTokens of [100_000, 101_000]) {
          notify(event(`step-${inputTokens}`, { querySource: 'main_turn', stopReason: 'tool_use', contextWindow: 1_000_000,
            usage: { inputTokens, outputTokens: 200, cacheReadTokens: 60_000, totalTokens: inputTokens + 200 } }))
        }
        notify(event('final', { querySource: 'main_turn', stopReason: 'stop', contextWindow: 1_000_000,
          usage: { inputTokens: 102_000, outputTokens: 300, cacheReadTokens: 60_000, totalTokens: 102_300 } }))
        notify({ method: 'state.updated', params: { patch: { status: 'idle' } } })
      } } }
    }) as never })
  try {
    const events: any[] = []
    for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '提问' })) events.push(chunk)
    const usage = events.find(event => event.type === 'usage')
    assert.ok(usage !== undefined, '没有产生 usage 事件')
    assert.equal(usage.contextTokens, 102_300, '上下文占用应当取最近一次请求的真实规模')
    assert.equal(usage.contextUsageRatio, 0.1023)
    // 计费仍然是整步累计：两次 4 万 + 最后一次 4.2 万。
    assert.equal(usage.uncachedInputTokens, 123_000)
    assert.equal(usage.cacheReadTokens, 180_000)
  } finally { driver.dispose() }
})

test('ZCode 上下文超过阈值时，DSH 侧在回合结束后自动触发一次原生压缩', { timeout: 20_000 }, async () => {
  const calls: any[] = []
  let contextUsed = 900_000
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.18.2', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        calls.push(request)
        notify({ id: request.id, result: request.method === 'session/create'
          ? { session: { sessionId: 'sess-auto' } }
          : request.method === 'session/read'
            ? { snapshot: { projection: { contextWindow: 1_000_000, contextUsed } } }
            : {} })
        if (request.method === 'session/read') return
        if (request.method === 'session/compact') {
          contextUsed = 20_000
          return
        }
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        // 窗口 1M、占用 90%：已越过自动压缩阈值。
        notify(event('final', { querySource: 'main_turn', stopReason: 'stop', contextWindow: 1_000_000,
          usage: { inputTokens: 900_000, outputTokens: 200, cacheReadTokens: 800_000, totalTokens: 900_200 } }, 'session.updated', 'sess-auto'))
        notify({ method: 'state.updated', params: { patch: { status: 'idle', sessionId: 'sess-auto' } } })
      } } }
    }) as never })
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  const trace: string[] = []
  try {
    const registry = new CodingNsCliAdapterRegistry([driver], { zcode: true }, { autoCompactionSettleMs: 50 })
    registry.setSession('dsh', { adapterId: 'zcode' })
    for await (const event of registry.execute({ sessionId: 'dsh', adapterId: 'zcode', messages: [], prompt: '提问', cwd: process.cwd() })) {
      if (event.type === 'usage') trace.push(`usage ctx=${(event as any).contextTokens}/${(event as any).contextWindow}`)
    }
    // 回合结束后由插件侧延迟触发；等待静默期与压缩调用完成。
    for (let i = 0; i < 40 && !calls.some(call => call.method === 'session/compact'); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(calls.some(call => call.method === 'session/compact'), `未自动触发原生压缩；warnings=${warnings.join(' | ')}；trace=${trace.join(' , ')}；methods=${calls.map(c => c.method).join(',')}`)
    assert.ok(warnings.some(w => w.includes('已自动压缩上下文')), `缺少自动压缩日志；warnings=${warnings.join(' | ')}`)
  } finally {
    console.warn = originalWarn
    driver.dispose()
  }
})

test('ZCode 优先使用原生 autoCompactThresholdTokens 判定是否压缩', { timeout: 20_000 }, async () => {
  const calls: any[] = []
  let contextUsed = 600_000
  // 原生阈值 500k 小于窗口 1M 的 80%：只有用原生阈值才会触发。
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.18.2', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        calls.push(request.method)
        notify({ id: request.id, result: request.method === 'session/create'
          ? { session: { sessionId: 'sess-native' }, projection: { contextWindow: 1_000_000 } }
          : request.method === 'session/read'
            ? { snapshot: { projection: { contextWindow: 1_000_000, contextUsed, autoCompactThresholdTokens: 500_000 } } }
            : {} })
        if (request.method === 'session/read') return
        if (request.method === 'session/compact') { contextUsed = 20_000; return }
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        notify(event('final', { querySource: 'main_turn', stopReason: 'stop', contextWindow: 1_000_000,
          usage: { inputTokens: 600_000, outputTokens: 200, cacheReadTokens: 500_000, totalTokens: 600_200 } }, 'session.updated', 'sess-native'))
        notify({ method: 'state.updated', params: { patch: { status: 'idle', sessionId: 'sess-native' } } })
      } } }
    }) as never })
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  try {
    const registry = new CodingNsCliAdapterRegistry([driver], { zcode: true }, { autoCompactionSettleMs: 50 })
    registry.setSession('dsh', { adapterId: 'zcode' })
    for await (const _event of registry.execute({ sessionId: 'dsh', adapterId: 'zcode', messages: [], prompt: '提问', cwd: process.cwd() })) { /* 驱动整轮 */ }
    for (let i = 0; i < 40 && !calls.includes('session/compact'); i += 1) await new Promise(r => setTimeout(r, 50))
    assert.ok(calls.includes('session/compact'), `未按原生阈值触发；warnings=${warnings.join(' | ')}`)
    assert.ok(warnings.some(w => w.includes('原生阈值 500000')), `日志缺少原生阈值；warnings=${warnings.join(' | ')}`)
  } finally {
    console.warn = originalWarn
    driver.dispose()
  }
})

test('ZCode 回合因上下文超限失败后，DSH 侧自动压缩以便重试', { timeout: 20_000 }, async () => {
  const calls: any[] = []
  let contextUsed = 990_000
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.18.2', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}
`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        calls.push(request.method)
        notify({ id: request.id, result: request.method === 'session/create'
          ? { session: { sessionId: 'sess-overflow' } }
          : request.method === 'session/read'
            ? { snapshot: { projection: { contextWindow: 1_000_000, contextUsed } } }
            : {} })
        if (request.method === 'session/read') return
        if (request.method === 'session/compact') { contextUsed = 30_000; return }
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        // Provider 直接以「提示过长」失败：这是可补救的一类失败。
        notify({ method: 'v4/telemetry/event', params: { kind: 'turn.terminal', status: 'failed',
          errorCode: '1261', errorMessage: 'prompt is too long' } })
      } } }
    }) as never })
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  const failures: any[] = []
  try {
    const registry = new CodingNsCliAdapterRegistry([driver], { zcode: true }, { autoCompactionSettleMs: 50 })
    registry.setSession('dsh', { adapterId: 'zcode' })
    for await (const event of registry.execute({ sessionId: 'dsh', adapterId: 'zcode', messages: [], prompt: '提问', cwd: process.cwd() })) {
      if (event.type === 'finish' && event.reason === 'error') failures.push(event.failure)
    }
    for (let i = 0; i < 40 && !calls.includes('session/compact'); i += 1) await new Promise(r => setTimeout(r, 50))
    assert.equal(failures[0]?.contextOverflow, true, '超限失败未被标记为 contextOverflow')
    assert.ok(calls.includes('session/compact'), `未触发超限恢复压缩；warnings=${warnings.join(' | ')}`)
    assert.ok(warnings.some(w => w.includes('已压缩上下文，可重新发送上一条消息')), `缺少恢复日志；warnings=${warnings.join(' | ')}`)
  } finally {
    console.warn = originalWarn
    driver.dispose()
  }
})

test('ZCode 一轮内多段 assistant 消息切成独立文本块，工具前后不再粘成一条', async () => {
  let turnEvents = 0
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.14.4', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        // 真实形状：同轮先一段正文，再一段工具调用，最后一段正文（ZCode 为每段开一条
        // 新的 assistant 消息，正文增量只带 assistantMessageId）。
        const stream = (kind: string, payload: object) => notify(event(`ev-${++turnEvents}`, { kind, ...payload }, 'model.streaming'))
        stream('text_delta', { delta: '第一段。', assistantMessageId: 'msg-1' })
        stream('tool_input_start', { toolCallId: 'call-1', toolName: 'Edit' })
        stream('tool_input_end', { toolCallId: 'call-1', toolName: 'Edit' })
        notify(event(`ev-${++turnEvents}`, { kind: 'result', toolCallId: 'call-1', toolName: 'Edit', result: { success: true, content: 'ok' } }, 'tool.updated'))
        stream('text_delta', { delta: '第二段。', assistantMessageId: 'msg-2' })
        notify({ method: 'state.updated', params: { patch: { status: 'idle' } } })
      } } }
    }) as never })
  try {
    const chunks: any[] = []
    const projector = new CodingNsDshMessageProjector({ adapterId: 'zcode', sessionId: 'dsh',
      nativeSessions: { appendToolCall: () => null } as never })
    const projected = []
    for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '测试' })) {
      projected.push(...await projector.push(chunk))
    }
    projected.push(...await projector.complete('stop'))
    chunks.push(...projected)
    const textBlocks = chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
    assert.deepEqual(textBlocks.map((chunk) => chunk.block.text), ['第一段。', '第二段。'])
    assert.equal(new Set(textBlocks.map((chunk) => chunk.index)).size, 2, '两段正文必须落在不同块索引，否则界面仍是一条消息')
  } finally { driver.dispose() }
})

test('ZCode step-finish(tool-calls) 收口为 step 边界，直到回合终态', async () => {
  let turnEvents = 0
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.14.4', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        const stream = (kind: string, payload: object) => notify(event(`ev-${++turnEvents}`, { kind, ...payload }, 'model.streaming'))
        stream('text_delta', { delta: '先看看文件。', assistantMessageId: 'msg-1' })
        notify(event(`ev-${++turnEvents}`, { part: { type: 'step-finish', reason: 'tool-calls' } }, 'part.upserted'))
        stream('text_delta', { delta: '改好了。', assistantMessageId: 'msg-2' })
        notify(event(`ev-${++turnEvents}`, { part: { type: 'step-finish', reason: 'stop' } }, 'part.upserted'))
        notify({ method: 'state.updated', params: { patch: { status: 'idle' } } })
      } } }
    }) as never })
  try {
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '测试', splitToolSteps: true })) chunks.push(chunk)
    const boundaries = chunks.filter((chunk) => chunk.type === 'step-boundary').length
    assert.equal(boundaries, 1, '只有还会续跑的 step 才收口，最后一个 step 不能多切一刀')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: 'stop' })
  } finally { driver.dispose() }
})

async function checkZcodeToolBatchStep(includeLegacyBoundary: boolean): Promise<void> {
  const firstUsage = { inputTokens: 1000, outputTokens: 25 }
  const finalUsage = { inputTokens: 1200, outputTokens: 15 }
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '0.18.0', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method !== 'session/send') return
        notify(event('prologue', { kind: 'text_delta', delta: '读取两个文件', assistantMessageId: 'msg-1' }, 'model.streaming'))
        for (const id of ['read-a', 'read-b']) {
          notify(event(id + '-start', { kind: 'started', toolCallId: id, toolName: 'Read' }, 'tool.updated'))
        }
        notify(event('main-1', { stopReason: 'tool-calls', querySource: 'main_turn', usage: firstUsage }))
        for (const id of ['read-a', 'read-b']) {
          notify(event(id + '-result', { kind: 'result', toolCallId: id, result: { success: true, content: id } }, 'tool.updated'))
        }
        notify(event('first-batch', { kind: 'batch', toolCallIds: ['read-a', 'read-b'], successCount: 2 }, 'tool.updated'))
        if (includeLegacyBoundary) {
          notify(event('previous-format', { part: { type: 'step-finish', reason: 'tool-calls' } }, 'part.upserted'))
        }
        notify(event('answer', { kind: 'text_delta', delta: '读取完成', assistantMessageId: 'msg-2' }, 'model.streaming'))
        notify(event('main-2', { stopReason: 'stop', querySource: 'main_turn', usage: finalUsage }))
        notify(event('complete', {}, 'turn.completed'))
      } } }
    }) as never })
  try {
    const steps = []
    let current: string[] = []
    for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '测试', splitToolSteps: true })) {
      if (chunk.type === 'text-delta') current.push(chunk.text)
      if (chunk.type === 'tool-event' && chunk.status === 'completed') current.push(chunk.callId!)
      if (chunk.type === 'usage') current.push(`usage:${chunk.inputTokens}/${chunk.outputTokens}`)
      if (chunk.type === 'step-boundary' || chunk.type === 'finish') {
        steps.push(current)
        current = []
      }
    }
    assert.deepEqual(steps, [
      ['读取两个文件', 'read-a', 'read-b', 'usage:1000/25'],
      ['读取完成', 'usage:1200/15'],
    ])
  } finally { driver.dispose() }
}

test('ZCode 0.18 completes the tool batch before splitting and reports each step usage once', async () => {
  await checkZcodeToolBatchStep(false)
  await checkZcodeToolBatchStep(true)
})

test('ZCode 用量读取超时不杀死常驻 CLI，下一轮仍可执行', { timeout: 5000 }, async () => {
  let spawnCount = 0; let usageCalls = 0; let turn = 0
  // 真进程会保持事件循环；内存模拟需要一个句柄等待驱动的 unref 超时。
  const keepAlive = setInterval(() => {}, 1000)
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.14.4', stderr: '' })) as never,
    spawn: (() => {
      spawnCount++
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        if (request.method === 'session/usage' && ++usageCalls === 1) return
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method !== 'session/send') return
        turn++
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        notify(event(`complete-${turn}`, { querySource: 'main_turn', stopReason: 'stop', contextWindow: 1_000_000,
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } }))
        notify({ method: 'state.updated', params: { patch: { status: 'idle' } } })
      } } }
    }) as never })
  try {
    for (let index = 0; index < 2; index++) {
      const chunks = []
      for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '测试' })) chunks.push(chunk)
      assert.deepEqual(chunks.at(-1), { type: 'finish', reason: 'stop' })
      assert.equal(chunks.find((chunk) => chunk.type === 'usage')?.totalTokens, 60)
    }
    assert.equal(spawnCount, 1)
  } finally { clearInterval(keepAlive); driver.dispose() }
})

test('ZCode 一轮内多段 assistant 消息切成独立文本块，工具前后不再粘成一条', async () => {
  let turnEvents = 0
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.14.4', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        // 真实形状：同轮先一段正文，再一段工具调用，最后一段正文（ZCode 为每段开一条
        // 新的 assistant 消息，正文增量只带 assistantMessageId）。
        const stream = (kind: string, payload: object) => notify(event(`ev-${++turnEvents}`, { kind, ...payload }, 'model.streaming'))
        stream('text_delta', { delta: '第一段。', assistantMessageId: 'msg-1' })
        stream('tool_input_start', { toolCallId: 'call-1', toolName: 'Edit' })
        stream('tool_input_end', { toolCallId: 'call-1', toolName: 'Edit' })
        notify(event(`ev-${++turnEvents}`, { kind: 'result', toolCallId: 'call-1', toolName: 'Edit', result: { success: true, content: 'ok' } }, 'tool.updated'))
        stream('text_delta', { delta: '第二段。', assistantMessageId: 'msg-2' })
        notify({ method: 'state.updated', params: { patch: { status: 'idle' } } })
      } } }
    }) as never })
  try {
    const chunks: any[] = []
    const projector = new CodingNsDshMessageProjector({ adapterId: 'zcode', sessionId: 'dsh',
      nativeSessions: { appendToolCall: () => null } as never })
    const projected = []
    for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '测试' })) {
      projected.push(...await projector.push(chunk))
    }
    projected.push(...await projector.complete('stop'))
    chunks.push(...projected)
    const textBlocks = chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'text')
    assert.deepEqual(textBlocks.map((chunk) => chunk.block.text), ['第一段。', '第二段。'])
    assert.equal(new Set(textBlocks.map((chunk) => chunk.index)).size, 2, '两段正文必须落在不同块索引，否则界面仍是一条消息')
  } finally { driver.dispose() }
})

test('ZCode step-finish(tool-calls) 收口为 step 边界，直到回合终态', async () => {
  let turnEvents = 0
  const driver = new ZcodeAppServerDriver({ desktopRuntime: null, binaries: ['fake-zcode'],
    spawnSync: (() => ({ status: 0, stdout: '3.14.4', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const notify = (message: object) => stdout.write(`${JSON.stringify(message)}\n`)
      return { stdout, stderr, kill() { stdout.end(); stderr.end(); return true }, stdin: { write(line: string) {
        const request = JSON.parse(line)
        notify({ id: request.id, result: request.method === 'session/create' ? { session: { sessionId: 'sess-probe' } } : {} })
        if (request.method !== 'session/send') return
        notify({ method: 'state.updated', params: { patch: { status: 'running' } } })
        const stream = (kind: string, payload: object) => notify(event(`ev-${++turnEvents}`, { kind, ...payload }, 'model.streaming'))
        stream('text_delta', { delta: '先看看文件。', assistantMessageId: 'msg-1' })
        notify(event(`ev-${++turnEvents}`, { part: { type: 'step-finish', reason: 'tool-calls' } }, 'part.upserted'))
        stream('text_delta', { delta: '改好了。', assistantMessageId: 'msg-2' })
        notify(event(`ev-${++turnEvents}`, { part: { type: 'step-finish', reason: 'stop' } }, 'part.upserted'))
        notify({ method: 'state.updated', params: { patch: { status: 'idle' } } })
      } } }
    }) as never })
  try {
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 'dsh', messages: [], prompt: '测试', splitToolSteps: true })) chunks.push(chunk)
    const boundaries = chunks.filter((chunk) => chunk.type === 'step-boundary').length
    assert.equal(boundaries, 1, '只有还会续跑的 step 才收口，最后一个 step 不能多切一刀')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: 'stop' })
  } finally { driver.dispose() }
})
