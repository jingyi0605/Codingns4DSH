import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createSubagentBridgeRuntime, setSubagentBridge } from '../data/build/dist/host/cli-bridge/bridge-holder.js'
import { setCloudComputerBridge } from '../data/build/dist/host/cli-bridge/cloud-computer-bridge-holder.js'
import {
  kimiBridgeMcpConfig,
  zcodeBridgeMcpServers,
} from '../data/build/dist/host/cli-bridge/injections.js'
import { KimiCliDriver } from '../data/build/dist/host/cli-adapters/kimi-driver.js'
import { ZcodeAppServerDriver } from '../data/build/dist/host/cli-adapters/zcode-driver.js'

function createFakeKimiProcess(onStart?: (args: readonly string[]) => void) {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new PassThrough()
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    stdin: PassThrough
    pid: number
    killed: boolean
    kill: () => boolean
  }
  child.stdout = stdout
  child.stderr = stderr
  child.stdin = stdin
  child.pid = 42424
  child.killed = false
  child.kill = () => {
    child.killed = true
    stdout.end()
    child.emit('exit', 0, null)
    return true
  }
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as { id?: string; method?: string }
      if (msg.method === 'initialize') {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocol_version: '1.10' } })}\n`)
      } else if (msg.method === 'prompt') {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { status: 'completed' } })}\n`)
      }
    }
  })
  void onStart
  return child
}

