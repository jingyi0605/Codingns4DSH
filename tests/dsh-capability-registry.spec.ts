import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  DshCapabilityRegistry,
  DSH_CAPABILITY_MATRIX,
  createDshCapabilityRegistry,
  createCapabilityProfile,
  type DshCapabilityRoute,
} from '../data/build/dist/index.js'
import { SUPPORTED_DSH_COMPATIBILITY, SUPPORTED_DSH_VERSION } from '../data/build/dist/shared/index.js'
import { FeatureRegistry, FeatureRegistryError } from '../data/build/dist/features/index.js'
import { CODINGNS_BOOTSTRAP_DSH_VERSION, DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL, installDshPeerHostPrebootShim } from '../data/build/dist/bootstrap/index.js'

const minimumVersion = SUPPORTED_DSH_COMPATIBILITY.slice(2)

function route(overrides: Partial<DshCapabilityRoute<unknown>>): DshCapabilityRoute<unknown> {
  return {
    id: 'route',
    capability: 'settings.store',
    supportedDsh: '>=0.1.5-rc.3 <=0.1.7-rc.2',
    runtime: 'host',
    priority: 1,
    status: 'supported',
    introducedIn: '0.1.5-rc.3',
    detect: () => true,
    create: () => 'value',
    ...overrides,
  }
}

test('能力 Registry 按版本和优先级选择唯一路由，并冻结 Profile', () => {
  const registry = new DshCapabilityRegistry('0.1.7-rc.2', 'host')
  registry.register(route({ id: 'legacy', supportedDsh: '>=0.1.5-rc.3 <=0.1.6', priority: 1, create: () => 'legacy' }))
  registry.register(route({ id: 'modern', supportedDsh: '>=0.1.7-rc.2 <=0.1.7-rc.2', priority: 2, create: () => 'modern' }))
  const profile = registry.resolve({})
  assert.equal(profile.capabilities.get('settings.store')?.routeId, 'modern')
  assert.equal(profile.capabilities.get('settings.store')?.value, 'modern')
  assert.equal(Object.isFrozen(profile), true)
  assert.equal(registry.resolve({}), profile)
})

test('探测异常和无路由都有结构化诊断', () => {
  const registry = new DshCapabilityRegistry('0.1.6-alpha.2', 'host')
  registry.register(route({ id: 'broken', detect: () => { throw new Error('探测失败') } }))
  const profile = registry.resolve({})
  assert.equal(profile.capabilities.get('settings.store')?.status, 'unavailable')
  assert.ok(profile.diagnostics.some((item) => item.code === 'CAPABILITY_DETECT_FAILED'))
  assert.ok(profile.diagnostics.some((item) => item.code === 'CAPABILITY_UNAVAILABLE'))
})

test('FeatureRegistry 根据能力要求阻止、禁用或允许降级', async () => {
  const profile = createCapabilityProfile('0.1.6-alpha.2', 'host', new Map([
    ['settings.store', { capability: 'settings.store', dshVersion: '0.1.6-alpha.2', status: 'unavailable', reason: 'missing' }],
  ]), [{ code: 'CAPABILITY_UNAVAILABLE', capability: 'settings.store', dshVersion: '0.1.6-alpha.2', message: 'missing' }])
  const registry = new FeatureRegistry({}, profile)
  registry.register({
    descriptor: { name: 'required', version: '1.0.0', enabledByDefault: false, dependencies: [], runtime: 'host', requires: [{ capability: 'settings.store', required: true }] },
    start: () => { throw new Error('不应启动') },
  })
  await assert.rejects(registry.start('required'), (error) => error instanceof FeatureRegistryError && error.code === 'FEATURE_CAPABILITY_MISSING')
  assert.equal(registry.getSnapshot('required').state, 'failed')

  let started = false
  registry.register({
    descriptor: { name: 'optional', version: '1.0.0', enabledByDefault: false, dependencies: [], runtime: 'host', requires: [{ capability: 'settings.store', required: false, fallback: 'disable' }] },
    start: () => { started = true },
  })
  await registry.start('optional')
  assert.equal(started, false)
  assert.equal(registry.getSnapshot('optional').state, 'disabled')
})

