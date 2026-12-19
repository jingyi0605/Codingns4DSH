import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { TerminalBridgeExecutor } from '../src/host/terminal/terminal-bridge-executor.js'
import { resolveTerminalAgentAccess, terminalAccessRefusal } from '../src/host/terminal/terminal-agent-access.js'
import { getTerminalBridge, setTerminalBridge } from '../src/host/cli-bridge/terminal-bridge-holder.js'
import { setSubagentBridge } from '../src/host/cli-bridge/bridge-holder.js'
import { startSubagentBridgeServer } from '../src/host/cli-bridge/bridge-server.js'
import {
  bridgeMcpEntryPath,
  claudeBridgeArgs,
  codexBridgeDeveloperInstructions,
  piBridgeArgs,
  terminalBridgeActive,
} from '../src/host/cli-bridge/injections.js'
import { createPiBridgeExtension } from '../src/host/cli-bridge/pi-extension.js'
import codingNsSubagentMod from '../src/host/cli-bridge/command-code-mod.js'
import { TERMINAL_BRIDGE_TOOL_SCHEMAS } from '../src/shared/contracts/terminal-bridge.js'

const MOCK_TYPEBOX = { Type: new Proxy({}, { get: () => (...args: unknown[]) => args[0] ?? {} }) }

function fakeProcesses(calls: unknown[][]) {
  return {
    listWorkspaceTerminalsForSession: (workspaceId: string, sessionId: string) => {
      calls.push(['list', workspaceId, sessionId])
      return workspaceId === 'workspace-a'
        ? [{ id: 'term-1', title: 'zsh', state: 'running', origin: 'manual', cwd: '/work/a' }]
        : []
    },
    async readSessionTerminalOutput(workspaceId: string, sessionId: string, terminalId: string, limit: number) {
      calls.push(['read', workspaceId, sessionId, terminalId, limit])
      return { text: 'PING ok', truncated: false }
    },
    async writeSessionTerminalInput(workspaceId: string, sessionId: string, terminalId: string, data: string) {
      calls.push(['write', workspaceId, sessionId, terminalId, data])
    },
  } as never
}

function executor(access: 'none' | 'read' | 'write', calls: unknown[][] = []) {
  return new TerminalBridgeExecutor({
    processes: fakeProcesses(calls),
    resolveWorkspaceId: (sessionId) => sessionId === 'session-a' ? 'workspace-a' : undefined,
    access: () => access,
  })
}

test('Agent 终端权限：设置读不到时回退只读，只接受 none / read / write', () => {
  assert.equal(resolveTerminalAgentAccess(undefined), 'read')
  assert.equal(resolveTerminalAgentAccess({ get: () => { throw new Error('boom') } }), 'read')
  assert.equal(resolveTerminalAgentAccess({ get: () => ({ terminalEnhancement: { agentAccess: 'admin' } }) }), 'read')
  assert.equal(resolveTerminalAgentAccess({ get: () => ({ terminalEnhancement: { agentAccess: 'write' } }) }), 'write')
  assert.equal(terminalAccessRefusal('none', 'read')?.code, 'WORKSPACE_MCP_TERMINAL_ACCESS_DISABLED')
  assert.equal(terminalAccessRefusal('read', 'write')?.code, 'WORKSPACE_MCP_TERMINAL_READ_ONLY')
  assert.equal(terminalAccessRefusal('write', 'write'), undefined)
})

test('外部 Agent 终端工具：按会话解析工作区，权限逐次检查', async () => {
  const calls: unknown[][] = []
  const read = executor('read', calls)
  const listed = await read.execute({ sessionId: 'session-a', toolName: 'terminal_list', args: {} })
  assert.deepEqual(listed, { ok: true, terminals: [{ terminalId: 'term-1', title: 'zsh', state: 'running', origin: 'manual', cwd: '/work/a' }], hasMore: false })
  const output = await read.execute({ sessionId: 'session-a', toolName: 'terminal_read', args: { terminalId: 'term-1', limitBytes: 100 } })
  assert.deepEqual(output, { ok: true, terminalId: 'term-1', data: 'PING ok', truncated: false })
  const refused = await read.execute({ sessionId: 'session-a', toolName: 'terminal_write', args: { terminalId: 'term-1', data: 'ls\r' } })
  assert.equal(refused.errorCode, 'WORKSPACE_MCP_TERMINAL_READ_ONLY')
  assert.deepEqual(calls.map((call) => call[0]), ['list', 'read'])

  const writeCalls: unknown[][] = []
  const written = await executor('write', writeCalls).execute({ sessionId: 'session-a', toolName: 'terminal_write', args: { terminalId: 'term-1', data: 'ls\r' } })
  assert.deepEqual(written, { ok: true, terminalId: 'term-1', accepted: true })
  assert.deepEqual(writeCalls, [['write', 'workspace-a', 'session-a', 'term-1', 'ls\r']])

  for (const toolName of ['terminal_list', 'terminal_read', 'terminal_write'] as const) {
    const denied = await executor('none').execute({ sessionId: 'session-a', toolName, args: { terminalId: 'term-1', data: 'x' } })
    assert.equal(denied.errorCode, 'WORKSPACE_MCP_TERMINAL_ACCESS_DISABLED', toolName)
  }
  assert.equal(executor('none').available(), false)
  assert.equal(executor('read').available(), true)
})

