import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import test from 'node:test'
import semver from 'semver'
import { evaluatePluginCompatibility } from 'dsh-app-boot-022'
import {
  CODINGNS_SETTINGS_ENTRY_IDS,
  SUPPORTED_DSH_COMPATIBILITY,
  SUPPORTED_DSH_VERSION,
  isCodingNsSettingsEntryId,
} from '../data/build/dist/shared/index.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

test('package manifest declares the DSH bundle and client entry', () => {
  assert.equal(manifest.name, '@jingyi0605/dsh-more-agents')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.dsh.manifestVersion, 1)
  assert.deepEqual(manifest.dsh.bundle, { patch: './dsh.bundle.patch' })
  assert.deepEqual(manifest.dsh.client, {
    inject: [
      '@deepseek-ai/dsh-api-remotes',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-connection',
      '@deepseek-ai/dsh-api-session-controller',
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-client-ui-context-menu',
      '@deepseek-ai/dsh-client-ui-input-trigger',
      '@deepseek-ai/dsh-client-ui-reference',
      '@deepseek-ai/dsh-client-ui-tool',
      '@deepseek-ai/dsh-client-ui-user-questions',
      '@deepseek-ai/dsh-client-ui-layout',
      '@deepseek-ai/dsh-client-ui-sidebar',
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-renderer',
      '@deepseek-ai/dsh-client-ui-session',
      '@deepseek-ai/dsh-client-ui-workspace',
      '@deepseek-ai/dsh-client-ui-sidebar-right',
      '@deepseek-ai/dsh-client-ui-theme',
    ],
    platform: 'web',
    immediately: true,
  })
  assert.equal(manifest.exports['.'].default, './data/build/dist/index.js')
  assert.equal(manifest.exports['./client'].default, './data/build/dist/client/bundle.js')
  assert.equal(manifest.exports['./client/lan-access'].default, './data/build/dist/client/lan-access.js')
  assert.equal(manifest.exports['./host'].default, './data/build/dist/host/index.js')
  assert.equal(manifest.exports['./typert'].default, './data/build/dist/typert.host.js')
  assert.equal(manifest.exports['./typert'].types, './data/build/dist/typert.host.d.ts')
  assert.equal(manifest.exports['./remote'].default, './data/build/dist/typert.remote-client.js')
  assert.equal(manifest.exports['./remote'].types, './data/build/dist/typert.remote-client.d.ts')
  assert.equal(manifest.exports['./bootstrap'].default, './data/build/dist/bootstrap/index.js')
  assert.equal(manifest.engines.dsh, SUPPORTED_DSH_COMPATIBILITY)
  for (const version of ['4.1.0']) {
    assert.ok(semver.satisfies(version, manifest.peerDependencies['@deepseek-ai/cordis']), `Cordis ${version} must remain supported`)
  }
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh'], SUPPORTED_DSH_COMPATIBILITY)
  // Host 入口在独立 npm Profile 中运行，不能依赖发布包的 devDependencies。
  for (const version of ['3.19.0']) {
    assert.ok(semver.satisfies(version, manifest.dependencies['@deepseek-ai/schemastery']), `Schemastery ${version} must remain supported`)
  }
  assert.equal(manifest.dependencies['@deepseek-ai/dsh-typert-protocol'], SUPPORTED_DSH_VERSION)
  const versionFile = JSON.parse(readFileSync(join(root, 'version.json'), 'utf8'))
  assert.equal(manifest.version, versionFile.pluginVersion)
  assert.equal(versionFile.pluginVersion, manifest.version)
  assert.equal(versionFile.dshTestedVersion, SUPPORTED_DSH_VERSION)
  assert.equal(versionFile.dshProtocolVersion, 1)
})

test('installed framework versions satisfy the actual pinned DSH peer requirements', () => {
  const require = createRequire(import.meta.url)
  const readManifest = (name: string) => JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8'))
  const framework = ['@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-group', '@deepseek-ai/cordis-plugin-include', '@deepseek-ai/schemastery']
  let checked = 0
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter(name => name.startsWith('@deepseek-ai/dsh'))) {
    const dependency = readManifest(name)
    for (const peer of framework) {
      const range = dependency.peerDependencies?.[peer]
      if (range === undefined) continue
      const installed = readManifest(peer).version
      assert.ok(semver.satisfies(installed, range), `${name} needs ${peer}@${range}, found ${installed}`)
      checked++
    }
  }
  assert.ok(checked > 0, 'the compatibility check must inspect installed framework requirements')
})

test('DSH native manifest validation enforces only the minimum, including future prereleases', () => {
  for (const version of ['0.2.0-rc.2', '0.2.1-rc.5', '0.2.2-alpha.2', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, version), version)
  }
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.5', '0.3.0', '0.4.0-alpha.1', '0.4.0-alpha.2', '1.0.0']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
    assert.ok(semver.satisfies(version, manifest.peerDependencies['@deepseek-ai/dsh'], { includePrerelease: true }), version)
  }
})

