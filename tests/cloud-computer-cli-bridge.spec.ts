import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { createCloudComputerFeature } from '../data/build/dist/host/features/cloud-computer.js'
import { getSubagentBridge, setSubagentBridge } from '../data/build/dist/host/cli-bridge/bridge-holder.js'
import { setCloudComputerBridge } from '../data/build/dist/host/cli-bridge/cloud-computer-bridge-holder.js'
import { startSubagentBridgeServer } from '../data/build/dist/host/cli-bridge/bridge-server.js'
import {
  acpBridgeMcpServers,
  bridgeCommandCodeModPath,
  bridgeMcpEntryPath,
  claudeAllowedBridgeTools,
  claudeBridgeArgs,
  cloudComputerBridgeActive,
  codexBridgeArgs,
  codexBridgeDeveloperInstructions,
  commandCodeBridgeArgs,
  commandCodeBridgeEnvironment,
  openCodeBridgeMcpConfig,
  piBridgeArgs,
  piBridgeEnvironment,
} from '../data/build/dist/host/cli-bridge/injections.js'
import commandCodeMod from '../data/build/dist/host/cli-bridge/command-code-mod.js'
import {
  createPiBridgeExtension,
  registerPiBridgeMcpServer,
  type PiTypeBoxApi,
} from '../data/build/dist/host/cli-bridge/pi-extension.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import type { CloudComputerService } from '../data/build/dist/host/modules/cloud-computer/service.js'
import {
  CLOUD_COMPUTER_PROTOCOL_VERSION,
  CLOUD_COMPUTER_TOOL_NAMES,
} from '../data/build/dist/shared/contracts/cloud-computer.js'

const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9])

