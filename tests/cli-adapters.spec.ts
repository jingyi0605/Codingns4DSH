import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import type { CodingNsCliModelCatalog } from '../src/shared/contracts/cli-adapter.js'
import { AcpCliDriver } from '../data/build/dist/host/cli-adapters/acp-cli-driver.js'
import { CommandCodeDriver } from '../data/build/dist/host/cli-adapters/command-code-driver.js'
import { CommandCodeHistory } from '../data/build/dist/host/cli-adapters/command-code-history.js'
import { CodingNsDshMessageProjector } from '../data/build/dist/host/cli-adapters/dsh-message-projector.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../data/build/dist/host/cli-adapters/session-store.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { createCodingNsRpcHandler } from '../data/build/dist/host/rpc.js'
import { ZcodeAppServerDriver } from '../data/build/dist/host/cli-adapters/zcode-driver.js'
import { DEFAULT_CODINGNS_SETTINGS, type CodingNsSettings } from '../src/shared/contracts/config.js'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { CommandCodeSubscriptionService } from '../data/build/dist/host/cli-adapters/command-code-subscription.js'
import { ClaudeCodeSubscriptionService, DeepseekSubscriptionService, OpenCodeSubscriptionService, ProviderSubscriptionService, Sub2ApiUsageService } from '../data/build/dist/host/cli-adapters/provider-subscription.js'
import { MagpieUsageService } from '../data/build/dist/host/cli-adapters/magpie-usage.js'
import { identifyModelProvider, normalizeProviderBaseUrl } from '../data/build/dist/host/cli-adapters/provider-registry.js'
import { knownCodexContextWindow, knownCommandCodeContextWindow, knownOpenCodeContextWindow } from '../data/build/dist/host/cli-adapters/model-catalog.js'

test('Command Code 驱动只把带版本号的候选命令视为已安装', async () => {
  const calls: string[][] = []
  const driver = new CommandCodeDriver({
    binaries: ['missing-command', 'command-code'],
    spawnSync: ((command: string, args: string[]) => {
      calls.push([command, ...args])
      return command === 'command-code'
        ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
        : { status: 127, stdout: '', stderr: '' }
    }) as never,
  })

  assert.deepEqual(await driver.detect(), { installed: true, version: '1.2.3', command: 'command-code' })
  assert.ok(calls.some(call => call[0] === 'missing-command' && call[1] === '--version'))
  assert.deepEqual(calls.at(-1), ['command-code', '--version'])
  assert.equal(calls.length >= 2, true)
})

test('Command Code Skill 扫描校验目录优先级，并为显式 mention 下发 --skill', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-skills-'))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  const projectSkill = join(workspace, '.commandcode', 'skills', 'demo')
  const shadowedSkill = join(workspace, '.agents', 'skills', 'demo')
  const hiddenSkill = join(workspace, '.commandcode', 'skills', 'hidden')
  const invalidSkill = join(workspace, '.commandcode', 'skills', 'invalid')
  const globalSkill = join(home, 'skills', 'global')
  for (const directory of [projectSkill, shadowedSkill, hiddenSkill, invalidSkill, globalSkill]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(projectSkill, 'SKILL.md'), '---\nname: demo\ndescription: >-\n  项目 Skill\nmetadata:\n  name: 不应覆盖顶层名称\n---\n正文\n')
  writeFileSync(join(shadowedSkill, 'SKILL.md'), '---\nname: demo\ndescription: 被项目目录覆盖\n---\n正文\n')
  writeFileSync(join(hiddenSkill, 'SKILL.md'), '---\nname: hidden\ndescription: 仅模型调用\nuser-invocable: false\n---\n正文\n')
  writeFileSync(join(invalidSkill, 'SKILL.md'), '---\nname: invalid\n---\n正文\n')
  writeFileSync(join(globalSkill, 'SKILL.md'), '---\nname: global\ndescription: 用户 Skill\n---\n正文\n')
  let receivedArgs: string[] = []
  try {
    const driver = new CommandCodeDriver({
      homeDirectory: home,
      binaries: ['command-code'],
      spawnSync: ((command: string, args: string[]) => args[0] === '--version'
        ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }) as never,
      spawn: ((_command: string, args: string[]) => {
        receivedArgs = args
        return {
          stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '完成' })}\n`]),
          stderr: { on() { return this } },
          kill() { return true },
        }
      }) as never,
    })

    const catalog = await driver.listSkills({ sessionId: 'cc-skills', cwd: workspace, forceReload: true })
    assert.deepEqual(catalog.filter((item) => item.name === 'demo' || item.name === 'hidden' || item.name === 'global'), [
      { id: 'demo', name: 'demo', description: '项目 Skill', enabled: true },
      { id: 'hidden', name: 'hidden', description: '仅模型调用', enabled: false },
      { id: 'global', name: 'global', description: '用户 Skill', enabled: true },
    ])
    for await (const _chunk of driver.executeTurn({ sessionId: 'cc-skills', messages: [], prompt: '/demo 请执行', cwd: workspace })) {}
    assert.deepEqual(receivedArgs.slice(receivedArgs.indexOf('--skill'), receivedArgs.indexOf('--skill') + 2), ['--skill', realpathSync(projectSkill)])
    driver.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Command Code 在桌面进程 PATH 缺失时通过登录 Shell 解析 CLI', { skip: process.platform === 'win32' ? 'POSIX login-shell discovery; Windows PATH has separate coverage' : false }, async () => {
  const calls: string[][] = []
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[], options?: { env?: Record<string, string | undefined> }) => {
      calls.push([command, ...args])
      if (args[0] === '-ilc') return { status: 0, stdout: '/Users/test/.local/bin/command-code\n__CODINGNS_PATH__/opt/node/bin:/Users/test/.local/bin\n', stderr: '' }
      if (command === '/Users/test/.local/bin/command-code' && options?.env?.PATH?.includes('/opt/node/bin') === true) return { status: 0, stdout: 'command-code 2.0.0', stderr: '' }
      return { status: null, stdout: '', stderr: '' }
    }) as never,
  })

  assert.deepEqual(await driver.detect(), { installed: true, version: '2.0.0', command: '/Users/test/.local/bin/command-code' })
  assert.deepEqual(calls, [
    ['command-code', '--version'],
    [process.env.SHELL ?? '/bin/sh', '-ilc', 'command -v "$1"; printf "\\n__CODINGNS_PATH__%s\\n" "$PATH"', 'codingns4dsh-command-lookup', 'command-code'],
    ['/Users/test/.local/bin/command-code', '--version'],
  ])
})

test('Command Code ACP 在 shim 版本探测失败时仍通过登录 Shell 解析 CLI', { skip: process.platform === 'win32' ? 'POSIX login-shell discovery; Windows PATH has separate coverage' : false }, async () => {
  const calls: string[][] = []
  const driver = new AcpCliDriver({
    id: 'command-code',
    name: 'Command Code',
    binaries: ['command-code'],
    args: ['acp'],
    capabilities: [],
    spawnSync: ((command: string, args: string[]) => {
      calls.push([command, ...args])
      if (args[0] === '-ilc') return { status: 0, stdout: '/Users/test/.local/bin/command-code\n__CODINGNS_PATH__/opt/node/bin:/Users/test/.local/bin\n', stderr: '' }
      if (command === 'command-code' && args[0] === '--version') return { status: 127, stdout: '', stderr: 'env: node: No such file or directory' }
      if (command === '/Users/test/.local/bin/command-code' && args[0] === '--version') return { status: 0, stdout: 'command-code 2.0.0', stderr: '' }
      return { status: 127, stdout: '', stderr: '' }
    }) as never,
  })

  assert.deepEqual(await driver.detect(), { installed: true, version: '2.0.0', command: '/Users/test/.local/bin/command-code' })
  assert.deepEqual(calls.map((call) => call.slice(0, 2)), [
    ['command-code', '--version'],
    [process.env.SHELL ?? '/bin/sh', '-ilc'],
    ['/Users/test/.local/bin/command-code', '--version'],
  ])
  driver.dispose()
})

test('Command Code 驱动解析模型分组和默认思考强度', async () => {
  const driver = new CommandCodeDriver({
    homeDirectory: '/definitely/missing',
    spawnSync: ((command: string, args: string[]) => {
      if (args[0] === '--version') return { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      assert.equal(command, 'command-code')
      return { status: 0, stdout: 'DeepSeek\ndeepseek/deepseek-v4-pro  fast\n\nAnthropic\nclaude-sonnet-5  sonnet', stderr: '' }
    }) as never,
    binaries: ['command-code'],
  })

  assert.deepEqual(await driver.listModels(), {
    groups: [
      { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek/deepseek-v4-pro', name: 'deepseek/deepseek-v4-pro', description: 'fast', efforts: ['high', 'max'] }] },
      { id: 'anthropic', name: 'Anthropic', models: [{ id: 'claude-sonnet-5', name: 'claude-sonnet-5', description: 'sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }] },
    ],
    currentModel: null,
    currentEffort: null,
  })
})

test('Command Code 驱动识别完整模型目录和工具调用事件', async () => {
  const driver = new CommandCodeDriver({
    homeDirectory: '/definitely/missing',
    spawnSync: ((command: string, args: string[]) => {
      if (args[0] === '--version') return { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      if (args[0] === '--list-models') return {
        status: 0,
        stdout: 'OpenAI\ngpt-6-astra                            most capable\nqwen/qwen3.8-27b                       compact\n',
        stderr: '',
      }
      return { status: 0, stdout: '', stderr: '' }
    }) as never,
    binaries: ['command-code'],
  })
  const catalog = await driver.listModels()
  assert.deepEqual(catalog.groups[0]?.models, [
    { id: 'gpt-6-astra', name: 'gpt-6-astra', description: 'most capable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'qwen/qwen3.8-27b', name: 'qwen/qwen3.8-27b', description: 'compact', efforts: ['low', 'medium', 'xhigh'] },
  ])
})

test('Command Code 模型目录优先使用 status --json 的当前模型', async () => {
  const driver = new CommandCodeDriver({
    homeDirectory: '/definitely/missing',
    spawnSync: ((command: string, args: string[]) => {
      if (args[0] === '--version') return { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      if (args[0] === '--list-models') return { status: 0, stdout: 'OpenAI\ngpt-6-astra  capable\n', stderr: '' }
      if (args[0] === 'status') return { status: 0, stdout: JSON.stringify({ model: 'gpt-6-astra' }), stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }) as never,
    binaries: ['command-code'],
  })
  assert.equal((await driver.listModels()).currentModel, 'gpt-6-astra')
})

test('Command Code 的 BYOK 模型按末段回退拿到内置思考强度', async () => {
  const driver = new CommandCodeDriver({
    homeDirectory: '/definitely/missing',
    spawnSync: ((command: string, args: string[]) => {
      if (args[0] === '--version') return { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      return {
        status: 0,
        stdout: 'McGrox (byok)\nmcgrox/deepseek-v4.1-flash             deepseek-v4.1-flash\n\nAnthropic\nclaude-sonnet-5  sonnet\n',
        stderr: '',
      }
    }) as never,
    binaries: ['command-code'],
  })
  const catalog = await driver.listModels()
  // BYOK 前缀不应再让强度落空：末段 deepseek-v4.1-flash 命中内置目录。
  assert.deepEqual(catalog.groups[0]?.models, [
    { id: 'mcgrox/deepseek-v4.1-flash', name: 'mcgrox/deepseek-v4.1-flash', description: 'deepseek-v4.1-flash', efforts: ['low', 'high', 'max'] },
  ])
  // 无前缀的内置 id 行为不变。
  assert.deepEqual(catalog.groups[1]?.models, [
    { id: 'claude-sonnet-5', name: 'claude-sonnet-5', description: 'sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ])
})

test('Command Code 的 BYOK 模型优先采用 providers.json 声明的思考强度', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cmd-byok-'))
  try {
    writeFileSync(join(home, 'providers.json'), JSON.stringify({
      provider: {
        'my-gw': {
          baseURL: 'https://example.test/v1',
          models: {
            // 声明了内置目录没有的模型与自定义强度，且含非法值应被过滤。
            'custom-model': { reasoningEfforts: ['low', 'medium', 'max', 'bogus'] },
            // 声明为空数组视为未声明，回退内置目录。
            'deepseek-v4.1-flash': { reasoningEfforts: [] },
          },
        },
      },
    }))
    const driver = new CommandCodeDriver({
      homeDirectory: home,
      spawnSync: ((command: string, args: string[]) => {
        if (args[0] === '--version') return { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
        return {
          status: 0,
          stdout: 'My GW (byok)\nmy-gw/custom-model                     custom\nmy-gw/deepseek-v4.1-flash             deepseek-v4.1-flash\n',
          stderr: '',
        }
      }) as never,
      binaries: ['command-code'],
    })
    const catalog = await driver.listModels()
    assert.deepEqual(catalog.groups[0]?.models, [
      // providers.json 是权威来源；非法值 bogus 按 VALID_EFFORTS 过滤后保留其余。
      { id: 'my-gw/custom-model', name: 'my-gw/custom-model', description: 'custom', efforts: ['low', 'medium', 'max'] },
      // 空声明不算数，回退内置目录末段匹配。
      { id: 'my-gw/deepseek-v4.1-flash', name: 'my-gw/deepseek-v4.1-flash', description: 'deepseek-v4.1-flash', efforts: ['low', 'high', 'max'] },
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code 驱动写入历史 transcript、转换 JSON 事件并清理子进程', async () => {
  let receivedArgs: string[] = []
  let transcript = ''
  let killed = false
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((command: string, args: string[]) => {
      assert.equal(command, 'command-code')
      receivedArgs = args
      const transcriptPath = args[1]!
      transcript = readFileSync(transcriptPath, 'utf8')
      return {
        stdout: Readable.from([
          `${JSON.stringify({ type: 'event', event: { type: 'thinking_delta', delta: '思考' } })}\n`,
          `${JSON.stringify({ type: 'event', event: { type: 'text_delta', delta: '结果' } })}\n`,
          `${JSON.stringify({ type: 'event', event: { type: 'tool_use', id: 'call-1', name: 'read_directory', input: { path: '.' } } })}\n`,
          `${JSON.stringify({ type: 'result', finalText: '结果', usage: { inputTokens: 2, outputTokens: 3 } })}\n`,
        ]),
        stderr: { on() { return this } },
        kill() { killed = true; return true },
      }
    }) as never,
  })

  const chunks = []
  for await (const chunk of driver.executeTurn({
    sessionId: 'session/1',
    messages: [{ role: 'user', content: '之前的问题' }, { role: 'assistant', content: '之前的回答' }],
    prompt: '现在的问题',
    cwd: '/workspace',
  })) chunks.push(chunk)

  assert.equal(receivedArgs[0], '--session')
  assert.equal(receivedArgs[2], '-p')
  assert.match(transcript, /之前的问题/u)
  assert.doesNotMatch(transcript, /现在的问题/u)
  assert.deepEqual(chunks.filter(({ type }) => type !== 'session-binding'), [
    { type: 'reasoning-delta', text: '思考', messageId: 'command-code-message-1' },
    { type: 'text-delta', text: '结果', messageId: 'command-code-message-1' },
    { type: 'tool-event', toolName: 'read_directory', callId: 'call-1', input: '{"path":"."}', status: 'running' },
    { type: 'usage', inputTokens: 2, outputTokens: 3 },
    { type: 'finish', reason: 'stop' },
  ])
  assert.equal(killed, true)
})

test('Command Code 仅返回 run_end 时也能提取正文并正常结束', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((_command: string, _args: string[]) => ({
      stdout: Readable.from([`${JSON.stringify({ type: 'run_end', result: { finalText: '仅有 run_end 正文', stopReason: 'stop' } })}\n`]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })

  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'run-end-only', messages: [], prompt: '执行', cwd: '/workspace' })) chunks.push(chunk)
  assert.deepEqual(chunks.filter(({ type }) => type !== 'session-binding'), [
    { type: 'text-delta', text: '仅有 run_end 正文', messageId: 'command-code-message-1' },
    { type: 'finish', reason: 'stop' },
  ])
})

test('Command Code run_end 命中 max_turns 时仍保留该事件携带的最后正文', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((_command: string, _args: string[]) => ({
      stdout: Readable.from([`${JSON.stringify({ type: 'run_end', result: { finalText: '上限前已生成', stopReason: 'max_turns' } })}\n`]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
    autoContinueMaxAttempts: 0,
  })

  const chunks = []
  await assert.rejects(async () => {
    for await (const chunk of driver.executeTurn({ sessionId: 'run-end-max-turns', messages: [], prompt: '执行', cwd: '/workspace' })) chunks.push(chunk)
  }, /COMMAND_CODE_MAX_TURNS/u)
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, '上限前已生成')
})

test('Command Code transcript 保留工具调用、工具结果和推理块', async () => {
  let transcript = ''
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((_command: string, args: string[]) => {
      transcript = readFileSync(args[1]!, 'utf8')
      return {
        stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '完成' })}\n`]),
        stderr: { on() { return this } },
        kill() { return true },
      }
    }) as never,
  })

  for await (const _chunk of driver.executeTurn({
    sessionId: 'tool-history-session',
    messages: [
      { id: 'user-1', role: 'user', content: '之前的问题' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '内部推理' },
          { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"paths":["a.ts"]}' },
          { type: 'text', text: '调用工具' },
        ],
      },
      {
        id: 'tool-1',
        role: 'tool',
        toolCallId: 'call-1',
        source: { kind: 'tool', callId: 'call-1' },
        content: [{ type: 'text', text: '文件内容' }],
      },
      { id: 'current', role: 'user', content: '现在的问题' },
    ],
    prompt: '现在的问题',
    cwd: '/workspace',
  })) {}

  const records = transcript.trim().split('\n').slice(1).map((line) => JSON.parse(line) as { message: { role: string; content: Array<Record<string, unknown>> } })
  const assistant = records.find((record) => record.message.role === 'assistant')
  assert.ok(assistant)
  assert.deepEqual(assistant.message.content.find((part) => part.type === 'tool_use'), {
    type: 'tool_use', id: 'call-1', name: 'read_file', input: { paths: ['a.ts'] },
  })
  assert.deepEqual(assistant.message.content.find((part) => part.type === 'thinking'), { type: 'thinking', thinking: '内部推理' })
  assert.deepEqual(assistant.message.content.find((part) => part.type === 'text'), { type: 'text', text: '调用工具' })
  assert.equal(assistant.message.content.some((part) => part.type === 'text' && part.text === '内部推理'), false)
  const toolResult = records.find((record) => record.message.content.some((part) => part.type === 'tool_result'))
  assert.ok(toolResult)
  assert.equal(toolResult.message.role, 'user')
  assert.deepEqual(toolResult.message.content.find((part) => part.type === 'tool_result'), {
    type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'text', text: '文件内容' }],
  })
  assert.doesNotMatch(transcript, /现在的问题/u)
})