test('capability matrix contains minimum-gated routes and retires pre-0.2.2 routes', () => {
  const settingsRoutes = DSH_CAPABILITY_MATRIX.filter((route) => route.capability === 'settings.store')
  assert.equal(settingsRoutes.some((route) => route.supportedDsh.includes('0.1.5-rc.3')), false)
  assert.equal(settingsRoutes.some((route) => route.supportedDsh.includes('0.1.7-rc.2')), false)
  assert.ok(settingsRoutes.some((route) => route.supportedDsh === SUPPORTED_DSH_COMPATIBILITY))
  assert.ok(settingsRoutes.every((route) => route.consumers.length > 0))
})

test('newer hosts retain shared capabilities when structural probes succeed', () => {
  const context = {
    settings: { describe() {}, mutate() {}, configure() {} },
  }
  for (const version of ['0.2.2-rc.5', '0.3.0-alpha.1', '1.0.0']) {
    const profile = createDshCapabilityRegistry(version, 'host', context).getProfile(context)
    assert.equal(profile.capabilities.get('settings.store')?.status, 'ready', version)
  }
})

test('alpha.3 and rc.1 context menus use the structured route and older hosts remain unavailable', () => {
  const context = { contextMenus: { register() { return () => undefined }, notify() {} } }
  for (const version of ['0.2.2-alpha.3', '0.2.2-rc.1']) {
    const current = createDshCapabilityRegistry(version, 'client', context).getProfile(context)
    assert.equal(current.capabilities.get('ui.context-menu')?.routeId, 'ui-context-menu-022', version)
    assert.equal(current.capabilities.get('ui.context-menu')?.status, 'ready', version)
  }
  const legacy = createDshCapabilityRegistry('0.2.2-alpha.2', 'client', context).getProfile(context)
  assert.equal(legacy.capabilities.get('ui.context-menu')?.status, 'unavailable')
})

test('PeerHost 八项能力已进入矩阵并覆盖当前支持版本', () => {
  const capabilities = [
    'peer-host.store', 'peer-host.handshake', 'peer-host.http-proxy', 'peer-host.ws-proxy',
    'peer-host.aggregate', 'peer-host.relay-route', 'peer-host.native-navigation',
    'peer-host.remote-web-context-fallback',
  ]
  for (const capability of capabilities) {
    const routes = DSH_CAPABILITY_MATRIX.filter((route) => route.capability === capability)
    assert.ok(routes.length > 0)
    assert.ok(routes.every((route) => route.consumers.length > 0))
    assert.ok(routes.some((route) => route.supportedDsh === SUPPORTED_DSH_COMPATIBILITY))
  }
})

test('pre-boot Transport 按页面 shim 状态解析：已安装即 ready，缺失或结构不支持不可用', () => {
  const globals = globalThis as typeof globalThis & { __DSH_TRANSPORT__?: unknown; dshDesktopBoot?: unknown; [DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]?: unknown }
  const previousTransport = globals.__DSH_TRANSPORT__
  const previousDesktop = globals.dshDesktopBoot
  const previousShim = globals[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]
  const hadTransport = Object.hasOwn(globals, '__DSH_TRANSPORT__')
  const hadDesktop = Object.hasOwn(globals, 'dshDesktopBoot')
  try {
    // 页面没有 shim（脚本未注入）时不可用，且能落到结构化诊断。
    delete globals.__DSH_TRANSPORT__
    delete globals.dshDesktopBoot
    delete globals[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]
    const missing = createDshCapabilityRegistry('0.2.0-rc.1', 'client', {}).getProfile({})
    assert.equal(missing.capabilities.get('peer-host.client-preboot-transport')?.status, 'unavailable')

    // Web 页面：shim 已随启动页安装即可用，alpha.2 走当前兼容边界路由。
    installDshPeerHostPrebootShim({ dshVersion: CODINGNS_BOOTSTRAP_DSH_VERSION })
    const web = createDshCapabilityRegistry(minimumVersion, 'client', {}).getProfile({})
    assert.equal(web.capabilities.get('peer-host.client-preboot-transport')?.routeId, 'peer-host-client-preboot-transport-020')
    assert.equal(web.capabilities.get('peer-host.client-preboot-transport')?.status, 'ready')

    // Desktop 页面：Transport 由运行时赋值，shim 用访问器接管，同样可用。
    globals.__DSH_TRANSPORT__ = { ownsHost: true, streamBaseUrl: 'http://127.0.0.1:13082' }
    globals.dshDesktopBoot = {}
    const desktop = createDshCapabilityRegistry(minimumVersion, 'client', {}).getProfile({})
    assert.equal(desktop.capabilities.get('peer-host.client-preboot-transport')?.status, 'ready')

    // 结构不支持（非对象 Transport）时会话 shim 判 external，能力不可用。
    globals[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]?.dispose?.()
    delete globals[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]
    globals.__DSH_TRANSPORT__ = 'desktop-managed'
    installDshPeerHostPrebootShim({ dshVersion: CODINGNS_BOOTSTRAP_DSH_VERSION })
    const external = createDshCapabilityRegistry(minimumVersion, 'client', {}).getProfile({})
    assert.equal(external.capabilities.get('peer-host.client-preboot-transport')?.status, 'unavailable')
  } finally {
    globals[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]?.dispose?.()
    if (hadTransport) globals.__DSH_TRANSPORT__ = previousTransport
    else delete globals.__DSH_TRANSPORT__
    if (hadDesktop) globals.dshDesktopBoot = previousDesktop
    else delete globals.dshDesktopBoot
    if (previousShim === undefined) delete globals[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL]
    else globals[DSH_PEER_HOST_PREBOOT_SHIM_GLOBAL] = previousShim
  }
})

