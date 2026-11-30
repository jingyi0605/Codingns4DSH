import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { ClaudeCodeDriver } from '../data/build/dist/host/cli-adapters/claude-driver.js'
import { GeminiCliDriver } from '../data/build/dist/host/cli-adapters/gemini-driver.js'
import { KimiCliDriver } from '../data/build/dist/host/cli-adapters/kimi-driver.js'
import { CodingNsAgentEventNormalizer } from '../data/build/dist/host/cli-adapters/stream-normalizer.js'
import { CodingNsDshMessageProjector } from '../data/build/dist/host/cli-adapters/dsh-message-projector.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { createCodingNsNativeSessionBridge } from '../data/build/dist/host/native-session-bridge.js'
import { resolveNativeApprovalPermission } from '../data/build/dist/shared/native-approval-modes.js'

// Protocol fixtures receive argv directly. Windows .cmd quoting and cleanup are
// covered separately in cli-adapters-claude-process.spec.ts.
test('Claude terminal results settle and release a process whose stdout remains open', { timeout: 1000 }, async () => {
  let killed = false
  const stdin = new PassThrough()
  const driver = new ClaudeCodeDriver({
    binaries: ['fake-claude.exe'],
    spawnSync: (() => ({ status: 0, stdout: 'claude 1.2.3', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      queueMicrotask(() => stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'PONG' }) + '\n'))
      return Object.assign(new EventEmitter(), { stdout, stderr, stdin, kill() { killed = true; stdout.end(); stderr.end(); this.emit('close', 0); return true } })
    }) as never,
  })
  try {
    const events = []
    for await (const event of driver.executeTurn({ sessionId: 'persistent-stdio', messages: [], prompt: 'Reply PONG' })) events.push(event)
    assert.deepEqual(events.at(-1), { type: 'finish', reason: 'stop' })
    assert.equal(killed, true)
    assert.equal(stdin.writableEnded, true)
  } finally { driver.dispose() }
})

test('分段边界先结算当前段 usage，避免上下文和 Token 用量被下一段覆盖', () => {
  const normalizer = new CodingNsAgentEventNormalizer()
  const firstUsage = { type: 'usage', inputTokens: 120, outputTokens: 8, contextWindow: 1_000, contextTokens: 120 } as const
  const secondUsage = { type: 'usage', inputTokens: 180, outputTokens: 12, contextWindow: 1_000, contextTokens: 180 } as const

  assert.deepEqual(normalizer.push(firstUsage), [])
  assert.deepEqual(normalizer.push({ type: 'step-boundary' }), [firstUsage, { type: 'step-boundary' }])
  assert.deepEqual(normalizer.push(secondUsage), [])
  assert.deepEqual(normalizer.push({ type: 'finish', reason: 'stop' }), [secondUsage, { type: 'finish', reason: 'stop' }])
})

test('Claude、Gemini、Kimi 的标准流驱动统一转换文本和完成事件', async () => {
  for (const [Driver, event] of [
    [ClaudeCodeDriver, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '完成' } } }],
    [GeminiCliDriver, { type: 'text_delta', delta: '完成' }],
    [KimiCliDriver, { type: 'text_delta', delta: '完成' }],
  ] as const) {
    const calls: string[][] = []
    let killed = false
    const driver = new Driver({
      binaries: ['fake-agent.exe'],
      spawnSync: (() => ({ status: 0, stdout: 'fake-agent 1.2.3', stderr: '' })) as never,
      spawn: ((command: string, args: string[]) => {
        calls.push([command, ...args])
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        queueMicrotask(() => {
          stdout.write(`${JSON.stringify(event)}\n`)
          stdout.write(`${JSON.stringify({ type: 'result' })}\n`)
          stdout.end()
          stderr.end()
        })
        return Object.assign(new EventEmitter(), { stdout, stderr, stdin: new PassThrough(), kill() { killed = true; this.emit('close', 0); return true } })
      }) as never,
    })
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 's1', messages: [], prompt: '你好' })) chunks.push(chunk)
    assert.equal(calls[0]?.[0], 'fake-agent.exe')
    if (Driver === ClaudeCodeDriver) assert.equal(calls[0]?.includes('--include-partial-messages'), true)
    const expectedText = Driver === ClaudeCodeDriver
      ? { type: 'text-delta', text: '完成', messageId: 'assistant-claude-code-s1-0' }
      : { type: 'text-delta', text: '完成' }
    assert.deepEqual(chunks.filter((chunk) => chunk.type !== 'session-binding'), [
      expectedText,
      { type: 'finish', reason: 'stop' },
    ])
    assert.equal(killed, true)
    driver.dispose()
  }
})