test('外部 Agent 终端工具：未知会话、非法参数和过大输入返回结构化错误', async () => {
  const write = executor('write')
  assert.equal((await write.execute({ sessionId: 'session-x', toolName: 'terminal_list', args: {} })).errorCode, 'TERMINAL_WORKSPACE_UNAVAILABLE')
  assert.equal((await write.execute({ sessionId: 'session-a', toolName: 'terminal_read', args: {} })).errorCode, 'TERMINAL_INVALID_INPUT')
  assert.equal((await write.execute({ sessionId: 'session-a', toolName: 'terminal_read', args: { terminalId: 'term-1', limitBytes: 0 } })).errorCode, 'TERMINAL_INVALID_INPUT')
  assert.equal((await write.execute({ sessionId: 'session-a', toolName: 'terminal_write', args: { terminalId: 'term-1', data: '' } })).errorCode, 'TERMINAL_INVALID_INPUT')
  assert.equal((await write.execute({ sessionId: 'session-a', toolName: 'terminal_write', args: { terminalId: 'term-1', data: 'x'.repeat(16 * 1024 + 1) } })).errorCode, 'TERMINAL_INPUT_TOO_LARGE')
})

test('CLI bridge 把终端工具交给各类外部 Agent：路由、注入、Pi、Command Code 和 MCP stdio', async () => {
  const previousEnv = { ...process.env }
  let bridgeServer: Awaited<ReturnType<typeof startSubagentBridgeServer>> | undefined
  let access: 'none' | 'read' | 'write' = 'read'
  const calls: unknown[][] = []
  try {
    setTerminalBridge(new TerminalBridgeExecutor({
      processes: fakeProcesses(calls),
      resolveWorkspaceId: (sessionId) => sessionId.startsWith('sess') ? 'workspace-a' : undefined,
      access: () => access,
    }))
    bridgeServer = await startSubagentBridgeServer({ dispatch: async () => ({ ok: true, text: 'ok' }), subagentEnabled: false })
    setSubagentBridge(bridgeServer.runtime)
    const base = bridgeServer.runtime.baseUrl
    const token = bridgeServer.runtime.token

    // 注入：只读和可读可写时暴露工具，禁止时整组隐藏。
    assert.equal(terminalBridgeActive('sess-1'), true)
    assert.match(claudeBridgeArgs('sess-1', 'claude-code').join(' '), /mcp__codingns__terminal_read/u)
    assert.match(codexBridgeDeveloperInstructions('sess-1') ?? '', /codingns\.terminal_list/u)
    assert.match(piBridgeArgs('sess-1').join(' '), /terminal_list/u)
    assert.match(codexBridgeDeveloperInstructions('sess-1') ?? '', /Do not use desktop or Computer Use tools/u)

    // HTTP 路由：未授权 401，未知工具 400，正常调用 200。
    const post = (headers: Record<string, string>, body: unknown) => fetch(`${base}/v1/terminal`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    assert.equal((await post({}, { sessionId: 'sess-1', toolName: 'terminal_list', args: {} })).status, 401)
    assert.equal((await post({ authorization: `Bearer ${token}` }, { sessionId: 'sess-1', toolName: 'terminal_open', args: {} })).status, 400)
    const listed = await (await post({ authorization: `Bearer ${token}` }, { sessionId: 'sess-1', adapterId: 'antigravity', toolName: 'terminal_list', args: {} })).json() as { ok: boolean; terminals: { terminalId: string }[] }
    assert.equal(listed.ok, true)
    assert.equal(listed.terminals[0]?.terminalId, 'term-1')

    // Pi 扩展
    const piTools = new Map<string, { execute: (id: string, input: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }> }>()
    createPiBridgeExtension({ registerTool: (tool) => { piTools.set(tool.name, tool as never) } }, MOCK_TYPEBOX as never, {
      environment: { CODINGNS_TERMINAL_ENABLED: '1', CODINGNS_BRIDGE_URL: base, CODINGNS_BRIDGE_TOKEN: token, CODINGNS_DSH_SESSION_ID: 'sess-pi', CODINGNS_ADAPTER_ID: 'pi' },
    })
    assert.deepEqual([...piTools.keys()].sort(), ['terminal_list', 'terminal_read', 'terminal_write'])
    assert.match((await piTools.get('terminal_read')!.execute('c1', { terminalId: 'term-1' })).content[0]!.text, /PING ok/u)
    const piWrite = await piTools.get('terminal_write')!.execute('c2', { terminalId: 'term-1', data: 'ls\r' })
    assert.equal(piWrite.isError, true)
    assert.match(piWrite.content[0]!.text, /WORKSPACE_MCP_TERMINAL_READ_ONLY/u)

    // Command Code mod
    Object.assign(process.env, { CODINGNS_TERMINAL_ENABLED: '1', CODINGNS_BRIDGE_URL: base, CODINGNS_BRIDGE_TOKEN: token, CODINGNS_DSH_SESSION_ID: 'sess-cc', CODINGNS_ADAPTER_ID: 'command-code' })
    delete process.env.CODINGNS_SUBAGENT_BRIDGE
    delete process.env.CODINGNS_DISABLE_NATIVE_AGENT
    const modTools = new Map<string, { run: (ctx: { input: unknown }) => Promise<{ ok: boolean; content?: readonly { text: string }[] }> }>()
    codingNsSubagentMod({ addTool: (tool) => { modTools.set(tool.schema.name, tool) }, hooks: () => undefined })
    assert.deepEqual([...modTools.keys()].sort(), ['terminal_list', 'terminal_read', 'terminal_write'])
    const ccList = await modTools.get('terminal_list')!.run({ input: {} })
    assert.equal(ccList.ok, true)
    assert.match(ccList.content?.[0]?.text ?? '', /term-1/u)

    // MCP stdio（Antigravity、Codex、Claude 等走这条）
    const child = spawn(process.execPath, [bridgeMcpEntryPath()], {
      env: { ...previousEnv, CODINGNS_TERMINAL_ENABLED: '1', CODINGNS_BRIDGE_URL: base, CODINGNS_BRIDGE_TOKEN: token, CODINGNS_DSH_SESSION_ID: 'sess-mcp', CODINGNS_ADAPTER_ID: 'antigravity' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    try {
      const lines: Record<string, unknown>[] = []
      let buffer = ''
      child.stdout.setEncoding('utf8')
      const waitFor = (id: number): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for MCP response ${id}`)), 5_000)
        const onData = (chunk: string): void => {
          buffer += chunk
          for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
            const line = buffer.slice(0, index).trim()
            buffer = buffer.slice(index + 1)
            if (line === '') continue
            const parsed = JSON.parse(line) as Record<string, unknown>
            lines.push(parsed)
            if (parsed.id === id) { clearTimeout(timer); child.stdout.off('data', onData); resolve(parsed); return }
          }
        }
        child.stdout.on('data', onData)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
      const tools = ((await waitFor(1)).result as { tools: { name: string }[] }).tools.map((tool) => tool.name)
      assert.deepEqual(tools, TERMINAL_BRIDGE_TOOL_SCHEMAS.map((schema) => schema.name))
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'terminal_read', arguments: { terminalId: 'term-1' } } })}\n`)
      const result = (await waitFor(2)).result as { content: { text: string }[]; isError?: boolean }
      assert.notEqual(result.isError, true)
      assert.match(result.content[0]!.text, /PING ok/u)
    } finally {
      child.kill()
    }

    // 用户把权限改成"禁止"：新会话不再暴露工具，已启动的会话调用时被拒绝。
    access = 'none'
    assert.equal(terminalBridgeActive('sess-1'), false)
    assert.doesNotMatch(claudeBridgeArgs('sess-1', 'claude-code').join(' '), /terminal_/u)
    const denied = await (await post({ authorization: `Bearer ${token}` }, { sessionId: 'sess-1', toolName: 'terminal_list', args: {} })).json() as { ok: boolean; errorCode: string }
    assert.equal(denied.ok, false)
    assert.equal(denied.errorCode, 'WORKSPACE_MCP_TERMINAL_ACCESS_DISABLED')
  } finally {
    setTerminalBridge(undefined)
    setSubagentBridge(undefined)
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key]
    Object.assign(process.env, previousEnv)
    await bridgeServer?.close()
  }
  assert.equal(getTerminalBridge(), undefined)
})
