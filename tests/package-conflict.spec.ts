import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import {
  buildConflictNotice,
  createConflictBannerScript,
  detectPackageConflict,
  installPackageConflictNotice,
  readLoader,
} from '../data/build/dist/host/package-conflict.js'
import { CURRENT_PACKAGE_NAME, LEGACY_PACKAGE_NAME, PACKAGE_CONFLICT_GLOBAL } from '../data/build/dist/shared/contracts/package-identity.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const loaderWith = (...entries: Array<{ id: string; name: string; disabled?: boolean }>) => ({
  entries: () => entries.map((options) => ({ options })),
})

test('新包运行时，旧包仍启用：判定为冲突（新前旧后、旧前新后两种加载顺序都一样）', () => {
  // 旧前新后：旧包条目已存在。新前旧后：停用补丁落空，旧包条目同样没有被停用。
  const conflict = detectPackageConflict(loaderWith(
    { id: LEGACY_PACKAGE_NAME, name: LEGACY_PACKAGE_NAME },
    { id: CURRENT_PACKAGE_NAME, name: CURRENT_PACKAGE_NAME },
  ), CURRENT_PACKAGE_NAME)
  assert.equal(conflict?.otherPackage, LEGACY_PACKAGE_NAME)
  assert.equal(conflict?.entryId, LEGACY_PACKAGE_NAME)
})

test('旧包已被 dsh.bundle.patch 停用：没有冲突，新包正常启动', () => {
  assert.equal(detectPackageConflict(loaderWith(
    { id: LEGACY_PACKAGE_NAME, name: LEGACY_PACKAGE_NAME, disabled: true },
    { id: CURRENT_PACKAGE_NAME, name: CURRENT_PACKAGE_NAME },
  ), CURRENT_PACKAGE_NAME), undefined)
})

test('只有新包、Loader 不可读或没有 entries：没有冲突，不阻止启动', () => {
  assert.equal(detectPackageConflict(loaderWith({ id: CURRENT_PACKAGE_NAME, name: CURRENT_PACKAGE_NAME }), CURRENT_PACKAGE_NAME), undefined)
  assert.equal(detectPackageConflict(undefined, CURRENT_PACKAGE_NAME), undefined)
  assert.equal(detectPackageConflict({}, CURRENT_PACKAGE_NAME), undefined)
  assert.equal(detectPackageConflict({ entries: () => { throw new Error('boom') } }, CURRENT_PACKAGE_NAME), undefined)
  assert.equal(readLoader({ get: () => { throw new Error('without-inject') } } as never), undefined)
})

test('镜像方向：旧包（过渡版）运行时发现新包已启用，同样判定为冲突并让位', () => {
  const conflict = detectPackageConflict(loaderWith(
    { id: LEGACY_PACKAGE_NAME, name: LEGACY_PACKAGE_NAME },
    { id: 'x', name: CURRENT_PACKAGE_NAME },
  ), LEGACY_PACKAGE_NAME)
  assert.equal(conflict?.otherPackage, CURRENT_PACKAGE_NAME)
  const notice = buildConflictNotice('web', conflict!)
  assert.match(notice.zh, /旧版/u)
})

test('提示文案：给出带当前配置名的卸载命令，并明确设置与凭据不会丢', () => {
  const notice = buildConflictNotice('web', { otherPackage: LEGACY_PACKAGE_NAME, entryId: undefined })
  assert.equal(notice.command, `dsh plugin --profile web remove ${LEGACY_PACKAGE_NAME}`)
  assert.match(notice.zh, /不会丢失/u)
  assert.match(notice.en, /kept/u)
  assert.equal(buildConflictNotice(undefined, { otherPackage: LEGACY_PACKAGE_NAME, entryId: undefined }).command,
    `dsh plugin --profile <当前配置> remove ${LEGACY_PACKAGE_NAME}`)
})

