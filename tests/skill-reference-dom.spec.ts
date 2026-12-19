import assert from 'node:assert/strict'
import test from 'node:test'
import { findSkillReferenceMentions, publishSkillCatalog, SKILL_REFERENCE_ATTRIBUTE, startSkillReferenceDom } from '../data/build/dist/client/skill-reference-dom.js'

test('Skill 引用只识别已索引的独立斜杠令牌', () => {
  const mentions = findSkillReferenceMentions('请使用 /pdf 检查 /Docs 继续，并忽略 https://example.com/pdf 与 /unknown。', new Set(['pdf', 'docs']))
  assert.deepEqual(mentions, [
    { raw: '/pdf', name: 'pdf', start: 4, end: 8 },
    { raw: '/Docs', name: 'docs', start: 12, end: 17 },
  ])
})

/** 只实现本模块使用的 DOM 操作，并记录查询/气泡遍历次数。 */
class SkillNode {
  nodeType = 1
  nodeValue: string | null = null
  parentNode: SkillNode | null = null
  childNodes: SkillNode[] = []
  attributes = new Map<string, string>()
  bubbleQueries = 0
  constructor(kind = 'div') { this.kind = kind }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null }
  setAttribute(key: string, value: string) { this.attributes.set(key, value) }
  getAttribute(key: string) { return this.attributes.get(key) ?? null }
  hasAttribute(key: string) { return this.attributes.has(key) }
  set textContent(value: string) { this.childNodes = []; const text = new SkillNode('text'); text.nodeType = 3; text.nodeValue = value; this.append(text) }
  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const item = part.trim()
      if (item === '[class*="userRow"]') return this.kind === 'userRow'
      if (item === '[class*="assistantRow"]') return this.kind === 'assistantRow'
      if (item === '[role="tree"]') return this.kind === 'tree'
      if (item === '[data-chat-flow-kind="assistant"]') return this.kind === 'assistant'
      if (item === '[class*="bubble"]') return this.kind === 'bubble'
      if (item === '[class*="preview"]') return this.kind === 'preview'
      const attribute = /^\[([^\]]+)\]$/u.exec(item)?.[1]
      return attribute !== undefined && this.hasAttribute(attribute)
    })
  }
  closest(selector: string): SkillNode | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null }
  querySelectorAll(selector: string): SkillNode[] {
    return this.childNodes.flatMap((child) => [...(child.nodeType === 1 && child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
  }
  querySelector(selector: string) {
    if (selector.includes('bubble') || selector.includes('preview')) this.bubbleQueries++
    return this.querySelectorAll(selector)[0] ?? null
  }
  append(...children: SkillNode[]) { for (const child of children) { child.remove(); child.parentNode = this; this.childNodes.push(child) } }
  appendChild(child: SkillNode) { this.append(child); return child }
  replaceChild(next: SkillNode, previous: SkillNode) {
    const index = this.childNodes.indexOf(previous)
    assert.ok(index >= 0)
    const replacements = next.nodeType === 11 ? next.childNodes : [next]
    for (const child of replacements) child.parentNode = this
    previous.parentNode = null
    this.childNodes.splice(index, 1, ...replacements)
  }
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((node) => node !== this) }
}

function skillFixture(names = new Set(['pdf'])) {
  const root = new SkillNode()
  const head = new SkillNode('head')
  root.append(head)
  let queries = 0
  let mutation: (records?: unknown[]) => void = () => undefined
  const dom = {
    documentElement: root, head,
    querySelector: (selector: string) => root.querySelector(selector),
    querySelectorAll: (selector: string) => { queries++; return root.querySelectorAll(selector) },
    createElement: (kind: string) => new SkillNode(kind),
    createTextNode: (value: string) => { const node = new SkillNode('text'); node.nodeType = 3; node.nodeValue = value; return node },
    createDocumentFragment: () => { const node = new SkillNode(); node.nodeType = 11; return node },
  }
  class Observer {
    constructor(callback) { mutation = callback }
    observe() {}
    disconnect() {}
  }
  const row = (value: string, echo = false) => {
    const row = new SkillNode(echo ? 'echo' : 'userRow')
    if (echo) row.setAttribute('data-submission-echo', '')
    const bubble = new SkillNode(echo ? 'preview' : 'bubble')
    bubble.textContent = value
    row.append(bubble)
    root.append(row)
    return row
  }
  const start = () => startSkillReferenceDom({ document: dom as never, MutationObserver: Observer as never, getSkillNames: () => names })
  return { root, row, names, start, queries: () => queries, mutation: (records?: unknown[]) => mutation(records), chips: (row: SkillNode) => row.querySelectorAll(`[${SKILL_REFERENCE_ATTRIBUTE}]`) }
}

test('空 Skill 目录在刷新和 mutation 时都不查询消息 DOM', async (t) => {
  const fixture = skillFixture(new Set())
  fixture.row('/pdf')
  const controller = fixture.start()
  t.after(() => controller.dispose())
  controller.refresh()
  fixture.mutation([])
  fixture.mutation([{ type: 'childList', target: fixture.root, addedNodes: [fixture.root], removedNodes: [] }])
  await Promise.resolve()
  assert.equal(fixture.queries(), 0)
  fixture.names.add('pdf')
  controller.refresh()
  await Promise.resolve()
  assert.equal(fixture.queries(), 1)
})

test('只扫描新建或变动的用户行和提交回显，忽略助手流式内容与侧栏', async (t) => {
  const fixture = skillFixture()
  const historical = fixture.row('/pdf 原有消息')
  const controller = fixture.start()
  t.after(() => controller.dispose())
  assert.equal(fixture.chips(historical).length, 1)
  const queries = fixture.queries()
  const historyWalks = historical.bubbleQueries
  for (const kind of ['assistantRow', 'assistant', 'tree', 'data-sidebar-list-area', 'data-sidebar-right-panel']) {
    const target = new SkillNode(kind)
    if (kind.startsWith('data-')) target.setAttribute(kind, '')
    fixture.root.append(target)
    for (let index = 0; index < 8; index++) {
      const chunk = new SkillNode()
      chunk.textContent = '/pdf 助手输出'
      chunk.append(new SkillNode('span'))
      const query = chunk.querySelectorAll.bind(chunk)
      let subtreeQueries = 0
      chunk.querySelectorAll = selector => { subtreeQueries++; return query(selector) }
      target.append(chunk)
      fixture.mutation([{ type: 'childList', target, addedNodes: [chunk], removedNodes: [] }])
      await Promise.resolve()
      assert.equal(subtreeQueries, 0, kind)
    }
    assert.equal(fixture.chips(target).length, 0)
  }
  assert.equal(fixture.queries(), queries)
  assert.equal(historical.bubbleQueries, historyWalks)

  const added = fixture.row('/pdf 新消息')
  const echo = fixture.row('/pdf 回显', true)
  const wrapper = new SkillNode()
  wrapper.append(added, echo)
  fixture.root.append(wrapper)
  fixture.mutation([{ type: 'childList', target: fixture.root, addedNodes: [wrapper], removedNodes: [] }])
  await Promise.resolve()
  assert.equal(fixture.chips(added).length, 1)
  assert.equal(fixture.chips(echo).length, 1)
  assert.equal(added.bubbleQueries, 1)
  assert.equal(fixture.queries(), queries)
  assert.equal(historical.bubbleQueries, historyWalks)

  const bubble = added.childNodes[0]!
  bubble.textContent = '/pdf 编辑后'
  fixture.mutation([{ type: 'childList', target: bubble, addedNodes: [...bubble.childNodes], removedNodes: [] }])
  fixture.mutation([{ type: 'childList', target: bubble, addedNodes: [...bubble.childNodes], removedNodes: [] }])
  await Promise.resolve()
  assert.equal(fixture.chips(added).length, 1)
  assert.equal(added.bubbleQueries, 2, '同一批次的重复用户行只遍历一次')
  assert.equal(historical.bubbleQueries, historyWalks)
})

test('目录更新、refresh 和空 records 仍完整扫描历史消息，dispose 取消排队扫描', async () => {
  const fixture = skillFixture()
  const historical = fixture.row('/docs 目录尚未加载')
  const controller = fixture.start()
  assert.equal(fixture.chips(historical).length, 0)
  fixture.names.add('docs')
  publishSkillCatalog('skill-dom-test', [])
  await Promise.resolve()
  assert.equal(fixture.chips(historical).length, 1)
  let before = fixture.queries()
  controller.refresh()
  await Promise.resolve()
  assert.equal(fixture.queries(), before + 1)
  before = fixture.queries()
  fixture.mutation([])
  await Promise.resolve()
  assert.equal(fixture.queries(), before + 1)
  controller.refresh()
  controller.dispose()
  before = fixture.queries()
  await Promise.resolve()
  assert.equal(fixture.queries(), before)
  assert.equal(fixture.chips(historical).length, 0)
})

test('Skill 引用匹配保留规范名称并支持行首令牌', () => {
  assert.deepEqual(findSkillReferenceMentions('/Documents', new Set(['documents'])), [
    { raw: '/Documents', name: 'documents', start: 0, end: 10 },
  ])
  assert.deepEqual(findSkillReferenceMentions('path/to/pdf', new Set(['pdf'])), [])
})

test('Skill 引用支持 Provider 限定名称，仍然排除 URL 和普通路径', () => {
  const text = '/local:summary 参数 /apps/web:deploy 执行 https://example.com/local:summary'
  const mentions = findSkillReferenceMentions(text, new Set(['local:summary', 'apps/web:deploy']))
  assert.deepEqual(mentions.map((item) => item.name), ['local:summary', 'apps/web:deploy'])
})