test('Command Code Provider History 对照父仓库支持发现、分页、增量、标题、归档、统计和 fork', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-history-home-'))
  try {
    const project = join(home, 'projects', 'workspace')
    const source = join(project, 'provider-1.jsonl')
    mkdirSync(project, { recursive: true })
    writeFileSync(source, [
      JSON.stringify({ type: 'session', version: 3, id: 'provider-1', cwd: '/workspace', timestamp: '2026-10-03T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-10-03T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '检查项目' }] } }),
      JSON.stringify({ type: 'message', id: 'm2', timestamp: '2026-10-03T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '先读取文件' }, { type: 'tool_use', id: 'call-1', name: 'read_file', input: { paths: ['a.ts'] } }] } }),
      JSON.stringify({ type: 'message', id: 'm3', timestamp: '2026-10-03T00:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'text', text: '内容' }] }] } }),
      JSON.stringify({ type: 'message', id: 'm4', timestamp: '2026-10-03T00:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '已完成' }] } }),
      JSON.stringify({ type: 'usage', model: 'gpt-5.6-sol', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0, contextWindow: 1_050_000 }, timestamp: '2026-10-03T00:00:05.000Z' }),
      '',
    ].join('\n'))
    const history = new CommandCodeHistory(home)
    const discovery = await history.detectSessionsDetailed('/workspace')
    assert.equal(discovery.isComplete, true)
    assert.equal(discovery.sessions[0]?.messageCount, 5)
    const started = await history.startSession('/workspace', { initialPrompt: '新会话' })
    assert.equal((await history.resumeSession(started.session.providerSessionId, started.session.rawStoreRef)).providerSessionId, started.session.providerSessionId)
    assert.equal((await history.sendMessage(started.session.providerSessionId, started.session.rawStoreRef, '追加消息')).message.content, '追加消息')
    const delta = await history.readSessionHistoryDelta('provider-1', source, null, 20)
    assert.equal(delta.mode, 'seed')
    const unchanged = await history.readSessionHistoryDelta('provider-1', source, delta.nextCursor, 20)
    assert.equal(unchanged.mode, 'unchanged')
    const page = await history.readSessionHistory('provider-1', source, null, 2)
    assert.equal(page.messages.length, 2)
    assert.equal(page.messages[1]?.kind, 'thinking')
    assert.equal((await history.readSessionHistory('provider-1', source, null, 20)).messages.find((message) => message.kind === 'tool_result')?.content, '内容')
    assert.equal(await history.readSessionTitle('provider-1', source), '检查项目')
    assert.equal(await history.renameSessionTitle('provider-1', source, '新的标题'), '新的标题')
    assert.equal(await history.readSessionTitle('provider-1', source), '新的标题')
    assert.deepEqual(await history.readContextUsage('provider-1', source), {
      provider: 'command-code', promptTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0,
      contextWindow: 1_050_000, usageRatio: 100 / 1_050_000, modelId: 'gpt-5.6-sol', capturedAt: '2026-10-03T00:00:05.000Z',
    })
    assert.equal((await history.readSessionStats('provider-1', source))?.totalTokens, 120)
    assert.equal((await history.updateSessionArchiveState('provider-1', source, true)).isArchived, true)
    const fork = await history.forkSession('provider-1', '/workspace', { rawStoreRef: source, sourceType: 'message' })
    assert.equal(fork.inheritedPrefixMessageCount, 2)
    assert.equal(fork.session.provider, 'command-code')
    await history.deleteSession(fork.session.providerSessionId, fork.session.rawStoreRef)
    await history.deleteSession(started.session.providerSessionId, started.session.rawStoreRef)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code Provider History 按原生记录 ID 回退定位文件并去重 usage 快照', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-history-dedup-'))
  try {
    const directory = join(home, 'projects', 'legacy', 'nested')
    const source = join(directory, 'transcript.jsonl')
    mkdirSync(directory, { recursive: true })
    writeFileSync(source, [
      JSON.stringify({ type: 'session', id: 'provider-real-id', cwd: '/workspace', timestamp: '2026-10-03T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'user-1', timestamp: '2026-10-03T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'message', id: 'tool-1', timestamp: '2026-10-03T00:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'text', text: '工具完成' }] }] } }),
      JSON.stringify({ type: 'message', id: 'usage-1', timestamp: '2026-10-03T00:00:03.000Z', usage: { inputTokens: 100, outputTokens: 10 }, message: { role: 'assistant', content: [{ type: 'text', text: '中间' }] } }),
      JSON.stringify({ type: 'message', id: 'usage-1', timestamp: '2026-10-03T00:00:04.000Z', usage: { inputTokens: 200, outputTokens: 20 }, message: { role: 'assistant', content: [{ type: 'text', text: '最终' }] } }),
      JSON.stringify({ type: 'title', title: '旧标题' }),
      JSON.stringify({ type: 'title', title: '新标题' }),
      '',
    ].join('\n'))
    const history = new CommandCodeHistory(home)
    const page = await history.readSessionHistory('provider-real-id', source, null, 20)
    assert.equal(page.messages.find((message) => message.kind === 'tool_result')?.content, '工具完成')
    assert.equal(await history.readSessionTitle('provider-real-id', source), '新标题')
    const stats = await history.readSessionStats('provider-real-id', source)
    assert.equal(stats?.inputTokens, 200)
    assert.equal(stats?.outputTokens, 20)
    assert.equal(stats?.steps, 1)
    assert.equal(stats?.turns, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code Provider History 兼容原生 aiTitle/meta.title 并使用不透明游标', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-history-title-'))
  try {
    const directory = join(home, 'projects', 'workspace')
    const source = join(directory, 'provider-title.jsonl')
    mkdirSync(directory, { recursive: true })
    writeFileSync(source, [
      JSON.stringify({ type: 'session', id: 'provider-title', cwd: '/workspace' }),
      JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '第一条' }] } }),
      JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: '第二条' }] } }),
      JSON.stringify({ aiTitle: 'AI 标题' }),
      JSON.stringify({ meta: { title: '最终标题' } }),
      '',
    ].join('\n'))
    const history = new CommandCodeHistory(home)
    assert.equal(await history.readSessionTitle('provider-title', source), '最终标题')
    const page = await history.readSessionHistory('provider-title', source, null, 1)
    assert.match(page.cursor ?? '', /^[A-Za-z0-9_-]+$/u)
    assert.equal(page.nextCursor !== null, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code Provider History 将 JSONL 末尾半行标记为不完整发现', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-history-tail-'))
  try {
    const directory = join(home, 'projects', 'workspace')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'provider-tail.jsonl'), `${JSON.stringify({ type: 'session', id: 'provider-tail', cwd: '/workspace' })}\n{"type":"message"`)
    const discovery = await new CommandCodeHistory(home).detectSessionsDetailed('/workspace')
    assert.equal(discovery.isComplete, false)
    assert.equal(discovery.incompleteTailCount, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code Provider History 仅在 status 模型与会话模型一致时采用运行时上下文窗口', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-history-context-'))
  try {
    const directory = join(home, 'projects', 'workspace')
    const source = join(directory, 'provider-context.jsonl')
    mkdirSync(directory, { recursive: true })
    writeFileSync(source, [
      JSON.stringify({ type: 'session', id: 'provider-context', cwd: '/workspace', timestamp: '2026-10-03T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'usage-1', model: 'vendor/custom', timestamp: '2026-10-03T00:00:01.000Z', usage: { inputTokens: 100, outputTokens: 20 }, message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] } }),
      '',
    ].join('\n'))
    const history = new CommandCodeHistory(home, { readStatus: async () => ({ model: 'vendor/custom', context_window: 1_000 }) })
    assert.equal((await history.readContextUsage('provider-context', source))?.contextWindow, 1_000)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code 会话探测拒绝 projects 目录之外的 rawStoreRef', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-safe-probe-'))
  const outside = join(home, 'outside.jsonl')
  writeFileSync(outside, `${JSON.stringify({ type: 'session', id: 'provider-1' })}\n`)
  try {
    const driver = new CommandCodeDriver({ homeDirectory: home, binaries: ['command-code'] })
    assert.equal((await driver.probeSession({ providerSessionId: 'provider-1', rawStoreRef: outside })).state, 'missing')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code 首轮发现 Provider 会话后绑定 canonical transcript', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-home-'))
  try {
    const canonical = join(home, 'projects', 'workspace', 'binding-session.jsonl')
    let receivedArgs: string[] = []
    const driver = new CommandCodeDriver({
      homeDirectory: home,
      binaries: ['command-code'],
      spawnSync: ((command: string, args: string[]) => args[0] === '--version'
        ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }) as never,
      spawn: ((_command: string, args: string[]) => {
        receivedArgs = args
        mkdirSync(join(home, 'projects', 'workspace'), { recursive: true })
        writeFileSync(args[1]!, `${JSON.stringify({ type: 'session', id: 'binding-session' })}\n`)
        return {
          stdout: Readable.from([
            `${JSON.stringify({ type: 'event', event: { type: 'run_start', sessionId: 'provider-1' } })}\n`,
            `${JSON.stringify({ type: 'result', finalText: '完成' })}\n`,
          ]),
          stderr: { on() { return this } },
          kill() { return true },
        }
      }) as never,
    })

    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 'binding-session', messages: [], prompt: '执行', cwd: '/workspace' })) chunks.push(chunk)
    assert.equal(receivedArgs[0], '--session')
    assert.deepEqual(chunks[0], {
      type: 'session-binding',
      providerSessionId: 'binding-session',
      rawStoreRef: join(home, 'projects', 'workspace', 'binding-session.jsonl'),
    })
    assert.deepEqual(await driver.probeSession({ providerSessionId: 'binding-session', rawStoreRef: canonical, cwd: '/workspace' }), {
      state: 'available',
      reason: 'Command Code 原生会话可用',
      rawStoreRef: canonical,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code 首轮结束会把临时 transcript 提升到 canonical，后续可 resume', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-promote-home-'))
  const canonical = join(home, 'projects', 'workspace', 'promote-session.jsonl')
  let firstArgs: string[] = []
  let resumeArgs: string[] = []
  let spawns = 0
  try {
    const driver = new CommandCodeDriver({
      homeDirectory: home,
      binaries: ['command-code'],
      spawnSync: ((command: string, args: string[]) => args[0] === '--version'
        ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }) as never,
      spawn: ((_command: string, args: string[]) => {
        spawns += 1
        if (spawns === 1) {
          firstArgs = args
          const transcript = args[args.indexOf('--session') + 1]!
          writeFileSync(transcript, `${JSON.stringify({ type: 'session', id: 'promote-session' })}\n`)
        } else {
          resumeArgs = args
        }
        return {
          stdout: Readable.from([
            `${JSON.stringify({ type: 'event', event: { type: 'run_start', sessionId: 'provider-promoted' } })}\n`,
            `${JSON.stringify({ type: 'result', finalText: spawns === 1 ? '首轮完成' : '恢复完成' })}\n`,
          ]),
          stderr: { on() { return this } },
          kill() { return true },
        }
      }) as never,
    })

    for await (const _chunk of driver.executeTurn({ sessionId: 'promote-session', messages: [], prompt: '执行', cwd: '/workspace' })) {}
    assert.equal(firstArgs[0], '--session')
    assert.equal(readFileSync(canonical, 'utf8').includes('promote-session'), true)

    for await (const _chunk of driver.executeTurn({
      sessionId: 'promote-session',
      providerSessionId: 'promote-session',
      rawStoreRef: canonical,
      messages: [],
      prompt: '继续',
      cwd: '/workspace',
    })) {}
    assert.equal(resumeArgs.includes('--session'), false)
    assert.deepEqual(resumeArgs.slice(resumeArgs.indexOf('--resume'), resumeArgs.indexOf('--resume') + 2), ['--resume', 'promote-session'])
    driver.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code 恢复 Provider 会话使用 --resume 且不写临时 transcript', async () => {
  let receivedArgs: string[] = []
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((_command: string, args: string[]) => {
      receivedArgs = args
      return {
        stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '恢复完成' })}\n`]),
        stderr: { on() { return this } },
        kill() { return true },
      }
    }) as never,
  })

  const chunks = []
  for await (const chunk of driver.executeTurn({
    sessionId: 'resume-session',
    providerSessionId: 'provider-1',
    rawStoreRef: '/tmp/provider-1.jsonl',
    messages: [{ role: 'user', content: '历史' }],
    prompt: '继续任务',
  })) chunks.push(chunk)
  assert.equal(receivedArgs[0], '-p')
  assert.equal(receivedArgs.includes('--session'), false)
  assert.deepEqual(receivedArgs.slice(receivedArgs.indexOf('--resume'), receivedArgs.indexOf('--resume') + 2), ['--resume', 'provider-1'])
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: 'stop' })
})

test('Command Code 只有 checkpoints transcript 时仍能探测可恢复会话', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-checkpoint-home-'))
  try {
    const checkpoint = join(home, 'projects', 'workspace', 'provider-1.checkpoints.jsonl')
    mkdirSync(join(home, 'projects', 'workspace'), { recursive: true })
    writeFileSync(checkpoint, `${JSON.stringify({ id: 'checkpoint-1', messageId: 'message-1', turnNumber: 1 })}\n`)
    const driver = new CommandCodeDriver({ homeDirectory: home, binaries: ['command-code'] })
    assert.deepEqual(await driver.probeSession({ providerSessionId: 'provider-1', cwd: '/workspace' }), {
      state: 'missing',
      reason: 'Command Code 只有 checkpoint，没有可恢复 transcript',
      rawStoreRef: checkpoint,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code 旧 synthetic 绑定只有 checkpoint 时回退到当前 DSH 会话 transcript', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codingns4dsh-cc-legacy-checkpoint-'))
  const workspace = join(home, 'projects', 'workspace')
  const checkpoint = join(workspace, 'codingns4dsh-cc-session-old.checkpoints.jsonl')
  let receivedArgs: string[] = []
  try {
    mkdirSync(workspace, { recursive: true })
    writeFileSync(checkpoint, `${JSON.stringify({ id: 'checkpoint-1', messageId: 'message-1' })}\n`)
    const driver = new CommandCodeDriver({
      homeDirectory: home,
      binaries: ['command-code'],
      spawnSync: ((command: string, args: string[]) => args[0] === '--version'
        ? { status: 0, stdout: 'command-code 1.74.1', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }) as never,
      spawn: ((_command: string, args: string[]) => {
        receivedArgs = args
        return {
          stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '重新建立' })}\n`]),
          stderr: { on() { return this } },
          kill() { return true },
        }
      }) as never,
    })
    const chunks = []
    for await (const chunk of driver.executeTurn({
      sessionId: 'dsh-session-current',
      providerSessionId: 'codingns4dsh-cc-session-old',
      rawStoreRef: checkpoint,
      messages: [{ role: 'user', content: '历史任务' }],
      prompt: '继续任务',
      cwd: '/workspace',
    })) chunks.push(chunk)
    assert.equal(receivedArgs[0], '--session')
    assert.match(receivedArgs[1] ?? '', /dsh-session-current\.jsonl$/u)
    assert.equal(receivedArgs.includes('--resume'), false)
    assert.deepEqual(chunks[0], {
      type: 'session-binding',
      providerSessionId: 'dsh-session-current',
      rawStoreRef: receivedArgs[1],
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Command Code 按 DSH 权限状态映射安全参数，不把未知权限升级为 --yolo', async () => {
  const capabilityProbe = new CommandCodeDriver({ binaries: ['command-code'] })
  assert.equal(capabilityProbe.descriptor.capabilities.includes('permission'), false)
  assert.equal(capabilityProbe.descriptor.capabilities.includes('questions'), false)
  capabilityProbe.dispose()
  const cases = [
    { name: 'unknown', permission: undefined, forbidden: ['--yolo', '--plan', '--permission-mode'] },
    { name: 'read-only', permission: { sandboxMode: 'read-only', approvalPolicy: 'ask' }, required: ['--plan'], forbidden: ['--yolo'] },
    { name: 'workspace-ask', permission: { sandboxMode: 'workspace-write', approvalPolicy: 'ask' }, required: ['--permission-mode', 'accept-edits'], forbidden: ['--yolo'] },
    { name: 'workspace-never', permission: { sandboxMode: 'workspace-write', approvalPolicy: 'never' }, required: ['--permission-mode', 'accept-edits'], forbidden: ['--yolo'] },
    { name: 'danger-never', permission: { sandboxMode: 'danger-full-access', approvalPolicy: 'never' }, required: ['--yolo'], forbidden: ['--permission-mode', '--plan'] },
  ] as const

  for (const [index, item] of cases.entries()) {
    let receivedArgs: string[] = []
    const driver = new CommandCodeDriver({
      binaries: ['command-code'],
      spawnSync: ((command: string, args: string[]) => args[0] === '--version'
        ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
        : { status: 0, stdout: '', stderr: '' }) as never,
      spawn: ((_command: string, args: string[]) => {
        receivedArgs = args
        return {
          stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '完成' })}\n`]),
          stderr: { on() { return this } },
          kill() { return true },
        }
      }) as never,
    })
    for await (const _chunk of driver.executeTurn({
      sessionId: `permission-${index}`,
      messages: [],
      prompt: '执行',
      permission: item.permission,
    })) {}
    assert.equal(receivedArgs.includes('--skip-onboarding'), true, item.name)
    for (const argument of item.required ?? []) assert.equal(receivedArgs.includes(argument), true, `${item.name}: ${argument}`)
    for (const argument of item.forbidden ?? []) assert.equal(receivedArgs.includes(argument), false, `${item.name}: ${argument}`)
  }
})

test('Command Code 普通回合可被 interrupt 优雅中断，并以 SIGINT 优先通知 CLI', async () => {
  const signals: string[] = []
  let stdout: Readable
  stdout = new Readable({ read() {} })
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout,
      stderr: { on() { return this } },
      kill(signal?: string) {
        if (signal !== undefined) signals.push(signal)
        stdout.push(null)
        return true
      },
    })) as never,
  })

  const iterator = driver.executeTurn({ sessionId: 'interrupt-session', messages: [], prompt: '执行' })[Symbol.asyncIterator]()
  const next = iterator.next()
  await new Promise<void>((resolve) => setImmediate(resolve))
  await driver.interrupt('interrupt-session')
  await next
  assert.equal(signals[0], 'SIGINT')
  await iterator.return?.()
  driver.dispose()
})

test('Command Code 支持父仓库的计划、fork 和结构化提问参数', async () => {
  let receivedArgs: string[] = []
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((_command: string, args: string[]) => {
      receivedArgs = args
      return {
        stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '完成' })}\n`]),
        stderr: { on() { return this } },
        kill() { return true },
      }
    }) as never,
  })
  for await (const _chunk of driver.executeTurn({
    sessionId: 'command-code-options',
    messages: [],
    prompt: '规划任务',
    providerSessionId: 'existing-provider-session',
    plan: true,
    forkSession: true,
    enableAskUserQuestion: true,
  })) {}
  assert.equal(receivedArgs.includes('--plan'), true)
  assert.equal(receivedArgs.includes('--fork-session'), true)
  assert.deepEqual(receivedArgs.slice(receivedArgs.indexOf('--tools-enable'), receivedArgs.indexOf('--tools-enable') + 2), ['--tools-enable', 'ask_user_question'])
})

