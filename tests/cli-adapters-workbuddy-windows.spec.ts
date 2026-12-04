import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import type { SpawnOptions, SpawnSyncOptions, spawn } from 'node:child_process'
import { WorkBuddyCliDriver } from '../data/build/dist/host/cli-adapters/codebuddy-driver.js'

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'wb-中文 & test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = join(root, 'Programs/WorkBuddy')
  const entry = join(app, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(entry, '#!/usr/bin/env node\nconsole.log(process.argv[2] === "--version" ? "2.156.0" : "--acp  Start ACP");\n')
  return { root, app, entry, runtime: win32.join(app, 'WorkBuddy.exe') }
}

function detected() {
  return { status: 0, stdout: '2.156.0\n--acp  Start ACP', stderr: '' } as never
}

test('WorkBuddy Windows 内置脚本通过同安装 Electron 探测，保留入口和配置根', async (t) => {
  const f = fixture(t)
  const calls: string[][] = []
  const driver = new WorkBuddyCliDriver({
    platform: 'win32', commandPath: f.entry, configRoot: join(f.root, 'config'),
    spawnSync: ((command: string, args: string[], options: SpawnSyncOptions) => {
      calls.push([command, ...args])
      assert.equal(options.shell, false)
      assert.equal(options.env?.ELECTRON_RUN_AS_NODE, '1')
      assert.equal(options.env?.WORKBUDDY_CONFIG_DIR, join(f.root, 'config'))
      assert.equal(options.env?.CODEBUDDY_CONFIG_DIR, join(f.root, 'config'))
      return detected()
    }) as never,
  })
  t.after(() => driver.dispose())
  assert.deepEqual(await driver.detect(), { installed: true, version: '2.156.0', command: f.entry })
  assert.deepEqual(calls, [[f.runtime, f.entry, '--version'], [f.runtime, f.entry, '--help']])
})

test('WorkBuddy Windows 显式运行时覆盖用于探测', async (t) => {
  const f = fixture(t)
  for (const option of [false, true]) {
    const driver = new WorkBuddyCliDriver({
      platform: 'win32', commandPath: f.entry,
      ...(option ? { workbuddyElectronPath: 'option.exe' } : {}),
      environment: { WORKBUDDY_ELECTRON_PATH: 'environment.exe' },
      spawnSync: ((command: string) => {
        assert.equal(command, option ? 'option.exe' : 'environment.exe')
        return detected()
      }) as never,
    })
    t.after(() => driver.dispose())
    assert.equal((await driver.detect()).installed, true)
  }
})

test('WorkBuddy Windows 缺少入口不启动进程，缺少运行时报告启动失败', async (t) => {
  const f = fixture(t)
  let calls = 0
  const driver = new WorkBuddyCliDriver({
    platform: 'win32', commandPath: f.entry,
    spawnSync: (() => {
      calls += 1
      return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('missing runtime'), { code: 'ENOENT' }) }
    }) as never,
  })
  t.after(() => driver.dispose())
  assert.equal((await driver.detect()).installed, false)
  assert.equal(driver.getDiscoveryFailure(), 'launch')
  rmSync(f.entry)
  assert.equal((await driver.detect()).installed, false)
  assert.equal(driver.getDiscoveryFailure(), undefined)
  assert.equal(calls, 1)
})

test('WorkBuddy Windows 保留 ACP 能力验证', async (t) => {
  const f = fixture(t)
  const driver = new WorkBuddyCliDriver({
    platform: 'win32', commandPath: f.entry,
    spawnSync: (() => ({ status: 0, stdout: '2.156.0', stderr: '' })) as never,
  })
  t.after(() => driver.dispose())
  assert.equal((await driver.detect()).installed, false)
  assert.equal(driver.getDiscoveryFailure(), 'protocol')
})

test('WorkBuddy Windows exe/cmd 入口保持直接探测', async (t) => {
  const f = fixture(t)
  for (const extension of ['.exe', '.cmd']) {
    const entry = f.entry + extension
    writeFileSync(entry, '')
    const driver = new WorkBuddyCliDriver({
      platform: 'win32', commandPath: entry,
      spawnSync: ((command: string, args: string[]) => {
        assert.equal(command, entry)
        assert.ok(args[0] === '--version' || args[0] === '--help')
        return detected()
      }) as never,
    })
    t.after(() => driver.dispose())
    assert.equal((await driver.detect()).installed, true)
  }
})

