import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CodingNsDshToolHistoryProjector } from '../data/build/dist/host/cli-adapters/dsh-tool-history.js'
import { CommandCodeDriver } from '../data/build/dist/host/cli-adapters/command-code-driver.js'
import { ClaudeCodeDriver } from '../data/build/dist/host/cli-adapters/claude-driver.js'
import { KimiCliDriver } from '../data/build/dist/host/cli-adapters/kimi-driver.js'
import { GeminiCliDriver } from '../data/build/dist/host/cli-adapters/gemini-driver.js'
import { PiAgentDriver } from '../data/build/dist/host/cli-adapters/pi-driver.js'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { OpenCodeDriver } from '../data/build/dist/host/cli-adapters/opencode-driver.js'
import { GrokBuildDriver } from '../data/build/dist/host/cli-adapters/grok-driver.js'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function createSink() {
  const calls: Array<{ sessionId: string; call: Record<string, unknown> }> = []
  const results: Array<{ handle: Record<string, unknown>; result: Record<string, unknown> }> = []
  const bridge = {
    appendToolCall(sessionId: string, call: Record<string, unknown>) {
      calls.push({ sessionId, call })
      return { sessionId, turn: 1, step: 1, callId: String(call.callId), callSeq: calls.length }
    },
    appendToolResult(handle: Record<string, unknown>, result: Record<string, unknown>) {
      results.push({ handle, result })
      return true
    },
  }
  return { bridge, calls, results }
}

test('公共工具投影层聚合生命周期并提取 Provider 文本块', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-1')
  projector.observe({ type: 'tool-event', toolName: 'read_directory', callId: 'call-1', input: '{"path":"."}', status: 'running' })
  projector.observe({
    type: 'tool-event',
    toolName: 'tool',
    callId: 'call-1',
    output: '[{"type":"text","text":"Found 2 items"}]',
    outputMode: 'snapshot',
    status: 'completed',
  })
  projector.finalize('stop')

  assert.deepEqual(sink.calls, [{
    sessionId: 'session-1',
    call: { callId: 'call-1', name: 'read_directory', arguments: '{"path":"."}' },
  }])
  assert.deepEqual(sink.results[0]?.result, { output: 'Found 2 items', isError: false })
})

test('空的 question 工具输入等待问题事件补齐后再落盘', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'question-history')
  projector.observe({ type: 'tool-event', toolName: 'question', callId: 'question-call', input: '{}', status: 'running' })
  assert.deepEqual(sink.calls, [])

  const input = JSON.stringify({
    requestId: 'que-history',
    questions: [{ id: 'status', question: '选择状态', options: [{ label: '完成' }, { label: '进行中' }] }],
  })
  projector.observe({ type: 'tool-event', toolName: 'question', callId: 'question-call', input, status: 'running' })
  assert.deepEqual(sink.calls[0]?.call, { callId: 'question-call', name: 'question', arguments: input })
  projector.observe({ type: 'tool-event', toolName: 'question', callId: 'question-call', input: '{}', status: 'running' })
  assert.deepEqual(sink.calls[0]?.call, { callId: 'question-call', name: 'question', arguments: input })

  const output = JSON.stringify({ requestId: 'que-history', answers: [{ id: 'status', selected: ['完成'] }], providerAnswers: [['完成']] })
  projector.observe({ type: 'tool-event', toolName: 'question', callId: 'question-call', output, outputMode: 'snapshot', status: 'completed' })
  projector.finalize('stop')
  assert.deepEqual(sink.results[0]?.result, { output, isError: false })
})

