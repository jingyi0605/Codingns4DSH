import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import type { SpawnSyncOptions } from 'node:child_process'
import { ZcodeAppServerDriver } from '../data/build/dist/host/cli-adapters/zcode-driver.js'
import { resolveZCodeDesktopRuntime } from '../data/build/dist/host/cli-adapters/desktop-app-runtime.js'
import { WorkBuddyCliDriver } from '../data/build/dist/host/cli-adapters/codebuddy-driver.js'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { adapterInstallPathEnvVar } from '../data/build/dist/host/cli-adapters/install-location-override.js'

function createFakeZCodeInstall(root: string): { readonly appRoot: string; readonly entry: string; readonly exe: string } {
  const appRoot = join(root, 'ZCode')
  const entry = join(appRoot, 'resources', 'glm', 'zcode.cjs')
  const exe = join(appRoot, 'ZCode.exe')
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(entry, '// fake zcode bundled entry\n')
  writeFileSync(exe, '')
  return { appRoot, entry, exe }
}

function createFakeWorkBuddyInstall(root: string, exeName = 'Workbuddy.exe'): { readonly appRoot: string; readonly entry: string; readonly exe: string } {
  const appRoot = join(root, 'WorkBuddy')
  const entry = join(appRoot, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy')
  const exe = join(appRoot, exeName)
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(entry, '#!/usr/bin/env node\n')
  writeFileSync(exe, '')
  return { appRoot, entry, exe }
}

const missingSpawn = (() => ({ status: 1, stdout: '', stderr: '' })) as never
const workBuddyOkSpawn = (() => ({ status: 0, stdout: '2.156.0\n--acp  Start ACP', stderr: '' })) as never

test('ZCode 默认路径命中、配置路径命中（目录/exe/入口文件）与配置不存在三种情况', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codingns-zcode-override-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const defaultProgramFiles = join(root, 'DefaultProgramFiles')
  const customDrive = join(root, 'DriveD', 'CustomApps')
  const defaultInstall = createFakeZCodeInstall(defaultProgramFiles)
  const customInstall = createFakeZCodeInstall(customDrive)

  // 1) 默认路径命中（未配置覆盖环境变量）
  const defaultDriver = new ZcodeAppServerDriver({
    platform: 'win32',
    homeDirectory: home,
    binaries: ['missing-zcode-cli'],
    environment: { ProgramFiles: defaultProgramFiles, LOCALAPPDATA: join(root, 'absent-local') },
    spawnSync: missingSpawn,
  })
  t.after(() => defaultDriver.dispose())
  const defaultResult = await defaultDriver.detect()
  assert.equal(defaultResult.installed, true)
  assert.equal(realpathSync.native(defaultResult.command!), realpathSync.native(defaultInstall.entry))

  // 2) 配置路径命中：覆盖目录、覆盖主程序 exe、直接覆盖 zcode.cjs，均优先命中自定义目录而非默认目录
  for (const configuredPath of [customInstall.appRoot, customInstall.exe, customInstall.entry]) {
    const customRuntime = resolveZCodeDesktopRuntime({
      platform: 'win32',
      home,
      environment: {
        ProgramFiles: defaultProgramFiles,
        CODINGNS_AGENT_ZCODE_PATH: configuredPath,
      },
    })
    assert.equal(customRuntime?.entry, customInstall.entry)

    const customDriver = new ZcodeAppServerDriver({
      platform: 'win32',
      homeDirectory: home,
      binaries: ['missing-zcode-cli'],
      environment: {
        ProgramFiles: defaultProgramFiles,
        CODINGNS_AGENT_ZCODE_PATH: configuredPath,
      },
      spawnSync: missingSpawn,
    })
    t.after(() => customDriver.dispose())
    const customResult = await customDriver.detect()
    assert.equal(customResult.installed, true)
    assert.equal(customResult.command, customInstall.entry)
  }

  // 3) 配置了但不存在：不得静默回退默认目录，明确报告错误并提示检查环境变量
  const missingOverrideDriver = new ZcodeAppServerDriver({
    platform: 'win32',
    homeDirectory: home,
    binaries: ['missing-zcode-cli'],
    environment: {
      ProgramFiles: defaultProgramFiles,
      CODINGNS_AGENT_ZCODE_PATH: join(root, 'DriveD', 'DoesNotExist'),
    },
    spawnSync: missingSpawn,
  })
  t.after(() => missingOverrideDriver.dispose())
  const missingOverrideResult = await missingOverrideDriver.detect()
  assert.equal(missingOverrideResult.installed, false)
  assert.equal(missingOverrideResult.detectionFailure, 'launch')
  assert.match(missingOverrideResult.diagnostic ?? '', /CODINGNS_AGENT_ZCODE_PATH/u)
  assert.match(missingOverrideResult.diagnostic ?? '', /不存在/u)

  // 4) 未配置且默认路径也不存在：明确提示可通过 CODINGNS_AGENT_ZCODE_PATH 配置
  const absentDriver = new ZcodeAppServerDriver({
    // 不让其它盘的真实 ZCode 安装改变「未安装」夹具。默认发现由上面的用例覆盖。
    desktopRuntime: null,
    platform: 'win32',
    homeDirectory: home,
    binaries: ['missing-zcode-cli'],
    environment: { ProgramFiles: join(root, 'absent-pf'), LOCALAPPDATA: join(root, 'absent-local') },
    spawnSync: missingSpawn,
  })
  t.after(() => absentDriver.dispose())
  const absentResult = await absentDriver.detect()
  assert.equal(absentResult.installed, false)
  assert.equal(absentResult.detectionFailure, undefined)
  assert.match(absentResult.diagnostic ?? '', /CODINGNS_AGENT_ZCODE_PATH/u)
})

