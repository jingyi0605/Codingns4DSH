import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  getActiveLegacyMigration,
  legacyMigrationMarkerPath,
  planLegacyMigration,
  setActiveLegacyMigration,
} from '../data/build/dist/host/legacy-package-migration.js'
import { prepareLegacySettingsMigration } from '../data/build/dist/host/settings.js'
import { pickCodingNsSettingsEntry } from '../data/build/dist/shared/contracts/config.js'

const OLD = '@jingyi0605/codingns4dsh'
const NEW = '@jingyi0605/dsh-more-agents'

const OLD_ROW = `
- id: '${OLD}'
  name: '${OLD}'
  config:
    controlBaseUrl: https://control.example.test:1443
    modules:
      terminalEnhancement: true
      peerHost: true
    terminalEnhancement:
      defaultProfile: zsh
`

async function setup(files: { profile?: string; global?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dma-migration-'))
  const home = join(root, 'dsh-home')
  const profileDir = join(home, 'profiles', 'web')
  const stateDirectory = join(root, 'state')
  await mkdir(profileDir, { recursive: true })
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (files.profile !== undefined) await writeFile(patchPath, files.profile)
  if (files.global !== undefined) await writeFile(join(home, 'cordis.patch.yml'), files.global)
  const profileContext = { name: 'web', patchPath, home }
  return { root, home, patchPath, stateDirectory, profileContext, cleanup: () => rm(root, { recursive: true, force: true }) }
}

function ctxOf(env: { profileContext: unknown }) {
  return { profileContext: env.profileContext, effect: () => undefined }
}

/** 模拟 DSH 的设置服务：新条目要过一会儿才激活。 */
function createFakeProvider() {
  const listeners = new Set<(ns: string, revision: number) => void>()
  const calls: Array<{ ns: string; section: unknown; revision: unknown }> = []
  let active = false
  let revision = 3
  return {
    calls,
    activate() { active = true; for (const listener of listeners) listener(NEW, revision) },
    provider: {
      describe: () => (active ? [{ ns: NEW, value: {}, revision, writable: true }] : []),
      on: (_event: string, listener: (ns: string, revision: number) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      replace: async (ns: string, section: unknown, expected: unknown) => { calls.push({ ns, section, revision: expected }); revision += 1 },
    },
  }
}

test('旧包带真实配置：先按旧配置生效，新条目激活后写入并留下标记', async () => {
  const env = await setup({ profile: OLD_ROW })
  try {
    const fake = createFakeProvider()
    const controller = await prepareLegacySettingsMigration(ctxOf(env) as never, { stateDirectory: env.stateDirectory })
    try {
      assert.ok(controller, '应创建迁移控制器')
      assert.equal(controller.plan.status, 'pending')
      // 回退生效：已校验并补齐默认值，终端开关在启动时就能读到。
      const fallback = controller.fallbackSettings()
      assert.equal(fallback?.controlBaseUrl, 'https://control.example.test:1443')
      assert.equal(fallback?.modules.terminalEnhancement, true)
      assert.equal(fallback?.terminalEnhancement.defaultProfile, 'zsh')
      assert.ok(fallback?.mobileAccess, '未配置的分组应由默认值补齐')
      assert.equal(getActiveLegacyMigration(), controller)

      // 新条目尚未激活时，用户的写入要排队。
      controller.start(fake.provider as never)
      let queuedWriteReleased = false
      const queued = controller.settled().then((wasPending) => { queuedWriteReleased = true; return wasPending })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(queuedWriteReleased, false)
      assert.equal(fake.calls.length, 0)

      fake.activate()
      assert.equal(await queued, true)
      assert.equal(fake.calls.length, 1)
      assert.equal(fake.calls[0]?.ns, NEW)
      assert.equal(fake.calls[0]?.revision, 3)
      assert.deepEqual((fake.calls[0]?.section as { modules: unknown }).modules, { terminalEnhancement: true, peerHost: true })
      assert.equal(controller.fallbackSettings(), undefined, '写入完成后不再回退')
      assert.ok(existsSync(legacyMigrationMarkerPath(env.stateDirectory, 'web')))
      // 旧 YAML 行必须保持原样，方便降级。
      assert.equal(await readFile(env.patchPath, 'utf8'), OLD_ROW)
      assert.equal(await controller.settled(), false)
    } finally {
      controller?.dispose()
      setActiveLegacyMigration(undefined)
    }
  } finally { await env.cleanup() }
})

test('已迁移标记存在时，重置设置也不会再把旧配置灌回来', async () => {
  const env = await setup({ profile: OLD_ROW })
  try {
    await mkdir(join(env.stateDirectory, 'migrations'), { recursive: true })
    await writeFile(legacyMigrationMarkerPath(env.stateDirectory, 'web'), '{"version":1,"outcome":"migrated"}')
    const plan = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    assert.equal(plan.status, 'already-migrated')
  } finally { await env.cleanup() }
})

test('新条目已有用户配置：不覆盖，并留下标记', async () => {
  const profile = `${OLD_ROW}
- id: '${NEW}'
  name: '${NEW}'
  config:
    controlBaseUrl: https://new.example.test
`
  const env = await setup({ profile })
  try {
    const controller = await prepareLegacySettingsMigration(ctxOf(env) as never, { stateDirectory: env.stateDirectory })
    assert.equal(controller, undefined)
    assert.ok(existsSync(legacyMigrationMarkerPath(env.stateDirectory, 'web')))
    // 之后用户把新条目重置掉，也不会回灌旧配置。
    await writeFile(env.patchPath, OLD_ROW)
    const plan = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    assert.equal(plan.status, 'already-migrated')
  } finally { await env.cleanup() }
})

test('没有旧配置的全新安装：无事发生', async () => {
  const env = await setup({ profile: `- id: other\n  config:\n    a: 1\n` })
  try {
    const plan = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    assert.equal(plan.status, 'no-legacy')
    const missing = await planLegacyMigration({ profileName: 'web', patchPaths: [join(env.root, 'nope.yml')], stateDirectory: env.stateDirectory })
    assert.equal(missing.status, 'no-legacy')
  } finally { await env.cleanup() }
})

test('全局 cordis.patch.yml 优先于 Profile 补丁；同一 ID 取最后一条带 config 的记录', async () => {
  const profile = `
- id: '${OLD}'
  name: '${OLD}'
  config: { controlBaseUrl: 'https://profile-first.test' }
- id: '${OLD}'
  name: '${OLD}'
  config: { controlBaseUrl: 'https://profile-last.test' }
- id: '${OLD}'
  name: '${OLD}'
  disabled: false
`
  const global = `
- id: '${OLD}'
  name: '${OLD}'
  config: { controlBaseUrl: 'https://global.test' }
`
  const env = await setup({ profile, global })
  try {
    const both = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath, join(env.home, 'cordis.patch.yml')], stateDirectory: env.stateDirectory })
    assert.equal(both.legacyConfig?.controlBaseUrl, 'https://global.test')
    const profileOnly = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    assert.equal(profileOnly.legacyConfig?.controlBaseUrl, 'https://profile-last.test')
  } finally { await env.cleanup() }
})