test('空的 OpenCode write 输入等待完整参数后再落盘为 DSH 写入工具', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'opencode-write-history')
  projector.observe({ type: 'tool-event', toolName: 'write', callId: 'write-1', input: '{}', status: 'started' })
  assert.deepEqual(sink.calls, [])
  const input = JSON.stringify({ path: '/workspace/jokes.md', content: '# 笑话\n' })
  projector.observe({ type: 'tool-event', toolName: 'write', callId: 'write-1', input, status: 'running' })
  assert.deepEqual(sink.calls[0]?.call, {
    callId: 'write-1',
    name: 'write',
    arguments: JSON.stringify({ content: '# 笑话\n', file_path: '/workspace/jokes.md' }),
  })
  // Provider 随后的 called 空快照不能把已收到的 input.ended 参数清空。
  projector.observe({ type: 'tool-event', toolName: 'write', callId: 'write-1', input: '{}', status: 'running' })
  assert.deepEqual(sink.calls[0]?.call, {
    callId: 'write-1',
    name: 'write',
    arguments: JSON.stringify({ content: '# 笑话\n', file_path: '/workspace/jokes.md' }),
  })
  projector.observe({ type: 'tool-event', toolName: 'write', callId: 'write-1', output: 'Wrote file successfully', outputMode: 'snapshot', status: 'completed' })
  projector.finalize('stop')
  assert.deepEqual(sink.results[0]?.result, {
    output: 'Wrote file successfully',
    isError: false,
    meta: { diffs: [{ path: '/workspace/jokes.md', oldText: null, newText: '# 笑话\n' }] },
  })
})

test('空的 OpenCode execute 输入等待 Code Mode 子工具明细后再落盘', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'opencode-execute-history')
  projector.observe({ type: 'tool-event', toolName: 'execute', callId: 'execute-1', input: '{}', status: 'started' })
  assert.deepEqual(sink.calls, [])
  const input = JSON.stringify({ toolCalls: [{ tool: 'websearch', status: 'running', input: { query: '今天新闻' } }] })
  projector.observe({ type: 'tool-event', toolName: 'execute', callId: 'execute-1', input, status: 'running' })
  assert.deepEqual(sink.calls[0]?.call, { callId: 'execute-1', name: 'execute', arguments: input })
  projector.observe({ type: 'tool-event', toolName: 'execute', callId: 'execute-1', input: '{}', status: 'running' })
  assert.deepEqual(sink.calls[0]?.call, { callId: 'execute-1', name: 'execute', arguments: input })
  projector.observe({ type: 'tool-event', toolName: 'execute', callId: 'execute-1', output: '搜索完成', outputMode: 'snapshot', status: 'completed' })
  projector.finalize('stop')
  assert.deepEqual(sink.results[0]?.result, { output: '搜索完成', isError: false })
})

test('所有工具都等待 input.started 的空占位被完整参数替换', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'opencode-generic-input-history')
  projector.observe({ type: 'tool-event', toolName: 'websearch', callId: 'search-1', status: 'started' })
  assert.deepEqual(sink.calls, [])
  const input = JSON.stringify({ query: '今天新闻' })
  projector.observe({ type: 'tool-event', toolName: 'websearch', callId: 'search-1', input, status: 'running' })
  assert.deepEqual(sink.calls[0]?.call, { callId: 'search-1', name: 'websearch', arguments: input })
})

test('公共工具投影层在没有事件总线时立即追加原生工具事件', () => {
  const calls: string[] = []
  const bridge = {
    supportsEvents: false,
    appendToolCall() {
      calls.push('tool/call')
      return { sessionId: 'session-deferred', turn: 1, step: 1, callId: 'call-1', callSeq: 1 }
    },
    appendToolResult() {
      calls.push('tool/result')
      return true
    },
  }
  const projector = new CodingNsDshToolHistoryProjector(bridge as never, 'session-deferred')
  projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'call-1', input: 'pwd', status: 'running' })
  projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'call-1', output: '/workspace', outputMode: 'snapshot', status: 'completed' })
  projector.finalize('stop')

  assert.deepEqual(calls, ['tool/call', 'tool/result'])
})

