import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Readable, PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createSubagentBridgeRuntime, setSubagentBridge } from '../data/build/dist/host/cli-bridge/bridge-holder.js'
import { startSubagentBridgeServer } from '../data/build/dist/host/cli-bridge/bridge-server.js'
import {
  acpBridgeMcpServers,
  antigravityDelegationMode,
  bridgeMcpEntryPath,
  claudeBridgeArgs,
  codexConfigOverride,
  codexBridgeArgs,
  codexBridgeDeveloperInstructions,
  commandCodeBridgeArgs,
  commandCodeBridgeEnvironment,
  commandCodeNativeAgentArgs,
  commandCodeNativeAgentEnvironment,
  openCodeBridgePrompt,
  piBridgeArgs,
  piBridgeEnvironment,
  piBridgeExtensionPath,
} from '../data/build/dist/host/cli-bridge/injections.js'
import { dispatchBridgeSubagent } from '../data/build/dist/host/cli-bridge/dispatch.js'
import { isNativeSubagentSession, nativeSubagentParentSessionId, sendNativeSubagentParentMessage } from '../data/build/dist/host/cli-adapters/native-subagent-dispatch.js'
import { setNativeSubagents } from '../data/build/dist/host/cli-adapters/native-subagent-holder.js'
import { EXTERNAL_SUBAGENT_IDS, externalTeamProvider, registerNativeTeamSubagentProviders } from '../data/build/dist/host/cli-adapters/native-team-subagent.js'
import { setAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry-holder.js'
import { setDelegationAuthorization } from '../data/build/dist/host/cli-adapters/delegation-authorization.js'
import { createAgentSubagentTool } from '../data/build/dist/host/cli-adapters/subagent-tool.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../data/build/dist/host/cli-adapters/session-store.js'
import { CommandCodeDriver } from '../data/build/dist/host/cli-adapters/command-code-driver.js'
import { ClaudeCodeDriver } from '../data/build/dist/host/cli-adapters/claude-driver.js'
import { MiniMaxCodeDriver } from '../data/build/dist/host/cli-adapters/mcode-driver.js'
import { windowsShellInvocation } from '../data/build/dist/host/cli-adapters/process-utils.js'

const ACTIVE_RUNTIME = { baseUrl: 'http://127.0.0.1:45999', token: 'secret-token' }

/** 源码回归不构建产物；子进程也使用同一个内存源码加载器。 */
function sourceEntry(path: string): string {
  return existsSync(path) ? path : path.replace(/\.js$/u, '.ts')
}
function bridgeEntryArgs(): string[] {
  return ['--import', new URL('./register-source-loader.mjs', import.meta.url).href, sourceEntry(bridgeMcpEntryPath())]
}

function enableBridge(): ReturnType<typeof createSubagentBridgeRuntime> {
  const runtime = createSubagentBridgeRuntime(ACTIVE_RUNTIME)
  setSubagentBridge(runtime)
  return runtime
}

test('子代理桥接注入：Command Code 始终屏蔽原生 agent，桥接开启时再注入派发端点', () => {
  try {
    assert.deepEqual(commandCodeBridgeArgs('s1'), [])
    assert.deepEqual(commandCodeBridgeEnvironment('s1', 'command-code'), {})
    assert.equal(commandCodeNativeAgentArgs('s1')[0], '--mod')
    assert.ok(commandCodeNativeAgentArgs('s1')[1]?.endsWith('command-code-mod.js'))
    assert.deepEqual(commandCodeNativeAgentEnvironment('s1', 'command-code'), { CODINGNS_DISABLE_NATIVE_AGENT: '1' })
    assert.deepEqual(claudeBridgeArgs('s1', 'claude-code'), [])
    assert.deepEqual(acpBridgeMcpServers('s1', 'gemini'), [])
    assert.deepEqual(codexBridgeArgs('s1', 'codex', 'linux'), [])
    assert.equal(codexBridgeDeveloperInstructions('s1'), undefined)

    enableBridge()
    const modArgs = commandCodeBridgeArgs('s1')
    assert.equal(modArgs[0], '--mod')
    assert.ok(modArgs[1]!.endsWith('command-code-mod.js'))
    assert.ok(existsSync(sourceEntry(modArgs[1]!)))
    assert.deepEqual(commandCodeNativeAgentArgs('s1'), modArgs)

    const env = commandCodeBridgeEnvironment('s1', 'command-code')
    assert.equal(env.CODINGNS_BRIDGE_URL, ACTIVE_RUNTIME.baseUrl)
    assert.equal(env.CODINGNS_BRIDGE_TOKEN, ACTIVE_RUNTIME.token)
    assert.equal(env.CODINGNS_DSH_SESSION_ID, 's1')
    assert.equal(env.CODINGNS_ADAPTER_ID, 'command-code')
    assert.equal(commandCodeNativeAgentEnvironment('s1', 'command-code').CODINGNS_DISABLE_NATIVE_AGENT, '1')

    const claude = claudeBridgeArgs('s1', 'claude-code')
    const configIndex = claude.indexOf('--mcp-config')
    assert.ok(configIndex >= 0)
    const config = JSON.parse(claude[configIndex + 1]!)
    assert.equal(config.mcpServers.codingns.env.CODINGNS_BRIDGE_TOKEN, ACTIVE_RUNTIME.token)
    assert.ok(String(config.mcpServers.codingns.args[0]).endsWith('mcp-stdio-entry.js'))
    // 系统提示后紧跟显式的工具授权（Team 令牌存在时用 agent_team），再屏蔽内建子代理。
    assert.deepEqual(claude.slice(configIndex + 2, configIndex + 5), ['--append-system-prompt', claude[configIndex + 3], '--allowedTools'])
    // 普通会话（无 Team 令牌）也必须显式授权联网工具，协调工具用 agent_subagent。
    assert.equal(claude[configIndex + 5], 'mcp__codingns__agent_subagent,mcp__codingns__web_search,mcp__codingns__web_fetch')
    assert.deepEqual(claude.slice(-3), ['--disallowedTools', 'Task', 'Agent'])
    assert.ok(existsSync(sourceEntry(bridgeMcpEntryPath())))

    const acp = acpBridgeMcpServers('s1', 'gemini')
    assert.equal(acp.length, 1)
    assert.equal(acp[0].name, 'codingns')
    assert.equal(acp[0].command, process.execPath)
    assert.deepEqual(acp[0].env.find((item: { name: string }) => item.name === 'CODINGNS_ADAPTER_ID'), { name: 'CODINGNS_ADAPTER_ID', value: 'gemini' })

    const codex = codexBridgeArgs('s1', 'codex', 'linux')
    assert.ok(codex.includes(`mcp_servers.codingns.command=${JSON.stringify(process.execPath)}`))
    assert.ok(codex.join(' ').includes('CODINGNS_BRIDGE_TOKEN="secret-token"'))
    // Codex 对 MCP 工具强制审批；必须固定自动批准，否则 approvalPolicy=never 的会话直接失败。
    assert.ok(codex.includes('mcp_servers.codingns.default_tools_approval_mode="approve"'))
    // Codex 不会自发使用注入的 MCP 工具，必须带线程级指令引导。
    const codexInstructions = codexBridgeDeveloperInstructions('s1')
    assert.ok(codexInstructions !== undefined)
    assert.ok(codexInstructions.includes('codingns.agent_subagent'))
    assert.ok(codexInstructions.includes('codingns.web_search'))
    assert.ok(codexInstructions.includes('codingns.web_fetch'))

    // Windows 的 JsonRpcProcess 通过显式 cmd.exe `/c` 命令启动 `.cmd` 包装器；
    // 注入层只返回真实 argv，shell 转义由进程层统一完成，MCP args 继续是 TOML 数组。
    const windowsCodex = codexBridgeArgs('s1', 'codex', 'win32')
    const windowsArgsOverride = windowsCodex[windowsCodex.indexOf('-c', 2) + 1] ?? ''
    assert.equal(windowsArgsOverride, `mcp_servers.codingns.args=['${bridgeMcpEntryPath()}']`)
    assert.doesNotMatch(windowsArgsOverride, /=\["/u)
    assert.equal(codexConfigOverride('mcp_servers.codingns.args', "['C:\\Program Files\\codingns\\mcp-stdio-entry.js']"), "mcp_servers.codingns.args=['C:\\Program Files\\codingns\\mcp-stdio-entry.js']")
    const invocation = windowsShellInvocation('codex.cmd', ['app-server', '-c', "mcp_servers.codingns.args=['C:\\Program Files\\codingns\\mcp-stdio-entry.js']"], 'win32', 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual(invocation, {
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', "\"codex.cmd app-server -c \"mcp_servers.codingns.args=['C:\\Program Files\\codingns\\mcp-stdio-entry.js']\"\""],
    })
  } finally {
    setSubagentBridge(undefined)
  }
})

test('Pi 仅在桥接会话加载扩展，并按父、子和 Team 身份生成指令与环境', () => {
  const lifetime = new AbortController()
  try {
    assert.deepEqual(piBridgeArgs('pi-parent'), [])
    assert.deepEqual(piBridgeEnvironment('pi-parent', 'pi'), {})

    enableBridge()
    const parentArgs = piBridgeArgs('pi-parent')
    assert.deepEqual(parentArgs.slice(0, 2), ['--extension', piBridgeExtensionPath()])
    assert.ok(existsSync(sourceEntry(piBridgeExtensionPath())))
    assert.ok(parentArgs.includes('--append-system-prompt'))
    assert.match(parentArgs[parentArgs.indexOf('--append-system-prompt') + 1]!, /agent_subagent/u)
    assert.match(parentArgs[parentArgs.indexOf('--append-system-prompt') + 1]!, /web_search/u)
    assert.match(parentArgs[parentArgs.indexOf('--append-system-prompt') + 1]!, /web_fetch/u)
    const parentEnv = piBridgeEnvironment('pi-parent', 'pi')
    assert.equal(parentEnv.CODINGNS_BRIDGE_URL, ACTIVE_RUNTIME.baseUrl)
    assert.equal(parentEnv.CODINGNS_BRIDGE_TOKEN, ACTIVE_RUNTIME.token)
    assert.equal(parentEnv.CODINGNS_DSH_SESSION_ID, 'pi-parent')
    assert.equal(parentEnv.CODINGNS_ADAPTER_ID, 'pi')

    const store = new CodingNsCliSessionStore()
    store.upsert('pi-child', { adapterId: 'pi', origin: 'subagent', parentSessionId: 'pi-parent' })
    setAdapterRegistry(new CodingNsCliAdapterRegistry([], undefined, { sessionStore: store }))
    const childArgs = piBridgeArgs('pi-child')
    const childGuidance = childArgs[childArgs.indexOf('--append-system-prompt') + 1]!
    assert.match(childGuidance, /agent_subagent.*action=send/u)
    assert.match(childGuidance, /Do not use `action=start`/u)
    assert.equal(piBridgeEnvironment('pi-child', 'pi').CODINGNS_SUBAGENT_CHILD, '1')

    const identity = { sessionId: 'pi-team', teamId: 'team-1', name: 'lead', role: 'lead' } as const
    const caller = {}
    setSubagentBridge(createSubagentBridgeRuntime({
      baseUrl: ACTIVE_RUNTIME.baseUrl,
      token: ACTIVE_RUNTIME.token,
      teamAccess: (sessionId) => sessionId === identity.sessionId
        ? { caller, signal: lifetime.signal, identity }
        : undefined,
    }))
    const teamArgs = piBridgeArgs('pi-team')
    const teamGuidance = teamArgs[teamArgs.indexOf('--append-system-prompt') + 1]!
    assert.match(teamGuidance, /agent_team/u)
    assert.match(teamGuidance, /web_search/u)
    assert.match(teamGuidance, /web_fetch/u)
    const teamEnv = piBridgeEnvironment('pi-team', 'pi')
    assert.equal(teamEnv.CODINGNS_TEAM_TOKEN, teamEnv.CODINGNS_BRIDGE_TOKEN)
    assert.equal(teamEnv.CODINGNS_TEAM_ROLE, 'lead')
    assert.equal(teamEnv.CODINGNS_TEAM_ID, 'team-1')
  } finally {
    setSubagentBridge(undefined)
    setAdapterRegistry(undefined)
  }
})

test('子代理会话保留桥接回传能力，同时屏蔽嵌套原生 agent', () => {
  const store = new CodingNsCliSessionStore()
  store.upsert('child-1', { adapterId: 'command-code', origin: 'subagent', parentSessionId: 'parent-1' })
  const registry = new CodingNsCliAdapterRegistry([], undefined, { sessionStore: store })
  setAdapterRegistry(registry)
  enableBridge()
  try {
    assert.equal(commandCodeBridgeArgs('child-1').length, 2)
    const childEnv = commandCodeBridgeEnvironment('child-1', 'command-code')
    assert.equal(childEnv.CODINGNS_BRIDGE_URL, ACTIVE_RUNTIME.baseUrl)
    assert.equal(childEnv.CODINGNS_DSH_SESSION_ID, 'child-1')
    assert.equal(childEnv.CODINGNS_SUBAGENT_CHILD, '1')
    assert.equal(commandCodeNativeAgentArgs('child-1').length, 2)
    const childNativeEnv = commandCodeNativeAgentEnvironment('child-1', 'command-code')
    assert.equal(childNativeEnv.CODINGNS_DISABLE_NATIVE_AGENT, '1')
    assert.equal(childNativeEnv.CODINGNS_SUBAGENT_CHILD, '1')
    assert.equal(childNativeEnv.CODINGNS_BRIDGE_TOKEN, ACTIVE_RUNTIME.token)
    // Claude 子会话保留 CodingNS MCP 回传工具，同时屏蔽当前版 Agent 和旧版 Task。
    const childClaudeArgs = claudeBridgeArgs('child-1', 'claude-code')
    assert.ok(childClaudeArgs.includes('--mcp-config'))
    assert.deepEqual(childClaudeArgs.slice(-3), ['--disallowedTools', 'Task', 'Agent'])
    assert.ok(codexBridgeDeveloperInstructions('child-1')?.includes('parent session'))
    const childAcp = acpBridgeMcpServers('child-1', 'gemini')
    assert.equal(childAcp.length, 1)
    assert.deepEqual(childAcp[0].env.find((item: { name: string }) => item.name === 'CODINGNS_SUBAGENT_CHILD'), { name: 'CODINGNS_SUBAGENT_CHILD', value: '1' })
    // 普通会话仍然注入。
    assert.equal(commandCodeBridgeArgs('user-1').length, 2)
  } finally {
    setSubagentBridge(undefined)
    setAdapterRegistry(undefined)
  }
})

test('主会话身份以原生 header 为准，不被污染的子代理索引覆盖', () => {
  const store = new CodingNsCliSessionStore()
  // 模拟第一次并行 start 期间错误写入父会话的残留索引：origin 存在，但
  // 原生 Session header 仍明确是普通根会话。
  store.upsert('parent-stale', { adapterId: 'command-code', origin: 'subagent', parentSessionId: 'old-parent' })
  const sessions = {
    get: (id: string) => id === 'parent-stale' ? { header: { id: 'parent-stale' } } : undefined,
  }
  const registry = new CodingNsCliAdapterRegistry([], undefined, { sessionStore: store, nativeSessions: sessions as never })
  setAdapterRegistry(registry)
  try {
    assert.equal(isNativeSubagentSession(sessions as never, 'parent-stale'), false)
    assert.equal(nativeSubagentParentSessionId(sessions as never, 'parent-stale'), undefined)
    assert.equal(commandCodeNativeAgentEnvironment('parent-stale', 'command-code').CODINGNS_SUBAGENT_CHILD, undefined)
    // 没有 header 的外部 child 仍可由带合法父 ID 的 Registry 记录识别。
    store.upsert('child-valid', { adapterId: 'command-code', origin: 'subagent', parentSessionId: 'parent-stale' })
    assert.equal(isNativeSubagentSession({ get: () => undefined } as never, 'child-valid'), true)
    assert.equal(nativeSubagentParentSessionId({ get: () => undefined } as never, 'child-valid'), 'parent-stale')
  } finally {
    setAdapterRegistry(undefined)
  }
})

test('Command Code 子代理 Mod：只有禁用标记时也不允许创建嵌套 Agent', async () => {
  const mod = await import('../data/build/dist/host/cli-bridge/command-code-mod.js')
  const hooks: Array<Record<string, unknown>> = []
  let activeTools = ['agent', 'agent_output', 'bash']
  const previous = { ...process.env }
  delete process.env.CODINGNS_BRIDGE_URL
  delete process.env.CODINGNS_BRIDGE_TOKEN
  delete process.env.CODINGNS_DSH_SESSION_ID
  process.env.CODINGNS_DISABLE_NATIVE_AGENT = '1'
  process.env.CODINGNS_SUBAGENT_CHILD = '1'
  try {
    ;(mod.default as (api: unknown) => void)({
      getActiveTools: () => activeTools,
      setActiveTools: (names: readonly string[]) => { activeTools = [...names] },
      hooks: (value: Record<string, unknown>) => { hooks.push(value) },
    })
    assert.equal(hooks.length, 1)
    ;(hooks[0]!.onSessionStart as () => void)()
    assert.deepEqual(activeTools, ['bash'])
    const outcome = await (hooks[0]!.beforeToolCall as (context: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>)({
      toolName: 'agent',
      input: { prompt: '再次拆分任务' },
    })
    assert.equal(outcome?.block, true)
    assert.match(String(outcome?.additionalContext), /Nested subagents are not allowed/u)
  } finally {
    process.env = previous
  }
})

test('Command Code 子代理 Mod：桥接不可用时阻断父会话原生 agent，不允许静默回退', async () => {
  const mod = await import('../data/build/dist/host/cli-bridge/command-code-mod.js')
  const hooks: Array<Record<string, unknown>> = []
  const previous = { ...process.env }
  delete process.env.CODINGNS_BRIDGE_URL
  delete process.env.CODINGNS_BRIDGE_TOKEN
  delete process.env.CODINGNS_DSH_SESSION_ID
  process.env.CODINGNS_DISABLE_NATIVE_AGENT = '1'
  delete process.env.CODINGNS_SUBAGENT_CHILD
  try {
    ;(mod.default as (api: unknown) => void)({
      getActiveTools: () => ['agent', 'agent_output', 'bash'],
      setActiveTools: () => undefined,
      hooks: (value: Record<string, unknown>) => { hooks.push(value) },
    })
    const outcome = await (hooks[0]!.beforeToolCall as (context: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>)({
      toolName: 'agent',
      input: { prompt: '创建外部子代理' },
    })
    assert.equal(outcome?.block, true)
    assert.match(String(outcome?.additionalContext), /subagent bridge is unavailable/u)
    assert.match(String(outcome?.additionalContext), /did not fall back/u)
  } finally {
    process.env = previous
  }
})

test('Command Code 子代理 Mod：启动时注册 DSH agent_subagent 工具', async () => {
  const mod = await import('../data/build/dist/host/cli-bridge/command-code-mod.js')
  const tools: Array<{ readonly schema?: { readonly name?: string }; readonly run?: (context: { input: unknown }) => Promise<Record<string, unknown>> }> = []
  const previous = { ...process.env }
  delete process.env.CODINGNS_BRIDGE_URL
  delete process.env.CODINGNS_BRIDGE_TOKEN
  delete process.env.CODINGNS_DSH_SESSION_ID
  process.env.CODINGNS_DISABLE_NATIVE_AGENT = '1'
  delete process.env.CODINGNS_SUBAGENT_CHILD
  try {
    ;(mod.default as (api: unknown) => void)({
      addTool: (tool: { readonly schema?: { readonly name?: string }; readonly run?: (context: { input: unknown }) => Promise<Record<string, unknown>> }) => { tools.push(tool) },
      hooks: () => undefined,
    })
    assert.deepEqual(tools.map((tool) => tool.schema?.name), ['agent_subagent', 'web_search', 'web_fetch'])
    const result = await tools[0]!.run!({ input: { action: 'start', prompt: '创建一个子会话' } })
    assert.equal(result.ok, false)
    assert.match(String(result.error), /subagent bridge is unavailable/u)
  } finally {
    process.env = previous
  }
})

test('桥接服务：令牌校验、状态查询与派发响应', async () => {
  const requests: Array<Record<string, unknown>> = []
  const server = await startSubagentBridgeServer({
    dispatch: async (request) => {
      requests.push({ ...request })
      return { ok: true, text: '子代理结果', childSessionId: 'child-1' }
    },
  })
  try {
    const status = await fetch(`${server.runtime.baseUrl}/v1/status`)
    assert.equal(status.status, 200)
    assert.deepEqual(await status.json(), { ok: true, service: 'codingns-subagent-bridge' })

    const unauthorized = await fetch(`${server.runtime.baseUrl}/v1/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', prompt: '分析' }),
    })
    assert.equal(unauthorized.status, 401)

    const authorized = await fetch(`${server.runtime.baseUrl}/v1/dispatch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.runtime.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', prompt: '分析', toolCallId: 'call_1', description: '标题' }),
    })
    assert.equal(authorized.status, 200)
    assert.deepEqual(await authorized.json(), { ok: true, text: '子代理结果', childSessionId: 'child-1' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.toolCallId, 'call_1')
    assert.equal(requests[0]!.description, '标题')

    const invalid = await fetch(`${server.runtime.baseUrl}/v1/dispatch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.runtime.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: '', prompt: '' }),
    })
    assert.equal(invalid.status, 400)
  } finally {
    await server.close()
  }
})

test('MCP 入口：initialize / tools/list / tools/call 端到端经过桥接', async () => {
  const dispatched: Array<Record<string, unknown>> = []
  const server = await startSubagentBridgeServer({
    dispatch: async (request) => {
      dispatched.push({ ...request })
      return request.action === 'wait'
        ? { ok: false, status: 'running', completed: false, text: '子代理仍在运行。', childSessionId: 'child-9' }
        : request.action === 'send'
          ? { ok: true, status: 'running', completed: false, text: '后续消息已发送给子代理。', childSessionId: 'child-9', messageId: 'message-9' }
        : { ok: true, status: 'running', completed: false, text: '子代理已启动，等待首轮 turn/end。', childSessionId: 'child-9' }
    },
  })
  // 直接使用 Claude 适配器生成的 MCP 配置启动 stdio 子进程，验证“适配器参数
  // 注入 → tools/list → tools/call → Host 桥接”整条链路，而不是只测裸入口。
  setSubagentBridge(server.runtime)
  const claudeArgs = claudeBridgeArgs('s1', 'claude-code')
  const configIndex = claudeArgs.indexOf('--mcp-config')
  assert.ok(configIndex >= 0)
  const claudeConfig = JSON.parse(claudeArgs[configIndex + 1]!) as { mcpServers: { codingns: { command: string; args: string[]; env: Record<string, string> } } }
  const mcp = claudeConfig.mcpServers.codingns
  assert.equal(mcp.env.CODINGNS_ADAPTER_ID, 'claude-code')
  const child = spawn(mcp.command, [
    '--import', new URL('./register-source-loader.mjs', import.meta.url).href,
    sourceEntry(mcp.args[0]!),
  ], {
    env: {
      ...process.env,
      ...mcp.env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const responses = new Map<unknown, any>()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line !== '') {
        const message = JSON.parse(line)
        responses.set(message.id, message)
      }
      index = buffer.indexOf('\n')
    }
  })
  const send = (message: Record<string, unknown>): void => { child.stdin.write(`${JSON.stringify(message)}\n`) }
  const waitFor = async (id: unknown): Promise<any> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (responses.has(id)) return responses.get(id)
      await delay(50)
    }
    throw new Error(`MCP 响应超时: ${String(id)}`)
  }
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_subagent', arguments: { prompt: '分析 src', assignment_id: 'A2' } } })
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_subagent', arguments: { action: 'wait', child_session_id: 'child-9', timeout_ms: 1 } } })
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'agent_subagent', arguments: { action: 'send', child_session_id: 'child-9', message: '请补充报告' } } })

    const initialized = await waitFor(1)
    assert.equal(initialized.result.serverInfo.name, 'codingns-subagent-bridge')
    assert.equal(initialized.result.protocolVersion, '2024-11-05')
    const tools = await waitFor(2)
    assert.deepEqual(tools.result.tools.map((tool: { name: string }) => tool.name), ['agent_subagent', 'web_search', 'web_fetch'])
    assert.match(String(tools.result.tools[0].description), /returns immediately/u)
    assert.equal(tools.result.tools[0].inputSchema.properties.assignment_id.type, 'string')
    const call = await waitFor(3)
    assert.equal(call.result.isError, undefined)
    assert.deepEqual(call.result.content, [{ type: 'text', text: JSON.stringify({ ok: true, status: 'running', completed: false, childSessionId: 'child-9', text: '子代理已启动，等待首轮 turn/end。' }) }])
    assert.equal(dispatched.find((request) => request.action === 'start')?.runInBackground, true)
    assert.equal(dispatched.find((request) => request.action === 'start')?.assignmentId, 'A2')
    const waiting = await waitFor(4)
    assert.equal(waiting.result.isError, undefined)
    assert.match(String(waiting.result.content?.[0]?.text), /"status":"running"/u)
    const sent = await waitFor(5)
    assert.equal(sent.result.isError, undefined)
    assert.match(String(sent.result.content?.[0]?.text), /"messageId":"message-9"/u)
    assert.equal(dispatched.find((request) => request.action === 'send')?.message, '请补充报告')
    assert.equal(dispatched[0]?.agent, undefined)
  } finally {
    child.kill()
    await server.close()
    setSubagentBridge(undefined)
  }
})

test('Antigravity MCP filters discovery and calls for delegation, follow-up, Team, and child sessions', { timeout: 15_000 }, async () => {
  const dispatched: Array<Record<string, unknown>> = []
  const teamSignal = new AbortController()
  const server = await startSubagentBridgeServer({
    dispatch: async (request) => {
      dispatched.push({ ...request })
      return { ok: true, text: 'Child result', status: 'completed', completed: true }
    },
    fetch: async () => ({ ok: true, text: 'Fetched content' }),
    teamAccess: id => id === 'team'
      ? { identity: { role: 'lead', name: 'Lead', sessionId: id, teamId: 'team-id' }, caller: teamSignal, signal: teamSignal.signal }
      : undefined,
  })
  setSubagentBridge(server.runtime)
  setAdapterRegistry({ nativeSession: (id: string) => id === 'child' ? { header: { origin: 'subagent', parentSession: 'ordinary' } } : undefined } as never)
  const release = setDelegationAuthorization('delegate', ['dsh'])
  const settlement = {
    id: 'codingns-external-step-subagent-settlement-test', role: 'user' as const, content: 'Read the child result.',
    source: { kind: 'model-selection', form: 'notice' },
  }
  const scenarios = [
    { id: 'ordinary', tools: ['web_fetch'], blocked: 'agent_subagent', allowed: 'web_fetch', args: { url: 'https://example.com/' } },
    { id: 'delegate', tools: ['agent_subagent', 'web_fetch'], blocked: 'web_search', allowed: 'agent_subagent', args: { prompt: 'Delegate this task' } },
    { id: 'follow-up', tools: ['agent_subagent', 'web_fetch'], blocked: 'web_search', allowed: 'agent_subagent', args: { action: 'read', child_session_id: 'child' } },
    { id: 'team', tools: ['agent_team', 'web_fetch'], blocked: 'agent_subagent' },
    { id: 'child', tools: ['send_message', 'web_fetch'], blocked: 'agent_subagent', allowed: 'send_message', args: { message: 'Child report' } },
  ]
  try {
    for (const scenario of scenarios) {
      const [config] = acpBridgeMcpServers(scenario.id, 'antigravity', scenario.id === 'follow-up' ? [settlement] : []) as readonly {
        env: readonly { name: string; value: string }[]
      }[]
      const child = spawn(process.execPath, bridgeEntryArgs(), {
        env: { ...process.env, ...Object.fromEntries(config!.env.map(({ name, value }) => [name, value])) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const closed = once(child, 'close')
      const lines = createInterface({ input: child.stdout })
      const replies = lines[Symbol.asyncIterator]()
      const request = async (method: string, params?: Record<string, unknown>) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`)
        const reply = await replies.next()
        assert.equal(reply.done, false)
        return JSON.parse(reply.value!).result
      }
      try {
        const { tools } = await request('tools/list')
        assert.deepEqual(tools.map((tool: { name: string }) => tool.name), scenario.tools)
        const hidden = await request('tools/call', { name: scenario.blocked })
        assert.equal(hidden.isError, true)
        assert.equal(hidden.content[0].text, `Unknown tool: ${scenario.blocked}`)
        if (scenario.id === 'follow-up') {
          assert.deepEqual(tools[0].inputSchema.properties.action.enum, ['read', 'wait', 'send'])
          const start = await request('tools/call', { name: 'agent_subagent', arguments: { prompt: 'New task' } })
          assert.equal(start.isError, true)
          assert.match(start.content[0].text, /requires a new \/delegate/u)
        }
        if (scenario.allowed) {
          const allowed = await request('tools/call', { name: scenario.allowed, arguments: scenario.args })
          assert.equal(allowed.isError, undefined)
        }
      } finally {
        lines.close()
        child.kill()
        await closed
      }
    }
    assert.deepEqual(dispatched.map(request => [request.sessionId, request.action, request.agent]), [
      ['delegate', 'start', undefined], ['follow-up', 'read', undefined], ['child', 'send', undefined],
    ])
  } finally {
    release()
    setAdapterRegistry(undefined)
    setSubagentBridge(undefined)
    await server.close()
  }
})

test('MCP 子会话用 send_message 回传父会话，并把 agent_id 兼容映射到父会话', async () => {
  const dispatched: Array<Record<string, unknown>> = []
  const server = await startSubagentBridgeServer({
    dispatch: async (request) => {
      dispatched.push({ ...request })
      return { ok: true, status: 'running', completed: false, text: '子代理报告已回传父会话。', parentSessionId: 'parent-1' }
    },
  })
  const child = spawn(process.execPath, bridgeEntryArgs(), {
    env: {
      ...process.env,
      CODINGNS_BRIDGE_URL: server.runtime.baseUrl,
      CODINGNS_BRIDGE_TOKEN: server.runtime.token,
      CODINGNS_DSH_SESSION_ID: 'child-1',
      CODINGNS_ADAPTER_ID: 'opencode',
      CODINGNS_SUBAGENT_CHILD: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const responses = new Map<unknown, any>()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line !== '') {
        const message = JSON.parse(line)
        responses.set(message.id, message)
      }
      index = buffer.indexOf('\n')
    }
  })
  const send = (message: Record<string, unknown>): void => { child.stdin.write(`${JSON.stringify(message)}\n`) }
  const waitFor = async (id: number): Promise<any> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (responses.has(id)) return responses.get(id)
      await delay(20)
    }
    throw new Error(`MCP 子会话响应超时: ${String(id)}`)
  }
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send_message', arguments: { agent_id: 'parent-1', message: '完整报告' } } })
    const tools = await waitFor(1)
    assert.deepEqual(tools.result.tools.map((tool: { name: string }) => tool.name), ['send_message', 'web_search', 'web_fetch'])
    const call = await waitFor(2)
    assert.equal(call.result.isError, undefined)
    assert.equal(dispatched[0]?.sessionId, 'child-1')
    assert.equal(dispatched[0]?.action, 'send')
    assert.equal(dispatched[0]?.childSessionId, 'parent-1')
    assert.equal(dispatched[0]?.message, '完整报告')
  } finally {
    child.kill()
    await server.close()
  }
})

