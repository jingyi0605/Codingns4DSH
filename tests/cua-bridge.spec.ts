import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { createExternalComputerUseAdapter } from '../src/dsh-capabilities/host/computer-use-adapter.js'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import { CuaBridge } from '../src/host/cli-bridge/cua-dispatch.js'
import { CUA_GUIDANCE, CUA_TOOLS } from '../src/host/cli-bridge/cua-tools.js'
import { setSubagentBridge } from '../src/host/cli-bridge/bridge-holder.js'
import { startSubagentBridgeServer } from '../src/host/cli-bridge/bridge-server.js'
import {
  acpBridgeMcpServers,
  claudeBridgeArgs,
  codexBridgeArgs,
  codexBridgeDeveloperInstructions,
  commandCodeNativeAgentEnvironment,
  cuaToken,
  piBridgeEnvironment,
} from '../src/host/cli-bridge/injections.js'
import { createPiBridgeExtension } from '../src/host/cli-bridge/pi-extension.js'
import commandMod from '../src/host/cli-bridge/command-code-mod.js'

const signal = new AbortController().signal
const standaloneTool = {
  name: 'cua_run_code',
  description: 'Run Computer Use program',
  parameters: { type: 'object', properties: { description: { type: 'string' }, code: { type: 'string' } }, required: ['description', 'code'] },
}
const ptcRunCodeTool = {
  name: 'run_code',
  description: 'Run PTC program',
  parameters: { type: 'object', properties: { description: { type: 'string' }, code: { type: 'string' } }, required: ['description', 'code'] },
}