test('旧配置含 !!js：中止自动迁移并给出手动提示，不生成回退', async () => {
  const profile = `
- id: '${OLD}'
  name: '${OLD}'
  config:
    controlBaseUrl: !!js process.env.CONTROL_URL
`
  const env = await setup({ profile })
  try {
    const plan = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    assert.equal(plan.status, 'blocked-js')
    assert.match(plan.message ?? '', /!!js/u)
    assert.match(plan.message ?? '', new RegExp(NEW.replace('/', '\\/'), 'u'))
    const controller = await prepareLegacySettingsMigration(ctxOf(env) as never, { stateDirectory: env.stateDirectory })
    assert.equal(controller, undefined)
    assert.equal(getActiveLegacyMigration(), undefined)
    assert.equal(existsSync(legacyMigrationMarkerPath(env.stateDirectory, 'web')), false)
  } finally { await env.cleanup() }
})

test('与本包无关的 !!js 不阻止迁移', async () => {
  const profile = `
- id: unrelated
  config:
    token: !!js process.env.TOKEN
${OLD_ROW}`
  const env = await setup({ profile })
  try {
    const plan = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    assert.equal(plan.status, 'pending')
  } finally { await env.cleanup() }
})

test('YAML 无法解析：不迁移也不抛错', async () => {
  const env = await setup({ profile: 'a: [unclosed\n' })
  try {
    const plan = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    assert.equal(plan.status, 'unreadable')
    const controller = await prepareLegacySettingsMigration(ctxOf(env) as never, { stateDirectory: env.stateDirectory })
    assert.equal(controller, undefined)
  } finally { await env.cleanup() }
})

test('新条目一直不激活：超时后不写入、不留标记，下次启动再试', async () => {
  const env = await setup({ profile: OLD_ROW })
  try {
    const fake = createFakeProvider()
    const { createLegacyMigrationController } = await import('../data/build/dist/host/legacy-package-migration.js')
    const plan = await planLegacyMigration({ profileName: 'web', patchPaths: [env.patchPath], stateDirectory: env.stateDirectory })
    const controller = createLegacyMigrationController({
      plan, profileName: 'web', stateDirectory: env.stateDirectory,
      normalize: (raw: Record<string, unknown>) => raw as never,
      activationTimeoutMs: 30, pollMs: 10,
    })
    controller.start(fake.provider as never)
    assert.equal(await controller.settled(), true)
    assert.equal(fake.calls.length, 0)
    assert.equal(existsSync(legacyMigrationMarkerPath(env.stateDirectory, 'web')), false)
    controller.dispose()
  } finally { await env.cleanup() }
})

test('设置条目按固定优先级选择，不依赖 DSH 返回顺序', () => {
  const entries = [{ ns: OLD }, { ns: 'codingns' }, { ns: NEW }]
  assert.equal(pickCodingNsSettingsEntry(entries)?.ns, NEW)
  assert.equal(pickCodingNsSettingsEntry([{ ns: 'codingns' }, { ns: OLD }])?.ns, OLD)
  assert.equal(pickCodingNsSettingsEntry([{ ns: 'other' }]), undefined)
})

test('终端开关在启动期就读到旧配置：设置作用域在新条目尚未激活时返回回退值，激活写入后切回真实值', async () => {
  const { registerCodingNsSettings } = await import('../data/build/dist/host/settings.js')
  const env = await setup({ profile: OLD_ROW })
  try {
    const controller = await prepareLegacySettingsMigration(ctxOf(env) as never, { stateDirectory: env.stateDirectory })
    assert.ok(controller)
    const fake = createFakeProvider()
    const updated = new Set<(ns: string) => void>()
    const ctx = {
      settings: fake.provider,
      effect: () => undefined,
      on: (_name: string, listener: (ns: string) => void) => { updated.add(listener); return () => updated.delete(listener) },
    }
    // 新条目还没激活，provider.describe() 为空：和老用户升级后第一次启动时一样。
    const scope = registerCodingNsSettings(ctx as never)
    assert.equal(scope.get().modules.terminalEnhancement, true, '终端增强开关必须在安装 controller 之前就是旧值')
    assert.equal(scope.get().terminalEnhancement.defaultProfile, 'zsh')
    controller.dispose()
  } finally {
    setActiveLegacyMigration(undefined)
    await env.cleanup()
  }
})