test('MCP 入口：独立 start 请求并行处理，不串行等待前一个子代理', async () => {
  let active = 0
  let maxActive = 0
  const server = await startSubagentBridgeServer({
    dispatch: async (request) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await delay(40)
      active -= 1
      return {
        ok: true,
        status: 'running' as const,
        completed: false,
        text: '子代理已启动。',
        childSessionId: `child-${request.prompt}`,
      }
    },
  })
  const child = spawn(process.execPath, bridgeEntryArgs(), {
    env: {
      ...process.env,
      CODINGNS_BRIDGE_URL: server.runtime.baseUrl,
      CODINGNS_BRIDGE_TOKEN: server.runtime.token,
      CODINGNS_DSH_SESSION_ID: 's-parallel',
      CODINGNS_ADAPTER_ID: 'command-code',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const responses = new Map<unknown, any>()
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line !== '') {
        const message = JSON.parse(line)
        responses.set(message.id, message)
      }
      index = buffer.indexOf('\n')
    }
  })
  const send = (id: number, prompt: string): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'agent_subagent', arguments: { prompt } } })}\n`)
  }
  const waitFor = async (id: number): Promise<any> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (responses.has(id)) return responses.get(id)
      await delay(20)
    }
    throw new Error(`MCP 并行响应超时: ${String(id)}`)
  }
  try {
    send(1, '任务一')
    send(2, '任务二')
    const [first, second] = await Promise.all([waitFor(1), waitFor(2)])
    assert.equal(first.result.isError, undefined)
    assert.equal(second.result.isError, undefined)
    assert.equal(maxActive, 2)
  } finally {
    child.kill()
    await server.close()
  }
})

for (const contract of ['nested', 'flat'] as const) {
  for (const adapterId of EXTERNAL_SUBAGENT_IDS) {
    test(`${adapterId} 普通桥接在 ${contract} 启动契约下创建子会话并通过 read/wait 收取结果`, async () => {
      const parentId = `${contract}-bridge-parent-${adapterId}`
      const childId = `${contract}-bridge-child-${adapterId}`
      const parent = { id: parentId, session: { header: { id: parentId } } }
      let starts = 0
      const events = [
        { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'review complete' }] } } },
        { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } },
      ]
      const sessions = {
        available: true,
        controller: { modelCatalog: async () => ({
          groups: [
            { id: 'native-api', models: [{ id: 'test-model' }] },
            { id: 'native-plan', models: [{ id: 'test-model' }] },
          ],
          default: { provider: 'native-plan', model: 'test-model' },
        }) },
        get: (id: string) => id === childId
          ? { header: { id: childId, origin: 'subagent', parentSession: parentId }, snapshotEvents: () => events }
          : id === parentId ? parent.session : undefined,
        subscribe: () => () => undefined,
        list: () => [],
      }
      const service = {
        ...(contract === 'flat' ? { namesOf: () => ({ self: 'lead' }), rootOf: () => parent } : {}),
        startActivation: async (spec: Record<string, any>) => {
          const request = contract === 'flat' ? spec : spec.request
          assert.equal(request.parent.id, parentId)
          assert.equal(request.parent, parent)
          assert.equal(spec.provider, externalTeamProvider(adapterId))
          const externalRoute = contract === 'flat'
            ? { provider: `codingns-cli-${adapterId}`, model: 'provider-default' }
            : undefined
          assert.deepEqual(request.agentOptions, adapterId === 'dsh' ? { provider: 'native-plan', model: 'test-model' } : externalRoute)
          assert.deepEqual(request.prompt, [{ type: 'text', text: 'review the installer' }])
          assert.equal(spec.delivery, 'parent')
          assert.ok(spec.signal instanceof AbortSignal)
          assert.equal('request' in spec, contract === 'nested')
          starts++
          return { childId, result: Promise.resolve({ ok: true }) }
        },
      }
      // 只模拟目标安装状态；不启动真实 CLI，也不把共享派发测试视为 CLI 认证。
      const registry = new CodingNsCliAdapterRegistry(adapterId === 'dsh' ? [] : [{
        descriptor: { id: adapterId, name: adapterId, protocol: 'command', capabilities: [] },
        detect: async () => ({ installed: true, version: '1.0.0', command: `/fake/${adapterId}` }),
        listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
        executeTurn: async function* () {},
      } as never])
      registry.setSession(parentId, { adapterId })
      const deps = { agents: { get: (id: string) => id === parentId ? parent : undefined }, nativeSessions: sessions as never }
      setNativeSubagents(service as never)
      setAdapterRegistry(registry)
      try {
        const started = await dispatchBridgeSubagent({ sessionId: parentId, agent: adapterId, prompt: 'review the installer', runInBackground: true }, deps)
        assert.equal(started.ok, true, started.error)
        assert.equal(started.childSessionId, childId)
        assert.equal(started.status, 'running')
        const waited = await dispatchBridgeSubagent({ sessionId: parentId, action: 'wait', childSessionId: childId, prompt: '', timeoutMs: 1000 }, deps)
        assert.equal(waited.status, 'completed')
        assert.equal(waited.text, 'review complete')
        const read = await dispatchBridgeSubagent({ sessionId: parentId, action: 'read', childSessionId: childId, prompt: '' }, deps)
        assert.equal(read.ok, true)
        assert.equal(read.completed, true)
        assert.equal(starts, 1)
      } finally {
        setNativeSubagents(undefined)
        setAdapterRegistry(undefined)
      }
    })
  }
}

test('桥接派发：解析父会话并把子代理绑定为原生可续子会话', async () => {
  const started: Array<Record<string, any>> = []
  const service = {
    registerProvider: () => () => undefined,
    startContinuable: async (spec: Record<string, any>) => {
      started.push(spec)
      return { childId: 'child-77', messageId: 'm1' }
    },
    sendMessage: async (_sender: unknown, targetId: string, content: readonly { type: 'text'; text: string }[]) => {
      assert.equal(targetId, 'child-77')
      assert.equal(content[0]?.text, '请补充报告')
      return 'm2'
    },
  }
  const events = [
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: '子代理输出' }] } } },
    { type: 'tool/result', seq: 2, data: {} },
    { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
  ]
  const sessions = {
    available: true,
    get: (id: string) => (id === 'child-77' ? { header: { id: 'child-77', origin: 'subagent', parentSession: 's1' }, snapshotEvents: () => events } : undefined),
    subscribe: () => () => undefined,
    list: () => [],
    injectMessage: (sessionId: string, message: string) => {
      assert.equal(sessionId, 's1')
      assert.equal(message, '子代理报告已完成')
      return true
    },
  }
  const driver = {
    descriptor: { id: 'command-code', name: 'Command Code', protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: '/fake/command-code' }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () { /* 桥接派发不经过普通轮次 */ },
  }
  const registry = new CodingNsCliAdapterRegistry([driver as never])
  registry.setSession('s1', { adapterId: 'command-code' })
  registry.setSession('child-77', { adapterId: 'command-code', origin: 'subagent', parentSessionId: 's1' })
  setNativeSubagents(service as never)
  setAdapterRegistry(registry)
  try {
    const result = await dispatchBridgeSubagent(
      { sessionId: 's1', prompt: '分析当前项目' },
      {
        agents: { get: (id: string) => id === 's1'
          ? { id: 'agent-stale', session: { header: { id: 'child-77' } } }
          : id === 'child-77' ? { id: 'agent-child-77', session: { header: { id: 'child-77' } } } : undefined,
          list: () => [
            { id: 'agent-s1', session: { header: { id: 's1' } } },
            { id: 'agent-child-77', session: { header: { id: 'child-77' } } },
          ] },
        nativeSessions: sessions as never,
      },
    )
    assert.equal(result.ok, true)
    assert.equal(result.childSessionId, 'child-77')
    assert.equal(result.text, '子代理输出')
    assert.equal(result.toolCalls, 1)
    assert.equal(started.length, 1)
    assert.equal(started[0]!.provider, 'codingns-external-command-code')
    assert.equal(started[0]!.request.parent.id, 'agent-s1')
    // DSH 会把 signal 原样转发给 Provider；缺省时必须兜底，否则 prepareContinuable 直接崩溃。
    assert.ok(started[0]!.signal instanceof AbortSignal)
    const deps = {
      agents: { get: (id: string) => (id === 's1' ? { id: 'agent-s1', session: { header: { id: 's1' } } } : undefined) },
      nativeSessions: sessions as never,
    }
    const read = await dispatchBridgeSubagent({ sessionId: 's1', action: 'read', childSessionId: 'child-77' }, deps)
    assert.equal(read.status, 'completed')
    assert.equal(read.completed, true)
    const waited = await dispatchBridgeSubagent({ sessionId: 's1', action: 'wait', childSessionId: 'child-77', timeoutMs: 1 }, deps)
    assert.equal(waited.status, 'completed')
    const followup = await dispatchBridgeSubagent({ sessionId: 's1', action: 'send', childSessionId: 'child-77', message: '请补充报告' }, deps)
    assert.equal(followup.ok, true)
    assert.equal(followup.status, 'running')
    assert.equal(followup.completed, false)
    assert.equal(followup.messageId, 'm2')
    // 桥接请求的 sessionId 才是调用方身份；即使 Agent 对象的 header 被宿主
    // 复用成子会话 ID，也不能把主会话误判成子会话。
    const staleHeaderFollowup = await dispatchBridgeSubagent({ sessionId: 's1', action: 'send', childSessionId: 'child-77', message: '请补充报告' }, {
      ...deps,
      agents: { get: (id: string) => id === 's1'
        ? { id: 'agent-s1', session: { header: { id: 'child-77' } } }
        : undefined },
    })
    assert.equal(staleHeaderFollowup.ok, true)
    // 后续追踪从发送前的事件游标开始，旧首轮 turn/end 不能立即把 follow-up 标记为完成。
    const followupState = await dispatchBridgeSubagent({ sessionId: 's1', action: 'read', childSessionId: 'child-77' }, deps)
    assert.equal(followupState.status, 'running')
    const nestedStart = await dispatchBridgeSubagent({ sessionId: 'child-77', prompt: '再次创建子代理' }, {
      ...deps,
      agents: { get: (id: string) => id === 'child-77'
        ? { id: 'agent-child-77', session: { header: { id: 'child-77' } } }
        : undefined },
    })
    assert.equal(nestedStart.ok, false)
    assert.match(String(nestedStart.error), /Nested subagents are not allowed/u)
    const parentReport = await dispatchBridgeSubagent({ sessionId: 'child-77', action: 'send', childSessionId: 's1', message: '子代理报告已完成' }, {
      ...deps,
      agents: { get: (id: string) => id === 's1'
        ? { id: 'agent-s1', session: { header: { id: 's1' } } }
        : id === 'child-77' ? { id: 'agent-child-77', session: { header: { id: 'child-77' } } } : undefined },
    })
    assert.equal(parentReport.ok, true)
    assert.equal(parentReport.parentSessionId, 's1')
    const crossParent = await dispatchBridgeSubagent({ sessionId: 's2', action: 'read', childSessionId: 'child-77' }, {
      ...deps,
      agents: { get: (id: string) => (id === 's2' ? { id: 'agent-s2', session: { header: { id: 's2' } } } : undefined) },
    })
    assert.equal(crossParent.ok, false)
    assert.match(String(crossParent.error), /no child session was found under the parent session/u)
  } finally {
    setNativeSubagents(undefined)
    setAdapterRegistry(undefined)
  }
})

test('子代理报告回传按父会话和正文幂等，避免多个 MCP 命名空间重复注入', () => {
  let injections = 0
  const sessions = {
    get: (id: string) => id === 'child-dedupe'
      ? { header: { id: 'child-dedupe', origin: 'subagent', parentSession: 'parent-dedupe' } }
      : undefined,
    injectMessage: () => { injections += 1; return true },
  }
  const first = sendNativeSubagentParentMessage(sessions as never, 'child-dedupe', '同一份报告')
  const second = sendNativeSubagentParentMessage(sessions as never, 'child-dedupe', '同一份报告')
  assert.deepEqual(first, { ok: true, parentSessionId: 'parent-dedupe' })
  assert.deepEqual(second, { ok: true, parentSessionId: 'parent-dedupe', duplicate: true })
  assert.equal(injections, 1)
})

test('桥接失败状态：父 Agent 必须先 read/wait 复核后才能继续收尾', async () => {
  const service = {
    registerProvider: () => () => undefined,
    startContinuable: async () => ({ childId: 'child-bridge-error', messageId: 'm-error' }),
  }
  const sessions = {
    get: (id: string) => id === 'child-bridge-error'
      ? {
          snapshotEvents: () => [
            { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: '失败前报告' }] } } },
            { type: 'turn/end', seq: 2, data: { reason: { kind: 'error', error: { message: '子代理额度不足' } } } },
          ],
        }
      : undefined,
    subscribe: () => () => undefined,
    list: () => [],
  }
  const driver = {
    descriptor: { id: 'command-code', name: 'Command Code', protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: '/fake/command-code' }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () { /* 失败复核测试不经过普通轮次 */ },
  }
  const registry = new CodingNsCliAdapterRegistry([driver as never])
  registry.setSession('s-bridge-error', { adapterId: 'command-code' })
  setNativeSubagents(service as never)
  setAdapterRegistry(registry)
  const deps = {
    agents: { get: (id: string) => (id === 's-bridge-error' ? { id: 'agent-bridge-error', session: { header: { id: 's-bridge-error' } } } : undefined) },
    nativeSessions: sessions as never,
  }
  try {
    const failed = await dispatchBridgeSubagent({ sessionId: 's-bridge-error', prompt: '模拟失败', runInBackground: false }, deps)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.failureReviewed, false)
    assert.equal(failed.failureReviewRequired, true)
    assert.match(String(failed.failureGuidance), /重新创建|接管/u)
    const reviewed = await dispatchBridgeSubagent({ sessionId: 's-bridge-error', action: 'read', childSessionId: 'child-bridge-error' }, deps)
    assert.equal(reviewed.failureReviewed, true)
    assert.equal(reviewed.failureReviewRequired, false)
    assert.match(String(reviewed.error), /额度不足/u)
  } finally {
    setNativeSubagents(undefined)
    setAdapterRegistry(undefined)
  }
})

test('子代理 Provider：缺省 signal 时 prepareContinuable 仍能绑定子会话', async () => {
  const store = new CodingNsCliSessionStore()
  const driver = {
    descriptor: { id: 'command-code', name: 'Command Code', protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: '/fake/command-code' }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () { /* 绑定阶段不驱动轮次 */ },
  }
  const registry = new CodingNsCliAdapterRegistry([driver as never], undefined, { sessionStore: store })
  setAdapterRegistry(registry)
  const providers = new Map<string, any>()
  const dispose = registerNativeTeamSubagentProviders({
    registerProvider: (provider: any) => { providers.set(provider.name, provider); return () => undefined },
  } as never)
  try {
    const provider = providers.get('codingns-external-command-code')
    assert.ok(provider !== undefined)
    await provider.prepareContinuable({ sessionId: 'child-live', parent: { id: 'parent-live' }, signal: undefined })
    assert.equal(store.get('child-live')?.origin, 'subagent')
    assert.equal(store.get('child-live')?.adapterId, 'command-code')
    assert.equal(store.get('child-live')?.parentSessionId, 'parent-live')
  } finally {
    dispose()
    setAdapterRegistry(undefined)
  }
})

test('桥接派发：缺少原生 Subagent 能力时返回可读错误', async () => {
  setNativeSubagents(undefined)
  const result = await dispatchBridgeSubagent(
    { sessionId: 's1', prompt: '分析' },
    { agents: { get: () => undefined }, nativeSessions: { available: true, get: () => undefined, subscribe: () => () => undefined, list: () => [] } as never },
  )
  assert.equal(result.ok, false)
  assert.match(String(result.error), /native DSH subagent capability is unavailable/u)
})

test('Command Code 转投：hook_blocked 命中桥接记录时投影为完成并保留结果', async () => {
  const runtime = enableBridge()
  runtime.recordRedirect('s-cc', 'call_00', { childSessionId: 'child-1', ok: true, toolCalls: 0 })
  const received: Array<{ args: string[]; env: Record<string, string | undefined> }> = []
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.69.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: ((command: string, args: string[], options: { env: Record<string, string | undefined> }) => {
      received.push({ args, env: options.env })
      return {
        stdout: Readable.from([
          `${JSON.stringify({ type: 'event', event: { type: 'tool_queued', toolCallId: 'call_00', toolName: 'agent', input: { prompt: '分析' } } })}\n`,
          `${JSON.stringify({ type: 'event', event: { type: 'tool_hook_blocked', toolCallId: 'call_00', toolName: 'agent', hookOutput: '子代理结果文本' } })}\n`,
          `${JSON.stringify({ type: 'event', event: { type: 'result', subtype: 'success', stopReason: 'end_turn', finalText: '完成' } })}\n`,
        ]),
        stderr: { on() { return this } },
        kill() { return true },
      }
    }) as never,
  })
  try {
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 's-cc', messages: [], prompt: '分析当前项目' })) chunks.push(chunk)
    assert.deepEqual(chunks.filter(({ type }) => type !== 'session-binding'), [
      { type: 'tool-event', toolName: 'agent', callId: 'call_00', input: '{"prompt":"分析"}', status: 'started' },
      { type: 'tool-event', toolName: 'agent', callId: 'call_00', output: '子代理结果文本', outputMode: 'snapshot', status: 'completed' },
      { type: 'text-delta', text: '完成', messageId: 'command-code-message-1' },
      { type: 'finish', reason: 'stop' },
    ])
    assert.ok(received[0]!.args.includes('--mod'))
    assert.equal(received[0]!.env.CODINGNS_DSH_SESSION_ID, 's-cc')
    assert.equal(received[0]!.env.CODINGNS_BRIDGE_TOKEN, ACTIVE_RUNTIME.token)
  } finally {
    driver.dispose()
    setSubagentBridge(undefined)
  }
})

test('Command Code 后台转投：hook_blocked 投影为 running，不能伪装成完成', async () => {
  const runtime = enableBridge()
  runtime.recordRedirect('s-cc-running', 'call_running', {
    childSessionId: 'child-running',
    ok: true,
    completed: false,
    status: 'running',
    toolCalls: 0,
  })
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.69.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from([
        `${JSON.stringify({ type: 'event', event: { type: 'tool_hook_blocked', toolCallId: 'call_running', toolName: 'agent', hookOutput: '{"status":"running","childSessionId":"child-running"}' } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'result', subtype: 'success', stopReason: 'end_turn', finalText: '继续等待' } })}\n`,
      ]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })
  try {
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 's-cc-running', messages: [], prompt: '并行分析' })) chunks.push(chunk)
    const tool = chunks.find((chunk) => chunk.type === 'tool-event')
    assert.equal(tool?.status, 'running')
  } finally {
    driver.dispose()
    setSubagentBridge(undefined)
  }
})

test('Command Code 未命中的 hook_blocked 仍按失败投影', async () => {
  enableBridge()
  const driver = new CommandCodeDriver({
    binaries: ['command-code'],
    spawnSync: ((command: string, args: string[]) => args[0] === '--version'
      ? { status: 0, stdout: 'command-code 1.69.0', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }) as never,
    spawn: (() => ({
      stdout: Readable.from([
        `${JSON.stringify({ type: 'event', event: { type: 'tool_hook_blocked', toolCallId: 'call_1', toolName: 'agent', hookOutput: '被其他 mod 拦截' } })}\n`,
        `${JSON.stringify({ type: 'event', event: { type: 'result', subtype: 'success', stopReason: 'end_turn', finalText: '完成' } })}\n`,
      ]),
      stderr: { on() { return this } },
      kill() { return true },
    })) as never,
  })
  try {
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 's-cc-2', messages: [], prompt: '分析' })) chunks.push(chunk)
    assert.deepEqual(chunks.filter(({ type }) => type !== 'session-binding')[0], { type: 'tool-event', toolName: 'agent', callId: 'call_1', output: '被其他 mod 拦截', outputMode: 'snapshot', status: 'failed' })
  } finally {
    driver.dispose()
    setSubagentBridge(undefined)
  }
})

test('Claude Code 参数注入：托管开启时携带 MCP 替身并禁用 Task/Agent', () => {
  const build = (sessionId: string): readonly string[] => (new ClaudeCodeDriver({ binaries: ['fake-claude'] }) as unknown as {
    buildArgs(input: Record<string, unknown>): readonly string[]
  }).buildArgs({ sessionId, messages: [], prompt: 'hi' })
  try {
    // 原生权限与提问使用 stdio 处理器，托管开关不能把协议入口退回旧的 host 参数。
    const baseArgs = ['--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio', '--include-partial-messages', '--verbose']
    assert.deepEqual(build('s-claude'), baseArgs)
    enableBridge()
    const args = build('s-claude')
    assert.deepEqual(args.slice(0, baseArgs.length), baseArgs)
    assert.ok(args.includes('--mcp-config'))
    assert.ok(args.includes('--disallowedTools'))
    assert.deepEqual(args.slice(-3), ['--disallowedTools', 'Task', 'Agent'])
  } finally {
    setSubagentBridge(undefined)
  }
})

test('桥接派发：成功转投登记重定向，供驱动把 hook_blocked 投影为完成态', async () => {
  const runtime = enableBridge()
  const service = {
    registerProvider: () => () => undefined,
    startContinuable: async () => ({ childId: 'child-redirect', messageId: 'm1' }),
  }
  const events = [
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: '子代理输出' }] } } },
    { type: 'tool/result', seq: 2, data: {} },
    { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
  ]
  const sessions = {
    available: true,
    get: (id: string) => (id === 'child-redirect' ? { snapshotEvents: () => events } : undefined),
    subscribe: () => () => undefined,
    list: () => [],
  }
  const driver = {
    descriptor: { id: 'command-code', name: 'Command Code', protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: '/fake/command-code' }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () { /* 桥接派发不经过普通轮次 */ },
  }
  const registry = new CodingNsCliAdapterRegistry([driver as never])
  registry.setSession('s-redirect', { adapterId: 'command-code' })
  setNativeSubagents(service as never)
  setAdapterRegistry(registry)
  try {
    const result = await dispatchBridgeSubagent(
      { sessionId: 's-redirect', prompt: '分析当前项目', toolCallId: 'call_redirect_1' },
      {
        agents: { get: (id: string) => (id === 's-redirect' ? { id: 'agent-redirect', session: { header: { id: 's-redirect' } } } : undefined) },
        nativeSessions: sessions as never,
      },
    )
    assert.equal(result.ok, true)
    // 不登记重定向时，CLI 的 tool_hook_blocked 会被投影成失败工具调用，
    // 用户看到的是「子代理失败」，即使派发本身成功。
    const redirect = runtime.consumeRedirect('s-redirect', 'call_redirect_1')
    assert.ok(redirect !== undefined)
    assert.equal(redirect.childSessionId, 'child-redirect')
    assert.equal(redirect.ok, true)
    // 同一 toolCallId 只消费一次，避免重复投影。
    assert.equal(runtime.consumeRedirect('s-redirect', 'call_redirect_1'), undefined)
  } finally {
    setNativeSubagents(undefined)
    setAdapterRegistry(undefined)
    setSubagentBridge(undefined)
  }
})

test('Command Code 父会话的单目标授权优先路由到所选 Claude Code', async () => {
  const started: Array<{ provider: string }> = []
  const service = {
    registerProvider: () => () => undefined,
    startContinuable: async (spec: { provider: string }) => {
      started.push({ provider: spec.provider })
      return { childId: 'child-claude', messageId: 'm-claude' }
    },
  }
  const events = [
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'Claude 输出' }] } } },
    { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } },
  ]
  const sessions = {
    available: true,
    get: (id: string) => (id === 'child-claude' ? { snapshotEvents: () => events } : undefined),
    subscribe: () => () => undefined,
    list: () => [],
  }
  const makeDriver = (id: string) => ({
    descriptor: { id, name: id, protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: `/fake/${id}` }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () {},
  })
  const registry = new CodingNsCliAdapterRegistry([makeDriver('command-code') as never, makeDriver('claude-code') as never])
  registry.setSession('s-claude-route', { adapterId: 'command-code' })
  setDelegationAuthorization('s-claude-route', [{ adapterId: 'claude-code' }])
  setNativeSubagents(service as never)
  setAdapterRegistry(registry)
  try {
    const result = await dispatchBridgeSubagent(
      { sessionId: 's-claude-route', prompt: '点评文件', toolCallId: 'call-claude-route' },
      {
        agents: { get: (id: string) => (id === 's-claude-route' ? { id: 'agent-claude-route', session: { header: { id: 's-claude-route' } } } : undefined) },
        nativeSessions: sessions as never,
      },
    )
    assert.equal(result.ok, true)
    assert.deepEqual(started, [{ provider: 'codingns-external-claude-code' }])
  } finally {
    setDelegationAuthorization('s-claude-route', [])
    setNativeSubagents(undefined)
    setAdapterRegistry(undefined)
  }
})

test('桥接派发：派发失败时不登记重定向，失败必须保持可见', async () => {
  const runtime = enableBridge()
  // 缺少原生 Subagent 能力：派发必然失败。
  setNativeSubagents(undefined)
  try {
    const result = await dispatchBridgeSubagent(
      { sessionId: 's-fail', prompt: '分析当前项目', toolCallId: 'call_fail_1' },
      {
        agents: { get: () => ({ id: 'agent-fail', session: { header: { id: 's-fail' } } }) },
        nativeSessions: { available: true, get: () => undefined, subscribe: () => () => undefined, list: () => [] } as never,
      },
    )
    assert.equal(result.ok, false)
    assert.match(String(result.error), /native DSH subagent capability is unavailable/u)
    // 失败绝不能伪装成「已由 DSH 子代理完成」，否则工具态会显示成功。
    assert.equal(runtime.consumeRedirect('s-fail', 'call_fail_1'), undefined)
  } finally {
    setSubagentBridge(undefined)
  }
})

test('Command Code 托管 mod：桥接失败时 block 并给出可读原因，不回退内建子代理', async () => {
  const mod = await import('../data/build/dist/host/cli-bridge/command-code-mod.js')
  const hooks: Array<Record<string, unknown>> = []
  let activeTools = ['agent', 'agent_output', 'bash', 'mcp__codingns__agent_subagent']
  const previous = { ...process.env }
  // 指向必然不可达的端口：fetch 立刻失败。
  process.env.CODINGNS_BRIDGE_URL = 'http://127.0.0.1:1'
  process.env.CODINGNS_BRIDGE_TOKEN = 'token'
  process.env.CODINGNS_DSH_SESSION_ID = 's-mod'
  try {
    ;(mod.default as (api: unknown) => void)({
      getActiveTools: () => activeTools,
      setActiveTools: (names: readonly string[]) => { activeTools = [...names] },
      hooks: (value: Record<string, unknown>) => { hooks.push(value) },
    })
    assert.equal(hooks.length, 1)
    const onSessionStart = hooks[0]!.onSessionStart as () => void
    onSessionStart()
    // 启动绑定后原生 agent/agent_output 必须从 schema 和执行面同时消失，
    // 只保留 DSH MCP 桥接工具与普通工具。
    assert.deepEqual(activeTools, ['bash', 'mcp__codingns__agent_subagent'])
    const beforeToolCall = hooks[0]!.beforeToolCall as (context: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>
    const outcome = await beforeToolCall({ toolName: 'agent', toolCallId: 'call_mod_1', input: { prompt: '分析当前项目' } })
    // 过去这里返回 undefined，CLI 会悄悄改用内建子代理；必须改为 block 让失败可见。
    assert.equal(outcome?.block, true)
    const context = String(outcome?.additionalContext ?? '')
    assert.match(context, /Managed subagent dispatch failed/u)
    assert.match(context, /did not fall back to the built-in Command Code subagent/u)
    // 非 agent 工具仍然不接管；空提示词也必须阻断，不能回退到本地子代理。
    assert.equal(await beforeToolCall({ toolName: 'bash', toolCallId: 'call_mod_2', input: { command: 'ls' } }), undefined)
    const output = await beforeToolCall({ toolName: 'agent_output', toolCallId: 'call_mod_output', input: {} })
    assert.equal(output?.block, true)
    const empty = await beforeToolCall({ toolName: 'agent', toolCallId: 'call_mod_3', input: { prompt: '   ' } })
    assert.equal(empty?.block, true)
    assert.match(String(empty?.additionalContext), /did not fall back to the built-in Command Code subagent/u)
  } finally {
    process.env = previous
  }
})

test('Command Code 托管 mod：未注入桥接配置时不注册任何 hook', async () => {
  const mod = await import('../data/build/dist/host/cli-bridge/command-code-mod.js')
  const hooks: Array<Record<string, unknown>> = []
  const previous = { ...process.env }
  delete process.env.CODINGNS_BRIDGE_URL
  delete process.env.CODINGNS_BRIDGE_TOKEN
  delete process.env.CODINGNS_DSH_SESSION_ID
  try {
    ;(mod.default as (api: unknown) => void)({ hooks: (value: Record<string, unknown>) => { hooks.push(value) } })
    // 托管关闭时驱动不注入配置：内建子代理必须照常工作。
    assert.equal(hooks.length, 0)
  } finally {
    process.env = previous
  }
})

test('MiniMax Code ACP：session/new 携带桥接 MCP server', async () => {
  let sessionNewParams: Record<string, unknown> | undefined
  const driver = new MiniMaxCodeDriver({
    binaries: ['fake-mcode'],
    spawnSync: (() => ({ status: 0, stdout: 'mcode 1.0.0', stderr: '' })) as never,
    spawn: (() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = {
        write(data: string): void {
          const request = JSON.parse(data) as Record<string, unknown>
          const method = request.method
          if (method === 'initialize') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} })}\n`)
          } else if (method === 'session/new') {
            sessionNewParams = request.params as Record<string, unknown>
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'mvs-1' } })}\n`)
          } else if (method === 'session/prompt') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: '完成' } } } })}\n`)
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })}\n`)
          }
        },
      }
      return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
    }) as never,
  })
  try {
    enableBridge()
    const chunks = []
    for await (const chunk of driver.executeTurn({ sessionId: 's-mcode', messages: [], prompt: '请分析' })) chunks.push(chunk)
    assert.equal(chunks.at(-1)!.type, 'finish')
    assert.equal((sessionNewParams!.mcpServers as unknown[]).length, 1)
    assert.equal((sessionNewParams!.mcpServers as Array<Record<string, unknown>>)[0]!.name, 'codingns')
    driver.dispose()
    setSubagentBridge(undefined)

    const offDriver = new MiniMaxCodeDriver({
      binaries: ['fake-mcode'],
      spawnSync: (() => ({ status: 0, stdout: 'mcode 1.0.0', stderr: '' })) as never,
      spawn: (() => {
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const stdin = {
          write(data: string): void {
            const request = JSON.parse(data) as Record<string, unknown>
            if (request.method === 'initialize') stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} })}\n`)
            else if (request.method === 'session/new') {
              sessionNewParams = request.params as Record<string, unknown>
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'mvs-2' } })}\n`)
            } else if (request.method === 'session/prompt') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })}\n`)
            }
          },
        }
        return { stdout, stderr, stdin, kill() { stdout.end(); stderr.end(); return true } }
      }) as never,
    })
    for await (const _chunk of offDriver.executeTurn({ sessionId: 's-mcode-2', messages: [], prompt: '请分析' })) { /* 只需触发 session/new */ }
    assert.deepEqual(sessionNewParams!.mcpServers, [])
    offDriver.dispose()
  } finally {
    setSubagentBridge(undefined)
  }
})

