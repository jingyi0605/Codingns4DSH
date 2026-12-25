import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply as applyDirectoryPickerPin,
  hasActiveBrowseSurfaceEntry,
  waitForFreeDirectoryPicker,
} from '../src/host/directory-picker-browse-pin.js'
import { FACTORY_POLL_INTERVAL_MS, installDirectoryPickerBrowseBridge } from '../src/client/directory-picker-browse-bridge.js'

type Holder = {
  capability: () => { kind: string }
  ctx: { fiber: { name: string; dispose: () => Promise<void> } }
}

const timing = { pollMs: 5, graceMs: 40, deadlineMs: 400 }

function makeContext(initial: Holder | undefined, loaderEntries: Array<{ options: { id: string }; fiber: unknown }> = []) {
  const state = { holder: initial, removed: [] as string[] }
  const ctx = {
    get: (name: string) => (name === 'directoryPicker' ? state.holder : undefined),
    loader: {
      entries: () => loaderEntries,
      store: Object.fromEntries(loaderEntries.map((entry) => [entry.options.id, {
        fiber: { dispose: async () => { state.holder = undefined } },
      }])),
      remove: (id: string) => { state.removed.push(id) },
    },
  }
  return { ctx: ctx as never, state }
}

function holder(kind: string, onDispose: () => void = () => {}): Holder {
  return {
    capability: () => ({ kind }),
    ctx: { fiber: { name: `${kind}-picker`, dispose: async () => { onDispose() } } },
  }
}

test('空闲的 directoryPicker 直接放行', async () => {
  const { ctx } = makeContext(undefined)
  assert.equal(await waitForFreeDirectoryPicker(ctx, timing), 'free')
})

test('已经是浏览后端时不重复挂载', async () => {
  const { ctx } = makeContext(holder('browse'))
  assert.equal(await waitForFreeDirectoryPicker(ctx, timing), 'already-browse')
})

test('原生选择器在宽限期内自行退出时不主动移除', async () => {
  const { ctx, state } = makeContext(holder('native'))
  setTimeout(() => { state.holder = undefined }, 10)
  assert.equal(await waitForFreeDirectoryPicker(ctx, timing), 'free')
  assert.deepEqual(state.removed, [])
})

test('原生选择器超过宽限期仍占用时经 Loader 移除后放行', async () => {
  const native = holder('native')
  const { ctx, state } = makeContext(native, [{ options: { id: 'leaked-native' }, fiber: native.ctx.fiber }])
  assert.equal(await waitForFreeDirectoryPicker(ctx, timing), 'free')
  assert.deepEqual(state.removed, ['leaked-native'])
})

test('找不到 Loader 条目时直接停掉占用者的 Fiber', async () => {
  const { ctx, state } = makeContext(undefined)
  const native = holder('native', () => { state.holder = undefined })
  state.holder = native
  assert.equal(await waitForFreeDirectoryPicker(ctx, timing), 'free')
  assert.equal(state.holder, undefined)
})

test('清不掉的占用者会在报错里写明占用者名称与类型', async () => {
  const stubborn = holder('native')
  const { ctx } = makeContext(stubborn)
  await assert.rejects(
    waitForFreeDirectoryPicker(ctx, { pollMs: 5, graceMs: 20, deadlineMs: 120 }),
    /native-picker.*native.*无法挂载目录浏览后端/u,
  )
})

test('无法判断类型的占用者不会被移除，超时后报错', async () => {
  let disposed = false
  const unknown = holder('mystery', () => { disposed = true })
  const { ctx } = makeContext(unknown)
  await assert.rejects(
    waitForFreeDirectoryPicker(ctx, { pollMs: 5, graceMs: 20, deadlineMs: 100 }),
    /mystery-picker.*mystery/u,
  )
  assert.equal(disposed, false)
})

