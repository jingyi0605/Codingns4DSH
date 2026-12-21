import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyEntryPatches, parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const OLD = '@jingyi0605/codingns4dsh'
const NEW = '@jingyi0605/dsh-more-agents'
const patches = parseEntryYaml(readFileSync(join(root, 'dsh.bundle.patch'), 'utf8')) as any[]

const officialRows = () => [
  { id: 'terminal-controller', name: '@deepseek-ai/dsh-api-terminal-controller' },
  { id: 'ui-sidebar-terminal', name: '@deepseek-ai/dsh-client-ui-sidebar-terminal' },
  { id: 'directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-auto' },
]

test('全新安装：新包条目被插入，旧包停用补丁落空只产生警告、不报错', () => {
  const warnings: string[] = []
  const { data } = applyEntryPatches(officialRows(), patches, (warning) => warnings.push(warning))
  assert.ok(data.some((entry: any) => entry.id === NEW && entry.name === NEW && entry.disabled !== true))
  assert.ok(data.some((entry: any) => entry.id === 'more-agents-directory-picker' && entry.name === `${NEW}/directory-picker-pin`))
  // 旧条目不存在时 DSH 只告警并跳过。
  assert.equal(warnings.length, 2)
  assert.ok(warnings.every((warning) => /not found/u.test(warning)), warnings.join('\n'))
  assert.ok(warnings.every((warning) => !/mismatch/u.test(warning)))
})

test('旧包仍在 Bundle 里：旧的两个条目被停用，新条目启用，没有 name mismatch', () => {
  const legacyRows = [
    ...officialRows(),
    { id: 'directory-picker-browse', name: `${OLD}/directory-picker-pin` },
    { id: OLD, name: OLD },
  ]
  const warnings: string[] = []
  const { data } = applyEntryPatches(legacyRows, patches, (warning) => warnings.push(warning))
  assert.deepEqual(warnings, [])
  assert.equal(data.find((entry: any) => entry.id === OLD)?.disabled, true)
  assert.equal(data.find((entry: any) => entry.id === 'directory-picker-browse')?.disabled, true)
  const enabled = data.filter((entry: any) => entry.disabled !== true).map((entry: any) => entry.name)
  assert.ok(enabled.includes(NEW))
  assert.ok(!enabled.includes(OLD))
})

test('停用旧条目不会删除用户在 cordis.patch.yml 里的旧配置行（保留回滚路径）', () => {
  const userPatches = parseEntryYaml(`
- id: '${OLD}'
  name: '${OLD}'
  config:
    controlBaseUrl: https://control.example.test
`) as any[]
  const rows = [...officialRows(), { id: OLD, name: OLD }]
  const afterBundle = applyEntryPatches(rows, patches, () => undefined).data
  const final = applyEntryPatches(afterBundle, userPatches, () => undefined).data
  const legacy = final.find((entry: any) => entry.id === OLD)
  assert.equal(legacy?.disabled, true)
  assert.equal(legacy?.config?.controlBaseUrl, 'https://control.example.test')
})

test('老用户直接把旧行 id/name 改成新包名会静默丢设置（这正是必须显式迁移的原因）', () => {
  const userPatches = parseEntryYaml(`
- id: '${OLD}'
  name: '${NEW}'
  config: { controlBaseUrl: https://control.example.test }
`) as any[]
  const warnings: string[] = []
  const { data } = applyEntryPatches([{ id: NEW, name: NEW }], userPatches, (warning) => warnings.push(warning))
  assert.equal(data.find((entry: any) => entry.id === NEW)?.config, undefined)
  assert.ok(warnings.length > 0)
})