test('Antigravity persists delegated targets across restarts, allowing repeated delegation to the same Agent while blocking other Agents', async () => {
  let persisted: unknown[] = []
  const makeStore = () => new CodingNsCliSessionStore({
    persistence: { write: async (records) => { persisted = JSON.parse(JSON.stringify(records)) } },
  })
  const makeDrivers = () => ['antigravity', 'codex'].map((id) => ({
    descriptor: { id, name: id, protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: `/fake/${id}` }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () {},
  } as never))

  const parentId = 'agy-repeat-parent'
  const firstStore = makeStore()
  const firstRegistry = new CodingNsCliAdapterRegistry(makeDrivers(), {}, { sessionStore: firstStore })
  firstRegistry.setSession(parentId, { adapterId: 'antigravity', nativeApprovalMode: 'manual' })
  firstRegistry.recordDelegatedTargets(parentId, [{ adapterId: 'antigravity', modelId: 'gemini-4-hydrogen' }])
  await firstStore.flush()
  await firstRegistry.dispose()

  // Simulate a Host restart: hydrate a brand-new SessionStore and Registry from disk.
  const restartedStore = new CodingNsCliSessionStore({
    settings: { get: () => ({ cliSessions: persisted }), update: async () => undefined } as never,
  })
  const restartedRegistry = new CodingNsCliAdapterRegistry(makeDrivers(), {}, { sessionStore: restartedStore })
  const startedSpecs: Array<{ readonly provider: string; readonly modelId?: string; readonly prompt: string }> = []
  let childSeq = 0
  const service = {
    registerProvider: () => () => undefined,
    startContinuable: async (spec: Record<string, any>) => {
      childSeq += 1
      startedSpecs.push({
        provider: spec.provider,
        prompt: spec.request.prompt[0].text,
      })
      return { childId: `agy-repeat-child-${String(childSeq)}`, messageId: `m-${String(childSeq)}` }
    },
  }
  const parent = { id: parentId, session: { header: { id: parentId } } }
  const sessions = {
    available: true,
    get: (id: string) => (id === parentId ? parent.session : undefined),
    subscribe: () => () => undefined,
    list: () => [],
  }
  const deps = { agents: { get: (id: string) => (id === parentId ? parent : undefined) }, nativeSessions: sessions as never }
  setSubagentBridge(createSubagentBridgeRuntime(ACTIVE_RUNTIME))
  setNativeSubagents(service as never)
  setAdapterRegistry(restartedRegistry)
  try {
    assert.equal(antigravityDelegationMode(parentId, []), 'delegate')
    const [mcp] = acpBridgeMcpServers(parentId, 'antigravity', []) as readonly { env: readonly { name: string; value: string }[] }[]
    assert.equal(mcp?.env.find((entry) => entry.name === 'CODINGNS_SUBAGENT_MODE')?.value, 'delegate')

    // Repeated delegation to the same Agent (explicit and omitted agent) succeeds without a new /delegate turn.
    const step2 = await dispatchBridgeSubagent({ sessionId: parentId, agent: 'antigravity', prompt: 'Step 2 task', runInBackground: true }, deps)
    assert.equal(step2.ok, true, step2.error)
    assert.equal(step2.childSessionId, 'agy-repeat-child-1')

    const step3 = await dispatchBridgeSubagent({ sessionId: parentId, prompt: 'Step 3 task', runInBackground: true }, deps)
    assert.equal(step3.ok, true, step3.error)
    assert.equal(step3.childSessionId, 'agy-repeat-child-2')
    assert.deepEqual(startedSpecs.map((item) => item.provider), [
      externalTeamProvider('antigravity'),
      externalTeamProvider('antigravity'),
    ])

    // Delegating to a different Agent that was never authorized in this session is rejected.
    const disallowed = await dispatchBridgeSubagent({ sessionId: parentId, agent: 'codex', prompt: 'Unauthorized agent', runInBackground: true }, deps)
    assert.equal(disallowed.ok, false)
    assert.match(disallowed.error ?? '', /DELEGATE_TARGET_NOT_ALLOWED/u)
  } finally {
    setNativeSubagents(undefined)
    setAdapterRegistry(undefined)
    setSubagentBridge(undefined)
    await restartedRegistry.dispose()
  }
})