test('Claude Code 通过公开 control_request/control_response 接入权限与结构化问题', async () => {
  const responses: Array<Record<string, any>> = []
  const inputs: Array<Record<string, any>> = []
  const driver = new ClaudeCodeDriver({
    binaries: ['fake-claude.exe'],
    spawnSync: (() => ({ status: 0, stdout: 'claude 1.2.3', stderr: '' })) as never,
    spawn: ((_command: string, args: string[]) => {
      assert.equal(args.includes('--permission-prompt-tool'), true)
      assert.deepEqual(args.slice(args.indexOf('--permission-prompt-tool'), args.indexOf('--permission-prompt-tool') + 2), ['--permission-prompt-tool', 'stdio'])
      assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), ['--permission-mode', 'manual'])
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = new PassThrough()
      stdin.on('data', (chunk) => {
        const message = JSON.parse(String(chunk)) as Record<string, any>
        inputs.push(message)
        if (message.type !== 'control_response') return
        responses.push(message)
        const requestId = message.response?.request_id
        if (requestId === 'approval-1') {
          stdout.write(`${JSON.stringify({
            type: 'control_request',
            request_id: 'question-1',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'AskUserQuestion',
              tool_use_id: 'question-tool-1',
              input: {
                questions: [{
                  question: '使用哪种语言？',
                  header: '语言',
                  options: [{ label: 'TypeScript' }, { label: 'Rust' }],
                }],
              },
            },
          })}\n`)
        } else if (requestId === 'question-1') {
          stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success' })}\n`)
          stdout.end()
          stderr.end()
        }
      })
      queueMicrotask(() => stdout.write(`${JSON.stringify({
        type: 'control_request',
        request_id: 'approval-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          tool_use_id: 'bash-tool-1',
          input: { command: 'pwd' },
          decision_reason: '需要执行命令',
        },
      })}\n`))
      return Object.assign(new EventEmitter(), { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); stdin.end(); this.emit('close', 0); return true } })
    }) as never,
  })

  const chunks = []
  for await (const chunk of driver.executeTurn({
    sessionId: 'claude-interaction',
    messages: [],
    prompt: '执行',
    permission: { sandboxMode: 'workspace-write', approvalPolicy: 'ask' },
  })) {
    chunks.push(chunk)
    if (chunk.type === 'permission-request') driver.respondPermission('claude-interaction', { requestId: chunk.requestId, approved: true })
    if (chunk.type === 'question-request') driver.respondQuestion('claude-interaction', {
      requestId: chunk.requestId,
      answers: [{ id: 'question-1', selected: ['TypeScript'] }],
    })
  }

  assert.deepEqual(chunks, [
    { type: 'permission-request', requestId: 'approval-1', kind: 'Bash', toolName: 'Bash', callId: 'bash-tool-1', detail: '需要执行命令' },
    { type: 'question-request', requestId: 'question-1', questions: [{ id: 'question-1', question: '使用哪种语言？', header: '语言', options: [{ label: 'TypeScript' }, { label: 'Rust' }] }] },
    { type: 'finish', reason: 'stop' },
  ])
  assert.deepEqual(responses, [
    {
      type: 'control_response',
      response: {
        subtype: 'success', request_id: 'approval-1',
        response: { behavior: 'allow', updatedInput: { command: 'pwd' }, decisionClassification: 'user_temporary', toolUseID: 'bash-tool-1' },
      },
    },
    {
      type: 'control_response',
      response: {
        subtype: 'success', request_id: 'question-1',
        response: {
          behavior: 'allow',
          updatedInput: {
            questions: [{ question: '使用哪种语言？', header: '语言', options: [{ label: 'TypeScript' }, { label: 'Rust' }] }],
            answers: { '使用哪种语言？': 'TypeScript' },
          },
          decisionClassification: 'user_temporary',
          toolUseID: 'question-tool-1',
        },
      },
    },
  ])
  assert.deepEqual(inputs.slice(0, 2), [
    { type: 'control_request', request_id: 'initialize:claude-interaction', request: { subtype: 'initialize' } },
    { type: 'user', session_id: '', message: { role: 'user', content: [{ type: 'text', text: '执行' }] }, parent_tool_use_id: null },
  ])
  assert.equal(driver.descriptor.capabilities?.includes('permission'), true)
  assert.equal(driver.descriptor.capabilities?.includes('questions'), true)
  driver.dispose()
})