test('PeerHost 未注入适配器时生成不可用诊断', () => {
  const host = createDshCapabilityRegistry('0.1.6-alpha.2', 'host', {}).getProfile({})
  const client = createDshCapabilityRegistry('0.1.6-alpha.2', 'client', {}).getProfile({})
  assert.equal(host.capabilities.get('peer-host.store')?.status, 'unavailable')
  assert.equal(client.capabilities.get('peer-host.native-navigation')?.status, 'unavailable')
})

test('0.1.x 已退休版本不再解析集中式设置与 PeerHost 路由并给出可解释诊断', () => {
  const hostContext = {
    settings: { describe: () => [], mutate: async () => undefined, configure: () => () => undefined },
    connection: {},
    peerHostStore: {},
  }
  for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2'] as const) {
    const profile = createDshCapabilityRegistry(version, 'host', hostContext).resolve(hostContext)
    assert.equal(profile.capabilities.get('settings.store')?.status, 'unavailable', version)
    assert.equal(profile.capabilities.get('peer-host.store')?.status, 'unavailable', version)
    assert.ok(profile.diagnostics.some((item) => item.capability === 'settings.store' && item.code === 'CAPABILITY_VERSION_UNSUPPORTED'))
  }
})

test('PeerHost 在 0.2.2 与当前测试版本区分原生导航、Remote Web Context 和 Relay', () => {
  for (const version of [minimumVersion, '0.2.2-rc.5', SUPPORTED_DSH_VERSION] as const) {
    const hostContext = {
      peerHostStore: {},
      peerHostHandshake: {},
      peerHostHttpProxy: {},
      peerHostWsProxy: {},
      peerHostAggregate: {},
    }
    const hostProfile = createDshCapabilityRegistry(version, 'host', hostContext).getProfile(hostContext)
    assert.equal(hostProfile.capabilities.get('peer-host.store')?.status, 'ready', version)
    assert.equal(hostProfile.capabilities.get('peer-host.relay-route')?.status, 'unavailable', version)

    const clientContext = { peerHostNativeNavigation: {} }
    const clientProfile = createDshCapabilityRegistry(version, 'client', clientContext).getProfile(clientContext)
    assert.equal(clientProfile.capabilities.get('peer-host.remote-web-context-fallback')?.status, 'unavailable', version)
    assert.equal(clientProfile.capabilities.get('peer-host.native-navigation')?.status, 'ready', version)
  }
})