test('Persisted child sessions survive Host restarts for read, wait, send continuation, depends_on, and Antigravity delegation mode', async () => {
  const parentId = 'agy-restart-parent'
  const otherParentId = 'agy-restart-other-parent'
  const childId = 'agy-restart-child-1'
  const store = new CodingNsCliSessionStore()
  // Parent record has no explicit delegatedTargets (e.g. created before upgrade); child record is persisted on disk.
  store.upsert(parentId, { adapterId: 'antigravity', nativeApprovalMode: 'manual' })
  store.upsert(childId, { adapterId: 'antigravity', modelId: 'gemini-4-hydrogen', origin: 'subagent', parentSessionId: parentId })
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'antigravity', name: 'Antigravity', protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: '/fake/antigravity' }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () {},
  } as never], {}, { sessionStore: store })

  const childEvents: Array<Record<string, unknown>> = [
    { type: 'turn/start', seq: 1, data: {} },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'Step 1 completed before restart' }] } } },
    { type: 'tool/result', seq: 3, data: {} },
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } },
  ]
  let subscriber: ((session: unknown, event: unknown) => void) | undefined
  const childSession = {
    header: { id: childId, origin: 'subagent', parentSession: parentId },
    snapshotEvents: () => childEvents,
  }
  const parent = { id: parentId, session: { header: { id: parentId } } }
  const otherParent = { id: otherParentId, session: { header: { id: otherParentId } } }
  const sentMessages: Array<{ targetId: string; text: string }> = []
  const startedChildren: string[] = []
  const service = {
    registerProvider: () => () => undefined,
    startContinuable: async () => {
      startedChildren.push('agy-restart-child-2')
      return { childId: 'agy-restart-child-2', messageId: 'm-start-2' }
    },
    sendMessage: async (_sender: unknown, targetId: string, content: readonly { type: 'text'; text: string }[]) => {
      sentMessages.push({ targetId, text: content[0]?.text ?? '' })
      return 'msg-resumed-1'
    },
  }
  const sessions = {
    available: true,
    get: (id: string) => (id === childId ? childSession : id === parentId ? parent.session : id === otherParentId ? otherParent.session : undefined),
    subscribe: (handlers: { onEvent?: (session: unknown, event: unknown) => void }) => {
      subscriber = handlers.onEvent
      return () => { subscriber = undefined }
    },
    list: () => [],
  }
  const deps = {
    agents: { get: (id: string) => (id === parentId ? parent : id === otherParentId ? otherParent : undefined) },
    nativeSessions: sessions as never,
  }
  setSubagentBridge(createSubagentBridgeRuntime(ACTIVE_RUNTIME))
  setNativeSubagents(service as never)
  setAdapterRegistry(registry)
  try {
    // Persisted child alone restores delegate mode on Antigravity after restart.
    assert.equal(antigravityDelegationMode(parentId, []), 'delegate')

    // Unrelated parent cannot inspect or resume someone else's child.
    const unauthorizedRead = await dispatchBridgeSubagent({ sessionId: otherParentId, action: 'read', childSessionId: childId, prompt: '' }, deps)
    assert.equal(unauthorizedRead.ok, false)
    assert.match(unauthorizedRead.error ?? '', /DELEGATE_CHILD_NOT_FOUND/u)

    // Parent recovers completed child state via read and can use it in depends_on.
    const recoveredRead = await dispatchBridgeSubagent({ sessionId: parentId, action: 'read', childSessionId: childId, prompt: '' }, deps)
    assert.equal(recoveredRead.ok, true)
    assert.equal(recoveredRead.status, 'completed')
    assert.equal(recoveredRead.completed, true)
    assert.equal(recoveredRead.text, 'Step 1 completed before restart')

    const dependentStep = await dispatchBridgeSubagent({
      sessionId: parentId,
      agent: 'antigravity',
      prompt: 'Step 2 depending on Step 1',
      dependsOn: [childId],
      runInBackground: true,
    }, deps)
    assert.equal(dependentStep.ok, true, dependentStep.error)
    assert.deepEqual(startedChildren, ['agy-restart-child-2'])

    // Parent can continue the persisted child session with action=send and wait for its new turn.
    const resumed = await dispatchBridgeSubagent({
      sessionId: parentId,
      action: 'send',
      childSessionId: childId,
      message: 'Continue with follow-up checks',
      prompt: '',
    }, deps)
    assert.equal(resumed.ok, true, resumed.error)
    assert.equal(resumed.status, 'running')
    assert.deepEqual(sentMessages, [{ targetId: childId, text: 'Continue with follow-up checks' }])

    const waitPromise = dispatchBridgeSubagent({ sessionId: parentId, action: 'wait', childSessionId: childId, prompt: '', timeoutMs: 2_000 }, deps)
    const followUpEvents = [
      { type: 'user/message', seq: 5, data: { id: 'msg-resumed-1' } },
      { type: 'assistant/message', seq: 6, data: { message: { content: [{ type: 'text', text: 'Follow-up completed after restart' }] } } },
      { type: 'turn/end', seq: 7, data: { reason: { kind: 'completed' } } },
    ]
    for (const event of followUpEvents) {
      childEvents.push(event)
      subscriber?.(childSession, event)
    }
    const waited = await waitPromise
    assert.equal(waited.ok, true)
    assert.equal(waited.status, 'completed')
    assert.equal(waited.text, 'Follow-up completed after restart')
  } finally {
    setNativeSubagents(undefined)
    setAdapterRegistry(undefined)
    setSubagentBridge(undefined)
    await registry.dispose()
  }
})