test('WorkBuddy 默认路径命中、CODINGNS_AGENT_WORKBUDDY_PATH 命中、配置不存在与未安装提示', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codingns-wb-override-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const defaultProgramFiles = join(root, 'DefaultProgramFiles')
  const customDrive = join(root, 'DriveD', 'Apps')
  const defaultInstall = createFakeWorkBuddyInstall(defaultProgramFiles)
  const customInstall = createFakeWorkBuddyInstall(customDrive)

  // 1) 默认路径命中
  const defaultDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: { ProgramFiles: defaultProgramFiles, LOCALAPPDATA: join(root, 'absent'), WORKBUDDY_CLI_PATH: '', WORKBUDDY_ELECTRON_PATH: '' },
    spawnSync: workBuddyOkSpawn,
  })
  t.after(() => defaultDriver.dispose())
  assert.deepEqual(await defaultDriver.detect(), { installed: true, version: '2.156.0', command: defaultInstall.entry })

  // 2) 配置安装目录与配置 Workbuddy.exe 命中非默认盘，且优先命中自定义位置
  for (const configuredPath of [customInstall.appRoot, customInstall.exe]) {
    let launchedRuntime = ''
    const customDriver = new WorkBuddyCliDriver({
      platform: 'win32',
      environment: {
        ProgramFiles: defaultProgramFiles,
        LOCALAPPDATA: join(root, 'absent'),
        CODINGNS_AGENT_WORKBUDDY_PATH: configuredPath,
        WORKBUDDY_CLI_PATH: '',
        WORKBUDDY_ELECTRON_PATH: '',
      },
      spawnSync: ((command: string) => {
        launchedRuntime = command
        return { status: 0, stdout: '2.156.0\n--acp  Start ACP', stderr: '' }
      }) as never,
    })
    t.after(() => customDriver.dispose())
    const result = await customDriver.detect()
    assert.deepEqual(result, { installed: true, version: '2.156.0', command: customInstall.entry })
    assert.equal(launchedRuntime, configuredPath === customInstall.exe ? customInstall.exe : win32.join(customInstall.appRoot, 'Workbuddy.exe'))
  }

  // 3) 配置了但不存在：不得静默回退默认安装，明确提示检查 CODINGNS_AGENT_WORKBUDDY_PATH
  const missingOverrideDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: {
      ProgramFiles: defaultProgramFiles,
      LOCALAPPDATA: join(root, 'absent'),
      CODINGNS_AGENT_WORKBUDDY_PATH: join(root, 'DriveD', 'MissingWorkBuddy'),
      WORKBUDDY_CLI_PATH: '',
      WORKBUDDY_ELECTRON_PATH: '',
    },
    spawnSync: workBuddyOkSpawn,
  })
  t.after(() => missingOverrideDriver.dispose())
  assert.deepEqual(await missingOverrideDriver.detect(), { installed: false, version: null, command: null })
  assert.equal(missingOverrideDriver.getDiscoveryFailure(), 'launch')
  assert.match(missingOverrideDriver.getDiscoveryDiagnostic() ?? '', /CODINGNS_AGENT_WORKBUDDY_PATH/u)

  // 4) 未配置且默认路径也不存在：提示可配置 CODINGNS_AGENT_WORKBUDDY_PATH 或 WORKBUDDY_CLI_PATH
  const absentDriver = new WorkBuddyCliDriver({
    platform: 'win32',
    environment: {
      ProgramFiles: join(root, 'absent-pf'),
      LOCALAPPDATA: join(root, 'absent-local'),
      CODINGNS_AGENT_WORKBUDDY_PATH: '',
      WORKBUDDY_CLI_PATH: '',
      WORKBUDDY_ELECTRON_PATH: '',
    },
    spawnSync: missingSpawn,
  })
  t.after(() => absentDriver.dispose())
  assert.deepEqual(await absentDriver.detect(), { installed: false, version: null, command: null })
  assert.equal(absentDriver.getDiscoveryFailure(), undefined)
  assert.match(absentDriver.getDiscoveryDiagnostic() ?? '', /CODINGNS_AGENT_WORKBUDDY_PATH/u)
  assert.match(absentDriver.getDiscoveryDiagnostic() ?? '', /WORKBUDDY_CLI_PATH/u)
})

