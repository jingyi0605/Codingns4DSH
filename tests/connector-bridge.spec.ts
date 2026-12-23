import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import { connectorName, createConnectorAdapter } from '../src/dsh-capabilities/host/connector-adapter.js'
import { ConnectorBridge } from '../src/host/cli-bridge/connector-dispatch.js'
import { startSubagentBridgeServer } from '../src/host/cli-bridge/bridge-server.js'
import { setSubagentBridge } from '../src/host/cli-bridge/bridge-holder.js'
import { acpBridgeMcpServers, claudeBridgeArgs, codexBridgeArgs, codexBridgeDeveloperInstructions, commandCodeNativeAgentEnvironment, piBridgeEnvironment } from '../src/host/cli-bridge/injections.js'
import { createPiBridgeExtension } from '../src/host/cli-bridge/pi-extension.js'
import commandMod from '../src/host/cli-bridge/command-code-mod.js'

const server = 'notion'
const loader = { name: 'mcp__notion__load_tools', guidance: { section: 'mcp:notion:tools', text: () => '- notion-search: Find pages' } }
const search = { name: 'mcp__notion__notion-search', description: 'Find pages', parameters: { type: 'object', required: ['query'] } }
const declarations = [loader, { name: 'bash' }, { name: 'mcp__unknown__other' }]
const signal = new AbortController().signal

function fixture() {
  const agents = new Map([['A', { id: 'A' }], ['B', { id: 'B' }]])
  const loaded = new Set<object>()
  const calls: string[] = []
  let connected = true
  const context = {
    agents,
    mcpManager: { list: () => [{ name: server, configured: true, status: { state: connected ? 'connected' : 'disabled' } }] },
    tools: {
      getAll: (agent: object) => loaded.has(agent) ? [...declarations, search] : declarations,
      async execute({ calls: [call], agent, toolStep, signal }) {
        signal.throwIfAborted()
        const definition = call.name === loader.name ? loader : search
        assert.equal(toolStep.declares(definition), true)
        assert.equal(toolStep.declares({ ...definition }), false)
        const args = JSON.parse(call.arguments)
        calls.push(agent.id + '/' + call.name)
        if (definition === loader) {
          assert.deepEqual(args.tools, ['notion-search'])
          loaded.add(agent)
        }
        const denied = args.query === 'deny'
        const text = denied ? 'APPROVAL_REJECTED' : 'rendered result'
        return { results: [{ result: { isError: denied, value: 'private value', content: [{ type: 'text', text }] } }] }
      },
    },
  }
  const adapter = createConnectorAdapter(agents, context.tools, context.mcpManager)!
  return { adapter, context, calls, disconnect: () => { connected = false } }
}

test('connector capability requires a supported runtime, scoped tools and manager', () => {
  const { context } = fixture()
  function resolve(version: string, ctx: unknown) {
    return createDshCapabilityRegistry(version, 'host', ctx).getProfile(ctx).capabilities.get('session.external-connectors')
  }
  for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2', '0.2.2-rc.5']) {
    assert.equal(resolve(version, context)?.status, 'unavailable')
  }
  assert.equal(resolve('0.3.0-rc.1', { ...context, mcpManager: undefined })?.status, 'unavailable')
  assert.equal(resolve('0.3.0-rc.1', context)?.status, 'ready')
  assert.equal(resolve('0.3.0-rc.2', context)?.status, 'ready')
  assert.equal(resolve('0.3.0-rc.3', context)?.status, 'ready')
  assert.equal(resolve('0.3.0-rc.4', context)?.status, 'ready')
  assert.equal(resolve('0.3.0-rc.5', context)?.status, 'ready')
  assert.equal(connectorName(server, 'notion-search'), search.name)
  assert.equal(connectorName(server, 'x'.repeat(100)).length, 64)
  assert.notEqual(connectorName(server, 'a.b'), connectorName(server, 'a_b'))
})

