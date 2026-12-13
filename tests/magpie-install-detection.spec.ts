import assert from 'node:assert/strict'
import test from 'node:test'
import childProcess from 'node:child_process'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import {
  MagpieInstallDetectionService,
  normalizeCustomCommand,
  parseMagpieVersion,
  type MagpieCliRunResult,
} from '../src/host/cli-adapters/magpie-detection.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { FeatureRegistry } from '../src/features/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { createCodingNsRpcHandler, createCodingNsSettingsRpcHandler, registerCodingNsRpc } from '../src/host/rpc.js'
import { MagpieWebService } from '../src/host/cli-adapters/magpie-web.js'
import { MagpieUpdateService } from '../src/host/cli-adapters/magpie-update.js'
import type { MagpieCommandStore } from '../src/host/cli-adapters/magpie-command-store.js'
import { DEFAULT_CODINGNS_SETTINGS } from '../src/shared/contracts/config.js'
import type { MagpieInstallDetection } from '../src/shared/contracts/magpie-management.js'
import { magpieManagementFeature } from '../src/client/features/magpie-management.js'
import { cliAdaptersFeature } from '../src/client/features/cli-adapters.js'
import { CodingNsSettingsSection } from '../src/client/settings-section.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'
import { Children, isValidElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { normalizeDetection, readMagpieDetection } from '../src/client/feature-requirement.js'
import { en, zh } from '../src/client/locales/magpie.js'

interface Fixture {
  readonly platform: NodeJS.Platform
  readonly environment: NodeJS.ProcessEnv
  /** 可执行文件：路径 → 已存在的文件。 */
  readonly files?: readonly string[]
  /** 目录项：目录 → 名称列表。 */
  readonly directories?: Readonly<Record<string, readonly string[]>>
  /** 运行结果：入口 → 版本输出。 */
  readonly runs?: Readonly<Record<string, MagpieCliRunResult>>
  readonly pathHit?: string | null
  /** PATH after the Host has read the platform environment; on Windows this models registry PATH. */
  readonly pathEntries?: string
}

const NOW = Date.parse('2026-10-23T00:00:00Z')

/** Windows 环境变量本身就是 Windows 风格路径，因此不走 posix join。 */
const WINDOWS_ENVIRONMENT = {
  USERPROFILE: 'C:\\Users\\dev',
  APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
} as const

/** 宿主登录 Shell 的 PATH 是真实环境；测试固定为空，避免本机安装影响结论。 */
const emptyPath = (): string => ''

function memoryCommandStore(): MagpieCommandStore {
  let command: string | null = null
  return { read: async () => command, write: async (value) => { command = value } }
}

function serviceFor(fixture: Fixture): MagpieInstallDetectionService {
  const files = new Set((fixture.files ?? []).map(path => fixture.platform === 'win32' ? path.toLowerCase() : path))
  return new MagpieInstallDetectionService({
    platform: fixture.platform,
    environment: fixture.environment,
    now: () => NOW,
    resolvePath: async () => fixture.pathHit ?? null,
    isExecutable: async path => files.has(fixture.platform === 'win32' ? path.toLowerCase() : path),
    listDirectory: async directory => fixture.directories?.[directory] ?? [],
    pathEntries: () => fixture.pathEntries ?? emptyPath(),
    runVersion: async (command) => {
      const key = fixture.platform === 'win32' ? command.toLowerCase() : command
      const run = Object.entries(fixture.runs ?? {}).find(([entry]) => (fixture.platform === 'win32' ? entry.toLowerCase() : entry) === key)
      return run?.[1] ?? null
    },
  })
}

function okVersion(text: string): MagpieCliRunResult {
  return { status: 0, stdout: text, stderr: '', timedOut: false }
}

test('injected Windows detection prefers the EXE from where output and retains COM/CMD/BAT fallbacks', async t => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'linux' })
  t.after(() => {
    Object.defineProperty(process, 'platform', platformDescriptor)
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  // Exercise the alternate-platform resolver without requiring a real Windows system directory.
  t.mock.method(fsPromises, 'stat', async (path: string) => {
    assert.match(path, /where\.exe$/iu)
    return { isFile: () => true }
  })
  t.mock.method(fsPromises, 'access', async (path: string) => { assert.match(path, /where\.exe$/iu) })
  syncBuiltinESMExports()
  let whereOutput = ''
  t.mock.method(childProcess.ChildProcess.prototype, 'spawn', function(this: childProcess.ChildProcess, options: { file: string }) {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    this.stdout = stdout
    this.stderr = stderr
    const isWhere = /where\.exe$/iu.test(options.file)
    assert.ok(isWhere || /powershell\.exe$/iu.test(options.file))
    process.nextTick(() => {
      stdout.end(isWhere ? whereOutput : '{}')
      stderr.end()
      this.emit('close', 0, null)
    })
    return 0
  })
  for (const [entries, expected] of [
    [['magpie.com', 'magpie.exe', 'magpie.cmd'], 'magpie.exe'],
    [['magpie.com', 'magpie.cmd', 'magpie.bat'], 'magpie.com'],
    [['magpie.cmd', 'magpie.bat'], 'magpie.cmd'],
    [['magpie.bat'], 'magpie.bat'],
    [['C:\\First\\magpie.cmd', 'D:\\Second\\magpie.exe'], 'C:\\First\\magpie.cmd'],
  ] as const) {
    whereOutput = entries.map(entry => entry.includes('\\') ? entry : `C:\\Magpie\\${entry}`).join('\r\n')
    const service = new MagpieInstallDetectionService({
      platform: 'win32', environment: {}, pathEntries: emptyPath,
      listDirectory: async () => [], isExecutable: async () => true,
      runVersion: async () => okVersion('magpie 0.1.1330'),
    })
    const detection = await service.detect()
    assert.equal(detection.command, expected.includes('\\') ? expected : `C:\\Magpie\\${expected}`)
    assert.equal(detection.source, 'path')
  }
})