test('公共工具投影层在事件总线存在时也立即追加原生工具事件', async () => {
  const calls: string[] = []
  const session = {}
  let onEvent: ((subject: unknown, event: unknown) => void) | undefined
  const bridge = {
    supportsEvents: true,
    get() { return session },
    subscribe(handlers: { onEvent?: (subject: unknown, event: unknown) => void }) {
      onEvent = handlers.onEvent
      return () => { onEvent = undefined }
    },
    appendToolCall() {
      calls.push('tool/call')
      return { sessionId: 'session-ordered', turn: 1, step: 1, callId: 'call-1', callSeq: 1 }
    },
    appendToolResult() {
      calls.push('tool/result')
      return true
    },
  }
  const projector = new CodingNsDshToolHistoryProjector(bridge as never, 'session-ordered')
  projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'call-1', input: 'pwd', status: 'completed' })
  assert.deepEqual(calls, ['tool/call', 'tool/result'])
  onEvent?.(session, { type: 'assistant/message' })
  await Promise.resolve()
  projector.finalize('stop')
  assert.deepEqual(calls, ['tool/call', 'tool/result'])
})

test('公共工具投影层在正文先于工具通知时不复制正文到工具声明', async () => {
  const calls: string[] = []
  const toolCalls: Array<Record<string, unknown>> = []
  const session = {}
  let onEvent: ((subject: unknown, event: unknown) => void) | undefined
  const bridge = {
    supportsEvents: true,
    get() { return session },
    subscribe(handlers: { onEvent?: (subject: unknown, event: unknown) => void }) {
      onEvent = handlers.onEvent
      return () => { onEvent = undefined }
    },
    appendToolCall(_sessionId: string, call: Record<string, unknown>) {
      toolCalls.push(call)
      calls.push('tool/call')
      return { sessionId: 'session-text-first', turn: 1, step: 1, callId: 'call-text-first', callSeq: 1 }
    },
    appendToolResult() {
      calls.push('tool/result')
      return true
    },
  }
  const projector = new CodingNsDshToolHistoryProjector(bridge as never, 'session-text-first')
  onEvent?.(session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '先说明执行计划。' }] } },
  })
  projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'call-text-first', input: 'pwd', status: 'completed' })
  assert.deepEqual(calls, ['tool/call', 'tool/result'])
  await Promise.resolve()

  assert.equal('precedingAssistantContent' in (toolCalls[0] ?? {}), false)
})

test('公共工具投影层不会把已结算的历史 tool-call 复制到新工具声明', async () => {
  const toolCalls: Array<Record<string, unknown>> = []
  const session = {}
  let onEvent: ((subject: unknown, event: unknown) => void) | undefined
  const bridge = {
    supportsEvents: true,
    get() { return session },
    subscribe(handlers: { onEvent?: (subject: unknown, event: unknown) => void }) {
      onEvent = handlers.onEvent
      return () => { onEvent = undefined }
    },
    appendToolCall(_sessionId: string, call: Record<string, unknown>) {
      toolCalls.push(call)
      return { sessionId: 'session-no-duplicate-calls', turn: 1, step: 1, callId: String(call.callId), callSeq: toolCalls.length }
    },
    appendToolResult() { return true },
  }
  const projector = new CodingNsDshToolHistoryProjector(bridge as never, 'session-no-duplicate-calls')

  onEvent?.(session, {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '继续执行。' },
          { type: 'tool-call', id: 'old-call', name: 'bash', arguments: '{}' },
        ],
      },
    },
  })
  projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'new-call', input: 'pwd', status: 'completed', output: '/workspace', outputMode: 'snapshot' })
  await Promise.resolve()

  assert.equal('precedingAssistantContent' in (toolCalls[0] ?? {}), false)
})

