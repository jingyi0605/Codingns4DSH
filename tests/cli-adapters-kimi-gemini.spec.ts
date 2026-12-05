import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { GeminiCliDriver } from '../data/build/dist/host/cli-adapters/gemini-driver.js'
import { KimiCliDriver } from '../data/build/dist/host/cli-adapters/kimi-driver.js'
import type { CodingNsCliTurnInput } from '../data/build/dist/shared/contracts/cli-adapter.js'

function fakeDetection() { return ({ status: 0, stdout: 'fake-agent 1.2.3', stderr: '' }) as never }

class InspectableGeminiCliDriver extends GeminiCliDriver {
  parse(value: Record<string, unknown>): readonly unknown[] {
    return this.parseEvent(value, { sessionId: 'inspect', messages: [], prompt: '用户输入' } as CodingNsCliTurnInput)
  }
}

test('Gemini 按 DSH 权限状态下发官方 approval-mode，不默认绕过审批', () => {
  const driver = new InspectableGeminiCliDriver({ binaries: ['fake-gemini'] })
  const buildArgs = (permission: CodingNsCliTurnInput['permission'] | undefined): readonly string[] => (driver as unknown as {
    buildArgs(input: CodingNsCliTurnInput): readonly string[]
  }).buildArgs({ sessionId: 'gemini-permission-args', messages: [], prompt: '检查', ...(permission === undefined ? {} : { permission }) })
  assert.deepEqual(buildArgs(undefined).slice(-2), ['--approval-mode', 'default'])
  assert.deepEqual(buildArgs({ sandboxMode: 'read-only', approvalPolicy: 'ask' }).slice(-2), ['--approval-mode', 'plan'])
  assert.deepEqual(buildArgs({ sandboxMode: 'workspace-write', approvalPolicy: 'never' }).slice(-2), ['--approval-mode', 'auto_edit'])
  assert.deepEqual(buildArgs({ sandboxMode: 'danger-full-access', approvalPolicy: 'never' }).slice(-2), ['--approval-mode', 'yolo'])
  driver.dispose()
})