test('macOS detection follows the login-shell PATH and reports the Homebrew Magpie version', async () => {
  const service = serviceFor({
    platform: 'darwin',
    environment: { HOME: '/Users/dev', PATH: '/usr/bin:/bin' },
    pathHit: '/opt/homebrew/bin/magpie',
    files: ['/opt/homebrew/bin/magpie'],
    runs: { '/opt/homebrew/bin/magpie': okVersion('magpie 0.1.1330\n') },
  })
  const detection = await service.detect()
  assert.deepEqual(detection, {
    installed: true,
    platform: 'macos',
    source: 'path',
    command: '/opt/homebrew/bin/magpie',
    version: '0.1.1330',
    reason: null,
    checkedAt: '2026-10-23T00:00:00.000Z',
  })
  assert.equal(MagpieInstallDetectionService.isUsable(detection), true)
})

test('macOS detection falls back to user bin directories when PATH is not populated by the launcher', async () => {
  const service = serviceFor({
    platform: 'darwin',
    environment: { HOME: '/Users/dev' },
    pathHit: null,
    files: ['/Users/dev/.local/bin/magpie'],
    runs: { '/Users/dev/.local/bin/magpie': okVersion('magpie 0.1.1295') },
  })
  const detection = await service.detect()
  assert.equal(detection.installed, true)
  assert.equal(detection.source, 'common-location')
  assert.equal(detection.command, '/Users/dev/.local/bin/magpie')
  assert.equal(detection.version, '0.1.1295')
})

test('Windows detection prefers the npm .cmd shim and never treats the extensionless shim as runnable', async () => {
  const service = serviceFor({
    platform: 'win32',
    environment: WINDOWS_ENVIRONMENT,
    pathHit: null,
    directories: {
      'C:\\Users\\dev\\AppData\\Roaming\\npm': ['magpie', 'magpie.cmd', 'magpie.ps1'],
    },
    runs: { 'C:\\Users\\dev\\AppData\\Roaming\\npm\\magpie.cmd': okVersion('magpie 0.1.1330') },
  })
  const detection = await service.detect()
  assert.equal(detection.platform, 'windows')
  assert.equal(detection.installed, true)
  assert.equal(detection.command, 'C:\\Users\\dev\\AppData\\Roaming\\npm\\magpie.cmd', 'the POSIX-style npm shim is skipped in favour of magpie.cmd')
  assert.equal(detection.version, '0.1.1330')
})

test('Windows detection finds a standalone install outside PATH through the common locations', async () => {
  const service = serviceFor({
    platform: 'win32',
    environment: WINDOWS_ENVIRONMENT,
    pathHit: null,
    directories: {
      'C:\\Users\\dev\\AppData\\Local\\pnpm': ['magpie.exe'],
    },
    runs: { 'C:\\Users\\dev\\AppData\\Local\\pnpm\\magpie.exe': okVersion('magpie 0.1.1318') },
  })
  const detection = await service.detect()
  assert.equal(detection.installed, true)
  assert.equal(detection.command, 'C:\\Users\\dev\\AppData\\Local\\pnpm\\magpie.exe')
})