test('0.2 世代 Host fixture 按服务形状解析到 020 路由', () => {
  const context = {
    settings: { describe: () => [], mutate: async () => undefined, configure: () => () => undefined },
    connection: {
      rpc: { handle: () => undefined, intercept: () => undefined },
      fetch: { register: () => undefined },
      browserPeer: {},
      createPeer() {},
      admit: () => undefined,
      requestRejection: () => undefined,
    },
    typert: {
      local: {},
      remotes: { register: () => undefined, list: () => [] },
      contexts: { getHost: () => undefined, getClient: () => undefined },
    },
    sessions: { get: () => undefined, list: () => [] },
    subagents: {
      // 同时提供两代原生子代理启动入口：真实宿主只会给出一代，Registry 必须按版本
      // 范围与优先级各选其一。routeId 因此按版本不同，单独在下面断言。
      startContinuable: async () => undefined,
      startActivation: async () => undefined,
      sendMessage: async () => undefined,
      namesOf: () => undefined,
      rootOf: () => undefined,
    },
    agentTeams: { listMembers: () => [], spawnTeammate: async () => undefined },
    agents: { get: () => undefined, list: () => [] },
    // 启动页注入需要事件总线与 WebServer；tapIndex 是 viewport 改写的唯一入口。
    on: () => undefined,
    webServer: { port: 3080, tapIndex: () => () => undefined },
  }
  const expectations = [
    ['settings.store', 'settings-forms-020'],
    ['connection.rpc', 'connection-rpc-020'],
    ['connection.peer', 'connection.peer-021'],
    ['connection.attachment', 'connection-rpc-attachment-020'],
    ['connection.uplink', 'connection.uplink-021'],
    ['typert.remote', 'remote-context-stream-020'],
    ['typert.context', 'typert-context-registry-020'],
    ['typert.stream', 'typert-remote-stream-020'],
    ['session.format-v4', 'session-format-v4'],
    ['agent-team.native', 'agent-team-native-020'],
    ['web.index-inject', 'index-inject-rows-020'],
    ['web.index-tap', 'index-tap-020'],
  ] as const
  for (const dshVersion of [minimumVersion, '0.2.2-rc.5', SUPPORTED_DSH_VERSION, '0.3.0-alpha.1', '1.0.0']) {
    const profile = createDshCapabilityRegistry(dshVersion, 'host', context).getProfile(context)
    for (const [capability, routeId] of expectations) {
      const resolution = profile.capabilities.get(capability)
      assert.equal(resolution?.routeId, routeId, `${dshVersion} ${capability}`)
      assert.equal(resolution?.status, 'ready', `${dshVersion} ${capability}`)
    }
    // 原生子代理启动入口按世代换代，但对外仍是同一个 `subagent.continuable` 能力。
    const subagent = profile.capabilities.get('subagent.continuable')
    const legacy022 = dshVersion === minimumVersion
    assert.equal(subagent?.status, legacy022 ? 'degraded' : 'ready', `${dshVersion} subagent.continuable`)
    assert.equal(
      subagent?.routeId,
      legacy022 ? 'subagent-activation-021' : 'subagent-activation-tree-022',
      `${dshVersion} subagent.continuable`,
    )
  }
})

