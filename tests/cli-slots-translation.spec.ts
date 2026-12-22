import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { agentMenuLeftOffset, externalAdapterFromModelSelection, modelMenuLeftOffset, selectableAgentsForSession, registerCliConversationSlots, useCliSessionTranslationEnabled } from '../src/client/cli-slots.js'
import { loadCliSessionConfig } from '../src/client/cli-session-config-cache.js'
import { clearSessionAdapters, replaceSessionAdapters } from '../src/client/session-adapter-cache.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'
import { SESSION_TRANSLATION_ADAPTER_IDS } from '../src/shared/contracts/session-translation.js'
import type { CodingNsCliModelGroup } from '../src/shared/contracts/cli-adapter.js'
import { notifyNativeTranslationDefaultChanged, readNativeTranslationDefault, setNativeTranslationDefaultReader } from '../src/client/native-translation-default.js'
import { watchNativeModelMenu } from '../src/client/native-model-translation-menu.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'
import { ConversationTranslationSettings } from '../src/client/conversation-translation-settings.js'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'

const t = resolveCodingNsTranslator()
const locale = {
  bind: () => t,
  getSnapshot: () => ({ revision: 0 }),
  subscribe: () => () => undefined,
  register: () => () => undefined,
} as never

function createProbe(adapterId = 'dsh', options: {
  readDefault?: () => boolean | undefined
  translationEnabled?: boolean | undefined
  failSessionSet?: boolean
  modelGroups?: readonly CodingNsCliModelGroup[]
  modelId?: string
  officialSubscription?: boolean
  currentModel?: string
  teamMember?: boolean
  failTeamMode?: boolean
} = {}) {
  const registered = new Map<string, { component: (props: any) => ReactElement | null; props: Record<string, unknown> }>()
  let selection = { adapterId, modelId: options.modelId ?? 'test-model', effortId: 'high', translationEnabled: 'translationEnabled' in options ? options.translationEnabled : true }
  const calls: Array<{ endpoint: string; payload: any }> = []
  const rpc = {
    async call(_channel: string, endpoint: string, payload: any) {
      calls.push({ endpoint, payload })
      let value: unknown
      if (endpoint === 'cli/session/get') value = selection
      else if (endpoint === 'cli/session/set') {
        if (options.failSessionSet) throw new Error('session update failed')
        value = selection = { ...selection, ...payload }
      }
      else if (endpoint === 'cli/team/mode') {
        if (options.failTeamMode) throw new Error('flush failed')
        value = { enabled: payload.enabled }
      }
      else if (endpoint === 'cli/catalog') value = SESSION_TRANSLATION_ADAPTER_IDS.map((id) => ({ id, name: id, installed: true, enabled: true, ...(options.teamMember === undefined ? {} : { team: { member: options.teamMember, lead: options.teamMember } }) }))
      else if (endpoint === 'cli/models') value = {
        groups: options.modelGroups ?? [{ id: adapterId, name: adapterId, models: [{ id: 'test-model', name: 'Test model', efforts: ['high'] }] }],
        currentModel: options.currentModel ?? options.modelId ?? 'test-model', currentEffort: 'high',
        officialSubscription: options.officialSubscription,
      }
      else throw new Error(`Unexpected RPC: ${endpoint}`)
      return { ok: true as const, value }
    },
  }
  const sessionId = `translation-slot-${adapterId}-${nextSessionId++}`
  const slots = {
    inject(_name: string, callback: () => () => void) { return callback() },
    register(options: any, component: (props: any) => ReactElement | null) {
      registered.set(options.id, { component, props: options.inject(sessionId) })
      return () => { registered.delete(options.id) }
    },
  }
  const dispose = registerCliConversationSlots(slots as never, rpc, locale, options.readDefault ?? (() => true), {} as never)
  return { registered, rpc, calls, sessionId, dispose }
}