test('Windows detection reads the registry-derived PATH and finds the GitHub installer binary', async () => {
  const directory = 'C:\\Users\\dev\\tools\\magpie'
  const service = serviceFor({
    platform: 'win32',
    environment: WINDOWS_ENVIRONMENT,
    pathHit: null,
    pathEntries: `${directory};C:\\Windows\\System32`,
    directories: {
      [directory]: ['magpie-cli-windows-amd64.exe'],
    },
    runs: { [`${directory}\\magpie-cli-windows-amd64.exe`]: okVersion('magpie 0.1.1352') },
  })
  const detection = await service.detect()
  assert.equal(detection.installed, true)
  assert.equal(detection.source, 'common-location')
  assert.equal(detection.command, `${directory}\\magpie-cli-windows-amd64.exe`)
  assert.equal(detection.version, '0.1.1352')
})

test('Windows detection checks the official installer user bin directory', async () => {
  const directory = 'C:\\Users\\dev\\.local\\bin'
  const service = serviceFor({
    platform: 'win32',
    environment: WINDOWS_ENVIRONMENT,
    pathHit: null,
    directories: { [directory]: ['magpie.exe'] },
    runs: { [`${directory}\\magpie.exe`]: okVersion('magpie 0.1.1352') },
  })
  const detection = await service.detect()
  assert.equal(detection.installed, true)
  assert.equal(detection.command, `${directory}\\magpie.exe`)
  assert.equal(detection.version, '0.1.1352')
})

test('an entry that exists but cannot run is reported as installed-but-unusable', async () => {
  const service = serviceFor({
    platform: 'darwin',
    environment: { HOME: '/Users/dev' },
    pathHit: '/usr/local/bin/magpie',
    files: ['/usr/local/bin/magpie'],
    runs: { '/usr/local/bin/magpie': { status: 1, stdout: '', stderr: 'boom', timedOut: false } },
  })
  const detection = await service.detect()
  assert.equal(detection.installed, true)
  assert.equal(detection.version, null)
  assert.equal(detection.reason, 'launch')
  assert.equal(MagpieInstallDetectionService.isUsable(detection), false, 'only a runnable entry with a version may enable the module')
})

test('a successful version probe ignores unrelated diagnostics on stderr', async () => {
  const service = serviceFor({
    platform: 'darwin',
    environment: { HOME: '/Users/dev' },
    pathHit: '/Users/dev/.local/bin/magpie',
    files: ['/Users/dev/.local/bin/magpie'],
    runs: {
      '/Users/dev/.local/bin/magpie': {
        status: 0,
        stdout: 'magpie 0.1.3251\n',
        stderr: '2026/11/07 plugin: host starts with HTTPS_PROXY=http://127.0.0.1:7897\n',
        timedOut: false,
      },
    },
  })
  const detection = await service.detect()
  assert.equal(detection.installed, true)
  assert.equal(detection.version, '0.1.3251')
  assert.equal(detection.reason, null)
  assert.equal(MagpieInstallDetectionService.isUsable(detection), true)
})

test('detection reports missing when neither PATH nor common locations contain Magpie', async () => {
  const service = serviceFor({ platform: 'win32', environment: WINDOWS_ENVIRONMENT, pathHit: null })
  const detection = await service.detect()
  assert.equal(detection.installed, false)
  assert.equal(detection.command, null)
  assert.equal(detection.platform, 'windows')
  assert.equal(MagpieInstallDetectionService.isUsable(detection), false)
})

test('a custom absolute path overrides automatic lookup while invalid input falls back to auto detection', async () => {
  const service = serviceFor({
    platform: 'darwin',
    environment: { HOME: '/Users/dev' },
    pathHit: '/opt/homebrew/bin/magpie',
    files: ['/opt/homebrew/bin/magpie', '/Users/dev/tools/magpie'],
    runs: {
      '/Users/dev/tools/magpie': okVersion('magpie 0.2.0'),
      '/opt/homebrew/bin/magpie': okVersion('magpie 0.1.1330'),
    },
  })
  const custom = await service.detect({ commandPath: '/Users/dev/tools/magpie' })
  assert.equal(custom.source, 'custom')
  assert.equal(custom.version, '0.2.0')

  const automatic = await serviceFor({
    platform: 'darwin',
    environment: { HOME: '/Users/dev' },
    pathHit: '/opt/homebrew/bin/magpie',
    runs: { '/opt/homebrew/bin/magpie': okVersion('magpie 0.1.1330') },
  }).detect({ commandPath: 'magpie --version; rm -rf /' })
  assert.equal(automatic.source, 'path', 'a bare command or shell fragment is never executed')
  assert.equal(automatic.version, '0.1.1330')
})