test('WorkBuddy Windows 真实进程处理无扩展名脚本与中文空格 & 路径', { skip: process.platform !== 'win32' }, async (t) => {
  const f = fixture(t)
  // 使用 Node 作为假 Electron，保留真实 execFile 参数与文件布局。
  copyFileSync(process.execPath, f.runtime)
  const driver = new WorkBuddyCliDriver({ environment: {
    LOCALAPPDATA: f.root, PROGRAMFILES: join(f.root, 'absent'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '',
  } })
  t.after(() => driver.dispose())
  assert.deepEqual(await driver.detect(), { installed: true, version: '2.156.0', command: f.entry })
  assert.equal(driver.getDiscoveryFailure(), undefined)
  rmSync(f.entry)
  assert.deepEqual(await driver.detect(), { installed: false, version: null, command: null })
  assert.equal(driver.getDiscoveryFailure(), undefined)
})

for (const discovery of ['override', 'pid', 'scan'] as const) {
test(`WorkBuddy Windows sidecar ${discovery} 发现并使用同安装运行时和资源路径`, { skip: discovery !== 'override' && process.platform !== 'win32' }, async (t) => {
  const f = fixture(t)
  const configRoot = join(f.root, 'config')
  const configHash = createHash('sha1').update(configRoot).digest('hex').slice(0, 12)
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\workbuddy-${configHash}-sidecar-control-deadbeef`
    : `/tmp/codingns-wb-${randomUUID()}.sock`
  if (discovery === 'pid') {
    const runtimeRoot = join(tmpdir(), 'wb', configHash)
    mkdirSync(runtimeRoot, { recursive: true })
    writeFileSync(join(runtimeRoot, 'sidecar.pid'), JSON.stringify({ controlPipeUuid: 'deadbeef' }))
    t.after(() => rmSync(runtimeRoot, { recursive: true, force: true }))
  }
  let created: { command: string; args: string[]; env: Record<string, string> } | undefined
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString()
      if (!buffer.includes('\n')) return
      const request = JSON.parse(buffer.trim())
      if (request.method === 'session.create') created = request.params
      // 创建请求到达即结束测试，不启动外部会话或连接真实 ACP。
      socket.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: request.method === 'session.list' ? [] : {} }) + '\n')
    })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const driver = new WorkBuddyCliDriver({
    platform: 'win32', commandPath: f.entry, configRoot, useSidecar: true,
    ...(discovery === 'override' ? { sidecarSocketPath: socketPath } : {}), spawnSync: detected,
    environment: { WORKBUDDY_APP_PATH: '', WORKBUDDY_RESOURCES_PATH: '', WORKBUDDY_ELECTRON_PATH: '', WORKBUDDY_SIDECAR_SOCKET: '' },
  })
  t.after(() => driver.dispose())
  await assert.rejects(async () => {
    for await (const event of driver.executeTurn({ sessionId: 'test', messages: [], prompt: 'test' })) void event
  }, /sidecar 未返回 ACP 地址/u)
  assert.equal(created?.command, f.runtime)
  assert.equal(created?.args[0], f.entry)
  assert.equal(created?.args[1], '--serve')
  // 每轮回收进程后仍须能从产品历史恢复下一轮。
  assert.equal(created?.args.includes('--no-session-persistence'), false)
  assert.equal(created?.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(created?.env.WORKBUDDY_APP_PATH, win32.join(f.app, 'resources/app.asar'))
  assert.equal(created?.env.WORKBUDDY_RESOURCES_PATH, win32.join(f.app, 'resources'))
  assert.equal(created?.env.WORKBUDDY_CONFIG_DIR, created?.env.CODEBUDDY_CONFIG_DIR)
})
}

test('WorkBuddy Windows 在 ProgramFiles\\WorkBuddy\\Workbuddy.exe（无 WorkBuddyAI.exe）下可自动探测', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-pf-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programFiles = join(root, 'Program Files')
  const app = join(programFiles, 'WorkBuddy')
  const entry = join(app, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(entry, '#!/usr/bin/env node\n')
  writeFileSync(join(app, 'Workbuddy.exe'), '')
  const calls: Array<{ command: string; args: string[]; shell: unknown; runAsNode: unknown }> = []
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    // 故意使用 Windows 实际键名 ProgramFiles（非全大写 PROGRAMFILES），验证大小写无关读取。
    environment: { ProgramFiles: programFiles, LOCALAPPDATA: join(root, 'absent-local'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: ((command: string, args: string[], options: SpawnSyncOptions) => {
      calls.push({ command, args, shell: options.shell, runAsNode: options.env?.ELECTRON_RUN_AS_NODE })
      return detected()
    }) as never,
  })
  t.after(() => driver.dispose())
  assert.deepEqual(await driver.detect(), { installed: true, version: '2.156.0', command: entry })
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.command, win32.join(app, 'Workbuddy.exe'))
  assert.equal(calls[0]?.args[0], entry)
  assert.equal(calls[0]?.shell, false)
  assert.equal(calls[0]?.runAsNode, '1')
})

test('WorkBuddy Windows 启动器缺少 ../dist/codebuddy 且无可用 lite bundle 时判不可用并给出准确诊断', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-broken-pack-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programFiles = join(root, 'Program Files')
  const app = join(programFiles, 'WorkBuddy')
  const entry = join(app, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(entry, '#!/usr/bin/env node\n')
  writeFileSync(join(app, 'Workbuddy.exe'), '')
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message?: unknown) => { warnings.push(String(message ?? '')) })
  const invoked: string[][] = []
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: { ProgramFiles: programFiles, LOCALAPPDATA: join(root, 'absent-local'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: ((command: string, args: string[]) => {
      invoked.push([command, ...args])
      if (args.includes('--version')) return { status: 0, stdout: '2.176.0\n', stderr: '' }
      return { status: 1, stdout: '', stderr: "Error: Cannot find module '../dist/codebuddy'" }
    }) as never,
  })
  t.after(() => driver.dispose())
  const result = await driver.detect()
  assert.deepEqual(result, { installed: false, version: null, command: null })
  assert.equal(driver.getDiscoveryFailure(), 'launch')
  assert.match(driver.getDiscoveryDiagnostic() ?? '', /\.\.\/dist\/codebuddy/u)
  assert.match(driver.getDiscoveryDiagnostic() ?? '', /WORKBUDDY_CLI_PATH/u)
  assert.match(driver.getDiscoveryDiagnostic() ?? '', /WORKBUDDY_ELECTRON_PATH/u)
  assert.ok(warnings.some((line) => line.includes('WorkBuddy') && line.includes('--help 退出码 1') && line.includes('../dist/codebuddy')))
  // 不得回退到 PATH 上的独立 codebuddy。
  assert.equal(invoked.some((call) => call[0] === 'codebuddy' || /where\.exe$/iu.test(call[0] ?? '')), false)
})

test('WorkBuddy Windows 启动器缺少 ../dist/codebuddy 时自动接受内置 lite bundle 并输出准确诊断与日志', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-lite-fallback-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programFiles = join(root, 'Program Files')
  const app = join(programFiles, 'WorkBuddy')
  const entry = join(app, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  const liteBundle = join(app, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs')
  mkdirSync(dirname(entry), { recursive: true })
  mkdirSync(dirname(liteBundle), { recursive: true })
  writeFileSync(entry, '#!/usr/bin/env node\n')
  writeFileSync(liteBundle, '// lite bundle\n')
  writeFileSync(join(app, 'Workbuddy.exe'), '')
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message?: unknown) => { warnings.push(String(message ?? '')) })
  const invoked: string[][] = []
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: { ProgramFiles: programFiles, LOCALAPPDATA: join(root, 'absent-local'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: ((command: string, args: string[]) => {
      invoked.push([command, ...args])
      if (args[0] === entry && args.includes('--help')) {
        return { status: 1, stdout: '', stderr: "Error: Cannot find module '../dist/codebuddy'" }
      }
      if (args[0] === entry && args.includes('--version')) {
        return { status: 0, stdout: '2.181.0\n', stderr: '' }
      }
      if (args[0] === liteBundle) {
        return { status: 0, stdout: '2.181.0\n--acp  Start ACP', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: '' }
    }) as never,
  })
  t.after(() => driver.dispose())
  const result = await driver.detect()
  assert.deepEqual(result, { installed: true, version: '2.181.0', command: liteBundle })
  assert.equal(driver.getDiscoveryFailure(), undefined)
  assert.match(driver.getDiscoveryDiagnostic() ?? '', /\.\.\/dist\/codebuddy/u)
  assert.match(driver.getDiscoveryDiagnostic() ?? '', /codebuddy-lite-wb\.mjs/u)
  assert.ok(warnings.some((line) => line.includes('../dist/codebuddy') && line.includes('codebuddy-lite-wb.mjs')))
  assert.equal(invoked.some((call) => call[0] === 'codebuddy' || /where\.exe$/iu.test(call[0] ?? '')), false)
})

test('WorkBuddy Windows 5.12.3 versions 布局自动匹配 WorkBuddy-app.exe、接受 lite bundle 并以 ESM 方式直连启动', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-versions-5123-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programFiles = join(root, 'Program Files')
  const app = join(programFiles, 'WorkBuddy')
  const versionDir = join(app, 'versions', '5.12.3')
  const launcher = join(versionDir, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  const liteBundle = join(versionDir, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs')
  const versionExe = join(versionDir, 'WorkBuddy-app.exe')
  mkdirSync(dirname(launcher), { recursive: true })
  mkdirSync(dirname(liteBundle), { recursive: true })
  writeFileSync(launcher, '#!/usr/bin/env node\n')
  writeFileSync(liteBundle, '// lite bundle 5.12.3\n')
  writeFileSync(versionExe, '')
  writeFileSync(join(app, 'WorkBuddy.exe'), '')
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message?: unknown) => { warnings.push(String(message ?? '')) })
  const probes: Array<{ command: string; args: string[] }> = []
  const launches: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
  const fakeSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    launches.push({ command, args, options })
    const child = new EventEmitter()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = {
      write(data: string) {
        const request = JSON.parse(data) as { id?: number | string; method?: string }
        if (request.id === undefined) return true
        if (request.method === 'session/prompt') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } })}\n`)
        }
        const result = request.method === 'session/new'
          ? { sessionId: 'wb-5123-sess' }
          : request.method === 'session/prompt' ? { stopReason: 'end_turn' } : {}
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
        return true
      },
    }
    return Object.assign(child, {
      stdout, stderr, stdin,
      kill() { stdout.end(); stderr.end(); queueMicrotask(() => child.emit('close', 0)); return true },
    })
  }) as typeof spawn
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    configRoot: join(root, 'config'),
    environment: { ProgramFiles: programFiles, LOCALAPPDATA: join(root, 'absent-local'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: ((command: string, args: string[]) => {
      probes.push({ command, args })
      if (args[0] === launcher && args.includes('--version')) return { status: 0, stdout: '2.181.0\n', stderr: '' }
      if (args[0] === launcher && args.includes('--help')) return { status: 1, stdout: '', stderr: "Error: Cannot find module '../dist/codebuddy'" }
      if (args[0] === liteBundle) return { status: 0, stdout: '2.181.0\n--acp  Start ACP', stderr: '' }
      return { status: 1, stdout: '', stderr: '' }
    }) as never,
    spawn: fakeSpawn,
  })
  t.after(() => driver.dispose())

  assert.deepEqual(await driver.detect(), { installed: true, version: '2.181.0', command: liteBundle })
  assert.equal(driver.getDiscoveryFailure(), undefined)
  assert.match(driver.getDiscoveryDiagnostic() ?? '', /\.\.\/dist\/codebuddy/u)
  assert.match(driver.getDiscoveryDiagnostic() ?? '', /codebuddy-lite-wb\.mjs/u)
  assert.ok(warnings.some((line) => line.includes('codebuddy-lite-wb.mjs')))
  assert.deepEqual(probes.map((p) => [p.command, p.args[0], p.args[1]]), [
    [win32.join(versionDir, 'WorkBuddy-app.exe'), launcher, '--version'],
    [win32.join(versionDir, 'WorkBuddy-app.exe'), launcher, '--help'],
    [win32.join(versionDir, 'WorkBuddy-app.exe'), liteBundle, '--version'],
    [win32.join(versionDir, 'WorkBuddy-app.exe'), liteBundle, '--help'],
  ])

  for await (const event of driver.executeTurn({ sessionId: 'wb-5123', messages: [], prompt: 'hi' })) void event
  assert.equal(launches.length, 1)
  assert.equal(launches[0]?.command, win32.join(versionDir, 'WorkBuddy-app.exe'))
  assert.equal(launches[0]?.args[0], '--eval')
  assert.match(launches[0]?.args[1] ?? '', /pathToFileURL\(process\.argv\[1\]\)\.href/u)
  assert.equal(launches[0]?.args[2], liteBundle)
  assert.equal(launches[0]?.options.env?.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1')
  assert.ok(launches[0]?.args.includes('--serve'))
})

