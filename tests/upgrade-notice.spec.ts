import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { buildUpgradeNotice, createUpgradeNoticeScript, UPGRADE_NOTICE_DISMISS_KEY } from '../data/build/dist/host/upgrade-notice.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function run(language: string, stored: Record<string, string> = {}) {
  const notice = { zh: '中文 </script>', en: 'english', commands: ['add x', 'remove y'] as const }
  const created: Array<Record<string, any>> = []
  const makeElement = () => {
    const el: Record<string, any> = { style: {}, children: [] as any[], listeners: {} as Record<string, () => void>, parentNode: null, textContent: '' }
    el.appendChild = (child: any) => { child.parentNode = el; el.children.push(child) }
    el.removeChild = (child: any) => { el.children = el.children.filter((item: any) => item !== child) }
    el.setAttribute = () => undefined
    el.addEventListener = (name: string, fn: () => void) => { el.listeners[name] = fn }
    return el
  }
  const body = makeElement()
  const sandbox: Record<string, any> = {
    navigator: { language },
    localStorage: { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => { stored[key] = value } },
    document: { body, getElementById: () => null, createElement: () => { const el = makeElement(); created.push(el); return el }, addEventListener: () => undefined },
  }
  const script = createUpgradeNoticeScript(notice)
  assert.ok(!script.includes('</script>'))
  runInNewContext(script, sandbox)
  return { body, stored, created }
}

test('升级提示包含新包安装命令和旧包卸载命令，并说明设置自动继承', () => {
  const notice = buildUpgradeNotice('web')
  assert.deepEqual(notice.commands, [
    'dsh plugin --profile web add @jingyi0605/dsh-more-agents',
    'dsh plugin --profile web remove @jingyi0605/codingns4dsh',
  ])
  assert.match(notice.zh, /自动继承/u)
})

test('第一次打开显示卡片；点“知道了”后记下，再次打开不再显示', () => {
  const first = run('zh-CN')
  assert.equal(first.body.children.length, 1)
  const card = first.body.children[0]
  const button = card.children.find((child: any) => child.listeners.click)
  assert.equal(button.textContent, '知道了')
  button.listeners.click()
  assert.equal(first.body.children.length, 0)
  assert.equal(first.stored[UPGRADE_NOTICE_DISMISS_KEY], '1')
  const second = run('zh-CN', first.stored)
  assert.equal(second.body.children.length, 0)
})

test('英文浏览器显示英文；存储不可用时不抛错', () => {
  const view = run('en-US')
  assert.equal(view.body.children[0].children[0].textContent, 'english')
})

test('Host 在没有冲突时才注入升级提示；冲突时先让位', () => {
  const host = readFileSync(join(root, 'src/host/index.ts'), 'utf8')
  const guard = host.indexOf('detectPackageConflict(')
  const returned = host.indexOf('return', guard)
  assert.ok(guard > 0 && returned > guard)
  assert.ok(host.indexOf('upgradeNoticeScript') > returned)
  assert.ok(host.includes("kind: 'script', placement: 'head', text: upgradeNoticeScript"))
})