test('custom command normalization accepts only absolute file paths', () => {
  assert.equal(normalizeCustomCommand(' /usr/local/bin/magpie '), '/usr/local/bin/magpie')
  assert.equal(normalizeCustomCommand('C:\\Users\\dev\\npm\\magpie.cmd'), 'C:\\Users\\dev\\npm\\magpie.cmd')
  assert.equal(normalizeCustomCommand(' D:\\Program Files\\magpie\\magpie-windows-amd64.exe '), 'D:\\Program Files\\magpie\\magpie-windows-amd64.exe')
  assert.equal(normalizeCustomCommand('/Users/dev/My Tools/magpie'), '/Users/dev/My Tools/magpie')
  assert.equal(normalizeCustomCommand('\\\\server\\share\\magpie.exe'), '\\\\server\\share\\magpie.exe')
  assert.equal(normalizeCustomCommand('magpie'), null)
  assert.equal(normalizeCustomCommand('/usr/local/bin/magpie --flag'), null)
  assert.equal(normalizeCustomCommand('/usr/local/bin/magpie; whoami'), null)
  assert.equal(normalizeCustomCommand('"D:\\Program Files\\magpie\\magpie.exe"'), null)
  assert.equal(normalizeCustomCommand('D:\\Program Files\\magpie\\magpie.exe --version'), null)
  assert.equal(normalizeCustomCommand('/Users/dev/My\tTools/magpie'), null)
  assert.equal(normalizeCustomCommand('/usr/local/bin/magpie\n--flag'), null)
  assert.equal(normalizeCustomCommand('   '), null)
  assert.equal(normalizeCustomCommand(''), null)
})

test('version parsing fails closed on unexpected output and non-zero exits', () => {
  assert.equal(parseMagpieVersion(0, 'magpie 0.1.1330\n', ''), '0.1.1330')
  assert.equal(parseMagpieVersion(0, 'magpie v0.1.1330', ''), '0.1.1330')
  assert.equal(parseMagpieVersion(1, 'magpie 0.1.1330', ''), null)
  assert.equal(parseMagpieVersion(0, 'magpie dev-build', ''), null)
  assert.equal(parseMagpieVersion(0, `magpie 0.1.1330 ${'x'.repeat(400)}`, ''), null)
})

test('Host settings reject enabling Magpie management without a usable local install', async () => {
  const writes: unknown[] = []
  const value = { ...DEFAULT_CODINGNS_SETTINGS, modules: {} }
  const provider = {
    writable: true,
    describe: () => [{ ns: 'codingns', revision: 1, value }],
    get: () => value,
    mutate: async (_namespace: string, operations: unknown) => { writes.push(operations) },
  }
  const missing: MagpieInstallDetection = {
    installed: false, platform: 'macos', source: null, command: null, version: null, reason: null, checkedAt: 'now',
  }
  const blocked = createCodingNsSettingsRpcHandler(provider as never, { detectMagpie: async () => missing })
  await assert.rejects(
    blocked('set', { ops: [{ op: 'set', path: ['modules', 'magpieManagement'], value: true }] }),
    (error: unknown) => (error as { code?: string }).code === 'CODINGNS_MAGPIE_NOT_INSTALLED',
  )
  assert.deepEqual(writes, [], 'the rejected write never reaches the settings provider')

  // 关闭（或写入其他模块）不需要探测，避免卸载后无法关闭。
  await blocked('set', { ops: [{ op: 'set', path: ['modules', 'magpieManagement'], value: false }] })
  await blocked('set', { ops: [{ op: 'set', path: ['modules', 'cliAdapters'], value: true }] })
  assert.equal(writes.length, 2)

  const installed: MagpieInstallDetection = { ...missing, installed: true, source: 'path', command: '/opt/homebrew/bin/magpie', version: '0.1.1330' }
  const allowed = createCodingNsSettingsRpcHandler(provider as never, { detectMagpie: async () => installed })
  await allowed('set', { ops: [{ op: 'set', path: ['modules', 'magpieManagement'], value: true }] })
  assert.equal(writes.length, 3, 'a runnable install allows the enable write')
})