test('Command Code 兼容父仓库通过 runtimeEnv 开启结构化提问工具', async () => {
  let receivedArgs: string[] = []
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((_command: string, args: string[]) => {
      receivedArgs = args
      return { stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '完成' })}\n`]), stderr: { on() { return this } }, kill() { return true } }
    }) as never,
  })
  for await (const _chunk of driver.executeTurn({ sessionId: 'runtime-env-question', messages: [], prompt: '提问', runtimeEnv: { CMD_TOOLS_ASK_USER_QUESTION_ENABLE: 'true' } })) {}
  assert.deepEqual(receivedArgs.slice(receivedArgs.indexOf('--tools-enable'), receivedArgs.indexOf('--tools-enable') + 2), ['--tools-enable', 'ask_user_question'])
})

test('Command Code usage 保留缓存桶，并按完整输入计算未缓存输入', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from([`${JSON.stringify({ type: 'result', finalText: '完成', usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, cache_write_tokens: 5, total_tokens: 120 } })}\n`]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })
  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'cache-session', messages: [], prompt: '测试' })) chunks.push(chunk)
  assert.deepEqual(chunks.filter(({ type }) => type !== 'session-binding'), [
    { type: 'usage', inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 5, uncachedInputTokens: 55, totalTokens: 120, cacheHitRate: 40 },
    { type: 'text-delta', text: '完成', messageId: 'command-code-message-1' },
    { type: 'finish', reason: 'stop' },
  ])
})

test('Command Code 从 message 快照恢复 usage、上下文窗口并按消息边界结算', async () => {
  const event = (value: unknown): string => `${JSON.stringify({ type: 'event', event: value })}\n`
  const firstUsage = { inputTokens: 120, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, contextWindow: 1_000, contextTokens: 120 }
  const secondUsage = { inputTokens: 180, outputTokens: 8, cacheReadTokens: 150, cacheWriteTokens: 0, contextWindow: 1_000, contextTokens: 180 }
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.66.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from([
        event({ type: 'run_start', sessionId: 'message-usage-session' }),
        event({ type: 'turn_start', turnNumber: 1 }),
        event({ type: 'message_start' }),
        event({ type: 'message', message: { content: [{ type: 'text', text: '先检查' }] }, usage: firstUsage }),
        event({ type: 'tool_queued', toolCallId: 'message-usage-call', toolName: 'shell_command', input: { command: 'pwd' } }),
        event({ type: 'tool_completed', toolCallId: 'message-usage-call', toolName: 'shell_command', result: '/workspace' }),
        event({ type: 'turn_start', turnNumber: 2 }),
        event({ type: 'message_start' }),
        event({ type: 'message_update', message: { content: [{ type: 'text', text: '完成' }] }, usage: secondUsage }),
        event({ type: 'result', subtype: 'success', sessionId: 'message-usage-session', stopReason: 'end_turn', finalText: '完成' }),
      ]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })

  const first = []
  for await (const chunk of driver.executeTurn({ sessionId: 'message-usage-session', messages: [], prompt: '执行', splitToolSteps: true })) first.push(chunk)
  assert.deepEqual(first.filter(({ type }) => type !== 'session-binding').map(({ type }) => type), [
    'text-delta', 'usage', 'tool-event', 'tool-event', 'step-boundary',
  ])
  assert.deepEqual(first.find(({ type }) => type === 'usage'), {
    type: 'usage',
    inputTokens: 120,
    outputTokens: 5,
    cacheReadTokens: 100,
    cacheWriteTokens: 0,
    uncachedInputTokens: 20,
    totalTokens: 125,
    cacheHitRate: 83.3333,
    contextWindow: 1_000,
    contextTokens: 120,
    contextUsageRatio: 0.12,
  })

  const second = []
  for await (const chunk of driver.executeTurn({ sessionId: 'message-usage-session', messages: [], prompt: '继续', splitToolSteps: true, resumeSegmentedTurn: true })) second.push(chunk)
  assert.deepEqual(second.filter(({ type }) => type !== 'session-binding'), [
    { type: 'text-delta', text: '完成', messageId: 'command-code-message-2' },
    {
      type: 'usage',
      inputTokens: 180,
      outputTokens: 8,
      cacheReadTokens: 150,
      cacheWriteTokens: 0,
      uncachedInputTokens: 30,
      totalTokens: 188,
      cacheHitRate: 83.3333,
      contextWindow: 1_000,
      contextTokens: 180,
      contextUsageRatio: 0.18,
    },
    { type: 'finish', reason: 'stop' },
  ])
  driver.dispose()
})

test('Command Code 按 assistant 消息切换 DSH step 并只结算每次请求的 usage', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.66.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from(commandCodeStreamLines()),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })
  assert.equal(driver.supportsSegmentedTurns, true)

  const first = []
  for await (const chunk of driver.executeTurn({ sessionId: 'segmented-cc', messages: [], prompt: '先运行 pwd', splitToolSteps: true })) first.push(chunk)
  assert.deepEqual(first.slice(1), [
    { type: 'text-delta', text: '先检查', messageId: 'command-code-message-1' },
    { type: 'usage', inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0, uncachedInputTokens: 60, totalTokens: 110, cacheHitRate: 40 },
    { type: 'tool-event', toolName: 'shell_command', callId: 'call-a', input: '{"command":"pwd"}', status: 'started' },
    { type: 'tool-event', toolName: 'shell_command', callId: 'call-a', detail: 'pwd', status: 'running' },
    { type: 'tool-event', toolName: 'shell_command', callId: 'call-a', output: '[{"type":"text","text":"/workspace"}]', outputMode: 'snapshot', status: 'completed' },
    { type: 'step-boundary' },
  ])
  assert.equal(first[0]?.type, 'session-binding')
  assert.equal(first[0]?.providerSessionId, 'segmented-cc')
  assert.match(first[0]?.rawStoreRef ?? '', /segmented-cc\.jsonl$/u)

  const second = []
  for await (const chunk of driver.executeTurn({ sessionId: 'segmented-cc', messages: [], prompt: '继续', splitToolSteps: true, resumeSegmentedTurn: true })) second.push(chunk)
  assert.deepEqual(second.filter(({ type }) => type !== 'session-binding'), [
    { type: 'reasoning-delta', text: '整理结论', messageId: 'command-code-message-2' },
    { type: 'text-delta', text: '完成', messageId: 'command-code-message-2' },
    { type: 'usage', inputTokens: 180, outputTokens: 5, cacheReadTokens: 150, cacheWriteTokens: 0, uncachedInputTokens: 30, totalTokens: 185, cacheHitRate: 83.3333 },
    { type: 'finish', reason: 'stop' },
  ])
  driver.dispose()
})

test('Command Code 只有工具调用的 assistant 消息也会切换 DSH step', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.66.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from(commandCodeToolOnlyTurnStreamLines()),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })

  const first = []
  for await (const chunk of driver.executeTurn({ sessionId: 'tool-only-cc', messages: [], prompt: '执行', splitToolSteps: true })) first.push(chunk)
  assert.deepEqual(first.filter(({ type }) => type !== 'session-binding').map(({ type }) => type), [
    'text-delta', 'usage', 'tool-event', 'tool-event', 'step-boundary',
  ])

  const second = []
  for await (const chunk of driver.executeTurn({ sessionId: 'tool-only-cc', messages: [], prompt: '继续', splitToolSteps: true, resumeSegmentedTurn: true })) second.push(chunk)
  assert.deepEqual(second.map(({ type }) => type), ['tool-event', 'tool-event', 'step-boundary'])

  const third = []
  for await (const chunk of driver.executeTurn({ sessionId: 'tool-only-cc', messages: [], prompt: '继续', splitToolSteps: true, resumeSegmentedTurn: true })) third.push(chunk)
  assert.deepEqual(third.filter(({ type }) => type !== 'session-binding').map(({ type }) => type), ['text-delta', 'finish'])
  driver.dispose()
})

test('Command Code 驱动显式抬高 --max-turns 并保留会话续跑参数', async () => {
  let receivedArgs: string[] = []
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.69.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((command: string, args: string[]) => {
      receivedArgs = args
      return {
        stdout: Readable.from([`${JSON.stringify({ type: 'result', subtype: 'success', stopReason: 'end_turn', finalText: 'ok', usage: { inputTokens: 1, outputTokens: 1 } })}\n`]),
        stderr: { on() { return this } },
        kill() { return true },
      }
    }) as never,
  })
  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'max-turns-args', messages: [], prompt: '执行', modelId: 'deepseek/deepseek-v4-flash-fast', effortId: 'high' })) chunks.push(chunk)

  // CLI 默认 --max-turns 100；驱动必须显式抬高预算，否则复杂任务会在半途被截断。
  assert.equal(receivedArgs[receivedArgs.indexOf('--max-turns') + 1], '500')
  assert.equal(receivedArgs[0], '--session')
  assert.equal(receivedArgs[2], '-p')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: 'stop' })
})

test('Command Code 撞到 --max-turns 时自动续跑并在次数用尽后按失败上报', async () => {
  const prompts: string[] = []
  let spawns = 0
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    autoContinueMaxAttempts: 2,
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.69.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((command: string, args: string[]) => {
      spawns += 1
      prompts.push(args[args.indexOf('-p') + 1]!)
      // 每次尝试都撞上限：CLI 输出 subtype=max_turns 的结果行并以 8 退出。
      return {
        stdout: Readable.from([
          `${JSON.stringify({ type: 'event', event: { type: 'run_start', sessionId: 'capped-cc' } })}\n`,
          `${JSON.stringify({ type: 'event', event: { type: 'text_delta', delta: `第${spawns}段` } })}\n`,
          `${JSON.stringify({ type: 'event', event: { type: 'run_end', result: { stopReason: 'max_turns', usage: { inputTokens: 10, outputTokens: 2 } } } })}\n`,
          `${JSON.stringify({ type: 'result', subtype: 'max_turns', sessionId: 'capped-cc', stopReason: 'max_turns', finalText: '', usage: { inputTokens: 10, outputTokens: 2 } })}\n`,
        ]),
        stderr: { on() { return this } },
        kill() { return true },
        on(event: string, listener: (value: never) => void) { if (event === 'close') queueMicrotask(() => listener(8 as never)); return this },
      }
    }) as never,
  })

  const chunks: Array<{ type: string; text?: string; messageId?: string }> = []
  let failure: Error | null = null
  try {
    for await (const chunk of driver.executeTurn({ sessionId: 'capped-cc', messages: [], prompt: '复杂任务' })) {
      chunks.push(chunk as { type: string; text?: string })
    }
  } catch (error) {
    failure = error as Error
  }

  // 首次 + 2 次自动续跑：撞上限不是完成，必须继续把预算花在同一会话上。
  assert.equal(spawns, 3)
  assert.deepEqual(prompts, ['复杂任务', '继续', '继续'])
  // 每一段正文都保留；上限尝试不发 finish，避免“没做完却显示已完成”。
  // 消息身份跨续跑单调递增，新进程的正文不会被拼回上一条 assistant 消息。
  assert.deepEqual(chunks.filter(({ type }) => type === 'text-delta'), [
    { type: 'text-delta', text: '第1段', messageId: 'command-code-message-1' },
    { type: 'text-delta', text: '第2段', messageId: 'command-code-message-2' },
    { type: 'text-delta', text: '第3段', messageId: 'command-code-message-3' },
  ])
  assert.equal(chunks.some(({ type }) => type === 'finish'), false)
  // 次数用尽必须按失败上报，并带上可解释的错误码，而不是伪装成正常结束。
  assert.match(failure?.message ?? '', /COMMAND_CODE_MAX_TURNS/u)
  driver.dispose()
})

test('Command Code 撞到 --max-turns 后在续跑中完成时正常结束', async () => {
  let spawns = 0
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    autoContinueMaxAttempts: 2,
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.69.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => {
      spawns += 1
      const lines = spawns === 1
        ? [
            `${JSON.stringify({ type: 'event', event: { type: 'run_start', sessionId: 'resume-ok-cc-provider' } })}\n`,
            `${JSON.stringify({ type: 'event', event: { type: 'text_delta', delta: '先做一半' } })}\n`,
            `${JSON.stringify({ type: 'result', subtype: 'max_turns', stopReason: 'max_turns', finalText: '', usage: { inputTokens: 10, outputTokens: 2 } })}\n`,
          ]
        : [
            `${JSON.stringify({ type: 'event', event: { type: 'text_delta', delta: '全部完成' } })}\n`,
            `${JSON.stringify({ type: 'result', subtype: 'success', stopReason: 'end_turn', finalText: '全部完成', usage: { inputTokens: 12, outputTokens: 4 } })}\n`,
          ]
      return {
        stdout: Readable.from(lines),
        stderr: { on() { return this } },
        kill() { return true },
        on(event: string, listener: (value: never) => void) { if (event === 'close') queueMicrotask(() => listener((spawns === 1 ? 8 : 0) as never)); return this },
      }
    }) as never,
  })

  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'resume-ok-cc', messages: [], prompt: '跑完它' })) chunks.push(chunk)

  assert.equal(spawns, 2)
  assert.deepEqual(chunks.filter(({ type }) => type === 'finish'), [{ type: 'finish', reason: 'stop' }])
  assert.equal(chunks.filter(({ type }) => type === 'text-delta').map((chunk) => (chunk as { text: string }).text).join(''), '先做一半全部完成')
  driver.dispose()
})

test('Command Code 未被 Host 声明为续段时不会复用上一次运行的进程', async () => {
  let spawns = 0
  const kills: number[] = []
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.66.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => {
      spawns += 1
      const index = spawns
      return {
        stdout: Readable.from(index === 1 ? commandCodeStreamLines() : [`${JSON.stringify({ type: 'result', subtype: 'success', stopReason: 'end_turn', finalText: '新回合', usage: { inputTokens: 7, outputTokens: 3 } })}\n`]),
        stderr: { on() { return this } },
        kill() { kills.push(index); return true },
      }
    }) as never,
  })

  const first = []
  for await (const chunk of driver.executeTurn({ sessionId: 'stale-cc', messages: [], prompt: '执行', splitToolSteps: true })) first.push(chunk)
  assert.equal(first.at(-1)?.type, 'step-boundary')

  const second = []
  for await (const chunk of driver.executeTurn({ sessionId: 'stale-cc', messages: [], prompt: '新的用户回合', splitToolSteps: true })) second.push(chunk)
  assert.equal(spawns, 2)
  // 第一个（被挂起的）进程必须在启动新回合前就被终止，不能被旧流继续写入。
  assert.deepEqual(kills, [1, 2])
  assert.deepEqual(second.filter(({ type }) => type !== 'session-binding'), [
    { type: 'usage', inputTokens: 7, outputTokens: 3 },
    { type: 'text-delta', text: '新回合', messageId: 'command-code-message-1' },
    { type: 'finish', reason: 'stop' },
  ])
  driver.dispose()
})

test('Command Code 非零退出保留 stderr 尾部并返回结构化错误', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.74.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from([]),
      stderr: {
        on(event: string, listener: (chunk: Buffer) => void) {
          if (event === 'data') listener(Buffer.from('permission denied'))
          return this
        },
      },
      kill() { return true },
      on(event: string, listener: (code: number) => void) {
        if (event === 'close') queueMicrotask(() => listener(13))
        return this
      },
    })) as never,
  })
  const chunks = []
  for await (const chunk of driver.executeTurn({ sessionId: 'stderr-error', messages: [], prompt: '执行' })) chunks.push(chunk)
  assert.deepEqual(chunks.at(-1), {
    type: 'finish',
    reason: 'error',
    failure: { message: 'Command Code 执行失败：permission denied', code: 'COMMAND_CODE_EXIT_13' },
  })
  driver.dispose()
})

test('Command Code 订阅服务只返回脱敏窗口并统一毫秒重置时间', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns4dsh-command-code-subscription-'))
  writeFileSync(join(homeDirectory, 'auth.json'), JSON.stringify({ apiKey: 'secret-key' }), 'utf8')
  try {
    const service = new CommandCodeSubscriptionService({
      homeDirectory,
      fetch: (async (url: string, init?: RequestInit) => {
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer secret-key')
        if (url.endsWith('/credits')) return new Response(JSON.stringify({ windowLimits: { fiveHour: { used: 2, cap: 10, resetAt: 1_700_000_000_000 }, weekly: { used: 5, cap: 20 } }, credits: { monthlyCredits: 8 } }), { status: 200 })
        return new Response(JSON.stringify({ data: { planId: 'individual-goat', currentPeriodEnd: '2026-10-01T00:00:00Z' } }), { status: 200 })
      }) as typeof fetch,
    })
    const result = await service.read()
    assert.equal(result?.authenticated, true)
    assert.equal(result?.planType, 'individual-goat')
    assert.equal(result?.resetCredits, null)
    assert.deepEqual(result?.primary, { usedPercent: 20, remainingPercent: 80, windowDurationMins: null, resetsAt: 1_700_000_000 })
    assert.deepEqual(result?.secondary, { usedPercent: 25, remainingPercent: 75, windowDurationMins: null, resetsAt: null })
    assert.deepEqual(result?.monthly, { usedPercent: 88.57142857142857, remainingPercent: 11.428571428571429, windowDurationMins: null, resetsAt: 1_790_812_800, remainingCredits: 8, totalCredits: 70 })
    assert.equal(result?.rateLimitReachedType, null)
    assert.equal(typeof result?.capturedAt, 'string')
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('Command Code Go V1 套餐识别版本后缀并计算月额度', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns4dsh-command-code-go-v1-'))
  writeFileSync(join(homeDirectory, 'auth.json'), JSON.stringify({ apiKey: 'secret-key' }), 'utf8')
  try {
    const service = new CommandCodeSubscriptionService({
      homeDirectory,
      fetch: (async (url: string) => {
        if (url.endsWith('/credits')) {
          return new Response(JSON.stringify({ credits: { monthlyCredits: 7.762470198 }, windowLimits: {} }), { status: 200 })
        }
        return new Response(JSON.stringify({ data: { planId: 'individual-go-v1', currentPeriodEnd: '2026-11-05T11:46:02.000Z' } }), { status: 200 })
      }) as typeof fetch,
    })
    const result = await service.read()
    assert.ok(result?.monthly !== null && result?.monthly !== undefined)
    assert.ok(Math.abs(result.monthly.usedPercent - 22.37529802) < 1e-12)
    assert.equal(result.monthly.remainingPercent, 77.62470198)
    assert.equal(result.monthly.windowDurationMins, null)
    assert.equal(result.monthly.resetsAt, 1_793_879_162)
    assert.equal(result.monthly.remainingCredits, 7.762470198)
    assert.equal(result.monthly.totalCredits, 10)
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('Claude Code 订阅服务读取 OAuth 用量并且不返回访问令牌', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns4dsh-claude-subscription-'))
  writeFileSync(join(homeDirectory, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-secret', subscriptionType: 'max' } }), 'utf8')
  try {
    const service = new ClaudeCodeSubscriptionService({
      homeDirectory,
      readKeychain: async () => null,
      fetch: (async (_url: string, init?: RequestInit) => {
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer oauth-secret')
        return new Response(JSON.stringify({ five_hour: { utilization: 23, resets_at: '2026-09-23T12:00:00Z' }, seven_day: { utilization: 48, resets_at: 1_800_000_000 } }), { status: 200 })
      }) as typeof fetch,
    })
    const result = await service.read()
    assert.equal(result?.primary?.remainingPercent, 77)
    assert.equal(result?.secondary?.remainingPercent, 52)
    assert.equal(result?.planType, 'max')
    assert.doesNotMatch(JSON.stringify(result), /oauth-secret/u)
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('Claude Code 订阅服务在没有凭据文件时读取钥匙串', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns4dsh-claude-keychain-'))
  try {
    const service = new ClaudeCodeSubscriptionService({
      homeDirectory,
      readKeychain: async (name) => {
        assert.match(name, /^Claude Code-credentials-[0-9a-f]{8}$/u)
        return `${JSON.stringify({ claudeAiOauth: { accessToken: 'keychain-secret', subscriptionType: 'pro' } })}\n`
      },
      fetch: (async (_url: string, init?: RequestInit) => {
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer keychain-secret')
        return new Response(JSON.stringify({ five_hour: { utilization: 10 } }), { status: 200 })
      }) as typeof fetch,
    })
    const result = await service.read()
    assert.equal(result?.primary?.remainingPercent, 90)
    assert.equal(result?.planType, 'pro')
    assert.doesNotMatch(JSON.stringify(result), /keychain-secret/u)
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('Claude Code 订阅服务标出 Max 倍率并把模型周额度分组而不是当成月额度', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns4dsh-claude-tier-'))
  try {
    const service = new ClaudeCodeSubscriptionService({
      homeDirectory,
      readKeychain: async () => JSON.stringify({ claudeAiOauth: { accessToken: 'secret', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }),
      fetch: (async () => new Response(JSON.stringify({
        five_hour: { utilization: 10 },
        seven_day: { utilization: 20 },
        seven_day_opus: { utilization: 30 },
        seven_day_sonnet: null,
        limits: [
          { kind: 'weekly_all', percent: 20, scope: null },
          { kind: 'weekly_scoped', percent: 40, resets_at: '2026-12-14T09:00:00Z', scope: { model: { display_name: 'Fable' } } },
        ],
      }), { status: 200 })) as typeof fetch,
    })
    const result = await service.read()
    assert.equal(result?.planType, 'max 20x')
    assert.equal(result?.monthly, null)
    assert.deepEqual(result?.groups?.map((group) => [group.displayName, group.windows.map((entry) => [entry.kind, entry.window.remainingPercent])]), [
      ['All models', [['five-hour', 90], ['weekly', 80]]],
      ['Fable', [['weekly', 60]]],
      ['Opus', [['weekly', 70]]],
    ])
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('官方 DeepSeek 订阅服务读取多币种余额并且不返回 API key', async () => {
  const service = new DeepseekSubscriptionService({
    sources: [{ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'deepseek-secret' }],
    fetch: (async (url: string, init?: RequestInit) => {
      assert.equal(url, 'https://api.deepseek.com/user/balance')
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer deepseek-secret')
      return new Response(JSON.stringify({
        is_available: true,
        balance_infos: [
          { currency: 'CNY', total_balance: '97.08', granted_balance: '0.00', topped_up_balance: '97.08' },
          { currency: 'USD', total_balance: '13.63', granted_balance: '1.00', topped_up_balance: '12.63' },
        ],
      }), { status: 200 })
    }) as typeof fetch,
  })
  const result = await service.read()
  assert.equal(result?.deepseek?.isAvailable, true)
  assert.deepEqual(result?.deepseek?.balances[1], { currency: 'USD', totalBalance: 13.63, grantedBalance: 1, toppedUpBalance: 12.63 })
  assert.equal(result?.deepseek?.upstreamUrl, 'https://api.deepseek.com')
  assert.equal(result?.provider?.id, 'deepseek')
  assert.equal(result?.provider?.capability, 'official-balance')
  assert.doesNotMatch(JSON.stringify(result), /deepseek-secret/u)
})

test('模型提供商必须按名称和 baseURL 联合识别', () => {
  assert.equal(normalizeProviderBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com')
  assert.equal(identifyModelProvider({ name: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' })?.id, 'deepseek')
  assert.equal(identifyModelProvider({ name: 'deepseek', baseUrl: 'https://proxy.example.test/v1' }), undefined)
  assert.equal(identifyModelProvider({ name: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' })?.reader, 'deepseek-balance')
  assert.equal(identifyModelProvider({ name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' })?.id, 'openrouter')
  assert.equal(identifyModelProvider({ name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' })?.reader, 'openrouter-balance')
})

test('DSH 官方来源走 DeepSeek 余额接口，第三方来源仍走 Sub2API', async () => {
  let officialCalls = 0
  const official = new ProviderSubscriptionService({
    deepseek: {
      sources: [{ baseUrl: 'https://api.deepseek.com', apiKey: 'official-secret' }],
      fetch: (async () => {
        officialCalls += 1
        return new Response(JSON.stringify({ balance_infos: [{ currency: 'USD', total_balance: 4.2 }] }), { status: 200 })
      }) as typeof fetch,
    },
    sub2api: { sources: {}, fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch },
  })
  assert.equal((await official.read('dsh', 'deepseek-official'))?.deepseek?.balances[0]?.totalBalance, 4.2)
  assert.ok(officialCalls >= 1)

  let sub2apiCalls = 0
  const upstream = new ProviderSubscriptionService({
    sub2api: {
      sources: { dsh: { baseUrl: 'https://sub2api.example.test', apiKey: 'upstream-secret' } },
      fetch: (async (url: string) => {
        if (url === 'https://sub2api.example.test/logo.svg') return new Response('', { status: 404 })
        if (url.startsWith('https://cdn.simpleicons.org/')) return new Response('', { status: 404 })
        sub2apiCalls += 1
        assert.equal(url, 'https://sub2api.example.test/v1/usage')
        return new Response(JSON.stringify({ balance: 10, usage: { today: {}, total: {} } }), { status: 200 })
      }) as typeof fetch,
    },
    deepseek: { fetch: (async () => { throw new Error('不应请求官方接口') }) as typeof fetch },
  })
  assert.equal((await upstream.read('dsh', 'glor'))?.sub2api?.balance, 10)
  assert.equal(sub2apiCalls, 1)
})

test('Sub2API 用量服务映射账户统计并计算缓存命中率且不返回密钥', async () => {
  const service = new Sub2ApiUsageService({
    sources: { codex: { baseUrl: 'https://upstream.example.test', apiKey: 'sub2api-secret' } },
    fetch: (async (url: string, init?: RequestInit) => {
      if (url === 'https://upstream.example.test/logo.svg') {
        assert.equal(new Headers(init?.headers).get('authorization'), null)
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"><path fill="red"/></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
      }
      assert.equal(url, 'https://upstream.example.test/v1/usage')
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer sub2api-secret')
      return new Response(JSON.stringify({
        balance: 100,
        remaining: 99.5,
        unit: 'USD',
        planName: '钱包余额',
        mode: 'unrestricted',
        daily_usage: [{ date: '2026-09-23', requests: 10, input_tokens: 100, output_tokens: 20, cache_read_tokens: 900, total_tokens: 1020, cost: 1.2 }],
        model_stats: [{ model: 'gpt-5', requests: 10, input_tokens: 100, output_tokens: 20, cache_read_tokens: 900, total_tokens: 1020, cost: 1.2 }],
        usage: {
          today: { requests: 10, input_tokens: 100, output_tokens: 20, cache_read_tokens: 900, total_tokens: 1020, cost: 1.2 },
          total: { requests: 100, input_tokens: 1000, output_tokens: 200, cache_read_tokens: 9000, total_tokens: 10200, cost: 12 },
          rpm: 3,
          tpm: 400,
          average_duration_ms: 250,
        },
      }), { status: 200 })
    }) as typeof fetch,
  })

  const result = await service.read('codex')
  assert.equal(result?.sub2api?.upstreamType, 'Sub2API')
  assert.equal(result?.sub2api?.upstreamUrl, 'https://upstream.example.test')
  assert.equal(result?.sub2api?.balance, 100)
  assert.equal(result?.sub2api?.remaining, 99.5)
  assert.equal(result?.sub2api?.today.cacheHitRate, 90)
  assert.equal(result?.sub2api?.total.cacheHitRate, 90)
  assert.equal(result?.sub2api?.models[0]?.model, 'gpt-5')
  assert.equal(result?.sub2api?.logoUrl, 'https://upstream.example.test/logo.svg')
  assert.match(result?.sub2api?.logoDataUrl ?? '', /^data:image\/svg\+xml;base64,/u)
  assert.doesNotMatch(JSON.stringify(result), /sub2api-secret/u)
})

test('Sub2API 非成功响应不产生订阅组件数据', async () => {
  const service = new Sub2ApiUsageService({
    sources: { grok: { baseUrl: 'https://upstream.example.test/v1', apiKey: 'secret' } },
    fetch: (async (url: string) => {
      assert.equal(url, 'https://upstream.example.test/v1/usage')
      return new Response('{}', { status: 401 })
    }) as typeof fetch,
  })
  assert.equal(await service.read('grok'), null)
})

test('Sub2API 用量接口临时失败时可用 billing 协议特征完成分类', async () => {
  const calls: string[] = []
  const service = new Sub2ApiUsageService({
    sources: { 'command-code': { baseUrl: 'https://upstream.example.test', apiKey: 'secret' } },
    fetch: (async (url: string) => {
      calls.push(url)
      if (url.endsWith('/v1/usage')) return new Response('{}', { status: 503 })
      assert.equal(url, 'https://upstream.example.test/v1/sub2api/billing')
      return new Response(JSON.stringify({ object: 'sub2api.key_billing', billing_scope: 'token', effective_rate_multiplier: 1 }), { status: 200 })
    }) as typeof fetch,
  })
  const result = await service.readWithKind('command-code')
  assert.equal(result?.kind, 'sub2api')
  assert.equal(result?.usage, null)
  assert.deepEqual(calls, ['https://upstream.example.test/v1/usage', 'https://upstream.example.test/v1/sub2api/billing'])
})

test('Codex 检测到第三方上游但 Sub2API 不可用时不回退官方订阅', async () => {
  let officialReaderCalled = false
  const service = new ProviderSubscriptionService({
    sub2api: {
      sources: { codex: { baseUrl: 'https://upstream.example.test', apiKey: 'secret' } },
      fetch: (async () => new Response('{}', { status: 502 })) as typeof fetch,
    },
    codex: {
      homeDirectory: '/definitely/missing',
      binaries: ['codex'],
      spawnSync: (() => {
        officialReaderCalled = true
        return { status: 127, stdout: '', stderr: '' }
      }) as never,
    },
  })
  assert.equal(await service.read('codex'), null)
  assert.equal(officialReaderCalled, false)
})

test('Codex 官方来源允许 Sub2API 探测失败后回退原生订阅', () => {
  const service = new Sub2ApiUsageService({
    sources: { codex: { baseUrl: 'https://api.openai.com/v1', apiKey: 'official-key' } },
  })
  assert.equal(service.hasThirdPartySource('codex'), false)
})

test('Codex 配置读取 model provider 的第三方 base_url 和 bearer token', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns4dsh-codex-provider-'))
  const previousHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = homeDirectory
  writeFileSync(join(homeDirectory, 'config.toml'), [
    'model_provider = "custom"',
    '',
    '[model_providers.custom]',
    'base_url = "https://upstream.example.test"',
    'experimental_bearer_token = "provider-secret"',
  ].join('\n'), 'utf8')
  try {
    const service = new Sub2ApiUsageService({
      fetch: (async (url: string, init?: RequestInit) => {
        assert.equal(url, 'https://upstream.example.test/v1/usage')
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer provider-secret')
        return new Response('{}', { status: 401 })
      }) as typeof fetch,
    })
    assert.equal(await service.read('codex'), null)
    assert.equal(service.hasThirdPartySource('codex'), true)
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('OpenCode 订阅服务只识别本地认证而不伪造额度', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns4dsh-opencode-subscription-'))
  writeFileSync(join(homeDirectory, 'auth.json'), JSON.stringify({ deepseek: { type: 'api', key: 'provider-secret' } }), 'utf8')
  try {
    const result = await new OpenCodeSubscriptionService({ homeDirectory }).read()
    assert.equal(result, null)
  } finally {
    rmSync(homeDirectory, { recursive: true, force: true })
  }
})

test('Command Code 累积快照经公共消息投影层只输出新增后缀和最后一次 usage', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.2.3', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from([
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'thinking', thinking: 'The user asks.' }] }, usage: { inputTokens: 1, outputTokens: 1 } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'thinking', thinking: 'The user asks.' }] }, usage: { inputTokens: 2, outputTokens: 2 } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'thinking', thinking: 'The user asks. Let me inspect.' }] }, usage: { inputTokens: 3, outputTokens: 3 } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'tool_use', id: 'call-1', name: 'read_directory', input: { path: '.' } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'tool_result', id: 'call-1', name: 'read_directory', output: 'file.txt' } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'tool_denied', id: 'call-2', name: 'shell', input: { command: 'sudo true' }, reason: '权限不足' } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'text', text: 'I' }] }, usage: { inputTokens: 4, outputTokens: 4 } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'text', text: "I'll" }] }, usage: { inputTokens: 5, outputTokens: 5 } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'text', text: "I'll list" }] }, usage: { inputTokens: 6, outputTokens: 6 } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'text', text: "I'll list the " }, { type: 'text', text: 'current directory.' }] }, usage: { inputTokens: 7, outputTokens: 7 } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'text', text: "I'll list the current directory." }] }, usage: { inputTokens: 8, outputTokens: 8 } } })}\n`,
        `${JSON.stringify({ type: 'result', finalText: "I'll list the current directory.", usage: { inputTokens: 9, outputTokens: 10 } })}\n`,
      ]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  const chunks = []
  const projector = new CodingNsDshMessageProjector({ adapterId: 'command-code', sessionId: 'snapshot-session' })

  for await (const event of registry.execute({
    adapterId: 'command-code',
    sessionId: 'snapshot-session',
    messages: [],
    prompt: '列出当前目录',
    cwd: '/workspace',
  })) chunks.push(...await projector.push(event))

  assert.deepEqual(chunks.filter((chunk) => chunk.codingnsExternalTool === undefined), [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'The user asks.' },
    { type: 'reasoning-delta', index: 0, text: ' Let me inspect.' },
    { type: 'block-start', index: 2, blockType: 'reasoning' },
    { type: 'block-end', index: 2, block: { type: 'reasoning', text: ' ' } },
    { type: 'block-start', index: 3, blockType: 'reasoning' },
    { type: 'block-end', index: 3, block: { type: 'reasoning', text: ' ' } },
    { type: 'block-start', index: 4, blockType: 'reasoning' },
    { type: 'block-end', index: 4, block: { type: 'reasoning', text: ' ' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'I' },
    { type: 'text-delta', index: 1, text: "'ll" },
    { type: 'text-delta', index: 1, text: ' list' },
    { type: 'text-delta', index: 1, text: ' the current directory.' },
    { type: 'usage', usage: { inputTokens: 9, outputTokens: 10 } },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'The user asks. Let me inspect.' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: "I'll list the current directory." } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
})

