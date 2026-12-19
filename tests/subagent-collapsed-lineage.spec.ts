import test from 'node:test'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { build } from 'tsdown'
import { headlessBrowser } from './headless-browser-driver.js'
import { CollapsedSubagentLineage, createSubagentSessionsActions, partitionSubagentEntries, registerCollapsedSubagentLineage, shouldRefreshSubagentCatalog } from '../src/client/subagent-collapsed-lineage.js'
import { subagentCollapsedLineageFeature } from '../src/client/features/subagent-collapsed-lineage.js'

test('真实 React 仅在目录摘要变化时重渲染触发器，展开时订阅完整目录并清理分支', { timeout: 60_000 }, async t => {
  const browser = await headlessBrowser(t)
  if (!browser) return
  // 仅在内存中装配测试入口，使用真实组件、React DOM 和外部 Store 订阅。
  const [bundle] = await build({
    config: false, entry: ['tests/subagent-collapsed-lineage.spec.ts'], platform: 'browser', format: 'iife',
    write: false, clean: false, dts: false, sourcemap: false, logLevel: 'silent',
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives': join(process.cwd(), 'node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts'),
      '@deepseek-ai/dsh-client-ui-slots': join(process.cwd(), 'node_modules/@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'),
    },
    loader: { '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.MODE': '"production"' },
    deps: { alwaysBundle: () => true, onlyBundle: false },
    plugins: [{
      name: 'catalog-test-entry',
      load(id) {
        if (id.endsWith('subagent-collapsed-lineage.spec.ts')) return `
          import { createElement, useSyncExternalStore } from 'react'
          import { createRoot } from 'react-dom/client'
          import { flushSync } from 'react-dom'
          import { CollapsedSubagentCatalogAction, CollapsedSubagentLineage } from '../src/client/subagent-collapsed-lineage.js'
          window.catalogTest = { createElement, useSyncExternalStore, createRoot, flushSync, CollapsedSubagentCatalogAction, CollapsedSubagentLineage }
        `
      },
    }],
  })
  assert.ok(bundle)
  t.after(() => bundle[Symbol.asyncDispose]())
  const script = bundle.chunks.find(chunk => chunk.type === 'chunk')
  assert.ok(script && script.type === 'chunk')
  await browser.evaluate(script.code)
  for (const legacy of [true, false]) {
    const result = await browser.evaluate(`(() => {
      const { createElement: h, useSyncExternalStore, createRoot, flushSync, CollapsedSubagentCatalogAction, CollapsedSubagentLineage } = window.catalogTest
      const legacy = ${legacy}
      const listeners = new Set()
      const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
      const publish = () => flushSync(() => { for (const fn of [...listeners]) fn() })
      let renders = 0
      const child = (id, label) => ({ id, label, kind: 'child', activity: 'running', hasChildren: true, mode: 'continuable' })
      const catalog = entries => legacy ? { state: 'ready', entries } : { state: 'ready', values: { subagentCatalog: entries } }
      const field = legacy ? 'subagentsByParent' : 'projectionsBySession'
      const first = child('a', 'Alpha')
      const second = child('b', 'Beta')
      let sessions = {
        byId: { root: { id: 'root' }, a: { id: 'a', origin: 'subagent', parentId: 'root', running: true } },
        [field]: { root: catalog([first]), a: catalog([child('nested', 'Nested')]) },
      }
      let statuses = new Map([['a', { running: true }]])
      const updates = []
      const props = {
        useSessions(select) { renders++; return useSyncExternalStore(subscribe, () => select(sessions)) },
        useSessionStatus(select) { return useSyncExternalStore(subscribe, () => select(statuses)) },
        refresh: id => updates.push('refresh:' + id),
        setCatalogOpen: (id, open) => updates.push(id + ':' + open),
        t: (key, params) => key + ':' + (params?.count ?? params?.label ?? ''),
        openChild() {}, openTitle() { updates.push('title') },
      }
      const host = document.body.appendChild(document.createElement('div'))
      const root = createRoot(host)
      flushSync(() => root.render(h('div', null,
        h(CollapsedSubagentCatalogAction, { ...props, sessionId: 'root' }),
        h(CollapsedSubagentLineage, { ...props, lineageSessionId: 'a', displayTitle: 'fallback' }))))
      const count = host.querySelector('button')
      const switcher = host.querySelectorAll('button')[1]
      const read = () => [count.textContent, count.getAttribute('aria-label'), switcher.textContent]
      const initial = read()
      const baseline = renders
      sessions = { ...sessions, byId: { ...sessions.byId,
        root: { id: 'root', title: 'stream', projectionValues: { tokenUsage: { outputTokens: 8 }, subagentTiming: { settledMs: 40 } } },
        a: { ...sessions.byId.a, title: 'stream', projectionValues: { tokenUsage: { outputTokens: 5 } } },
        other: { id: 'other', parentId: 'unrelated', running: true },
      }, [field]: { ...sessions[field], other: catalog([second]) } }
      if (!legacy) {
        const projection = sessions.projectionsBySession.root
        sessions.projectionsBySession.root = { ...projection, values: {
          ...projection.values, tokenUsage: { outputTokens: 9 }, subagentTiming: { settledMs: 50 },
        } }
      }
      publish()
      statuses = new Map([...statuses, ['other', { running: true }]])
      publish()
      const unrelatedRenders = renders - baseline
      function replaceRoot(entries) {
        sessions = { ...sessions, [field]: { ...sessions[field], root: catalog(entries) } }
        publish()
      }
      replaceRoot([{ ...first, label: 'Renamed' }])
      const renamed = read()
      replaceRoot([{ ...first, label: 'Renamed' }, second])
      const added = read()
      statuses = { a: { running: false }, b: { running: false } }
      publish()
      const statusStopped = read()
      statuses = new Map([['a', { running: true }], ['b', { running: false }], ['nested', { running: true }]])
      sessions = { ...sessions, byId: { ...sessions.byId, a: { ...sessions.byId.a, running: false }, b: { id: 'b', parentId: 'root', running: false } } }
      publish()
      const stopped = read()
      sessions = { ...sessions, byId: { ...sessions.byId, a: { ...sessions.byId.a, running: true } } }
      replaceRoot([first])
      flushSync(() => switcher.click())
      const closedListeners = listeners.size
      const openAndExpand = () => {
        flushSync(() => count.click())
        const tree = document.querySelector('[role=tree]')
        flushSync(() => tree.querySelector('[aria-expanded=false]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
        return tree
      }
      const tree = openAndExpand()
      const openListeners = listeners.size
      const nested = !!tree.querySelector('[aria-level="2"]')
      flushSync(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
      const closed = !document.querySelector('[role=tree]') && listeners.size === closedListeners
      const actions = updates.slice()
      openAndExpand()
      const beforeUnmount = updates.length
      flushSync(() => root.unmount())
      host.remove()
      return { initial, unrelatedRenders, renamed, added, statusStopped, stopped, nested, closed, actions,
        extraListeners: openListeners - closedListeners, remaining: listeners.size, cleanup: updates.slice(beforeUnmount) }
    })()`)
    const total = 'subagentCollapsed.count.total.other:2'
    const oneRunning = 'subagentCollapsed.count.running.one:1'
    assert.deepEqual(result.initial, ['subagentCollapsed.count.total.one:1', oneRunning, 'Alpha'])
    assert.equal(result.unrelatedRenders, 0)
    assert.deepEqual(result.renamed, ['subagentCollapsed.count.total.one:1', oneRunning, 'Renamed'])
    assert.deepEqual(result.added, [total, legacy ? 'subagentCollapsed.count.running.other:2' : oneRunning, 'Renamed'])
    assert.equal(result.statusStopped[1], legacy ? 'subagentCollapsed.count.running.other:2' : total)
    assert.deepEqual(result.stopped, [total, total, 'Renamed'])
    assert.equal(result.extraListeners, 2)
    assert.equal(result.nested, true)
    assert.equal(result.closed, true)
    assert.deepEqual(result.actions, ['title', 'root:true', 'refresh:root', 'a:true', 'refresh:a', 'a:false', 'root:false'])
    assert.deepEqual(result.cleanup, ['a:false', 'root:false', 'root:false'])
    assert.equal(result.remaining, 0)
  }
})