test('原生子代理启动入口按 DSH 世代切换路由', () => {
  const legacyContext = { subagents: { startContinuable: async () => undefined, sendMessage: async () => undefined } }
  const activationContext = { subagents: { startActivation: async () => undefined, sendMessage: async () => undefined } }
  const resolve = (dshVersion: string, context: unknown): { routeId?: string; status?: string } | undefined =>
    createDshCapabilityRegistry(dshVersion, 'host', context).getProfile(context).capabilities.get('subagent.continuable')

  // 0.2.2-alpha.2..0.2.2-rc.1 保留已弃用嵌套 Activation 路由以兼容 0.2.2；旧入口 startContinuable 已不可用。
  for (const version of ['0.2.2-alpha.2', '0.2.2-rc.1']) {
    assert.equal(resolve(version, activationContext)?.routeId, 'subagent-activation-021', version)
    assert.equal(resolve(version, activationContext)?.status, 'degraded', version)
    assert.equal(resolve(version, legacyContext)?.status, 'unavailable', version)
  }
  const treeContext = { subagents: { ...activationContext.subagents, namesOf() {}, rootOf() {} } }
  for (const version of ['0.2.2-rc.2', '0.2.2-rc.3', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) {
    assert.equal(resolve(version, treeContext)?.routeId, 'subagent-activation-tree-022', version)
    assert.equal(resolve(version, treeContext)?.status, 'ready', version)
    assert.equal(resolve(version, activationContext)?.status, 'unavailable', version)
  }
  for (const dshVersion of ['0.2.0-rc.2', '0.2.1-alpha.1', '0.2.1-alpha.2']) {
    assert.equal(resolve(dshVersion, activationContext)?.status, 'unavailable', dshVersion)
    assert.equal(resolve(dshVersion, legacyContext)?.status, 'unavailable', dshVersion)
  }
})

test('工作目录与字体字号能力只在 alpha.2 及以上就绪', () => {
  const hostContext = { workingDirectory: { get: () => '/tmp/project' } }
  const clientContext = { theme: { fontSizes: { text: 14, code: 12, terminal: 12 } } }
  // 旧版本的形状：Host 没有 workingDirectory 服务，Client 的 theme 只有单值 fontSize。
  const legacyHostContext = { workingDirectory: undefined }
  const legacyClientContext = { theme: { fontSize: 14 } }
  const resolveHost = (dshVersion: string, context: unknown): { routeId?: string; status?: string } | undefined =>
    createDshCapabilityRegistry(dshVersion, 'host', context).getProfile(context).capabilities.get('session.working-directory')
  const resolveClient = (dshVersion: string, context: unknown): { routeId?: string; status?: string } | undefined =>
    createDshCapabilityRegistry(dshVersion, 'client', context).getProfile(context).capabilities.get('theme.font-scale')

  assert.equal(resolveHost('0.2.1-alpha.2', hostContext)?.routeId, 'session-working-directory-021')
  assert.equal(resolveHost('0.2.1-alpha.2', hostContext)?.status, 'ready')
  assert.equal(resolveClient('0.2.1-alpha.2', clientContext)?.routeId, 'theme-font-scale-021')
  assert.equal(resolveClient('0.2.1-alpha.2', clientContext)?.status, 'ready')

  // rc.2 与 alpha.1 都没有这两个能力；业务侧据此回退到会话头目录与固定像素字号，
  // 而不是在运行期写版本判断。
  for (const dshVersion of ['0.2.0-rc.2', '0.2.1-alpha.1']) {
    assert.equal(resolveHost(dshVersion, legacyHostContext)?.status, 'unavailable', dshVersion)
    assert.equal(resolveClient(dshVersion, legacyClientContext)?.status, 'unavailable', dshVersion)
    assert.equal(resolveHost(dshVersion, hostContext)?.status, 'unavailable', dshVersion)
  }
})

test('0.2 世代 Client fixture 按服务形状与图标事实解析到 020 路由', () => {
  const context = {
    configForms: { get: () => undefined },
    locale: {},
    theme: {},
    uiConversation: {},
    sidebarRight: { isExpanded: () => false, toggleExpanded: () => undefined },
    layout: { toggleSidebar: () => undefined },
    remote: { $mount: () => undefined, $stream: () => undefined },
    typert: { contexts: { getHost: () => undefined, getClient: () => undefined } },
    modules: { version: 'client' },
  }
  const facts = { primitives: { IconPlusOutlineRegular: () => null, IconChevronDownOutlineRegular: () => null } }
  const expectations = [
    ['settings.store', 'config-forms-020'],
    ['ui.icon.plus', 'regular-plus-icon-020'],
    ['ui.icon.chevron', 'regular-chevron-icon-020'],
    ['locale.runtime', 'locale-runtime-020'],
    ['theme.runtime', 'theme-runtime-020'],
    ['conversation.tool-call', 'conversation-events-020'],
    ['sidebar.right', 'sidebar-right-dock-020'],
    ['typert.remote', 'remote-context-stream-020-client'],
    ['typert.context', 'typert-context-registry-020-client'],
    ['typert.stream', 'typert-remote-stream-020-client'],
    ['client.boot-graph', 'client-web-boot-graph-020'],
    ['layout.columns', 'layout-columns-020'],
    ['sidebar.right.expand', 'sidebar-right-expand-020'],
  ] as const
  for (const dshVersion of [minimumVersion, SUPPORTED_DSH_VERSION]) {
    const profile = createDshCapabilityRegistry(dshVersion, 'client', context, facts).getProfile(context)
    for (const [capability, routeId] of expectations) {
      const resolution = profile.capabilities.get(capability)
      assert.equal(resolution?.routeId, routeId, `${dshVersion} ${capability}`)
      assert.equal(resolution?.status, 'ready', `${dshVersion} ${capability}`)
    }
  }
})

test('0.2.0-rc.1 fixture 缺失结构时保持不可用并生成诊断', () => {
  const hostProfile = createDshCapabilityRegistry('0.2.0-rc.1', 'host', {}).getProfile({})
  for (const capability of ['typert.context', 'typert.stream', 'session.format-v4', 'subagent.continuable', 'agent-team.native'] as const) {
    assert.equal(hostProfile.capabilities.get(capability)?.status, 'unavailable', capability)
  }
  const clientProfile = createDshCapabilityRegistry('0.2.0-rc.1', 'client', {}).getProfile({})
  for (const capability of ['ui.icon.plus', 'ui.icon.chevron', 'client.boot-graph'] as const) {
    assert.equal(clientProfile.capabilities.get(capability)?.status, 'unavailable', capability)
  }
  assert.ok(clientProfile.diagnostics.some((item) => item.code === 'CAPABILITY_VERSION_UNSUPPORTED'))
})

test('移动端 PWA 与手势能力已进入矩阵并覆盖支持版本', () => {
  for (const capability of ['web.index-inject', 'web.index-tap', 'layout.columns', 'sidebar.right.expand'] as const) {
    const routes = DSH_CAPABILITY_MATRIX.filter((route) => route.capability === capability)
    assert.ok(routes.length > 0, capability)
    assert.ok(routes.every((route) => route.consumers.length > 0), capability)
    assert.ok(routes.some((route) => route.supportedDsh === SUPPORTED_DSH_COMPATIBILITY), capability)
  }
})

test('移动端 PWA 与手势能力在旧版本上整块不可用并给出诊断', () => {
  for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2'] as const) {
    const hostContext = { on: () => undefined, webServer: { port: 3080, tapIndex: () => () => undefined } }
    const hostProfile = createDshCapabilityRegistry(version, 'host', hostContext).getProfile(hostContext)
    for (const capability of ['web.index-inject', 'web.index-tap'] as const) {
      assert.equal(hostProfile.capabilities.get(capability)?.status, 'unavailable', `${version} ${capability}`)
    }
    const clientContext = { layout: { toggleSidebar: () => undefined }, sidebarRight: { isExpanded: () => false, toggleExpanded: () => undefined } }
    const clientProfile = createDshCapabilityRegistry(version, 'client', clientContext).getProfile(clientContext)
    for (const capability of ['layout.columns', 'sidebar.right.expand'] as const) {
      assert.equal(clientProfile.capabilities.get(capability)?.status, 'unavailable', `${version} ${capability}`)
    }
    // 诊断必须能解释“为什么没有”，而不是静默降级。
    assert.ok(hostProfile.diagnostics.some((item) => item.code === 'CAPABILITY_VERSION_UNSUPPORTED' && item.capability === 'web.index-tap'))
    assert.ok(clientProfile.diagnostics.some((item) => item.code === 'CAPABILITY_VERSION_UNSUPPORTED' && item.capability === 'layout.columns'))
  }
})