function fixture(options: { readonly ptc?: boolean; readonly guidanceText?: string; readonly screenshotTarget?: boolean } = {}) {
  const agents = new Map<string, object>([['A', { id: 'A' }], ['B', { id: 'B' }]])
  const calls: { toolName: string; args: Record<string, unknown>; initiator: object | undefined }[] = []
  const resets: object[] = []
  const inputReleases: object[] = []
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
  let activeInitiator: object | undefined
  let currentTools = options.ptc ? [ptcRunCodeTool] : [standaloneTool]
  let guidance = options.guidanceText ?? 'Use `await cua.listApps()` and `window.getScreenshot()`.'
  const services: Record<string, unknown> = {
    cuaPrograms: {
      async release(agent: object) { resets.push(agent) },
      async releaseInputs(agent: object) { inputReleases.push(agent) },
      screenshotRequestTarget: options.screenshotTarget ? () => ({ longEdge: 2048, maxBytes: 2_097_152 }) : () => undefined,
    },
    ptcRuntime: {
      async release(agent: object) { resets.push(agent) },
    },
  }
  const agentRegistry = {
    get: (id: string) => agents.get(id),
    async withInitiator<T>(agent: object, run: () => Promise<T>): Promise<T> {
      activeInitiator = agent
      try {
        return await run()
      } finally {
        activeInitiator = undefined
      }
    },
  }
  const context: Record<string, unknown> = {
    agents: agentRegistry,
    get: (name: string) => services[name],
    systemPrompt: {
      async assemble() {
        return {
          sections: guidance === '' ? [] : [{ name: 'computer-use:dsh-cua', text: guidance }],
        }
      },
    },
    attachments: {
      async readImage(attachment: { id: string }) {
        return { data: attachment.id === 'deferred' ? jpegBytes : pngBytes, ref: { mediaType: attachment.id === 'deferred' ? 'image/jpeg' : 'image/png' } }
      },
      async readImageRequest(attachment: { id: string }) {
        return { data: attachment.id === 'deferred' ? jpegBytes : pngBytes, mediaType: 'image/webp' }
      },
    },
    tools: {
      getAll: () => currentTools,
      async execute({ calls: [call], toolStep, signal: callSignal }: {
        calls: [{ name: string; arguments: string }]
        toolStep: { declarations: object[]; declares: (entry: object) => boolean }
        signal: AbortSignal
      }) {
        assert.equal(toolStep.declares(toolStep.declarations[0]!), true)
        const args = JSON.parse(call.arguments) as Record<string, unknown>
        calls.push({ toolName: call.name, args, initiator: activeInitiator })
        if (args.code === 'hang') {
          await new Promise<void>((_, reject) => {
            callSignal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        if (args.code === 'deny') {
          return {
            results: [{
              result: {
                isError: true,
                error: { message: 'APP_ACCESS_DENIED: User denied Safari' },
                content: [{ type: 'text', text: 'Error: APP_ACCESS_DENIED: User denied Safari' }],
              },
            }],
          }
        }
        return {
          results: [{
            result: {
              isError: false,
              content: [
                { type: 'text', text: 'clicked button' },
                { type: 'image', attachment: { id: 'main' } },
              ],
            },
          }],
          additionalContexts: [{
            content: [
              { type: 'text', text: 'held-input reminder' },
              { type: 'image', attachment: { id: 'deferred' } },
            ],
          }],
        }
      },
    },
  }
  const adapter = createExternalComputerUseAdapter(context.agents, context.tools, context.systemPrompt, context.attachments, context)!
  return {
    adapter,
    context,
    agents,
    calls,
    resets,
    inputReleases,
    pngBase64: Buffer.from(pngBytes).toString('base64'),
    jpegBase64: Buffer.from(jpegBytes).toString('base64'),
    setTools(next: typeof currentTools) { currentTools = next },
    setGuidance(next: string) { guidance = next },
  }
}

test('external computer use capability requires DSH >=0.3.0-rc.3 and runtime services', () => {
  const { context } = fixture()
  function resolve(version: string, ctx: unknown) {
    const profile = createDshCapabilityRegistry(version, 'host', ctx).getProfile(ctx)
    return { capability: profile.capabilities.get('session.external-computer-use'), diagnostics: profile.diagnostics }
  }
  for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.2']) {
    const { capability, diagnostics } = resolve(version, context)
    assert.equal(capability?.status, 'unavailable', version)
    assert.ok(diagnostics.some(d => d.capability === 'session.external-computer-use' && d.code === 'CAPABILITY_VERSION_UNSUPPORTED'), version)
  }
  assert.equal(resolve('0.3.0-rc.3', { ...context, attachments: undefined }).capability?.status, 'unavailable')
  assert.equal(resolve('0.3.0-rc.3', context).capability?.status, 'ready')
  assert.equal(resolve('0.3.0-rc.4', context).capability?.status, 'ready')
  assert.equal(resolve('0.3.0-rc.5', context).capability?.status, 'ready')
  assert.equal(resolve('0.4.0-alpha.3', context).capability?.status, 'ready')
  assert.equal(resolve('0.4.0-rc.1', context).capability?.status, 'ready')
})

test('external computer use resolves progressive-disclosure API reference from runtime computer-use skill on DSH >=0.4.0-alpha.2', async () => {
  const stub = 'Use cua_run_code (with preinstalled global cua) to observe and operate native applications. The cua API reference and platform rules are NOT in this prompt; before calling cua_run_code, you MUST call skill({ name: "computer-use" }) to load them.'
  const skillCalls: { name: string; scope: unknown }[] = []
  let skillResult: { provider?: string; content?: string } | undefined = {
    provider: 'dsh-cua',
    content: '# CUA API reference and platform rules\n\nUse `await cua.listApps()` and `window.getScreenshot()`.\n\nAlways ask before sending external messages.',
  }
  const base = fixture({ guidanceText: stub })
  const originalGet = base.context.get as (name: string) => unknown
  base.context.get = (name: string) => name === 'skills'
    ? {
      async get(skillName: string, options?: { scope?: unknown }) {
        skillCalls.push({ name: skillName, scope: options?.scope })
        return skillResult
      },
    }
    : originalGet(name)
  const adapter = createExternalComputerUseAdapter(base.context.agents, base.context.tools, base.context.systemPrompt, base.context.attachments, base.context)!
  const agent = base.agents.get('A')!

  const ok = await adapter.readApiReference(agent)
  assert.equal(ok.ok, true)
  assert.match(ok.content[0]?.type === 'text' ? ok.content[0].text : '', /cua\.listApps/)
  assert.match(ok.content[0]?.type === 'text' ? ok.content[0].text : '', /Always ask before sending/)
  assert.deepEqual(skillCalls, [{ name: 'computer-use', scope: agent }])

  // Shadowed or missing dsh-cua skill must return an explicit failure rather than leaking an uncallable skill() stub.
  skillResult = { provider: 'project-override', content: 'custom project rules without api' }
  const shadowed = await adapter.readApiReference(agent)
  assert.equal(shadowed.ok, false)

  skillResult = undefined
  const missing = await adapter.readApiReference(agent)
  assert.equal(missing.ok, false)

  // PTC preset still binds when the progressive-disclosure stub is present.
  const ptcStub = 'Use cua inside run_code to observe and operate native applications. The cua API reference, bridge initialization, and platform rules are NOT in this prompt; before using cua, you MUST call inspect(await tools.skill({ name: "computer-use" })) to load them.'
  const ptc = fixture({ ptc: true, guidanceText: ptcStub })
  const ptcTool = await ptc.adapter.resolveProgramTool(ptc.agents.get('B')!, [ptcRunCodeTool])
  assert.equal(ptcTool?.mode, 'ptc')
})

test('CuaBridge binds standalone and PTC presets, projects screenshots, blocks escalation, and releases inputs on abort', async () => {
  const { adapter, agents, calls, resets, inputReleases, pngBase64, jpegBase64, setTools } = fixture()
  const bridge = new CuaBridge()

  // Chat preset / disabled CUA (no cua_run_code declared) must not bind.
  assert.equal(await bridge.bind(adapter, 'A', 'codex', [{ name: 'web_search' }], signal), undefined)

  const release = (await bridge.bind(adapter, 'A', 'codex', [standaloneTool], signal))!
  const token = bridge.token('A')!
  const run = bridge.authorize(token)!

  const ref = await run({ toolName: 'cua_get_api_reference', args: {} }, signal)
  assert.equal(ref.ok, true)
  assert.match(ref.content[0]?.type === 'text' ? ref.content[0].text : '', /cua\.listApps/)

  // Sandbox escalation fields are rejected before reaching DSH tools.execute.
  const escalated = await run({ toolName: 'cua_run_code', args: { description: 'escalate', code: '1', sandbox_permissions: 'full-access' } }, signal)
  assert.equal(escalated.ok, false)
  assert.equal(calls.length, 0)

  const ok = await run({ toolName: 'cua_run_code', args: { description: 'Capture desktop', code: 'inspect(await win.getScreenshot())' } }, signal)
  assert.equal(ok.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.initiator, agents.get('A'))
  assert.deepEqual(ok.content, [
    { type: 'text', text: 'clicked button' },
    { type: 'image', data: pngBase64, mimeType: 'image/png' },
    { type: 'text', text: 'held-input reminder' },
    { type: 'image', data: jpegBase64, mimeType: 'image/jpeg' },
  ])

  // Error prefix stripped cleanly when isError is true.
  const denied = await run({ toolName: 'cua_run_code', args: { description: 'Open Safari', code: 'deny' } }, signal)
  assert.equal(denied.ok, false)
  assert.deepEqual(denied.content, [{ type: 'text', text: 'APP_ACCESS_DENIED: User denied Safari' }])

  // Cancellation releases held inputs.
  const abortController = new AbortController()
  const hanging = run({ toolName: 'cua_run_code', args: { description: 'Hang', code: 'hang' } }, abortController.signal)
  await new Promise(resolve => setTimeout(resolve, 20))
  abortController.abort()
  const cancelled = await hanging
  assert.equal(cancelled.ok, false)
  assert.equal(inputReleases.length, 1)

  // cua_reset discards program environment.
  const reset = await run({ toolName: 'cua_reset', args: {} }, signal)
  assert.equal(reset.ok, true)
  assert.equal(resets.length, 1)

  // Live tool replacement invalidates previously bound definition.
  setTools([{ ...standaloneTool }])
  const replaced = await run({ toolName: 'cua_run_code', args: { description: 'After swap', code: '1' } }, signal)
  assert.equal(replaced.ok, false)

  release()
  assert.equal(bridge.authorize(token), undefined)

  // PTC preset: binds run_code when computer-use:dsh-cua guidance is present, and uses readImageRequest when screenshotTarget is configured.
  const ptc = fixture({ ptc: true, screenshotTarget: true })
  const releasePtc = (await bridge.bind(ptc.adapter, 'B', 'claude-code', [ptcRunCodeTool], signal))!
  const ptcRun = bridge.authorize(bridge.token('B')!)!
  const ptcResult = await ptcRun({ toolName: 'cua_run_code', args: { description: 'PTC shot', code: 'inspect(shot)' } }, signal)
  assert.equal(ptcResult.ok, true)
  assert.equal(ptc.calls[0]?.toolName, 'run_code')
  assert.equal(ptcResult.content[1]?.type === 'image' ? ptcResult.content[1].mimeType : '', 'image/webp')
  assert.equal((await ptcRun({ toolName: 'cua_reset', args: {} }, signal)).ok, true)
  assert.equal(ptc.resets.length, 1)
  releasePtc()
})

test('ACP stdio exposes DSH Computer Use tools and returns inline screenshots without enabling subagents', { timeout: 15000 }, async t => {
  const { adapter, pngBase64, jpegBase64 } = fixture()
  const host = await startSubagentBridgeServer({ subagentEnabled: false, dispatch: async () => { throw Error('unexpected') } })
  setSubagentBridge(host.runtime)
  t.after(async () => { setSubagentBridge(undefined); await host.close() })

  assert.deepEqual(acpBridgeMcpServers('A', 'antigravity'), [])
  const release = (await host.runtime.cua!.bind(adapter, 'A', 'antigravity', [standaloneTool], signal))!
  const [config] = acpBridgeMcpServers('A', 'antigravity')
  const env = Object.fromEntries((config.env as { name: string; value: string }[]).map(({ name, value }) => [name, value]))
  assert.ok(env.CODINGNS_CUA_TOKEN)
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

  assert.deepEqual((await rpc('tools/list')).tools.map((tool: { name: string }) => tool.name), ['cua_get_api_reference', 'cua_run_code', 'cua_reset'])
  const ref = await invoke('cua_get_api_reference', {})
  assert.equal(ref.isError, false)
  assert.match(ref.content[0].text, /cua\.listApps/)

  const res = await invoke('cua_run_code', { description: 'Inspect screen', code: 'inspect(shot)' })
  assert.equal(res.isError, false)
  assert.deepEqual(res.content, [
    { type: 'text', text: 'clicked button' },
    { type: 'image', data: pngBase64, mimeType: 'image/png' },
    { type: 'text', text: 'held-input reminder' },
    { type: 'image', data: jpegBase64, mimeType: 'image/jpeg' },
  ])

  const unauthorized = await fetch(host.runtime.baseUrl + '/v1/cua', { method: 'POST', headers: { authorization: 'Bearer ' + host.runtime.token } })
  assert.equal(unauthorized.status, 401)

  release()
  assert.equal((await invoke('cua_reset', {})).isError, true)
})

test('Codex, Claude, Pi and Command Code expose the same DSH Computer Use tools', async t => {
  const { adapter, pngBase64 } = fixture()
  const host = await startSubagentBridgeServer({ subagentEnabled: false, dispatch: async () => { throw Error('unexpected') } })
  setSubagentBridge(host.runtime)
  t.after(async () => { setSubagentBridge(undefined); await host.close() })

  const bind = (provider: string) => host.runtime.cua!.bind(adapter, 'A', provider, [standaloneTool], signal)
  await bind('codex')
  assert.ok(cuaToken('A'))
  assert.match(codexBridgeArgs('A', 'codex').join(' '), /CODINGNS_CUA_TOKEN/)
  assert.match(codexBridgeDeveloperInstructions('A')!, /cua_get_api_reference/)
  assert.match(CUA_GUIDANCE, /getState/i)
  assert.match(CUA_TOOLS.find(tool => tool.name === 'cua_run_code')?.description ?? '', /getState/i)

  await bind('claude-code')
  const claudeArgs = claudeBridgeArgs('A', 'claude-code').join(' ')
  assert.match(claudeArgs, /mcp__codingns__cua_get_api_reference/)
  assert.match(claudeArgs, /mcp__codingns__cua_run_code/)
  assert.match(claudeArgs, /mcp__codingns__cua_reset/)

  await bind('pi')
  const pi = new Map()
  createPiBridgeExtension({ registerTool: tool => pi.set(tool.name, tool) }, {} as never, { environment: piBridgeEnvironment('A', 'pi') })
  const piRun = await pi.get('cua_run_code').execute('id', { description: 'Shot', code: 'inspect(shot)' }, signal)
  assert.equal(piRun.isError, false)
  assert.equal(piRun.content.some((b: { type: string; data?: string }) => b.type === 'image' && b.data === pngBase64), true)

  await bind('command-code')
  const cmd = new Map()
  const previous = process.env
  try {
    process.env = commandCodeNativeAgentEnvironment('A', 'command-code')
    commandMod({ addTool: tool => cmd.set(tool.schema.name, tool), hooks() {} })
  } finally {
    process.env = previous
  }
  assert.deepEqual([...cmd.keys()], ['cua_get_api_reference', 'cua_run_code', 'cua_reset'])
  assert.deepEqual([...pi.keys()], [...cmd.keys()])
  const cmdRun = await cmd.get('cua_run_code').run({ input: { description: 'Shot', code: 'inspect(shot)' } })
  assert.equal(cmdRun.ok, true)
  assert.equal(cmdRun.content.some((b: { type: string; data?: string }) => b.type === 'image' && b.data === pngBase64), true)
})

test('external llm stream binds declared DSH Computer Use and releases it at completion', async t => {
  const { FeatureRegistry } = await import('../src/features/registry.js')
  const { CodingNsRpcTable } = await import('../src/host/rpc-table.js')
  const { CodingNsCliAdapterRegistry } = await import('../src/host/cli-adapters/registry.js')
  const { createCliAdaptersFeature } = await import('../src/host/cli-adapters/feature.js')
  const { context } = fixture()
  let listener: (value: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>
  const observed: boolean[] = []
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'antigravity', name: 'Antigravity' },
    async detect() { return { installed: true, version: '1', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      observed.push(cuaToken(input.sessionId) !== undefined)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'finish', reason: 'stop' }
    },
  }])
  const dshContext = {
    get(name: string) { return context[name] },
    inject(keys: readonly string[], callback: (ctx: unknown) => void) {
      let cleanup: (() => void) | undefined
      if (keys.includes('attachments')) callback({ ...this, ...context, effect(factory: () => () => void) { cleanup = factory() } })
      return { dispose: () => cleanup?.() }
    },
  }
  const events = { on(name: string, handler: typeof listener) { if (name === 'llm/stream') listener = handler; return () => {} } }
  const features = new FeatureRegistry({ rpc: new CodingNsRpcTable(), dshVersion: '0.3.0-rc.4', dshContext, events })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  t.after(() => features.dispose('cliAdapters'))
  registry.setSession('A', { adapterId: 'antigravity' })
  const messages = [{ role: 'user', source: { kind: 'user' }, content: 'Click Safari' }]
  for (const tools of [[standaloneTool], []]) {
    for await (const _chunk of listener!({ sessionId: 'A', messages, tools }, async function* () {})) {}
    assert.equal(piBridgeEnvironment('A', 'pi').CODINGNS_CUA_TOKEN, undefined)
  }
  assert.deepEqual(observed, [true, false])
})