test('connector access follows Agent identity, declared tools, lifetime and cancellation', async () => {
  const { adapter, context, calls, disconnect } = fixture()
  const bridge = new ConnectorBridge()
  assert.equal(bridge.bind(adapter, 'A', 'codex', [{ name: 'bash' }], signal), undefined)
  const release = bridge.bind(adapter, 'A', 'codex', declarations, signal)!
  const token = bridge.token('A')!
  const run = bridge.authorize(token)!
  const call = { toolName: 'connector_call', args: { server, tool: 'notion-search', arguments: {} } }
  assert.equal((await run(call, signal)).ok, false)
  assert.equal((await run({ toolName: 'connector_call', args: { server, tool: 'load_tools', arguments: {} } }, signal)).ok, false)
  assert.equal((await run({ toolName: 'bash', args: { server } }, signal)).ok, false)
  assert.deepEqual(calls, [])
  assert.equal((await run({ toolName: 'connector_tools', args: { server, tools: ['notion-search'] } }, signal)).ok, true)
  bridge.bind(adapter, 'B', 'codex', declarations, signal)
  assert.notEqual(bridge.token('B'), token)
  assert.equal((await bridge.authorize(bridge.token('B')!)!({ ...call, sessionId: 'A' }, signal)).ok, false)
  assert.equal((await run(call, AbortSignal.abort())).ok, false)
  assert.equal((await run(call, signal)).ok, true)
  release()
  assert.equal(bridge.authorize(token), undefined)
  assert.equal((await run(call, signal)).ok, false)
  bridge.bind(adapter, 'A', 'codex', [...declarations, search], signal)
  assert.equal(bridge.token('A'), token)
  context.agents.set('A', { id: 'A' })
  assert.equal((await bridge.authorize(token)!(call, signal)).ok, false)
  bridge.bind(adapter, 'A', 'codex', declarations, signal)
  assert.notEqual(bridge.token('A'), token)
  disconnect()
  assert.equal((await bridge.authorize(bridge.token('A')!)!({ toolName: 'connector_tools', args: { server } }, signal)).ok, false)
  assert.equal(calls.length, 2)
  bridge.clear()
  assert.equal(bridge.token('B'), undefined)
})

test('ACP stdio discovers and loads a managed connector without enabling subagents', { timeout: 15000 }, async t => {
  const { adapter, calls } = fixture()
  const host = await startSubagentBridgeServer({ subagentEnabled: false, dispatch: async () => { throw Error('unexpected') } })
  setSubagentBridge(host.runtime)
  t.after(async () => { setSubagentBridge(undefined); await host.close() })
  assert.deepEqual(acpBridgeMcpServers('A', 'antigravity'), [])
  const release = host.runtime.connectors!.bind(adapter, 'A', 'antigravity', declarations, signal)!
  const [config] = acpBridgeMcpServers('A', 'antigravity')
  const env = Object.fromEntries(config.env.map(({ name, value }) => [name, value]))
  assert.notEqual(env.CODINGNS_BRIDGE_TOKEN, host.runtime.token)
  const child = spawn(process.execPath, ['--import', './tests/register-source-loader.mjs', './src/host/cli-bridge/mcp-stdio-entry.ts'], { env: { ...env, PATH: process.env.PATH } })
  t.after(() => { child.stdin.end(); child.kill() })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function rpc(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    return JSON.parse((await lines.next()).value).result
  }
  const invoke = (name: string, args: object) => rpc('tools/call', { name, arguments: args })
  assert.deepEqual((await rpc('tools/list')).tools.map(tool => tool.name), ['connector_list', 'connector_tools', 'connector_call'])
  assert.deepEqual(JSON.parse((await invoke('connector_list', {})).content[0].text), { servers: [server] })
  assert.match((await invoke('connector_tools', { server })).content[0].text, /notion-search/)
  const schemas = await invoke('connector_tools', { server, tools: ['notion-search'] })
  assert.deepEqual(JSON.parse(schemas.content[0].text).tools[0].inputSchema, search.parameters)
  const request = (query: string) => invoke('connector_call', { server, tool: 'notion-search', arguments: { query } })
  assert.equal((await request('docs')).content[0].text, 'rendered result')
  const refusal = await request('deny')
  assert.equal(refusal.isError, true)
  assert.equal(refusal.content[0].text, 'APPROVAL_REJECTED')
  const unauthorized = await fetch(host.runtime.baseUrl + '/v1/connectors', { method: 'POST', headers: { authorization: 'Bearer ' + host.runtime.token } })
  assert.equal(unauthorized.status, 401)
  release()
  assert.equal((await request('docs')).isError, true)
  assert.equal(calls.length, 3)
})