async function startMockCloudDaemon() {
  const token = 'cc_tok_bridge'
  const execs: Array<{ actorId: string; command: string }> = []
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  }
  const server = createServer(async (req, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'POST' && url.pathname === '/v1/pair') {
      await readBody(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, token, computerId: 'cc-b', protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION, capabilities: ['desktop', 'terminal'] }))
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401)
      res.end('{}')
      return
    }
    if (method === 'GET' && url.pathname === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, computerId: 'cc-b', version: '0.1.0', protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION, activeSnapshotId: null, disk: { freeBytes: 1000, totalBytes: 2000 }, sessions: [], snapshotState: 'ready' }))
      return
    }
    if (method === 'GET' && url.pathname === '/v1/sessions/default/desktop/screenshot') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(FAKE_PNG)
      return
    }
    if (method === 'POST' && url.pathname === '/v1/sessions/default/terminal/exec') {
      const body = await readBody(req)
      execs.push({ actorId: String(body.actorId ?? ''), command: String(body.command ?? '') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        exitCode: 0,
        signal: null,
        stdout: 'ok\n',
        stderr: '',
        lock: { mode: 'agent', holderId: body.actorId, holderLabel: body.actorLabel, revision: 1, acquiredAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString() },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return {
    port: (server.address() as { port: number }).port,
    execs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('Cloud Computer bridge starts independently of subagentBridge, accepts runtime & team tokens, and returns 503 after disable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-bridge-indep-'))
  const daemon = await startMockCloudDaemon()
  let settingsState = {
    modules: { cliAdapters: true, cloudComputer: true },
    subagentBridge: { enabled: false, maxConcurrentSubagents: 8 },
  }
  const watchListeners = new Set<(next: typeof settingsState) => void>()
  const rpc = new CodingNsRpcTable()
  let activeService: CloudComputerService | undefined

  const registry = new FeatureRegistry({
    rpc,
    settings: {
      get: () => settingsState,
      watch: (fn: (next: typeof settingsState) => void) => {
        watchListeners.add(fn)
        return () => watchListeners.delete(fn)
      },
    },
  } as never)

  registry.register(createCliAdaptersFeature({
    magpieDetection: { detect: async () => ({ installed: false, platform: 'linux', source: 'none', command: null, version: null, reason: null, checkedAt: 'now' }) } as never,
  }))
  registry.register(createCloudComputerFeature({
    stateDirectory: dir,
    onServiceReady: (svc) => { activeService = svc },
  }))

  try {
    // subagentBridge.enabled is false, yet enabling cloudComputer starts the loopback bridge!
    await registry.reconcile(['cliAdapters', 'cloudComputer'])
    await new Promise((r) => setTimeout(r, 80))

    const runtime = getSubagentBridge()
    assert.ok(runtime, 'Bridge server must start when cloudComputer is enabled even if subagentBridge.enabled is false')
    assert.equal(cloudComputerBridgeActive('s1'), true)
    assert.ok(activeService)

    await activeService.pairComputer({ host: '127.0.0.1', port: daemon.port, pairingCode: 'pair', displayName: 'Bridge Box' })

    // Direct HTTP call with runtime token works
    const execRes = await fetch(`${runtime.baseUrl}/v1/cloud-computer`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'ext-sess-1',
        adapterId: 'codex',
        toolName: CLOUD_COMPUTER_TOOL_NAMES.TERMINAL,
        args: { action: 'exec', command: 'uname -a' },
      }),
    })
    assert.equal(execRes.status, 200)
    const execJson = (await execRes.json()) as { ok: boolean; stdout?: string }
    assert.equal(execJson.ok, true)
    assert.equal(execJson.stdout, 'ok\n')
    assert.equal(daemon.execs[0]!.actorId, 'agent:ext-sess-1')

    // Disable cloudComputer while subagentBridge.enabled is still false -> bridge server shuts down
    await registry.reconcile(['cliAdapters'])
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(getSubagentBridge(), undefined)

    // Now enable subagentBridge, enable cloudComputer, then disable cloudComputer -> bridge stays up and /v1/cloud-computer returns 503
    settingsState = {
      modules: { cliAdapters: true, cloudComputer: true },
      subagentBridge: { enabled: true, maxConcurrentSubagents: 8 },
    }
    for (const fn of watchListeners) fn(settingsState)
    await registry.reconcile(['cliAdapters', 'cloudComputer'])
    await new Promise((r) => setTimeout(r, 80))
    const sharedRuntime = getSubagentBridge()
    assert.ok(sharedRuntime)

    await registry.reconcile(['cliAdapters'])
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(getSubagentBridge())

    const disabledRes = await fetch(`${sharedRuntime.baseUrl}/v1/cloud-computer`, {
      method: 'POST',
      headers: { authorization: `Bearer ${sharedRuntime.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'ext-sess-1', toolName: 'computer_manage', args: { action: 'list_computers' } }),
    })
    assert.equal(disabledRes.status, 503)
  } finally {
    await registry.reconcile([])
    setCloudComputerBridge(undefined)
    setSubagentBridge(undefined)
    await daemon.close()
  }
})

test('team token is accepted on POST /v1/cloud-computer and injections cover all external adapters independently', async () => {
  const controller = new AbortController()
  const teamCaller = {}
  const server = await startSubagentBridgeServer({
    subagentEnabled: false,
    dispatch: async () => ({ ok: true, text: 'ok' }),
    teamAccess: (sessionId) => sessionId === 'team-member-1'
      ? {
          identity: { teamId: 't1', name: 'worker', role: 'teammate', sessionId: 'team-member-1' },
          caller: teamCaller,
          signal: controller.signal,
        }
      : undefined,
    cloudComputer: async (req) => ({ ok: true, sessionId: req.sessionId, toolName: req.toolName }),
  })
  setSubagentBridge(server.runtime)
  setCloudComputerBridge(async (req) => ({ ok: true, sessionId: req.sessionId, toolName: req.toolName }))

  try {
    const team = server.runtime.teamSession?.('team-member-1')
    assert.ok(team)
    const teamRes = await fetch(`${server.runtime.baseUrl}/v1/cloud-computer`, {
      method: 'POST',
      headers: { authorization: `Bearer ${team.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'ignored', toolName: 'computer_manage', args: { action: 'list_computers' } }),
    })
    assert.equal(teamRes.status, 200)
    const teamJson = (await teamRes.json()) as { ok: boolean; sessionId: string }
    assert.equal(teamJson.ok, true)
    assert.equal(teamJson.sessionId, 'team-member-1')

    // Injections when ONLY cloudComputer is active
    const claude = claudeBridgeArgs('s1', 'claude-code')
    const allowedIdx = claude.indexOf('--allowedTools')
    assert.ok(allowedIdx >= 0)
    assert.equal(
      claude[allowedIdx + 1],
      'mcp__codingns__computer_manage,mcp__codingns__computer_desktop,mcp__codingns__computer_browser,mcp__codingns__computer_terminal',
    )
    assert.equal(claude.includes('--disallowedTools'), false)
    assert.match(claudeAllowedBridgeTools(false), /mcp__codingns__computer_manage/u)

    const codexArgs = codexBridgeArgs('s1', 'codex', 'linux')
    assert.match(codexArgs.join(' '), /CODINGNS_CLOUD_COMPUTER_ENABLED="1"/u)
    assert.match(codexBridgeDeveloperInstructions('s1') ?? '', /codingns\.computer_manage/u)

    for (const adapter of ['gemini', 'grok', 'codebuddy', 'qoder', 'mcode', 'kiro-cli', 'antigravity']) {
      const acp = acpBridgeMcpServers('s1', adapter)
      assert.equal(acp.length, 1, `ACP MCP missing for ${adapter}`)
      const envList = acp[0]!.env as Array<{ name: string; value: string }>
      assert.deepEqual(
        envList.find((e) => e.name === 'CODINGNS_CLOUD_COMPUTER_ENABLED'),
        { name: 'CODINGNS_CLOUD_COMPUTER_ENABLED', value: '1' },
      )
    }

    const openCode = openCodeBridgeMcpConfig('s1', 'opencode')
    assert.equal(openCode?.config.environment.CODINGNS_CLOUD_COMPUTER_ENABLED, '1')

    assert.equal(commandCodeBridgeArgs('s1').includes('--mod'), true)
    assert.equal(commandCodeBridgeEnvironment('s1', 'command-code').CODINGNS_CLOUD_COMPUTER_ENABLED, '1')

    assert.equal(piBridgeArgs('s1').includes('--extension'), true)
    assert.equal(piBridgeEnvironment('s1', 'pi').CODINGNS_CLOUD_COMPUTER_ENABLED, '1')
  } finally {
    setCloudComputerBridge(undefined)
    setSubagentBridge(undefined)
    await server.close()
  }
})

