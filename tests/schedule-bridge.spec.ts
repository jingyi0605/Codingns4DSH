import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { createDshCapabilityRegistry } from '../data/build/dist/dsh-capabilities/routes.js'
import { createScheduleAdapter } from '../data/build/dist/dsh-capabilities/host/schedule-adapter.js'
import { startSubagentBridgeServer } from '../data/build/dist/host/cli-bridge/bridge-server.js'
import { setSubagentBridge } from '../data/build/dist/host/cli-bridge/bridge-holder.js'
import { ScheduleBridge } from '../data/build/dist/host/cli-bridge/schedule-dispatch.js'
import { acpBridgeMcpServers, claudeBridgeArgs, codexBridgeArgs, codexBridgeDeveloperInstructions, commandCodeNativeAgentEnvironment, piBridgeEnvironment, zcodeBridgeMcpServers } from '../data/build/dist/host/cli-bridge/injections.js'
import { createPiBridgeExtension } from '../data/build/dist/host/cli-bridge/pi-extension.js'
import commandMod from '../data/build/dist/host/cli-bridge/command-code-mod.js'

const names = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
const signal = new AbortController().signal
const root = (id: string) => ({ session: { id, header: {} }, options: {} })
const request = { toolName: 'schedule_edit', args: { id: 'task', action: 'update', active: false, expectedUpdatedAt: 'rev' } }

function fixture() {
  const agents = new Map(['a', 'b'].map(id => [id, root(id)]))
  const tools = [...names, 'bash', 'schedule_other'].map(name => ({
    name, description: name, parameters: { type: 'object', properties: { custom: { type: 'string' } } },
    guidance: { text: 'Explicit authorization required.' },
  }))
  const calls: unknown[] = []
  const context = {
    agents, schedule: {},
    tools: {
      getAll: () => tools,
      async execute({ agent, calls: [call], signal, toolStep }: any) {
        signal.throwIfAborted()
        const tool = tools.find(t => t.name === call.name)
        assert.equal(toolStep.declares(tool), true)
        assert.equal(toolStep.declares({ ...tool }), false)
        const args = JSON.parse(call.arguments)
        calls.push([agent.session.id, call.name, args])
        const text = args.id === 'deny' ? 'APPROVAL_REJECTED' : JSON.stringify(args.id === 'conflict'
          ? { id: args.id, code: 'schedule_conflict' } : { id: 'task', status: 'paused' })
        return { results: [{ result: { content: [{ type: 'text', text }], isError: args.id === 'deny', value: 'host-only' } }] }
      },
    },
  }
  const adapter = createScheduleAdapter(agents, context.tools, context.schedule)!
  return { context, adapter, agents, tools, calls }
}

test('native Schedule requires the Host service and a declared root Agent tool', () => {
  const { context, adapter, tools, agents } = fixture()
  const capability = (version: string, scope: unknown) => createDshCapabilityRegistry(version, 'host', scope)
    .getProfile(scope).capabilities.get('session.external-schedule')?.status
  assert.equal(capability('0.3.0-rc.5', context), 'ready')
  assert.equal(capability('0.3.0-rc.5', { ...context, schedule: undefined }), 'unavailable')
  assert.equal(capability('0.2.2-rc.5', context), 'unavailable')
  const bridge = new ScheduleBridge()
  for (const declarations of [undefined, [], [{ name: 'schedule_other' }], [{ name: 'bash' }]]) {
    assert.equal(bridge.bind(adapter, 'a', 'codex', declarations, signal), undefined)
  }
  for (const header of [{ origin: 'subagent' }, { delegationDepth: 1 }]) {
    agents.set('a', { session: { id: 'a', header }, options: {} })
    assert.equal(bridge.bind(adapter, 'a', 'codex', tools, signal), undefined)
  }
  agents.set('a', { ...root('a'), options: { subagentDepth: 1 } })
  assert.equal(bridge.bind(adapter, 'a', 'codex', tools, signal), undefined)
})

test('Schedule execution pins the scoped definition and forwards only rendered results to the caller', async () => {
  const { adapter, tools, agents, calls } = fixture()
  const bridge = new ScheduleBridge()
  const release = bridge.bind(adapter, 'a', 'codex', tools, signal)!
  const token = bridge.get('a')!.token
  const run = bridge.authorize(token)!
  assert.deepEqual(bridge.get('a')!.schemas.map(t => t.name), names)
  assert.equal((await run({ ...request, toolName: 'bash' }, signal)).ok, false)
  assert.equal((await run(request, AbortSignal.abort())).ok, false)
  assert.deepEqual(calls, [])
  assert.deepEqual(await run({ ...request, sessionId: 'b' }, signal), { ok: true, text: '{"id":"task","status":"paused"}' })
  assert.deepEqual(calls, [['a', request.toolName, request.args]])
  assert.equal((await run({ toolName: 'schedule_view', args: { id: 'deny' } }, signal)).ok, false)
  assert.equal((await run({ ...request, args: { ...request.args, id: 'conflict' } }, signal)).ok, false)
  const secondRelease = bridge.bind(adapter, 'a', 'codex', tools, signal)!
  release()
  assert.equal(bridge.get('a')!.token, token)
  assert.equal((await run(request, signal)).ok, false)
  bridge.bind(adapter, 'b', 'codex', tools, signal)
  assert.notEqual(bridge.get('b')!.token, token)
  tools[3] = { ...tools[3]! }
  assert.equal((await bridge.authorize(token)!(request, signal)).ok, false)
  secondRelease()
  assert.equal(bridge.authorize(token), undefined)
  bridge.bind(adapter, 'a', 'codex', [tools[1]], signal)
  const limited = bridge.get('a')!.token
  assert.notEqual(limited, token)
  assert.equal((await bridge.authorize(limited)!(request, signal)).ok, false)
  agents.set('a', root('a'))
  assert.equal((await bridge.authorize(limited)!({ toolName: 'schedule_list', args: {} }, signal)).ok, false)
  assert.equal(calls.length, 3)
  bridge.clear()
  assert.equal(bridge.authorize(limited), undefined)
})