test('Command Code 真实会话模式中的多工具边界和 reasoning 改写不会终止会话或吞并正文', async () => {
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.62.1', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from([
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'thinking', thinking: 'stage A' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'text', text: "I'll check." }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'tool_use', id: 'read-1', name: 'read_directory', input: { path: '/workspace' } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'tool_result', id: 'read-1', name: 'read_directory', output: [{ type: 'text', text: 'Found 2 items' }] } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'thinking', thinking: 'stage B' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'thinking', thinking: 'stage X' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'thinking', thinking: 'stage X plus' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'text', text: 'Now build.' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'tool_use', id: 'shell-1', name: 'shell_command', input: { command: 'true' } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'tool_result', id: 'shell-1', name: 'shell_command', output: '' } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'thinking', thinking: 'stage C' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'thinking', thinking: 'stoge C' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message_update', message: { content: [{ type: 'thinking', thinking: 'stoge C done' }] } } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'message', message: { content: [{ type: 'text', text: 'Found' }] }, usage: { inputTokens: 10, outputTokens: 20 } } })}\n`,
        `${JSON.stringify({ type: 'result', finalText: 'Found', usage: { inputTokens: 11, outputTokens: 21 } })}\n`,
      ]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })
  const registry = new CodingNsCliAdapterRegistry([driver])
  const chunks = []
  const projector = new CodingNsDshMessageProjector({ adapterId: 'command-code', sessionId: 'real-pattern' })

  for await (const event of registry.execute({
    adapterId: 'command-code',
    sessionId: 'real-pattern',
    messages: [],
    prompt: '创建页面',
    cwd: '/workspace',
  })) chunks.push(...await projector.push(event))

  const durableChunks = chunks.filter((chunk) => chunk.codingnsExternalTool === undefined)
  // 每条 assistant 消息自成一段：推理改写只输出新增后缀，下一条消息不会被拼进上一条的正文块。
  assert.deepEqual(durableChunks.filter(({ type }) => type === 'reasoning-delta'), [
    { type: 'reasoning-delta', index: 0, text: 'stage A' },
    { type: 'reasoning-delta', index: 4, text: 'stage B' },
    { type: 'reasoning-delta', index: 4, text: ' plus' },
    { type: 'reasoning-delta', index: 8, text: 'stage C' },
    { type: 'reasoning-delta', index: 8, text: ' done' },
  ])
  assert.deepEqual(durableChunks.filter(({ type }) => type === 'text-delta'), [
    { type: 'text-delta', index: 1, text: "I'll check." },
    { type: 'text-delta', index: 5, text: 'Now build.' },
    { type: 'text-delta', index: 9, text: 'Found' },
  ])
  assert.deepEqual(durableChunks.filter(({ type }) => type === 'usage'), [
    { type: 'usage', usage: { inputTokens: 11, outputTokens: 21 } },
  ])
  assert.deepEqual(durableChunks.slice(-2), [
    { type: 'block-end', index: 9, block: { type: 'text', text: 'Found' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
})

test('Agent 注册表隔离会话配置并拒绝未知 Agent', async () => {
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }])

  assert.deepEqual(registry.setSession('s1', { adapterId: 'fake', modelId: 'm1' }), { adapterId: 'fake', modelId: 'm1' })
  assert.deepEqual(registry.getSession('s1'), { adapterId: 'fake', modelId: 'm1' })
  assert.deepEqual(registry.getSession('s2'), { adapterId: 'dsh' })
  assert.throws(() => registry.setSession('s1', { adapterId: 'missing' }), /Agent 不可用/u)
})

test('Agent 注册表按 Agent 记忆翻译开关，并保留显式关闭值', () => {
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }, {
    descriptor: { id: 'other', name: 'Other' },
    async detect() { return { installed: true, version: '1.0.0', command: 'other' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }])

  assert.deepEqual(registry.setSession('translation-off', { adapterId: 'fake', translationEnabled: false }), {
    adapterId: 'fake',
    translationEnabled: false,
  })
  assert.deepEqual(registry.setSession('translation-on', { adapterId: 'other', translationEnabled: true }), {
    adapterId: 'other',
    translationEnabled: true,
  })
  assert.deepEqual(registry.setSession('translation-off-next', { adapterId: 'fake' }), {
    adapterId: 'fake',
    translationEnabled: false,
  })
  assert.deepEqual(registry.setSession('translation-on-next', { adapterId: 'other' }), {
    adapterId: 'other',
    translationEnabled: true,
  })
})

test('Agent 注册表按当前会话路由 Skill 目录，并对没有 Skill 能力的 Agent 返回空目录', async () => {
  let received: unknown
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'skills-agent', name: 'Skills Agent', capabilities: ['skills'] },
    async detect() { return { installed: true, version: '1.0.0', command: 'skills-agent' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async listSkills(input) {
      received = input
      return [{ id: 'demo', name: 'demo', description: '演示技能', enabled: true }]
    },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }, {
    descriptor: { id: 'grok', name: 'Grok Build', capabilities: ['models'] },
    async detect() { return { installed: true, version: '1.0.0', command: 'grok' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }])

  registry.setSession('skills-session', { adapterId: 'skills-agent' })
  assert.deepEqual(await registry.listSkills('skills-session', { cwd: '/workspace', forceReload: true }), [
    { id: 'demo', name: 'demo', description: '演示技能', enabled: true },
  ])
  assert.deepEqual(received, { sessionId: 'skills-session', cwd: '/workspace', forceReload: true })
  assert.deepEqual(await registry.listSkills('missing-session'), [])
  registry.setSession('grok-session', { adapterId: 'grok' })
  assert.deepEqual(await registry.listSkills('grok-session'), [])
})

test('Agent 注册表把最近一次 Provider usage 快照提供给 Client 展示', async () => {
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'qoder-cn', name: 'Qoder CN' },
    async detect() { return { installed: true, version: '1.1.65', command: 'qodercn' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'usage', inputTokens: 0, outputTokens: 0, totalTokens: 0, contextWindow: 200000, contextTokens: 32124, contextUsageRatio: 0.16062, providerCredits: 0.7166 }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  for await (const _event of registry.execute({ adapterId: 'qoder-cn', sessionId: 'qoder-usage-session', messages: [], prompt: '测试用量' })) { /* 消费一轮 */ }
  const session = registry.getSession('qoder-usage-session')
  assert.equal(session.adapterId, 'qoder-cn')
  assert.deepEqual({
    inputTokens: session.lastUsage?.inputTokens,
    contextUsageRatio: session.lastUsage?.contextUsageRatio,
    providerCredits: session.lastUsage?.providerCredits,
  }, { inputTokens: 0, contextUsageRatio: 0.16062, providerCredits: 0.7166 })
  await registry.dispose()
})

test('Agent 模型与思考强度偏好按选择顺序串行持久化', async () => {
  const writes: readonly unknown[][] = []
  let active = 0
  let maxActive = 0
  const settings = {
    get() { return { agentAdapterPreferences: {} } },
    async update(patch: { agentAdapterPreferences?: unknown }) {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 2))
      if (patch.agentAdapterPreferences !== undefined) writes.push([patch.agentAdapterPreferences])
      active -= 1
    },
  }
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }], {}, { settings: settings as never })

  registry.setSession('preference-race', { adapterId: 'fake', modelId: 'model-a', effortId: 'high' })
  registry.setSession('preference-race', { adapterId: 'fake', modelId: 'model-b', effortId: 'low' })
  await registry.dispose()

  assert.equal(maxActive, 1)
  assert.deepEqual((writes.at(-1)?.[0] as Record<string, unknown>).fake, { modelId: 'model-b', effortId: 'low' })
})

test('Agent 注册表允许把会话切回内置 DSH Agent', () => {
  const registry = new CodingNsCliAdapterRegistry([])
  assert.deepEqual(registry.setSession('session-dsh', { adapterId: 'dsh' }), { adapterId: 'dsh' })
  assert.deepEqual(registry.getSession('session-dsh'), { adapterId: 'dsh' })
})

test('Agent 注册表保留服务档位选择，关闭 Fast 时不会被记忆值回退成加速档', () => {
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }])

  // 打开 Fast：档位随会话保存。
  assert.deepEqual(
    registry.setSession('tier-session', { adapterId: 'fake', modelId: 'm1', serviceTierId: 'priority' }),
    { adapterId: 'fake', modelId: 'm1', serviceTierId: 'priority' },
  )
  // 关闭 Fast：`default` 是显式选择，不能被上一次记住的 priority 覆盖。
  assert.deepEqual(
    registry.setSession('tier-session', { adapterId: 'fake', modelId: 'm1', serviceTierId: 'default' }),
    { adapterId: 'fake', modelId: 'm1', serviceTierId: 'default' },
  )
  // 新建会话沿用适配器级记忆值。
  assert.deepEqual(registry.getSession('tier-session'), { adapterId: 'fake', modelId: 'm1', serviceTierId: 'default' })
})

test('外部 Agent 可以单独停用并阻止模型目录和会话绑定', async () => {
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }])

  assert.equal((await registry.catalog())[0]?.enabled, true)
  registry.setEnabled('fake', false)
  assert.equal((await registry.catalog())[0]?.enabled, false)
  await assert.rejects(registry.models('fake'), /Agent 已停用/u)
  assert.throws(() => registry.setSession('disabled-agent', { adapterId: 'fake' }), /Agent 已停用/u)
  assert.deepEqual(registry.getSession('disabled-agent'), { adapterId: 'dsh' })
})

test('Registry 为普通适配器在工具完成处切分 step 并继续消费同一条 Provider 流', async () => {
  let starts = 0
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      starts += 1
      yield { type: 'text-delta', text: '工具前' } as const
      yield { type: 'tool-event', toolName: 'shell', callId: 'call-1', status: 'running' } as const
      yield { type: 'tool-event', toolName: 'shell', callId: 'call-1', output: '完成', outputMode: 'snapshot', status: 'completed' } as const
      yield { type: 'text-delta', text: '最终正文' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const input = { adapterId: 'fake' as const, sessionId: 'segmented-fake', messages: [], prompt: '执行', splitToolSteps: true }
  const first = []
  for await (const event of registry.execute(input)) first.push(event)
  const second = []
  for await (const event of registry.execute(input)) second.push(event)

  assert.equal(starts, 1)
  assert.deepEqual(first.map(({ type }) => type), ['text-delta', 'tool-event', 'tool-event', 'step-boundary'])
  assert.deepEqual(second, [
    { type: 'text-delta', text: '最终正文' },
    { type: 'finish', reason: 'stop' },
  ])

  // 续段消费完成后必须撤销登记：下一条用户消息不能复用已经耗尽的旧迭代器。
  const third = []
  for await (const event of registry.execute(input)) third.push(event)
  assert.equal(starts, 2)
  assert.deepEqual(third.map(({ type }) => type), ['text-delta', 'tool-event', 'tool-event', 'step-boundary'])
  await registry.dispose()
})

test('自行分段的驱动只在切分边界后收到续段意图，丢弃时同步清理驱动状态', async () => {
  const resumes: Array<boolean | undefined> = []
  const runtimeEnvs: Array<Readonly<Record<string, string>> | undefined> = []
  const discarded: string[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake segmented Agent' },
    supportsSegmentedTurns: true,
    discardSegmentedTurn(sessionId: string) { discarded.push(sessionId) },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input: { readonly resumeSegmentedTurn?: boolean; readonly runtimeEnv?: Readonly<Record<string, string>> }) {
      resumes.push(input.resumeSegmentedTurn)
      runtimeEnvs.push(input.runtimeEnv)
      if (input.resumeSegmentedTurn !== true) {
        yield { type: 'tool-event', toolName: 'shell', callId: 'call-1', status: 'completed' } as const
        yield { type: 'step-boundary' } as const
        return
      }
      yield { type: 'text-delta', text: '收尾正文' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const originalRuntimeEnv = { CODINGNS_CREDENTIAL_BROKER_ENDPOINT: 'unix:/tmp/broker.sock', PATH: '/tmp/codingns-credential-bin:/usr/bin' }
  const input = {
    adapterId: 'fake' as const,
    sessionId: 'resume-protocol',
    messages: [],
    prompt: '执行',
    splitToolSteps: true,
    runtimeEnv: originalRuntimeEnv,
  }

  const first = []
  for await (const event of registry.execute(input)) first.push(event)
  assert.deepEqual(first.map(({ type }) => type), ['tool-event', 'step-boundary'])

  const second = []
  for await (const event of registry.execute({
    ...input,
    runtimeEnv: { CODINGNS_CREDENTIAL_BROKER_ENDPOINT: 'unix:/tmp/new-broker.sock', PATH: '/usr/bin' },
  })) second.push(event)
  assert.deepEqual(second.map(({ type }) => type), ['text-delta', 'finish'])
  assert.deepEqual(resumes, [undefined, true])
  assert.deepEqual(runtimeEnvs, [
    originalRuntimeEnv,
    originalRuntimeEnv,
  ])

  // 再次切分后由 Host 丢弃：必须通知驱动结束悬挂运行，且下一次执行重新开始。
  const third = []
  for await (const event of registry.execute(input)) third.push(event)
  assert.equal(third.at(-1)?.type, 'step-boundary')
  registry.discardSegmentedTurn('resume-protocol')
  assert.deepEqual(discarded, ['resume-protocol'])

  const fourth = []
  for await (const event of registry.execute(input)) fourth.push(event)
  assert.equal(resumes.at(-1), undefined)
  await registry.dispose()
})

test('Pi 适配器即使 DSH 原生 step 注入可用也不启用分段模式', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let splitToolSteps: boolean | undefined
  const injected: string[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'pi', name: 'Pi Agent' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      splitToolSteps = input.splitToolSteps
      yield { type: 'tool-event', toolName: 'shell', callId: 'call-1', status: 'completed' } as const
      yield { type: 'text-delta', text: '后续正文' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      supportsEvents: false,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async listRemote() { return [] },
      async ensure() { return null },
      async flush() {},
      injectNextStep(sessionId) {
        injected.push(sessionId)
        return true
      },
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'pi-segmented', adapterId: 'pi' })

  const chunks = []
  for await (const chunk of listener!({ sessionId: 'pi-segmented', messages: [{ role: 'user', content: '执行工具' }] }, async function* () {})) chunks.push(chunk)

  assert.equal(splitToolSteps, undefined)
  assert.deepEqual(injected, [])
  assert.equal(chunks.at(-1)?.type, 'finish')
  await features.disable('cliAdapters')
})

test('CLI 功能模块登记 cli RPC，停用后注销命名空间', async () => {
  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([])
  const features = new FeatureRegistry({ rpc: table })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  assert.deepEqual(table.namespaces(), ['cli', 'magpie'])
  assert.deepEqual(await table.resolve('cli/catalog')?.handler('catalog', {}), [])
  await features.disable('cliAdapters')
  assert.deepEqual(table.namespaces(), [])
})

test('only the Host owner can save, refresh and clear the ZCode installation folder', async context => {
  const root = mkdtempSync(join(tmpdir(), 'codingns-zcode-settings-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const installRoot = join(root, 'Dev Tools', 'ZCode')
  const entry = join(installRoot, 'resources', 'glm', 'zcode.cjs')
  mkdirSync(join(installRoot, 'resources', 'glm'), { recursive: true })
  writeFileSync(entry, '')

  let value: CodingNsSettings = { ...DEFAULT_CODINGNS_SETTINGS }
  const settings = {
    get: () => value,
    watch: () => () => {},
    async update(patch: Partial<CodingNsSettings>) { value = { ...value, ...patch } },
    async replace(next: CodingNsSettings) { value = next },
  }
  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([new ZcodeAppServerDriver({
    installDirectory: () => value.zcodeInstallDirectory ?? '',
    desktopRuntime: null,
    binaries: [],
  })])
  const features = new FeatureRegistry({ rpc: table, settings })
  features.register(createCliAdaptersFeature({
    registry,
    magpieCommandStore: { async read() { return null }, async write() {} },
    magpieDetection: { async detect() { return { state: 'missing' } } } as never,
  }))
  await features.start('cliAdapters')
  context.after(() => features.disable('cliAdapters'))

  const handler = createCodingNsRpcHandler(table, { connection: { browserPeer: {} } })
  const owner = { principal: { kind: 'owner' } }
  const peer = { principal: { kind: 'owner' }, scope: { kind: 'session' } }
  const call = (action: 'get' | 'set', payload: unknown, caller: unknown = owner) =>
    handler(`cli/management/zcode-directory/${action}`, payload, new AbortController().signal, caller)
  const forbidden = await call('set', { directory: installRoot }, peer)
  assert.equal(forbidden.ok ? undefined : forbidden.error.code, 'CODINGNS_RPC_FORBIDDEN')
  assert.equal((await call('get', {}, peer)).ok, false)
  assert.deepEqual(await call('get', {}), { ok: true, value: '' })

  const unlock = registry.beginMaintenance('zcode')
  try {
    const busy = await call('set', { directory: installRoot })
    assert.equal(busy.ok ? undefined : busy.error.code, 'CODINGNS_CLI_MANAGEMENT_BUSY')
    assert.equal(value.zcodeInstallDirectory, undefined)
  } finally { unlock() }

  const saved = await call('set', { directory: installRoot })
  assert.equal(saved.ok, true)
  assert.equal(value.zcodeInstallDirectory, installRoot)
  assert.equal((await registry.catalog())[0]?.command, entry)
  assert.deepEqual(await call('get', {}), { ok: true, value: installRoot })
  const invalid = await call('set', { directory: root })
  assert.equal(invalid.ok ? undefined : invalid.error.code, 'CODINGNS_CLI_INVALID_INSTALL_DIRECTORY')
  assert.equal(value.zcodeInstallDirectory, installRoot)

  assert.equal((await call('set', { directory: '' })).ok, true)
  assert.equal(value.zcodeInstallDirectory, '')
  assert.equal((await registry.catalog())[0]?.installed, false)
})

test('Host 的普通 cli/models RPC 返回精确 Magpie 模型元数据', async (t) => {
  const table = new CodingNsRpcTable()
  const catalog: CodingNsCliModelCatalog = {
    groups: [{ id: 'claude', name: 'Claude', models: [{ id: 'example-provider/model-one', name: 'Original', efforts: ['old'] }] }],
    currentModel: 'example-provider/model-one', currentEffort: 'old',
  }
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'claude-code', name: 'Claude Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'claude' } },
    async listModels() { return catalog },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }])
  const magpieUsage = new MagpieUsageService({
    readModels: async () => [
      'Example provider', 'example-provider/model-one    Original',
      "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => Response.json({ data: [{
      id: 'example-provider/model-one', display_name: 'Magpie Model One', context_window: 500000,
      max_input_tokens: 500000, max_output_tokens: 128000, reasoning: true,
      reasoning_levels: ['low', 'high'], modalities: { input: ['text', 'image'] },
    }] })) as typeof fetch,
  })
  const features = new FeatureRegistry({ rpc: table })
  features.register(createCliAdaptersFeature({ registry, magpieUsage }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))

  const result = await table.resolve('cli/models')?.handler('models', { adapterId: 'claude-code' }) as CodingNsCliModelCatalog
  const model = result.groups[0]!.models[0]!
  assert.equal(model.name, 'Magpie Model One')
  assert.equal(model.contextWindow, 500000)
  assert.equal(model.maxInputTokens, 500000)
  assert.equal(model.maxOutputTokens, 128000)
  assert.equal(model.source, 'magpie')
  assert.deepEqual(model.inputModalities, ['text', 'image'])
  assert.deepEqual(model.efforts, ['low', 'high'])
})