test('Codex, Claude, Pi and Command Code expose the same connector operations', async t => {
  const { adapter } = fixture()
  const host = await startSubagentBridgeServer({ subagentEnabled: false, dispatch: async () => { throw Error('unexpected') } })
  setSubagentBridge(host.runtime)
  t.after(async () => { setSubagentBridge(undefined); await host.close() })
  const bind = (provider: string) => host.runtime.connectors!.bind(adapter, 'A', provider, declarations, signal)
  bind('codex')
  assert.match(codexBridgeArgs('A', 'codex').join(' '), /CODINGNS_CONNECTOR_TOKEN/)
  assert.match(codexBridgeDeveloperInstructions('A')!, /connector_list/)
  bind('claude-code')
  assert.match(claudeBridgeArgs('A', 'claude-code').join(' '), /mcp__codingns__connector_call/)
  bind('pi')
  const pi = new Map()
  createPiBridgeExtension({ registerTool: tool => pi.set(tool.name, tool) }, {} as never, { environment: piBridgeEnvironment('A', 'pi') })
  assert.equal((await pi.get('connector_list').execute('id', {}, signal)).isError, false)
  bind('command-code')
  const cmd = new Map()
  const previous = process.env
  try {
    process.env = commandCodeNativeAgentEnvironment('A', 'command-code')
    commandMod({ addTool: tool => cmd.set(tool.schema.name, tool), hooks() {} })
  } finally {
    process.env = previous
  }
  assert.deepEqual([...cmd.keys()], ['connector_list', 'connector_tools', 'connector_call'])
  assert.deepEqual([...pi.keys()], [...cmd.keys()])
  assert.equal((await cmd.get('connector_list').run({ input: {} })).ok, true)
})

test('external llm stream binds its declared connector and releases it at completion', async t => {
  const { FeatureRegistry } = await import('../src/features/registry.js')
  const { CodingNsRpcTable } = await import('../src/host/rpc-table.js')
  const { CodingNsCliAdapterRegistry } = await import('../src/host/cli-adapters/registry.js')
  const { createCliAdaptersFeature } = await import('../src/host/cli-adapters/feature.js')
  const { context } = fixture()
  let listener
  const observed: number[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'antigravity', name: 'Antigravity' },
    async detect() { return { installed: true, version: '1', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      observed.push(acpBridgeMcpServers(input.sessionId, 'antigravity').length)
      yield { type: 'text-delta', text: 'test' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const dshContext = {
    get(name) { return context[name] },
    inject(keys, callback) {
      let cleanup
      if (keys.includes('mcpManager')) callback({ ...this, effect(factory) { cleanup = factory() } })
      return { dispose: () => cleanup?.() }
    },
  }
  const events = { on(name, handler) { if (name === 'llm/stream') listener = handler; return () => {} } }
  const features = new FeatureRegistry({ rpc: new CodingNsRpcTable(), dshVersion: '0.3.0-rc.2', dshContext, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  t.after(() => features.dispose('cliAdapters'))
  registry.setSession('A', { adapterId: 'antigravity' })
  const messages = [{ role: 'user', source: { kind: 'user' }, content: 'Find notes' }]
  for (const tools of [declarations, []]) {
    for await (const _chunk of listener({ sessionId: 'A', messages, tools }, async function* () {})) {}
    assert.equal(piBridgeEnvironment('A', 'pi').CODINGNS_CONNECTOR_TOKEN, undefined)
  }
  assert.deepEqual(observed, [1, 0])
})