test('MCP stdio discovers the Host schema, preserves conflicts, and loses access on step completion', { timeout: 15000 }, async t => {
  const { adapter, tools, calls } = fixture()
  const host = await startSubagentBridgeServer({ subagentEnabled: false, dispatch: async () => assert.fail('Unexpected delegation') })
  setSubagentBridge(host.runtime)
  t.after(async () => { setSubagentBridge(undefined); await host.close() })
  const release = host.runtime.schedule!.bind(adapter, 'a', 'zcode', tools, signal)!
  const [config] = zcodeBridgeMcpServers('a') as any[]
  const env = Object.fromEntries(config.env.map(({ name, value }: any) => [name, value]))
  assert.equal(config.isolation, 'session')
  assert.notEqual(env.CODINGNS_BRIDGE_TOKEN, host.runtime.token)
  assert.equal(env.CODINGNS_SCHEDULE_SCHEMAS, undefined)
  const args = existsSync(config.args[0]) ? config.args : ['--import', './tests/register-source-loader.mjs', './src/host/cli-bridge/mcp-stdio-entry.ts']
  const child = spawn(process.execPath, args, { env: { ...env, PATH: process.env.PATH }, windowsHide: true })
  t.after(() => { child.stdin.end(); child.kill() })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function rpc(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    return JSON.parse((await lines.next()).value).result
  }
  const schemas = (await rpc('tools/list')).tools
  assert.deepEqual(schemas.map((t: any) => t.name), names)
  assert.deepEqual(schemas[0].inputSchema, tools[0]!.parameters)
  assert.match(schemas[0].description, /Explicit authorization/)
  const invoke = (id: string) => rpc('tools/call', { name: request.toolName, arguments: { ...request.args, id } })
  assert.equal((await invoke('task')).isError, false)
  const conflict = await invoke('conflict')
  assert.equal(conflict.isError, true)
  assert.equal(JSON.parse(conflict.content[0].text).code, 'schedule_conflict')
  assert.equal((await fetch(host.runtime.baseUrl + '/v1/schedule', {
    method: 'POST', headers: { authorization: 'Bearer ' + host.runtime.token }, body: JSON.stringify(request),
  })).status, 401)
  release()
  assert.equal((await invoke('task')).isError, true)
  assert.deepEqual((await rpc('tools/list')).tools, [])
  assert.equal(calls.length, 2)
})

test('Codex, ACP, Claude, Pi and Command Code can expose Schedule with subagents disabled', async t => {
  const { adapter, tools } = fixture()
  const host = await startSubagentBridgeServer({ subagentEnabled: false, dispatch: async () => assert.fail('Unexpected delegation') })
  setSubagentBridge(host.runtime)
  t.after(async () => { setSubagentBridge(undefined); await host.close() })
  const bind = (provider: string) => host.runtime.schedule!.bind(adapter, 'a', provider, [tools[1]], signal)
  assert.deepEqual(codexBridgeArgs('a', 'codex'), [])
  bind('codex')
  assert.match(codexBridgeArgs('a', 'codex').join(' '), /CODINGNS_SCHEDULE_TOKEN/)
  assert.match(codexBridgeDeveloperInstructions('a')!, /schedule_list/)
  bind('antigravity')
  assert.equal(acpBridgeMcpServers('a', 'antigravity').length, 1)
  bind('claude-code')
  assert.match(claudeBridgeArgs('a', 'claude-code').join(' '), /mcp__codingns__schedule_list/)
  assert.doesNotMatch(claudeBridgeArgs('a', 'claude-code').join(' '), /mcp__codingns__schedule_edit/)
  bind('pi')
  const pi = new Map()
  createPiBridgeExtension({ registerTool: tool => pi.set(tool.name, tool) }, {} as never, { environment: piBridgeEnvironment('a', 'pi') })
  assert.deepEqual([...pi.keys()], ['schedule_list'])
  assert.equal((await pi.get('schedule_list').execute('test', {}, signal)).isError, false)
  bind('command-code')
  const cmd = new Map()
  const previous = process.env
  try {
    process.env = commandCodeNativeAgentEnvironment('a', 'command-code')
    commandMod({ addTool: tool => cmd.set(tool.schema.name, tool), hooks() {} })
  } finally { process.env = previous }
  assert.deepEqual([...cmd.keys()], ['schedule_list'])
  assert.equal((await cmd.get('schedule_list').run({ input: {} })).ok, true)
})