for (const outcome of ['allowed-once', 'rejected', 'cancelled', 'legacy', 'unavailable'] as const) {
  test(`Claude bypass mode handles DSH approval outcome ${outcome}`, { timeout: 5_000 }, async () => {
    const sessionId = 'claude-approval'
    const adapterId = 'claude-code'
    const agent = { session: { id: sessionId } }
    const nativeApprovalMode = outcome === 'legacy' ? 'inherit' : 'full-access-confirm'
    const permission = resolveNativeApprovalPermission({ adapterId, nativeApprovalMode }, {
      sandboxMode: 'danger-full-access', approvalPolicy: 'never',
    })!
    const command = { command: 'printf "%s\\n" reviewed' }
    const decision = Promise.withResolvers<string>()
    const requested = Promise.withResolvers<unknown>()
    const policyChanges: string[] = []
    let policy = 'never'
    let cliStarted = false
    let cliReply: Record<string, unknown> | undefined
    const approval = {
      effectivePolicy: () => policy,
      overrideOf: () => outcome === 'unavailable' ? undefined : policy,
      setPolicy(_agent: unknown, next: string) { policy = next; policyChanges.push(next) },
      request(request: unknown) {
        if (policy === 'never') return 'rejected'
        requested.resolve(request)
        return decision.promise
      },
    }
    const nativeSessions = createCodingNsNativeSessionBridge({
      get(name: string) {
        if (name === 'agents') return { get: (id: string) => id === sessionId ? agent : undefined }
        if (name === 'approval') return approval
      },
    } as never)
    const driver = new ClaudeCodeDriver({
      binaries: ['fake-claude.exe'],
      spawnSync: (() => ({ status: 0, stdout: 'claude 2.1.288', stderr: '' })) as never,
      spawn: ((_command: string, args: string[]) => {
        cliStarted = true
        assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2),
          ['--permission-mode', 'bypassPermissions'])
        assert.deepEqual(args.slice(args.indexOf('--permission-prompt-tool'), args.indexOf('--permission-prompt-tool') + 2),
          ['--permission-prompt-tool', 'stdio'])
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const stdin = new PassThrough()
        const send = (event: unknown) => stdout.write(`${JSON.stringify(event)}\n`)
        stdin.on('data', chunk => {
          const message = JSON.parse(String(chunk))
          if (message.type === 'user') {
            send({ type: 'control_request', request_id: 'approval-1', request: {
              subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'bash-1', input: command, decision_reason: 'Review this command',
            } })
          }
          if (message.type === 'control_response') {
            cliReply = message.response.response
            send({ type: 'result', subtype: 'success' })
          }
        })
        return Object.assign(new EventEmitter(), { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } })
      }) as never,
    })
    const registry = new CodingNsCliAdapterRegistry([driver], {}, { nativeSessions })
    const projector = new CodingNsDshMessageProjector({
      adapterId, sessionId, permission, nativeSessions, respondPermission: response => registry.respondPermission(sessionId, response),
    })
    const running = (async () => {
      for await (const event of registry.execute({ adapterId, sessionId, messages: [], prompt: 'Review tool usage', permission })) {
        await projector.push(event)
      }
    })()
    try {
      if (outcome === 'unavailable') {
        await assert.rejects(running, /DSH interactive approval is unavailable/u)
        assert.equal(cliStarted, false)
        assert.deepEqual(policyChanges, [])
        return
      }
      if (outcome !== 'legacy') {
        const request = await Promise.race([requested.promise, running.then(() => {
          throw new Error('Claude finished before DSH requested approval')
        })])
        assert.deepEqual(request, { agent, toolName: 'Bash', callId: 'bash-1', reason: 'Review this command' })
        assert.equal(cliReply, undefined)
        assert.equal(policy, 'never')
        assert.deepEqual(policyChanges, ['ask', 'never'])
        decision.resolve(outcome)
      }
      await running
      assert.equal(cliReply?.behavior, outcome === 'allowed-once' ? 'allow' : 'deny')
      assert.equal(cliReply?.toolUseID, 'bash-1')
      if (outcome === 'allowed-once') assert.deepEqual(cliReply?.updatedInput, command)
      if (outcome === 'legacy') {
        assert.deepEqual(policyChanges, [])
        assert.match(String(cliReply?.message), /never/u)
      }
    } finally {
      decision.resolve('cancelled')
      await registry.dispose()
    }
  })
}