test('通用外部 Agent 共用 CODINGNS_AGENT_<ID>_PATH：默认命中、目录/文件覆盖命中、配置不存在与未安装提示', async (t) => {
  assert.equal(adapterInstallPathEnvVar('codex'), 'CODINGNS_AGENT_CODEX_PATH')
  assert.equal(adapterInstallPathEnvVar('claude-code'), 'CODINGNS_AGENT_CLAUDE_CODE_PATH')
  assert.equal(adapterInstallPathEnvVar('zcode'), 'CODINGNS_AGENT_ZCODE_PATH')
  assert.equal(adapterInstallPathEnvVar('workbuddy'), 'CODINGNS_AGENT_WORKBUDDY_PATH')

  const root = mkdtempSync(join(tmpdir(), 'codingns-generic-override-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const customDir = join(root, 'custom-codex')
  const customBin = join(customDir, 'bin', 'codex')
  mkdirSync(dirname(customBin), { recursive: true })
  writeFileSync(customBin, '#!/bin/sh\n')

  const envKey = 'CODINGNS_AGENT_CODEX_PATH'
  const previousEnv = process.env[envKey]
  t.after(() => {
    if (previousEnv === undefined) delete process.env[envKey]
    else process.env[envKey] = previousEnv
  })

  // 1) 默认路径命中（未配置环境变量）
  delete process.env[envKey]
  const defaultCodex = new CodexAppServerDriver({
    binaries: ['codex'],
    spawnSync: ((command: string) => command === 'codex' ? { status: 0, stdout: 'codex-cli 0.118.0', stderr: '' } : { status: 1, stdout: '', stderr: '' }) as never,
  })
  t.after(() => defaultCodex.dispose())
  assert.equal((await defaultCodex.detect()).installed, true)

  // 2) 配置目录与配置文件均命中自定义入口，不再回退默认 codex
  for (const overrideValue of [customDir, customBin]) {
    process.env[envKey] = overrideValue
    const probed: string[] = []
    const overrideCodex = new CodexAppServerDriver({
      binaries: ['codex'],
      spawnSync: ((command: string, _args: string[], _options: SpawnSyncOptions) => {
        probed.push(command)
        return command === customBin ? { status: 0, stdout: 'codex-cli 0.118.0', stderr: '' } : { status: 1, stdout: '', stderr: '' }
      }) as never,
    })
    t.after(() => overrideCodex.dispose())
    const detected = await overrideCodex.detect()
    assert.deepEqual(detected, { installed: true, version: '0.118.0', command: customBin })
    assert.deepEqual(probed, [customBin])
  }

  // 3) 配置了但不存在：通过 Registry 返回 error 状态并明确提示环境变量名，不回退默认探测
  process.env[envKey] = join(root, 'does-not-exist')
  let spawnCalled = 0
  const missingOverrideCodex = new CodexAppServerDriver({
    binaries: ['codex'],
    spawnSync: (() => {
      spawnCalled += 1
      return { status: 0, stdout: 'codex-cli 0.118.0', stderr: '' }
    }) as never,
  })
  const missingRegistry = new CodingNsCliAdapterRegistry([missingOverrideCodex])
  t.after(() => missingRegistry.dispose())
  const missingEntry = (await missingRegistry.refreshCatalog('codex'))[0]!
  assert.equal(spawnCalled, 0)
  assert.equal(missingEntry.installed, false)
  assert.equal(missingEntry.detectionState, 'error')
  assert.equal(missingEntry.detectionFailure, 'launch')
  assert.match(missingEntry.diagnostic ?? '', /CODINGNS_AGENT_CODEX_PATH/u)

  // 4) 未配置且未安装：通过 Registry 返回 ready 状态，并附带可配置环境变量提示
  delete process.env[envKey]
  const absentCodex = new CodexAppServerDriver({
    binaries: ['absent-codex-binary'],
    spawnSync: missingSpawn,
  })
  const absentRegistry = new CodingNsCliAdapterRegistry([absentCodex])
  t.after(() => absentRegistry.dispose())
  const absentEntry = (await absentRegistry.refreshCatalog('codex'))[0]!
  assert.equal(absentEntry.installed, false)
  assert.equal(absentEntry.detectionState, 'ready')
  assert.equal(absentEntry.detectionFailure, undefined)
  assert.match(absentEntry.diagnostic ?? '', /CODINGNS_AGENT_CODEX_PATH/u)
})