test('Kimi wire 优先并转换会话、思考、工具、用量和完成事件', async () => {
  const calls: string[][] = []
  const driver = new KimiCliDriver({
    binaries: ['fake-kimi'], spawnSync: fakeDetection,
    spawn: ((command: string, args: string[]) => {
      calls.push([command, ...args])
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const stdin = { write(data: string): boolean {
        const request = JSON.parse(data) as Record<string, any>
        if (request.method === 'initialize') {
          queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocol_version: '1.10' } })}\n`))
        } else if (request.method === 'prompt') {
          assert.deepEqual(request.params, { user_input: '你好' })
          queueMicrotask(() => {
            stdout.write(JSON.stringify({ type: 'session.created', session_id: 'kimi-session-1' }) + '\n')
            stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'ContentPart', payload: { type: 'think', think: '思考' } } }) + '\n')
            stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'ContentPart', payload: { type: 'text', text: '回答' } } }) + '\n')
            stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'ToolCall', payload: { type: 'function', id: 'kimi-call-1', function: { name: 'shell', arguments: '{"command":"pwd"}' } } } }) + '\n')
            stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'ToolResult', payload: { tool_call_id: 'kimi-call-1', return_value: { is_error: false, output: '/workspace' } } } }) + '\n')
            stdout.write(JSON.stringify({ type: 'tool_failed', tool_result: { call_id: 'kimi-call-2', name: 'shell', error: 'exit 1' } }) + '\n')
            stdout.write(JSON.stringify({ type: 'tool_output_delta', tool_result: { call_id: 'kimi-call-3', name: 'shell', output: '片段', status: 'running' } }) + '\n')
            stdout.write(JSON.stringify({ type: 'usage', usage: { input_tokens: 100, output_tokens: 3, cache_read_tokens: 40, cache_creation_tokens: 5, total_tokens: 108 } }) + '\n')
            stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { status: 'finished' } }) + '\n')
          })
        }
        return true
      } }
      return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
    }) as never,
  })
  const chunks: unknown[] = []
  for await (const chunk of driver.executeTurn({ sessionId: 's1', messages: [], prompt: '你好' })) chunks.push(chunk)
  assert.deepEqual(calls[0], ['fake-kimi', '--wire'])
  assert.deepEqual(chunks, [
    { type: 'session-binding', providerSessionId: 'kimi-session-1' },
    { type: 'reasoning-delta', text: '思考' },
    { type: 'text-delta', text: '回答' },
    { type: 'tool-event', toolName: 'shell', callId: 'kimi-call-1', input: '{"command":"pwd"}', status: 'running' },
    { type: 'tool-event', toolName: 'tool', callId: 'kimi-call-1', output: '/workspace', outputMode: 'snapshot', status: 'completed' },
    { type: 'tool-event', toolName: 'shell', callId: 'kimi-call-2', error: 'exit 1', status: 'failed' },
    { type: 'tool-event', toolName: 'shell', callId: 'kimi-call-3', output: '片段', outputMode: 'delta', status: 'running' },
    { type: 'usage', inputTokens: 100, outputTokens: 3, cacheReadTokens: 40, cacheWriteTokens: 5, uncachedInputTokens: 55, totalTokens: 108, cacheHitRate: 40 },
    { type: 'finish', reason: 'stop' },
  ])
})

test('Kimi wire 按真实 JSON-RPC request 回传权限和结构化问题', async () => {
  const responses: Array<Record<string, any>> = []
  const driver = new KimiCliDriver({
    binaries: ['fake-kimi'],
    spawnSync: fakeDetection,
    spawn: (() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let promptId = ''
      const stdin = { write(data: string): boolean {
        const request = JSON.parse(data) as Record<string, any>
        if (request.method === 'initialize') {
          assert.deepEqual(request.params.capabilities, { supports_question: true })
          queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocol_version: '1.10' } })}\n`))
        } else if (request.method === 'prompt') {
          promptId = request.id
          queueMicrotask(() => stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 'approval-rpc',
            method: 'request',
            params: {
              type: 'ApprovalRequest',
              payload: { id: 'approval-1', tool_call_id: 'shell-1', sender: 'Shell', action: 'run command', description: '运行命令' },
            },
          })}\n`))
        } else if (request.id === 'approval-rpc') {
          responses.push(request)
          queueMicrotask(() => stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 'question-rpc',
            method: 'request',
            params: {
              type: 'QuestionRequest',
              payload: {
                id: 'question-1',
                tool_call_id: 'question-tool-1',
                questions: [{ question: '使用哪种语言？', header: '语言', options: [{ label: 'TypeScript' }, { label: 'Rust' }] }],
              },
            },
          })}\n`))
        } else if (request.id === 'question-rpc') {
          responses.push(request)
          queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { status: 'finished' } })}\n`))
        }
        return true
      } }
      return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
    }) as never,
  })

  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'kimi-interaction', messages: [], prompt: '执行' })) {
    chunks.push(chunk)
    if (chunk.type === 'permission-request') {
      driver.respondPermission('kimi-interaction', { requestId: chunk.requestId, approved: true })
    }
    if (chunk.type === 'question-request') {
      driver.respondQuestion('kimi-interaction', {
        requestId: chunk.requestId,
        answers: [{ id: 'question-1', selected: ['TypeScript'] }],
      })
    }
  }

  assert.deepEqual(chunks, [
    { type: 'permission-request', requestId: 'approval-1', kind: 'run command', toolName: 'Shell', callId: 'shell-1', detail: '运行命令' },
    {
      type: 'question-request',
      requestId: 'question-1',
      questions: [{ id: 'question-1', question: '使用哪种语言？', header: '语言', options: [{ label: 'TypeScript' }, { label: 'Rust' }] }],
    },
    { type: 'finish', reason: 'stop' },
  ])
  assert.deepEqual(responses, [
    { jsonrpc: '2.0', id: 'approval-rpc', result: { request_id: 'approval-1', response: 'approve' } },
    { jsonrpc: '2.0', id: 'question-rpc', result: { request_id: 'question-1', answers: { '使用哪种语言？': 'TypeScript' } } },
  ])
})

test('Gemini ACP 完成初始化、session/new、prompt 并转换更新事件', async () => {
  const calls: string[][] = []
  const requests: Array<{ method?: string; params?: Record<string, unknown> }> = []
  let runtimeSettings: Record<string, any> | null = null
  const driver = new GeminiCliDriver({
    binaries: ['fake-gemini'], spawnSync: fakeDetection,
    spawn: ((command: string, args: string[], options: { env?: Record<string, string | undefined> }) => {
      calls.push([command, ...args])
      const settingsPath = options.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? options.env?.GEMINI_CLI_SYSTEM_DEFAULTS_PATH
      if (settingsPath) runtimeSettings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, any>
      const stdout = new PassThrough(); const stderr = new PassThrough()
      let nextId = 0
      const stdin = { write(data: string): boolean {
        const request = JSON.parse(data) as { id?: number; method?: string; params?: Record<string, unknown> }
        requests.push(request)
        if (request.id === undefined) return true
        const result = request.method === 'session/new'
          ? { sessionId: 'gemini-session-1' }
          : request.method === 'session/prompt'
            ? { stopReason: 'end_turn' }
            : {}
        if (request.method === 'session/prompt') {
          stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 回复' } } } }) + '\n')
          stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'gemini-call-1', title: 'read_file', status: 'running', rawInput: { path: 'a.ts' } } } }) + '\n')
          stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'gemini-call-1', title: 'read_file', status: 'completed', rawOutput: '源码' } } }) + '\n')
        }
        queueMicrotask(() => stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result, ...(nextId++ < 0 ? { nope: true } : {}) }) + '\n'))
        return true
      } }
      return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
    }) as never,
  })
  const chunks: unknown[] = []
  for await (const chunk of driver.executeTurn({
    sessionId: 's1',
    messages: [],
    prompt: '你好',
    modelId: 'auto-gemini-3',
    effortId: 'medium',
  })) chunks.push(chunk)
  assert.deepEqual(calls[0], ['fake-gemini', '--experimental-acp', '--approval-mode', 'default'])
  assert.deepEqual(requests.find((request) => request.method === 'session/set_model')?.params, {
    sessionId: 'gemini-session-1',
    modelId: 'auto-gemini-3',
  })
  assert.equal('model' in (requests.find((request) => request.method === 'session/prompt')?.params ?? {}), false)
  const overrides = runtimeSettings?.modelConfigs?.customOverrides as Array<Record<string, any>> | undefined
  assert.deepEqual(overrides?.slice(-4).map((entry) => entry.match.model), [
    'gemini-3.1-pro-preview-customtools',
    'gemini-3.1-pro-preview',
    'gemini-3-pro-preview',
    'gemini-3-flash-preview',
  ])
  assert.deepEqual(overrides?.at(-1)?.modelConfig.generateContentConfig.thinkingConfig, { thinkingLevel: 'MEDIUM' })
  assert.deepEqual(chunks, [
    { type: 'session-binding', providerSessionId: 'gemini-session-1' },
    { type: 'text-delta', text: 'ACP 回复' },
    { type: 'tool-event', toolName: 'read_file', callId: 'gemini-call-1', input: '{"path":"a.ts"}', status: 'running' },
    { type: 'tool-event', toolName: 'read_file', callId: 'gemini-call-1', output: '源码', outputMode: 'snapshot', status: 'completed' },
    { type: 'finish', reason: 'stop' },
  ])
})

test('Gemini ACP 权限请求进入统一事件并回传 Provider 选项', async () => {
  let promptId = 0
  let reply: Record<string, unknown> | undefined
  const driver = new GeminiCliDriver({
    binaries: ['fake-gemini'],
    spawnSync: fakeDetection,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      const stdin = { write(data: string): boolean {
        const request = JSON.parse(data) as { id?: number | string; method?: string }
        if (request.method === 'initialize') stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} })}\n`)
        else if (request.method === 'session/new') stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'gemini-permission' } })}\n`)
        else if (request.method === 'session/prompt') {
          promptId = request.id ?? 0
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'session/request_permission', params: { options: [{ optionId: 'allow-custom', kind: 'allow_once' }, { optionId: 'deny-custom', kind: 'reject_once' }], toolCall: { title: 'read_file', toolCallId: 'read-1' }, detail: '读取文件' } })}\n`)
        } else if (request.id === 13) {
          reply = request as unknown as Record<string, unknown>
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })}\n`)
        }
        return true
      } }
      return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
    }) as never,
  })
  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'gemini-permission-dsh', messages: [], prompt: '读取' })) {
    chunks.push(chunk)
    if (chunk.type === 'permission-request') driver.respondPermission('gemini-permission-dsh', { requestId: chunk.requestId, approved: true })
  }
  assert.deepEqual(chunks, [
    { type: 'session-binding', providerSessionId: 'gemini-permission' },
    { type: 'permission-request', requestId: '13', kind: 'read_file', toolName: 'read_file', callId: 'read-1', detail: '读取文件' },
    { type: 'finish', reason: 'stop' },
  ])
  assert.deepEqual(reply, { jsonrpc: '2.0', id: 13, result: { outcome: { outcome: 'selected', optionId: 'allow-custom' } } })
  driver.dispose()
})

test('Gemini ACP 连续两轮复用同一 Provider 会话并正常返回正文', async () => {
  const methods: string[] = []
  let processCount = 0
  let providerSessionId = ''
  const driver = new GeminiCliDriver({
    binaries: ['fake-gemini'],
    spawnSync: fakeDetection,
    spawn: (() => {
      processCount += 1
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = {
        write(data: string): boolean {
          const request = JSON.parse(data) as { id?: number; method?: string; params?: Record<string, any> }
          if (request.method) methods.push(request.method)
          if (request.id === undefined) return true
          const result = request.method === 'session/new'
            ? { sessionId: 'gemini-two-round-session' }
            : request.method === 'session/load'
              ? { sessionId: request.params?.sessionId }
              : request.method === 'session/prompt'
                ? { stopReason: 'end_turn' }
                : {}
          if (request.method === 'session/prompt') {
            const prompt = JSON.stringify(request.params?.prompt ?? '')
            const text = prompt.includes('SECOND') ? 'SECOND_OK' : 'FIRST_OK'
            stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
            }) + '\n')
          }
          queueMicrotask(() => stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n'))
          return true
        },
      }
      return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
    }) as never,
  })

  const run = async (prompt: string, resume = false): Promise<unknown[]> => {
    const chunks: unknown[] = []
    for await (const chunk of driver.executeTurn({
      sessionId: 'gemini-two-round-dsh',
      messages: [],
      prompt,
      ...(resume ? { providerSessionId } : {}),
    })) {
      chunks.push(chunk)
      if (chunk.type === 'session-binding') providerSessionId = chunk.providerSessionId
    }
    return chunks
  }

  assert.deepEqual((await run('只回答 FIRST_OK')).slice(-2), [
    { type: 'text-delta', text: 'FIRST_OK' },
    { type: 'finish', reason: 'stop' },
  ])
  assert.deepEqual((await run('只回答 SECOND_OK', true)).slice(-2), [
    { type: 'text-delta', text: 'SECOND_OK' },
    { type: 'finish', reason: 'stop' },
  ])
  assert.equal(processCount, 2)
  assert.deepEqual(methods.filter((method) => method === 'session/new' || method === 'session/load'), ['session/new', 'session/load'])
})

test('Gemini 按 ACP prompt stopReason 映射取消和错误终态', async () => {
  for (const [stopReason, expected] of [
    ['cancelled', 'cancel'],
    ['error', 'error'],
  ] as const) {
    const driver = new GeminiCliDriver({
      binaries: ['fake-gemini'],
      spawnSync: fakeDetection,
      spawn: (() => {
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const stdin = { write(data: string): boolean {
          const request = JSON.parse(data) as { id?: number; method?: string }
          if (request.id === undefined) return true
          const result = request.method === 'session/new'
            ? { sessionId: `gemini-${stopReason}` }
            : request.method === 'session/prompt'
              ? { stopReason }
              : {}
          queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`))
          return true
        } }
        return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
      }) as never,
    })
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: `s-${stopReason}`, messages: [], prompt: '你好' })) chunks.push(chunk)
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: expected })
  }
})