test('根 Bundle 导出名称与 scoped package 名称一致', async () => {
  const entry = await import('../data/build/dist/index.js') as { readonly name?: unknown }
  assert.equal(entry.name, manifest.name)
})

test('bundle patch and example profile use DSH native shapes', async () => {
  const patch = await readFile(join(root, 'dsh.bundle.patch'), 'utf8')
  assert.match(patch, /id: '@jingyi0605\/dsh-more-agents'/u)
  assert.match(patch, /name: '@jingyi0605\/dsh-more-agents'/u)
  // 第一层防呆：新包安装时把旧包的两个条目停用。
  assert.match(patch, /id:\s*'@jingyi0605\/codingns4dsh'\s*\n\s*name:\s*'@jingyi0605\/codingns4dsh'\s*\n\s*disabled:\s*true/u)
  assert.match(patch, /id:\s*directory-picker-browse\s*\n\s*name:\s*'@jingyi0605\/codingns4dsh\/directory-picker-pin'\s*\n\s*disabled:\s*true/u)
  assert.match(patch, /id:\s*terminal-controller[\s\S]*?name:\s*'@deepseek-ai\/dsh-api-terminal-controller'[\s\S]*?disabled:\s*true/u)
  assert.match(patch, /id:\s*ui-sidebar-terminal[\s\S]*?name:\s*'@deepseek-ai\/dsh-client-ui-sidebar-terminal'[\s\S]*?disabled:\s*true/u)
  assert.match(patch, /id:\s*directory-picker[\s\S]*?name:\s*'@deepseek-ai\/dsh-host-directory-picker-auto'[\s\S]*?disabled:\s*true/u)
  // The Host half is the plugin's own entry, which frees `directoryPicker` before mounting the official browse backend.
  const pinRow = /id:\s*more-agents-directory-picker\s*\n\s*name:\s*'([^']+)'/u.exec(patch)
  assert.equal(pinRow?.[1], `${manifest.name}/directory-picker-pin`)
  assert.equal(manifest.exports['./directory-picker-pin'].default, './data/build/dist/host/directory-picker-browse-pin.js')
  assert.doesNotMatch(patch, /name:\s*'@deepseek-ai\/dsh-host-directory-picker-browse'/u, 'Official browse backend must only be mounted through the pin entry')
  assert.doesNotMatch(patch, /id:\s*ui-directory-picker-browse/u, 'Do not statically insert ui-directory-picker-browse (DSH >=0.2.3-alpha.4 already ships it as a static row; <=0.2.3-alpha.3 mounts it dynamically through directory-picker-pin)')
  assert.doesNotMatch(patch, /dsh-(?:host|client-ui)-directory-picker-native/u, 'Bundle patch must keep the workspace chooser in the web modal')
  assert.doesNotMatch(patch, /dsh-realtime-voice|dsh-multi-model-provider/u, '可选模型 Bundle 不得由补丁重复插入')
  const profile = JSON.parse(await readFile(join(root, 'profile/package.json'), 'utf8'))
  assert.deepEqual(profile.dsh.profile.bundles, [
    'dsh-multi-model-provider',
    '@jingyi0605/dsh-more-agents',
  ])
  assert.equal(profile.version, manifest.version)
  assert.equal(profile.dependencies['@jingyi0605/dsh-more-agents'], manifest.version)
  assert.equal(profile.dependencies['dsh-multi-model-provider'], '0.1.0-rc.11')
  assert.equal(profile.engines.dsh, SUPPORTED_DSH_COMPATIBILITY)
  assert.equal(profile.scripts.preinstall, 'node scripts/check-dsh-install.mjs')
  const profileVersion = JSON.parse(await readFile(join(root, 'profile/version.json'), 'utf8'))
  assert.equal(profileVersion.pluginVersion, manifest.version)
  assert.equal(profileVersion.dshCompatibility, SUPPORTED_DSH_COMPATIBILITY)
})

test('npm 包声明包含工作区会话 Logo 资产', () => {
  assert.equal(manifest.files.includes('assets/provider-icons/**'), true)
})

test('设置入口兼容 scoped Bundle ID', () => {
  assert.equal(CODINGNS_SETTINGS_ENTRY_IDS[0], '@jingyi0605/dsh-more-agents', '新包 ID 必须排在最前')
  assert.equal(CODINGNS_SETTINGS_ENTRY_IDS.includes('@jingyi0605/codingns4dsh'), true)
  assert.equal(isCodingNsSettingsEntryId('@jingyi0605/dsh-more-agents'), true)
  assert.equal(isCodingNsSettingsEntryId('@jingyi0605/codingns4dsh'), true)
  assert.equal(isCodingNsSettingsEntryId('unrelated-plugin'), false)
})