test('公共工具投影层优先按通知顺序保存外部工具标记，不追加原生 call/result', () => {
  const markers: Array<Record<string, unknown>> = []
  const bridge = {
    appendExternalToolEvent(_sessionId: string, marker: Record<string, unknown>) {
      markers.push(marker)
      return true
    },
  }
  const projector = new CodingNsDshToolHistoryProjector(bridge as never, 'session-timeline')
  assert.equal(projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'bash-1', input: 'pwd', status: 'running' })?.phase, 'start')
  assert.equal(projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'bash-1', output: '/workspace', outputMode: 'snapshot', status: 'completed' })?.phase, 'update')
  projector.finalize('stop')

  assert.deepEqual(markers.map((marker) => ({ phase: marker.phase, status: marker.status, output: marker.output })), [
    { phase: 'start', status: 'running', output: undefined },
    { phase: 'update', status: 'completed', output: '/workspace' },
  ])
})

test('公共工具投影层在 step 尚未打开时等待并补写持久起点', async () => {
  const session = {}
  const markers: Array<Record<string, unknown>> = []
  let stepOpen = false
  let onEvent: ((subject: unknown, event: unknown) => void) | undefined
  const bridge = {
    supportsEvents: true,
    get() { return session },
    subscribe(handlers: { onEvent?: (subject: unknown, event: unknown) => void }) {
      onEvent = handlers.onEvent
      return () => { onEvent = undefined }
    },
    appendExternalToolEvent(_sessionId: string, marker: Record<string, unknown>) {
      if (!stepOpen) return false
      markers.push(marker)
      return true
    },
  }
  const projector = new CodingNsDshToolHistoryProjector(bridge as never, 'session-race')
  assert.deepEqual(projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'bash-race', input: 'pwd', status: 'running' }), {
    source: 'codingns-external-tool',
    phase: 'start',
    callId: 'bash-race',
    name: 'bash',
    arguments: '{"command":"pwd"}',
    status: 'running',
  })
  stepOpen = true
  onEvent?.(session, { type: 'step/start' })
  await Promise.resolve()
  assert.deepEqual(markers.map((marker) => marker.phase), ['start'])
  assert.deepEqual(projector.observe({ type: 'tool-event', toolName: 'bash', callId: 'bash-race', output: '/workspace', outputMode: 'snapshot', status: 'completed' }), {
    source: 'codingns-external-tool',
    phase: 'update',
    callId: 'bash-race',
    name: 'bash',
    arguments: '{"command":"pwd"}',
    status: 'completed',
    output: '/workspace',
  })
  assert.deepEqual(markers.map((marker) => marker.phase), ['start', 'update'])
  projector.finalize('stop')
})

test('公共工具投影层统一映射 edit_file 并生成 DSH diff 元数据', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-edit')
  projector.observe({
    type: 'tool-event',
    toolName: 'edit_file',
    callId: 'edit-1',
    input: JSON.stringify({ filePath: '/workspace/a.ts', oldString: 'old', newString: 'new', replaceAll: true }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'tool',
    callId: 'edit-1',
    output: 'Updated /workspace/a.ts',
    outputMode: 'snapshot',
    status: 'completed',
  })
  projector.finalize('stop')

  assert.deepEqual(sink.calls[0]?.call, {
    callId: 'edit-1',
    name: 'edit',
    arguments: JSON.stringify({ file_path: '/workspace/a.ts', old_string: 'old', new_string: 'new', replace_all: true }),
  })
  assert.deepEqual(sink.results[0]?.result, {
    output: 'Updated /workspace/a.ts',
    isError: false,
    meta: { diffs: [{ path: '/workspace/a.ts', oldText: 'old', newText: 'new' }] },
  })
})