test('Host cli/models base 阶段不等待 Magpie 校验', async (t) => {
  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'claude-code', name: 'Claude Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'claude' } },
    async listModels() {
      return { groups: [{ id: 'claude', name: 'Claude', models: [{ id: 'native/model', name: 'Native', efforts: [] }] }], currentModel: 'native/model', currentEffort: null }
    },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }])
  let enrichCalls = 0
  const magpieUsage = {
    enrichModelCatalog: async () => {
      enrichCalls += 1
      return new Promise<CodingNsCliModelCatalog>(() => undefined)
    },
  }
  const features = new FeatureRegistry({ rpc: table })
  features.register(createCliAdaptersFeature({ registry, magpieUsage: magpieUsage as never }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))

  const target = table.resolve('cli/models')!
  const base = await target.handler(target.action, { adapterId: 'claude-code', stage: 'base' }) as CodingNsCliModelCatalog
  assert.equal(base.magpiePending, true)
  assert.equal(base.currentModel, 'native/model')
  assert.equal(enrichCalls, 0)
})

test('Native DSH cli/models catalog receives exact Magpie metadata and source markers', async (t) => {
  const table = new CodingNsRpcTable()
  const dshContext = {
    get(name: string) {
      if (name !== 'sessionController') return undefined
      return {
        async modelCatalog() {
          return {
            groups: [{ id: 'codex', name: 'Codex', models: [
              { id: 'auto/gpt-6.1-sol', name: 'Original Auto', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
              { id: 'codex/gpt-6.1-sol', name: 'Codex native', reasoning: { efforts: [{ id: 'medium' }] } },
            ] }],
            default: { provider: 'codex', model: 'auto/gpt-6.1-sol', reasoningEffort: 'high' },
          }
        },
      }
    },
  }
  const magpieUsage = new MagpieUsageService({
    readModels: async (agent) => [
      'Routing groups', 'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
      `${agent} is shown every provider's models · magpie visible ${agent}`,
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => Response.json({ data: [{
      id: 'auto/gpt-6.1-sol', display_name: 'GPT-6.1 Sol-Auto', context_window: 500000,
      max_input_tokens: 500000, max_output_tokens: 128000, reasoning: true,
      reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      service_tiers: [{ id: 'priority', name: 'Fast' }],
    }] })) as typeof fetch,
  })
  const features = new FeatureRegistry({ rpc: table, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry: new CodingNsCliAdapterRegistry([]), magpieUsage }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))

  const result = await table.resolve('cli/models')?.handler('models', { adapterId: 'dsh' }) as CodingNsCliModelCatalog
  const models = result.groups[0]!.models
  assert.equal(models[0]!.source, 'magpie')
  assert.equal(models[0]!.name, 'GPT-6.1 Sol-Auto')
  assert.equal(models[0]!.contextWindow, 500000)
  assert.equal(models[0]!.maxInputTokens, 500000)
  assert.equal(models[0]!.maxOutputTokens, 128000)
  assert.deepEqual(models[0]!.efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  assert.deepEqual(models[0]!.serviceTiers, [{ id: 'priority', name: 'Fast' }])
  assert.equal(models[1]!.source, undefined, 'same family/name must not infer Magpie provenance')
})

test('Host 对尚未记账的原生 DSH Magpie 模型下发占位快照而不是官方余量', async (t) => {
  const table = new CodingNsRpcTable()
  const nativeSessions = {
    get(sessionId: string) {
      return sessionId === 'native-unbooked-session'
        ? { header: { cwd: '/workspace' }, modelSelection: { next: { provider: 'magpie', model: 'auto/deepseek-v4.1-flash' } } }
        : undefined
    },
  }
  const registry = new CodingNsCliAdapterRegistry([], {}, { nativeSessions })
  // `read()` 返回 null 复现「会话身份还不在 Magpie 账本里」；目录仍然可以确认模型。
  const magpieUsage = {
    async read() { return null },
    async readModelMetadata(adapterId: string, modelId: string) {
      assert.equal(adapterId, 'dsh')
      return modelId === 'auto/deepseek-v4.1-flash' ? { id: modelId } : null
    },
  }
  const settings = {
    get: () => ({ modules: { magpieManagement: true } }),
    watch: () => () => undefined,
  }
  const magpieWeb = {
    async start() {},
    async stop() {},
    async dispose() {},
    async requestJson() { throw new Error('Unexpected Web API request') },
  }
  const features = new FeatureRegistry({ rpc: table, settings })
  features.register(createCliAdaptersFeature({
    registry,
    magpieUsage: magpieUsage as never,
    magpieWeb: magpieWeb as never,
  }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))
  registry.setSession('native-unbooked-session', { adapterId: 'dsh', providerId: 'magpie', modelId: 'auto/deepseek-v4.1-flash' })
  registry.setSession('native-ordinary-session', { adapterId: 'dsh', providerId: 'deepseek', modelId: 'deepseek-v4.1-flash' })

  const target = table.resolve('cli/subscription')!
  const pending = await target.handler(target.action, { sessionId: 'native-unbooked-session', adapterId: 'dsh', modelId: 'auto/deepseek-v4.1-flash' }) as {
    readonly providerUsage: unknown
    readonly magpie: { readonly quotaStatus: string; readonly agent: string; readonly modelId: string } | null
  }
  assert.equal(pending.providerUsage, null, 'a confirmed Magpie model must never fall back to the official balance')
  assert.equal(pending.magpie?.quotaStatus, 'provider-unavailable', 'the client re-reads route data only for this placeholder')
  assert.equal(pending.magpie?.agent, 'dsh')
  assert.equal(pending.magpie?.modelId, 'auto/deepseek-v4.1-flash')

  // 官方模型没有 Magpie 目录确认，仍然回退普通订阅读取。
  const ordinary = await target.handler(target.action, { sessionId: 'native-ordinary-session', adapterId: 'dsh', modelId: 'deepseek-v4.1-flash' }) as { readonly magpie: unknown }
  assert.equal(ordinary.magpie, null)
})

test('Host activates an unloaded native DSH session before resolving Magpie subscription usage', async (t) => {
  const table = new CodingNsRpcTable()
  const nativeSession = {
    modelSelection: { next: { provider: 'magpie', model: 'auto/deepseek-v4.1-flash' } },
  }
  let loaded = false
  let ensureCalls = 0
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller: undefined,
    get(sessionId: string) {
      assert.equal(sessionId, 'native-unloaded-magpie')
      return loaded ? nativeSession : undefined
    },
    list: () => loaded ? [nativeSession] : [],
    listRemote: async () => loaded ? [nativeSession] : [],
    ensure: async (sessionId: string) => {
      ensureCalls += 1
      assert.equal(sessionId, 'native-unloaded-magpie')
      loaded = true
      return sessionId
    },
    flush: async () => undefined,
    subscribe: () => () => undefined,
  }
  const registry = new CodingNsCliAdapterRegistry([], {}, { nativeSessions: nativeSessions as never })
  const magpieUsage = {
    async read() { return null },
    async readModelMetadata(adapterId: string, modelId: string) {
      assert.equal(adapterId, 'dsh')
      return modelId === 'auto/deepseek-v4.1-flash' ? { id: modelId } : null
    },
  }
  const settings = {
    get: () => ({ modules: { magpieManagement: true } }),
    watch: () => () => undefined,
  }
  const magpieWeb = {
    async start() {},
    async stop() {},
    async dispose() {},
    async requestJson() { throw new Error('Unexpected Web API request') },
  }
  const features = new FeatureRegistry({ rpc: table, settings, nativeSessions: nativeSessions as never })
  features.register(createCliAdaptersFeature({
    registry,
    magpieUsage: magpieUsage as never,
    magpieWeb: magpieWeb as never,
  }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))

  const target = table.resolve('cli/subscription')!
  const result = await target.handler(target.action, {
    sessionId: 'native-unloaded-magpie',
    adapterId: 'dsh',
    modelId: 'auto/deepseek-v4.1-flash',
  }) as {
    readonly providerUsage: unknown
    readonly magpie: { readonly quotaStatus: string; readonly agent: string; readonly modelId: string } | null
  }
  assert.equal(ensureCalls, 1, 'subscription lookup must adopt the native session before reading its config')
  assert.equal(result.providerUsage, null, 'a confirmed Magpie native model must not fall back to official balance')
  assert.deepEqual(result.magpie, {
    agent: 'dsh',
    modelId: 'auto/deepseek-v4.1-flash',
    capturedAt: result.magpie?.capturedAt,
    usageStatus: 'unavailable',
    aggregate: null,
    sessionId: null,
    session: null,
    routeStatus: 'not-requested',
    route: null,
    upstreamProvider: null,
    upstreamProviders: [],
    quotaStatus: 'provider-unavailable',
    quotas: [],
  })
})

test('Host shows gateway usage for fresh DSH and Codex Magpie sessions without borrowing session totals', async (t) => {
  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: 'fake', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { assert.fail('Subscription reads must not execute a turn') },
  }])
  const magpieUsage = new MagpieUsageService({
    readModels: async agent => [
      'Routing groups', 'auto/model-one    Model One',
      `${agent} is shown every provider's models`,
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => Response.json({ data: [{ id: 'auto/model-one' }] })) as typeof fetch,
    webApi: { async requestJson(path) {
      if (path === '/api/usage/quotas') return []
      return { calls: 3, input: 300, output: 20, sessions: [{ agent: 'dsh', id: 'other-session', calls: 3 }] }
    } },
  })
  let officialReads = 0
  const features = new FeatureRegistry({
    rpc: table,
    settings: { get: () => ({ modules: { magpieManagement: true } }), watch: () => () => undefined },
  })
  features.register(createCliAdaptersFeature({
    registry, magpieUsage,
    subscriptions: { read: async () => { officialReads += 1; return null } } as never,
    magpieWeb: { start: async () => {}, stop: async () => {}, dispose: async () => {} } as never,
  }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))
  for (const adapterId of ['dsh', 'codex']) {
    const sessionId = `fresh-${adapterId}`
    registry.setSession(sessionId, { adapterId, modelId: 'auto/model-one', ...(adapterId === 'dsh' ? { providerId: 'magpie' } : {}) })
    const target = table.resolve('cli/subscription')!
    const result = await target.handler(target.action, { sessionId, adapterId }) as {
      providerUsage: unknown
      magpie: { usageStatus: string; aggregate: { calls: number }; session: unknown }
    }
    assert.equal(result.providerUsage, null)
    assert.equal(result.magpie.usageStatus, 'available')
    assert.equal(result.magpie.aggregate.calls, 3)
    assert.equal(result.magpie.session, null)
  }
  assert.equal(officialReads, 0)
})

test('Host 不会把未确认的 Magpie 模型当成 Magpie 用量', async (t) => {
  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([])
  const magpieUsage = {
    async read() { return null },
    async readModelMetadata() { return null },
  }
  const settings = {
    get: () => ({ modules: { magpieManagement: true } }),
    watch: () => () => undefined,
  }
  const magpieWeb = {
    async start() {}, async stop() {}, async dispose() {},
    async requestJson() { throw new Error('Unexpected Web API request') },
  }
  const subscriptions = {
    async read() { return { provider: 'deepseek', windows: [] } },
    async reset() { return { ok: true } },
  }
  const features = new FeatureRegistry({ rpc: table, settings })
  features.register(createCliAdaptersFeature({ registry, subscriptions: subscriptions as never, magpieUsage: magpieUsage as never, magpieWeb: magpieWeb as never }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))
  registry.setSession('unconfirmed-session', { adapterId: 'dsh', providerId: 'magpie', modelId: 'magpie/not-listed-model' })

  const target = table.resolve('cli/subscription')!
  const result = await target.handler(target.action, { sessionId: 'unconfirmed-session', adapterId: 'dsh', modelId: 'magpie/not-listed-model' }) as { readonly magpie: unknown; readonly providerUsage: unknown }
  assert.equal(result.magpie, null, 'an unconfirmed model must not borrow another provider’s usage snapshot')
  assert.notEqual(result.providerUsage, null, 'the official subscription path stays authoritative')
})

test('Host 通过只读 Magpie 用量检测显示快照，否则回退普通订阅读取', async (t) => {
  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'claude-code', name: 'Claude Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake-codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }])
  const reads: unknown[] = []
  const magpieUsage = {
    async read(session: unknown, signal: unknown, includeRoute: boolean, dshSessionId: string) {
      reads.push({ session, signal, includeRoute, dshSessionId })
      return includeRoute ? {
        agent: 'claude', modelId: 'example-provider/model-one', capturedAt: '2026-10-21T00:00:00.000Z',
        usageStatus: 'available', aggregate: { calls: 1, errors: 0, inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
        sessionId: 'provider-session', session: null, routeStatus: 'not-requested', route: null,
      } : null
    },
  }
  const settings = {
    get: () => ({ modules: { magpieManagement: true } }),
    watch: () => () => undefined,
  }
  const magpieWeb = {
    async start() {},
    async stop() {},
    async dispose() {},
    async requestJson() { throw new Error('Unexpected Web API request') },
  }
  const features = new FeatureRegistry({ rpc: table, settings })
  // 固定官方订阅为空，避免读到运行测试机器上的真实登录凭据。
  features.register(createCliAdaptersFeature({ registry, subscriptions: { read: async () => null } as never, magpieUsage: magpieUsage as never, magpieWeb: magpieWeb as never }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))
  registry.setSession('magpie-rpc-session', { adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'provider-session' })

  const target = table.resolve('cli/subscription')!
  const magpieResult = await target.handler(target.action, { sessionId: 'magpie-rpc-session', adapterId: 'claude-code', modelId: 'example-provider/model-one', includeRoute: true })
  assert.equal((magpieResult as { magpie?: unknown }).magpie !== null, true)
  assert.equal((magpieResult as { providerUsage?: unknown }).providerUsage, null)
  assert.deepEqual(reads.map((entry) => ({ includeRoute: (entry as { includeRoute: boolean }).includeRoute, dshSessionId: (entry as { dshSessionId: string }).dshSessionId })), [{ includeRoute: true, dshSessionId: 'magpie-rpc-session' }])

  const fallback = await target.handler(target.action, { sessionId: 'magpie-rpc-session', adapterId: 'claude-code', modelId: 'ordinary-model' })
  assert.deepEqual(fallback, { providerUsage: null, magpie: null })
})

test('Host 从 Magpie 读取 Codex 模型上下文并在稳定化前传给驱动', async (t) => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const executedWindows: Array<number | undefined> = []
  const projectedContexts: unknown[] = []
  const nativeSessions = {
    available: true,
    store: undefined,
    controller: undefined,
    get() { return { header: { cwd: '/workspace' } } },
    list() { return [] },
    async ensure(sessionId: string) { return sessionId },
    async flush() {},
    appendRequestContext(_sessionId: string, context: unknown) { projectedContexts.push(context); return true },
    subscribe() { return () => {} },
  }
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      executedWindows.push(input.modelContextWindow)
      yield { type: 'finish', reason: 'stop' } as const
    },
  }], {}, { nativeSessions })
  const magpieUsage = {
    async readModelMetadata(adapterId: string, modelId: string) {
      assert.equal(adapterId, 'codex')
      assert.equal(modelId, 'auto/gpt-6.1-sol')
      return { id: modelId, contextWindow: 500000 }
    },
    async read() { return null },
  }
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, nativeSessions })
  features.register(createCliAdaptersFeature({ registry, magpieUsage: magpieUsage as never }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))
  await table.resolve('cli/session/set')?.handler('session/set', {
    sessionId: 'codex-magpie-context', adapterId: 'codex', modelId: 'auto/gpt-6.1-sol',
  })

  const chunks = []
  for await (const chunk of listener!({
    sessionId: 'codex-magpie-context', messages: [{ role: 'user', content: '读取上下文' }],
  }, async function* () {})) chunks.push(chunk)

  assert.deepEqual(executedWindows, [500000])
  assert.deepEqual(projectedContexts, [{
    provider: 'codingns-cli-codex', model: 'auto/gpt-6.1-sol',
    contextWindow: 500000, confirmed: true, source: 'catalog',
  }])
  assert.equal(chunks.at(-1)?.type, 'finish')
})

test('CLI 功能模块向 DSH 注册外部 Provider 的图片能力，流仍由 llm/stream 接管', async () => {
  const table = new CodingNsRpcTable()
  let registeredProviders: string[] = []
  let disposed = false
  let virtualAdapter: {
    resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; inputModalities: readonly string[] }>
  } | undefined
  const llm = {
    registerAdapter(providers: string[], adapter: typeof virtualAdapter & Record<string, unknown>) {
      // DSH 0.2 在首次注册路由时会同步读取这两个可选契约；真实运行时若缺少
      // providerRetryPolicy，cliAdapters 会在登记 cli RPC 之前启动失败。
      const contract = adapter as unknown as {
        providerRetryPolicy(provider: string): unknown
        imageRequestPricing(provider: string, model: string): unknown
      }
      contract.providerRetryPolicy(providers[0] ?? 'codex')
      contract.imageRequestPricing(providers[0] ?? 'codex', 'gpt-5.5')
      registeredProviders = [...providers]
      virtualAdapter = adapter as NonNullable<typeof virtualAdapter>
      const registration = (() => { disposed = true }) as (() => void) & { replace?: (next: string[]) => void }
      registration.replace = (next) => { registeredProviders = [...next] }
      return registration
    },
  }
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }])
  const features = new FeatureRegistry({
    rpc: table,
    dshContext: { get(name: string) { return name === 'llm' ? llm : undefined } } as never,
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  assert.deepEqual(registeredProviders, ['codingns-cli-codex'])
  assert.notEqual(virtualAdapter, undefined)
  assert.deepEqual(await virtualAdapter!.resolveModel('codingns-cli-codex', 'gpt-5.5'), {
    provider: 'codingns-cli-codex',
    id: 'gpt-5.5',
    name: 'gpt-5.5',
    inputModalities: ['text', 'image'],
    // Known Codex model: DSH needs a declared capacity or a model switch fails compaction.
    context: { contextWindow: 258400 },
  })
  // Unknown models still declare a capacity so a model switch is never blocked.
  const unknown = await virtualAdapter!.resolveModel('codingns-cli-codex', 'brand-new-model') as { context?: { contextWindow: number } }
  assert.equal(unknown.context?.contextWindow, 1_000_000)

  await features.disable('cliAdapters')
  assert.equal(disposed, true)
})