test('Magpie detection is a Host RPC available before the module is enabled', async (t) => {
  const table = new CodingNsRpcTable()
  const detection = serviceFor({
    platform: 'darwin',
    environment: { HOME: '/Users/dev' },
    pathHit: '/opt/homebrew/bin/magpie',
    runs: { '/opt/homebrew/bin/magpie': okVersion('magpie 0.1.1330') },
  })
  const settings = { ...DEFAULT_CODINGNS_SETTINGS, modules: { magpieManagement: false } }
  const registry = new FeatureRegistry({ rpc: table, settings: { get: () => settings, watch: () => () => undefined } } as never)
  registry.register(createCliAdaptersFeature({
    registry: new CodingNsCliAdapterRegistry([]),
    magpieDetection: detection,
    magpieCommandStore: memoryCommandStore(),
    // Host 的安装探测在启用后仍会重新探测；测试固定为同一个替身，避免读取真实登录 Shell。
    magpieDetectionOptions: { platform: 'darwin', environment: { HOME: '/Users/dev' }, pathEntries: emptyPath },
  }))
  await registry.start('cliAdapters')
  t.after(() => registry.disable('cliAdapters'))

  const probe = table.resolve('magpie/management/detection')!
  const result = await probe.handler(probe.action, {}) as MagpieInstallDetection
  assert.equal(result.installed, true)
  assert.equal(result.version, '0.1.1330')
  assert.equal(result.command, '/opt/homebrew/bin/magpie')

  // 未启用时，探测之外的 Magpie RPC 仍被拒绝。
  const snapshot = table.resolve('magpie/management/snapshot')!
  await assert.rejects(snapshot.handler(snapshot.action, {}), /disabled/u)

  // 用户手动指定一个不存在的入口：自动探测结果不被复用（否则会误判为已安装）。
  const custom = await probe.handler(probe.action, { commandPath: '/Users/dev/tools/missing-magpie', force: true }) as MagpieInstallDetection
  assert.equal(custom.installed, false, 'a custom path never falls back to the automatic PATH hit')

  // 非绝对路径不是手动入口：请求与注入替身放在同一个对象里也会被忽略，仍按自动探测处理。
  const ignored = await probe.handler(probe.action, {
    commandPath: 'magpie --version',
    platform: 'darwin',
    pathEntries: [],
    environment: {},
  }) as MagpieInstallDetection
  assert.equal(ignored.installed, true)
  assert.notEqual(ignored.command, '/Users/dev/tools/missing-magpie')
})

test('Magpie detection RPC is owner-only on the Connection channel and closed on the legacy fetch route', async () => {
  const table = new CodingNsRpcTable()
  table.register('magpie', async () => ({ ok: true }))
  const owner = { operator: 'operator', browserPeer: 'browser' }
  const handler = createCodingNsRpcHandler(table, { connection: owner })
  const limited = await handler('magpie/management/detection', {}, new AbortController().signal, { principal: { kind: 'session' } })
  assert.equal(limited.ok, false)
  assert.equal(limited.ok === false && limited.error.code, 'CODINGNS_RPC_FORBIDDEN')
})