test('公共工具投影层把 Grok search_replace 映射为 DSH edit 并生成 diff 元数据', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-grok-edit')
  projector.observe({
    type: 'tool-event',
    toolName: 'search_replace',
    callId: 'replace-1',
    input: JSON.stringify({
      file_path: '/workspace/src/host/lan-access-dsh.ts',
      old_string: 'const dshPort = input.dshPort',
      new_string: 'const dshPort = resolveLanAccessDshStartPort(input.dshPort)',
    }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'search_replace',
    callId: 'replace-1',
    output: 'The file /workspace/src/host/lan-access-dsh.ts has been updated successfully.',
    outputMode: 'snapshot',
    status: 'completed',
  })
  projector.finalize('stop')

  assert.deepEqual(sink.calls[0]?.call, {
    callId: 'replace-1',
    name: 'edit',
    arguments: JSON.stringify({
      file_path: '/workspace/src/host/lan-access-dsh.ts',
      old_string: 'const dshPort = input.dshPort',
      new_string: 'const dshPort = resolveLanAccessDshStartPort(input.dshPort)',
    }),
  })
  assert.deepEqual(sink.results[0]?.result, {
    output: 'The file /workspace/src/host/lan-access-dsh.ts has been updated successfully.',
    isError: false,
    meta: {
      diffs: [{
        path: '/workspace/src/host/lan-access-dsh.ts',
        oldText: 'const dshPort = input.dshPort',
        newText: 'const dshPort = resolveLanAccessDshStartPort(input.dshPort)',
      }],
    },
  })
})

test('Grok search_replace 空 old_string 的新建仍落成 DSH edit 卡片', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-grok-create')
  projector.observe({
    type: 'tool-event',
    toolName: 'search_replace',
    callId: 'create-1',
    input: JSON.stringify({
      file_path: '/workspace/docs/new.md',
      old_string: '',
      new_string: '# 记录\n',
    }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'search_replace',
    callId: 'create-1',
    output: 'The file /workspace/docs/new.md has been updated successfully.',
    outputMode: 'snapshot',
    status: 'completed',
  })
  projector.finalize('stop')

  assert.equal(sink.calls[0]?.call.name, 'edit')
  assert.deepEqual(JSON.parse(String(sink.calls[0]?.call.arguments)), {
    file_path: '/workspace/docs/new.md',
    old_string: '',
    new_string: '# 记录\n',
  })
  assert.deepEqual(sink.results[0]?.result.meta, {
    diffs: [{ path: '/workspace/docs/new.md', oldText: '', newText: '# 记录\n' }],
  })
})

test('公共工具投影层把 Codex fileChange 归一为 DSH edit 并保留多文件 Diff', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-codex-file-change')
  projector.observe({
    type: 'tool-event',
    toolName: 'edit_file',
    callId: 'file-change-1',
    input: JSON.stringify({
      changes: [{
        file_path: '/workspace/a.ts',
        kind: 'update',
        diff: '@@ -1 +1 @@\n-old\n+new',
      }, {
        file_path: '/workspace/b.ts',
        kind: 'delete',
        diff: '@@ -1 +1 @@\n-removed\n',
      }],
    }),
    status: 'running',
  })
  projector.observe({ type: 'tool-event', toolName: 'edit_file', callId: 'file-change-1', status: 'completed' })
  projector.finalize('stop')

  assert.equal(sink.calls[0]?.call.name, 'edit')
  assert.deepEqual(JSON.parse(sink.calls[0]?.call.arguments ?? '{}'), {
    changes: [{
      file_path: '/workspace/a.ts',
      kind: 'update',
      diff: '@@ -1 +1 @@\n-old\n+new',
    }, {
      file_path: '/workspace/b.ts',
      kind: 'delete',
      diff: '@@ -1 +1 @@\n-removed\n',
    }],
    file_path: '/workspace/a.ts',
    old_string: 'old',
    new_string: 'new',
  })
  assert.deepEqual(sink.results[0]?.result.meta, {
    diffs: [
      { path: '/workspace/a.ts', oldText: 'old', newText: 'new' },
      { path: '/workspace/b.ts', oldText: 'removed', newText: '' },
    ],
  })
})