test('冲突时只追加一个网页提示脚本：除 webServer 外不注册任何服务', () => {
  const injected: string[][] = []
  const tables: unknown[][] = []
  const listeners: Array<(table: unknown[]) => void> = []
  const ctx = {
    inject: (deps: string[], callback: (webCtx: unknown) => void) => {
      injected.push(deps)
      callback({ on: (_name: string, listener: (table: unknown[]) => void) => { listeners.push(listener) } })
    },
  }
  const errors: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')) }
  try {
    installPackageConflictNotice(ctx as never, { otherPackage: LEGACY_PACKAGE_NAME, entryId: undefined }, 'web')
  } finally { console.error = original }
  assert.deepEqual(injected, [['webServer']])
  assert.equal(listeners.length, 1)
  const table: unknown[] = []
  tables.push(table)
  listeners[0]!(table)
  assert.equal(table.length, 1)
  assert.equal((table[0] as { kind: string }).kind, 'script')
  assert.match(errors.join('\n'), /dsh plugin --profile web remove/u)
})

test('提示条脚本：设置全局标记、渲染命令、不会被内容里的 </script> 截断', () => {
  const notice = { zh: '中文 </script><b>', en: 'english', command: 'dsh plugin --profile web remove x' }
  const script = createConflictBannerScript(notice)
  assert.ok(!script.includes('</script>'))
  const created: Array<Record<string, any>> = []
  const body = { appendChild: (node: unknown) => { created.push(node as Record<string, any>) } }
  const makeElement = () => ({ style: {} as Record<string, string>, children: [] as unknown[], textContent: '', appendChild(child: unknown) { this.children.push(child) }, setAttribute() {} })
  const sandbox: Record<string, any> = {
    globalThis: undefined,
    navigator: { language: 'zh-CN' },
    document: {
      body,
      getElementById: () => null,
      createElement: makeElement,
      addEventListener: () => undefined,
    },
  }
  sandbox.globalThis = sandbox
  runInNewContext(script, sandbox)
  assert.equal(sandbox[PACKAGE_CONFLICT_GLOBAL], true)
  assert.equal(created.length, 1)
  assert.equal(created[0]!.children[0].textContent, notice.zh)
  assert.equal(created[0]!.children[1].textContent, notice.command)
})

test('Host 与 Client 入口都在做任何注册之前先检查冲突', () => {
  const host = readFileSync(join(root, 'src/host/index.ts'), 'utf8')
  const guard = host.indexOf('detectPackageConflict(')
  assert.ok(guard > 0)
  for (const marker of ['registerStage0DevHmr(ctx)', 'ctx.inject([', 'detectRuntimeDshVersion()']) {
    assert.ok(guard < host.indexOf(marker), `冲突检测必须早于 ${marker}`)
  }
  const client = readFileSync(join(root, 'src/client/index.ts'), 'utf8')
  const clientGuard = client.indexOf('PACKAGE_CONFLICT_GLOBAL]')
  assert.ok(clientGuard > 0)
  assert.ok(clientGuard < client.indexOf('assertInjectedDshVersion(ctx)'))
})

test('过渡版仍是旧包名，并以旧包名判断冲突', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string }
  assert.equal(manifest.name, LEGACY_PACKAGE_NAME)
  const pluginUpdate = readFileSync(join(root, 'src/shared/contracts/plugin-update.ts'), 'utf8')
  assert.ok(pluginUpdate.includes(`CODINGNS_PACKAGE_NAME = '${LEGACY_PACKAGE_NAME}'`))
})

test('过渡版：新包已启用时让位；新包没启用时正常启动', () => {
  const asLegacy = (...entries: Array<{ id: string; name: string; disabled?: boolean }>) =>
    detectPackageConflict({ entries: () => entries.map((options) => ({ options })) }, LEGACY_PACKAGE_NAME)
  assert.equal(asLegacy({ id: 'a', name: CURRENT_PACKAGE_NAME })?.otherPackage, CURRENT_PACKAGE_NAME)
  assert.equal(asLegacy({ id: 'a', name: CURRENT_PACKAGE_NAME, disabled: true }), undefined)
  assert.equal(asLegacy({ id: LEGACY_PACKAGE_NAME, name: LEGACY_PACKAGE_NAME }), undefined)
})