test('mcp-stdio-entry exposes 4 Cloud Computer tools (including antigravity) and returns image block for screenshots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-mcp-stdio-'))
  const daemon = await startMockCloudDaemon()
  const server = await startSubagentBridgeServer({
    subagentEnabled: false,
    dispatch: async () => ({ ok: true, text: 'ok' }),
    cloudComputer: async (req) => {
      if (req.toolName === 'computer_desktop' && req.args.action === 'screenshot') {
        const shotPath = join(dir, 'shot.png')
        return {
          ok: true,
          action: 'screenshot',
          screenshotPath: shotPath,
          ...(req.includeBase64 ? { screenshotBase64: FAKE_PNG.toString('base64') } : {}),
          message: `Saved to ${shotPath}`,
        }
      }
      return { ok: true, toolName: req.toolName }
    },
  })

  const child = spawn(process.execPath, [bridgeMcpEntryPath()], {
    env: {
      ...process.env,
      CODINGNS_BRIDGE_URL: server.runtime.baseUrl,
      CODINGNS_BRIDGE_TOKEN: server.runtime.token,
      CODINGNS_DSH_SESSION_ID: 'agy-1',
      CODINGNS_ADAPTER_ID: 'antigravity',
      CODINGNS_CLOUD_COMPUTER_ENABLED: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const rl = createInterface({ input: child.stdout })
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  rl.on('line', (line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>
    const id = typeof parsed.id === 'number' ? parsed.id : -1
    pending.get(id)?.(parsed)
    pending.delete(id)
  })
  const rpcCall = (id: number, method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  try {
    await rpcCall(1, 'initialize', { protocolVersion: '2024-11-05' })
    const listed = await rpcCall(2, 'tools/list', {})
    const tools = ((listed.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    assert.deepEqual(
      tools.sort(),
      ['computer_browser', 'computer_desktop', 'computer_manage', 'computer_terminal'],
    )

    const callRes = await rpcCall(3, 'tools/call', {
      name: 'computer_desktop',
      arguments: { action: 'screenshot' },
    })
    const content = (callRes.result as { content: Array<Record<string, unknown>> }).content
    assert.equal(content.length, 2)
    assert.equal(content[0]!.type, 'text')
    assert.doesNotMatch(String(content[0]!.text), /screenshotBase64/u)
    assert.match(String(content[0]!.text), /shot\.png/u)
    assert.deepEqual(content[1], {
      type: 'image',
      data: FAKE_PNG.toString('base64'),
      mimeType: 'image/png',
    })
  } finally {
    child.kill()
    rl.close()
    await server.close()
    await daemon.close()
  }
})

test('command-code-mod keeps zero external imports and pi-extension registers Cloud Computer tools', async () => {
  const modSourcePath = bridgeCommandCodeModPath().replace(/data\/build\/dist\//u, 'src/').replace(/\.js$/u, '.ts')
  if (existsSync(modSourcePath)) {
    const src = await readFile(modSourcePath, 'utf8')
    assert.doesNotMatch(src, /^\s*import\s+/mu)
    assert.doesNotMatch(src, /\brequire\s*\(/u)
  }

  // Test command-code-mod execution with Cloud Computer enabled
  const addedTools: Array<{ schema: { name: string }; run: (ctx: { input: unknown }) => Promise<{ ok: boolean; content?: Array<{ text: string }> }> }> = []
  const server = await startSubagentBridgeServer({
    subagentEnabled: false,
    dispatch: async () => ({ ok: true, text: 'ok' }),
    cloudComputer: async (req) => ({ ok: true, routedTool: req.toolName, sessionId: req.sessionId }),
  })

  const prevEnv = { ...process.env }
  process.env.CODINGNS_BRIDGE_URL = server.runtime.baseUrl
  process.env.CODINGNS_BRIDGE_TOKEN = server.runtime.token
  process.env.CODINGNS_DSH_SESSION_ID = 'cmd-1'
  process.env.CODINGNS_ADAPTER_ID = 'command-code'
  process.env.CODINGNS_CLOUD_COMPUTER_ENABLED = '1'
  delete process.env.CODINGNS_SUBAGENT_BRIDGE
  delete process.env.CODINGNS_DISABLE_NATIVE_AGENT

  try {
    commandCodeMod({
      addTool: (tool) => { addedTools.push(tool as never) },
      hooks: () => undefined,
    })
    assert.deepEqual(
      addedTools.map((t) => t.schema.name).sort(),
      ['computer_browser', 'computer_desktop', 'computer_manage', 'computer_terminal'],
    )
    const runOut = await addedTools[0]!.run({ input: { action: 'list_computers' } })
    assert.equal(runOut.ok, true)
    assert.match(runOut.content![0]!.text, /cmd-1/u)

    // Test Pi extension direct tools + MCP fallback env forwarding
    const piTools: Array<{ name: string; execute: (id: string, input: Record<string, unknown>, sig: undefined) => Promise<{ content: Array<{ text: string }> }> }> = []
    const fakeTypeBox: PiTypeBoxApi = {
      Type: {
        Object: (p) => ({ type: 'object', properties: p }),
        String: () => ({ type: 'string' }),
        Number: () => ({ type: 'number' }),
        Integer: () => ({ type: 'integer' }),
        Boolean: () => ({ type: 'boolean' }),
        Array: (i) => ({ type: 'array', items: i }),
        Optional: (s) => s,
        Union: (s) => ({ anyOf: s }),
        Literal: (v) => ({ const: v }),
      },
    }
    createPiBridgeExtension(
      { registerTool: (t) => { piTools.push(t as never) } },
      fakeTypeBox,
      {
        environment: {
          CODINGNS_BRIDGE_URL: server.runtime.baseUrl,
          CODINGNS_BRIDGE_TOKEN: server.runtime.token,
          CODINGNS_DSH_SESSION_ID: 'pi-1',
          CODINGNS_ADAPTER_ID: 'pi',
          CODINGNS_CLOUD_COMPUTER_ENABLED: '1',
        },
      },
    )
    assert.deepEqual(
      piTools.map((t) => t.name).sort(),
      ['computer_browser', 'computer_desktop', 'computer_manage', 'computer_terminal'],
    )
    const piRes = await piTools[0]!.execute('call-1', { action: 'list_computers' }, undefined)
    assert.match(piRes.content[0]!.text, /pi-1/u)

    let capturedMcpEnv: Record<string, string> = {}
    registerPiBridgeMcpServer(
      {
        registerMcpServer: (_name, cfg) => {
          capturedMcpEnv = { ...cfg.env }
        },
      },
      {
        CODINGNS_BRIDGE_URL: server.runtime.baseUrl,
        CODINGNS_BRIDGE_TOKEN: server.runtime.token,
        CODINGNS_DSH_SESSION_ID: 'pi-1',
        CODINGNS_ADAPTER_ID: 'pi',
        CODINGNS_CLOUD_COMPUTER_ENABLED: '1',
      },
    )
    assert.equal(capturedMcpEnv.CODINGNS_CLOUD_COMPUTER_ENABLED, '1')
  } finally {
    process.env = prevEnv
    await server.close()
  }
})