test('Claude stdio 提问在完全权限下仍进入 DSH 组件，多选和自定义回答按原题文本回传', async () => {
  const questions = [
    { question: '  选择需要的能力  ', header: '能力', options: [{ label: '流式' }, { label: '续接' }], multiSelect: true },
    { question: '补充需求', header: '需求', options: [{ label: '默认' }, { label: '自定义' }], multiSelect: false },
  ]
  const responses: Array<Record<string, any>> = []
  const asked: Array<Record<string, any>> = []
  const driver = new ClaudeCodeDriver({
    binaries: ['fake-claude.exe'],
    spawnSync: (() => ({ status: 0, stdout: 'claude 2.1.288', stderr: '' })) as never,
    spawn: ((_command: string, args: string[]) => {
      assert.deepEqual(args.slice(args.indexOf('--permission-prompt-tool'), args.indexOf('--permission-prompt-tool') + 2), ['--permission-prompt-tool', 'stdio'])
      assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), ['--permission-mode', 'bypassPermissions'])
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = new PassThrough()
      stdin.on('data', (chunk) => {
        const message = JSON.parse(String(chunk)) as Record<string, any>
        if (message.type === 'user') {
          stdout.write(`${JSON.stringify({
            type: 'control_request', request_id: 'question-native',
            request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'question-use', input: { questions } },
          })}\n`)
        }
        if (message.type !== 'control_response') return
        responses.push(message)
        // 模拟 CLI 消费答案后恢复同一轮输出，组件不能把问题变成一个新回合。
        stdout.write(`${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '已收到回答' } } })}\n`)
        stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success' })}\n`)
        stdout.end()
        stderr.end()
      })
      return Object.assign(new EventEmitter(), { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); stdin.end(); this.emit('close', 0); return true } })
    }) as never,
  })
  const projector = new CodingNsDshMessageProjector({
    adapterId: 'claude-code', sessionId: 'claude-native-question',
    nativeSessions: {
      async askQuestions(sessionId, request) {
        asked.push({ sessionId, request })
        return {
          requestId: request.requestId,
          answers: [{ id: 'question-1', selected: ['流式', '续接'] }, { id: 'question-2', selected: [], custom: '  保留中文  ' }],
        }
      },
    } as never,
    respondQuestion: (response) => driver.respondQuestion('claude-native-question', response),
  })
  const chunks = []
  try {
    for await (const event of driver.executeTurn({
      sessionId: 'claude-native-question', messages: [], prompt: '测试提问组件',
      permission: { sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
    })) chunks.push(...await projector.push(event))
    assert.equal(asked.length, 1)
    assert.equal(asked[0]?.sessionId, 'claude-native-question')
    assert.equal(asked[0]?.request.questions[0].multiSelect, true)
    assert.deepEqual(responses, [{
      type: 'control_response', response: {
        subtype: 'success', request_id: 'question-native',
        response: {
          behavior: 'allow',
          updatedInput: { questions, answers: { '  选择需要的能力  ': '流式, 续接', '补充需求': '保留中文' } },
          decisionClassification: 'user_temporary', toolUseID: 'question-use',
        },
      },
    }])
    assert.equal(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '已收到回答'), true)
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    driver.dispose()
  }
})