test('Codex 编辑参数只统计真实变更行，不把 unified diff 上下文算进编辑行数', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-codex-line-stats')
  projector.observe({
    type: 'tool-event',
    toolName: 'edit_file',
    callId: 'edit-line-stats',
    input: JSON.stringify({
      changes: [{
        file_path: '/workspace/a.ts',
        kind: 'update',
        diff: '@@ -1,3 +1,3 @@\n keep\n-old\n+new\n tail',
      }],
    }),
    status: 'running',
  })
  projector.observe({ type: 'tool-event', toolName: 'edit_file', callId: 'edit-line-stats', status: 'completed' })
  projector.finalize('stop')

  assert.deepEqual(JSON.parse(sink.calls[0]?.call.arguments ?? '{}'), {
    changes: [{
      file_path: '/workspace/a.ts',
      kind: 'update',
      diff: '@@ -1,3 +1,3 @@\n keep\n-old\n+new\n tail',
    }],
    file_path: '/workspace/a.ts',
    old_string: 'old',
    new_string: 'new',
  })
  assert.deepEqual(sink.results[0]?.result.meta, {
    diffs: [{ path: '/workspace/a.ts', oldText: 'keep\nold\ntail', newText: 'keep\nnew\ntail' }],
  })
})

test('公共工具投影层把 shell 别名归一为 bash 且失败终态只记录一次', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-shell')
  projector.observe({ type: 'tool-event', toolName: 'shell_command', callId: 'shell-1', input: '{"command":"exit 2"}', status: 'running' })
  projector.observe({ type: 'tool-event', toolName: 'tool', callId: 'shell-1', error: 'exit 2', status: 'failed' })
  projector.finalize('error', '不应重复')

  assert.equal(sink.calls[0]?.call.name, 'bash')
  assert.deepEqual(sink.results.map(({ result }) => result), [{ output: 'exit 2', isError: true, error: 'exit 2' }])
})

test('公共工具投影层把 Grok run_terminal_command 映射为 DSH bash', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-grok-shell')
  projector.observe({
    type: 'tool-event',
    toolName: 'run_terminal_command',
    callId: 'shell-1',
    input: JSON.stringify({ command: 'node --test tests/lan-access-dsh.spec.ts', description: 'Run lan-access tests' }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'run_terminal_command',
    callId: 'shell-1',
    output: 'ok',
    outputMode: 'snapshot',
    status: 'completed',
  })
  projector.finalize('stop')

  assert.deepEqual(sink.calls[0]?.call, {
    callId: 'shell-1',
    name: 'bash',
    arguments: JSON.stringify({
      command: 'node --test tests/lan-access-dsh.spec.ts',
      description: 'Run lan-access tests',
    }),
  })
  assert.deepEqual(sink.results[0]?.result, { output: 'ok', isError: false })
})

test('公共工具投影层把 Grok read 的 target_file 改名为 file_path', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-grok-read')
  projector.observe({
    type: 'tool-event',
    toolName: 'read',
    callId: 'read-1',
    input: JSON.stringify({ target_file: '/workspace/src/host/lan-access-dsh.ts', offset: 200, limit: 80 }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'read',
    callId: 'read-1',
    output: 'source',
    outputMode: 'snapshot',
    status: 'completed',
  })
  projector.finalize('stop')

  assert.equal(sink.calls[0]?.call.name, 'read')
  assert.deepEqual(JSON.parse(String(sink.calls[0]?.call.arguments)), {
    file_path: '/workspace/src/host/lan-access-dsh.ts',
    offset: 200,
    limit: 80,
  })
})