test('停止子 Agent 只进入默认收起分组，运行中和诊断项保持可见', () => {
  const result = partitionSubagentEntries([
    { kind: 'child', id: 'running', mode: 'continuable', activity: 'running', hasChildren: false },
    { kind: 'child', id: 'stopped', mode: 'continuable', activity: 'inactive', hasChildren: false },
    { kind: 'diagnostic', id: 'broken', reason: 'corrupt' },
  ])
  assert.deepEqual(result.running.map(entry => entry.id), ['running'])
  assert.deepEqual(result.inactive.map(entry => entry.id), ['stopped'])
  assert.deepEqual(result.diagnostics.map(entry => entry.id), ['broken'])
})

test('明确的 idle 摘要覆盖滞后的 running 目录态，避免停止项继续显示为运行中', () => {
  const result = partitionSubagentEntries([
    { kind: 'child', id: 'stopped', mode: 'one-shot', activity: 'running', hasChildren: false },
  ], {
    stopped: { id: 'stopped', running: false },
  })
  assert.deepEqual(result.running, [])
  assert.deepEqual(result.inactive.map(entry => entry.id), ['stopped'])
})

test('子智能体目录打开时会补拉摘要已经计数但目录尚未加载的父会话', () => {
  assert.equal(shouldRefreshSubagentCatalog(undefined, 1), true)
  assert.equal(shouldRefreshSubagentCatalog({ state: 'loading', entries: [] }, 1), true)
  assert.equal(shouldRefreshSubagentCatalog({ state: 'ready', entries: [] }, 1), true)
  assert.equal(shouldRefreshSubagentCatalog({ state: 'ready', entries: [{ kind: 'child' }] }, 1), false)
  assert.equal(shouldRefreshSubagentCatalog({ state: 'ready', entries: [{ kind: 'diagnostic' }] }, 1), true)
  assert.equal(shouldRefreshSubagentCatalog({ state: 'ready', entries: [] }, 0), false)
})