test('Claude stream-json 保留 tool_use 与 tool_result 的完整生命周期', async () => {
  const driver = new ClaudeCodeDriver({
    binaries: ['fake-claude.exe'],
    spawnSync: (() => ({ status: 0, stdout: 'claude 1.2.3', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      queueMicrotask(() => {
        stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'claude-call-1', name: 'Read', input: { file_path: 'a.ts' } }] } })}\n`)
        stdout.write(`${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'claude-call-1', content: '文件内容' }] } })}\n`)
        stdout.write(`${JSON.stringify({ type: 'result', usage: { input_tokens: 100, output_tokens: 3, cache_read_input_tokens: 40, cache_creation_input_tokens: 5, total_tokens: 148 } })}\n`)
        stdout.end()
        stderr.end()
      })
      return Object.assign(new EventEmitter(), { stdout, stderr, stdin: new PassThrough(), kill() { this.emit('close', 0); return true } })
    }) as never,
  })
  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'claude-tools', messages: [], prompt: '读取' })) chunks.push(chunk)
  assert.deepEqual(chunks, [
    { type: 'tool-event', toolName: 'Read', callId: 'claude-call-1', input: '{"file_path":"a.ts"}', status: 'running' },
    { type: 'tool-event', toolName: 'Read', callId: 'claude-call-1', output: '文件内容', outputMode: 'snapshot', status: 'completed' },
    { type: 'usage', inputTokens: 100, outputTokens: 3, cacheReadTokens: 40, cacheWriteTokens: 5, uncachedInputTokens: 100, totalTokens: 148, cacheHitRate: 27.5862 },
    { type: 'finish', reason: 'stop' },
  ])
})

test('Claude stream-json 不重复投影 assistant 结算快照，并按工具切换消息段', async () => {
  const driver = new ClaudeCodeDriver({
    binaries: ['fake-claude.exe'],
    spawnSync: (() => ({ status: 0, stdout: 'claude 1.2.3', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      queueMicrotask(() => {
        const streamEvent = (event: Record<string, unknown>): void => {
          stdout.write(`${JSON.stringify({ type: 'stream_event', event })}\n`)
        }
        streamEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: '工具前' } })
        stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '工具前' }] } })}\n`)
        // Claude Code 可能在同一块内容结算时重复发送完整 assistant 快照。
        // 快照不是正文增量，不能再次追加到 DSH 消息。
        stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '工具前' }] } })}\n`)
        streamEvent({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'pwd' } } })
        stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'pwd' } }] } })}\n`)
        stdout.write(`${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: '/workspace' }] } })}\n`)
        streamEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: '工具后' } })
        stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '工具后' }] } })}\n`)
        stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '工具后' }] } })}\n`)
        stdout.write(`${JSON.stringify({ type: 'result' })}\n`)
        stdout.end()
        stderr.end()
      })
      return Object.assign(new EventEmitter(), { stdout, stderr, stdin: new PassThrough(), kill() { this.emit('close', 0); return true } })
    }) as never,
  })

  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'claude-segments', messages: [], prompt: '执行' })) chunks.push(chunk)
  assert.equal(driver.supportsToolStepSplitting, true)
  assert.deepEqual(chunks.filter((chunk) => chunk.type === 'text-delta'), [
    { type: 'text-delta', text: '工具前', messageId: 'assistant-claude-code-claude-segments-0' },
    { type: 'text-delta', text: '工具后', messageId: 'assistant-claude-code-claude-segments-1' },
  ])
  assert.equal(chunks.some((chunk) => chunk.type === 'text-snapshot' || chunk.type === 'reasoning-snapshot'), false)
  const normalizer = new CodingNsAgentEventNormalizer()
  const normalized = chunks.flatMap((chunk) => normalizer.push(chunk))
  assert.deepEqual(normalized.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text), ['工具前', '工具后'])
  assert.equal(chunks.filter((chunk) => chunk.type === 'tool-event' && chunk.status === 'completed').length, 1)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: 'stop' })
  driver.dispose()
})