function makeApplyContext(existingEntries: Array<{ options: { id: string; name?: string; disabled?: boolean }; fiber?: unknown }> = []) {
  const created: string[] = []
  const removed: string[] = []
  const disposed: string[] = []
  const indexListeners: Array<(table: Array<Record<string, unknown>>) => void> = []
  const store: Record<string, { fiber: { await: () => Promise<void>; dispose: () => Promise<void> } }> = {}
  const entries = [...existingEntries]
  let seq = 0
  let teardown: (() => Promise<void> | void) | undefined
  const ctx = {
    get: () => undefined,
    on: (name: string, listener: (table: Array<Record<string, unknown>>) => void) => {
      if (name === 'webserver/index-inject') indexListeners.push(listener)
      return () => undefined
    },
    effect: async (fn: () => Promise<() => Promise<void> | void>) => {
      teardown = await fn()
    },
    loader: {
      entries: () => entries,
      store,
      create: async ({ name }: { name: string }) => {
        const id = `entry-${++seq}`
        created.push(name)
        const fiber = {
          await: async () => undefined,
          dispose: async () => { disposed.push(name) },
        }
        store[id] = { fiber }
        entries.push({ options: { id, name }, fiber })
        return id
      },
      resolve: (id: string) => store[id] ?? {},
      remove: (id: string) => {
        removed.push(id)
        delete store[id]
      },
    },
  }
  return {
    ctx: ctx as never,
    created,
    removed,
    disposed,
    collectInjected() {
      const table: Array<Record<string, unknown>> = []
      for (const listener of indexListeners) listener(table)
      return table
    },
    async dispose() {
      await teardown?.()
    },
  }
}

test('DSH <=0.2.3-alpha.3 缺少常驻浏览面时，pin 同时挂载浏览后端与浏览面并广播全局标识', async () => {
  const fixture = makeApplyContext()
  assert.equal(hasActiveBrowseSurfaceEntry(fixture.ctx.loader), false)
  await applyDirectoryPickerPin(fixture.ctx)
  assert.deepEqual(fixture.created, [
    '@deepseek-ai/dsh-host-directory-picker-browse',
    '@deepseek-ai/dsh-client-ui-directory-picker-browse',
  ])
  assert.deepEqual(fixture.collectInjected(), [
    { kind: 'global', name: '__DSH_DIRECTORY_PICKER_BACKEND__', value: { kind: 'browse' } },
  ])
  await fixture.dispose()
  assert.deepEqual(fixture.disposed, [
    '@deepseek-ai/dsh-client-ui-directory-picker-browse',
    '@deepseek-ai/dsh-host-directory-picker-browse',
  ])
  assert.equal(fixture.removed.length, 2)
})

test('DSH >=0.2.3-alpha.4 已常驻 ui-directory-picker-browse 时，pin 仅挂载后端不重复挂载浏览面', async () => {
  const fixture = makeApplyContext([
    { options: { id: 'ui-directory-picker-browse', name: '@deepseek-ai/dsh-client-ui-directory-picker-browse' } },
  ])
  assert.equal(hasActiveBrowseSurfaceEntry(fixture.ctx.loader), true)
  await applyDirectoryPickerPin(fixture.ctx)
  assert.deepEqual(fixture.created, ['@deepseek-ai/dsh-host-directory-picker-browse'])
  await fixture.dispose()
  assert.deepEqual(fixture.disposed, ['@deepseek-ai/dsh-host-directory-picker-browse'])
})

function makeSlotsFixture() {
  const factories = new Map<string, (props: Record<string, unknown>) => unknown>()
  const factoryListeners = new Map<string, Set<() => void>>()
  const slotRegistrations = new Map<string, (props: Record<string, unknown>) => unknown>()
  const notify = (name: string) => {
    for (const listener of [...(factoryListeners.get(name) ?? [])]) listener()
  }
  const slots = {
    factory: (name: string) => factories.get(name),
    subscribeFactory: (name: string, listener: () => void) => {
      let set = factoryListeners.get(name)
      if (set === undefined) {
        set = new Set()
        factoryListeners.set(name, set)
      }
      set.add(listener)
      return () => { set.delete(listener) }
    },
    registerFactory: (options: { name: string; scope: 'root' }, component: (props: Record<string, unknown>) => unknown) => {
      if (factories.has(options.name)) throw new Error(`duplicate factory ${options.name}`)
      factories.set(options.name, component)
      notify(options.name)
      return () => {
        if (factories.get(options.name) === component) {
          factories.delete(options.name)
          notify(options.name)
        }
      }
    },
    inject: (_slotName: string, callback: () => () => void) => callback(),
    register: (options: { name: string }, component: (props: Record<string, unknown>) => unknown) => {
      slotRegistrations.set(options.name, component)
      return () => {
        if (slotRegistrations.get(options.name) === component) slotRegistrations.delete(options.name)
      }
    },
  }
  return { slots, factories, slotRegistrations, notify }
}

test('客户端桥接器在 DSH <=0.2.3-alpha.3（无 directory.browser.web Factory）上不介入', () => {
  const { slots, factories, slotRegistrations } = makeSlotsFixture()
  const stop = installDirectoryPickerBrowseBridge(slots)
  assert.equal(factories.has('directory.browser'), false)
  assert.equal(slotRegistrations.size, 0)
  stop()
})