test('zcodeBridgeMcpServers injects session-isolated stdio MCP into session/create and session/resume only when bridge active', async () => {
  setCloudComputerBridge(undefined)
  setSubagentBridge(undefined)
  assert.deepEqual(zcodeBridgeMcpServers('s-zcode'), [])

  setSubagentBridge(createSubagentBridgeRuntime({
    baseUrl: 'http://127.0.0.1:46001',
    token: 'tok-zcode',
    subagentEnabled: false,
  }))
  setCloudComputerBridge(async () => ({ ok: true }))

  try {
    const servers = zcodeBridgeMcpServers('s-zcode')
    assert.equal(servers.length, 1)
    assert.equal(servers[0]!.name, 'codingns')
    assert.equal(servers[0]!.isolation, 'session')
    const envList = servers[0]!.env as Array<{ name: string; value: string }>
    assert.deepEqual(
      envList.find((item) => item.name === 'CODINGNS_CLOUD_COMPUTER_ENABLED'),
      { name: 'CODINGNS_CLOUD_COMPUTER_ENABLED', value: '1' },
    )
    assert.deepEqual(
      envList.find((item) => item.name === 'CODINGNS_ADAPTER_ID'),
      { name: 'CODINGNS_ADAPTER_ID', value: 'zcode' },
    )

    // Verify ZcodeAppServerDriver attaches mcpServers on session/create and session/resume
    const rpcPayloads: Array<{ method: string; params: Record<string, unknown> }> = []
    const spawnFake = (() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = new PassThrough()
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough
        stderr: PassThrough
        stdin: PassThrough
        pid: number
        killed: boolean
        kill: () => boolean
      }
      proc.stdout = stdout
      proc.stderr = stderr
      proc.stdin = stdin
      proc.pid = 51515
      proc.killed = false
      proc.kill = () => {
        proc.killed = true
        proc.emit('exit', 0, null)
        return true
      }
      let buf = ''
      stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> }
          if (msg.method) {
            rpcPayloads.push({ method: msg.method, params: msg.params ?? {} })
          }
          if (msg.method === 'session/create' || msg.method === 'session/resume') {
            stdout.write(`${JSON.stringify({ id: msg.id, result: { session: { sessionId: msg.method === 'session/resume' ? msg.params?.sessionId : 'sess-z-1' } } })}\n`)
          } else if (msg.method === 'session/send') {
            stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`)
            stdout.write(`${JSON.stringify({ method: 'state.updated', params: { reason: 'prompt_started', patch: { status: 'running' } } })}\n`)
            stdout.write(`${JSON.stringify({ method: 'session/event', params: { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ok' } } })}\n`)
            stdout.write(`${JSON.stringify({ method: 'state.updated', params: { patch: { status: 'idle' } } })}\n`)
          } else if (msg.id !== undefined) {
            stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`)
          }
        }
      })
      return proc
    }) as never

    const driver = new ZcodeAppServerDriver({
      desktopRuntime: null,
      binaries: ['fake-zcode'],
      spawnSync: (() => ({ status: 0, stdout: 'zcode 0.17.1', stderr: '' })) as never,
      spawn: spawnFake,
    })

    for await (const _ of driver.executeTurn({ sessionId: 'dsh-z1', messages: [], prompt: 'hello', cwd: process.cwd() })) {
      // drain
    }
    driver.dispose()

    const createCall = rpcPayloads.find((c) => c.method === 'session/create')
    assert.ok(createCall)
    const injected = createCall.params.mcpServers as Array<{ name: string; isolation: string }>
    assert.equal(Array.isArray(injected), true)
    assert.equal(injected[0]!.name, 'codingns')
    assert.equal(injected[0]!.isolation, 'session')
  } finally {
    setCloudComputerBridge(undefined)
    setSubagentBridge(undefined)
  }
})

test('kimiBridgeMcpConfig injects ephemeral --mcp-config-file when kimi --help supports it and cleans temp file after turn', async () => {
  setCloudComputerBridge(undefined)
  setSubagentBridge(undefined)
  assert.equal(kimiBridgeMcpConfig('s-kimi'), undefined)

  setSubagentBridge(createSubagentBridgeRuntime({
    baseUrl: 'http://127.0.0.1:46002',
    token: 'tok-kimi',
    subagentEnabled: false,
  }))
  setCloudComputerBridge(async () => ({ ok: true }))

  try {
    const cfg = kimiBridgeMcpConfig('s-kimi')
    assert.ok(cfg)
    assert.equal((cfg.mcpServers.codingns.env as Record<string, string>).CODINGNS_CLOUD_COMPUTER_ENABLED, '1')

    const spawnCalls: Array<readonly string[]> = []
    let capturedMcpPath: string | undefined
    let capturedFileJson: string | undefined

    const driver = new KimiCliDriver({
      binaries: ['fake-kimi'],
      spawnSync: ((_cmd: string, args: readonly string[]) => {
        if (args.includes('--version')) return { status: 0, stdout: 'kimi 1.0.0', stderr: '' }
        if (args.includes('--help')) {
          return {
            status: 0,
            stdout: 'Usage: kimi [OPTIONS]\n  --wire\n  --mcp-config-file PATH  Load MCP servers from JSON file\n',
            stderr: '',
          }
        }
        return { status: 0, stdout: '', stderr: '' }
      }) as never,
      spawn: ((_cmd: string, args: readonly string[]) => {
        spawnCalls.push(args)
        const flagIdx = args.indexOf('--mcp-config-file')
        if (flagIdx >= 0) {
          capturedMcpPath = args[flagIdx + 1]
          if (capturedMcpPath) {
            capturedFileJson = readFileSync(capturedMcpPath, 'utf8')
          }
        }
        return createFakeKimiProcess()
      }) as never,
    })

    for await (const _ of driver.executeTurn({ sessionId: 's-kimi', messages: [], prompt: 'test', cwd: process.cwd() })) {
      // drain
    }

    assert.equal(spawnCalls.length, 1)
    assert.ok(spawnCalls[0]!.includes('--mcp-config-file'))
    assert.ok(capturedMcpPath)
    assert.ok(capturedFileJson)
    const parsedMcp = JSON.parse(capturedFileJson) as { mcpServers: { codingns: { env: Record<string, string> } } }
    assert.equal(parsedMcp.mcpServers.codingns.env.CODINGNS_CLOUD_COMPUTER_ENABLED, '1')
    // Ephemeral temp config file must be deleted after turn completes
    assert.equal(existsSync(capturedMcpPath), false)
  } finally {
    setCloudComputerBridge(undefined)
    setSubagentBridge(undefined)
  }
})

test('KimiCliDriver omits --mcp-config-file when installed kimi CLI does not advertise it in --help', async () => {
  setSubagentBridge(createSubagentBridgeRuntime({
    baseUrl: 'http://127.0.0.1:46003',
    token: 'tok-kimi-legacy',
    subagentEnabled: false,
  }))
  setCloudComputerBridge(async () => ({ ok: true }))

  try {
    const spawnCalls: Array<readonly string[]> = []
    const driver = new KimiCliDriver({
      binaries: ['fake-kimi'],
      spawnSync: ((_cmd: string, args: readonly string[]) => {
        if (args.includes('--version')) return { status: 0, stdout: 'kimi 0.1.0', stderr: '' }
        if (args.includes('--help')) return { status: 0, stdout: 'Usage: kimi --wire', stderr: '' }
        return { status: 0, stdout: '', stderr: '' }
      }) as never,
      spawn: ((_cmd: string, args: readonly string[]) => {
        spawnCalls.push(args)
        return createFakeKimiProcess()
      }) as never,
    })

    for await (const _ of driver.executeTurn({ sessionId: 's-kimi-old', messages: [], prompt: 'test', cwd: process.cwd() })) {
      // drain
    }
    assert.deepEqual(spawnCalls[0], ['--wire', '--work-dir', process.cwd()])
    assert.equal(spawnCalls[0]!.includes('--mcp-config-file'), false)
  } finally {
    setCloudComputerBridge(undefined)
    setSubagentBridge(undefined)
  }
})