test('Gemini 从 ACP session/new 读取真实模型目录而不是帮助参数占位符', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codingns-gemini-native-'))
  const previousHome = process.env.GEMINI_CLI_HOME
  process.env.GEMINI_CLI_HOME = directory
  t.after(async () => {
    if (previousHome === undefined) delete process.env.GEMINI_CLI_HOME
    else process.env.GEMINI_CLI_HOME = previousHome
    await rm(directory, { recursive: true, force: true })
  })
  const driver = new GeminiCliDriver({
    binaries: ['fake-gemini'],
    spawnSync: fakeDetection,
    spawn: (() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = { write(data: string): boolean {
        const request = JSON.parse(data) as { id?: number; method?: string }
        if (request.id === undefined) return true
        const result = request.method === 'session/new'
          ? {
              sessionId: 'gemini-catalog-session',
              models: {
                currentModelId: 'auto-gemini-2.5',
                availableModels: [
                  { modelId: 'auto-gemini-2.5', name: 'Auto (Gemini 2.5)', description: '自动选择模型' },
                  { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
                  { modelId: 'gemini-3-flash-preview', name: 'Gemini 3 Flash' },
                  { modelId: 'gemini-3-pro-preview', name: 'Gemini 3 Pro' },
                ],
              },
            }
          : {}
        queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`))
        return true
      } }
      return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
    }) as never,
  })
  const catalog = await driver.listModels()
  assert.deepEqual(catalog.groups[0]?.models.map((model) => model.id), [
    'auto-gemini-2.5',
    'gemini-2.5-pro',
    'gemini-3-flash-preview',
    'gemini-3-pro-preview',
  ])
  assert.deepEqual(catalog.groups[0]?.models.map((model) => model.efforts), [
    ['low', 'medium', 'high'],
    ['low', 'medium', 'high'],
    ['minimal', 'low', 'medium', 'high'],
    ['low', 'high'],
  ])
  assert.equal(catalog.groups[0]?.models.some((model) => model.id.toLowerCase() === 'model'), false)
  assert.equal(catalog.currentModel, 'auto-gemini-2.5')
})

test('Gemini uses the Magpie catalog and retains provider-qualified model IDs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codingns-gemini-magpie-'))
  const previousHome = process.env.GEMINI_CLI_HOME
  const previousBase = process.env.GOOGLE_GEMINI_BASE_URL
  const previousKey = process.env.GEMINI_API_KEY
  process.env.GEMINI_CLI_HOME = directory
  delete process.env.GOOGLE_GEMINI_BASE_URL
  delete process.env.GEMINI_API_KEY
  const requests: [string | undefined, string | undefined][] = []
  const server = createServer((request, response) => {
    requests.push([request.url, request.headers['x-goog-api-key'] as string | undefined])
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ models: [{ name: 'models/test-provider/gemini', displayName: 'Example Gemini' }] }))
  })
  t.after(async () => {
    for (const [name, value] of Object.entries({ GEMINI_CLI_HOME: previousHome, GOOGLE_GEMINI_BASE_URL: previousBase, GEMINI_API_KEY: previousKey })) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    server.close()
    await rm(directory, { recursive: true, force: true })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  await writeFile(join(directory, '.env'), `# magpie: points at magpie's local gateway\nGOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${address.port}\nGEMINI_API_KEY=test-key\n`)
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ model: { name: 'test-provider/gemini' } }))

  const driver = new GeminiCliDriver({ binaries: ['fake-gemini'], spawnSync: fakeDetection })
  t.after(() => driver.dispose())
  const catalog = await driver.listModels()
  assert.deepEqual(requests, [['/v1beta/models', 'test-key']])
  assert.equal(catalog.currentModel, 'test-provider/gemini')
  assert.deepEqual(catalog.groups, [{ id: 'magpie', name: 'Magpie', models: [{ id: 'test-provider/gemini', name: 'Example Gemini', efforts: [] }] }])
})

test('Gemini 回退 stream-json 忽略用户输入回显并保留错误终态与用量', () => {
  const driver = new InspectableGeminiCliDriver({ binaries: ['fake-gemini'], spawnSync: fakeDetection })
  assert.deepEqual(driver.parse({ type: 'message', role: 'user', content: '用户输入' }), [])
  assert.deepEqual(driver.parse({
    type: 'result',
    status: 'error',
    stats: { promptTokenCount: 100, candidatesTokenCount: 3, cachedContentTokenCount: 40, cache_creation_tokens: 5, totalTokenCount: 108 },
  }), [
    { type: 'usage', inputTokens: 100, outputTokens: 3, cacheReadTokens: 40, cacheWriteTokens: 5, uncachedInputTokens: 55, totalTokens: 108, cacheHitRate: 40 },
    { type: 'finish', reason: 'error' },
  ])
  driver.dispose()
})