test('客户端桥接器在 DSH >=0.2.3-alpha.4 检测到 directory.browser.web 后挂载统一 Factory 与四个插槽', () => {
  const { slots, factories, slotRegistrations } = makeSlotsFixture()
  const stop = installDirectoryPickerBrowseBridge(slots)
  assert.equal(factories.has('directory.browser'), false)

  // 模拟 ui-directory-picker-browse 晚于本插件激活并注册 directory.browser.web
  const removeWeb = slots.registerFactory({ name: 'directory.browser.web', scope: 'root' }, () => 'web-dialog')
  assert.equal(factories.has('directory.browser'), true)
  assert.deepEqual([...slotRegistrations.keys()].sort(), [
    'conversation.hero.workspace.directoryFlow',
    'sidebar.workspaces.directoryFlow',
    'workspace.dialogs.directoryFlow',
    'workspace.picker.directoryFlow',
  ])

  const forwarded: Array<{ name: string; props: Record<string, unknown> }> = []
  const outlet = slotRegistrations.get('sidebar.workspaces.directoryFlow')!
  const unified = factories.get('directory.browser')!
  const ownerProps = { open: true, busy: false, onPicked: () => undefined, onCancel: () => undefined, onError: () => undefined }
  outlet({
    ...ownerProps,
    renderFactorySlot: (name: string, props: Record<string, unknown>) => {
      forwarded.push({ name, props })
      return unified({
        ...props,
        renderFactorySlot: (innerName: string, innerProps: Record<string, unknown>) => {
          forwarded.push({ name: innerName, props: innerProps })
          return 'rendered'
        },
      })
    },
  })
  assert.deepEqual(forwarded.map((item) => item.name), ['directory.browser', 'directory.browser.web'])
  assert.equal(forwarded[1]?.props.open, true)

  // 卸载 web Factory 时桥接器同步撤销注册
  removeWeb()
  assert.equal(factories.has('directory.browser'), false)
  assert.equal(slotRegistrations.size, 0)
  stop()
})

test('已有 directory.browser Factory 时，客户端桥接器不重复抢占', () => {
  const { slots, factories, slotRegistrations } = makeSlotsFixture()
  slots.registerFactory({ name: 'directory.browser.web', scope: 'root' }, () => 'web')
  const existing = () => 'existing'
  slots.registerFactory({ name: 'directory.browser', scope: 'root' }, existing)
  const stop = installDirectoryPickerBrowseBridge(slots)
  assert.equal(factories.get('directory.browser'), existing)
  assert.equal(slotRegistrations.size, 0)
  stop()
})

/** 与真实 SlotRegistry 同形：只有 snapshot，没有 factory / subscribeFactory。 */
function makeRegistryShapedSlots() {
  const base = makeSlotsFixture()
  const { factory: _factory, subscribeFactory: _subscribe, ...rest } = base.slots
  const slots = {
    ...rest,
    snapshot: (root?: string) => {
      const prefix = 'factory:'
      if (root === undefined || !root.startsWith(prefix)) return []
      return base.factories.has(root.slice(prefix.length)) ? [{ type: 'factory', name: root.slice(prefix.length) }] : []
    },
  }
  return { ...base, slots }
}

test('真实 SlotRegistry 没有 factory()/subscribeFactory()：桥接器改用 snapshot 并轮询，挂上后侧栏添加工作区插槽被占用', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { slots, factories, slotRegistrations } = makeRegistryShapedSlots()
  assert.equal('factory' in slots, false)
  assert.equal('subscribeFactory' in slots, false)

  const stop = installDirectoryPickerBrowseBridge(slots)
  assert.equal(slotRegistrations.size, 0)

  // 官方浏览面晚于本插件注册
  slots.registerFactory({ name: 'directory.browser.web', scope: 'root' }, () => 'web')
  t.mock.timers.tick(FACTORY_POLL_INTERVAL_MS)
  assert.equal(factories.has('directory.browser'), true)
  assert.equal(slotRegistrations.has('sidebar.workspaces.directoryFlow'), true)
  stop()
  assert.equal(slotRegistrations.size, 0)
})

test('真实 SlotRegistry 形状下，官方浏览面已就绪时桥接器立即挂载', () => {
  const { slots, factories, slotRegistrations } = makeRegistryShapedSlots()
  slots.registerFactory({ name: 'directory.browser.web', scope: 'root' }, () => 'web')
  const stop = installDirectoryPickerBrowseBridge(slots)
  assert.equal(factories.has('directory.browser'), true)
  assert.equal(slotRegistrations.size, 4)
  stop()
})