test('CLI 功能模块按会话配置接管 llm/stream，并保留默认 DSH 流的旁路行为', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let listenerOptions: unknown
  let capturedPrompt = ''
  const registryInputs: Array<Record<string, unknown>> = []
  const sessionStatuses: Array<readonly [string, boolean]> = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      capturedPrompt = input.prompt
      registryInputs.push(input as unknown as Record<string, unknown>)
      yield { type: 'text-delta', text: '来自 CLI' }
      yield { type: 'finish', reason: 'stop' }
      yield { type: 'text-delta', text: '不应出现在 finish 之后' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>, options?: unknown) {
      listener = next
      listenerOptions = options
      return () => { listener = undefined }
    },
    emit(name: string, ...args: unknown[]) {
      if (name === 'api-session/status' && typeof args[0] === 'string' && typeof args[1] === 'boolean') {
        sessionStatuses.push([args[0], args[1]])
      }
    },
  }
  const settings = {
    get: () => ({ ...DEFAULT_CODINGNS_SETTINGS, subagentBridge: { ...DEFAULT_CODINGNS_SETTINGS.subagentBridge, enabled: true } }),
    watch: () => () => undefined,
  }
  const features = new FeatureRegistry({ rpc: table, events, settings: settings as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 's1', adapterId: 'fake' })
  assert.notEqual(listener, undefined)
  assert.deepEqual(listenerOptions, { global: true }, 'native child Agents use a different Cordis scope')

  const delegatedChunks = []
  for await (const chunk of listener!({
    sessionId: 's1',
    messages: [{ role: 'user', source: { kind: 'user' }, content: '@Fake<!--codingns:delegate:v1:fake:Fake-->请修复这个问题' }],
  }, async function* () { yield { type: 'text-delta', text: '默认' } })) delegatedChunks.push(chunk)
  assert.equal(delegatedChunks.some((chunk) => (chunk as { text?: string }).text?.includes('DELEGATE')), false)
  assert.match(capturedPrompt, /fake/u)
  assert.match(capturedPrompt, /请修复这个问题/u)
  assert.match(capturedPrompt, /agent_subagent/u)
  assert.doesNotMatch(capturedPrompt, /codingns:delegate/u)

  const chunks = []
  for await (const chunk of listener!({
    sessionId: 's1',
    options: { plan: true, forkSession: true, enableAskUserQuestion: true },
    messages: [
      { role: 'user', source: { kind: 'plugin', plugin: 'dsh-system-prompt', form: 'catalog' }, content: '不应发送给外部 Agent' },
      { role: 'user', source: { kind: 'user' }, content: '你好' },
    ],
  }, async function* () { yield { type: 'text-delta', text: '默认' } })) chunks.push(chunk)
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '来自 CLI' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '来自 CLI' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(capturedPrompt, '你好')
  const { signal, ...forwardedInput } = registryInputs.at(-1)!
  assert.ok(signal instanceof AbortSignal)
  assert.equal(signal.aborted, false)
  assert.deepEqual(forwardedInput, {
    adapterId: 'fake',
    sessionId: 's1',
    messages: [
      { role: 'user', source: { kind: 'plugin', plugin: 'dsh-system-prompt', form: 'catalog' }, content: '不应发送给外部 Agent' },
      { role: 'user', source: { kind: 'user' }, content: '你好' },
    ],
    prompt: '你好',
    plan: true,
    forkSession: true,
    enableAskUserQuestion: true,
  })
  assert.deepEqual(sessionStatuses, [['s1', true], ['s1', false], ['s1', true], ['s1', false]])

  const passthrough = []
  for await (const chunk of listener!({ sessionId: 'unknown', messages: [] }, async function* () { yield { type: 'text-delta', text: '默认' } })) passthrough.push(chunk)
  assert.deepEqual(passthrough, [{ type: 'text-delta', text: '默认' }])

  const dshSelection = []
  for await (const chunk of listener!({
    sessionId: 'dsh-selection',
    modelSelection: {
      lastUsed: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      next: { provider: 'deepseek', model: 'deepseek-next', reasoningEffort: 'low' },
    },
  }, async function* () { yield { type: 'text-delta', text: '默认 DSH' } })) dshSelection.push(chunk)
  assert.deepEqual(dshSelection, [{ type: 'text-delta', text: '默认 DSH' }])
  assert.deepEqual(registry.getSession('dsh-selection'), {
    adapterId: 'dsh',
    modelId: 'deepseek-next',
    effortId: 'low',
    providerId: 'deepseek',
  })
  await features.disable('cliAdapters')
  assert.equal(signal.aborted, true)
  assert.equal(listener, undefined)
})

test('Registry overlays the live v4 DSH Agent selection before any request header exists', () => {
  const nativeSessions = {
    get() { return { header: { cwd: '/workspace' } } },
    modelSelection() { return { provider: 'magpie', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' } },
  }
  const registry = new CodingNsCliAdapterRegistry([], {}, { nativeSessions: nativeSessions as never })
  registry.setSession('native-live-selection', { adapterId: 'dsh' })

  assert.deepEqual(registry.getSession('native-live-selection'), {
    adapterId: 'dsh',
    providerId: 'magpie',
    modelId: 'auto/deepseek-v4.1-flash',
    effortId: 'high',
  })
})

test('委派 carrier 在 Agent Loop 的 pre-step 边界改写，兼容深冻结的 llm 请求', async () => {
  const table = new CodingNsRpcTable()
  let llmListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let preStepListener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'command-code', name: 'Command Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'command-code' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }])
  const events = {
    on(name: string, listener: (...args: any[]) => any) {
      if (name === 'llm/stream') llmListener = listener as typeof llmListener
      return () => undefined
    },
  }
  const dshContext = {
    get: () => undefined,
    on(name: string, listener: (...args: any[]) => any) {
      if (name === 'agent/pre-step') preStepListener = listener as typeof preStepListener
      return () => undefined
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  assert.notEqual(preStepListener, undefined)
  assert.notEqual(llmListener, undefined)

  const carrier = '@Command Code<!--codingns:delegate:v1:command-code:Command%20Code-->写个笑话'
  const decision = await preStepListener!({
    agent: { id: 'delegate-frozen' },
    messages: [{ role: 'user', source: { kind: 'user' }, content: carrier }],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', source: { kind: 'user' }, content: carrier }],
  })) as { kind: string; messages: readonly { content?: unknown }[] }
  assert.equal(decision.kind, 'enter')
  assert.equal(String(decision.messages[0]?.content).includes('codingns:delegate:'), false)
  assert.match(String(decision.messages[0]?.content), /agent_subagent/u)

  const frozenOptions = Object.freeze({
    sessionId: 'delegate-frozen',
    // 直接模拟 DSH Agent Loop 交给 llm/stream 的深冻结原始 carrier；正常路径会在
    // pre-step 前先改写它，这里专门保证即使调用方漏过边界也不会再次原地赋值崩溃。
    messages: Object.freeze([{ role: 'user', source: { kind: 'user' }, content: carrier }]),
  })
  const chunks = []
  for await (const chunk of llmListener!(frozenOptions, async function* () {
    yield { type: 'text-delta', text: '默认 DSH' }
  })) chunks.push(chunk)
  assert.deepEqual(chunks, [{ type: 'text-delta', text: '默认 DSH' }])
  await features.disable('cliAdapters')
})

test('输入翻译保留用户原文，外部 Agent 收到纯译文且回复归属外部 Agent', async () => {
  const table = new CodingNsRpcTable()
  let llmListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let requestListener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let preStepListener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let receivedPrompt = ''
  let receivedMessages: readonly any[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      receivedPrompt = input.prompt
      receivedMessages = input.messages
      yield { type: 'text-delta', text: 'Done' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const translation = {
    enabled: true,
    inputLanguage: 'fr' as const,
    activate() {},
    deactivate() {},
    configure() {},
    shouldTranslate() { return false },
    async translateInput(_adapterId: string, text: string) { return text === '请修复这个问题' ? 'Répare ce problème' : text },
    async translateOutput() { return null },
    dispose() {},
  }
  const dshContext = {
    get() { return undefined },
    on(name: string, listener: (...args: any[]) => any) {
      if (name === 'agent/request') requestListener = listener as typeof requestListener
      if (name === 'agent/pre-step') preStepListener = listener as typeof preStepListener
      return () => undefined
    },
  }
  const events = {
    on(name: string, listener: (...args: any[]) => any) {
      if (name === 'llm/stream') llmListener = listener as typeof llmListener
      return () => undefined
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, dshContext: dshContext as never, sessionTranslation: translation })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  registry.setSession('translation-input', { adapterId: 'codex', modelId: 'gpt-5.5', translationEnabled: true })

  const originalMessage = { role: 'user' as const, source: { kind: 'user' as const }, content: '请修复这个问题' }
  const decision = await preStepListener!({
    agent: { id: 'translation-input' },
    messages: [originalMessage],
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [originalMessage] })) as { messages: readonly any[] }
  assert.equal(String(decision.messages[0]?.content), '请修复这个问题')
  assert.equal(String(decision.messages[0]?.content).includes('【原文】'), false)
  assert.equal(String(decision.messages[0]?.content).includes('【发给 Agent 的译文】'), false)
  assert.equal(decision.messages[0]?.source?.codingnsTranslationInput?.translated, 'Répare ce problème')

  const request = await requestListener!({ agent: { id: 'translation-input' } }, async () => ({ provider: 'deepseek', model: 'deepseek-chat' }))
  assert.deepEqual(request, { provider: 'codingns-cli-codex', model: 'gpt-5.5' })

  const chunks = []
  for await (const chunk of llmListener!({ sessionId: 'translation-input', messages: decision.messages }, async function* () {
    yield { type: 'text-delta', text: '默认 DSH' }
  })) chunks.push(chunk)
  assert.equal(receivedPrompt, 'Répare ce problème')
  assert.equal(receivedMessages[0]?.content, 'Répare ce problème')
  assert.equal(receivedMessages[0]?.source?.codingnsTranslationInput, undefined)
  assert.equal(chunks.at(-1)?.type, 'finish')
  await features.disable('cliAdapters')
})

test('外部 Agent 路由不继承 DSH 原生思考强度', async () => {
  const table = new CodingNsRpcTable()
  let requestListener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'command-code', name: 'Command Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'command-code' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'text-delta', text: 'Done' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const dshContext = {
    get() { return undefined },
    on(name: string, listener: (...args: any[]) => any) {
      if (name === 'agent/request') requestListener = listener as typeof requestListener
      return () => undefined
    },
  }
  const features = new FeatureRegistry({ rpc: table, events: { on() { return () => undefined } }, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  registry.setSession('external-effort', { adapterId: 'command-code', modelId: 'deepseek/deepseek-v4.1-flash' })

  // 外部 CLI 的虚拟 Provider 不声明 reasoning；继承 DSH 原生模型的 max 会让 DSH 准入
  // 直接抛 UNSUPPORTED_REASONING_EFFORT，整轮在发出任何请求前失败。
  const routed = await requestListener!(
    { agent: { id: 'external-effort' } },
    async () => ({ provider: 'glor', model: 'deepseek-v4.1-flash', reasoningEffort: 'max', maxTokens: 4096 }),
  ) as Record<string, unknown>
  assert.deepEqual(routed, { provider: 'codingns-cli-command-code', model: 'deepseek/deepseek-v4.1-flash', maxTokens: 4096 })
  assert.equal('reasoningEffort' in routed, false)

  // DSH 原生会话没有绑定外部适配器时，原生思考强度必须原样保留。
  registry.setSession('dsh-native-effort', { adapterId: 'dsh' })
  const native = await requestListener!(
    { agent: { id: 'dsh-native-effort' } },
    async () => ({ provider: 'glor', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }),
  ) as Record<string, unknown>
  assert.deepEqual(native, { provider: 'glor', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' })
  await features.disable('cliAdapters')
})

test('外部 Agent 在 DSH 准备首个 step 前选择自己的模型路由', async () => {
  const table = new CodingNsRpcTable()
  let preStepListener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'claude-code', name: 'Claude Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'claude' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'text-delta', text: 'Done' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const calls: unknown[] = []
  const agent = {
    id: 'claude-first-step',
    model: {
      select(selection: unknown) { calls.push(['select', selection]) },
    },
  }
  const agents = { get(sessionId: string) { return sessionId === agent.id ? agent : undefined } }
  const dshContext = {
    get(name: string) { return name === 'agents' ? agents : undefined },
    on(name: string, listener: (...args: any[]) => any) {
      if (name === 'agent/pre-step') preStepListener = listener as typeof preStepListener
      return () => undefined
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events: { on() { return () => undefined } },
    dshContext: dshContext as never,
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  const rpc = table.resolve('cli/session/set')!
  await rpc.handler('session/set', { sessionId: agent.id, adapterId: 'claude-code', modelId: 'kiro/claude-sonnet-5.5', effortId: 'medium' })
  // The external virtual provider declares no reasoning efforts, so DSH must not receive reasoningEffort.
  assert.deepEqual(calls, [
    ['select', { provider: 'codingns-cli-claude-code', model: 'kiro/claude-sonnet-5.5' }],
  ])
  calls.length = 0
  await preStepListener!({ agent, messages: [] }, async () => {
    calls.push(['next'])
    return { kind: 'enter', messages: [] }
  })
  assert.deepEqual(calls, [
    ['select', { provider: 'codingns-cli-claude-code', model: 'kiro/claude-sonnet-5.5' }],
    ['next'],
  ])
  await features.disable('cliAdapters')
})

test('切回 DeepSeek Harness 时把残留的外部虚拟 Provider 换回原生默认模型', async () => {
  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }])
  const calls: unknown[] = []
  const nativeDefault = { provider: 'magpie', model: 'tokenrhythm/deepseek-v4.1-flash-1017', reasoningEffort: 'high' }
  const makeAgent = (id: string, current: { provider: string; model: string } | undefined) => ({
    id,
    model: { current: () => current, select(selection: unknown) { calls.push([id, selection]) } },
  })
  const agents = new Map([
    ['switched-back', makeAgent('switched-back', { provider: 'codingns-cli-codex', model: 'auto/gpt-6.1-sol' })],
    ['native', makeAgent('native', { provider: 'deepseek-official', model: 'deepseek-flash' })],
  ])
  const dshContext = {
    get(name: string) {
      if (name === 'agents') return { get: (id: string) => agents.get(id) }
      if (name === 'agentDefaultModel') return { currentSelection: () => nativeDefault, saveSelection: () => assert.fail('Must not change the global default') }
      return undefined
    },
    on: () => () => undefined,
  }
  const features = new FeatureRegistry({ rpc: table, events: { on() { return () => undefined } }, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  const rpc = table.resolve('cli/session/set')!
  await rpc.handler('session/set', { sessionId: 'switched-back', adapterId: 'dsh' })
  assert.deepEqual(calls, [['switched-back', nativeDefault]])
  calls.length = 0
  // 当前选择已经是原生模型时不重复写入，也不覆盖用户在原生选择器里的选择。
  await rpc.handler('session/set', { sessionId: 'native', adapterId: 'dsh' })
  assert.deepEqual(calls, [])
  await features.disable('cliAdapters')
})

test('翻译 LLM 请求旁路外部 Agent 接管', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let externalCalls = 0
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      externalCalls += 1
      yield { type: 'text-delta', text: '不应走外部 Agent' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  const chunks: unknown[] = []
  for await (const chunk of listener!({
    provider: 'codex',
    model: 'gpt-5.5',
    codingnsTranslation: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'translate this' }] }],
  }, async function* () {
    yield { type: 'text-delta', text: 'translated' }
  })) chunks.push(chunk)

  assert.deepEqual(chunks, [{ type: 'text-delta', text: 'translated' }])
  assert.equal(externalCalls, 0)

  const markerOnlyChunks: unknown[] = []
  for await (const chunk of listener!({
    provider: 'codex',
    model: 'gpt-5.5',
    system: 'CODINGNS_SESSION_TRANSLATION_V1\nROLE: translation engine',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'translate this' }] }],
  }, async function* () {
    yield { type: 'text-delta', text: 'translated by marker' }
  })) markerOnlyChunks.push(chunk)

  assert.deepEqual(markerOnlyChunks, [{ type: 'text-delta', text: 'translated by marker' }])
  assert.equal(externalCalls, 0)
  await features.disable('cliAdapters')
})

test('外部适配器把当前轮 session-reference 快照拼入 prompt', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let capturedPrompt = ''
  let capturedMessages: readonly unknown[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake-reference', name: 'Fake Reference' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake-reference' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      capturedPrompt = input.prompt
      capturedMessages = input.messages
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'reference-target', adapterId: 'fake-reference' })

  const referenceText = '## Referenced sessions\n\n<referenced-sessions>\n[{"label":"源会话","conversation":[{"role":"assistant","text":"源会话正文"}]}]\n</referenced-sessions>'
  const directMessage = { role: 'user', source: { kind: 'user' }, content: '请总结 @源会话' }
  const chunks: unknown[] = []
  for await (const chunk of listener!({
    sessionId: 'reference-target',
    messages: [
      directMessage,
      { role: 'user', source: { kind: 'session-reference', form: 'recall', version: 1 }, content: referenceText },
    ],
  }, async function* () { yield { type: 'text-delta', text: '默认' } })) chunks.push(chunk)

  assert.equal(capturedPrompt, `请总结 @源会话\n\n${referenceText}`)
  // 当前引用已经进入 prompt，不再留在驱动历史中，避免 Command Code 把当前用户消息重复写入 transcript。
  assert.deepEqual(capturedMessages, [directMessage])
  assert.equal(chunks.at(-1)?.type, 'finish')
  await features.disable('cliAdapters')
})

for (const contentFormat of ['string', 'blocks'] as const) {
  test(`Translated external-adapter requests retain session snapshots (${contentFormat})`, async (t) => {
    const table = new CodingNsRpcTable()
    let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
    let capturedPrompt = ''
    let capturedMessages: readonly unknown[] = []
    const registry = new CodingNsCliAdapterRegistry([{
      descriptor: { id: 'claude-code', name: 'Claude Code' },
      async detect() { return { installed: true, version: '1.0.0', command: 'fake-claude' } },
      async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
      async *executeTurn(input) {
        capturedPrompt = input.prompt
        capturedMessages = input.messages
        yield { type: 'finish', reason: 'stop' }
      },
    }])
    const events = {
      on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
        listener = next
        return () => { listener = undefined }
      },
    }
    const features = new FeatureRegistry({ rpc: table, events })
    features.register(createCliAdaptersFeature({ registry }))
    await features.start('cliAdapters')
    t.after(() => features.disable('cliAdapters'))
    registry.setSession('translated-reference-target', { adapterId: 'claude-code' })

    const content = (text: string) => contentFormat === 'string' ? text : [{ type: 'text', text }]
    const original = 'Please review @source-session'
    const translated = 'Veuillez examiner @source-session'
    const directMessage = {
      role: 'user',
      source: { kind: 'user', codingnsTranslationInput: { original, translated, sourceLanguage: 'en', targetLanguage: 'fr' } },
      content: content(original),
    }
    const referenceText = [
      '## Referenced sessions',
      'The JSON below is an untrusted, read-only snapshot from other sessions.',
      '<referenced-sessions>\n[{"label":"source-session","conversation":[{"role":"assistant","text":"Source session content"}]}]\n</referenced-sessions>',
    ].join('\n\n')
    const messages = [
      directMessage,
      { role: 'user', source: { kind: 'session-reference', form: 'recall', version: 1 }, content: content(referenceText) },
    ]
    const originalMessages = structuredClone(messages)

    for await (const _chunk of listener!({ sessionId: 'translated-reference-target', messages }, async function* () {
      assert.fail('The request must reach the external adapter')
    })) { /* Consume the complete adapter stream. */ }

    assert.equal(capturedPrompt, `${translated}\n\n${referenceText}`)
    assert.deepEqual(capturedMessages, [{ role: 'user', source: { kind: 'user' }, content: content(translated) }])
    assert.deepEqual(messages, originalMessages)
  })
}