test('WorkBuddy Windows versions 多版本按语义版本号降序枚举，跳过不可用高版本并取可用者，全部不可用时回退旧布局', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-multi-versions-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programFiles = join(root, 'Program Files')
  const app = join(programFiles, 'WorkBuddy')

  // 构造三个版本目录（5.12.10 损坏、5.12.3 可用、5.9.3 可用）以及一个旧布局
  const v51210 = join(app, 'versions', '5.12.10')
  const v5123 = join(app, 'versions', '5.12.3')
  const v593 = join(app, 'versions', '5.9.3')
  const v51210Cli = join(v51210, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  const v5123Cli = join(v5123, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  const v593Cli = join(v593, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  const legacyCli = join(app, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  for (const [dir, cli, exe] of [
    [v51210, v51210Cli, 'WorkBuddy-app.exe'],
    [v5123, v5123Cli, 'WorkBuddy-app.exe'],
    [v593, v593Cli, 'WorkBuddy-app.exe'],
    [app, legacyCli, 'WorkBuddy.exe'],
  ] as const) {
    mkdirSync(dirname(cli), { recursive: true })
    writeFileSync(cli, '#!/usr/bin/env node\n')
    writeFileSync(join(dir, exe), '')
  }

  // 场景 1：5.12.10 失败，自动跳过并命中 5.12.3（且不会误把 5.9.3 排在 5.12.3 前面）
  const probedEntries: string[] = []
  const driver1 = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: { ProgramFiles: programFiles, LOCALAPPDATA: join(root, 'absent-local'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: ((_command: string, args: string[]) => {
      probedEntries.push(args[0] ?? '')
      if (args[0] === v51210Cli) return { status: 1, stdout: '', stderr: 'broken' }
      if (args[0] === v5123Cli) return { status: 0, stdout: '2.181.0\n--acp', stderr: '' }
      if (args[0] === v593Cli) return { status: 0, stdout: '2.165.0\n--acp', stderr: '' }
      return { status: 0, stdout: '2.150.0\n--acp', stderr: '' }
    }) as never,
  })
  t.after(() => driver1.dispose())
  assert.deepEqual(await driver1.detect(), { installed: true, version: '2.181.0', command: v5123Cli })
  assert.equal(probedEntries[0], v51210Cli)
  assert.equal(probedEntries[1], v5123Cli)

  // 场景 2：所有 versions 目录都不可用时，回退到旧布局
  const driver2 = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: { ProgramFiles: programFiles, LOCALAPPDATA: join(root, 'absent-local'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: ((command: string, args: string[]) => {
      if (args[0] === legacyCli) {
        assert.equal(command, win32.join(app, 'WorkBuddy.exe'))
        return { status: 0, stdout: '2.150.0\n--acp', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: 'broken' }
    }) as never,
  })
  t.after(() => driver2.dispose())
  assert.deepEqual(await driver2.detect(), { installed: true, version: '2.150.0', command: legacyCli })
})

test('WorkBuddy Windows 手动覆盖：仅配 WORKBUDDY_CLI_PATH 自动推导同版本 WorkBuddy-app.exe，CODINGNS_AGENT_WORKBUDDY_PATH 支持 versions 目录', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-override-versions-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const customApp = join(root, 'DriveD', 'WorkBuddy')
  const versionDir = join(customApp, 'versions', '5.12.3')
  const liteBundle = join(versionDir, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs')
  const versionExe = join(versionDir, 'WorkBuddy-app.exe')
  const outerExe = join(customApp, 'WorkBuddy.exe')
  mkdirSync(dirname(liteBundle), { recursive: true })
  writeFileSync(liteBundle, '// lite bundle\n')
  writeFileSync(versionExe, '')
  writeFileSync(outerExe, '')

  // 1) 仅配置 WORKBUDDY_CLI_PATH 指向 versions\5.12.3\...\codebuddy-lite-wb.mjs，未配 WORKBUDDY_ELECTRON_PATH 时自动推导 WorkBuddy-app.exe
  let detectedRuntime = ''
  const cliOnlyDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: { WORKBUDDY_CLI_PATH: liteBundle, WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: ((command: string) => {
      detectedRuntime = command
      return detected()
    }) as never,
  })
  t.after(() => cliOnlyDriver.dispose())
  assert.deepEqual(await cliOnlyDriver.detect(), { installed: true, version: '2.156.0', command: liteBundle })
  assert.equal(detectedRuntime, win32.join(versionDir, 'WorkBuddy-app.exe'))

  // 2) CODINGNS_AGENT_WORKBUDDY_PATH 指向外层目录、具体版本目录或外层 WorkBuddy.exe，均能识别 versions\5.12.3 并使用 WorkBuddy-app.exe
  for (const overridePath of [customApp, versionDir, outerExe]) {
    let runtimeUsed = ''
    const overrideDriver = new WorkBuddyCliDriver({
      platform: 'win32',
      environment: {
        ProgramFiles: join(root, 'absent-pf'),
        LOCALAPPDATA: join(root, 'absent-local'),
        CODINGNS_AGENT_WORKBUDDY_PATH: overridePath,
        WORKBUDDY_CLI_PATH: '',
        WORKBUDDY_ELECTRON_PATH: '',
      },
      spawnSync: ((command: string) => {
        runtimeUsed = command
        return detected()
      }) as never,
    })
    t.after(() => overrideDriver.dispose())
    assert.deepEqual(await overrideDriver.detect(), { installed: true, version: '2.156.0', command: liteBundle })
    assert.equal(runtimeUsed, win32.join(versionDir, 'WorkBuddy-app.exe'))
  }
})

test('WorkBuddy Windows 显式配置 WORKBUDDY_CLI_PATH 与 WORKBUDDY_ELECTRON_PATH 时按显式路径探测', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-explicit-override-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = join(root, 'Program Files', 'WorkBuddy')
  const liteBundle = join(app, 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs')
  const electronExe = join(app, 'Workbuddy.exe')
  mkdirSync(dirname(liteBundle), { recursive: true })
  writeFileSync(liteBundle, '// explicit diagnostic entry\n')
  writeFileSync(electronExe, '')
  const calls: Array<{ command: string; args: string[]; shell: unknown; runAsNode: unknown }> = []
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: {
      workbuddy_cli_path: liteBundle,
      workbuddy_electron_path: electronExe,
    },
    spawnSync: ((command: string, args: string[], options: SpawnSyncOptions) => {
      calls.push({ command, args, shell: options.shell, runAsNode: options.env?.ELECTRON_RUN_AS_NODE })
      return detected()
    }) as never,
  })
  t.after(() => driver.dispose())
  assert.deepEqual(await driver.detect(), { installed: true, version: '2.156.0', command: liteBundle })
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.command, electronExe)
  assert.equal(calls[0]?.args[0], liteBundle)
  assert.equal(calls[0]?.shell, false)
  assert.equal(calls[0]?.runAsNode, '1')
})

test('WorkBuddy Windows 兼容 ProgramFiles(x86) 与 WorkBuddyAI.exe 可执行名', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-x86-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programFilesX86 = join(root, 'Program Files (x86)')
  const app = join(programFilesX86, 'WorkBuddy AI')
  const entry = join(app, 'resources/app.asar.unpacked/cli/bin/codebuddy')
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(entry, '#!/usr/bin/env node\n')
  writeFileSync(join(app, 'WorkBuddyAI.exe'), '')
  let launchedRuntime = ''
  const driver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: {
      ProgramFiles: join(root, 'absent-pf'),
      'ProgramFiles(x86)': programFilesX86,
      LOCALAPPDATA: join(root, 'absent-local'),
      WORKBUDDY_CLI_PATH: '',
      WORKBUDDY_ELECTRON_PATH: '',
    },
    spawnSync: ((command: string) => {
      launchedRuntime = command
      return detected()
    }) as never,
  })
  t.after(() => driver.dispose())
  assert.deepEqual(await driver.detect(), { installed: true, version: '2.156.0', command: entry })
  assert.equal(launchedRuntime, win32.join(app, 'WorkBuddyAI.exe'))
})