test('模型名称首次同步测量，连续尺寸通知只测量一次，卸载取消下一帧', async (t) => {
  const probe = createProbe('codex')
  const slot = probe.registered.get('codingns4dsh-model')!
  const model = createHookRenderer(slot.component, slot.props)
  t.after(() => { model.dispose(); probe.dispose() })
  model.render()
  await flush()
  const name = elementWhere(model.render(), element => typeof element.type === 'function' && element.type.name === 'ModelName')!
  assert.ok(name)
  const frames = new Map<number, () => void>()
  let id = 0
  let reads = 0
  let notify: () => void
  const globals = {
    window: {
      requestAnimationFrame(callback: () => void) { frames.set(++id, callback); return id },
      cancelAnimationFrame(frame: number) { frames.delete(frame) },
    },
    ResizeObserver: class {
      constructor(callback: () => void) { notify = callback }
      observe() {}
      disconnect() {}
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const view = createHookRenderer(() => {
    const tree = name.type(name.props)
    tree.props.ref.current = { clientWidth: 120 }
    tree.props.children.props.ref.current = { getBoundingClientRect() { reads++; return { width: 150 } } }
    return tree
  }, {})
  view.render()
  assert.equal(reads, 1)
  for (let i = 0; i < 50; i++) notify!()
  assert.equal(reads, 1)
  assert.equal(frames.size, 1)
  const [run] = frames.values()
  frames.clear()
  run!()
  assert.equal(reads, 2)
  notify!()
  view.dispose()
  assert.equal(frames.size, 0)
})

let nextSessionId = 0
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

test('Claude menu pins Fable and sorts providers, names and context variants without mutating other Agent catalogs', async () => {
  const models = [
    { id: 'tlp/sonnet', name: 'Claude Sonnet 5.5 · tlp', efforts: [], magpieProviderId: 'tlp' },
    { id: 'hl/gpt-12', name: 'GPT-12 · hl', efforts: [], magpieProviderId: 'hl' },
    { id: 'hl/sonnet[1m]', name: 'Claude Sonnet 5.5 [1m] · hl', efforts: [], magpieProviderId: 'hl' },
    { id: 'haiku', name: 'haiku', efforts: [] },
    { id: 'tlp/gpt-6', name: 'GPT-6 · tlp', efforts: [], magpieProviderId: 'tlp' },
    { id: 'hl/opus', name: 'claude-opus-5-5 · hl', efforts: [], magpieProviderId: 'hl' },
    { id: 'opus', name: 'opus', efforts: [] },
    { id: 'hl/gpt-6', name: 'GPT-6 · hl', efforts: [], magpieProviderId: 'hl' },
    { id: 'hl/sonnet', name: 'Claude Sonnet 5.5 · hl', efforts: [], magpieProviderId: 'hl' },
    { id: 'fable', name: 'Fable', efforts: [] },
    { id: 'sonnet', name: 'sonnet', efforts: [] },
    { id: 'provider-default', name: 'Default', efforts: [] },
  ]
  const originalIds = models.map((model) => model.id)
  Object.freeze(models)
  for (const adapterId of ['claude-code', 'codex']) {
    const probe = createProbe(adapterId, { modelGroups: [{ id: 'models', name: 'Models', models }], modelId: 'sonnet' })
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
    try {
      const tree = await openModelPane(renderer)
      const actual = modelOptions(tree).map((element) => element.key)
      const expected = adapterId === 'claude-code' ? [
        'provider-default', 'sonnet', 'opus', 'haiku', 'fable',
        'hl/opus', 'hl/sonnet', 'hl/sonnet[1m]', 'hl/gpt-6', 'hl/gpt-12', 'tlp/sonnet', 'tlp/gpt-6',
      ] : originalIds
      assert.deepEqual(actual, expected.map((id) => `models:${id}`))
      assert.deepEqual(models.map((model) => model.id), originalIds, 'sorting must not mutate the cached Host catalog')
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('Antigravity model menu puts provider-default first and sorts Magpie providers and model names', async () => {
  const models = [
    { id: 'magpie/tlp/gpt-6.1-sol', name: 'GPT-6.1 Sol · tlp', efforts: [], source: 'magpie' as const, magpieProviderId: 'tlp' },
    { id: 'provider-default', name: '跟随 Antigravity 默认模型', efforts: [] },
    { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'magpie/hl/gpt-6-astra', name: 'GPT-6 Astra · hl', efforts: [], source: 'magpie' as const, magpieProviderId: 'hl' },
    { id: 'magpie/tlp/gemini-4-argon', name: 'Gemini 4 Argon · tlp', efforts: ['low', 'medium', 'high'], source: 'magpie' as const, magpieProviderId: 'tlp' },
    { id: 'magpie/hl/claude-sonnet-5-5', name: 'Claude Sonnet 5.5 · hl', efforts: ['low', 'high'], source: 'magpie' as const, magpieProviderId: 'hl' },
    { id: 'magpie/hl/gpt-6.1-sol', name: 'GPT-6.1 Sol · hl', efforts: [], source: 'magpie' as const, magpieProviderId: 'hl' },
    { id: 'magpie/tlp/gpt-6-astra', name: 'GPT-6 Astra · tlp', efforts: [], source: 'magpie' as const, magpieProviderId: 'tlp' },
    { id: 'magpie/hl/claude-opus-5-5', name: 'Claude Opus 5.5 · hl', efforts: [], source: 'magpie' as const, magpieProviderId: 'hl' },
  ]
  const originalIds = models.map(model => model.id)
  Object.freeze(models)
  const probe = createProbe('antigravity', { modelGroups: [{ id: 'antigravity', name: 'Antigravity', models }], modelId: 'provider-default' })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    const tree = await openModelPane(renderer)
    assert.deepEqual(modelOptions(tree).map(element => element.key), [
      'antigravity:provider-default',
      'antigravity:gemini-3.7-flash',
      'antigravity:magpie/hl/claude-opus-5-5',
      'antigravity:magpie/hl/claude-sonnet-5-5',
      'antigravity:magpie/hl/gpt-6.1-sol',
      'antigravity:magpie/hl/gpt-6-astra',
      'antigravity:magpie/tlp/gemini-4-argon',
      'antigravity:magpie/tlp/gpt-6.1-sol',
      'antigravity:magpie/tlp/gpt-6-astra',
    ])
    assert.deepEqual(models.map(model => model.id), originalIds, 'sorting must not mutate the cached Host catalog')
    modelOptions(tree).find(element => element.key === 'antigravity:magpie/tlp/gpt-6.1-sol')!.props.onClick()
    await flush()
    assert.ok(probe.calls.some(call => call.endpoint === 'cli/session/set' && call.payload.modelId === 'magpie/tlp/gpt-6.1-sol'))
  } finally { renderer.dispose(); probe.dispose() }
})

test('Antigravity lists one Orchestrator entry and keeps its original selectable model ID', async () => {
  const models = [
    { id: 'provider-default', name: 'Default', efforts: [] },
    { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', efforts: [] },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', efforts: [] },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['high'] },
    { id: 'magpie/agy-cli/gemini-pro-orchestrator', name: 'Relay Orchestrator', efforts: [], source: 'magpie' as const },
  ]
  for (const [modelId, currentModel, expected] of [
    ['gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-argon'],
    ['provider-default', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon'],
    ['provider-default', 'gemini-4-neon', 'gemini-pro-orchestrator'],
  ]) {
    const probe = createProbe('antigravity', { modelGroups: [{ id: 'agy', name: 'Antigravity', models }], modelId, currentModel })
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
    const updates = () => probe.calls.filter(call => call.endpoint === 'cli/session/set')
    try {
      renderer.render()
      await flush()
      renderer.render()
      await flush()
      const initialUpdates = updates().length
      elementWhere(renderer.render(), element => element.props['aria-haspopup'] === 'menu')!.props.onClick()
      elementWhere(renderer.render(), element => element.key === 'model')!.props.onClick()
      const options = modelOptions(renderer.render())
      const orchestrators = options.filter(option => String(option.key).startsWith('agy:gemini-pro-orchestrator'))
      assert.equal(orchestrators.length, 1)
      const [orchestrator] = orchestrators
      assert.equal(orchestrator?.key, `agy:${expected}`)
      assert.equal(orchestrator?.props.title, 'Orchestrator · Antigravity')
      assert.equal(orchestrator?.props['aria-checked'], modelId === expected)
      assert.ok(options.some(option => option.key === 'agy:magpie/agy-cli/gemini-pro-orchestrator'))
      assert.equal(updates().length, initialUpdates)
      orchestrator!.props.onClick()
      await flush()
      assert.equal(updates().at(-1)?.payload.modelId, expected)
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('Antigravity Orchestrator exposes separate native Planner and Executor choices and saves them together', async () => {
  const models = [
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'high', 'xhigh'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'magpie/neon', name: 'Gemini 4 Neon · Relay', efforts: ['high'], source: 'magpie' as const },
  ]
  const probe = createProbe('antigravity', { modelGroups: [{ id: 'agy', name: 'Antigravity', models }], modelId: models[0]!.id })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  const find = (key: string) => elementWhere(renderer.render(), element => element.key === key)
  const open = () => elementWhere(renderer.render(), element => element.props['aria-haspopup'] === 'menu')!.props.onClick()
  const saved = () => probe.calls.filter(call => call.endpoint === 'cli/session/set').at(-1)?.payload
  try {
    renderer.render()
    await flush()
    renderer.render()
    await flush()
    open()
    assert.ok(!find('effort'))
    find('planner')!.props.onClick()
    assert.equal(find('default')?.props['aria-checked'], true)
    assert.ok(!find('Gemini 4 Hydrogen (Low)'))
    find('Gemini 4 Neon (XHigh)')!.props.onClick()
    await flush()
    open()
    find('executor')!.props.onClick()
    assert.ok(find('Gemini 4 Neon (High)'))
    find('Claude Sonnet 5.5 (Medium)')!.props.onClick()
    await flush()
    assert.deepEqual(saved().antigravityOrchestrator, {
      planner: 'Gemini 4 Neon (XHigh)', executor: 'Claude Sonnet 5.5 (Medium)',
    })
    open()
    find('planner')!.props.onClick()
    assert.equal(find('Gemini 4 Neon (XHigh)')?.props['aria-checked'], true)
    find('default')!.props.onClick()
    await flush()
    assert.deepEqual(saved().antigravityOrchestrator, { executor: 'Claude Sonnet 5.5 (Medium)' })
  } finally { renderer.dispose(); probe.dispose() }
})

test('Antigravity keeps native and Magpie Gemini choices visibly distinct with their exact selection IDs', async () => {
  const models = [
    { id: 'provider-default', name: '跟随 Antigravity 默认模型', efforts: [] },
    ...['3.8-flash', '4-argon'].flatMap(version => {
      const name = version === '3.8-flash' ? 'Gemini 3.8 Flash' : 'Gemini 4 Argon'
      return [
        { id: `gemini-${version}`, name, efforts: ['low', 'medium', 'high'] },
        { id: `magpie/tlp/gemini-${version}`, name: `${name} · tlp`, efforts: ['low', 'high'], source: 'magpie' as const, magpieProviderId: 'tlp' },
      ]
    }),
  ]
  for (const selected of models.slice(1)) {
    const probe = createProbe('antigravity', { modelGroups: [{ id: 'antigravity', name: 'Antigravity', models }], modelId: selected.id })
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
    try {
      const options = modelOptions(await openModelPane(renderer))
      assert.equal(options.length, models.length, 'both sources remain selectable')
      for (const model of models) {
        const option = options.find(element => element.key === `antigravity:${model.id}`)!
        const native = model.id !== 'provider-default' && !model.id.startsWith('magpie/')
        assert.equal(option.props.title, native ? `${model.name} · Antigravity` : model.name)
        const markup = renderToStaticMarkup(option)
        if (model.id.startsWith('magpie/')) assert.match(markup, /data-codingns-magpie-model-tag/u)
        else assert.doesNotMatch(markup, /data-codingns-magpie-model-tag/u)
      }
      options.find(element => element.key === `antigravity:${selected.id}`)!.props.onClick()
      await flush()
      assert.ok(probe.calls.some(call => call.endpoint === 'cli/session/set' && call.payload.modelId === selected.id))
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('Antigravity omits the provider suffix when no Magpie models are present in the catalog', async () => {
  const models = [
    { id: 'provider-default', name: '跟随 Antigravity 默认模型', efforts: [] },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', efforts: [] },
  ]
  const probe = createProbe('antigravity', {
    modelGroups: [{ id: 'antigravity', name: 'Antigravity', models }],
    modelId: 'gemini-4-hydrogen',
  })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    const options = modelOptions(await openModelPane(renderer))
    assert.deepEqual(options.map(option => option.props.title), [
      '跟随 Antigravity 默认模型',
      'Claude Opus 5.5',
      'Gemini 4 Hydrogen',
      'Orchestrator',
    ])
    const trigger = elementWhere(renderer.render(), element => element.type === 'button' && element.props['aria-haspopup'] === 'menu')
    assert.doesNotMatch(String(trigger?.props['aria-label'] ?? ''), /· Antigravity/u)
  } finally { renderer.dispose(); probe.dispose() }
})

test('Antigravity 模型目录初次落入回退态时，重新打开模型选择器会重试并展示真实模型列表', async () => {
  let modelCalls = 0
  const fallbackModels = [{ id: 'provider-default', name: '跟随 Antigravity 默认模型', efforts: [] }]
  const realModels = [
    { id: 'provider-default', name: '跟随 Antigravity 默认模型', efforts: [] },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
  ]
  const probe = createProbe('antigravity', {
    modelGroups: [{ id: 'antigravity', name: 'Antigravity', models: fallbackModels }],
    modelId: 'gemini-4-neon',
  })
  const baseCall = probe.rpc.call
  probe.rpc.call = async (channel, endpoint, payload, signal) => {
    if (endpoint === 'cli/models' && (payload as { adapterId?: string } | undefined)?.adapterId === 'antigravity') {
      modelCalls += 1
      return {
        ok: true,
        value: modelCalls === 1
          ? { groups: [{ id: 'antigravity', name: 'Antigravity', models: fallbackModels }], currentModel: null, currentEffort: null, fallback: true }
          : { groups: [{ id: 'antigravity', name: 'Antigravity', models: realModels }], currentModel: null, currentEffort: null },
      }
    }
    return baseCall(channel, endpoint, payload, signal)
  }
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    renderer.render()
    await flush()
    assert.equal(modelCalls, 1)

    elementWhere(renderer.render(), element => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
    renderer.render()
    await flush()
    elementWhere(renderer.render(), element => element.key === 'model')!.props.onClick()
    const options = modelOptions(renderer.render())
    assert.equal(modelCalls, 2, 'opening the picker from a fallback catalog should retry cli/models')
    assert.deepEqual(options.map(element => element.key), [
      'antigravity:provider-default',
      'antigravity:claude-opus-5-5',
      'antigravity:gemini-4-neon',
    ])
  } finally { renderer.dispose(); probe.dispose() }
})

test('agy 断连和空目录后自动恢复，手动刷新失败保留档位，卸载后取消重试', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const probe = createProbe('antigravity', { modelGroups: [{ id: 'agy', name: 'agy', models: [
    { id: 'test-model', name: 'Neon', efforts: ['low', 'high', 'xhigh'] },
  ] }] })
  const original = probe.rpc.call
  let calls = 0
  probe.rpc.call = async (channel, endpoint, payload) => {
    if (endpoint === 'cli/models' && payload.adapterId === 'antigravity') {
      calls++
      if (calls === 2) return { ok: true, value: { groups: [], currentModel: null, currentEffort: null } }
      if (calls !== 3) throw Error('offline')
    }
    return original(channel, endpoint, payload)
  }
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  const find = (key: string) => elementWhere(renderer.render(), e => e.key === key)
  const trigger = () => elementWhere(renderer.render(), e => e.props['aria-haspopup'] === 'menu')!
  try {
    renderer.render()
    await flush()
    renderer.render()
    await flush()
    assert.equal(calls, 1)
    assert.match(trigger().props['aria-label'], /high/)
    ctx.mock.timers.tick(2_000)
    await flush()
    assert.equal(calls, 2)
    ctx.mock.timers.tick(6_000)
    await flush()
    assert.equal(calls, 3)
    assert.match(trigger().props['aria-label'], /Neon/)
    trigger().props.onClick()
    find('refresh-models')!.props.onClick()
    renderer.render()
    await flush()
    assert.equal(calls, 4)
    assert.match(trigger().props['aria-label'], /Neon/)
    find('effort')!.props.onClick()
    assert.equal(find('high')?.props['aria-checked'], true)
    assert.ok(find('xhigh'))
    assert.equal(probe.calls.filter(call => call.endpoint === 'cli/session/set').length, 0)
  } finally { renderer.dispose(); probe.dispose() }
  ctx.mock.timers.tick(30_000)
  await flush()
  assert.equal(calls, 4)
})

test('ZCode 占位和空目录自动重试，保留已选模型和思考等级，手动刷新可恢复', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const modelId = 'account:bigmodel-individual-coding-plan/GLM-5.4'
  const probe = createProbe('zcode', { modelId, translationEnabled: false, modelGroups: [
    { id: 'plan', name: 'Plan', models: [{ id: modelId, name: 'GLM-5.4', efforts: ['low', 'high', 'max'] }] },
  ] })
  const original = probe.rpc.call
  const refreshes: boolean[] = []
  probe.rpc.call = async (channel, endpoint, payload) => {
    if (endpoint === 'cli/models' && payload.adapterId === 'zcode') {
      refreshes.push(payload.refresh === true)
      if (refreshes.length === 1) return { ok: true, value: {
        groups: [{ id: 'zcode', name: 'ZCode', models: [{ id: 'provider-default', name: 'Default', efforts: [] }] }],
        currentModel: null, currentEffort: null,
      } }
      if (refreshes.length === 2) return { ok: true, value: { groups: [], currentModel: null, currentEffort: null } }
      if (refreshes.length === 4) throw Error('offline')
    }
    return original(channel, endpoint, payload)
  }
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  const find = (key: string) => elementWhere(renderer.render(), e => e.key === key)
  const trigger = () => elementWhere(renderer.render(), e => e.props['aria-haspopup'] === 'menu')!
  try {
    renderer.render(); await flush()
    renderer.render(); await flush()
    assert.doesNotMatch(trigger().props['aria-label'], /account:/)
    assert.match(trigger().props['aria-label'], /high/)
    ctx.mock.timers.tick(2_000); await flush()
    ctx.mock.timers.tick(6_000); await flush()
    assert.deepEqual(refreshes, [false, true, true])
    assert.match(trigger().props['aria-label'], /GLM-5\.4.*high/)
    trigger().props.onClick()
    find('refresh-models')!.props.onClick()
    renderer.render(); await flush()
    assert.match(trigger().props['aria-label'], /GLM-5\.4.*high/)
    find('refresh-models')!.props.onClick()
    renderer.render(); await flush()
    find('effort')!.props.onClick()
    assert.ok(find('max'))
    assert.equal(find('high')?.props['aria-checked'], true)
    assert.equal(probe.calls.filter(c => c.endpoint === 'cli/session/set').length, 0)
    ctx.mock.timers.tick(30_000); await flush()
    assert.deepEqual(refreshes, [false, true, true, true, true])
  } finally { renderer.dispose(); probe.dispose() }
})

test('Claude model menu keeps context variants distinct and submits their exact IDs', async () => {
  const models = [
    { id: 'hl/claude-sonnet-5-5', name: 'Claude Sonnet 5.5 · hl', efforts: ['high'], source: 'magpie' as const, magpieProviderId: 'hl' },
    { id: 'hl/claude-sonnet-5-5[1m]', name: 'Claude Sonnet 5.5 · hl [1m]', efforts: ['high'], source: 'magpie' as const, magpieProviderId: 'hl' },
    { id: 'tlp/claude-sonnet-5-5', name: 'Claude Sonnet 5.5 · tlp', efforts: ['high'], source: 'magpie' as const, magpieProviderId: 'tlp' },
  ]
  for (const selected of models) {
    const probe = createProbe('claude-code', {
      modelGroups: [{ id: 'claude', name: 'Claude', models }], modelId: 'sonnet',
    })
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
    try {
      const tree = await openModelPane(renderer)
      const options = modelOptions(tree)
      assert.equal(options.length, 3)
      for (const model of models) {
        const option = options.find((element) => element.key === `claude:${model.id}`)!
        assert.ok(renderToStaticMarkup(option).includes(model.name))
      }
      options.find((element) => element.key === `claude:${selected.id}`)!.props.onClick()
      await flush()
      assert.ok(probe.calls.some((call) => call.endpoint === 'cli/session/set' && call.payload.modelId === selected.id))
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('model submenu stays constrained to the picker width and exposes full names on truncated rows', async () => {
  const longName = 'provider/very-long-model-name-that-must-not-expand-the-mobile-screen'
  const probe = createProbe('codex', {
    modelGroups: [{ id: 'models', name: 'Models', models: [{ id: 'long-model', name: longName, efforts: [] }] }],
    modelId: 'long-model',
  })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    const tree = await openModelPane(renderer)
    const menu = elementWhere(tree, (element) => element.props.className === 'codingns4dsh-model-menu')!
    const option = modelOptions(tree)[0]!
    assert.equal(menu.props.style.width, 'min(420px, calc(100vw - 24px))')
    assert.equal(menu.props.style.maxWidth, 'min(420px, calc(100vw - 24px))')
    assert.equal(menu.props.style.boxSizing, 'border-box')
    assert.equal(option.props.title, longName)
    assert.equal(option.props.style.minWidth, 0)
  } finally { renderer.dispose(); probe.dispose() }
})

test('model menu horizontal offset clamps an off-screen anchor into the viewport', () => {
  assert.equal(modelMenuLeftOffset(520, 880, 420, 0, 660), -292, 'right-aligned menu is shifted left into the viewport')
  assert.equal(modelMenuLeftOffset(-120, 240, 420, 0, 660), 132, 'left-shifted anchor is shifted right into the viewport')
})

test('Agent menu stays left-aligned when it fits and is pushed back into narrow viewports', () => {
  assert.equal(agentMenuLeftOffset(40, 300, 0, 1280), 0, 'desktop menu keeps its left alignment')
  assert.equal(agentMenuLeftOffset(330, 320, 0, 390), -272, 'right-side mobile trigger shifts the menu left into the viewport')
  assert.equal(agentMenuLeftOffset(4, 238, 0, 390), 8, 'anchor hugging the left edge keeps a 12px margin')
  // 展开期间菜单停在屏幕上的原位置：触发按钮变宽往左挪了 40px，菜单仍停在 300。
  assert.equal(agentMenuLeftOffset(260, 238, 0, 1280, 300), 40, 'an open menu stays where it was on screen')
  // 外层页面卡片只到 840：菜单按卡片右边缘收回，而不是按更宽的窗口。
  assert.equal(agentMenuLeftOffset(600, 300, 0, 840), -72, 'the menu stays inside a clipping card narrower than the window')
})

test('Agent menu hides adapters that cannot run in a cross-host session', () => {
  const agents = [{ id: 'dsh' }, { id: 'claude-code' }, { id: 'doubao' }]
  assert.deepEqual(selectableAgentsForSession(agents, false).map((agent) => agent.id), ['dsh', 'claude-code', 'doubao'])
  assert.deepEqual(selectableAgentsForSession(agents, true).map((agent) => agent.id), ['dsh', 'claude-code'])
})

test('Agent catalog failures remain visible and a retry restores the external Agents', async () => {
  const probe = createProbe()
  const call = probe.rpc.call
  let catalogRequests = 0
  probe.rpc.call = async (channel, endpoint, payload) => {
    if (endpoint === 'cli/catalog' && ++catalogRequests === 1) throw new Error('Host unavailable')
    return call(channel, endpoint, payload)
  }
  const slot = probe.registered.get('codingns4dsh-agent')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    elementWhere(renderer.render(), element => element.type === 'button')!.props.onClick()
    const failed = renderer.render()
    assert.ok(elementWhere(failed, element => element.props.role === 'alert'))
    assert.ok(elementWhere(failed, element => element.key === 'dsh'))
    const retry = elementWhere(failed, element => element.type === 'button' && element.props.children === t('cli.retryCatalog'))!
    retry.props.onClick()
    renderer.render()
    await flush()
    const recovered = renderer.render()
    assert.equal(catalogRequests, 2)
    assert.equal(elementWhere(recovered, element => element.props.role === 'alert'), undefined)
    assert.ok(elementWhere(recovered, element => element.key === 'gemini'))
  } finally { renderer.dispose(); probe.dispose() }
})

test('pending translation follows the native default and per-session switches for native and external agents', async () => {
  setNativeTranslationDefaultReader(() => true)
  try {
    for (const [adapterId, override, expected] of [
      ['dsh', undefined, true], ['dsh', false, false], ['dsh', true, true],
      ['codex', undefined, false], ['codex', false, false], ['codex', true, true],
    ] as const) {
      const probe = createProbe(adapterId, { translationEnabled: override })
      const renderer = createHookRenderer(() => useCliSessionTranslationEnabled(probe.sessionId, probe.rpc), {})
      try {
        renderer.render()
        await flush()
        assert.equal(renderer.render(), expected, `${adapterId}: ${override}`)
      } finally { renderer.dispose(); probe.dispose() }
    }
  } finally { setNativeTranslationDefaultReader(undefined) }
})

function elementWhere(node: ReactNode, predicate: (element: ReactElement<any>) => boolean): ReactElement<any> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = elementWhere(child, predicate)
      if (found !== undefined) return found
    }
  } else if (node !== null && typeof node === 'object' && 'props' in node) {
    const element = node as ReactElement<any>
    return predicate(element) ? element : elementWhere(element.props.children, predicate)
  }
  return undefined
}

test('DSH 原生会话保留原生模型席位，不显示独立的翻译按钮', () => {
  const probe = createProbe()
  try {
    assert.deepEqual([...probe.registered.keys()], ['codingns4dsh-agent', 'codingns4dsh-model'])
    const slot = probe.registered.get('codingns4dsh-model')!
    const html = renderToStaticMarkup(createElement(slot.component, slot.props))
    assert.doesNotMatch(html, /<button|翻译对话|codingns4dsh-model-root/u)
  } finally { probe.dispose() }
})

test('the settings icon precedes the master switch and opens a dialog for native and external models', async () => {
  for (const adapterId of ['dsh', 'codex', 'antigravity', 'zcode']) {
    const probe = createProbe(adapterId, { translationEnabled: false })
    const slot = probe.registered.get('codingns4dsh-model')!
    const dom = createNativeMenuProbe()
    const renderer = createHookRenderer((props: Record<string, unknown>) => {
      const root = slot.component(props)
      if (root?.props.hidden) (root as any).ref.current = dom.anchor
      return root
    }, slot.props)
    try {
      renderer.render()
      await flush(); renderer.render(); await flush()
      if (adapterId !== 'dsh') elementWhere(renderer.render(), element => element.type === 'button')!.props.onClick()
      const tree = renderer.render()!
      const row = adapterId === 'dsh' ? (tree.props.children as any)[0].children : elementWhere(tree, element => element.key === 'translation')!
      const controls = (row.type(row.props) as ReactElement<any>).props.children
      assert.equal(controls[1].type, 'button')
      assert.equal(controls[1].props['aria-label'], t('cli.translationSettings'))
      assert.equal(controls[2].type, Switch)
      assert.equal(controls[2].props.checked, false)
      controls[1].props.onClick()
      const dialog = elementWhere(renderer.render(), element => element.type === ConversationTranslationSettings)!
      assert.ok(dialog)
      assert.equal(dialog.props.adapterId, adapterId)
      assert.equal(probe.calls.some(call => call.endpoint === 'cli/session/set'), false)
      if (adapterId === 'dsh') {
        dom.attributes.set('aria-expanded', 'false'); await dom.mutate()
        assert.ok(elementWhere(renderer.render(), element => element.type === ConversationTranslationSettings), 'closing the native menu must not unmount settings')
      }
      dialog.props.onClose()
      assert.equal(elementWhere(renderer.render(), element => element.type === ConversationTranslationSettings), undefined)
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('所有外部 Agent 从默认 DSH 状态加载配置后都能渲染模型菜单，Hooks 顺序保持不变', async () => {
  for (const adapterId of SESSION_TRANSLATION_ADAPTER_IDS) {
    const probe = createProbe(adapterId)
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
    try {
      renderer.render()
      await flush()
      renderer.render()
      await flush()
      const root = renderer.render()
      assert.equal(root?.props.className, 'codingns4dsh-model-root', adapterId)
      assert.ok(probe.calls.some((call) => call.endpoint === 'cli/models'), adapterId)
      const trigger = elementWhere(root, (element) => element.type === 'button')!
      assert.equal(trigger.props.disabled, false, adapterId)
      trigger.props.onClick()
      const menu = renderer.render()
      assert.ok(elementWhere(menu, (element) => element.props.role === 'menu'), adapterId)
      assert.ok(elementWhere(menu, (element) => element.key === 'translation'), adapterId)
      assert.ok(elementWhere(menu, (element) => element.key === 'model'), adapterId)
      assert.ok(elementWhere(menu, (element) => element.key === 'effort'), adapterId)
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('同一输入框在外部 Agent 与 DSH 之间来回切换后，模型选择器仍可使用', async () => {
  const probe = createProbe('codex')
  const modelSlot = probe.registered.get('codingns4dsh-model')!
  const agentSlot = probe.registered.get('codingns4dsh-agent')!
  const model = createHookRenderer(modelSlot.component, modelSlot.props, { checkHookOrder: true })
  const agent = createHookRenderer(agentSlot.component, agentSlot.props, { checkHookOrder: true })
  try {
    model.render(); agent.render()
    await flush()
    model.render(); agent.render()
    await flush()
    assert.equal(model.render()?.props.className, 'codingns4dsh-model-root')
    for (const adapterId of ['dsh', 'claude-code', 'dsh', 'codex']) {
      elementWhere(agent.render(), (element) => element.type === 'button')!.props.onClick()
      elementWhere(agent.render(), (element) => element.key === adapterId && element.props.role === 'menuitemradio')!.props.onClick()
      model.render()
      await flush()
      model.render()
      await flush()
      const root = model.render()
      if (adapterId === 'dsh') assert.equal(root?.props.hidden, true)
      else assert.equal(root?.props.className, 'codingns4dsh-model-root')
    }
  } finally { model.dispose(); agent.dispose(); probe.dispose() }
})

/** 复现原生模型菜单的 Portal、aria-controls 与多会话作用域，不依赖 CSS 哈希。 */
function createNativeMenuProbe() {
  const observers = new Set<(records: unknown[]) => void>()
  const attributes = new Map([['aria-controls', 'native-model-menu'], ['aria-expanded', 'true']])
  let role = 'menu'
  let rootPane = true
  let clickCount = 0
  let resizeCount = 0
  const menu = {
    children: [] as any[],
    getAttribute: () => role,
    querySelector: () => rootPane ? {} : null,
    prepend(target: any) { target.parentElement = menu; menu.children.unshift(target) },
  }
  const trigger = {
    getAttribute: (name: string) => attributes.get(name) ?? null,
    click() { clickCount++; attributes.set('aria-expanded', 'false') },
  }
  const document = {
    body: {},
    defaultView: {
      MutationObserver: class {
        readonly callback: (records: unknown[]) => void
        constructor(callback: (records: unknown[]) => void) { this.callback = callback }
        observe() { observers.add(this.callback) }
        disconnect() { observers.delete(this.callback) }
      },
      Event,
      dispatchEvent() { resizeCount++ },
    },
    getElementById: (id: string) => id === 'native-model-menu' ? menu : null,
    createElement() {
      const listeners = new Map<string, (event: any) => void>()
      return {
        nodeType: 1, dataset: {}, parentElement: null as any, listeners,
        addEventListener(name: string, listener: (event: any) => void) { listeners.set(name, listener) },
        remove() {
          const index = menu.children.indexOf(this)
          if (index >= 0) menu.children.splice(index, 1)
          this.parentElement = null
        },
      }
    },
  }
  const anchor = { ownerDocument: document, closest: () => ({ querySelector: () => trigger }) } as unknown as HTMLElement
  return {
    anchor, attributes, menu, observers,
    async mutate() {
      for (const scan of observers) scan([])
      await Promise.resolve()
    },
    setPane(nextRole: string, isRoot: boolean) { role = nextRole; rootPane = isRoot },
    get clickCount() { return clickCount },
    get resizeCount() { return resizeCount },
  }
}

test('翻译行容器只进入当前会话的原生模型主菜单，关闭、进入子菜单和卸载时释放', async () => {
  const current = createNativeMenuProbe()
  const other = createNativeMenuProbe()
  const targets: Array<HTMLElement | null> = []
  const dispose = watchNativeModelMenu(current.anchor, (target) => targets.push(target))
  try {
    assert.equal(current.menu.children.length, 1)
    assert.equal(other.menu.children.length, 0)
    await current.mutate()
    assert.equal(targets.length, 1, '重复 DOM 通知不能重复插入翻译行')
    current.setPane('group', false)
    await current.mutate()
    assert.equal(current.menu.children.length, 0, '模型搜索列表保持原样')
    current.setPane('menu', false)
    await current.mutate()
    assert.equal(current.menu.children.length, 0, '思考等级列表保持原样')
    current.setPane('menu', true)
    await current.mutate()
    assert.equal(current.menu.children.length, 1)
    current.menu.children[0].listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
    assert.equal(current.clickCount, 1, '翻译开关获得焦点后 Esc 仍关闭原生菜单')
    await current.mutate()
    assert.equal(current.menu.children.length, 0)
    current.attributes.set('aria-expanded', 'true')
    current.attributes.set('aria-controls', 'other-menu')
    await current.mutate()
    assert.equal(current.menu.children.length, 0, '不按全局菜单或文案猜测会话归属')
    current.attributes.set('aria-controls', 'native-model-menu')
    await current.mutate()
    assert.equal(current.menu.children.length, 1)
  } finally { dispose() }
  assert.equal(current.menu.children.length, 0)
  assert.equal(current.observers.size, 0)
  assert.equal(current.resizeCount, 1)
})

test('原生翻译目标禁用时仍读取模型目录，但不向菜单插入空容器', async () => {
  const current = createNativeMenuProbe()
  let modelReads = 0
  const dispose = watchNativeModelMenu(current.anchor, () => undefined, () => {
    modelReads++
    return []
  }, false)
  try {
    assert.equal(modelReads, 1)
    assert.equal(current.menu.children.length, 0)
    await current.mutate()
    assert.equal(modelReads, 2, 'Magpie tagging keeps observing even without translation UI')
    assert.equal(current.menu.children.length, 0)
  } finally { dispose() }
})

test('原生菜单中的共享翻译开关跟随设置更新、写回会话覆盖值，停用模块后立即移除', async () => {
  let enabled = true
  setNativeTranslationDefaultReader(() => enabled)
  const probe = createProbe('dsh', { readDefault: readNativeTranslationDefault, translationEnabled: undefined })
  const dom = createNativeMenuProbe()
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer((props: Record<string, unknown>) => {
    const root = slot.component(props)
    if (root?.props.hidden) (root as any).ref.current = dom.anchor
    return root
  }, slot.props, { checkHookOrder: true })
  const toggleRow = () => (renderer.render()!.props.children as any)[0].children as ReactElement<any>
  try {
    renderer.render()
    await flush()
    assert.equal(dom.menu.children.length, 1)
    assert.equal(toggleRow().props.checked, true)
    assert.match(renderToStaticMarkup(toggleRow()), /role="switch"[^>]*aria-checked="true"/u)
    enabled = false
    notifyNativeTranslationDefaultChanged()
    assert.equal(toggleRow().props.checked, false)
    toggleRow().props.onChange(true)
    await flush()
    assert.equal(toggleRow().props.checked, true, '会话显式开启覆盖默认关闭')
    assert.ok(probe.calls.some((call) => call.endpoint === 'cli/session/set' && call.payload.adapterId === 'dsh' && call.payload.translationEnabled === true))
    setNativeTranslationDefaultReader(undefined)
    assert.deepEqual(renderer.render()!.props.children, [null, null])
    assert.equal(dom.menu.children.length, 0)
  } finally { renderer.dispose(); probe.dispose(); setNativeTranslationDefaultReader(undefined) }
})

test('同一个模型槽位进入已缓存的新 DSH 会话时，采用该会话开关值', async () => {
  const previous = createProbe('dsh', { readDefault: () => false, translationEnabled: false })
  const next = createProbe('dsh', { readDefault: () => false, translationEnabled: true })
  const nextSlot = next.registered.get('codingns4dsh-model')!
  const preload = createHookRenderer(nextSlot.component, nextSlot.props)
  try {
    // Agent 槽位可能先读到新会话；此后模型槽位的 session/get 命中已发布的缓存。
    preload.render()
    await flush()
    preload.render()
  } finally { preload.dispose() }
  const dom = createNativeMenuProbe()
  const slot = previous.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer((props: Record<string, unknown>) => {
    const root = slot.component(props)
    if (root?.props.hidden) (root as any).ref.current = dom.anchor
    return root
  }, slot.props, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    assert.equal((renderer.render()!.props.children as any)[0].children.props.checked, false)
    renderer.render(nextSlot.props)
    await flush()
    assert.equal((renderer.render()!.props.children as any)[0].children.props.checked, true, '不能沿用上一会话的关闭状态')
  } finally { renderer.dispose(); previous.dispose(); next.dispose() }
})

const searchModelGroups: readonly CodingNsCliModelGroup[] = [
  {
    id: 'alpha', name: 'Alpha provider', models: [
      { id: 'alpha-one', name: 'Alpha One', efforts: ['high'] },
      { id: 'alpha-two', name: 'Alpha Two', efforts: ['high'] },
      { id: 'beta-one', name: 'Beta One', efforts: ['high'] },
    ],
  },
  {
    id: 'beta', name: 'Beta provider', models: [
      { id: 'gamma-one', name: 'Gamma One', efforts: ['high'] },
      { id: 'delta-one', name: 'Delta One', efforts: ['high'] },
      { id: 'epsilon-one', name: 'Epsilon One', efforts: ['high'] },
    ],
  },
]

/** 打开外部 Agent 的模型列表子面板，返回当前渲染树。 */
async function openModelPane(renderer: ReturnType<typeof createHookRenderer>): Promise<ReactNode> {
  renderer.render()
  await flush()
  renderer.render()
  await flush()
  elementWhere(renderer.render(), (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
  elementWhere(renderer.render(), (element) => element.key === 'model')!.props.onClick()
  return renderer.render()
}

function modelOptions(node: ReactNode): Array<ReactElement<any>> {
  const found: Array<ReactElement<any>> = []
  const visit = (child: ReactNode): void => {
    if (Array.isArray(child)) { child.forEach(visit); return }
    if (child === null || typeof child !== 'object' || !('props' in child)) return
    const element = child as ReactElement<any>
    if (element.props.role === 'menuitemradio' && typeof element.key === 'string' && element.key.includes(':')) found.push(element)
    visit(element.props.children)
  }
  visit(node)
  return found
}

test('Codex speed menu selects Ultrafast, preserves it on effort changes, and clears it on incompatible models', async () => {
  const fast = { id: 'priority', name: 'Fast' }
  const groups = [{ id: 'codex', name: 'Codex', models: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['high', 'low'], serviceTiers: [fast, { id: 'ultrafast', name: 'Ultrafast' }] },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: ['high', 'low'], serviceTiers: [fast] },
  ] }]
  for (const officialSubscription of [true, false]) {
    const probe = createProbe('codex', { modelGroups: groups, modelId: 'gpt-6.2-sol', officialSubscription })
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
    const find = (key: string) => elementWhere(renderer.render(), (element) => element.key === key)
    const selection = () => probe.calls.filter((call) => call.endpoint === 'cli/session/set').at(-1)?.payload
    const openMenu = () => elementWhere(renderer.render(), (element) => element.props['aria-haspopup'] === 'menu')!.props.onClick()
    const openSpeed = () => {
      const row = find('service-tier')!
      assert.equal(row.props.role, 'menuitem')
      row.props.onClick()
    }
    try {
      renderer.render()
      await flush()
      renderer.render()
      await flush()
      openMenu()
      if (!officialSubscription) {
        assert.ok(!find('service-tier'))
        continue
      }

      openSpeed()
      assert.equal(find('default')?.props['aria-checked'], true)
      for (const [id, label] of [['default', '标准'], ['priority', '快速'], ['ultrafast', '超快']]) {
        const option = find(id)!
        assert.equal(option.props.role, 'menuitemradio')
        assert.ok(renderToStaticMarkup(option).includes(label))
      }
      find('ultrafast')!.props.onClick()
      await flush()
      assert.equal(selection().serviceTierId, 'ultrafast')

      openMenu()
      assert.match(renderToStaticMarkup(find('service-tier')!), /超快/u)
      find('effort')!.props.onClick()
      find('low')!.props.onClick()
      await flush()
      assert.equal(selection().effortId, 'low')
      assert.equal(selection().serviceTierId, 'ultrafast')

      openMenu()
      find('model')!.props.onClick()
      find('codex:gpt-6.2-astra')!.props.onClick()
      await flush()
      assert.equal(selection().modelId, 'gpt-6.2-astra')
      assert.equal(selection().serviceTierId, 'default')
      openMenu()
      openSpeed()
      assert.equal(find('default')?.props['aria-checked'], true)
      assert.ok(!find('ultrafast'))
      find('priority')!.props.onClick()
      await flush()
      assert.equal(selection().serviceTierId, 'priority')
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('external Agent 模型列表只为 Host 确认的 Magpie 模型显示来源标签', async () => {
  const groups: readonly CodingNsCliModelGroup[] = [{
    id: 'codex', name: 'Codex', models: [
      { id: 'auto/gpt-6.1-sol', name: 'GPT-6.1 Sol-Auto', efforts: ['low', 'high'], source: 'magpie' },
      { id: 'codex/gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'high'] },
      { id: 'tlp/gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'high'], source: 'magpie', magpieProviderId: 'tlp' },
      { id: 'hl/gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'high'], source: 'magpie', magpieProviderId: 'hl' },
    ],
  }]
  const probe = createProbe('codex', { modelGroups: groups, modelId: 'auto/gpt-6.1-sol' })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    const tree = await openModelPane(renderer)
    const magpieRow = modelOptions(tree).find((element) => element.key === 'codex:auto/gpt-6.1-sol')
    const ordinaryRow = modelOptions(tree).find((element) => element.key === 'codex:codex/gpt-6.1-sol')
    assert.ok(magpieRow)
    assert.ok(ordinaryRow)
    const magpieMarkup = renderToStaticMarkup(magpieRow)
    assert.match(magpieMarkup, /data-codingns-magpie-model-tag/u)
    assert.match(magpieMarkup, /<img[^>]+src="\/api\/codingns\/provider-icons\/magpie\.png/u, 'the external logo comes from the Host icon route, not a remote URL')
    assert.match(magpieMarkup, /margin-inline-start:auto/u, 'the external logo occupies the trailing column')
    assert.ok(magpieMarkup.indexOf('aria-hidden="true">✓') < magpieMarkup.indexOf('data-codingns-magpie-model-tag'), 'the external checkmark stays before the logo')
    assert.doesNotMatch(renderToStaticMarkup(ordinaryRow), /data-codingns-magpie-model-tag/u)
    const providerRow = modelOptions(tree).find((element) => element.key === 'codex:tlp/gpt-6.1-sol')!
    assert.match(renderToStaticMarkup(providerRow), />tlp<\/span><img/u)
    const otherProviderRow = modelOptions(tree).find((element) => element.key === 'codex:hl/gpt-6.1-sol')!
    assert.match(renderToStaticMarkup(otherProviderRow), />hl<\/span><img/u, 'equal model names retain distinct provider tags')
    providerRow.props.onClick()
    await flush()
    const update = probe.calls.filter((call) => call.endpoint === 'cli/session/set').at(-1)!
    assert.equal(update.payload.modelId, 'tlp/gpt-6.1-sol', 'provider display does not change model selection')
    assert.equal(update.payload.magpieProviderId, undefined, 'provider display is not persisted in session state')
  } finally { renderer.dispose(); probe.dispose() }
})

function searchBox(node: ReactNode): ReactElement<any> | undefined {
  return elementWhere(node, (element) => element.props.role === 'searchbox')
}

test('外部 Agent 模型超过 4 个时提供与内置模型选择器一致的搜索、清空与空结果状态', async () => {
  const probe = createProbe('codex', { modelGroups: searchModelGroups, modelId: 'alpha-one' })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    let tree = await openModelPane(renderer)
    assert.equal(elementWhere(tree, (element) => element.key === 'back'), undefined, '搜索组件上方不能有返回按钮')
    const menu = elementWhere(tree, (element) => element.props.role === 'menu')!
    const menuChildren = Array.isArray(menu.props.children) ? menu.props.children : [menu.props.children]
    assert.equal(menuChildren[0]?.key, 'model-search', '搜索行必须是模型子面板的第一项')
    const search = searchBox(tree)!
    assert.ok(search, '超过 4 个模型必须出现搜索框')
    assert.equal(search.props.placeholder, t('cli.modelSearch'))
    assert.equal(search.props['aria-label'], t('cli.modelSearch'))
    assert.equal(search.props.value, '')
    assert.match(search.props.className, /codingns4dsh-model-search/u)
    assert.equal(elementWhere(tree, (element) => element.key === 'clear'), undefined, '空查询不显示清除按钮')
    assert.equal(modelOptions(tree).length, 6)
    assert.equal(elementWhere(tree, (element) => element.props.role === 'group' && element.props['aria-label'] === 'Alpha provider') !== undefined, true)
    assert.equal(elementWhere(tree, (element) => element.props.role === 'group' && element.props['aria-label'] === 'Beta provider') !== undefined, true)

    search.props.onChange({ currentTarget: { value: 'beta' } })
    tree = renderer.render()
    assert.equal(modelOptions(tree).length, 1, '查询只保留匹配模型')
    assert.ok(elementWhere(tree, (element) => element.key === 'alpha:beta-one'))
    assert.equal(elementWhere(tree, (element) => element.props.role === 'group' && element.props['aria-label'] === 'Beta provider'), undefined, '空分组必须隐藏')
    assert.match(searchBox(tree)!.props.className, /codingns4dsh-model-search-with-query/u)

    elementWhere(tree, (element) => element.key === 'clear')!.props.onClick()
    tree = renderer.render()
    assert.equal(searchBox(tree)!.props.value, '')
    assert.equal(modelOptions(tree).length, 6, '清空查询恢复完整目录')
    assert.equal(elementWhere(tree, (element) => element.key === 'clear'), undefined)

    searchBox(tree)!.props.onChange({ currentTarget: { value: 'zzz' } })
    tree = renderer.render()
    await flush()
    tree = renderer.render()
    assert.equal(modelOptions(tree).length, 0)
    assert.ok(elementWhere(tree, (element) => element.props.role === 'status' && element.props.children === t('cli.modelSearchEmpty')),
      '无匹配时显示与内置选择器相同的空结果文案')
  } finally { renderer.dispose(); probe.dispose() }
})

test('模型搜索按内置选择器的名称排名过滤，Enter 选中当前高亮模型', async () => {
  const probe = createProbe('codex', { modelGroups: searchModelGroups, modelId: 'alpha-one' })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    let tree = await openModelPane(renderer)
    const search = searchBox(tree)!
    // 子序列匹配：'gmo' 命中 Gamma One，前缀命中优先于目录顺序。
    search.props.onChange({ currentTarget: { value: 'gmo' } })
    tree = renderer.render()
    assert.deepEqual(modelOptions(tree).map((element) => element.key), ['beta:gamma-one'])
    assert.equal(elementWhere(tree, (element) => element.props['data-highlighted'] === 'true')?.key, 'beta:gamma-one')

    searchBox(tree)!.props.onKeyDown({ key: 'Enter', preventDefault() {} })
    await flush()
    assert.ok(probe.calls.some((call) => call.endpoint === 'cli/session/set' && call.payload.modelId === 'gamma-one'),
      'Enter 应提交当前高亮的搜索命中项')
  } finally { renderer.dispose(); probe.dispose() }
})

test('模型不超过 4 个时不显示搜索框，达到 5 个才显示', async () => {
  for (const [count, expected] of [[4, false], [5, true]] as const) {
    const groups: readonly CodingNsCliModelGroup[] = [{
      id: 'codex', name: 'codex',
      models: Array.from({ length: count }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}`, efforts: ['high'] })),
    }]
    const probe = createProbe('codex', { modelGroups: groups, modelId: 'model-0' })
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
    try {
      const tree = await openModelPane(renderer)
      assert.equal(searchBox(tree) !== undefined, expected, `${count} 个模型`)
    } finally { renderer.dispose(); probe.dispose() }
  }
})

test('搜索组件注入的样式复用内置模型选择器的结构与主题令牌', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let css = ''
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: (style: { textContent: string }) => { css = style.textContent } },
  } })
  try {
    const dispose = registerCliConversationSlots({ inject: () => () => undefined } as never, {} as never, { bind: () => (key: string) => key } as never)
    dispose()
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', original)
  }
  assert.match(css, /\.codingns4dsh-model-search-row\{[^}]*position:relative/u)
  assert.match(css, /\.codingns4dsh-model-search-row \.codingns4dsh-model-search\{[^}]*border-radius:var\(--dsw-radius-md/u)
  assert.match(css, /\.codingns4dsh-model-search-clear\{[^}]*width:24px;height:24px/u)
  assert.match(css, /\.codingns4dsh-model-groups\{[^}]*width:100%;max-width:100%;min-width:0[^}]*overflow-x:hidden;overflow-y:auto/u)
  assert.match(css, /\.codingns4dsh-model-option\{[^}]*box-sizing:border-box;min-width:0;max-width:100%;overflow:hidden/u)
  assert.match(css, /\.codingns4dsh-model-search-row \.codingns4dsh-model-search input\{[^}]*font-size:/u)
  assert.match(css, /::placeholder\{color:var\(--dsw-alias-label-caption/u)
})

test('模型与思考档位子面板不提供返回按钮，Escape 先回根菜单再关闭弹层', async () => {
  const listeners = new Map<string, Set<(event: any) => void>>()
  const document = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => undefined },
    addEventListener(type: string, listener: (event: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(listener)
    },
    removeEventListener(type: string, listener: (event: any) => void) {
      listeners.get(type)?.delete(listener)
    },
    dispatch(type: string, event: any) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
    },
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  const probe = createProbe('codex', { modelGroups: searchModelGroups, modelId: 'alpha-one' })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
  try {
    let tree = await openModelPane(renderer)
    assert.equal(elementWhere(tree, (element) => element.key === 'back'), undefined)
    const escape = () => document.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} })

    escape()
    tree = renderer.render()
    assert.ok(elementWhere(tree, (element) => element.key === 'model' && element.props.role === 'menuitem'), 'Escape 应从模型列表回到根菜单')
    assert.equal(searchBox(tree), undefined)

    // 思考档位子面板同样没有返回按钮。
    elementWhere(tree, (element) => element.key === 'effort')!.props.onClick()
    tree = renderer.render()
    assert.equal(elementWhere(tree, (element) => element.key === 'back'), undefined, '思考档位子面板不能有返回按钮')

    escape()
    tree = renderer.render()
    assert.ok(elementWhere(tree, (element) => element.key === 'model' && element.props.role === 'menuitem'))
    escape()
    tree = renderer.render()
    assert.equal(elementWhere(tree, (element) => element.props.role === 'menu'), undefined, '根菜单再按 Escape 关闭弹层')
  } finally {
    renderer.dispose(); probe.dispose()
    if (original === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', original)
  }
})

test('外部 Agent 模型菜单在 Team 投影可用且 Agent 支持 Team 时显示启用开关，并写入 Host', async () => {
  const probe = createProbe('codex', { teamMember: true })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, { ...slot.props, useProjection: (key: string) => key === 'agentTeam' ? { enabled: false, tasks: [] } : undefined }, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    renderer.render()
    await flush()
    elementWhere(renderer.render(), (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
    const row = elementWhere(renderer.render(), (element) => element.key === 'team-mode')
    assert.ok(row, 'team row is shown')
    const toggle = elementWhere(row, (element) => element.props.label === t('cli.teamModeToggle'))!
    assert.equal(toggle.props.checked, false)
    toggle.props.onChange(true)
    await flush()
    assert.deepEqual(probe.calls.filter((call) => call.endpoint === 'cli/team/mode').map((call) => call.payload), [{ sessionId: probe.sessionId, enabled: true }])
  } finally { renderer.dispose(); probe.dispose() }
})

test('Team 开关只反映 DSH 投影，不做乐观更新；写入失败时给出提示', async () => {
  const probe = createProbe('claude-code', { teamMember: true, failTeamMode: true })
  const slot = probe.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, { ...slot.props, useProjection: () => ({ enabled: false, tasks: [] }) }, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    renderer.render()
    await flush()
    elementWhere(renderer.render(), (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
    elementWhere(renderer.render(), (element) => element.props.label === t('cli.teamModeToggle'))!.props.onChange(true)
    await flush()
    const row = elementWhere(renderer.render(), (element) => element.key === 'team-mode')!
    assert.equal(elementWhere(row, (element) => element.props.label === t('cli.teamModeToggle'))!.props.checked, false)
    const alert = elementWhere(row, (element) => element.props.role === 'alert')
    assert.ok(alert)
    assert.match(String(alert.props.children), /flush failed/u)
  } finally { renderer.dispose(); probe.dispose() }
})

test('没有 Team 投影、或 Agent 不支持 Team、或原生 DSH 会话时不显示插件的 Team 开关', async () => {
  const cases: Array<[string, { teamMember?: boolean }, (key: string) => unknown]> = [
    ['codex', { teamMember: true }, () => undefined],
    ['codex', { teamMember: false }, () => ({ enabled: true, tasks: [] })],
    ['codex', {}, () => ({ enabled: true, tasks: [] })],
  ]
  for (const [adapterId, options, useProjection] of cases) {
    const probe = createProbe(adapterId, options)
    const slot = probe.registered.get('codingns4dsh-model')!
    const renderer = createHookRenderer(slot.component, { ...slot.props, useProjection }, { checkHookOrder: true })
    try {
      renderer.render()
      await flush()
      renderer.render()
      await flush()
      elementWhere(renderer.render(), (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
      assert.equal(elementWhere(renderer.render(), (element) => element.key === 'team-mode'), undefined, JSON.stringify(options))
    } finally { renderer.dispose(); probe.dispose() }
  }
  const native = createProbe('dsh', { teamMember: true })
  const slot = native.registered.get('codingns4dsh-model')!
  const renderer = createHookRenderer(slot.component, { ...slot.props, useProjection: () => ({ enabled: true, tasks: [] }) }, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    assert.equal(elementWhere(renderer.render(), (element) => element.key === 'team-mode'), undefined)
  } finally { renderer.dispose(); native.dispose() }
})

test('已使用过的外部 Agent 会话停用 Team 前先确认，取消不写入，确认后才写入 Host', async () => {
  const probe = createProbe('codex', { teamMember: true })
  const slot = probe.registered.get('codingns4dsh-model')!
  const used = { ...slot.props, useSession: (select: (value: any) => unknown) => select({ sessionId: probe.sessionId, blank: false, promptAttempted: true }), useProjection: () => ({ enabled: true, tasks: [] }) }
  const renderer = createHookRenderer(slot.component, used, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    renderer.render()
    await flush()
    elementWhere(renderer.render(), (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
    const teamCalls = () => probe.calls.filter((call) => call.endpoint === 'cli/team/mode')
    elementWhere(renderer.render(), (element) => element.props.label === t('cli.teamModeToggle'))!.props.onChange(false)
    await flush()
    const dialog = () => elementWhere(renderer.render(), (element) => element.props.title === t('cli.teamModeDisableTitle'))
    assert.ok(dialog(), 'confirmation is shown')
    assert.equal(teamCalls().length, 0, 'nothing is written before confirming')
    dialog()!.props.onClose()
    await flush()
    assert.equal(dialog(), undefined, 'cancel closes the dialog')
    assert.equal(teamCalls().length, 0)
    elementWhere(renderer.render(), (element) => element.props.label === t('cli.teamModeToggle'))!.props.onChange(false)
    await flush()
    const confirm = elementWhere(dialog()!.props.footer, (element) => element.props.variant === 'primary')!
    confirm.props.onClick()
    await flush()
    assert.deepEqual(teamCalls().map((call) => call.payload), [{ sessionId: probe.sessionId, enabled: false }])
    assert.equal(dialog(), undefined)
  } finally { renderer.dispose(); probe.dispose() }
})

test('空白外部 Agent 会话停用 Team 不需要确认，开启也不需要确认', async () => {
  const probe = createProbe('codex', { teamMember: true })
  const slot = probe.registered.get('codingns4dsh-model')!
  const blank = { ...slot.props, useSession: (select: (value: any) => unknown) => select({ sessionId: probe.sessionId, blank: true }), useProjection: () => ({ enabled: true, tasks: [] }) }
  const renderer = createHookRenderer(slot.component, blank, { checkHookOrder: true })
  try {
    renderer.render()
    await flush()
    renderer.render()
    await flush()
    elementWhere(renderer.render(), (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
    elementWhere(renderer.render(), (element) => element.props.label === t('cli.teamModeToggle'))!.props.onChange(false)
    await flush()
    assert.equal(elementWhere(renderer.render(), (element) => element.props.title === t('cli.teamModeDisableTitle')), undefined)
    assert.deepEqual(probe.calls.filter((call) => call.endpoint === 'cli/team/mode').map((call) => call.payload), [{ sessionId: probe.sessionId, enabled: false }])
  } finally { renderer.dispose(); probe.dispose() }
})

test('手机浏览器打开模型搜索与清除搜索时不自动聚焦输入框，桌面浏览器保留自动聚焦', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const setMockWindow = (value: unknown): void => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value })
  }
  try {
    for (const [label, win, expectedFocuses] of [
      ['手机触摸端', { innerWidth: 390, navigator: { userAgent: 'Android', maxTouchPoints: 5 } }, 0],
      ['桌面端', { innerWidth: 1366, navigator: { userAgent: 'Windows NT', maxTouchPoints: 0 } }, 2],
    ] as const) {
      setMockWindow(win)
      const probe = createProbe('codex', { modelGroups: searchModelGroups, modelId: 'alpha-one' })
      const slot = probe.registered.get('codingns4dsh-model')!
      const renderer = createHookRenderer(slot.component, slot.props, { checkHookOrder: true })
      try {
        let tree = await openModelPane(renderer)
        const search = searchBox(tree)!
        let focusCount = 0
        const refObject = (search as any).ref as { current: { focus(): void } | null }
        refObject.current = { focus() { focusCount += 1 } }
        // 模拟关闭后再重新打开模型列表（触发 open/pane/showModelSearch effect）。
        elementWhere(tree, (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
        tree = renderer.render()
        elementWhere(tree, (element) => element.type === 'button' && element.props['aria-haspopup'] === 'menu')!.props.onClick()
        tree = renderer.render()
        elementWhere(tree, (element) => element.key === 'model')!.props.onClick()
        tree = renderer.render()
        assert.equal(focusCount, expectedFocuses === 0 ? 0 : 1, `${label}打开模型列表时的搜索框聚焦次数`)

        searchBox(tree)!.props.onChange({ currentTarget: { value: 'beta' } })
        tree = renderer.render()
        elementWhere(tree, (element) => element.key === 'clear')!.props.onClick()
        assert.equal(focusCount, expectedFocuses, `${label}点击清除搜索后的搜索框聚焦次数`)
      } finally { renderer.dispose(); probe.dispose() }
    }
  } finally {
    if (originalWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', originalWindow)
  }
})

test('externalAdapterFromModelSelection 只识别当前生效的虚拟 Provider，不被陈旧 lastUsed 误导', () => {
  assert.equal(externalAdapterFromModelSelection({ provider: 'codingns-cli-antigravity', model: 'gemini-4-neon' }), 'antigravity')
  assert.equal(externalAdapterFromModelSelection({ pending: { provider: 'codingns-cli-codex' }, lastUsed: { provider: 'deepseek' } }), 'codex')
  assert.equal(externalAdapterFromModelSelection({ next: { provider: 'deepseek' }, lastUsed: { provider: 'codingns-cli-antigravity' } }), undefined)
  assert.equal(externalAdapterFromModelSelection({ lastUsed: { provider: 'codingns-cli-claude-code' } }), 'claude-code')
  assert.equal(externalAdapterFromModelSelection('codingns-cli-grok'), 'grok')
  assert.equal(externalAdapterFromModelSelection({ provider: 'deepseek' }), undefined)
})

test('会话初始 session/get 误落到 dsh 后，收到 adapter-map、config 缓存刷新或 modelSelection 信号都会恢复为外部 Agent 并加载模型列表', async (t) => {
  t.after(() => clearSessionAdapters())

  const mountSlots = (options: {
    readonly initialHostSelection: { adapterId: string; modelId?: string; effortId?: string }
    readonly modelSelection?: unknown
    readonly catalogOverride?: readonly Record<string, unknown>[]
  }) => {
    let hostSelection = options.initialHostSelection
    let currentModelSelection = options.modelSelection
    const calls: Array<{ endpoint: string; payload: any }> = []
    const registered = new Map<string, { component: (props: any) => ReactElement | null; props: Record<string, unknown> }>()
    const sessionId = `reconcile-slot-${nextSessionId++}`
    const rpc = {
      async call(_channel: string, endpoint: string, payload: any) {
        calls.push({ endpoint, payload })
        if (endpoint === 'cli/session/get') return { ok: true as const, value: hostSelection }
        if (endpoint === 'cli/session/set') {
          hostSelection = { ...hostSelection, ...payload }
          return { ok: true as const, value: hostSelection }
        }
        if (endpoint === 'cli/catalog') {
          return {
            ok: true as const,
            value: options.catalogOverride ?? [
              { id: 'antigravity', name: 'Antigravity', installed: true, enabled: true, version: '1.0.0', command: 'agy' },
            ],
          }
        }
        if (endpoint === 'cli/models') {
          return {
            ok: true as const,
            value: {
              groups: [{ id: 'antigravity', name: 'Antigravity', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] }] }],
              currentModel: 'gemini-4-neon',
              currentEffort: 'high',
            },
          }
        }
        throw new Error(`Unexpected RPC: ${endpoint}`)
      },
    }
    const slots = {
      inject(_name: string, callback: () => () => void) { return callback() },
      register(entry: any, component: (props: any) => ReactElement | null) {
        registered.set(entry.id, { component, props: entry.inject(sessionId) })
        return () => { registered.delete(entry.id) }
      },
    }
    const dispose = registerCliConversationSlots(slots as never, rpc, locale, () => false, {} as never)
    const useSession = <Selected,>(select: (value: any) => Selected): Selected => select({
      sessionId,
      blank: false,
      running: true,
      modelSelection: currentModelSelection,
    })
    const agentSlot = registered.get('codingns4dsh-agent')!
    const modelSlot = registered.get('codingns4dsh-model')!
    const agentView = createHookRenderer(agentSlot.component, { ...agentSlot.props, useSession }, { checkHookOrder: true })
    const modelView = createHookRenderer(modelSlot.component, { ...modelSlot.props, useSession }, { checkHookOrder: true })
    return {
      sessionId,
      rpc,
      calls,
      setHostSelection(next: { adapterId: string; modelId?: string; effortId?: string }) { hostSelection = next },
      setModelSelection(next: unknown) { currentModelSelection = next },
      renderBoth() { return { agent: agentView.render(), model: modelView.render() } },
      dispose() { agentView.dispose(); modelView.dispose(); dispose() },
    }
  }

  // 1) adapter-map 后到：初始 session/get 返回 dsh，随后 Host 完成绑定且 adapter-map 通知到达。
  {
    const ctx = mountSlots({ initialHostSelection: { adapterId: 'dsh' } })
    try {
      ctx.renderBoth()
      await flush()
      let { agent, model } = ctx.renderBoth()
      assert.equal(agent.props['data-codingns-agent'], 'dsh')
      assert.equal(model.props.hidden, true)

      ctx.setHostSelection({ adapterId: 'antigravity', modelId: 'gemini-4-neon', effortId: 'high' })
      replaceSessionAdapters([{ sessionId: ctx.sessionId, adapterId: 'antigravity' }])
      ctx.renderBoth()
      await flush()
      await flush()
      ;({ agent, model } = ctx.renderBoth())
      assert.equal(agent.props['data-codingns-agent'], 'antigravity')
      assert.equal(model.props.className, 'codingns4dsh-model-root')
      assert.ok(ctx.calls.some((call) => call.endpoint === 'cli/models' && call.payload.adapterId === 'antigravity'))
    } finally { ctx.dispose() }
  }

  // 2) 其他组件（如 subscription-slot）强制刷新 session/get 后，选择器无需重发 RPC 立即同步。
  {
    const ctx = mountSlots({ initialHostSelection: { adapterId: 'dsh' } })
    try {
      ctx.renderBoth()
      await flush()
      assert.equal(ctx.renderBoth().agent.props['data-codingns-agent'], 'dsh')

      ctx.setHostSelection({ adapterId: 'antigravity', modelId: 'gemini-4-neon', effortId: 'high' })
      await loadCliSessionConfig(ctx.rpc, ctx.sessionId, { force: true })
      await flush()
      const { agent, model } = ctx.renderBoth()
      assert.equal(agent.props['data-codingns-agent'], 'antigravity')
      assert.equal(model.props.className, 'codingns4dsh-model-root')
    } finally { ctx.dispose() }
  }

  // 3) DSH useSession 的 modelSelection 出现虚拟 Provider 时，强制重读 Host 绑定并切出模型选择器。
  {
    const ctx = mountSlots({ initialHostSelection: { adapterId: 'dsh' } })
    try {
      ctx.renderBoth()
      await flush()
      assert.equal(ctx.renderBoth().agent.props['data-codingns-agent'], 'dsh')

      ctx.setHostSelection({ adapterId: 'antigravity', modelId: 'gemini-4-neon', effortId: 'high' })
      ctx.setModelSelection({ pending: { provider: 'codingns-cli-antigravity', model: 'gemini-4-neon' } })
      ctx.renderBoth()
      await flush()
      await flush()
      const { agent, model } = ctx.renderBoth()
      assert.equal(agent.props['data-codingns-agent'], 'antigravity')
      assert.equal(model.props.className, 'codingns4dsh-model-root')
    } finally { ctx.dispose() }
  }

  // 4) cli/catalog 未返回或未包含该外部适配器时，AgentSlot 仍展示对应品牌而非 DeepSeek Harness。
  {
    const ctx = mountSlots({
      initialHostSelection: { adapterId: 'antigravity', modelId: 'gemini-4-neon', effortId: 'high' },
      catalogOverride: [],
    })
    try {
      ctx.renderBoth()
      await flush()
      const { agent } = ctx.renderBoth()
      assert.equal(agent.props['data-codingns-agent'], 'antigravity')
      const label = elementWhere(agent, (element) => element.props.className === 'codingns4dsh-agent-label')
      assert.equal(label?.props.children, 'Antigravity')
    } finally { ctx.dispose() }
  }
})

test('session/get 首次瞬态失败会自动重试恢复外部 Agent，且在临时提示阶段不会用默认模型覆盖 Host 绑定', async (t) => {
  t.after(() => clearSessionAdapters())
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const scheduled = new Map<number, () => void>()
  let timerId = 0
  globalThis.setTimeout = ((fn: (...args: any[]) => void) => {
    const id = ++timerId
    scheduled.set(id, () => fn())
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    scheduled.delete(id as unknown as number)
  }) as typeof clearTimeout
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  })

  const sessionId = `retry-slot-${nextSessionId++}`
  replaceSessionAdapters([{ sessionId, adapterId: 'antigravity' }])
  let getAttempts = 0
  const setCalls: any[] = []
  const registered = new Map<string, { component: (props: any) => ReactElement | null; props: Record<string, unknown> }>()
  const rpc = {
    async call(_channel: string, endpoint: string, payload: any) {
      if (endpoint === 'cli/session/get') {
        getAttempts += 1
        if (getAttempts === 1) throw new Error('temporary host restart')
        return { ok: true as const, value: { adapterId: 'antigravity', modelId: 'gemini-4-hydrogen', effortId: 'high' } }
      }
      if (endpoint === 'cli/session/set') {
        setCalls.push(payload)
        return { ok: true as const, value: payload }
      }
      if (endpoint === 'cli/catalog') {
        return { ok: true as const, value: [{ id: 'antigravity', name: 'Antigravity', installed: true, enabled: true, version: '1.0.0', command: 'agy' }] }
      }
      if (endpoint === 'cli/models') {
        return {
          ok: true as const,
          value: {
            groups: [{
              id: 'antigravity',
              name: 'Antigravity',
              models: [
                { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['high'] },
                { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['high'] },
              ],
            }],
            currentModel: 'gemini-4-neon',
            currentEffort: 'high',
          },
        }
      }
      throw new Error(`Unexpected RPC: ${endpoint}`)
    },
  }
  const slots = {
    inject(_name: string, callback: () => () => void) { return callback() },
    register(entry: any, component: (props: any) => ReactElement | null) {
      registered.set(entry.id, { component, props: entry.inject(sessionId) })
      return () => { registered.delete(entry.id) }
    },
  }
  const dispose = registerCliConversationSlots(slots as never, rpc, locale, () => false, {} as never)
  const agentSlot = registered.get('codingns4dsh-agent')!
  const modelSlot = registered.get('codingns4dsh-model')!
  const agentView = createHookRenderer(agentSlot.component, agentSlot.props, { checkHookOrder: true })
  const modelView = createHookRenderer(modelSlot.component, modelSlot.props, { checkHookOrder: true })
  try {
    agentView.render()
    modelView.render()
    await flush()
    await flush()
    assert.equal(getAttempts, 1)
    assert.equal(setCalls.length, 0, 'provisional adapter hint must not backfill firstModel onto Host before session/get confirms')
    assert.equal(scheduled.size, 1, 'failed session/get schedules a single shared retry timer')

    const [retry] = [...scheduled.values()]
    scheduled.clear()
    retry!()
    await flush()
    await flush()
    assert.equal(getAttempts, 2)
    assert.equal(setCalls.length, 0, 'confirmed modelId from Host is preserved without extra session/set')
    const modelTree = modelView.render()
    const nameEl = elementWhere(modelTree, (element) => typeof element.type === 'function' && element.type.name === 'ModelName')
    assert.equal(nameEl?.props.label, 'Gemini 4 Hydrogen')
  } finally {
    agentView.dispose()
    modelView.dispose()
    dispose()
    assert.equal(scheduled.size, 0, 'unmounting cleans up any pending retry timer')
  }
})