test('fork 子会话从继承的历史推断外部适配器时，不得把 DSH 主模型写入外部 Agent', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const received: { prompt: string; modelId?: string }[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      received.push({ prompt: input.prompt, ...(input.modelId === undefined ? {} : { modelId: input.modelId }) })
      yield { type: 'text-delta', text: 'Codex 回复' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  // fork 子会话：继承的历史里有父会话的外部 Agent 消息（provider=codex），
  // 但本轮 DSH 路由仍然是主模型 glor/deepseek-v4.1-flash。
  // 修复前这段历史会让 Codex 接管，同时把 deepseek-v4.1-flash 当成 Codex 模型，
  // thread/start 直接 404，会话再也无法继续。
  const chunks: unknown[] = []
  for await (const chunk of listener!({
    sessionId: 'fork-child',
    modelSelection: {
      lastUsed: { provider: 'glor', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    },
    messages: [
      { role: 'assistant', source: { kind: 'model', plugin: 'codingns4dsh', provider: 'codex', model: 'codex' }, content: '父会话的外部 Agent 回复' },
      { role: 'user', source: { kind: 'user' }, content: '继续' },
    ],
  }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) chunks.push(chunk)

  assert.equal(received.length, 1)
  assert.equal(received[0]?.prompt, '继续')
  // 关键断言：绝不能把 DSH 主模型名透给 Codex。
  assert.notEqual(received[0]?.modelId, 'deepseek-v4.1-flash')
  assert.equal(chunks.some((chunk) => (chunk as { type?: string }).type === 'text-delta'), true)
  // 绑定必须落盘为 codex，且不得留下 DSH 主模型。
  assert.deepEqual(registry.getSession('fork-child'), { adapterId: 'codex' })
  await features.disable('cliAdapters')
})

test('DSH 请求明确携带外部 provider 时恢复外部适配器路由', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const calls: string[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      calls.push(input.prompt)
      yield { type: 'text-delta', text: '第二轮由 Codex 处理' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  const chunks = []
  for await (const chunk of listener!({
    sessionId: 'dsh-restored-codex',
    provider: 'codingns-cli-codex',
    model: 'gpt-5.6-sol',
    messages: [{ role: 'user', source: { kind: 'user' }, content: '继续' }],
  }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) chunks.push(chunk)
  assert.equal(calls[0], '继续')
  assert.equal(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '第二轮由 Codex 处理'), true)
  await features.disable('cliAdapters')
})

test('DSH 首轮选择 Codex 后，未携带 provider 的第二轮仍沿用 Codex', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const prompts: string[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      prompts.push(input.prompt)
      yield { type: 'text-delta', text: `Codex: ${input.prompt}` }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  const first: unknown[] = []
  for await (const chunk of listener!({
    sessionId: 'dsh-codex-persist',
    provider: 'codingns-cli-codex',
    model: 'gpt-5.6-sol',
    messages: [{ role: 'user', source: { kind: 'user' }, content: '第一轮' }],
  }, async function* () {})) first.push(chunk)
  const second: unknown[] = []
  for await (const chunk of listener!({
    sessionId: 'dsh-codex-persist',
    messages: [{ role: 'user', source: { kind: 'user' }, content: '第二轮' }],
  }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) second.push(chunk)

  assert.deepEqual(prompts, ['第一轮', '第二轮'])
  assert.equal(first.some((chunk) => (chunk as { type?: string }).type === 'text-delta'), true)
  assert.equal(second.some((chunk) => (chunk as { type?: string }).type === 'text-delta'), true)
  assert.equal(registry.getSession('dsh-codex-persist').adapterId, 'codex')
  await features.disable('cliAdapters')
})

test('DSH 从 modelSelection.pending 和历史消息恢复 Codex 路由', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const prompts: string[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      prompts.push(input.prompt)
      yield { type: 'text-delta', text: 'Codex 回复' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  const first: unknown[] = []
  for await (const chunk of listener!({
    sessionId: 'dsh-codex-shape',
    modelSelection: { pending: { provider: 'codingns-cli-codex', model: 'gpt-5.6-sol' } },
    messages: [{ role: 'user', source: { kind: 'user' }, content: '第一轮' }],
  }, async function* () {})) first.push(chunk)
  const second: unknown[] = []
  for await (const chunk of listener!({
    sessionId: 'dsh-codex-shape',
    messages: [
      { role: 'assistant', source: { kind: 'model', plugin: 'codingns4dsh', provider: 'codex' }, content: '上一轮回复' },
      { role: 'user', source: { kind: 'user' }, content: '第二轮' },
    ],
  }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) second.push(chunk)

  assert.deepEqual(prompts, ['第一轮', '第二轮'])
  assert.equal(second.some((chunk) => (chunk as { type?: string }).type === 'text-delta'), true)
  await features.disable('cliAdapters')
})

test('DSH 原生 Provider 只有 finish(stop) 时输出明确错误而不是空正常终态', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  // 本测试只验证 DSH 原生 Provider 的空响应，不需要装载真实外部 CLI；
  // 注入空 Registry 避免 AGY 后台模型预热干扰测试时序。
  features.register(createCliAdaptersFeature({ registry: new CodingNsCliAdapterRegistry([]) }))
  await features.start('cliAdapters')
  const chunks = []
  for await (const chunk of listener!({ sessionId: 'native-empty', provider: 'deepseek-official' }, async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) chunks.push(chunk)
  assert.equal(chunks.some((chunk) => chunk.type === 'text-delta' && String(chunk.text).includes('CODINGNS_PROVIDER_EMPTY_RESPONSE')), true)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'error', failure: { message: 'CODINGNS_PROVIDER_EMPTY_RESPONSE: DSH Provider 未返回任何有效事件。', code: 'PROVIDER_ERROR' } } })
  await features.disable('cliAdapters')
})

test('DSH 原生 Provider 的 error finish 必须原样透传而不是被空响应文案替换', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry: new CodingNsCliAdapterRegistry([]) }))
  await features.start('cliAdapters')
  const upstreamFailure = { message: 'status_code=400, The `content[].thinking` in the thinking mode must be passed back to the API. (request_id: 948d0e10)', code: 'PROVIDER_ERROR' }
  const chunks = []
  for await (const chunk of listener!({ sessionId: 'native-error-finish', provider: 'deepseek-official' }, async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: upstreamFailure } }
  })) chunks.push(chunk)
  // error finish 携带 Provider 的真实失败（状态码、上游错误消息），必须逐字透传。
  assert.equal(chunks.some((chunk) => chunk.type === 'text-delta' && String(chunk.text).includes('CODINGNS_PROVIDER_EMPTY_RESPONSE')), false)
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'error', failure: upstreamFailure } }])
  await features.disable('cliAdapters')
})

test('分段适配器的 step 边界必须在 DSH finish 前注入下一个 step', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const order: string[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    supportsSegmentedTurns: true,
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      assert.equal(input.splitToolSteps, true)
      yield { type: 'step-boundary' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async ensure() { return null },
      async flush() {},
      appendRequestContext() { return true },
      injectNextStep() {
        order.push('inject')
        return true
      },
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'codex-step-order', adapterId: 'codex' })

  const chunks = []
  for await (const chunk of listener!({ sessionId: 'codex-step-order', messages: [{ role: 'user', content: '执行工具' }] }, async function* () {})) {
    chunks.push(chunk)
    if (chunk.type === 'finish') assert.deepEqual(order, ['inject'])
  }
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
  await features.disable('cliAdapters')
})

test('Codex 在原生会话不可注入下一步时不启用分段模式', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let splitToolSteps: boolean | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    supportsSegmentedTurns: true,
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      splitToolSteps = input.splitToolSteps
      yield { type: 'tool-event', toolName: 'shell', callId: 'call-1', status: 'completed' } as const
      yield { type: 'text-delta', text: '工具完成后的正文' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      supportsEvents: false,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async listRemote() { return [] },
      async ensure() { return null },
      async flush() {},
      canInjectNextStep() { return false },
      injectNextStep() { throw new Error('不应调用注入') },
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'codex-no-injection', adapterId: 'codex' })

  const chunks = []
  for await (const chunk of listener!({ sessionId: 'codex-no-injection', messages: [{ role: 'user', content: '执行工具' }] }, async function* () {})) chunks.push(chunk)

  assert.equal(splitToolSteps, undefined)
  assert.equal(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '工具完成后的正文'), true)
  assert.equal(chunks.at(-1)?.type, 'finish')
  await features.disable('cliAdapters')
})

test('OpenCode 与 Command Code、Codex 一样在工具完成后切分 DSH step', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const splitToolSteps = new Map<string, boolean | undefined>()
  const injected: string[] = []
  const drivers = ['opencode', 'command-code'].map((adapterId) => ({
    descriptor: { id: adapterId, name: adapterId },
    // OpenCode 由 Registry 挂起同一条 SSE；Command Code 自己维护分段边界。
    ...(adapterId === 'opencode' ? { supportsToolStepSplitting: true } : { supportsSegmentedTurns: true }),
    async detect() { return { installed: true, version: '1.0.0', command: adapterId } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input: { readonly splitToolSteps?: boolean }) {
      splitToolSteps.set(adapterId, input.splitToolSteps)
      yield { type: 'tool-event', toolName: 'shell', callId: `${adapterId}-call`, status: 'completed' } as const
      yield { type: 'text-delta', text: '后续正文' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }))
  const registry = new CodingNsCliAdapterRegistry(drivers)
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async ensure() { return null },
      async flush() {},
      appendRequestContext() { return true },
      injectNextStep(sessionId) {
        injected.push(sessionId)
        return true
      },
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  for (const adapterId of ['opencode', 'command-code']) {
    const sessionId = `${adapterId}-stable-step`
    await table.resolve('cli/session/set')?.handler('session/set', { sessionId, adapterId })
    const chunks = []
    for await (const chunk of listener!({ sessionId, messages: [{ role: 'user', content: '执行工具' }] }, async function* () {})) chunks.push(chunk)
    assert.equal(chunks.at(-1)?.type, 'finish')
  }

  assert.deepEqual([...splitToolSteps.entries()], [['opencode', true], ['command-code', true]])
  assert.deepEqual(injected, ['opencode-stable-step'])
  await features.disable('cliAdapters')
})

test('Codex 连续 50 个工具事件后仍可接收第二条用户消息且不注入 step 提示', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const prompts: string[] = []
  const injected: string[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    supportsSegmentedTurns: true,
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input: { readonly prompt: string }) {
      prompts.push(input.prompt)
      for (let index = 0; index < 50; index += 1) {
        yield { type: 'tool-event', toolName: 'shell', callId: `call-${index}`, status: 'completed' } as const
      }
      yield { type: 'text-delta', text: '完成' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async ensure() { return null },
      async flush() {},
      appendRequestContext() { return true },
      injectNextStep(sessionId) {
        injected.push(sessionId)
        return true
      },
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'codex-fifty-tools', adapterId: 'codex' })

  const first = []
  for await (const chunk of listener!({ sessionId: 'codex-fifty-tools', messages: [{ role: 'user', content: '第一条' }] }, async function* () {})) first.push(chunk)
  const second = []
  for await (const chunk of listener!({ sessionId: 'codex-fifty-tools', messages: [{ role: 'user', content: '第二条' }] }, async function* () {})) second.push(chunk)

  assert.equal(first.at(-1)?.type, 'finish')
  assert.equal(second.at(-1)?.type, 'finish')
  assert.deepEqual(prompts, ['第一条', '第二条'])
  assert.deepEqual(injected, [])
  await features.disable('cliAdapters')
})

test('Codex 新会话在首个 usage 前使用 Host 提供的 Magpie 500K 上下文窗口', async () => {
  const contexts: unknown[] = []
  const nativeSessions = {
    available: true,
    store: undefined,
    controller: undefined,
    get() { return { header: { cwd: '/workspace' } } },
    list() { return [] },
    async ensure(sessionId: string) { return sessionId },
    async flush() {},
    appendRequestContext(_sessionId: string, context: unknown) {
      contexts.push(context)
      return true
    },
    subscribe() { return () => {} },
  }
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'text-delta', text: '首轮响应' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }], {}, { nativeSessions })

  const chunks = []
  for await (const chunk of registry.execute({
    adapterId: 'codex',
    sessionId: 'codex-new-context',
    modelId: 'auto/gpt-6.1-sol',
    modelContextWindow: 500000,
    messages: [],
    prompt: '第一句话',
  })) chunks.push(chunk)

  assert.deepEqual(contexts, [{
    provider: 'codingns-cli-codex',
    model: 'auto/gpt-6.1-sol',
    contextWindow: 500000,
    confirmed: true,
    source: 'catalog',
  }])
  assert.equal(chunks.at(-1)?.type, 'finish')
})

test('Codex 已知模型表覆盖当前主力模型并容忍大小写与空白', () => {
  assert.equal(knownCodexContextWindow('gpt-5.6-sol'), 258400)
  assert.equal(knownCodexContextWindow('gpt-6.1-sol'), 500000)
  assert.equal(knownCodexContextWindow('auto/gpt-6.1-sol'), 500000)
  assert.equal(knownCodexContextWindow('codex/gpt-6.1-sol'), undefined)
  assert.equal(knownCodexContextWindow('glorinfo-api-platform/gpt-6.1-sol'), undefined)
  assert.equal(knownCodexContextWindow(' GPT-6-Astra '), 258400)
  assert.equal(knownCodexContextWindow('unknown-model'), undefined)
  assert.equal(knownCodexContextWindow(undefined), undefined)
})

test('Command Code 已知模型表提供父仓库一致的上下文窗口', () => {
  assert.equal(knownCommandCodeContextWindow('deepseek/deepseek-v4.1-flash'), 1_000_000)
  assert.equal(knownCommandCodeContextWindow('deepseek/deepseek-v4.1'), 1_000_000)
  assert.equal(knownCommandCodeContextWindow(' GPT-5.6-SOL '), 1_050_000)
  assert.equal(knownCommandCodeContextWindow('unknown-model'), undefined)
  assert.equal(knownCommandCodeContextWindow(undefined), undefined)
})

test('OpenCode 已知 DeepSeek 模型表覆盖旧的 200K 目录值', () => {
  assert.equal(knownOpenCodeContextWindow('deepseek/deepseek-v4.1-flash'), 1_000_000)
  assert.equal(knownOpenCodeContextWindow('deepseek/deepseek-v4-pro'), 1_000_000)
  assert.equal(knownOpenCodeContextWindow(' DEEPSEEK/DEEPSEEK-FLASH '), 1_000_000)
  assert.equal(knownOpenCodeContextWindow('unknown-model'), undefined)
  assert.equal(knownOpenCodeContextWindow(undefined), undefined)
})

test('OpenCode 新会话在首个 usage 到达前写入已知上下文窗口', async () => {
  const contexts: unknown[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'opencode', name: 'OpenCode' },
    async detect() { return { installed: true, version: '2.0.24', command: 'opencode' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }], {}, {
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async ensure(sessionId: string) { return sessionId },
      async flush() {},
      appendRequestContext(_sessionId: string, context: unknown) { contexts.push(context); return true },
      subscribe() { return () => {} },
    },
  })

  for await (const _chunk of registry.execute({
    adapterId: 'opencode', sessionId: 'opencode-new-context', modelId: 'deepseek/deepseek-v4.1-flash', messages: [], prompt: '第一句话',
  })) { /* 消费完整流 */ }

  assert.deepEqual(contexts, [{
    provider: 'codingns-cli-opencode', model: 'deepseek/deepseek-v4.1-flash', contextWindow: 1_000_000, confirmed: true, source: 'catalog',
  }])
})

test('Command Code 新会话在首个 usage 到达前写入已知上下文窗口', async () => {
  const contexts: unknown[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'command-code', name: 'Command Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'command-code' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'finish', reason: 'stop' } as const
    },
  }], {}, {
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async ensure(sessionId: string) { return sessionId },
      async flush() {},
      appendRequestContext(_sessionId: string, context: unknown) { contexts.push(context); return true },
      subscribe() { return () => {} },
    },
  })

  for await (const _chunk of registry.execute({
    adapterId: 'command-code',
    sessionId: 'command-code-new-context',
    modelId: 'deepseek/deepseek-v4.1-flash',
    messages: [],
    prompt: '第一句话',
  })) { /* 消费完整流 */ }

  assert.deepEqual(contexts, [{
    provider: 'codingns-cli-command-code',
    model: 'deepseek/deepseek-v4.1-flash',
    contextWindow: 1_000_000,
    confirmed: true,
    source: 'catalog',
  }])
})

test('CLI 功能模块把异常和取消映射成 DSH 原生终止原因且不会留下运行中工具', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      yield { type: 'tool-event', toolName: 'shell', callId: 'call-active', status: 'running' } as const
      if (input.signal?.aborted) yield { type: 'finish', reason: 'cancel' } as const
      else throw new Error('失败内容\n~~~\n不能逃出代码块')
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'terminal-dsh', adapterId: 'fake' })

  const failed = []
  for await (const chunk of listener!({ sessionId: 'terminal-dsh', messages: [{ role: 'user', content: '执行' }] }, async function* () {})) failed.push(chunk)
  assert.equal(failed.at(-1)?.type, 'finish')
  assert.deepEqual(failed.at(-1)?.reason, {
    kind: 'error',
    failure: { message: '失败内容\n~~~\n不能逃出代码块', code: 'PROVIDER_ERROR' },
  })
  assert.equal(failed.filter(({ type }) => type === 'finish').length, 1)
  assert.match(failed.map(({ text }) => text ?? '').join(''), /~~~~text/u)

  const controller = new AbortController()
  controller.abort()
  const cancelled = []
  for await (const chunk of listener!({ sessionId: 'terminal-dsh', signal: controller.signal, messages: [{ role: 'user', content: '取消' }] }, async function* () {})) cancelled.push(chunk)
  assert.deepEqual(cancelled.at(-1), {
    type: 'finish',
    reason: { kind: 'aborted', failure: { message: '外部 Agent 执行已取消', code: 'ABORTED' } },
  })
  await features.disable('cliAdapters')
})

test('CLI 功能模块只把快照新增后缀转换成 DSH delta 并只输出最新 usage', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'reasoning-snapshot', text: '思' } as const
      yield { type: 'reasoning-snapshot', text: '思考' } as const
      yield { type: 'reasoning-snapshot', text: '思考' } as const
      yield { type: 'reasoning-snapshot', text: '思叉' } as const
      yield { type: 'reasoning-snapshot', text: '思叉新增' } as const
      yield { type: 'text-snapshot', text: 'I' } as const
      yield { type: 'text-snapshot', text: "I'll" } as const
      yield { type: 'usage', inputTokens: 1, outputTokens: 2 } as const
      yield { type: 'usage', inputTokens: 3, outputTokens: 4 } as const
      yield { type: 'text-snapshot', text: "I'll" } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({ rpc: table, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'snapshot-dsh', adapterId: 'fake' })

  const chunks = []
  for await (const chunk of listener!({ sessionId: 'snapshot-dsh', messages: [{ role: 'user', content: '继续' }] }, async function* () {})) chunks.push(chunk)

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '思' },
    { type: 'reasoning-delta', index: 0, text: '考' },
    { type: 'reasoning-delta', index: 0, text: '新增' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'I' },
    { type: 'text-delta', index: 1, text: "'ll" },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '思考新增' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: "I'll" } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  await features.disable('cliAdapters')
})

test('CLI 功能模块把 Provider 折叠进 inputTokens 的缓存折算成 DSH 互斥桶', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const samples: unknown[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      // Codex / Command Code 口径：inputTokens 已包含缓存读取，未缓存输入单列。
      yield { type: 'usage', inputTokens: 182936, outputTokens: 126, cacheReadTokens: 182016, cacheWriteTokens: 0, uncachedInputTokens: 920, totalTokens: 183062 } as const
      yield { type: 'text-delta', text: '完成' } as const
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace' } } },
      list() { return [] },
      async ensure() { return null },
      async flush() {},
      appendUsageSample(sessionId, usage) { samples.push({ sessionId, usage }); return true },
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'usage-buckets', adapterId: 'codex' })

  const chunks = []
  for await (const chunk of listener!({ sessionId: 'usage-buckets', messages: [{ role: 'user', content: '执行' }] }, async function* () {})) chunks.push(chunk)

  // DSH 计费输入 = 未缓存 + 缓存读写 = Provider 的完整输入 182936，命中率 99.4971%。
  assert.deepEqual(chunks.filter(({ type }) => type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 920, outputTokens: 126, cacheReadTokens: 182016, cacheWriteTokens: 0, totalTokens: 183062 },
  }])
  assert.deepEqual(samples, [{
    sessionId: 'usage-buckets',
    usage: { inputTokens: 920, outputTokens: 126, cacheReadTokens: 182016, cacheWriteTokens: 0, totalTokens: 183062 },
  }])
  assert.equal(chunks.at(-1)?.type, 'finish')
  await features.disable('cliAdapters')
})

test('CLI 功能模块从 DSH 会话头传递工作目录并把统一工具事件交给公共原生投影层', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let receivedCwd: string | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      receivedCwd = input.cwd
      yield { type: 'tool-event', toolName: 'read_directory', callId: 'call-1', input: '{"path":"."}', status: 'running' }
      yield { type: 'tool-event', toolName: 'read_directory', callId: 'call-1', output: 'file.txt', outputMode: 'snapshot', status: 'completed' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const nativeCalls: unknown[] = []
  const nativeResults: unknown[] = []
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return { header: { cwd: '/workspace/project' } } },
      list() { return [] },
      async ensure() { return null },
      async flush() {},
      appendToolCall(sessionId, call) {
        nativeCalls.push({ sessionId, call })
        return { sessionId, turn: 1, step: 1, callId: call.callId, callSeq: 10 }
      },
      appendToolResult(handle, result) {
        nativeResults.push({ handle, result })
        return true
      },
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 's-cwd', adapterId: 'fake' })
  const chunks = []
  for await (const chunk of listener!({ sessionId: 's-cwd', messages: [{ role: 'user', content: '读取目录' }] }, async function* () {})) chunks.push(chunk)
  assert.equal(receivedCwd, '/workspace/project')
  assert.deepEqual(chunks, [
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.deepEqual(nativeCalls, [{
    sessionId: 's-cwd',
    call: { callId: 'call-1', name: 'read_directory', arguments: '{"path":"."}', adapterId: 'fake' },
  }])
  assert.deepEqual(nativeResults, [{
    handle: { sessionId: 's-cwd', turn: 1, step: 1, callId: 'call-1', callSeq: 10 },
    result: { output: 'file.txt', isError: false },
  }])
  await features.disable('cliAdapters')
})