test('a successful manual path is shared by Host detection, the real settings gate, and Web startup', async (t) => {
  const command = 'D:\\Program Files\\magpie\\magpie-windows-amd64.exe'
  const slowCommand = 'C:\\tools\\slow-magpie.exe'
  let finishSlow: (() => void) | undefined
  const calls: string[] = []
  const starts: (string | null)[] = []
  let runnable = true
  const commandStore = memoryCommandStore()
  // Intercept the default Web service before it can start a real child or make API reads.
  t.mock.method(MagpieWebService.prototype, 'start', async function (this: MagpieWebService) {
    starts.push((this as unknown as { startupCommand: () => string | null }).startupCommand())
  })
  t.mock.method(MagpieUpdateService.prototype, 'startBackgroundChecks', () => {})
  const table = new CodingNsRpcTable()
  let settings = { ...DEFAULT_CODINGNS_SETTINGS, modules: { magpieManagement: false } }
  const listeners = new Set<(next: typeof settings, previous: typeof settings) => void>()
  const registry = new FeatureRegistry({
    rpc: table,
    settings: {
      get: () => settings,
      watch: (listener: (next: typeof settings, previous: typeof settings) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  } as never)
  registry.register(createCliAdaptersFeature({
    registry: new CodingNsCliAdapterRegistry([]),
    magpieCommandStore: commandStore,
    magpieDetectionOptions: {
      platform: 'win32', environment: WINDOWS_ENVIRONMENT, pathEntries: emptyPath,
      resolvePath: async () => null, listDirectory: async () => [],
      runVersion: async (path) => {
        calls.push(path)
        if (path === slowCommand) return new Promise(resolve => { finishSlow = () => resolve(okVersion('magpie 0.1.1330')) })
        return path === command && runnable ? okVersion('magpie 0.1.1358') : null
      },
    },
  }))
  await registry.start('cliAdapters')
  t.after(() => registry.disable('cliAdapters'))
  let disposeRpc: (() => Promise<void>) | undefined
  registerCodingNsRpc({
    effect(effect: () => () => Promise<void>) { disposeRpc = effect() },
    webServer: { register() { return () => {} } },
    connection: { fetch: { register() { return () => {} } } },
  } as never, table, {
    writable: true,
    describe: () => [{ ns: 'codingns', revision: 1, value: settings }],
    get: () => settings,
    mutate: async (_namespace, operations) => {
      const previous = settings
      settings = { ...settings, modules: { magpieManagement: operations[0]?.value === true } }
      for (const listener of listeners) listener(settings, previous)
    },
  })
  t.after(async () => { await disposeRpc?.() })
  const probe = table.resolve('magpie/management/detection')!
  const setting = table.resolve('settings/set')!
  const toggle = (value: boolean) => setting.handler(setting.action, {
    ops: [{ op: 'set', path: ['modules', 'magpieManagement'], value }],
  })

  assert.equal((await probe.handler(probe.action, {}) as MagpieInstallDetection).installed, false)
  await assert.rejects(toggle(true), { code: 'CODINGNS_MAGPIE_NOT_INSTALLED' })
  const olderProbe = probe.handler(probe.action, { commandPath: slowCommand, force: true })
  const detected = await probe.handler(probe.action, { commandPath: command, force: true }) as MagpieInstallDetection
  assert.equal(detected.command, command)
  assert.equal(detected.version, '0.1.1358')
  assert.equal(await commandStore.read(), command)
  assert.ok(finishSlow)
  finishSlow()
  await olderProbe
  assert.equal((await probe.handler(probe.action, {}) as MagpieInstallDetection).command, command)
  assert.deepEqual(starts, [], 'manual detection alone never enables or starts Web')

  await toggle(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settings.modules.magpieManagement, true)
  assert.deepEqual(starts, [command], 'the default Web startup reads the manual command, not PATH')
  assert.equal(calls.filter(path => path === command).length, 2, 'the settings gate revalidates the selected command')

  const invalid = await probe.handler(probe.action, { commandPath: 'C:\\missing\\magpie.exe', force: true }) as MagpieInstallDetection
  assert.equal(invalid.installed, false)
  assert.equal(await commandStore.read(), command, 'failed probes do not overwrite the saved path')
  assert.equal((await probe.handler(probe.action, {}) as MagpieInstallDetection).command, command,
    'a failed custom probe does not replace the previously working path')

  await toggle(false)
  await new Promise(resolve => setImmediate(resolve))
  runnable = false
  await assert.rejects(toggle(true), { code: 'CODINGNS_MAGPIE_NOT_INSTALLED' })
  assert.equal(settings.modules.magpieManagement, false, 'a removed command cannot be enabled using a cached success')
  await toggle(false)
  const disposedProbe = probe.handler(probe.action, { commandPath: slowCommand, force: true })
  await registry.disable('cliAdapters')
  const startsBeforeDisposal = starts.length
  finishSlow()
  await disposedProbe
  assert.equal(await commandStore.read(), command, 'late probes cannot overwrite the saved path after disposal')
  assert.equal(starts.length, startsBeforeDisposal, 'a late probe cannot restart a disposed feature')
  await assert.rejects(toggle(true), { code: 'CODINGNS_MAGPIE_NOT_INSTALLED' })
})

test('the Magpie card and its panel share manual detection state and keep disabling available', async (t) => {
  const command = 'C:\\Users\\dev\\Desktop\\magpie-windows-amd64.exe'
  const calls: unknown[] = []
  const writes: unknown[] = []
  const services = {
    rpc: { call: async (_channel: string, _endpoint: string, payload: unknown) => {
      calls.push(payload)
      const custom = (payload as { commandPath?: string }).commandPath === command
      return { ok: true as const, value: {
        installed: custom, platform: 'windows', source: custom ? 'custom' : null,
        command: custom ? command : null, version: custom ? '0.1.1358' : null, reason: null, checkedAt: 'now',
      } }
    } },
    settings: { mutate: async (operations: unknown) => { writes.push(operations); return true } },
    dshVersion: '0.2.1-rc.3',
    locale: { bind: () => (key: string) => key, subscribe: () => () => undefined, getSnapshot: () => ({ revision: 0 }) },
  }
  const registry = new FeatureRegistry({} as never)
  registry.register(magpieManagementFeature)
  const snapshot = { status: 'ready', writable: true, value: { ...DEFAULT_CODINGNS_SETTINGS, modules: {} }, revision: 1 }
  const section = createHookRenderer(CodingNsSettingsSection as never, {
    settings: { subscribe: () => () => undefined, getSnapshot: () => snapshot }, registry, services,
  } as never)
  t.after(() => section.dispose())
  const elements = (node: ReactNode): ReactElement<any>[] => isValidElement<{ children?: ReactNode }>(node)
    ? [node as ReactElement<any>, ...Children.toArray((node as ReactElement<any>).props.children).flatMap(elements)] : []
  const entry = elements(section.render() as ReactNode).find(element => element.props.entry?.module === magpieManagementFeature)!
  const card = createHookRenderer(entry.type as (props: any) => ReactElement, entry.props)
  t.after(() => card.dispose())
  const switchIn = (output: ReactNode) => elements(output).find(element => typeof element.props.onChange === 'function')!
  assert.equal(switchIn(card.render()).props.disabled, true, 'enable is blocked while checking')
  await new Promise(resolve => setImmediate(resolve))
  let output = card.render()
  assert.equal(switchIn(output).props.disabled, true, 'automatic lookup did not find Magpie')
  elements(output).find(element => element.type === 'details')!.props.onToggle({ currentTarget: { open: true } })
  const panelIn = (tree: ReactNode) => elements(tree).find(element => element.type === magpieManagementFeature.settingsPanel)!
  let panelElement = panelIn(card.render())
  const panel = createHookRenderer(panelElement.type as (props: any) => ReactElement, panelElement.props)
  t.after(() => panel.dispose())
  const buttonIn = (tree: ReactNode, key: string) => elements(tree).find(element => element.type === 'button' && element.props.children === key)!
  buttonIn(panel.render(), 'magpie.install.customToggle').props.onClick()
  elements(panel.render()).find(element => element.type === 'input')!.props.onChange({ currentTarget: { value: command } })
  buttonIn(panel.render(), 'magpie.install.customApply').props.onClick()
  assert.equal(switchIn(card.render()).props.disabled, true)
  await new Promise(resolve => setImmediate(resolve))
  output = card.render()
  assert.equal(switchIn(output).props.disabled, false, 'manual success unlocks the same card switch')
  assert.equal(elements(output).some(element => element.props['data-codingns-requirement'] !== undefined), false)
  panelElement = panelIn(output)
  assert.equal(elements(panel.render(panelElement.props)).find(element => element.props['data-state'])!.props['data-state'], 'ready')
  assert.deepEqual(calls, [{}, { commandPath: command, force: true }], 'the panel does not issue an independent automatic check')
  switchIn(output).props.onChange(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, [[{ op: 'set', path: ['modules', 'magpieManagement'], value: true }]])

  buttonIn(panel.render(), 'magpie.install.customReset').props.onClick()
  card.render()
  await new Promise(resolve => setImmediate(resolve))
  output = card.render({ ...entry.props, snapshot: { ...snapshot, value: { ...snapshot.value, modules: { magpieManagement: true } } } })
  assert.deepEqual(calls.at(-1), { force: true, resetCommand: true })
  assert.equal(switchIn(output).props.disabled, false, 'an enabled module can still be disabled when detection fails')
  switchIn(output).props.onChange(false)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes.at(-1), [{ op: 'set', path: ['modules', 'magpieManagement'], value: false }])
})

test('client detection reader maps RPC failures to stable states', async () => {
  const ok = await readMagpieDetection({ rpc: { call: async () => ({ ok: true as const, value: {
    installed: true, platform: 'windows', source: 'path', command: 'C:\\npm\\magpie.cmd', version: '0.1.1330', reason: null, checkedAt: 'now',
  } }) } })
  assert.equal(ok.state, 'ready')

  const missing = await readMagpieDetection({ rpc: { call: async () => ({ ok: true as const, value: {
    installed: false, platform: 'macos', source: null, command: null, version: null, reason: null, checkedAt: 'now',
  } }) } })
  assert.equal(missing.state, 'missing')

  const outdatedHost = await readMagpieDetection({ rpc: { call: async () => ({ ok: false as const, error: { code: 'CODINGNS_RPC_NOT_FOUND', message: 'unknown' } }) } })
  assert.equal(outdatedHost.state, 'unavailable')
  assert.equal(outdatedHost.failure, 'host-rpc-outdated')

  const failedHost = await readMagpieDetection({ rpc: { call: async () => ({ ok: false as const, error: { code: 'X', message: 'host down' } }) } })
  assert.equal(failedHost.state, 'unavailable')
  assert.equal(failedHost.failure, 'host-request-failed')

  assert.equal(normalizeDetection({ installed: 'yes' }), null, 'an unknown payload never counts as installed')
})

test('Magpie install panel ships platform-specific install guidance in both locales', () => {
  // 面板本身依赖 React hook，行为由下面的 requireRender 与设置页测试覆盖；这里只守词典。
  assert.equal(magpieManagementFeature.settingsPanel?.name, 'MagpieInstallPanel')
  for (const key of ['magpie.install.installHelp.macos', 'magpie.install.installHelp.windows', 'magpie.install.installHelp.linux']) {
    assert.equal(typeof en[key], 'string', `${key} has English copy`)
    assert.equal(typeof zh[key], 'string', `${key} has Chinese copy`)
  }
  assert.notEqual(en['magpie.install.installHelp.windows'], en['magpie.install.installHelp.macos'], 'Windows guidance lists its own search locations')
})

test('only the Magpie card reads the install detection; every other card stays free of detection notes', async (t) => {
  const calls: string[] = []
  const registry = new FeatureRegistry({} as never)
  registry.register(cliAdaptersFeature)
  registry.register({
    descriptor: { name: 'sessionTranslation', version: '0.1.0', enabledByDefault: true, dependencies: [], runtime: 'client', ui: { label: 'Session translation', description: 'Translate sessions.', order: 32 } },
    start: () => undefined,
  } as never)
  registry.register(magpieManagementFeature)
  const services = {
    rpc: { call: async (_channel: string, endpoint: string) => { calls.push(endpoint); return { ok: true as const, value: null } } },
    dshVersion: '0.2.1-rc.2',
    locale: { bind: () => (key: string) => key, subscribe: () => () => undefined, getSnapshot: () => ({ revision: 0 }) },
  }
  const settings = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ status: 'ready', writable: true, value: { ...DEFAULT_CODINGNS_SETTINGS, modules: {} }, revision: 1 }),
  }
  const section = createHookRenderer(CodingNsSettingsSection as never, { settings, registry, services } as never)
  t.after(() => section.dispose())

  const elements = (node: ReactNode): ReactElement<any>[] => isValidElement<{ children?: ReactNode }>(node)
    ? [node as ReactElement<any>, ...Children.toArray((node as ReactElement<any>).props.children).flatMap(elements)]
    : []
  const sectionOutput = elements(section.render() as ReactNode)
  for (const entry of registry.modules().flatMap(module => sectionOutput.find(element => element.props.entry?.module === module) ?? [])) {
    const card = createHookRenderer(entry.type as (props: any) => ReactElement, entry.props)
    try {
      card.render(entry.props)
      const rendered = elements(card.render(entry.props) as ReactNode)
      const note = rendered.find(element => element.props?.['data-codingns-requirement'] !== undefined)
      if (entry.props.entry.module === magpieManagementFeature) {
        assert.ok(note !== undefined, 'the Magpie card explains the detection state before it can be enabled')
        assert.equal(note.props.role, 'status')
      } else {
        assert.equal(note, undefined, `${entry.props.entry.module.descriptor.name} must not render a Magpie detection note`)
      }
    } finally {
      card.dispose()
    }
  }
  // 只有 Magpie 卡片请求探测；其他模块的卡片不发任何与 Magpie 相关的 RPC。
  assert.deepEqual([...new Set(calls)], ['magpie/management/detection'])
})