test('根会话不在 lineage 重复渲染目录入口，计数只由 header.actions 提供', () => {
  const markup = renderToStaticMarkup(createElement(CollapsedSubagentLineage, {
    lineageSessionId: 'root',
    useSessions: (selector: (state: unknown) => unknown) => selector({ byId: { root: { id: 'root', origin: 'root' } } }),
    openChild: () => undefined,
    refresh: () => undefined,
    setCatalogOpen: () => undefined,
    t: ((key: string) => key) as never,
  } as never))
  assert.equal(markup, '')
})

test('停止子 Agent 投影默认启用且不提供设置开关，避免被外部 Agent 模块状态误关', () => {
  assert.equal(subagentCollapsedLineageFeature.descriptor.enabledByDefault, true)
  assert.equal(subagentCollapsedLineageFeature.descriptor.ui, undefined)
  assert.equal(subagentCollapsedLineageFeature.descriptor.minimumDshVersion, '0.2.0-rc.2')
})

test('子 Agent UI 覆盖使用低优先级且复用 DSH Session Controller 动作', () => {
  const registrations: Array<{ readonly options: Record<string, unknown> }> = []
  const fakeSlots = {
    inject(_name: string, callback: () => () => void) {
      const dispose = callback()
      return () => { dispose() }
    },
    register(options: Record<string, unknown>) {
      registrations.push({ options })
      return () => undefined
    },
  }
  const locale = { register: () => () => undefined }
  const opened: unknown[] = []
  const refreshed: string[] = []
  const catalogOpen: Array<[string, boolean]> = []
  const dispose = registerCollapsedSubagentLineage(fakeSlots as never, locale as never, {
    openChild: (address) => { opened.push(address) },
    refresh: (sessionId) => { refreshed.push(sessionId) },
    setSubagentCatalogOpen: (sessionId, open) => { catalogOpen.push([sessionId, open]) },
  })
  assert.deepEqual(registrations.map((item) => item.options.name), [
    'conversation.session.header.lineage',
    'conversation.session.header.actions',
  ])
  assert.equal(registrations[0]?.options.priority, -1)
  assert.equal(registrations[1]?.options.priority, -1)
  assert.equal(registrations[1]?.options.id, 'subagent-catalog')
  const injected = (registrations[1]?.options.inject as () => Record<string, (...args: never[]) => void>)()
  injected.openChild('child-address')
  injected.refresh('parent')
  injected.setCatalogOpen('parent', true)
  assert.deepEqual(opened, ['child-address'])
  assert.deepEqual(refreshed, ['parent'])
  assert.deepEqual(catalogOpen, [['parent', true]])
  dispose()
})

test('DSH 0.2.1 动作适配使用 uiWorkspace.openSession 和 sessions.refreshProjections', () => {
  const opened: unknown[] = []
  const refreshed: string[] = []
  const actions = createSubagentSessionsActions({
    refreshProjections: (sessionId: string) => { refreshed.push(sessionId) },
  }, {
    openSession: (address: unknown) => { opened.push(address) },
  })
  assert.ok(actions)
  actions.openChild('child-address')
  actions.refresh('parent')
  actions.setSubagentCatalogOpen('parent', true)
  assert.deepEqual(opened, ['child-address'])
  assert.deepEqual(refreshed, ['parent'])
})

test('旧版 DSH 动作适配仍保留 openSubagent 和 refreshSubagents', () => {
  const opened: unknown[] = []
  const refreshed: string[] = []
  const actions = createSubagentSessionsActions({
    openSubagent: (address: unknown) => { opened.push(address) },
    refreshSubagents: (sessionId: string) => { refreshed.push(sessionId) },
    setSubagentCatalogOpen: () => undefined,
  }, undefined)
  assert.ok(actions)
  actions.openChild('child-address')
  actions.refresh('parent')
  assert.deepEqual(opened, ['child-address'])
  assert.deepEqual(refreshed, ['parent'])
})

test('原生侧栏动作使用 DSH subagentchat 资源地址并保留父子路由参数', () => {
  const opened: Array<{ address: string; options?: Readonly<Record<string, unknown>> }> = []
  const actions = createSubagentSessionsActions({
    refreshProjections: () => undefined,
  }, {
    openSession: () => undefined,
  }, {
    openResource: (address: string, options?: Readonly<Record<string, unknown>>) => { opened.push({ address, options }) },
  })
  assert.ok(actions?.openChildAside)
  actions.openChildAside!({ parentSessionId: 'parent/1', childSessionId: 'child 2', mode: 'one-shot' })
  assert.equal(opened[0]?.address, 'dsh-resource://subagentchat/session/child%202?parent=parent%2F1&mode=one-shot')
  assert.deepEqual(opened[0]?.options, { kind: 'subagentchat', preferNewPane: true })
})