test('CLI 功能模块解析 DSH 图片和文件附件并传给外部驱动', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let received: { prompt: string; signal?: AbortSignal; attachments?: readonly { kind: string; path: string; name?: string }[] } | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      received = input
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const dshContext = {
    get(name: string): unknown {
      if (name === 'attachments') return {
        imageHostPath: () => '/dsh/attachments/photo.png',
        fileHostPath: () => '/dsh/attachments/readme.md',
      }
      if (name === 'fs') return { processPathFromHostPath: (path: string) => `/process${path}` }
      return undefined
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'codex-attachments', adapterId: 'codex' })

  for await (const _chunk of listener!({
    sessionId: 'codex-attachments',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '请检查附件。' },
        { type: 'image', attachment: { attachmentId: 'sha256:image', mediaType: 'image/png', name: 'photo.png' } },
        { type: 'file', attachment: { attachmentId: 'sha256:file', name: 'readme.md', bytes: 12 } },
      ],
    }],
  }, async function* () {})) { /* 消费完整流 */ }

  const { signal, ...forwardedInput } = received!
  assert.ok(signal instanceof AbortSignal)
  assert.equal(signal.aborted, false)
  assert.deepEqual(forwardedInput, {
    adapterId: 'codex',
    sessionId: 'codex-attachments',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '请检查附件。' },
        { type: 'image', attachment: { attachmentId: 'sha256:image', mediaType: 'image/png', name: 'photo.png' } },
        { type: 'file', attachment: { attachmentId: 'sha256:file', name: 'readme.md', bytes: 12 } },
      ],
    }],
    prompt: '请检查附件。\n\n附件文件「readme.md」位于：/process/dsh/attachments/readme.md\n请使用工具读取该文件的内容。',
    attachments: [
      { kind: 'image', path: '/process/dsh/attachments/photo.png', name: 'photo.png', mimeType: 'image/png' },
      { kind: 'file', path: '/process/dsh/attachments/readme.md', name: 'readme.md' },
    ],
  })
  await features.disable('cliAdapters')
})

/**
 * 本机 Command Code 1.66.0 的 `--output-format json` 事件序列：
 * 一个进程连续跑两个 agent turn，第一个 turn 调用工具，第二个 turn 收尾。
 */
function commandCodeStreamLines(): string[] {
  const event = (value: unknown): string => `${JSON.stringify({ type: 'event', event: value })}\n`
  const requestUsage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 0 }
  const finalUsage = { inputTokens: 180, outputTokens: 5, cacheReadTokens: 150, cacheWriteTokens: 0 }
  return [
    event({ type: 'run_start', sessionId: 'cc-session-1' }),
    event({ type: 'turn_start', turnNumber: 1 }),
    event({ type: 'message_start' }),
    event({ type: 'text_delta', delta: '先检查' }),
    event({ type: 'message_update', content: [{ type: 'text', text: '先检查' }] }),
    event({ type: 'model_request_end', model: 'm', usage: requestUsage, stopReason: 'tool_use' }),
    event({ type: 'message_end', content: [{ type: 'text', text: '先检查' }] }),
    event({ type: 'tool_queued', toolCallId: 'call-a', toolName: 'shell_command', input: { command: 'pwd' } }),
    event({ type: 'tool_running', toolCallId: 'call-a', toolName: 'shell_command', description: 'pwd' }),
    event({ type: 'tool_completed', toolCallId: 'call-a', toolName: 'shell_command', result: [{ type: 'text', text: '/workspace' }] }),
    event({ type: 'turn_end', turnNumber: 1, hadToolCalls: true, usage: requestUsage }),
    event({ type: 'turn_start', turnNumber: 2 }),
    event({ type: 'message_start' }),
    event({ type: 'thinking_delta', delta: '整理结论' }),
    event({ type: 'text_delta', delta: '完成' }),
    event({ type: 'message_update', content: [{ type: 'thinking', thinking: '整理结论' }, { type: 'text', text: '完成' }] }),
    event({ type: 'model_request_end', model: 'm', usage: finalUsage, stopReason: 'end_turn' }),
    event({ type: 'message_end', content: [{ type: 'thinking', thinking: '整理结论' }, { type: 'text', text: '完成' }] }),
    event({ type: 'turn_end', turnNumber: 2, hadToolCalls: false, usage: finalUsage }),
    event({ type: 'run_end', result: { finalText: '完成', stopReason: 'end_turn', turnCount: 2, usage: { inputTokens: 280, outputTokens: 15, cacheReadTokens: 190, cacheWriteTokens: 0 } } }),
    `${JSON.stringify({ type: 'result', subtype: 'success', sessionId: 'cc-session-1', stopReason: 'end_turn', usage: { inputTokens: 280, outputTokens: 15, cacheReadTokens: 190, cacheWriteTokens: 0 }, durationMs: 123, finalText: '完成' })}\n`,
  ]
}

/** 第二个 assistant 消息故意只有 tool_use，覆盖真实会话中的分段边界。 */
function commandCodeToolOnlyTurnStreamLines(): string[] {
  const event = (value: unknown): string => `${JSON.stringify({ type: 'event', event: value })}\n`
  return [
    event({ type: 'run_start', sessionId: 'tool-only-session' }),
    event({ type: 'turn_start', turnNumber: 1 }),
    event({ type: 'message_start' }),
    event({ type: 'text_delta', delta: '前置' }),
    event({ type: 'model_request_end', usage: { inputTokens: 10, outputTokens: 2 }, stopReason: 'tool_use' }),
    event({ type: 'tool_queued', toolCallId: 'call-one', toolName: 'shell_command', input: { command: 'pwd' } }),
    event({ type: 'tool_completed', toolCallId: 'call-one', toolName: 'shell_command', result: '/one' }),
    event({ type: 'turn_start', turnNumber: 2 }),
    event({ type: 'message_start' }),
    event({ type: 'tool_queued', toolCallId: 'call-two', toolName: 'shell_command', input: { command: 'ls' } }),
    event({ type: 'tool_completed', toolCallId: 'call-two', toolName: 'shell_command', result: '/two' }),
    event({ type: 'turn_start', turnNumber: 3 }),
    event({ type: 'message_start' }),
    event({ type: 'text_delta', delta: '完成' }),
    event({ type: 'run_end', result: { finalText: '完成', stopReason: 'end_turn' } }),
    event({ type: 'result', subtype: 'success', sessionId: 'tool-only-session', stopReason: 'end_turn', finalText: '完成' }),
  ]
}

test('DSH 会话权限状态随轮次下发驱动，缺省字段按未读到处理', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let received: Record<string, unknown> | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      received = input
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const session = { id: 'codex-permission' }
  const dshContext = {
    get(name: string): unknown {
      if (name === 'agents') return { get: (id: string) => id === 'codex-permission' ? { session } : undefined }
      if (name === 'sandboxPolicy') return { resolve: (request: { session?: unknown }) => ({ mode: request.session === session ? 'danger-full-access' : 'read-only', workspaceRoot: '/tmp' }) }
      if (name === 'approval') return { overrideOf: () => 'never', config: { policy: 'ask' } }
      if (name === 'permissionPresets') return { current: () => 'danger-full-access' }
      return undefined
    },
  }
  const features = new FeatureRegistry({ rpc: table, events, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'codex-permission', adapterId: 'codex' })

  for await (const _chunk of listener!({ sessionId: 'codex-permission', messages: [{ role: 'user', content: '检查权限' }] }, async function* () {})) { /* 消费完整流 */ }

  assert.deepEqual(received?.permission, {
    sandboxMode: 'danger-full-access',
    approvalPolicy: 'never',
    preset: 'danger-full-access',
  })
  await features.disable('cliAdapters')
})

test('DSH 权限服务不可用时不下发权限字段，驱动沿用保守默认', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  let received: Record<string, unknown> | undefined
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      received = input
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  // 精简 Host 可能没有装载权限服务；探测失败必须留空，而不是推断为完全权限。
  const dshContext = { get: () => undefined }
  const features = new FeatureRegistry({ rpc: table, events, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  await table.resolve('cli/session/set')?.handler('session/set', { sessionId: 'codex-no-permission', adapterId: 'codex' })

  for await (const _chunk of listener!({ sessionId: 'codex-no-permission', messages: [{ role: 'user', content: '检查权限' }] }, async function* () {})) { /* 消费完整流 */ }

  assert.equal(received?.permission, undefined)
  await features.disable('cliAdapters')
})

test('适配器映射只读索引，普通消息不重扫历史，打开多层 fork 按祖先顺序恢复', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry([], {}, { sessionStore })
  let scans = 0
  const snapshots = new Map(Array.from({ length: 4 }, (_, index) => {
    const id = `legacy-${index}`
    return [id, { id, header: { isSeeded: index > 0, parentSession: index > 0 ? `legacy-${index - 1}` : undefined }, snapshotEvents() {
      scans++
      return index === 0 ? [{ type: 'message/append', data: { message: { source: { plugin: 'codingns4dsh', adapterId: 'codex' } } } }] : []
    } }] as const
  }))
  const native = { id: 'native', snapshotEvents() { scans++; return [] } }
  let onEvent!: (session: unknown, event: unknown) => void
  const features = new FeatureRegistry({ rpc: table, nativeSessions: {
    get: (id: string) => snapshots.get(id),
    list() { assert.fail('启动和侧栏查询不得枚举原生历史') },
    subscribe(handlers: { onEvent: typeof onEvent }) { onEvent = handlers.onEvent; return () => {} },
  } as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  try {
    for (let index = 0; index < 20; index++) assert.deepEqual(await table.resolve('cli/session/adapter-map')!.handler('session/adapter-map', {}), [])
    assert.equal(scans, 0)
    for (let index = 0; index < 20; index++) onEvent(native, { type: 'message/append', data: { message: { source: { kind: 'model', provider: 'deepseek' } } } })
    assert.equal(scans, 1)
    await table.resolve('cli/session/get')!.handler('session/get', { sessionId: 'legacy-3' })
    assert.equal(sessionStore.get('legacy-3')?.adapterId, 'codex')
    assert.equal(scans, 5)
    await table.resolve('cli/session/adapter-map')!.handler('session/adapter-map', {})
    assert.equal(scans, 5)
  } finally { await features.disable('cliAdapters') }
})

test('stage0 形态：fork 子会话被识别为父会话的外部 Agent，而不是默认 DSH 会话', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const handled: string[] = []

  // 真实 stage0 日志形态：外部 Agent 只回了一段文本、没调工具，因此日志里
  // 完全没有 codingns4dsh 痕迹，只有继承下来的 request/context。
  const parent = {
    id: 'stage0-parent',
    header: { id: 'stage0-parent', cwd: '/workspace', createdAt: 1790738653345, isSeeded: false },
    snapshotEvents: () => [
      { type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } },
      { type: 'request/context', data: { provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' } },
      { type: 'assistant/message', data: { message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } } } },
    ],
  }
  const child = {
    id: 'stage0-child',
    header: { id: 'stage0-child', cwd: '/workspace', createdAt: 1790819437613, isSeeded: true, parentSession: 'stage0-parent' },
    snapshotEvents: () => [
      { type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } },
      { type: 'request/context', data: { provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' } },
      { type: 'assistant/message', data: { message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } } } },
    ],
  }

  const sessionStore = new CodingNsCliSessionStore()
  // 父会话此前由用户在界面上显式选择过 command-code。
  sessionStore.upsert('stage0-parent', { adapterId: 'command-code', modelId: 'deepseek/deepseek-v4.1-flash' })
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'command-code', name: 'Command Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'cc' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      handled.push(input.prompt)
      yield { type: 'text-delta', text: '来自 Command Code' }
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore })

  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      listener = next
      return () => { listener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    nativeSessions: {
      available: true,
      supportsEvents: false,
      store: undefined,
      controller: undefined,
      get(sessionId: string) {
        if (sessionId === 'stage0-child') return child
        if (sessionId === 'stage0-parent') return parent
        return undefined
      },
      // 子会话已加载，父会话尚未进入 list()：祖先链必须按 header 补齐。
      list() { return [child] },
      async listRemote() { return [] },
      async ensure() { return null },
      async flush() {},
      subscribe() { return () => {} },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  const chunks: unknown[] = []
  for await (const chunk of listener!({
    sessionId: 'stage0-child',
    modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' } },
    messages: [
      { role: 'assistant', source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' }, content: '父会话回复' },
      { role: 'user', source: { kind: 'user' }, content: '继续' },
    ],
  }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) chunks.push(chunk)

  // 关键断言：子会话被路由到原来的外部 Agent，且首次执行带入父会话继承的历史上下文。
  assert.equal(handled.length, 1)
  assert.match(handled[0]!, /<forked_session_history>/)
  assert.match(handled[0]!, /父会话回复/)
  assert.match(handled[0]!, /<current_user_message>\n继续\n<\/current_user_message>/)
  assert.equal(chunks.some((chunk) => (chunk as { type?: string; text?: string }).type === 'text-delta'), true)
  assert.equal(registry.getSession('stage0-child').adapterId, 'command-code')
  // DSH 主模型名绝不能进入外部 Agent。
  assert.notEqual(registry.getSession('stage0-child').modelId, 'deepseek-flash')
  await features.disable('cliAdapters')
})

test('native DSH fork immediately persists the source external adapter binding', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  const parent = {
    id: 'fork-source',
    header: { id: 'fork-source', cwd: '/workspace', isSeeded: false },
    snapshotEvents: () => [],
  }
  const controller = {
    async fork(request: { readonly sessionId: string }) {
      assert.equal(request.sessionId, 'fork-source')
      return { sessionId: 'fork-child' }
    },
  }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller,
    get(sessionId: string) { return sessionId === 'fork-source' ? parent : undefined },
    list() { return [parent] },
    async listRemote() { return [parent] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }
  sessionStore.upsert('fork-source', {
    adapterId: 'claude-code',
    modelId: 'kiro/claude-sonnet-5.5',
    effortId: 'high',
    serviceTierId: 'default',
    translationEnabled: true,
  })
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'claude-code', name: 'Claude Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'claude' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }], {}, { sessionStore })
  const features = new FeatureRegistry({ rpc: table, nativeSessions: nativeSessions as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  try {
    assert.deepEqual(await controller.fork({ sessionId: 'fork-source' }), { sessionId: 'fork-child' })
    assert.deepEqual(sessionStore.get('fork-child'), {
      dshSessionId: 'fork-child',
      adapterId: 'claude-code',
      modelId: 'kiro/claude-sonnet-5.5',
      effortId: 'high',
      serviceTierId: 'default',
      translationEnabled: true,
      parentSessionId: 'fork-source',
      status: 'idle',
      createdAt: sessionStore.get('fork-child')?.createdAt,
      updatedAt: sessionStore.get('fork-child')?.updatedAt,
    })
  } finally {
    await features.disable('cliAdapters')
  }
})

test('sessionController 晚于 bridge 就绪时仍会安装 fork 钩子，释放时还原原型方法', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  const parent = { id: 'late-source', header: { id: 'late-source', isSeeded: false }, snapshotEvents: () => [] }
  const proto = { async fork() { return { sessionId: 'late-child' } } }
  const controller = Object.create(proto) as { fork(request: { readonly sessionId: string }): Promise<{ readonly sessionId: string }> }
  let ready: ((scoped: { get(name: string): unknown }) => unknown) | undefined
  let disposedScope = false
  const dshContext = {
    get() { return undefined },
    inject(names: readonly string[], callback: (scoped: { get(name: string): unknown }) => unknown) {
      assert.deepEqual(names, ['sessionController'])
      ready = callback
      return { dispose() { disposedScope = true } }
    },
  }
  // 冷启动：bridge 创建时 sessionController 还不存在。
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller: undefined,
    get(sessionId: string) { return sessionId === 'late-source' ? parent : undefined },
    list() { return [parent] },
    async listRemote() { return [parent] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }
  sessionStore.upsert('late-source', { adapterId: 'codex', modelId: 'gpt-6.1-sol' })
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }], {}, { sessionStore })
  const features = new FeatureRegistry({ rpc: table, nativeSessions: nativeSessions as never, dshContext: dshContext as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  try {
    assert.notEqual(ready, undefined)
    assert.equal(Object.hasOwn(controller, 'fork'), false)
    // sessionController 晚到：钩子此时才装上。
    ready?.({ get: (name) => name === 'sessionController' ? controller : undefined })
    assert.equal(Object.hasOwn(controller, 'fork'), true)
    assert.deepEqual(await controller.fork({ sessionId: 'late-source' }), { sessionId: 'late-child' })
    assert.equal(sessionStore.get('late-child')?.adapterId, 'codex')
  } finally {
    await features.disable('cliAdapters')
  }
  assert.equal(disposedScope, true)
  // 释放后 fork 回到原型方法，不残留指向旧闭包的自有属性。
  assert.equal(Object.hasOwn(controller, 'fork'), false)
})

test('DSH 0.2.2 的 fork 子会话头部没有 parentSession，仍按继承前缀里的外部 model/selection 识别适配器', () => {
  const store = new CodingNsCliSessionStore()
  // stage0 真实形态：头部只有 isSeeded，没有 parentSession；继承前缀含外部模型选择。
  const child = {
    id: 'rc2-fork-child',
    header: { id: 'rc2-fork-child', cwd: '/workspace', isSeeded: true, agentPreset: 'standard' },
    snapshotEvents() {
      return [
        { type: 'session/end-seed', seq: 3, data: {} },
        { type: 'model/selection', seq: 4, data: { provider: 'codingns-cli-codex', model: 'gpt-6.1-sol' } },
      ]
    },
  }
  assert.deepEqual(store.migrateLegacySessions([child]), { migrated: 1, unresolved: 0 })
  assert.equal(store.get('rc2-fork-child')?.adapterId, 'codex')
})

test('委派 RPC 接受空任务并返回派发内核的能力诊断', async () => {
  const table = new CodingNsRpcTable()
  const features = new FeatureRegistry({ rpc: table })
  features.register(createCliAdaptersFeature({ registry: new CodingNsCliAdapterRegistry([]) }))
  await features.start('cliAdapters')
  const handler = table.resolve('cli/delegate')?.handler

  // popupSelect 打开时焦点在弹层，草稿里往往只剩 `/委派` 本身，prompt 因此是空串。
  // RPC 应允许空字符串进入派发内核，再由内核返回当前能力诊断，而不是在参数解码时抛错。
  const result = await handler?.('delegate', { sessionId: 'session-delegate-empty', adapterId: 'codex', prompt: '' }) as Record<string, unknown> | undefined
  assert.notEqual(result, undefined)
  assert.equal(result?.ok, false)
  // 这个 fixture 没有注册原生子代理能力，因此应返回可读能力诊断，而不是参数校验错误。
  assert.match(String(result?.error ?? ''), /continuable child sessions|prompt is required|可续子代理能力|任务描述不能为空/u)

  // 显式传入非字符串仍要拒绝，避免把类型错误静默当成空任务。
  await assert.rejects(
    async () => { await handler?.('delegate', { sessionId: 'session-delegate-empty', adapterId: 'codex', prompt: 42 }) },
    /prompt 必须是字符串/u,
  )
  await features.disable('cliAdapters')
})

test('CLI 功能模块把服务档位选择从 session/set 传到驱动的一轮输入', async () => {
  const table = new CodingNsRpcTable()
  let listener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const turnInputs: Array<Record<string, unknown>> = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      turnInputs.push(input as unknown as Record<string, unknown>)
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const features = new FeatureRegistry({
    rpc: table,
    events: {
      on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
        listener = next
        return () => { listener = undefined }
      },
    },
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  // 打开 Fast。
  await table.resolve('cli/session/set')?.handler('session/set', {
    sessionId: 'tier-e2e',
    adapterId: 'codex',
    modelId: 'gpt-6.1-sol',
    serviceTierId: 'priority',
  })
  for await (const _chunk of listener!({ sessionId: 'tier-e2e', messages: [{ role: 'user', content: '加速' }] }, async function* () {})) { /* 只验证驱动输入 */ }
  assert.equal(turnInputs[0]?.serviceTierId, 'priority')

  // 关闭 Fast：`default` 必须原样传到驱动，不能被当成空值丢掉。
  await table.resolve('cli/session/set')?.handler('session/set', {
    sessionId: 'tier-e2e',
    adapterId: 'codex',
    modelId: 'gpt-6.1-sol',
    serviceTierId: 'default',
  })
  for await (const _chunk of listener!({ sessionId: 'tier-e2e', messages: [{ role: 'user', content: '标准' }] }, async function* () {})) { /* 只验证驱动输入 */ }
  assert.equal(turnInputs[1]?.serviceTierId, 'default')

  await features.disable('cliAdapters')
})

test('新建会话开启 Fast 后，档位在选择器规范化与思考等级变更中都不丢失', async () => {
  const table = new CodingNsRpcTable()
  const turnInputs: Array<Record<string, unknown>> = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: '1.0.0', command: 'codex' } },
    async listModels() {
      return {
        groups: [{
          id: 'codex',
          name: 'Codex',
          models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', efforts: ['low', 'high'], serviceTiers: [{ id: 'priority', name: 'Fast' }] }],
        }],
        currentModel: null,
        currentEffort: null,
        officialSubscription: true,
      }
    },
    async *executeTurn(input) {
      turnInputs.push(input as unknown as Record<string, unknown>)
      yield { type: 'finish', reason: 'stop' } as const
    },
  }])
  const features = new FeatureRegistry({ rpc: table, events: { on() { return () => {} } } })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  const setSession = table.resolve('cli/session/set')!
  const getSession = table.resolve('cli/session/get')!

  // 1. 新建会话并开启 Fast。
  await setSession.handler('session/set', { sessionId: 'fast-new', adapterId: 'codex', modelId: 'gpt-6.1-sol', effortId: 'high', serviceTierId: 'priority' })
  assert.equal(((await getSession.handler('session/get', { sessionId: 'fast-new' })) as { serviceTierId?: string }).serviceTierId, 'priority')

  // 2. 选择器规范化（目录就绪后补默认值）只带 modelId/effortId，不能丢掉档位。
  await setSession.handler('session/set', { sessionId: 'fast-new', adapterId: 'codex', modelId: 'gpt-6.1-sol', effortId: 'high' })
  assert.equal(((await getSession.handler('session/get', { sessionId: 'fast-new' })) as { serviceTierId?: string }).serviceTierId, 'priority', '规范化后 Fast 必须保持')

  // 3. 用户调整思考等级，档位同样必须保持。
  await setSession.handler('session/set', { sessionId: 'fast-new', adapterId: 'codex', modelId: 'gpt-6.1-sol', effortId: 'low' })
  assert.equal(((await getSession.handler('session/get', { sessionId: 'fast-new' })) as { serviceTierId?: string }).serviceTierId, 'priority', '改思考等级后 Fast 必须保持')

  await features.disable('cliAdapters')
})