test('0.1.7 fixture 即使携带同名结构也不会误解析已退休或 0.2 专属能力', () => {
  const context = {
    settings: { describe: () => [], mutate: async () => undefined },
    connection: {},
    typert: { remotes: {}, contexts: {} },
    sessions: { get: () => undefined, list: () => [] },
    subagents: { startContinuable: async () => undefined, sendMessage: async () => undefined },
    agentTeams: { listMembers: () => [], spawnTeammate: async () => undefined },
    agents: {},
  }
  const profile = createDshCapabilityRegistry('0.1.7-rc.2', 'host', context).getProfile(context)
  assert.equal(profile.capabilities.get('settings.store')?.status, 'unavailable')
  for (const capability of ['typert.context', 'typert.stream', 'session.format-v4', 'subagent.continuable', 'agent-team.native'] as const) {
    assert.equal(profile.capabilities.get(capability)?.status, 'unavailable', capability)
  }
})

test('客户端探测在 Cordis 的 inject 限制下仍解析 settings.store', async () => {
  const app = new Context()
  await app.plugin((ctx) => {
    ctx.provide('theme', {})
    ctx.provide('modules', { version: 'client' })
    ctx.provide('configForms', { get: () => undefined })
  })
  let probe: Context | undefined
  await app.plugin((ctx) => {
    // 业务插件的 inject 链里没有 configForms：探测上下文和线上一致。
    ctx.inject(['theme'], (child) => { probe = child })
  })
  assert.ok(probe, 'inject 回调没有拿到子上下文')
  // 未注入的服务在 Cordis 代理上直接读取会抛 without-inject，旧探测因此短路失败。
  assert.throws(() => Reflect.get(probe as Context, 'configForms'), /without inject/u)

  const profile = createDshCapabilityRegistry(minimumVersion, 'client', probe, {}).getProfile(probe)
  const resolution = profile.capabilities.get('settings.store')
  assert.equal(resolution?.routeId, 'config-forms-020')
  assert.equal(resolution?.status, 'ready')
  assert.equal(profile.capabilities.get('client.boot-graph')?.status, 'ready')
  assert.equal(profile.diagnostics.some((item) => item.code === 'CAPABILITY_DETECT_FAILED'), false)
})