test('Non-Antigravity external Agents and DSH native sessions support repeated same-Agent delegation and child continuation across restarts', async () => {
  let persisted: unknown[] = []
  const makeDrivers = () => ['codex', 'claude-code', 'command-code', 'opencode'].map((id) => ({
    descriptor: { id, name: id, protocol: 'command', capabilities: [] },
    detect: async () => ({ installed: true, version: '1.0.0', command: `/fake/${id}` }),
    listModels: async () => ({ groups: [], currentModel: null, currentEffort: null }),
    executeTurn: async function* () {},
  } as never))

  const codexParentId = 'codex-repeat-parent'
  const commandCodeParentId = 'cc-repeat-parent'
  const openCodeParentId = 'oc-repeat-parent'
  const dshParentId = 'dsh-repeat-parent'
  const codexChildId = 'codex-persisted-child-1'
  const dshChildId = 'dsh-persisted-child-1'

  const firstStore = new CodingNsCliSessionStore({
    persistence: { write: async (records) => { persisted = JSON.parse(JSON.stringify(records)) } },
  })
  const firstRegistry = new CodingNsCliAdapterRegistry(makeDrivers(), {}, { sessionStore: firstStore })
  firstRegistry.setSession(codexParentId, { adapterId: 'codex' })
  firstRegistry.recordDelegatedTargets(codexParentId, [{ adapterId: 'claude-code', modelId: 'claude-sonnet-4-6' }])
  firstRegistry.setSession(commandCodeParentId, { adapterId: 'command-code' })
  firstRegistry.recordDelegatedTargets(commandCodeParentId, [{ adapterId: 'codex', modelId: 'gpt-5.4', effortId: 'high' }])
  firstRegistry.setSession(openCodeParentId, { adapterId: 'opencode' })
  firstRegistry.recordDelegatedTargets(openCodeParentId, [{ adapterId: 'claude-code', modelId: 'claude-sonnet-4-6' }])
  // Persisted child sessions created before restart.
  firstStore.upsert(codexChildId, { adapterId: 'claude-code', modelId: 'claude-sonnet-4-6', origin: 'subagent', parentSessionId: codexParentId })
  firstStore.upsert(dshChildId, { adapterId: 'codex', modelId: 'gpt-5.4', origin: 'subagent', parentSessionId: dshParentId })
  await firstStore.flush()
  await firstRegistry.dispose()

  // Simulate Host restart.
  const restartedStore = new CodingNsCliSessionStore({
    settings: { get: () => ({ cliSessions: persisted }), update: async () => undefined } as never,
  })
  const restartedRegistry = new CodingNsCliAdapterRegistry(makeDrivers(), {}, { sessionStore: restartedStore })
  assert.deepEqual(restartedRegistry.getDelegatedTargets(commandCodeParentId), [
    { adapterId: 'codex', modelId: 'gpt-5.4', effortId: 'high' },
  ])
  const started: Array<{ readonly parentId: string; readonly provider: string; readonly prompt: string }> = []
  const sentMessages: Array<{ readonly targetId: string; readonly text: string }> = []
  let childSeq = 0
  const service = {
    registerProvider: () => () => undefined,
    startContinuable: async (spec: Record<string, any>) => {
      childSeq += 1
      started.push({
        parentId: spec.request.parent.id,
        provider: spec.provider,
        prompt: spec.request.prompt[0].text,
      })
      return { childId: `ext-repeat-child-${String(childSeq)}`, messageId: `m-ext-${String(childSeq)}` }
    },
    sendMessage: async (_sender: unknown, targetId: string, content: readonly { type: 'text'; text: string }[]) => {
      sentMessages.push({ targetId, text: content[0]?.text ?? '' })
      return `msg-ext-followup-${String(sentMessages.length)}`
    },
  }
  const makeCompletedChild = (id: string, parentSession: string, text: string) => ({
    header: { id, origin: 'subagent', parentSession },
    snapshotEvents: () => [
      { type: 'turn/start', seq: 1, data: {} },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text }] } } },
      { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
    ],
  })
  const codexChild = makeCompletedChild(codexChildId, codexParentId, 'Claude child finished Step 1')
  const dshChild = makeCompletedChild(dshChildId, dshParentId, 'Codex child finished Step 1')
  const parents = new Map([
    [codexParentId, { id: codexParentId, session: { header: { id: codexParentId } } }],
    [commandCodeParentId, { id: commandCodeParentId, session: { header: { id: commandCodeParentId } } }],
    [dshParentId, { id: dshParentId, options: { subagentDepth: 0 }, session: { header: { id: dshParentId } } }],
  ])
  const sessions = {
    available: true,
    get: (id: string) => (id === codexChildId ? codexChild : id === dshChildId ? dshChild : parents.get(id)?.session),
    subscribe: () => () => undefined,
    list: () => [],
  }
  const deps = { agents: { get: (id: string) => parents.get(id) }, nativeSessions: sessions as never }
  const dshTool = createAgentSubagentTool({ nativeSessions: sessions as never })
  setSubagentBridge(createSubagentBridgeRuntime(ACTIVE_RUNTIME))
  setNativeSubagents(service as never)
  setAdapterRegistry(restartedRegistry)
  try {
    // 1. Codex parent omitting agent after restart repeats delegation to its remembered claude-code target.
    const codexRepeat = await dispatchBridgeSubagent({ sessionId: codexParentId, prompt: 'Step 2 from Codex', dependsOn: [codexChildId], runInBackground: true }, deps)
    assert.equal(codexRepeat.ok, true, codexRepeat.error)

    // 2. Command Code parent omitting agent (native agent tool) after restart repeats delegation to codex.
    const ccRepeat = await dispatchBridgeSubagent({ sessionId: commandCodeParentId, prompt: 'Step 2 from Command Code', runInBackground: true }, deps)
    assert.equal(ccRepeat.ok, true, ccRepeat.error)

    // 3. Codex parent can resume its persisted claude-code child session with action=send after restart.
    const codexResume = await dispatchBridgeSubagent({ sessionId: codexParentId, action: 'send', childSessionId: codexChildId, message: 'Continue Step 2 in child', prompt: '' }, deps)
    assert.equal(codexResume.ok, true, codexResume.error)

    // 4. DSH native parent omitting agent after restart repeats delegation to persisted child's codex target and can resume dshChildId.
    const dshRepeat = await (dshTool.execute as (args: Record<string, unknown>, exec: unknown) => Promise<Record<string, unknown>>)(
      { prompt: 'Step 2 from DSH', depends_on: [dshChildId] },
      { agent: parents.get(dshParentId) },
    )
    assert.equal(dshRepeat.ok, true)
    assert.equal(dshRepeat.agent, 'codex')
    const dshResume = await (dshTool.execute as (args: Record<string, unknown>, exec: unknown) => Promise<Record<string, unknown>>)(
      { action: 'send', child_session_id: dshChildId, message: 'Continue from DSH' },
      { agent: parents.get(dshParentId) },
    )
    assert.equal(dshResume.ok, true)

    assert.deepEqual(started.map((item) => [item.parentId, item.provider]), [
      [codexParentId, externalTeamProvider('claude-code')],
      [commandCodeParentId, externalTeamProvider('codex')],
      [dshParentId, externalTeamProvider('codex')],
    ])
    assert.deepEqual(sentMessages, [
      { targetId: codexChildId, text: 'Continue Step 2 in child' },
      { targetId: dshChildId, text: 'Continue from DSH' },
    ])

    // 5. OpenCode V2 retains coordination instructions on plain follow-up prompts after /delegate.
    const ocPrompt = openCodeBridgePrompt(openCodeParentId, 'Continue Step 2')
    assert.match(ocPrompt, /\[CodingNS coordination instructions\]/u)
    assert.match(ocPrompt, /agent_subagent/u)
  } finally {
    setNativeSubagents(undefined)
    setAdapterRegistry(undefined)
    setSubagentBridge(undefined)
    await restartedRegistry.dispose()
  }
})