test('公共工具投影层把 Antigravity ACP 的 write/edit/read/run_command 参数归一并生成 DSH Diff 元数据', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'session-agy-acp')

  projector.observe({
    type: 'tool-event',
    toolName: 'write_file',
    callId: 'agy-write',
    input: JSON.stringify({ Path: '/workspace/new.ts', Content: 'export const x = 1\n', Overwrite: true }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'write_file',
    callId: 'agy-write',
    output: 'Created file.',
    outputMode: 'snapshot',
    status: 'completed',
  })

  projector.observe({
    type: 'tool-event',
    toolName: 'edit_file',
    callId: 'agy-edit-single',
    input: JSON.stringify({ Path: '/workspace/a.ts', Target: 'const a = 1', Replacement: 'const a = 2' }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'edit_file',
    callId: 'agy-edit-single',
    output: 'Edited file.',
    outputMode: 'snapshot',
    status: 'completed',
  })

  projector.observe({
    type: 'tool-event',
    toolName: 'edit_file',
    callId: 'agy-edit-multi',
    input: JSON.stringify({
      Path: '/workspace/b.ts',
      Edits: [
        { Target: 'foo()', Replacement: 'bar()' },
        { Target: 'baz()', Replacement: 'qux()' },
      ],
    }),
    status: 'running',
  })
  projector.observe({
    type: 'tool-event',
    toolName: 'edit_file',
    callId: 'agy-edit-multi',
    output: 'Applied 2 edits.',
    outputMode: 'snapshot',
    status: 'completed',
  })

  projector.observe({
    type: 'tool-event',
    toolName: 'read_file',
    callId: 'agy-read',
    input: JSON.stringify({ Path: '/workspace/readme.md', StartLine: 1, EndLine: 20 }),
    status: 'completed',
    output: 'hello',
    outputMode: 'snapshot',
  })

  projector.observe({
    type: 'tool-event',
    toolName: 'run_command',
    callId: 'agy-cmd',
    input: JSON.stringify({ CommandLine: 'pnpm run typecheck', toolSummary: 'Type check', WaitMsBeforeAsync: 5000 }),
    status: 'completed',
    output: 'ok',
    outputMode: 'snapshot',
  })

  projector.finalize('stop')

  assert.equal(sink.calls[0]?.call.name, 'write')
  assert.deepEqual(JSON.parse(String(sink.calls[0]?.call.arguments)), {
    Overwrite: true,
    file_path: '/workspace/new.ts',
    content: 'export const x = 1\n',
  })
  assert.deepEqual(sink.results[0]?.result.meta, {
    diffs: [{ path: '/workspace/new.ts', oldText: null, newText: 'export const x = 1\n' }],
  })

  assert.equal(sink.calls[1]?.call.name, 'edit')
  assert.deepEqual(JSON.parse(String(sink.calls[1]?.call.arguments)), {
    file_path: '/workspace/a.ts',
    old_string: 'const a = 1',
    new_string: 'const a = 2',
  })
  assert.deepEqual(sink.results[1]?.result.meta, {
    diffs: [{ path: '/workspace/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }],
  })

  assert.equal(sink.calls[2]?.call.name, 'edit')
  assert.deepEqual(JSON.parse(String(sink.calls[2]?.call.arguments)), {
    file_path: '/workspace/b.ts',
    Edits: [
      { Target: 'foo()', Replacement: 'bar()' },
      { Target: 'baz()', Replacement: 'qux()' },
    ],
    old_string: 'foo()',
    new_string: 'bar()',
  })
  assert.deepEqual(sink.results[2]?.result.meta, {
    diffs: [
      { path: '/workspace/b.ts', oldText: 'foo()', newText: 'bar()' },
      { path: '/workspace/b.ts', oldText: 'baz()', newText: 'qux()' },
    ],
  })

  assert.equal(sink.calls[3]?.call.name, 'read')
  assert.deepEqual(JSON.parse(String(sink.calls[3]?.call.arguments)), {
    file_path: '/workspace/readme.md',
    StartLine: 1,
    EndLine: 20,
  })

  assert.equal(sink.calls[4]?.call.name, 'bash')
  assert.deepEqual(JSON.parse(String(sink.calls[4]?.call.arguments)), {
    WaitMsBeforeAsync: 5000,
    command: 'pnpm run typecheck',
    description: 'Type check',
  })
})

test('所有外部 Agent 驱动只产出统一事件，不直接依赖 DSH 原生消息', async () => {
  const directory = join(projectRoot, 'src/host/cli-adapters')
  const files = (await readdir(directory)).filter((file) => file === 'driver.ts' || file.endsWith('-driver.ts'))
  const forbidden = /native-session-bridge|dsh-message-projector|dsh-tool-history|appendToolCall|appendToolResult|tool\/call|tool\/result|toDshChunks/u

  for (const file of files) {
    const source = await readFile(join(directory, file), 'utf8')
    assert.doesNotMatch(source, forbidden, `${file} 不得绕过统一事件契约直接对接 DSH`)
  }
})

test('公共消息链路不保留旧契约、旧工具事件或浏览器权限 RPC', async () => {
  const adapterDirectory = join(projectRoot, 'src/host/cli-adapters')
  const adapterFiles = (await readdir(adapterDirectory)).filter((file) => file.endsWith('.ts'))
  const files = [
    ...adapterFiles.map((file) => join(adapterDirectory, file)),
    join(projectRoot, 'src/shared/contracts/cli-adapter.ts'),
    join(projectRoot, 'src/shared/index.ts'),
    join(projectRoot, 'src/client/cli-catalog.ts'),
    join(projectRoot, 'src/host/rpc.ts'),
  ]
  const forbidden = /CodingNsCliStreamChunk|CodingNsCliToolObservation|CodingNsCliStreamNormalizer|CodingNsNormalizedCliStreamChunk|CodingNsCliPermissionResponse|tool-running|permission\/respond|respondToPermission/u

  for (const file of files) {
    assert.doesNotMatch(await readFile(file, 'utf8'), forbidden, `${file} 仍包含旧消息实现`)
  }
})

test('八个适配器声明的交互能力与实际回传接口一致', async () => {
  const drivers = [
    new CommandCodeDriver(),
    new ClaudeCodeDriver(),
    new KimiCliDriver(),
    new GeminiCliDriver(),
    new PiAgentDriver(),
    new CodexAppServerDriver(),
    new OpenCodeDriver(),
    new GrokBuildDriver(),
  ]

  try {
    for (const driver of drivers) {
      const capabilities = driver.descriptor.capabilities ?? []
      assert.equal(
        capabilities.includes('permission'),
        typeof driver.respondPermission === 'function',
        `${driver.descriptor.id} 的权限能力声明与接口不一致`,
      )
      assert.equal(
        capabilities.includes('questions'),
        typeof driver.respondQuestion === 'function',
        `${driver.descriptor.id} 的问题能力声明与接口不一致`,
      )
    }
  } finally {
    for (const driver of drivers) await driver.dispose?.()
  }
})

test('pwsh 省略 description 且超时转入后台时按原样投影参数与输出且不伪造 meta.cwd', () => {
  const sink = createSink()
  const projector = new CodingNsDshToolHistoryProjector(sink.bridge as never, 'pwsh-rc5')
  const input = JSON.stringify({ command: 'Get-Process' })
  const promotedOutput = 'partial\n[still running after 120000ms; moved to background job pwsh-7]'
  projector.observe({ type: 'tool-event', toolName: 'pwsh', callId: 'pwsh-call-1', input, status: 'running' })
  projector.observe({
    type: 'tool-event',
    toolName: 'pwsh',
    callId: 'pwsh-call-1',
    output: promotedOutput,
    outputMode: 'snapshot',
    status: 'completed',
  })
  projector.finalize('stop')

  assert.deepEqual(sink.calls, [{
    sessionId: 'pwsh-rc5',
    call: { callId: 'pwsh-call-1', name: 'pwsh', arguments: input },
  }])
  assert.deepEqual(sink.results[0]?.result, { output: promotedOutput, isError: false })
  assert.equal('meta' in (sink.results[0]?.result ?? {}), false)
})