test('必需能力缺失只影响该模块，同一轮同步里其余模块照常启停', async () => {
  const profile = createCapabilityProfile('0.1.6-alpha.2', 'host', new Map([
    ['settings.store', { capability: 'settings.store', dshVersion: '0.1.6-alpha.2', status: 'unavailable', reason: 'missing' }],
  ]), [{ code: 'CAPABILITY_UNAVAILABLE', capability: 'settings.store', dshVersion: '0.1.6-alpha.2', message: 'missing' }])
  const registry = new FeatureRegistry({}, profile)
  const started: string[] = []
  registry.register({
    descriptor: { name: 'before', version: '1.0.0', enabledByDefault: false, dependencies: [], runtime: 'host' },
    start: () => { started.push('before') },
  })
  registry.register({
    descriptor: {
      name: 'broken',
      version: '1.0.0',
      enabledByDefault: false,
      dependencies: [],
      runtime: 'host',
      requires: [{ capability: 'settings.store', required: true, fallback: 'disable' }],
    },
    start: () => { started.push('broken') },
  })
  registry.register({
    descriptor: { name: 'after', version: '1.0.0', enabledByDefault: false, dependencies: [], runtime: 'host' },
    start: () => { started.push('after') },
  })

  await assert.rejects(
    registry.reconcile(['before', 'broken', 'after']),
    (error) => error instanceof FeatureRegistryError && error.code === 'FEATURE_CAPABILITY_MISSING',
  )

  assert.deepEqual(started, ['before', 'after'])
  assert.equal(registry.getState('broken'), 'failed')
  assert.equal(registry.getState('after'), 'enabled')
})

test('0.2 代能力路由复用兼容范围常量，不写裸版本字面量', () => {
  // Core 0.2 adapters share the minimum range; version-family variants retain their own floors.
  const modernRoutes = DSH_CAPABILITY_MATRIX.filter((route) => route.supportedDsh === SUPPORTED_DSH_COMPATIBILITY)
  assert.ok(modernRoutes.length > 0)
  // introducedIn 由 supportedDsh 的下界推导，因此跟随兼容范围下界（0.2.0-rc.2），
  // 而不是跟随测试版本；升级测试版本不应改写这些路由的“引入版本”。
  assert.ok(modernRoutes.every((route) => route.introducedIn === minimumVersion))

  const registry = new DshCapabilityRegistry(SUPPORTED_DSH_VERSION, 'host')
  registry.register(route({ id: 'modern', supportedDsh: SUPPORTED_DSH_COMPATIBILITY, create: () => 'modern' }))
  const profile = registry.resolve({})
  assert.equal(profile.capabilities.get('settings.store')?.routeId, 'modern')
  assert.equal(profile.capabilities.get('settings.store')?.value, 'modern')
})
