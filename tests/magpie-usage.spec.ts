import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { MagpieUsageService, magpieAgentForAdapter, parseMagpieCliVersion, parseMagpieModelMetadata, parseMagpieModelOutput, parseMagpieQuotaCards, parseMagpieQuotas } from '../src/host/cli-adapters/magpie-usage.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { MagpieRouteRequests, SUBSCRIPTION_RESPONSIVE_CSS, calculateMagpiePopoverPlacement, registerSubscriptionSlot, retainMagpieAfterRouteRefresh } from '../src/client/subscription-slot.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'
import type { MagpieUsageSnapshot } from '../src/shared/contracts/subscription.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const usageReply = (sessions: unknown[] = [{
  agent: 'claude', id: 'agent-session-1', input: 120, output: 30,
  cache_read: 12, cache_write: 4, cost: 0.0125,
}]) => ({
  calls: 3, errors: 1, input: 300, output: 90, cache_read: 20, cache_write: 8, cost: 0.0325,
  sessions,
})

function fakeMagpieWebApi(fetcher: typeof fetch) {
  return {
    async requestJson(path: string, options: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {}): Promise<unknown> {
      const response = await fetcher(new URL(path, 'http://127.0.0.1:3430'), {
        method: options.method ?? 'GET',
        signal: options.signal,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`mock Magpie Web API returned HTTP ${response.status}`)
      }
      return response.json() as Promise<unknown>
    },
  }
}

function createWebUsageService(options: ConstructorParameters<typeof MagpieUsageService>[0] = {}): MagpieUsageService {
  const fetcher = options.fetch ?? (async () => Response.json({})) as typeof fetch
  return new MagpieUsageService({ ...options, webApi: options.webApi ?? fakeMagpieWebApi(fetcher) })
}

test('Magpie distinguishes a failed context poll from a successful empty session lookup', async () => {
  const target = { agents: ['claude'], sessionIds: ['cache-session'] }
  const failed = createWebUsageService({ fetch: async () => new Response(null, { status: 503 }) })
  await assert.rejects(failed.readContext(target), /Magpie context request failed/u)
  const empty = createWebUsageService({ fetch: async () => Response.json({ sessions: [] }) })
  assert.equal(await empty.readContext(target), null)
})

function cacheContextReply(points: readonly Record<string, unknown>[], cacheUnknown = false) {
  return { sessions: [{ agent: 'claude', key: 'cache-session', model: 'kiro/claude-opus-5.5', cache_unknown: cacheUnknown,
    points, latestId: 36, latest: { tokens: 55_411, window: 1_000_000, turns: 2,
      parts: [{ kind: 'chat', tokens: 55_411, items: [] }] } }] }
}

function cacheRequestRow(overrides: Record<string, unknown> = {}) {
  return { route_id: 1_796_543_704_498, t: '2026-12-06T00:00:00.000Z', agent: 'claude', session: 'cache-session',
    provider: 'kiro', req: 'kiro/claude-opus-5.5', served: 'claude-opus-5.5', status: 200,
    in: 55_411, out: 469, cache_read: 0, cache_write: 0, ...overrides }
}

for (const [name, marker, expected] of [
  ['unknown session ledger evidence across different ID spaces', { cache_unknown: true }, null],
  ['known zero without an unknown marker across different ID spaces', {}, 0],
  ['known zero with an explicit false marker', { cache_unknown: false }, 0],
] as const) test(`Magpie context reconciles ${name}`, async () => {
  const paths: string[] = []
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    paths.push(path)
    if (path.startsWith('/api/context?')) return cacheContextReply([{ id: 36, tokens: 55_411, cache: 0 }])
    assert.equal(path, '/api/usage/requests?period=all&offset=0&limit=100&q=cache-session')
    return { rows: [cacheRequestRow(marker)] }
  } } })
  const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
  assert.ok(result)
  assert.equal(result.points[0]?.cacheTokens, expected)
  assert.equal(result.cacheTokens, expected)
  assert.equal(result.cacheRate, expected)
  assert.equal(paths.length, 2)
})

test('Magpie context honors explicit session-level unknown cache without requiring ledger evidence', async () => {
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    assert.ok(path.startsWith('/api/context?'), 'explicit context evidence needs no request lookup')
    return cacheContextReply([{ id: 36, tokens: 55_411, cache: 0 }], true)
  } } })
  const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
  assert.ok(result)
  assert.equal(result.cacheTokens, null)
  assert.equal(result.cacheRate, null)
})

test('Magpie context exact timestamps distinguish known zero from unknown cache with unrelated route IDs', async () => {
  const knownTime = '2026-12-06T00:00:00.000Z', unknownTime = '2026-12-06T00:01:00.000Z'
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    if (path.startsWith('/api/context?')) return cacheContextReply([
      { id: 35, time: knownTime, tokens: 100, cache: 0 }, { id: 36, time: unknownTime, tokens: 200, cache: 0 },
    ])
    return { rows: [cacheRequestRow({ t: knownTime }), cacheRequestRow({ route_id: 1_796_543_704_499, t: unknownTime, cache_unknown: true })] }
  } } })
  const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
  assert.ok(result)
  assert.deepEqual(result.points.map(point => point.cacheTokens), [0, null])
  assert.equal(result.cacheTokens, null)
  assert.equal(result.cacheRate, null)
})

test('Magpie context prefers the matching timestamp over a colliding route ID at a different time', async () => {
  const time = '2026-12-06T00:00:00.000Z'
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    if (path.startsWith('/api/context?')) return cacheContextReply([{ id: 36, time, tokens: 100, cache: 0 }])
    return { rows: [
      cacheRequestRow({ route_id: 36, t: '2026-12-06T00:01:00.000Z', cache_unknown: true }),
      cacheRequestRow({ route_id: 999, t: time, cache_read: 0 }),
    ] }
  } } })
  const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
  assert.ok(result)
  assert.equal(result.points[0]?.cacheTokens, 0)
  assert.equal(result.cacheTokens, 0)
  assert.equal(result.cacheRate, 0)
})

for (const unknownFirst of [true, false]) test(`Magpie context keeps conflicting timestamp evidence ambiguous in either row order (unknown first: ${unknownFirst})`, async () => {
  const time = '2026-12-06T00:00:00.000Z'
  const rows = [cacheRequestRow({ route_id: 998, t: time, cache_unknown: true }), cacheRequestRow({ route_id: 999, t: time })]
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    if (path.startsWith('/api/context?')) return cacheContextReply([{ id: 36, time, tokens: 100, cache: 0 }])
    return { rows: unknownFirst ? rows : [...rows].reverse() }
  } } })
  const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
  assert.ok(result)
  assert.equal(result.points[0]?.cacheTokens, 0)
  assert.equal(result.cacheTokens, 0)
  assert.equal(result.cacheRate, 0)
})

for (const wrapped of [false, true]) for (const boundary of ['hasMore', 'total', 'full-page'] as const) {
  test(`Magpie context limits unknown-cache evidence to directly matched points on a ${wrapped ? 'wrapped' : 'root'} ${boundary} request page`, async () => {
    const currentTime = '2026-12-06T00:00:00.000Z'
    const rows = Array.from({ length: boundary === 'full-page' ? 100 : 1 }, (_, index) =>
      cacheRequestRow({ route_id: 999 + index, t: currentTime, cache_unknown: true }))
    const payload = { rows, ...(boundary === 'hasMore' ? { hasMore: true } : boundary === 'total' ? { total: rows.length + 1 } : {}) }
    const service = new MagpieUsageService({ webApi: { async requestJson(path) {
      if (path.startsWith('/api/context?')) return cacheContextReply([
        { id: 35, time: '2026-12-05T00:00:00.000Z', tokens: 100, cache: 0 },
        { id: 36, time: currentTime, tokens: 100, cache: 0 },
      ])
      return wrapped ? { data: payload } : payload
    } } })
    const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
    assert.ok(result)
    assert.deepEqual(result.points.map(point => point.cacheTokens), [0, null], 'a partial page cannot mark unmatched history unknown; direct timestamp evidence still applies')
    assert.equal(result.cacheTokens, null)
    assert.equal(result.cacheRate, null)
  })
}

for (const sessionUnknown of [true, false]) test(`Magpie context preserves point-level cache_unknown=false against ledger evidence (session unknown: ${sessionUnknown})`, async () => {
  const time = '2026-12-06T00:00:00.000Z'
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    if (path.startsWith('/api/context?')) return cacheContextReply([
      { id: 36, time, tokens: 100, cache: 0, cache_unknown: false },
    ], sessionUnknown)
    return { rows: [cacheRequestRow({ route_id: 36, t: time, cache_unknown: true })] }
  } } })
  const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
  assert.ok(result)
  assert.equal(result.points[0]?.cacheTokens, 0)
  assert.equal(result.cacheTokens, 0)
  assert.equal(result.cacheRate, 0)
})

for (const mode of ['failed', 'empty', 'unrelated'] as const) test(`Magpie context preserves genuine zero when request evidence is ${mode}`, async () => {
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    if (path.startsWith('/api/context?')) return cacheContextReply([{ id: 36, time: '2026-12-06T00:00:00.000Z', tokens: 55_411, cache: 0 }])
    if (mode === 'failed') throw new Error('fixture ledger unavailable')
    return { rows: mode === 'empty' ? [] : [
      cacheRequestRow({ session: 'cache-session-suffix', cache_unknown: true }),
      cacheRequestRow({ agent: 'codex', cache_unknown: true }),
      cacheRequestRow({ source: 'log', cache_unknown: true }),
      cacheRequestRow({ provider: 'session-unknown', cache_unknown: true }),
    ] }
  } } })
  const result = await service.readContext({ agents: ['claude'], sessionIds: ['cache-session'] })
  assert.ok(result)
  assert.equal(result.points[0]?.cacheTokens, 0)
  assert.equal(result.cacheTokens, 0)
  assert.equal(result.cacheRate, 0)
})

for (const cacheUnknown of [true, false, undefined]) test(`Magpie request-row session fallback preserves cache_unknown=${cacheUnknown}`, async () => {
  const marker = cacheUnknown === undefined ? {} : { cache_unknown: cacheUnknown }
  const service = new MagpieUsageService({ webApi: { async requestJson(path) {
    if (path.startsWith('/api/usage?')) return { calls: 1, input: 55_411, output: 469, sessions: [] }
    if (path === '/api/usage/quotas') return []
    if (path.startsWith('/api/usage/requests?')) return { rows: [cacheRequestRow({ agent: 'agy', ...marker }),
      cacheRequestRow({ agent: 'agy', session: 'different-session', in: 999, cache_unknown: true }),
      cacheRequestRow({ agent: 'agy', source: 'log', in: 999, cache_unknown: true }),
    ] }
    throw new Error(`unexpected path ${path}`)
  } } })
  const result = await service.read({ adapterId: 'antigravity', modelId: 'magpie/kiro/claude-opus-5.5', providerSessionId: 'cache-session' })
  assert.ok(result?.session)
  assert.equal(result.session.calls, 1)
  assert.equal(result.session.inputTokens, 55_411)
  assert.equal(result.session.cacheReadTokens, cacheUnknown === true ? null : 0)
  assert.equal(result.session.cacheWriteTokens, cacheUnknown === true ? null : 0)
})

test('Magpie usage popover stays within viewport and shifts left of an open right sidebar', () => {
  assert.deepEqual(calculateMagpiePopoverPlacement(800, 1200, null), { left: -12, width: 400 })
  assert.deepEqual(calculateMagpiePopoverPlacement(800, 1200, 900), { left: -312, width: 400 })
  assert.deepEqual(calculateMagpiePopoverPlacement(500, 1200, 300), { left: -488, width: 276 })
  assert.deepEqual(calculateMagpiePopoverPlacement(16, 1280, null), { left: 0, width: 400 })
})

test('embedded Magpie reset and policy mutations use the Magpie RPC namespace', async () => {
  const source = await readFile(new URL('../src/client/subscription-slot.ts', import.meta.url), 'utf8')
  assert.match(source, /callMagpieRpc<CliSubscriptionResetResult>\(props\.rpc, 'usage\/reset'/u)
  assert.match(source, /callMagpieRpc\(props\.rpc, 'usage\/account\/update'/u)
  assert.doesNotMatch(source, /callCliRpc(?:<[^>]+>)?\(props\.rpc, 'magpie\/usage\//u)
})

test('移动端用量弹层高度不超过浏览器可视高度的 75%，超出部分内部滚动', () => {
  const mobileRule = SUBSCRIPTION_RESPONSIVE_CSS.match(/@media \(max-width: 768px\)\{.*?\}\}/u)?.[0]
  assert.ok(mobileRule, '必须保留移动端媒体查询')
  const popoverRule = mobileRule.match(/\.codingns4dsh-subscription-popover\{[^}]*\}/u)?.[0]
  assert.ok(popoverRule, '移动端弹层必须由注入样式约束')
  // 75vh 兜底、75dvh 覆盖：后者按移动端真实可视区计算，二者都不得写成整屏。
  assert.match(popoverRule, /max-height:75vh!important/u)
  assert.match(popoverRule, /max-height:75dvh!important/u)
  assert.doesNotMatch(popoverRule, /max-height:(?:100vh|100dvh|calc\(100vh - 72px\))/u)
  assert.match(popoverRule, /overflow-y:auto!important/u)
  assert.match(popoverRule, /overflow-x:hidden!important/u)
  // 弹层仍是底部浮层，不能因为限制高度而脱离视口。
  assert.match(popoverRule, /position:fixed!important/u)
  assert.match(popoverRule, /bottom:48px!important/u)
})

test('Magpie 0.1.1295 目录输出按准确 Agent ID 和模型 ID 解析', async () => {
  for (const [agent, name] of [['claude', 'magpie-models-claude.txt'], ['codex', 'magpie-models-codex.txt']] as const) {
    const output = await fixture(name)
    const catalog = parseMagpieModelOutput(output, agent)
    assert.ok(catalog, `${agent} output should match the captured CLI format`)
    assert.deepEqual([...catalog.models], ['example-provider/model-one', 'example-provider/model-two'])
    assert.deepEqual([...catalog.names], [['model one', 'example-provider/model-one'], ['model two', 'example-provider/model-two']])
    assert.equal(catalog.gatewayOrigin, 'http://127.0.0.1:3425')
  }
  assert.equal(parseMagpieModelOutput('new unrecognized output\nexample-provider/model-one\n', 'claude'), null)
  assert.equal(parseMagpieModelOutput('example-provider/model-one  Model One\nhttp://127.0.0.1:3425/v1\n', 'claude'), null)
  assert.equal(parseMagpieModelOutput('example-provider/model-one  Model One\nhttp://127.0.0.1:3425/v1\nhttp://127.0.0.1:3426/v1\n', 'claude'), null)
  assert.equal(parseMagpieModelOutput('example-provider/model-one  Model One\nclaudex is shown every provider\'s models\nhttp://127.0.0.1:3425/v1\n', 'claude'), null)
  assert.equal(parseMagpieModelOutput('example-provider/model-one  Model One\n', '../claude'), null)
})

test('Magpie catalog keeps only unique normalized display-name aliases', () => {
  const catalog = parseMagpieModelOutput([
    'Example provider',
    'provider/one    Shared Label',
    'provider/two    shared label',
    'provider/three    Unique Label',
    'provider/four    \u001b[31mUnsafe Label',
    "claude is shown every provider's models · magpie visible claude",
    'http://127.0.0.1:3425/v1',
  ].join('\n'), 'claude')
  assert.ok(catalog)
  assert.equal(catalog.names.has('shared label'), false, 'ambiguous labels must not select a provider')
  assert.equal(catalog.names.get('unique label'), 'provider/three')
  assert.equal(catalog.displayNames.get('provider/three'), 'Unique Label')
  assert.equal(catalog.displayNames.has('provider/four'), false, 'control characters must not reach the model picker')
})

test('Magpie catalog retains valid model IDs when the CLI omits their display name', () => {
  const catalog = parseMagpieModelOutput([
    'Routing groups',
    'sub2api/deepseek-v4.1-flash',
    "claude is shown every provider's models · magpie visible claude",
    'http://127.0.0.1:3425/v1',
  ].join('\n'), 'claude')
  assert.ok(catalog)
  assert.equal(catalog.models.has('sub2api/deepseek-v4.1-flash'), true)
  assert.equal(catalog.names.size, 0, 'an absent display label must not create a name alias')
})

test('supported adapter IDs map to exact Magpie Web usage Agent identities', async () => {
  const adapters = [
    ['dsh', 'dsh'],
    ['claude-code', 'claude'],
    ['codex', 'codex'],
    ['command-code', 'commandcode'],
    ['kimi', 'kimi'],
    ['gemini', 'gemini'],
    ['pi', 'pi'],
    ['opencode', 'opencode'],
    ['grok', 'grok'],
    ['mcode', 'minimax-code'],
    ['zcode', 'zcode'],
    ['codebuddy', 'codebuddy'],
    ['workbuddy', 'workbuddy'],
    ['cursor-cli', 'cursor'],
    ['qoder', 'qoder'],
    ['qoder-cn', 'qoder-cn'],
    ['antigravity', 'agy'],
  ] as const

  for (const [adapterId, expectedAgent] of adapters) {
    assert.equal(magpieAgentForAdapter(adapterId), expectedAgent, adapterId)
    const service = createWebUsageService({
      readModels: async () => { throw new Error('compact usage must not call Magpie CLI') },
      readVersion: async () => { throw new Error('compact usage must not check Magpie CLI version') },
      fetch: (async () => Response.json(usageReply([{
        agent: expectedAgent, id: 'provider-session', input: 4, output: 2, cost: 0.001,
      }]))) as typeof fetch,
    })
    const result = await service.read({ adapterId, modelId: 'example-provider/model-one', providerSessionId: 'provider-session' })
    assert.equal(result?.agent, expectedAgent, adapterId)
    assert.equal(result?.session?.agent, expectedAgent, adapterId)
  }

  assert.equal(magpieAgentForAdapter('third-party-agent'), null)
  assert.equal(magpieAgentForAdapter('kiro-cli'), null)
  assert.equal(magpieAgentForAdapter('doubao'), null)
  assert.equal(magpieAgentForAdapter('Not An Agent'), null)
  assert.equal(magpieAgentForAdapter('agent/id'), null)
})

test('Magpie CLI 版本检查只接受已验证的精确版本输出', () => {
  assert.equal(parseMagpieCliVersion('magpie 0.1.1295\n'), true)
  assert.equal(parseMagpieCliVersion('magpie 0.1.1294\n'), false)
  assert.equal(parseMagpieCliVersion('magpie 0.1.1296\n'), true)
  assert.equal(parseMagpieCliVersion('magpie 0.1.1295-beta\n'), false)
  assert.equal(parseMagpieCliVersion('version 0.1.1295\n'), false)
})

test('模型目录查询并行启动适配器目录、Magpie 版本和 Magpie 模型命令', async () => {
  const modelOutput = await fixture('magpie-models-claude.txt')
  let releaseAdapterCatalog!: (catalog: { groups: []; currentModel: null; currentEffort: null }) => void
  let releaseVersion!: (version: string) => void
  let adapterStarted = false
  let versionStarted = false
  let modelsStarted = false
  const adapterCatalog = new Promise<{ groups: []; currentModel: null; currentEffort: null }>((resolve) => { releaseAdapterCatalog = resolve })
  const version = new Promise<string>((resolve) => { releaseVersion = resolve })
  const service = new MagpieUsageService({
    readVersion: async () => { versionStarted = true; return version },
    readModels: async () => { modelsStarted = true; return modelOutput },
  })

  const result = service.enrichModelCatalog('claude-code', (async () => {
    adapterStarted = true
    return adapterCatalog
  })())
  await setImmediate()
  assert.equal(adapterStarted, true)
  assert.equal(versionStarted, true)
  assert.equal(modelsStarted, true)

  releaseAdapterCatalog({ groups: [], currentModel: null, currentEffort: null })
  releaseVersion('magpie 0.1.1295')
  assert.deepEqual(await result, { groups: [], currentModel: null, currentEffort: null })
})

test('Magpie 目录和元数据的失败结果只短暂缓存', async () => {
  let now = 1
  let catalogCalls = 0
  const catalogService = new MagpieUsageService({
    now: () => now,
    readVersion: async () => 'magpie 0.1.1295',
    readModels: async () => { catalogCalls++; return null },
  })
  const ordinaryCatalog = { groups: [], currentModel: null, currentEffort: null }
  await catalogService.enrichModelCatalog('claude-code', ordinaryCatalog)
  await catalogService.enrichModelCatalog('claude-code', ordinaryCatalog)
  assert.equal(catalogCalls, 1, 'repeat failures within the short cache window should not rerun Magpie')
  now += 5_001
  await catalogService.enrichModelCatalog('claude-code', ordinaryCatalog)
  assert.equal(catalogCalls, 2, 'failed catalog reads should become retryable')

  now = 1
  let metadataCalls = 0
  const modelOutput = await fixture('magpie-models-claude.txt')
  const metadataService = new MagpieUsageService({
    now: () => now,
    readVersion: async () => 'magpie 0.1.1295',
    readModels: async () => modelOutput,
    fetch: (async () => { metadataCalls++; return Response.json({ data: [] }) }) as typeof fetch,
  })
  const matchingCatalog = {
    groups: [{ id: 'claude', name: 'Claude', models: [{ id: 'example-provider/model-one', name: 'Model One', efforts: [] }] }],
    currentModel: null,
    currentEffort: null,
  }
  await metadataService.enrichModelCatalog('claude-code', matchingCatalog)
  await metadataService.enrichModelCatalog('claude-code', matchingCatalog)
  assert.equal(metadataCalls, 1, 'unavailable metadata should not retry on every model-list request')
  now += 5_001
  await metadataService.enrichModelCatalog('claude-code', matchingCatalog)
  assert.equal(metadataCalls, 2, 'failed metadata reads should become retryable')
})

test('不同 Agent 分别确认 Magpie 目录，但共用同一组 Gateway 模型元数据缓存', async () => {
  let now = 1
  const agents: string[] = []
  let metadataCalls = 0
  const service = new MagpieUsageService({
    now: () => now,
    readVersion: async () => 'magpie 0.1.1295',
    readModels: async (agent) => {
      agents.push(agent)
      return [
        'Routing groups',
        'provider/shared-model    Shared Model',
        `${agent} is shown every provider's models · magpie visible ${agent}`,
        'http://127.0.0.1:3425/v1',
      ].join('\n')
    },
    fetch: (async (url) => {
      assert.equal(String(url), 'http://127.0.0.1:3425/v1/models')
      metadataCalls += 1
      return Response.json({ data: [{ id: 'provider/shared-model', display_name: 'Shared Model', context_window: 500000 }] })
    }) as typeof fetch,
  })
  const claudeCatalog = {
    groups: [{ id: 'claude', name: 'Claude', models: [{ id: 'provider/shared-model', name: 'Shared Model', efforts: [] }] }],
    currentModel: null, currentEffort: null,
  }
  const codexCatalog = {
    groups: [{ id: 'codex', name: 'Codex', models: [{ id: 'provider/shared-model', name: 'Shared Model', efforts: [] }] }],
    currentModel: null, currentEffort: null,
  }

  const claude = await service.enrichModelCatalog('claude-code', claudeCatalog)
  const codex = await service.enrichModelCatalog('codex', codexCatalog)
  assert.deepEqual(agents, ['claude', 'codex'], 'a successful Agent-specific CLI footer must not verify another Agent')
  assert.equal(metadataCalls, 1, 'the identical Gateway catalog is fetched only once')
  assert.equal(claude.groups[0]!.models[0]!.source, 'magpie')
  assert.equal(codex.groups[0]!.models[0]!.contextWindow, 500000)

  await service.enrichModelCatalog('claude-code', claudeCatalog)
  await service.enrichModelCatalog('codex', codexCatalog)
  assert.deepEqual(agents, ['claude', 'codex'], 'successful Agent catalogs are cached for the TTL')
  assert.equal(metadataCalls, 1)

  now += 60_001
  await service.enrichModelCatalog('claude-code', claudeCatalog)
  await service.enrichModelCatalog('codex', codexCatalog)
  assert.deepEqual(agents, ['claude', 'codex', 'claude', 'codex'])
  assert.equal(metadataCalls, 2, 'the shared Gateway metadata is refreshed once after expiry')
})

test('Magpie /v1/models 解析上下文、token 限制、模态、推理等级和服务档位', () => {
  const metadata = parseMagpieModelMetadata({
    data: [{
      id: 'auto/gpt-6.1-sol', display_name: 'GPT-6.1 Sol-Auto', owned_by: 'codex',
      context_length: 500000, context_window: 500000,
      max_input_tokens: 500000, max_output_tokens: 128000,
      modalities: { input: ['text', 'image'] }, reasoning: true,
      reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }],
      service_tiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
      capabilities: ['tools', 'vision'],
    }],
  })
  assert.deepEqual(metadata?.get('auto/gpt-6.1-sol'), {
    id: 'auto/gpt-6.1-sol', name: 'GPT-6.1 Sol-Auto', contextWindow: 500000,
    maxInputTokens: 500000, maxOutputTokens: 128000,
    inputModalities: ['text', 'image'], reasoningSupported: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
    capabilities: ['tools', 'vision'], ownedBy: 'codex',
  })
  assert.equal(parseMagpieModelMetadata({ data: [{ id: 'one/provider' }, { id: 'one/provider' }] }), null, 'duplicate IDs are ambiguous')
  assert.equal(parseMagpieModelMetadata({ data: [] }), null, 'empty responses are unavailable')

  const noReasoning = parseMagpieModelMetadata({ data: [{ id: 'provider/model', reasoning: false }] })
  assert.deepEqual(noReasoning?.get('provider/model')?.efforts, [])
})

test('Magpie metadata prefers provider-qualified labels over bare display names', () => {
  const metadata = parseMagpieModelMetadata({ data: [
    { id: 'hl/claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', magpie_label: 'Claude Sonnet 5.5 · hl' },
    { id: 'tlp/claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', magpie_label: 'Claude Sonnet 5.5 · tlp' },
    { id: 'plain/display', display_name: 'Display label', name: 'Fallback label' },
    { id: 'plain/name', name: 'Fallback label' },
  ] })
  assert.equal(metadata?.get('hl/claude-sonnet-5-5')?.name, 'Claude Sonnet 5.5 · hl')
  assert.equal(metadata?.get('tlp/claude-sonnet-5-5')?.name, 'Claude Sonnet 5.5 · tlp')
  assert.equal(metadata?.get('plain/display')?.name, 'Display label')
  assert.equal(metadata?.get('plain/name')?.name, 'Fallback label')
})

test('Magpie /v1/magpie/quotas 只保留安全的提供商配额字段', () => {
  const quotas = parseMagpieQuotas({ data: [{
    provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'account@example.com', plan: 'Free',
    alias: 'Primary', balance: '$12.50', readAt: '2026-10-21T12:00:00Z',
    windows: [{ name: 'Credits', used: 2.5, remaining: 97.5, display: '46.94 / 2300', amount: 46.94, limit: 2300, unit: 'credits', holdsWhy: 'low' }],
    secret: 'must not pass through',
  }] })
  assert.deepEqual(quotas, [{
    provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'account@example.com', plan: 'Free', alias: 'Primary',
    balance: '$12.50', readAt: '2026-10-21T12:00:00Z',
    windows: [{ name: 'Credits', usedPercent: 2.5, remainingPercent: 97.5, resetsAt: null, display: '46.94 / 2300', amount: 46.94, limit: 2300, unit: 'credits', holdsWhy: 'low', startsAt: null, runsOut: null, runsOutAt: null }],
    // 账号级可选项在缺省时归一化为 null，供客户端稳定判断"未提供"。
    error: null,
    until: null,
    renew: null,
    credits: null,
  }])
  assert.doesNotMatch(JSON.stringify(quotas), /must not pass through/u)
  assert.equal(parseMagpieQuotas({ data: [{ provider: 'workbuddy', name: 'WorkBuddy', windows: 'invalid' }] }), null)
})

test('Codex Magpie quotas merge reset-card policies from Web settings', async () => {
  const service = createWebUsageService({
    fetch: (async (url) => {
      const path = new URL(String(url)).pathname
      if (path === '/api/settings') return Response.json({
        codexAutoReset: ['account@example.com'],
        codexAutoResetOnly: { 'account@example.com': 'expiring' },
        codexNoCredits: ['held@example.com'],
      })
      if (path === '/api/usage/quotas') return Response.json({ data: [
        {
          provider: 'codex', name: 'Codex', user: 'account@example.com',
          windows: [{ name: '5 hours', used: 100, remaining: 0 }],
          resets: { count: 2, until: '2026-11-01T00:00:00Z', each: [] },
        },
        {
          provider: 'codex', name: 'Codex', user: 'held@example.com',
          windows: [{ name: '7 days', used: 20, remaining: 80 }],
          resets: { count: 1, until: '2026-11-02T00:00:00Z', each: [] },
        },
      ] })
      return Response.json(usageReply([{ agent: 'codex', id: 'codex-session', input: 2, output: 1 }]))
    }) as typeof fetch,
  })

  const result = await service.read({
    adapterId: 'codex', modelId: 'codex/gpt-5', providerSessionId: 'codex-session',
  })
  assert.deepEqual(result?.quotas.map((quota) => ({
    user: quota.user,
    resetCount: quota.resets?.count,
    autoReset: quota.autoReset,
    useCredits: quota.useCredits,
  })), [
    { user: 'account@example.com', resetCount: 2, autoReset: { week: false, expiring: true }, useCredits: true },
    { user: 'held@example.com', resetCount: 1, autoReset: { week: false, expiring: false }, useCredits: false },
  ])
})

test('Magpie Codex policy writes and reset use fixed authenticated Web API routes', async () => {
  const calls: Array<{ path: string; method?: string; body?: unknown }> = []
  let settings: Record<string, unknown> = {
    codexAutoReset: [],
    codexAutoResetOnly: {},
    codexNoCredits: [],
  }
  const service = createWebUsageService({
    webApi: {
      async requestJson(path, options = {}) {
        calls.push({ path, method: options.method, body: options.body })
        if (path === '/api/settings/codex-auto-reset') {
          const body = options.body as { user: string; on: boolean; when: 'week' | 'expiring' }
          const users = new Set(settings.codexAutoReset as string[])
          const only = { ...(settings.codexAutoResetOnly as Record<string, string>) }
          if (body.on) users.add(body.user.toLocaleLowerCase())
          else users.delete(body.user.toLocaleLowerCase())
          if (body.on && body.when === 'expiring') only[body.user.toLocaleLowerCase()] = 'expiring'
          else delete only[body.user.toLocaleLowerCase()]
          settings = { ...settings, codexAutoReset: [...users], codexAutoResetOnly: only }
          return settings
        }
        if (path === '/api/settings/codex-credits') {
          const body = options.body as { user: string; on: boolean }
          settings = {
            ...settings,
            codexNoCredits: body.on
              ? (settings.codexNoCredits as string[]).filter((user) => user !== body.user.toLocaleLowerCase())
              : [...(settings.codexNoCredits as string[]), body.user.toLocaleLowerCase()],
          }
          return settings
        }
        if (path === '/api/usage/codex-reset') return { code: 'reset' }
        throw new Error(`unexpected path ${path}`)
      },
    },
  })

  assert.deepEqual(await service.updateAccountPolicy({ user: 'account@example.com', policy: 'expiring', enabled: true }), {
    user: 'account@example.com', policy: 'expiring', enabled: true,
  })
  assert.deepEqual(await service.updateAccountPolicy({ user: 'account@example.com', policy: 'credits', enabled: false }), {
    user: 'account@example.com', policy: 'credits', enabled: false,
  })
  assert.deepEqual(await service.resetCodexAccount({ user: 'account@example.com' }), { outcome: 'reset' })
  assert.deepEqual(calls.map(({ path, method, body }) => [path, method, body]), [
    ['/api/settings/codex-auto-reset', 'POST', { user: 'account@example.com', on: true, when: 'expiring' }],
    ['/api/settings/codex-credits', 'POST', { user: 'account@example.com', on: false }],
    ['/api/usage/codex-reset', 'POST', { user: 'account@example.com' }],
  ])
})

test('数量窗口的 remaining 是剩余量而不是百分比', () => {
  // 实测上游：Magpie 的 `used` 永远是 0–100 百分比，而带 amount/limit 的窗口
  // 其 `remaining` 是数量（322.25 / 2400），不能当成百分比读。
  // `remaining` 取一个明显不等于 `100 - used` 的值，否则两种读法会碰巧相等。
  const counted = parseMagpieQuotas([{
    provider: 'workbuddy', name: 'WorkBuddy', user: '白云5',
    windows: [{ name: 'Credits', used: 40, remaining: 2160, display: '1440 / 3600', amount: 1440, limit: 3600, unit: 'credits' }],
  }])
  assert.equal(counted?.[0]?.windows[0]?.usedPercent, 40)
  assert.equal(counted?.[0]?.windows[0]?.remainingPercent, 60, 'the remaining share is derived from used, not read as a count')
  // 只给上限、没有 amount 的窗口同样是数量形式（WorkBuddy AI 的 `0 / 350`）。
  const limited = parseMagpieQuotas([{
    provider: 'workbuddy-ai', name: 'WorkBuddy AI', user: 'account@example.com',
    windows: [{ name: 'Credits', used: 0, remaining: 100, display: '0 / 350', limit: 350, unit: 'credits' }],
  }])
  assert.equal(limited?.[0]?.windows[0]?.remainingPercent, 100)
  // 没有数量的窗口仍按上游给的 remaining 百分比读取。
  const percentOnly = parseMagpieQuotas([{
    provider: 'codex', name: 'Codex', user: 'me@example.com',
    windows: [{ name: '5 hours', used: 3, remaining: 97 }],
  }])
  assert.equal(percentOnly?.[0]?.windows[0]?.remainingPercent, 97)
})

test('只报告钱包余额的窗口不会被读成 100% 剩余', () => {
  // 实测 `magpie accounts --json` 的 TokenRhythm：窗口带占位的 used 0 / remaining 100，
  // 真正的信息只有 `balance` 与 `display`。
  const row = {
    provider: 'tokenrhythm', name: 'TokenRhythm', user: 'API key …MwxQ', balance: '¥16.76',
    windows: [{ name: '余额', used: 0, remaining: 100, display: '赠送 ¥16.76 · 充值 ¥0.00', unit: 'CNY', balance: 16.76195884 }],
  }
  const window = parseMagpieQuotas([row])?.[0]?.windows[0]
  assert.equal(window?.usedPercent, null)
  assert.equal(window?.remainingPercent, null)
  assert.equal(window?.display, '赠送 ¥16.76 · 充值 ¥0.00', 'the upstream breakdown stays available')
  assert.equal(parseMagpieQuotaCards([row])?.[0]?.windows[0]?.remainingPercent, null)
  // 带 limit 的窗口仍然是真正的百分比。
  const counted = parseMagpieQuotas([{ ...row, windows: [{ name: 'Credits', used: 40, remaining: 60, limit: 100, balance: 60 }] }])?.[0]?.windows[0]
  assert.equal(counted?.remainingPercent, 60)
})

test('Magpie metadata enriches exact model matches for DSH and every verified external Agent', async () => {
  const adapters = [
    ['dsh', 'dsh'], ['codex', 'codex'],
    ['claude-code', 'claude'], ['command-code', 'commandcode'], ['kimi', 'kimi'], ['gemini', 'gemini'],
    ['pi', 'pi'], ['opencode', 'opencode'], ['grok', 'grok'], ['mcode', 'minimax-code'],
    ['zcode', 'zcode'], ['codebuddy', 'codebuddy'], ['workbuddy', 'workbuddy'], ['cursor-cli', 'cursor'],
    ['qoder', 'qoder'], ['qoder-cn', 'qoder-cn'], ['antigravity', 'agy'],
  ] as const

  for (const [adapterId, agent] of adapters) {
    const cliModelId = 'example-provider/model-one'
    const modelId = agent === 'commandcode' || agent === 'agy' ? `magpie/${cliModelId}` : cliModelId
    const service = new MagpieUsageService({
      readModels: async (requestedAgent) => [
        'Example provider',
        `${cliModelId}    Model One`,
        `${requestedAgent} is shown every provider's models · magpie visible ${requestedAgent}`,
        'http://127.0.0.1:3425/v1',
      ].join('\n'),
      fetch: (async (url) => {
        assert.equal(String(url), 'http://127.0.0.1:3425/v1/models')
        return Response.json({ data: [{
          id: cliModelId, display_name: 'Magpie Model One', context_window: 500000,
          max_input_tokens: 500000, max_output_tokens: 128000, reasoning: true,
          reasoning_levels: ['low', 'high'], modalities: { input: ['text', 'image'] },
        }] })
      }) as typeof fetch,
    })
    const original = {
      groups: [{ id: agent, name: agent, models: [{ id: modelId, name: 'Original label', efforts: ['old'] }] }],
      currentModel: modelId, currentEffort: 'old',
    }
    const enriched = await service.enrichModelCatalog(adapterId, original)
    const model = enriched.groups[0]!.models[0]!
    assert.equal(model.source, 'magpie', adapterId)
    assert.equal(model.name, 'Magpie Model One', adapterId)
    assert.equal(model.magpieProviderId, 'example-provider', adapterId)
    assert.equal(model.id, modelId, 'provider display never changes selection IDs')
    assert.equal(model.contextWindow, 500000, adapterId)
    assert.equal(model.maxInputTokens, 500000, adapterId)
    assert.equal(model.maxOutputTokens, 128000, adapterId)
    assert.deepEqual(model.inputModalities, ['text', 'image'], adapterId)
    assert.deepEqual(model.efforts, ['low', 'high'], adapterId)
  }
})

test('Magpie metadata uses only exact CLI/API IDs and leaves unsupported catalogs untouched', async () => {
  let gatewayReads = 0
  const service = new MagpieUsageService({
    readModels: async () => [
      'Example provider',
      'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
      "codex is shown every provider's models · magpie visible codex",
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => {
      gatewayReads += 1
      return Response.json({ data: [
        { id: 'auto/gpt-6.1-sol', context_window: 500000, reasoning_levels: ['low', 'high'] },
        { id: 'codex/gpt-6.1-sol', context_window: 500000 },
        { id: 'glorinfo-api-platform/gpt-6.1-sol', context_window: 922000 },
      ] })
    }) as typeof fetch,
  })

  const auto = await service.readModelMetadata('codex', 'auto/gpt-6.1-sol')
  assert.equal(auto?.contextWindow, 500000)
  assert.deepEqual(auto?.efforts, ['low', 'high'])
  assert.equal(await service.readModelMetadata('codex', 'codex/gpt-6.1-sol'), null)
  assert.equal(await service.readModelMetadata('codex', 'glorinfo-api-platform/gpt-6.1-sol'), null)
  assert.equal(gatewayReads, 1)

  const ordinary = {
    groups: [{ id: 'claude', name: 'Claude', models: [{ id: 'example-provider/not-listed', name: 'Normal', efforts: [] }] }],
    currentModel: null, currentEffort: null,
  }
  const untouched = await service.enrichModelCatalog('claude-code', ordinary)
  assert.equal(untouched, ordinary)
  assert.equal(gatewayReads, 1, 'non-Magpie model rows never trigger a second request')

  const exactCatalog = await service.enrichModelCatalog('codex', {
    groups: [{ id: 'codex', name: 'Codex', models: [
      { id: 'auto/gpt-6.1-sol', name: 'Original auto', efforts: [] },
      { id: 'codex/gpt-6.1-sol', name: 'Codex native', efforts: [] },
      { id: 'glorinfo-api-platform/gpt-6.1-sol', name: 'Other provider', efforts: [] },
    ] }], currentModel: null, currentEffort: null,
  })
  assert.deepEqual(exactCatalog.groups[0]!.models.map((model) => model.source), ['magpie', undefined, undefined])
})

test('Codex catalog includes verified Magpie-only models missing from model/list', async () => {
  const service = new MagpieUsageService({
    readModels: async () => [
      'Routing groups',
      'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
      'sub2api/deepseek-v4.1-flash    DeepSeek V4.1 Flash',
      'workbuddy/another-model    WorkBuddy Model',
      "codex is shown every provider's models · magpie visible codex",
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async (url) => {
      assert.equal(String(url), 'http://127.0.0.1:3425/v1/models')
      return Response.json({ data: [
        { id: 'auto/gpt-6.1-sol', display_name: 'GPT-6.1 Sol-Auto', context_window: 500000, reasoning_levels: ['low', 'high'] },
        { id: 'sub2api/deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash', context_window: 1048576, reasoning_levels: ['low', 'high', 'max'] },
      ] })
    }) as typeof fetch,
  })
  const catalog = await service.enrichModelCatalog('codex', {
    groups: [{ id: 'codex', name: 'Codex', models: [
      { id: 'provider-default', name: 'Follow Codex default', efforts: [] },
      { id: 'gpt-5.4', name: 'gpt-5.4', efforts: ['low', 'high'] },
    ] }],
    currentModel: 'gpt-5.4', currentEffort: 'high',
  })

  const models = catalog.groups[0]!.models
  assert.deepEqual(models.map((model) => model.id), [
    'provider-default', 'gpt-5.4', 'auto/gpt-6.1-sol', 'sub2api/deepseek-v4.1-flash', 'workbuddy/another-model',
  ])
  assert.equal(models[1]!.source, undefined, 'native Codex choices remain native')
  assert.equal(models[2]!.name, 'GPT-6.1 Sol-Auto')
  assert.equal(models[2]!.contextWindow, 500000)
  assert.deepEqual(models[2]!.efforts, ['low', 'high'])
  assert.equal(models[3]!.contextWindow, 1048576)
  assert.deepEqual(models[3]!.efforts, ['low', 'high', 'max'])
  assert.equal(models[4]!.name, 'WorkBuddy Model', 'CLI label remains available if Gateway metadata omits a row')
  assert.deepEqual(catalog.groups[0]!.models.at(-1), {
    id: 'workbuddy/another-model', name: 'WorkBuddy Model', efforts: [], source: 'magpie', magpieProviderId: 'workbuddy',
  })
  assert.equal(catalog.currentModel, 'gpt-5.4')
  assert.equal(catalog.currentEffort, 'high')

  const alreadyListed = await service.enrichModelCatalog('codex', {
    groups: [{ id: 'codex', name: 'Codex', models: [
      { id: 'auto/gpt-6.1-sol', name: 'Existing Magpie model', efforts: [] },
    ] }],
    currentModel: 'auto/gpt-6.1-sol', currentEffort: null,
  })
  assert.equal(alreadyListed.groups[0]!.models.filter((model) => model.id === 'auto/gpt-6.1-sol').length, 1)

  const unavailableMagpie = new MagpieUsageService({ readModels: async () => null })
  const original = { groups: [{ id: 'codex', name: 'Codex', models: [{ id: 'gpt-5.4', name: 'gpt-5.4', efforts: [] }] }], currentModel: 'gpt-5.4', currentEffort: null }
  assert.equal(await unavailableMagpie.enrichModelCatalog('codex', original), original)
})

test('Magpie metadata joins unique display names when Agent model IDs differ', async () => {
  let metadataReads = 0
  const service = new MagpieUsageService({
    readModels: async () => [
      'Routing groups',
      'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
      'auto/deepseek-v4.1-flash    Deepseek-V4.1-Flash-Auto',
      "codex is shown every provider's models · magpie visible codex",
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async (url) => {
      assert.equal(String(url), 'http://127.0.0.1:3425/v1/models')
      metadataReads += 1
      return Response.json({ data: [
        { id: 'auto/gpt-6.1-sol', display_name: 'GPT-6.1 Sol-Auto', context_window: 500000, max_input_tokens: 500000, max_output_tokens: 128000, reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        { id: 'auto/deepseek-v4.1-flash', display_name: 'Deepseek-V4.1-Flash-Auto', context_window: 1048576, reasoning_levels: ['low', 'high', 'max'] },
      ] })
    }) as typeof fetch,
  })
  const catalog = await service.enrichModelCatalog('codex', {
    groups: [{ id: 'codex', name: 'Codex', models: [
      { id: 'native/sol-auto', name: 'GPT-6.1 Sol-Auto', efforts: [] },
      { id: 'native/deepseek-auto', name: 'Deepseek-V4.1-Flash-Auto', efforts: [] },
      { id: 'native/unknown', name: 'Unlisted model', efforts: [] },
    ] }], currentModel: null, currentEffort: null,
  })
  const models = catalog.groups[0]!.models
  assert.equal(metadataReads, 1)
  assert.equal(models[0]!.source, 'magpie')
  assert.equal(models[0]!.contextWindow, 500000)
  assert.equal(models[0]!.maxInputTokens, 500000)
  assert.deepEqual(models[0]!.efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  assert.equal(models[1]!.source, 'magpie')
  assert.equal(models[1]!.contextWindow, 1048576)
  assert.deepEqual(models[1]!.efforts, ['low', 'high', 'max'])
  assert.equal(models[2]!.source, undefined)
})

test('Magpie display-name aliases enrich supported Agent catalogs', async () => {
  const adapters = [
    ['dsh', 'dsh'], ['codex', 'codex'], ['claude-code', 'claude'], ['command-code', 'commandcode'],
    ['kimi', 'kimi'], ['gemini', 'gemini'], ['pi', 'pi'], ['opencode', 'opencode'], ['grok', 'grok'],
    ['mcode', 'minimax-code'], ['zcode', 'zcode'], ['codebuddy', 'codebuddy'], ['workbuddy', 'workbuddy'],
    ['cursor-cli', 'cursor'], ['qoder', 'qoder'], ['qoder-cn', 'qoder-cn'],
  ] as const
  for (const [adapterId, agent] of adapters) {
    const service = new MagpieUsageService({
      readModels: async (requestedAgent) => [
        'Routing groups', 'provider/magpie-model    Magpie Model',
        `${requestedAgent} is shown every provider's models · magpie visible ${requestedAgent}`,
        'http://127.0.0.1:3425/v1',
      ].join('\n'),
      fetch: (async () => Response.json({ data: [{
        id: 'provider/magpie-model', display_name: 'Magpie Model', context_window: 500000,
        reasoning_levels: ['low', 'high'],
      }] })) as typeof fetch,
    })
    const result = await service.enrichModelCatalog(adapterId, {
      groups: [{ id: agent, name: agent, models: [{ id: `native/${agent}/model`, name: 'Magpie Model', efforts: [] }] }],
      currentModel: null, currentEffort: null,
    })
    const model = result.groups[0]!.models[0]!
    assert.equal(model.source, 'magpie', adapterId)
    assert.equal(model.magpieProviderId, 'provider', 'aliases use the verified Magpie ID, not the native ID')
    assert.equal(model.contextWindow, 500000, adapterId)
    assert.deepEqual(model.efforts, ['low', 'high'], adapterId)
  }
})

test('Antigravity native Gemini names do not inherit metadata from the same-name Magpie route', async () => {
  const service = new MagpieUsageService({
    readModels: async () => [
      'Routing groups',
      'tlp/gemini-3.8-flash    Gemini 3.8 Flash',
      'tlp/gemini-4-argon    Gemini 4 Argon',
      "agy is shown every provider's models · magpie visible agy",
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => Response.json({ data: [
      { id: 'tlp/gemini-3.8-flash', display_name: 'Gemini 3.8 Flash · tlp', reasoning_levels: ['low', 'high'], context_window: 500000 },
      { id: 'tlp/gemini-4-argon', display_name: 'Gemini 4 Argon · tlp', reasoning_levels: ['low', 'high'], context_window: 500000 },
    ] })) as typeof fetch,
  })
  const nativeModels = [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-argon', name: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high'] },
  ]
  // The native names are not Magpie aliases, even if no prefixed choice is present.
  for (const withMagpieRoutes of [false, true]) {
    const models = [...nativeModels, ...(withMagpieRoutes ? nativeModels.map(model => ({ ...model, id: `magpie/tlp/${model.id}` })) : [])]
    const original = { groups: [{ id: 'antigravity', name: 'Antigravity', models }], currentModel: 'gemini-3.8-flash', currentEffort: 'medium' }
    const result = await service.enrichModelCatalog('antigravity', original)
    assert.equal(result.currentModel, original.currentModel)
    assert.equal(result.currentEffort, original.currentEffort)
    assert.deepEqual(result.groups[0]!.models.map(model => model.id), models.map(model => model.id))
    for (const [index, native] of nativeModels.entries()) {
      assert.equal(result.groups[0]!.models[index], native, 'native labels, efforts, source and context must stay unchanged')
      assert.equal(await service.readModelMetadata('antigravity', native.id), null)
      if (withMagpieRoutes) {
        const routed = result.groups[0]!.models[index + nativeModels.length]!
        assert.equal(routed.source, 'magpie')
        assert.equal(routed.magpieProviderId, 'tlp')
        assert.equal(routed.name, `${native.name} · tlp`)
        assert.deepEqual(routed.efforts, ['low', 'high'])
      }
    }
  }
})

test('Magpie enriches ID-only CLI rows from the exact /v1/models record', async () => {
  const service = new MagpieUsageService({
    readModels: async () => [
      'Routing groups', 'sub2api/deepseek-v4.1-flash',
      "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => Response.json({ data: [{
      id: 'sub2api/deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash',
      context_window: 1048576, max_input_tokens: 1048576, max_output_tokens: 65536,
      reasoning_levels: [],
    }] })) as typeof fetch,
  })

  const metadata = await service.readModelMetadata('claude-code', 'sub2api/deepseek-v4.1-flash')
  assert.equal(metadata?.contextWindow, 1048576)
  assert.deepEqual(metadata?.efforts, [])

  const catalog = await service.enrichModelCatalog('claude-code', {
    groups: [{ id: 'claude', name: 'Claude', models: [{
      id: 'sub2api/deepseek-v4.1-flash', name: 'Original label', efforts: ['stale'],
    }] }], currentModel: null, currentEffort: null,
  })
  const model = catalog.groups[0]!.models[0]!
  assert.equal(model.source, 'magpie')
  assert.equal(model.name, 'DeepSeek V4.1 Flash')
  assert.equal(model.contextWindow, 1048576)
  assert.equal(model.maxInputTokens, 1048576)
  assert.deepEqual(model.efforts, [])
})

test('Magpie 标记依赖准确的 Agent 目录匹配，不因 Gateway 元数据不可用而丢失', async () => {
  const service = new MagpieUsageService({
    readModels: async () => [
      'Example provider', 'example-provider/model-one    Model One',
      "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => { throw new Error('gateway unavailable') }) as typeof fetch,
  })
  const catalog = await service.enrichModelCatalog('claude-code', {
    groups: [{ id: 'claude', name: 'Claude', models: [
      { id: 'example-provider/model-one', name: 'Model One', efforts: ['low', 'high'] },
      { id: 'example-provider/model-not-listed', name: 'Ordinary', efforts: [] },
    ] }], currentModel: null, currentEffort: null,
  })
  assert.deepEqual(catalog.groups[0]!.models.map((model) => model.source), ['magpie', undefined])
  assert.equal(catalog.groups[0]!.models[0]!.magpieProviderId, 'example-provider', 'provider display survives Gateway failure')
  assert.equal(catalog.groups[0]!.models[1]!.magpieProviderId, undefined)
  assert.deepEqual(catalog.groups[0]!.models[0]!.efforts, ['low', 'high'])
})

test('Magpie provider labels distinguish equal model names without guessing automatic routes or model owners', async () => {
  const service = new MagpieUsageService({
    readModels: async () => [
      'Providers',
      'tlp/shared-model    Shared Model',
      'hl/shared-model    Shared Model',
      'auto/shared-model    Automatic Model',
      'group/shared-route    Routing Group',
      "claude is shown every provider's models", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => Response.json({ data: [
      { id: 'tlp/shared-model', display_name: 'Shared Model', owned_by: 'openai' },
      { id: 'hl/shared-model', display_name: 'Shared Model', owned_by: 'openai' },
      { id: 'auto/shared-model', display_name: 'Automatic Model', owned_by: 'openai' },
      { id: 'group/shared-route', display_name: 'Routing Group', owned_by: 'openai' },
    ] })) as typeof fetch,
  })
  const original = {
    groups: [{ id: 'claude', name: 'Claude', models: [
      { id: 'tlp/shared-model', name: 'Original TLP label', efforts: ['high'] },
      { id: 'hl/shared-model', name: 'Original HL label', efforts: ['low'] },
      { id: 'auto/shared-model', name: 'Automatic Model', efforts: [] },
      { id: 'group/shared-route', name: 'Routing Group', efforts: [] },
      { id: 'ordinary/shared-model', name: 'Ordinary Model', efforts: [] },
    ] }], currentModel: 'tlp/shared-model', currentEffort: 'high',
  }
  const result = await service.enrichModelCatalog('claude-code', original)
  const models = result.groups[0]!.models
  assert.deepEqual(models.map((model) => model.magpieProviderId), ['tlp', 'hl', undefined, undefined, undefined])
  assert.deepEqual(models.slice(0, 2).map((model) => model.name), ['Shared Model', 'Shared Model'])
  assert.deepEqual(models.map((model) => model.id), original.groups[0]!.models.map((model) => model.id))
  assert.equal(models[4], original.groups[0]!.models[4], 'ordinary models remain untouched')
  assert.equal(result.currentModel, original.currentModel)
  assert.equal(result.currentEffort, original.currentEffort)
  const refreshed = await service.enrichModelCatalog('claude-code', result)
  assert.deepEqual(refreshed, result, 'refreshing does not accumulate provider text in model names')
})

test('Magpie reasoning false clears stale levels, while missing fields retain Agent metadata', async () => {
  const service = new MagpieUsageService({
    readModels: async () => [
      'Example provider', 'provider/no-reasoning    No Reasoning', 'provider/partial    Partial',
      "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async () => Response.json({ data: [
      { id: 'provider/no-reasoning', reasoning: false },
      { id: 'provider/partial', context_window: 256000 },
    ] })) as typeof fetch,
  })
  const original = {
    groups: [{ id: 'claude', name: 'Claude', models: [
      { id: 'provider/no-reasoning', name: 'No Reasoning', efforts: ['high'] },
      { id: 'provider/partial', name: 'Partial', efforts: ['low', 'high'], maxOutputTokens: 32000 },
    ] }], currentModel: null, currentEffort: null,
  }
  const enriched = await service.enrichModelCatalog('claude-code', original)
  assert.deepEqual(enriched.groups[0]!.models[0]!.efforts, [])
  assert.equal(enriched.groups[0]!.models[1]!.contextWindow, 256000)
  assert.equal(enriched.groups[0]!.models[1]!.maxOutputTokens, 32000)
  assert.deepEqual(enriched.groups[0]!.models[1]!.efforts, ['low', 'high'])
})

test('Magpie compact usage reads only Web API usage and exact session ledger data', async () => {
  const calls: Array<{ url: string; method: string }> = []
  const fetcher = (async (input, init) => {
    const url = new URL(String(input))
    calls.push({ url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET' })
    if (url.pathname === '/api/usage/requests') return Response.json({ rows: [{
      route_id: 7, t: '2026-10-20T11:59:00Z', agent: 'claude', session: 'agent-session-1',
      req: 'example-provider/model-one', provider: 'example-provider', providerAccount: 'primary',
      model: 'example-provider/model-one', served: 'example-provider/model-one', effort: 'high', status: 200,
    }] })
    if (url.pathname === '/api/usage/quotas') return Response.json({ data: [{ provider: 'example-provider', name: 'Example Provider', user: 'primary', windows: [] }] })
    return Response.json(usageReply())
  }) as typeof fetch
  const service = new MagpieUsageService({
    readModels: async () => { throw new Error('compact usage must not call Magpie CLI') },
    readVersion: async () => { throw new Error('compact usage must not check Magpie CLI version') },
    now: () => Date.parse('2026-10-20T12:00:00.000Z'),
    webApi: fakeMagpieWebApi(fetcher),
  })

  const result = await service.read({ adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, undefined, true)
  assert.deepEqual(calls.map((call) => call.url), [
    '/api/usage?period=today',
    '/api/usage?period=all',
    '/api/usage/quotas',
    '/api/usage/requests?period=all&offset=0&limit=100&q=agent-session-1',
  ])
  assert.ok(calls.every((call) => call.method === 'GET'))
  assert.equal(result?.usageStatus, 'available')
  assert.deepEqual(result?.aggregate, { calls: 3, errors: 1, inputTokens: 300, outputTokens: 90, cacheReadTokens: 20, cacheWriteTokens: 8, costUsd: 0.0325 })
  assert.deepEqual(result?.session, { id: 'agent-session-1', agent: 'claude', calls: null, errors: null, inputTokens: 120, outputTokens: 30, cacheReadTokens: 12, cacheWriteTokens: 4, costUsd: 0.0125 })
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.route?.asked, 'example-provider/model-one')
  assert.equal(result?.route?.routeId, 7)
  assert.equal(result?.upstreamProvider, 'example-provider')
  assert.deepEqual(result?.upstreamProviders, ['example-provider'])
  // 路由精确指向 primary，因此该账号被标记为本会话正在使用的账号。
  assert.deepEqual(result?.quotas, [{
    provider: 'example-provider', name: 'Example Provider', kind: null, user: 'primary', plan: null, alias: null, balance: null, readAt: null,
    windows: [], active: true, error: null, until: null, renew: null, credits: null,
  }])
  assert.doesNotMatch(JSON.stringify(result), /Bearer|Authorization|prompt|response body/u)
})

test('Magpie compact usage preserves counted cache totals beside unknown-cache calls', async () => {
  for (const [marker, expectedAggregate, expectedSession] of [
    [
      { cache_unknown: 120, cache_unknown_calls: 1 },
      { cacheReadTokens: 20, cacheWriteTokens: 8, cacheUnknownTokens: 120, cacheUnknownCalls: 1 },
      { cacheReadTokens: null, cacheWriteTokens: null, cacheUnknownTokens: 120, cacheUnknownCalls: 1 },
    ],
    [
      { cache_unknown: true },
      { cacheReadTokens: null, cacheWriteTokens: null, cacheUnknownTokens: null, cacheUnknownCalls: null },
      { cacheReadTokens: null, cacheWriteTokens: null, cacheUnknownTokens: null, cacheUnknownCalls: null },
    ],
    [
      { cache_unknown_calls: 1 },
      { cacheReadTokens: null, cacheWriteTokens: null, cacheUnknownTokens: null, cacheUnknownCalls: 1 },
      { cacheReadTokens: null, cacheWriteTokens: null, cacheUnknownTokens: null, cacheUnknownCalls: 1 },
    ],
  ] as const) {
    const service = createWebUsageService({
      fetch: (async (input) => {
        if (new URL(String(input)).pathname === '/api/usage/quotas') return Response.json({ data: [] })
        return Response.json({
          ...usageReply([{ agent: 'claude', id: 'agent-session-1', input: 120, output: 30,
            cache_read: 0, cache_write: 0, cost: 0.0125, ...marker }]),
          ...marker,
        })
      }) as typeof fetch,
    })
    const result = await service.read({ adapterId: 'claude-code', modelId: 'kiro/claude-opus-5.5', providerSessionId: 'agent-session-1' })
    assert.equal(result?.usageStatus, 'available')
    assert.equal(result?.aggregate?.inputTokens, 300)
    assert.equal(result?.aggregate?.costUsd, 0.0325)
    assert.deepEqual({
      cacheReadTokens: result?.aggregate?.cacheReadTokens,
      cacheWriteTokens: result?.aggregate?.cacheWriteTokens,
      cacheUnknownTokens: result?.aggregate?.cacheUnknownTokens ?? null,
      cacheUnknownCalls: result?.aggregate?.cacheUnknownCalls ?? null,
    }, expectedAggregate)
    assert.equal(result?.session?.inputTokens, 120)
    assert.deepEqual({
      cacheReadTokens: result?.session?.cacheReadTokens,
      cacheWriteTokens: result?.session?.cacheWriteTokens,
      cacheUnknownTokens: result?.session?.cacheUnknownTokens ?? null,
      cacheUnknownCalls: result?.session?.cacheUnknownCalls ?? null,
    }, expectedSession)
  }
})

test('Magpie compact usage retains an explicitly reported zero cache breakdown', async () => {
  const service = createWebUsageService({
    fetch: (async (input) => {
      if (new URL(String(input)).pathname === '/api/usage/quotas') return Response.json({ data: [] })
      return Response.json({ ...usageReply([{ agent: 'claude', id: 'agent-session-1', input: 120, output: 30,
        cache_read: 0, cache_write: 0, cache_unknown: false, cache_unknown_calls: 0 }]),
        cache_read: 0, cache_write: 0, cache_unknown: 0, cache_unknown_calls: 0 })
    }) as typeof fetch,
  })
  const result = await service.read({ adapterId: 'claude-code', modelId: 'kiro/claude-opus-5.5', providerSessionId: 'agent-session-1' })
  assert.equal(result?.aggregate?.cacheReadTokens, 0)
  assert.equal(result?.aggregate?.cacheWriteTokens, 0)
  assert.equal(result?.session?.cacheReadTokens, 0)
  assert.equal(result?.session?.cacheWriteTokens, 0)
})

test('Magpie session cache fields fall back to exact request rows when the summary omits them', async () => {
  const sessionId = 'claude-cache-session'
  const paths: string[] = []
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      paths.push(path)
      if (path === '/api/usage/quotas') return []
      if (path === '/api/usage?period=today') return {
        calls: 1, input: 24_258, output: 462, cache_read: 112_700_000, cache_write: 0, cost: 0.05,
        sessions: [],
      }
      if (path === '/api/usage?period=all') return {
        calls: 1, input: 24_258, output: 462, cost: 0.05,
        sessions: [{ id: sessionId, agent: 'claude', calls: 1, input: 24_258, output: 462, cost: 0.05 }],
      }
      if (path.startsWith('/api/usage/requests?')) return { total: 1, rows: [{
        route_id: 1, t: '2026-11-08T01:51:00Z', agent: 'claude', session: sessionId,
        provider: 'example-provider', req: 'example-provider/model-one',
        in: 24_258, out: 462, cache_read: 112_700_000, cache_write: 0, status: 200,
      }] }
      throw new Error(`Unexpected Magpie Web API path: ${path}`)
    } },
  })

  const result = await service.read({
    adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: sessionId,
  }, undefined, true)
  assert.deepEqual(result?.session, {
    id: sessionId, agent: 'claude', calls: 1, errors: null, inputTokens: 24_258, outputTokens: 462,
    cacheReadTokens: 112_700_000, cacheWriteTokens: 0, costUsd: 0.05,
  })
  assert.equal(paths.at(-1), `/api/usage/requests?period=all&offset=0&limit=100&q=${sessionId}`)
})

test('Magpie session usage includes earlier dates while gateway usage stays daily', async () => {
  for (const activeToday of [true, false]) {
    const paths: string[] = []
    const sessionId = 'multi-day-session'
    const service = new MagpieUsageService({
      now: () => Date.parse('2026-10-25T12:00:00Z'),
      webApi: { async requestJson(path) {
        paths.push(path)
        if (path === '/api/usage?period=today') return {
          calls: 9, input: 900, output: 90, cost: 0.9,
          sessions: activeToday ? [{ id: sessionId, agent: 'dsh', calls: 1, input: 100, output: 10, cost: 0.1 }] : [],
        }
        if (path === '/api/usage?period=all') return {
          calls: 99, input: 9900, output: 990, cost: 9.9,
          sessions: [
            { id: sessionId, agent: 'dsh', calls: 3, input: 600, output: 60, cost: 0.6 },
            { id: 'another-session', agent: 'dsh', calls: 96, input: 9300, output: 930, cost: 9.3 },
          ],
        }
        if (path === '/api/usage/quotas') return []
        if (path.startsWith('/api/usage/requests?')) {
          const url = new URL(path, 'http://127.0.0.1:3430')
          assert.equal(url.searchParams.get('period'), 'all', 'route lookup must also include older requests')
          assert.equal(url.searchParams.get('q'), sessionId)
          return { rows: [{
            route_id: 3, t: activeToday ? '2026-10-25T10:00:00Z' : '2026-10-24T10:00:00Z',
            agent: 'dsh', session: sessionId, provider: 'example-provider', req: 'example-provider/model-one',
            served: 'example-provider/model-one', status: 200,
          }] }
        }
        throw new Error(`Unexpected Magpie Web API path: ${path}`)
      } },
    })

    const result = await service.read({ adapterId: 'dsh', modelId: 'example-provider/model-one' }, undefined, true, sessionId)
    assert.ok(result, 'a session without requests today must still have lifetime usage')
    assert.equal(result.aggregate?.calls, 9, 'gateway totals retain their daily scope')
    assert.equal(result.session?.calls, 3)
    assert.equal(result.session?.inputTokens, 600)
    assert.equal(result.session?.outputTokens, 60)
    assert.equal(result.session?.costUsd, 0.6)
    assert.equal(result.route?.routeId, 3)
    assert.ok(paths.includes('/api/usage?period=all'))
  }
})

test('confirmed Magpie sessions retain gateway totals before an exact session ledger row exists', async () => {
  const paths: string[] = []
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      paths.push(path)
      if (path === '/api/usage/quotas') return []
      return usageReply([{ agent: 'dsh', id: 'another-session', input: 12, output: 3 }])
    } },
  })
  for (const adapterId of ['dsh', 'codex']) {
    const result = await service.read({ adapterId, modelId: 'auto/model-one' },
      undefined, true, 'new-dsh-session', { allowPendingSession: true })
    assert.equal(result?.usageStatus, 'available')
    assert.equal(result?.aggregate?.calls, 3)
    assert.equal(result?.session, null, 'gateway totals must never be presented as this session usage')
    assert.equal(result?.sessionId, adapterId === 'dsh' ? 'new-dsh-session' : null)
    assert.equal(result?.routeStatus, 'session-unavailable')
    assert.deepEqual(result?.quotas, [])
  }
  assert.equal(paths.some(path => path.startsWith('/api/usage/requests')), false)
})

test('confirmed Codex Magpie usage matches native session tags and preserves legacy provider bindings', async () => {
  for (const [ledgerId, providerSessionId] of [
    ['native-codex', 'codex-thread'],
    ['native-codex', undefined],
    ['codex-thread', 'codex-thread'],
  ]) {
    const service = new MagpieUsageService({
      webApi: { async requestJson(path) {
        if (path === '/api/usage/quotas') return []
        if (path.startsWith('/api/usage/requests')) {
          assert.equal(new URL(path, 'http://127.0.0.1').searchParams.get('q'), ledgerId)
          return { rows: [] }
        }
        return usageReply([
          { agent: 'codex', id: ledgerId, calls: 1, input: 18_000, output: 200 },
          { agent: 'dsh', id: ledgerId, calls: 999, input: 999_999 },
        ])
      } },
    })
    const result = await service.read({
      adapterId: 'codex', modelId: 'auto/model-one', providerSessionId,
    }, undefined, true, 'native-codex', { allowPendingSession: true })
    assert.equal(result?.session?.id, ledgerId)
    assert.equal(result?.session?.calls, 1)
    assert.equal(result?.session?.inputTokens, 18_000)
    assert.equal(result?.requestSessionId, ledgerId)
    assert.equal(result?.sessionId, providerSessionId ?? ledgerId)
  }
})

test('confirmed Antigravity Magpie usage matches native session tags and preserves AGY bindings', async () => {
  for (const [ledgerId, providerSessionId] of [
    ['native-agy', 'agy-conversation'],
    ['native-agy', undefined],
    ['agy-conversation', 'agy-conversation'],
  ] as const) {
    const service = new MagpieUsageService({
      webApi: { async requestJson(path) {
        if (path === '/api/usage/quotas') return []
        if (path.startsWith('/api/usage/requests')) {
          assert.equal(new URL(path, 'http://127.0.0.1').searchParams.get('q'), ledgerId)
          return { rows: [] }
        }
        return usageReply([
          { agent: 'agy', id: ledgerId, calls: 1, input: 18_000, output: 200 },
          { agent: 'dsh', id: ledgerId, calls: 999, input: 999_999 },
        ])
      } },
    })
    const result = await service.read({
      adapterId: 'antigravity', modelId: 'magpie/provider/model-one', providerSessionId,
    }, undefined, true, 'native-agy', { allowPendingSession: true })
    assert.equal(result?.session?.id, ledgerId)
    assert.equal(result?.session?.calls, 1)
    assert.equal(result?.session?.inputTokens, 18_000)
    assert.equal(result?.requestSessionId, ledgerId)
    assert.equal(result?.sessionId, providerSessionId ?? ledgerId)
  }
})

test('Antigravity Magpie usage falls back to exact request rows when the session summary is missing', async () => {
  const paths: string[] = []
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      paths.push(path)
      if (path === '/api/usage/quotas') return []
      if (path === '/api/usage?period=today' || path === '/api/usage?period=all') {
        return { calls: 1, input: 11_270, output: 228, cost: 0.02, sessions: [] }
      }
      const query = new URL(path, 'http://127.0.0.1').searchParams.get('q')
      if (query === 'native-agy') return { rows: [] }
      if (query === 'agy-conversation') return {
        rows: [{
          route_id: 1, agent: 'agy', session: 'agy-conversation',
          provider: 'antigravity-bridge', req: 'antigravity-bridge/gemini-4-hydrogen',
          in: 11_270, out: 228, cost: 0.02, status: 200,
        }],
      }
      throw new Error(`unexpected Magpie request query: ${query}`)
    } },
  })

  const result = await service.read({
    adapterId: 'antigravity',
    modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen',
    providerSessionId: 'agy-conversation',
  }, undefined, false, 'native-agy')

  assert.equal(result?.session?.id, 'agy-conversation')
  assert.equal(result?.session?.calls, 1)
  assert.equal(result?.session?.inputTokens, 11_270)
  assert.equal(result?.session?.outputTokens, 228)
  assert.deepEqual(paths.filter((path) => path.includes('/api/usage/requests')).map((path) => new URL(path, 'http://127.0.0.1').searchParams.get('q')), [
    'native-agy', 'agy-conversation',
  ])
})

test('Antigravity Magpie route refresh reuses the exact ledger row for quota matching', async () => {
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      if (path === '/api/usage/quotas') return [{
        provider: 'antigravity-bridge', name: 'Antigravity Bridge', user: null,
        windows: [{ name: 'Session', remaining: 80 }],
      }]
      if (path === '/api/usage?period=today' || path === '/api/usage?period=all') {
        return { calls: 1, input: 11_270, output: 228, cost: 0.02, sessions: [] }
      }
      const query = new URL(path, 'http://127.0.0.1').searchParams.get('q')
      if (query === 'native-agy') return { rows: [] }
      if (query === 'agy-conversation') return {
        data: { rows: [{
          route_id: 1, t: '2026-11-15T15:40:00Z', agent: 'agy', session: 'agy-conversation',
          provider: 'antigravity-bridge', req: 'antigravity-bridge/gemini-4-hydrogen',
          model: 'gemini-4-hydrogen', served: 'gemini-4-hydrogen',
          in: 11_270, out: 228, cost: 0.02, status: 200,
        }] },
      }
      throw new Error(`unexpected Magpie request query: ${query}`)
    } },
  })

  const result = await service.read({
    adapterId: 'antigravity',
    modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen',
    providerSessionId: 'agy-conversation',
  }, undefined, true, 'native-agy')

  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.route?.model, 'antigravity-bridge/gemini-4-hydrogen')
  assert.equal(result?.upstreamProvider, 'antigravity-bridge')
  assert.deepEqual(result?.upstreamProviders, ['antigravity-bridge'])
  assert.deepEqual(result?.quotas.map((quota) => quota.provider), ['antigravity-bridge'])
})

test('Antigravity route lookup checks the provider identity when the summary uses the native DSH identity', async () => {
  const queried: string[] = []
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      if (path === '/api/usage/quotas') return [{
        provider: 'antigravity-bridge', name: 'Antigravity Bridge', user: null,
        windows: [{ name: 'Session', remaining: 80 }],
      }]
      if (path === '/api/usage?period=today' || path === '/api/usage?period=all') {
        return {
          calls: 1, input: 11_270, output: 228, cost: 0.02,
          sessions: [{ agent: 'agy', id: 'native-agy', calls: 1, input: 11_270, output: 228 }],
        }
      }
      const query = new URL(path, 'http://127.0.0.1').searchParams.get('q')!
      queried.push(query)
      if (query === 'native-agy') return { rows: [] }
      if (query === 'agy-conversation') return {
        rows: [{
          route_id: 1, t: '2026-11-15T15:40:00Z', agent: 'agy', session: 'agy-conversation',
          provider: 'antigravity-bridge', req: 'antigravity-bridge/gemini-4-hydrogen',
          model: 'gemini-4-hydrogen', served: 'gemini-4-hydrogen',
          in: 11_270, out: 228, cost: 0.02, status: 200,
        }],
      }
      throw new Error(`unexpected Magpie request query: ${query}`)
    } },
  })

  const result = await service.read({
    adapterId: 'antigravity',
    modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen',
    providerSessionId: 'agy-conversation',
  }, undefined, true, 'native-agy')

  assert.equal(result?.session?.id, 'native-agy')
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.upstreamProvider, 'antigravity-bridge')
  assert.deepEqual(queried, ['native-agy', 'agy-conversation'])
})

test('Antigravity route lookup ignores session-log rows so they cannot replace the upstream provider or hide its quota', async () => {
  const logRow = {
    route_id: 0, t: '2026-11-15T14:18:17Z', agent: 'agy', session: 'agy-conversation',
    provider: 'session-unknown', model: '', source: 'log', status: 0, in: 838,
  }
  const gatewayRow = {
    route_id: 1, t: '2026-11-15T15:40:00Z', agent: 'agy', session: 'agy-conversation',
    provider: 'antigravity-bridge', req: 'antigravity-bridge/gemini-4-hydrogen',
    model: 'gemini-4-hydrogen', served: 'gemini-4-hydrogen', in: 11_270, out: 228, cost: 0.02, status: 200,
  }
  for (const rows of [[logRow], [logRow, gatewayRow]]) {
    const service = new MagpieUsageService({
      webApi: { async requestJson(path) {
        if (path === '/api/usage/quotas') return [{
          provider: 'antigravity-bridge', name: 'Antigravity Bridge', user: null,
          windows: [{ name: 'Session', remaining: 78 }],
        }]
        if (path === '/api/usage?period=today' || path === '/api/usage?period=all') {
          return {
            calls: 1, input: 11_270, output: 228, cost: 0.02,
            sessions: [{ agent: 'agy', id: 'native-agy', calls: 1, input: 11_270, output: 228 }],
          }
        }
        const query = new URL(path, 'http://127.0.0.1').searchParams.get('q')
        return { rows: query === 'agy-conversation' ? rows : [] }
      } },
    })

    const result = await service.read({
      adapterId: 'antigravity',
      modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen',
      providerSessionId: 'agy-conversation',
    }, undefined, true, 'native-agy')

    assert.equal(result?.upstreamProvider, 'antigravity-bridge')
    assert.deepEqual(result?.upstreamProviders, ['antigravity-bridge'])
    assert.deepEqual(result?.quotas.map((quota) => quota.provider), ['antigravity-bridge'])
    assert.equal(result?.routeStatus, rows.length === 1 ? 'no-route' : 'available')
    assert.equal(result?.route?.model ?? null, rows.length === 1 ? null : 'antigravity-bridge/gemini-4-hydrogen')
  }
})

test('Antigravity session usage recovered from request rows never counts session-log rows', async () => {
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      if (path === '/api/usage/quotas') return []
      if (path === '/api/usage?period=today' || path === '/api/usage?period=all') {
        return { calls: 1, input: 11_270, output: 228, cost: 0.02, sessions: [] }
      }
      const query = new URL(path, 'http://127.0.0.1').searchParams.get('q')
      return { rows: query === 'agy-conversation' ? [
        { agent: 'agy', session: 'agy-conversation', provider: 'session-unknown', model: '', source: 'log', status: 0, in: 838 },
        { agent: 'agy', session: 'agy-conversation', provider: 'antigravity-bridge', in: 11_270, out: 228, cost: 0.02, status: 200 },
      ] : [] }
    } },
  })

  const result = await service.read({
    adapterId: 'antigravity',
    modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen',
    providerSessionId: 'agy-conversation',
  }, undefined, false, 'native-agy')

  assert.equal(result?.session?.calls, 1)
  assert.equal(result?.session?.inputTokens, 11_270)
})

test('confirmed Magpie sessions expose an exact daily match when the all-time summary omits it', async () => {
  const sessionId = 'fresh-native-session'
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      if (path === '/api/usage/quotas') return []
      if (path === '/api/usage?period=all') return usageReply([
        { agent: 'dsh', id: 'unrelated-session', calls: 999 },
      ])
      if (path.startsWith('/api/usage/requests')) return { rows: [{
        route_id: 1, agent: 'dsh', session: sessionId, provider: 'workbuddy',
        req: 'auto/model-one', served: 'model-one', status: 200,
      }] }
      return usageReply([{ agent: 'dsh', id: sessionId, calls: 1, input: 7_500, output: 41 }])
    } },
  })
  const result = await service.read({ adapterId: 'dsh', modelId: 'auto/model-one' },
    undefined, true, sessionId, { allowPendingSession: true })
  assert.equal(result?.session?.calls, 1)
  assert.equal(result?.session?.inputTokens, 7_500)
  assert.equal(result?.sessionPeriod, 'today', 'daily usage must not masquerade as lifetime usage')
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.upstreamProvider, 'workbuddy')
})

test('Magpie does not present daily session usage as lifetime usage when the all-time read fails', async () => {
  const service = new MagpieUsageService({
    webApi: { async requestJson(path) {
      if (path === '/api/usage?period=all') throw new Error('All-time usage unavailable')
      if (path === '/api/usage/quotas') return []
      return usageReply()
    } },
  })
  assert.equal(await service.read({
    adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1',
  }), null)
})

test('Magpie usage service without the Host-owned Web API fails closed instead of starting a process', async () => {
  const service = new MagpieUsageService({
    readModels: async () => { throw new Error('usage must not call Magpie CLI') },
    readVersion: async () => { throw new Error('usage must not check Magpie CLI version') },
  })
  const dashboard = await service.readDashboard('today')
  assert.equal(dashboard.availabilityIssue, 'web-api-unavailable')
  assert.equal(await service.read({
    adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1',
  }), null)
})

test('Magpie 的持久请求记录补足过期路由，并只关联此会话用过的上游账号配额', async () => {
  const modelOutput = [
    'Routing groups', 'auto/deepseek-v4.1-flash    Deepseek-V4.1-Flash-Auto',
    "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
  ].join('\n')
  const sessionId = 'claude-history-session'
  const service = createWebUsageService({
    readModels: async () => modelOutput,
    fetch: (async (url) => {
      const target = new URL(String(url))
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [
        { provider: 'workbuddy', name: 'WorkBuddy', user: 'Account A', windows: [{ name: 'Credits', remaining: 70 }] },
        { provider: 'workbuddy', name: 'WorkBuddy', user: 'Account B', windows: [{ name: 'Credits', remaining: 80 }] },
        { provider: 'workbuddy', name: 'WorkBuddy', user: 'Unrelated account', windows: [{ name: 'Credits', remaining: 99 }] },
        { provider: 'workbuddy-ai', name: 'WorkBuddy AI', user: 'AI account', windows: [{ name: 'Credits', remaining: 90 }] },
      ] })
      if (target.pathname.endsWith('/route')) return Response.json({ session: sessionId, seq: 0, route: null })
      if (target.pathname.endsWith('/usage/requests')) {
        assert.equal(target.searchParams.get('q'), sessionId)
        assert.equal(target.searchParams.get('period'), 'all')
        return Response.json({ rows: [
          { route_id: 110, t: '2026-10-21T14:00:00Z', agent: 'claude', session: sessionId, req: 'group/auto-deepseek-v4-1-flash', provider: 'workbuddy', providerAccount: 'Account B', model: 'deepseek-v4.1-flash', served: 'deepseek-v4.1-flash', effort: 'high', status: 200 },
          { route_id: 109, t: '2026-10-21T13:00:00Z', agent: 'claude', session: sessionId, req: 'group/auto-deepseek-v4-1-flash', provider: 'workbuddy-ai', providerAccount: 'AI account', model: 'deepseek-v4.1-flash', served: 'deepseek-v4.1-flash', status: 200 },
          { route_id: 108, t: '2026-10-21T12:00:00Z', agent: 'claude', session: sessionId, req: 'group/auto-deepseek-v4-1-flash', provider: 'workbuddy', providerAccount: 'Account A', model: 'deepseek-v4.1-flash', served: 'deepseek-v4.1-flash', status: 200 },
          { route_id: 107, t: '2026-10-21T11:00:00Z', agent: 'claude', session: 'another-session', req: 'group/auto-deepseek-v4-1-flash', provider: 'workbuddy', providerAccount: 'Unrelated account', model: 'deepseek-v4.1-flash', served: 'deepseek-v4.1-flash', status: 200 },
        ] })
      }
      return Response.json(usageReply([{ agent: 'claude', id: sessionId, input: 8, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })

  const result = await service.read({
    adapterId: 'claude-code', modelId: 'auto/deepseek-v4.1-flash[1m]', providerSessionId: sessionId,
  }, undefined, true)
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.route?.asked, 'group/auto-deepseek-v4-1-flash')
  assert.equal(result?.route?.group, 'auto-deepseek-v4-1-flash')
  assert.equal(result?.route?.model, 'workbuddy/deepseek-v4.1-flash')
  assert.equal(result?.route?.providerAccount, 'Account B')
  assert.equal(result?.route?.routeId, 110)
  assert.deepEqual(result?.upstreamProviders, ['workbuddy', 'workbuddy-ai'])
  assert.deepEqual(result?.quotas.map((quota) => [quota.provider, quota.user]), [
    ['workbuddy', 'Account A'], ['workbuddy', 'Account B'], ['workbuddy-ai', 'AI account'],
  ])
  assert.deepEqual(result?.quotas.filter((quota) => quota.active).map((quota) => quota.user), ['Account B', 'AI account'])
})

test('multi-account Codex recovers exact gateway routes from a log-filled session search', async () => {
  const sessionId = 'codex-session'
  const route = {
    route_id: 101, t: '2026-11-29T10:00:00Z', agent: 'codex', native_session: sessionId,
    provider: 'codex', req: 'auto/model-one', model: 'model-one', served: 'model-one', status: 200,
  }
  const settings = { adapterId: 'codex', modelId: 'auto/model-one', providerSessionId: sessionId } as const
  for (const missingLatestAccount of [false, true]) {
    const queries: URLSearchParams[] = []
    const service = createWebUsageService({
      fetch: (async (url) => {
        const target = new URL(String(url))
        if (target.pathname.endsWith('/quotas')) return Response.json({ data: [
          { provider: 'codex', name: 'Codex', user: 'old@example.com', active: true, windows: [] },
          { provider: 'codex', name: 'Codex', user: 'new@example.com', windows: [] },
          { provider: 'codex', name: 'Codex', user: 'idle@example.com', active: true, windows: [] },
        ] })
        if (target.pathname.endsWith('/usage/requests')) {
          queries.push(target.searchParams)
          if (target.searchParams.get('provider') !== 'codex') {
            return Response.json({ rows: Array.from({ length: 100 }, () => ({
              ...route, provider: 'session-unknown', source: 'log',
            })) })
          }
          return Response.json({ rows: [
            { ...route, route_id: 102, native_session: 'another-session', providerAccount: 'idle@example.com' },
            { ...route, providerAccount: missingLatestAccount ? null : 'New@Example.com' },
            { ...route, route_id: 100, t: '2026-11-29T09:00:00Z', providerAccount: 'old@example.com' },
          ] })
        }
        return Response.json(usageReply([{ agent: 'codex', id: sessionId, input: 8, output: 2 }]))
      }) as typeof fetch,
    })

    const result = await service.read(settings, undefined, true)
    assert.deepEqual(queries.map((query) => [query.get('q'), query.get('limit'), query.get('provider')]), [
      [sessionId, '100', null], [sessionId, '100', 'codex'],
    ])
    assert.equal(result?.route?.routeId, 101)
    assert.equal(result?.route?.providerAccount, missingLatestAccount ? null : 'New@Example.com')
    assert.deepEqual(result?.quotas.filter((quota) => quota.active).map((quota) => quota.user),
      missingLatestAccount ? [] : ['new@example.com'])
    assert.equal(result?.providerAccounts?.find((quota) => quota.user === 'idle@example.com')?.active, false)
  }
})

test('Magpie 不会在账号不匹配时回退显示该提供商唯一的其他账号配额', async () => {
  const sessionId = 'claude-account-mismatch-session'
  const modelOutput = [
    'Routing groups', 'workbuddy/deepseek-v4.1-flash    Deepseek-V4.1-Flash',
    "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
  ].join('\n')
  const service = createWebUsageService({
    readModels: async () => modelOutput,
    fetch: (async (url) => {
      const target = new URL(String(url))
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [
        { provider: 'workbuddy', name: 'WorkBuddy', user: 'Different account', windows: [{ name: 'Credits', remaining: 95 }] },
      ] })
      if (target.pathname.endsWith('/route')) return Response.json({ session: sessionId, seq: 0, route: null })
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [
        { route_id: 80, t: '2026-10-21T14:00:00Z', agent: 'claude', session: sessionId, req: 'workbuddy/deepseek-v4.1-flash', provider: 'workbuddy', providerAccount: 'Session account', model: 'deepseek-v4.1-flash', served: 'deepseek-v4.1-flash', status: 200 },
      ] })
      return Response.json(usageReply([{ agent: 'claude', id: sessionId, input: 4, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })

  const result = await service.read({ adapterId: 'claude-code', modelId: 'workbuddy/deepseek-v4.1-flash', providerSessionId: sessionId }, undefined, true)
  assert.equal(result?.routeStatus, 'available')
  assert.deepEqual(result?.upstreamProviders, ['workbuddy'])
  assert.equal(result?.quotaStatus, 'available')
  assert.deepEqual(result?.quotas, [], 'a different account quota must not be attributed to this session')
})

test('Claude [1m] model markers do not block verified Magpie usage', async () => {
  const service = createWebUsageService({
    readModels: async () => [
      'Routing groups', 'auto/deepseek-v4.1-flash    Deepseek-V4.1-Flash-Auto',
      "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async (url) => String(url).includes('/quotas')
      ? Response.json({ data: [{ provider: 'sub2api', name: 'sub2api', windows: [], alias: 'DeepSeek' }] })
      : Response.json(usageReply([{ agent: 'claude', id: 'claude-session-1', input: 8, output: 2, cost: 0.001 }]))) as typeof fetch,
  })

  const result = await service.read({
    adapterId: 'claude-code',
    modelId: 'auto/deepseek-v4.1-flash[1m]',
    providerSessionId: 'claude-session-1',
  })
  assert.ok(result, 'Claude model IDs with the context marker should match Magpie')
  assert.equal(result.usageStatus, 'available')
  assert.equal(result.session?.id, 'claude-session-1')
})

test('DSH 用 Magpie 的实际网关 client 身份关联会话、路由和上游配额', async () => {
  const modelOutput = [
    'Routing groups', 'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
    "dsh is shown every provider's models · magpie visible dsh", 'http://127.0.0.1:3425/v1',
  ].join('\n')
  const urls: URL[] = []
  const service = createWebUsageService({
    readModels: async () => modelOutput,
    fetch: (async (url) => {
      const target = new URL(String(url))
      urls.push(target)
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [{
        route_id: 15, t: '2026-10-21T14:00:00Z', agent: 'codingns4dsh', session: 'dsh-provider-session',
        req: 'group/auto-gpt-6-1-sol', provider: 'glorinfo-api-platform', model: 'gpt-6.1-sol',
        served: 'gpt-6.1-sol', status: 200,
      }] })
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [{ provider: 'glorinfo-api-platform', name: 'GAP-Codex', windows: [] }] })
      return Response.json(usageReply([{ agent: 'codingns4dsh', id: 'dsh-provider-session', input: 12, output: 4, cost: 0.001 }]))
    }) as typeof fetch,
  })

  const result = await service.read({ adapterId: 'dsh', modelId: 'auto/gpt-6.1-sol', providerSessionId: 'dsh-provider-session' }, undefined, true)
  assert.equal(result?.session?.agent, 'codingns4dsh')
  assert.equal(result?.session?.inputTokens, 12)
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.upstreamProvider, 'glorinfo-api-platform')
  assert.deepEqual(result?.upstreamProviders, ['glorinfo-api-platform'])
  assert.equal(result?.quotas[0]?.name, 'GAP-Codex')
  assert.ok(urls.some(url => url.pathname === '/api/usage' && url.searchParams.get('period') === 'today'))
  assert.ok(urls.some(url => url.pathname === '/api/usage/requests' && url.searchParams.get('q') === 'dsh-provider-session'))
})

test('原生 DSH 使用 DSH 会话 ID 关联 Magpie 用量、路由和上游配额', async () => {
  const sessionId = 'native-dsh-session'
  const modelOutput = [
    'Routing groups', 'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
    "dsh is shown every provider's models · magpie visible dsh", 'http://127.0.0.1:3425/v1',
  ].join('\n')
  const service = createWebUsageService({
    readModels: async () => modelOutput,
    fetch: (async (url) => {
      const target = new URL(String(url))
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [{
        provider: 'glorinfo-api-platform', name: 'GAP-Codex', windows: [{ name: 'Credits', remaining: 73 }],
      }] })
      if (target.pathname.endsWith('/route')) return Response.json({
        session: sessionId,
        route: { id: 42, asked: 'auto/gpt-6.1-sol', model: 'glorinfo-api-platform/gpt-6.1-sol', served: 'gpt-6.1-sol', done: true, status: 200, tries: [] },
      })
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [{
        route_id: 42, t: '2026-10-21T14:00:00Z', agent: 'dsh', session: sessionId,
        provider: 'glorinfo-api-platform', model: 'gpt-6.1-sol', served: 'gpt-6.1-sol', status: 200,
      }] })
      return Response.json(usageReply([{
        agent: 'dsh', id: sessionId, input: 8, output: 2, cost: 0.001,
      }]))
    }) as typeof fetch,
  })

  const result = await service.read({
    adapterId: 'dsh',
    modelId: 'auto/gpt-6.1-sol',
  }, undefined, true, sessionId)
  assert.equal(result?.session?.agent, 'dsh')
  assert.equal(result?.session?.id, sessionId)
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.route?.routeId, 42)
  assert.deepEqual(result?.upstreamProviders, ['glorinfo-api-platform'])
  assert.deepEqual(result?.quotas.map((quota) => quota.provider), ['glorinfo-api-platform'])
})

test('原生 DSH 的待用模型优先于上次使用模型以识别 Magpie 用量', async () => {
  const sessionId = 'native-dsh-next-model'
  const registry = new CodingNsCliAdapterRegistry([], {}, {
    nativeSessions: {
      get: () => ({
        modelSelection: {
          lastUsed: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
          next: { provider: 'magpie', model: 'auto/deepseek-v4.1-flash' },
        },
      }),
    } as never,
  })
  try {
    registry.setSession(sessionId, {
      adapterId: 'dsh',
      providerId: 'deepseek',
      modelId: 'deepseek-v4.1-flash',
    })
    const session = registry.getSession(sessionId)
    assert.equal(session.modelId, 'auto/deepseek-v4.1-flash')
    assert.equal(session.providerId, 'magpie')

    const service = createWebUsageService({
      readModels: async (agent) => [
        'Routing groups', 'auto/deepseek-v4.1-flash    DeepSeek V4.1 Flash Auto',
        `${agent} is shown every provider's models · magpie visible ${agent}`,
        'http://127.0.0.1:3425/v1',
      ].join('\n'),
      fetch: (async () => Response.json(usageReply([{ agent: 'dsh', id: sessionId, input: 1, output: 1, cost: 0.001 }]))) as typeof fetch,
    })
    assert.notEqual(await service.read(session, undefined, false, sessionId), null)
  } finally {
    await registry.dispose()
  }
})

test('native DSH usage prefers the DSH identity and falls back to a legacy provider identity', async () => {
  const service = createWebUsageService({
    fetch: (async (url) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/quotas')) return Response.json([])
      return Response.json(usageReply([{ agent: 'dsh', id: 'native-session', input: 4, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })
  const current = await service.read({
    adapterId: 'dsh', modelId: 'auto/deepseek-v4.1-flash', providerSessionId: 'legacy-provider-session',
  }, undefined, false, 'native-session')
  assert.equal(current?.session?.id, 'native-session')

  const legacyService = createWebUsageService({
    fetch: (async (url) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/quotas')) return Response.json([])
      return Response.json(usageReply([{ agent: 'dsh', id: 'legacy-provider-session', input: 4, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })
  const legacy = await legacyService.read({
    adapterId: 'dsh', modelId: 'auto/deepseek-v4.1-flash', providerSessionId: 'legacy-provider-session',
  }, undefined, false, 'native-session')
  assert.equal(legacy?.session?.id, 'legacy-provider-session')
})

test('尚无路由时不把 auto 模型别名冒充成上游提供商', async () => {
  const service = createWebUsageService({
    readModels: async () => [
      'Routing groups', 'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
      "dsh is shown every provider's models · magpie visible dsh", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async (url) => String(url).includes('/quotas')
      ? Response.json({ data: [] })
      : Response.json(usageReply([{ agent: 'codingns4dsh', id: 'dsh-auto-session', input: 1, output: 1, cost: 0 }])) ) as typeof fetch,
  })
  const result = await service.read({ adapterId: 'dsh', modelId: 'auto/gpt-6.1-sol', providerSessionId: 'dsh-auto-session' })
  assert.equal(result?.upstreamProvider, null)
  assert.equal(result?.quotaStatus, 'provider-unavailable')
})

test('Codex 仅使用 Codex 目录与精确匹配的 Codex 会话', async () => {
  let cliReads = 0
  const urls: string[] = []
  const service = createWebUsageService({
    readModels: async () => { cliReads += 1; return null },
    fetch: (async (url) => {
      urls.push(String(url))
      return Response.json(usageReply([{ agent: 'codex', id: 'codex-thread-7', input: 8, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })
  const result = await service.read({ adapterId: 'codex', modelId: 'example-provider/model-one', providerSessionId: 'codex-thread-7' })
  assert.equal(cliReads, 0, 'compact usage does not shell out to Magpie CLI')
  assert.deepEqual(urls, [
    'http://127.0.0.1:3430/api/usage?period=today',
    'http://127.0.0.1:3430/api/usage?period=all',
    'http://127.0.0.1:3430/api/usage/quotas',
    'http://127.0.0.1:3430/api/settings',
  ])
  assert.equal(result?.agent, 'codex')
  assert.equal(result?.session?.id, 'codex-thread-7')
  assert.equal(result?.routeStatus, 'not-requested')
})

test('Command Code 的 magpie/provider/model 拼法按 Magpie 目录精确匹配', async () => {
  const modelOutput = [
    'Example provider',
    'example-provider/model-one    Model One',
    "commandcode is shown every provider's models · magpie visible commandcode",
    'http://127.0.0.1:3425/v1',
  ].join('\n')
  const service = createWebUsageService({
    readModels: async (agent) => { assert.equal(agent, 'commandcode'); return modelOutput },
    fetch: (async () => Response.json(usageReply([{ agent: 'commandcode', id: 'command-session-1', input: 8, output: 2, cost: 0.001 }]))) as typeof fetch,
  })
  const result = await service.read({
    adapterId: 'command-code', modelId: 'magpie/example-provider/model-one', providerSessionId: 'command-session-1',
  })
  assert.equal(result?.usageStatus, 'available')
  assert.equal(result?.modelId, 'magpie/example-provider/model-one')
  assert.equal(result?.session?.id, 'command-session-1')
})

test('Command Code 使用 CodingNS 网关 Agent 身份时仍能关联会话、路由和配额', async () => {
  const sessionId = 'command-code-codingns-session'
  const modelOutput = [
    'Example provider',
    'example-provider/model-one    Model One',
    "commandcode is shown every provider's models · magpie visible commandcode",
    'http://127.0.0.1:3425/v1',
  ].join('\n')
  const service = createWebUsageService({
    readModels: async () => modelOutput,
    fetch: (async (url) => {
      const target = new URL(String(url))
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [{
        provider: 'example-provider', name: 'Example Provider', user: null, windows: [{ name: 'Credits', remaining: 73 }],
      }] })
      if (target.pathname.endsWith('/route')) return Response.json({
        session: sessionId,
        route: { id: 42, asked: 'example-provider/model-one', model: 'example-provider/model-one', served: 'model-one', done: true, status: 200, tries: [] },
      })
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [{
        route_id: 42, t: '2026-10-21T14:00:00Z', agent: 'codingns4dsh', session: sessionId,
        provider: 'example-provider', model: 'model-one', served: 'model-one', status: 200,
      }] })
      return Response.json(usageReply([{
        agent: 'codingns4dsh', id: sessionId, input: 8, output: 2, cost: 0.001,
      }]))
    }) as typeof fetch,
  })

  const result = await service.read({
    adapterId: 'command-code',
    modelId: 'magpie/example-provider/model-one',
    providerSessionId: sessionId,
  }, undefined, true)
  assert.equal(result?.session?.agent, 'codingns4dsh')
  assert.equal(result?.session?.id, sessionId)
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.route?.routeId, 42)
  assert.deepEqual(result?.upstreamProviders, ['example-provider'])
  assert.deepEqual(result?.quotas.map((quota) => quota.provider), ['example-provider'])
})

test('Command Code 使用 Host 注入的 DSH 会话 ID 归档，同时保留 ACP 会话 ID 展示', async () => {
  const providerSessionId = 'command-acp-session'
  const dshSessionId = 'session-command-code'
  const urls: string[] = []
  const service = createWebUsageService({
    readModels: async () => [
      'Example provider',
      'example-provider/model-one    Model One',
      "commandcode is shown every provider's models · magpie visible commandcode",
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async (url) => {
      const target = new URL(String(url))
      urls.push(`${target.pathname}${target.search}`)
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [] })
      if (target.pathname.endsWith('/route')) return Response.json({
        session: dshSessionId,
        route: { id: 7, asked: 'example-provider/model-one', model: 'example-provider/model-one', served: 'model-one', done: true, status: 200, tries: [] },
      })
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [{
        route_id: 7, t: '2026-10-22T05:00:00Z', agent: 'commandcode', session: dshSessionId,
        provider: 'example-provider', model: 'model-one', served: 'model-one', status: 200,
      }] })
      return Response.json(usageReply([{
        agent: 'commandcode', id: dshSessionId, input: 8, output: 2, cost: 0.001,
      }]))
    }) as typeof fetch,
  })

  const result = await service.read({
    adapterId: 'command-code',
    modelId: 'magpie/example-provider/model-one',
    providerSessionId,
  }, undefined, true, dshSessionId)
  assert.equal(result?.sessionId, providerSessionId)
  assert.equal(result?.session?.id, dshSessionId)
  assert.equal(result?.session?.agent, 'commandcode')
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.route?.routeId, 7)
  assert.ok(urls.some((url) => url.includes(`q=${dshSessionId}`)))
  assert.ok(urls.every((url) => !url.includes(`q=${providerSessionId}`)))
})

test('Command Code 旧 ACP 子进程仍按 ACP 会话 ID 归档时面板能回退关联', async () => {
  const providerSessionId = 'command-acp-session'
  const dshSessionId = 'session-command-code'
  const urls: string[] = []
  const service = createWebUsageService({
    readModels: async () => [
      'Example provider',
      'example-provider/model-one    Model One',
      "commandcode is shown every provider's models · magpie visible commandcode",
      'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async (url) => {
      const target = new URL(String(url))
      urls.push(`${target.pathname}${target.search}`)
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [] })
      if (target.pathname.endsWith('/route')) return Response.json({
        session: providerSessionId,
        route: { id: 9, asked: 'example-provider/model-one', model: 'example-provider/model-one', served: 'model-one', done: true, status: 200, tries: [] },
      })
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [{
        route_id: 9, t: '2026-10-22T08:41:00Z', agent: 'commandcode', session: providerSessionId,
        provider: 'example-provider', model: 'model-one', served: 'model-one', status: 200,
      }] })
      return Response.json(usageReply([{
        agent: 'commandcode', id: providerSessionId, input: 8, output: 2, cost: 0.001,
      }]))
    }) as typeof fetch,
  })

  const result = await service.read({
    adapterId: 'command-code',
    modelId: 'magpie/example-provider/model-one',
    providerSessionId,
  }, undefined, true, dshSessionId)
  assert.equal(result?.sessionId, providerSessionId)
  assert.equal(result?.session?.id, providerSessionId)
  assert.equal(result?.routeStatus, 'available')
  assert.equal(result?.route?.routeId, 9)
  assert.ok(urls.some((url) => url.includes(`q=${providerSessionId}`)))
})

test('Magpie does not treat a DSH session ID as a provider session ID', async () => {
  const urls: string[] = []
  let cliReads = 0
  const service = createWebUsageService({
    readModels: async () => { cliReads += 1; return null },
    fetch: (async (url) => {
      urls.push(String(url))
      return Response.json(usageReply([{ agent: 'codex', id: 'shared-id', input: 8, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })

  const result = await service.read(
    { adapterId: 'codex', modelId: 'example-provider/model-one', providerSessionId: 'shared-id' },
    undefined,
    true,
    'shared-id',
  )
  assert.equal(result, null)
  assert.equal(cliReads, 0)
  assert.deepEqual(urls, [])
})

test('compact usage requires an exact Magpie Agent/session match from Web API data', async () => {
  const paths: string[] = []
  let cliReads = 0
  const service = createWebUsageService({
    readModels: async () => { cliReads += 1; return null },
    fetch: (async (url) => {
      const target = new URL(String(url))
      paths.push(target.pathname)
      return target.pathname.endsWith('/quotas')
        ? Response.json([])
        : Response.json(usageReply([{ agent: 'codex', id: 'some-other-session', input: 1, output: 1, cost: 0 }]))
    }) as typeof fetch,
  })

  assert.equal(await service.read({ adapterId: 'claude-code', modelId: 'example-provider/not-listed', providerSessionId: 'agent-session-1' }, undefined, true), null)
  assert.equal(await service.read({ adapterId: 'other-agent', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, undefined, true), null)
  assert.equal(await service.read({ adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, undefined, true), null)
  assert.equal(cliReads, 0, 'usage reads never query the CLI model catalog')
  assert.equal(paths.filter(path => path === '/api/usage').length, 4)
  assert.equal(paths.some(path => path === '/api/usage/requests'), false, 'no request is made without a matching Agent/session aggregate')
})

test('aborting one compact usage read does not cancel a concurrent Web API read', async () => {
  const caller = new AbortController()
  let usageCalls = 0
  const service = createWebUsageService({
    fetch: (async (url, init) => {
      const target = new URL(String(url))
      if (target.pathname === '/api/usage/quotas') return Response.json([])
      if (target.pathname === '/api/usage') {
        usageCalls += 1
        if (usageCalls === 1) return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
        })
        return Response.json(usageReply())
      }
      throw new Error(`unexpected Web API path ${target.pathname}`)
    }) as typeof fetch,
  })
  const session = { adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }
  const cancelledRead = service.read(session, caller.signal)
  const survivingRead = service.read(session, new AbortController().signal)
  await setImmediate()
  caller.abort()
  await assert.rejects(cancelledRead)
  assert.equal((await survivingRead)?.usageStatus, 'available')
  assert.equal(usageCalls, 4)
})

test('Web API request rows are exact-matched and failed reads do not leak raw errors', async () => {
  let routeRows: unknown[] = [{
    agent: 'claude', session: 'different-session', provider: 'private-provider', req: 'private',
  }]
  let usageStatus = 200
  let routeStatus = 200
  const service = createWebUsageService({
    fetch: (async (url) => {
      const target = new URL(String(url))
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: routeRows }, { status: routeStatus })
      if (target.pathname.endsWith('/quotas')) return Response.json([])
      return Response.json(usageStatus === 200 ? usageReply() : { error: 'do-not-forward-this-error' }, { status: usageStatus })
    }) as typeof fetch,
  })

  const mismatched = await service.read({ adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, undefined, true)
  assert.equal(mismatched?.routeStatus, 'no-route')
  assert.equal(mismatched?.route, null)
  assert.doesNotMatch(JSON.stringify(mismatched), /different-session|private/u)

  routeRows = []
  const noRoute = await service.read({ adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, undefined, true)
  assert.equal(noRoute?.routeStatus, 'no-route')

  routeStatus = 403
  const routeUnavailable = await service.read({ adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, undefined, true)
  assert.equal(routeUnavailable?.routeStatus, 'unavailable')

  usageStatus = 403
  const unavailable = await service.read({ adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, undefined, true)
  assert.equal(unavailable, null)
  assert.doesNotMatch(JSON.stringify(unavailable), /do-not-forward-this-error/u)
})

test('cancelling the Host request aborts the in-flight Magpie Web API ledger read', async () => {
  const controller = new AbortController()
  let routeSignal: AbortSignal | undefined
  let markRouteStarted!: () => void
  const routeStarted = new Promise<void>((resolve) => { markRouteStarted = resolve })
  const service = createWebUsageService({
    fetch: (async (url, init) => {
      if (!String(url).includes('/usage/requests')) return Response.json(usageReply())
      routeSignal = init?.signal ?? undefined
      markRouteStarted()
      return new Promise((_resolve, reject) => {
        routeSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }) as typeof fetch,
  })
  const request = service.read({ adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }, controller.signal, true)
  await routeStarted
  controller.abort()
  await assert.rejects(request)
  assert.equal(routeSignal?.aborted, true)
})

test('Magpie Web API usage failures return no snapshot and never expose error content', async () => {
  const session = { adapterId: 'claude-code', modelId: 'example-provider/model-one', providerSessionId: 'agent-session-1' }
  for (const response of [Response.json({ error: 'do-not-forward-this-error' }, { status: 403 }), new Response('not json')]) {
    const service = createWebUsageService({ fetch: (async (url) => String(url).endsWith('/api/usage/quotas') ? Response.json([]) : response) as typeof fetch })
    const result = await service.read(session)
    assert.equal(result, null)
    assert.doesNotMatch(JSON.stringify(result), /do-not-forward-this-error|not json/u)
  }
})

test('上游不提供账号名时保留该厂商的配额，而不是显示成"没有报告配额"', async () => {
  const sessionId = 'dsh-auto-gpt-6-1-sol'
  const modelOutput = [
    'Routing groups', 'auto/gpt-6.1-sol    GPT-6.1 Sol-Auto',
    "dsh is shown every provider's models · magpie visible dsh", 'http://127.0.0.1:3425/v1',
  ].join('\n')
  const service = createWebUsageService({
    readModels: async () => modelOutput,
    fetch: (async (url) => {
      const target = new URL(String(url))
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [
        // Codex 这类量贩账号没有 `user`：请求记录里的 providerAccount 永远对不上它。
        { provider: 'glorinfo-api-platform', name: 'GAP-Codex', user: null, windows: [{ name: '1 day', amount: 1, limit: 4, unit: 'USD' }] },
        { provider: 'grox-claude', name: 'Grox-Claude', user: null, windows: [{ name: '1 day', amount: 4, limit: 4, unit: 'USD' }] },
      ] })
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [{
        route_id: 22, t: '2026-10-23T15:53:00Z', agent: 'dsh', session: sessionId,
        req: 'group/auto-gpt-6-1-sol', provider: 'glorinfo-api-platform', providerAccount: 'api-key',
        model: 'gpt-6.1-sol', served: 'gpt-6.1-sol', status: 200,
      }] })
      return Response.json(usageReply([{ agent: 'dsh', id: sessionId, input: 8, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })

  const result = await service.read({ adapterId: 'dsh', modelId: 'auto/gpt-6.1-sol' }, undefined, true, sessionId)
  assert.deepEqual(result?.upstreamProviders, ['glorinfo-api-platform'])
  assert.equal(result?.quotaStatus, 'available')
  assert.deepEqual(result?.quotas.map((quota) => quota.provider), ['glorinfo-api-platform'], 'the routed provider keeps its own quota')
  assert.equal(result?.quotas[0]?.active, undefined, 'an unknown account name must never be marked as the active account')
})

test('活动账号按厂商判定，不同厂商的同名账号不会被误标', async () => {
  const sessionId = 'claude-shared-account-name'
  const service = createWebUsageService({
    readModels: async () => [
      'Routing groups', 'auto/deepseek-v4.1-flash    Deepseek-V4.1-Flash-Auto',
      "claude is shown every provider's models · magpie visible claude", 'http://127.0.0.1:3425/v1',
    ].join('\n'),
    fetch: (async (url) => {
      const target = new URL(String(url))
      if (target.pathname.endsWith('/quotas')) return Response.json({ data: [
        { provider: 'workbuddy', name: 'WorkBuddy', user: 'shared@example.com', windows: [{ name: 'Credits', remaining: 70 }] },
        { provider: 'workbuddy-ai', name: 'WorkBuddy AI', user: 'shared@example.com', windows: [{ name: 'Credits', remaining: 90 }] },
      ] })
      if (target.pathname.endsWith('/usage/requests')) return Response.json({ rows: [{
        route_id: 31, t: '2026-10-23T15:00:00Z', agent: 'claude', session: sessionId,
        req: 'group/auto-deepseek-v4-1-flash', provider: 'workbuddy', providerAccount: 'shared@example.com',
        model: 'deepseek-v4.1-flash', served: 'deepseek-v4.1-flash', status: 200,
      }] })
      return Response.json(usageReply([{ agent: 'claude', id: sessionId, input: 8, output: 2, cost: 0.001 }]))
    }) as typeof fetch,
  })

  const result = await service.read({ adapterId: 'claude-code', modelId: 'auto/deepseek-v4.1-flash[1m]', providerSessionId: sessionId }, undefined, true)
  const active = result?.quotas.filter((quota) => quota.active === true).map((quota) => quota.provider)
  assert.deepEqual(active, ['workbuddy'], 'only the routed provider owns the active account')
})

test('Magpie 自动模型在页面加载后主动解析上游配额并显示圆环', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  const subscriptionReads: boolean[] = []
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) return {
        ok: true,
        value: { adapterId: 'claude-code', modelId: 'auto/deepseek-v4.1-flash', providerSessionId: 'magpie-session' },
      }
      assert.ok(method.endsWith('/subscription'))
      const includeRoute = (payload as { includeRoute?: boolean }).includeRoute === true
      subscriptionReads.push(includeRoute)
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'claude', modelId: 'auto/deepseek-v4.1-flash', capturedAt: new Date().toISOString(), usageStatus: 'available',
            aggregate: { calls: 1, errors: 0, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
            sessionId: 'magpie-session',
            session: { id: 'magpie-session', agent: 'claude', calls: 1, errors: 0, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
            routeStatus: includeRoute ? 'available' : 'not-requested',
            route: includeRoute ? {
              asked: 'auto/deepseek-v4.1-flash', group: null, rule: null, model: 'workbuddy/deepseek-v4.1-flash', effort: null,
              tries: [], done: true, status: '200', served: 'deepseek-v4.1-flash',
            } : null,
            upstreamProvider: includeRoute ? 'workbuddy' : null,
            upstreamProviders: includeRoute ? ['workbuddy'] : [],
            quotaStatus: includeRoute ? 'available' : 'provider-unavailable',
            quotas: includeRoute ? [{
              provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: null, plan: null, alias: null, balance: null, readAt: null,
              windows: [{ name: 'Credits', usedPercent: 27, remainingPercent: 73, resetsAt: null, display: null, amount: null, limit: null, unit: null, holdsWhy: null }],
            }] : [],
          },
        },
      }
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-session' })
  t.after(() => view.dispose())

  const findTrigger = (node: unknown): { readonly children: unknown } | null => {
    if (Array.isArray(node)) return node.map(findTrigger).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly className?: unknown; readonly children?: unknown } }
    if (element.type === 'button' && element.props?.className === 'codingns4dsh-subscription-trigger') return { children: element.props.children }
    return findTrigger(element.props?.children)
  }

  let trigger: ReturnType<typeof findTrigger> = null
  for (let attempt = 0; attempt < 12; attempt++) {
    await setImmediate()
    trigger = findTrigger(view.render())
    if (subscriptionReads.includes(true) && trigger !== null) break
  }
  assert.deepEqual(subscriptionReads, [false, true], 'the initial unknown-provider snapshot should trigger one route-aware refresh')
  assert.ok(trigger)
  assert.match(JSON.stringify(trigger.children), /conic-gradient/u)
  assert.match(JSON.stringify(trigger.children), /73/u)
  assert.doesNotMatch(JSON.stringify(trigger.children), /Magpie/u)
})

test('route-only subscription refresh failure keeps the existing Magpie snapshot visible', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  const reads: boolean[] = []
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) return {
        ok: true,
        value: { adapterId: 'antigravity', modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen', providerSessionId: 'agy-session' },
      }
      assert.ok(method.endsWith('/subscription'))
      const includeRoute = (payload as { includeRoute?: boolean }).includeRoute === true
      reads.push(includeRoute)
      if (includeRoute) return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            routeStatus: 'session-unavailable',
            route: null,
            session: null,
            upstreamProvider: null,
            upstreamProviders: [],
            quotaStatus: 'provider-unavailable',
            quotas: [],
          },
        },
      }
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'agy', modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen', capturedAt: new Date().toISOString(),
            usageStatus: 'available',
            aggregate: { calls: 1, errors: 0, inputTokens: 11_270, outputTokens: 228, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 },
            sessionId: 'agy-session',
            session: { id: 'agy-session', agent: 'agy', calls: 1, errors: 0, inputTokens: 11_270, outputTokens: 228, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 },
            routeStatus: 'not-requested', route: null,
            upstreamProvider: null, upstreamProviders: [], quotaStatus: 'provider-unavailable', quotas: [],
          },
        },
      }
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-session', getRefreshIntervalMins: () => 5 })
  t.after(() => view.dispose())

  const findTrigger = (node: unknown): { readonly children: unknown } | null => {
    if (Array.isArray(node)) return node.map(findTrigger).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly className?: unknown; readonly children?: unknown } }
    if (element.type === 'button' && element.props?.className === 'codingns4dsh-subscription-trigger') return { children: element.props.children }
    return findTrigger(element.props?.children)
  }

  let trigger: ReturnType<typeof findTrigger> = null
  for (let attempt = 0; attempt < 12; attempt++) {
    await setImmediate()
    trigger = findTrigger(view.render())
    if (reads.includes(true)) break
  }
  assert.deepEqual(reads, [false, true])
  assert.ok(trigger, 'the route refresh must not erase the Magpie trigger')
  assert.match(JSON.stringify(trigger.children), /Magpie/u)
})

test('a route refresh that loses the Magpie data keeps the quotas but reports the refresh route status', () => {
  const previous = {
    providerUsage: null,
    magpie: {
      agent: 'agy', modelId: 'magpie/antigravity-bridge/gemini-4-hydrogen', capturedAt: '2026-11-16T00:00:00Z',
      usageStatus: 'available', aggregate: null, sessionId: 'agy-session',
      session: { id: 'agy-session', agent: 'agy', calls: 1, errors: 0, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      routeStatus: 'not-requested', route: null,
      upstreamProvider: 'antigravity-bridge', upstreamProviders: ['antigravity-bridge'],
      quotaStatus: 'available',
      quotas: [{ provider: 'antigravity-bridge', name: 'Antigravity Bridge', user: null, windows: [{ name: 'Session', remaining: 78 }] }],
    },
  } as never as Parameters<typeof retainMagpieAfterRouteRefresh>[0]
  const lost = (routeStatus: string) => ({ providerUsage: null, magpie: {
    routeStatus, route: null, session: null, upstreamProvider: null, upstreamProviders: [], quotaStatus: 'provider-unavailable', quotas: [],
  } }) as never as Parameters<typeof retainMagpieAfterRouteRefresh>[1]

  for (const [next, expected] of [[lost('session-unavailable'), 'session-unavailable'], [lost('unavailable'), 'unavailable'], [null, 'unavailable']] as const) {
    const merged = retainMagpieAfterRouteRefresh(previous, next)
    assert.equal(merged?.magpie?.routeStatus, expected)
    assert.equal(merged?.magpie?.route, null)
    assert.equal(merged?.magpie?.quotas.length, 1)
    assert.equal(merged?.magpie?.upstreamProvider, 'antigravity-bridge')
  }
  const good = { providerUsage: null, magpie: { ...previous!.magpie!, routeStatus: 'no-route' } } as never as Parameters<typeof retainMagpieAfterRouteRefresh>[1]
  assert.equal(retainMagpieAfterRouteRefresh(previous, good), good)
  assert.equal(retainMagpieAfterRouteRefresh(null, good), good)
})

test('新会话先收到 Magpie 占位快照时，官方余额不会再抢占入口', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  const reads: boolean[] = []
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) return { ok: true, value: { adapterId: 'dsh', modelId: 'auto/deepseek-v4.1-flash' } }
      assert.ok(method.endsWith('/subscription'))
      const includeRoute = (payload as { includeRoute?: boolean }).includeRoute === true
      reads.push(includeRoute)
      // Host 已经确认模型属于 Magpie，但会话身份还没写进 Magpie 账本。
      if (!includeRoute) {
        return {
          ok: true,
          value: {
            providerUsage: null,
            magpie: {
              agent: 'dsh', modelId: 'auto/deepseek-v4.1-flash', capturedAt: new Date().toISOString(),
              usageStatus: 'unavailable', aggregate: null, sessionId: null, session: null,
              routeStatus: 'not-requested', route: null, upstreamProvider: null, upstreamProviders: [],
              quotaStatus: 'provider-unavailable', quotas: [],
            },
          },
        }
      }
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'dsh', modelId: 'auto/deepseek-v4.1-flash', capturedAt: new Date().toISOString(), usageStatus: 'available',
            aggregate: { calls: 1, errors: 0, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
            sessionId: 'dsh-session',
            session: { id: 'dsh-session', agent: 'dsh', calls: 1, errors: 0, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
            routeStatus: 'available',
            route: {
              asked: 'auto/deepseek-v4.1-flash', group: null, rule: null, model: 'workbuddy/deepseek-v4.1-flash', effort: null,
              tries: [], done: true, status: '200', served: 'deepseek-v4.1-flash',
            },
            upstreamProvider: 'workbuddy', upstreamProviders: ['workbuddy'], quotaStatus: 'available',
            quotas: [{
              provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: null, plan: null, alias: null, balance: null, readAt: null,
              windows: [{ name: 'Credits', usedPercent: 27, remainingPercent: 73, resetsAt: null, display: null, amount: null, limit: null, unit: null, holdsWhy: null }],
            }],
          },
        },
      }
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-session' })
  t.after(() => view.dispose())

  const findTrigger = (node: unknown): { readonly children: unknown } | null => {
    if (Array.isArray(node)) return node.map(findTrigger).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly className?: unknown; readonly children?: unknown } }
    if (element.type === 'button' && element.props?.className === 'codingns4dsh-subscription-trigger') return { children: element.props.children }
    return findTrigger(element.props?.children)
  }

  let trigger: ReturnType<typeof findTrigger> = null
  for (let attempt = 0; attempt < 12; attempt++) {
    await setImmediate()
    trigger = findTrigger(view.render())
    if (reads.includes(true) && trigger !== null) break
  }
  assert.deepEqual(reads, [false, true], 'the placeholder snapshot must trigger exactly one route-aware re-read')
  assert.ok(trigger)
  assert.match(JSON.stringify(trigger.children), /conic-gradient/u)
  assert.match(JSON.stringify(trigger.children), /73/u)
})

test('配额未解析时客户端按 3 秒补读，而不是等完整轮询周期', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  const readAt: number[] = []
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) return { ok: true, value: { adapterId: 'dsh', modelId: 'auto/deepseek-v4.1-flash' } }
      assert.ok(method.endsWith('/subscription'))
      readAt.push(Date.now())
      // Host 仍然对不上会话身份：状态必须保持“未解析”，补读才有意义。
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'dsh', modelId: 'auto/deepseek-v4.1-flash', capturedAt: new Date().toISOString(),
            usageStatus: 'unavailable', aggregate: null, sessionId: null, session: null,
            routeStatus: 'not-requested', route: null, upstreamProvider: null, upstreamProviders: [],
            quotaStatus: 'provider-unavailable', quotas: [],
          },
        },
      }
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  // 刷新间隔设成 5 分钟：没有快速补读时 4 秒内只会有一轮读取。
  const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-session', getRefreshIntervalMins: () => 5 })
  t.after(() => view.dispose())
  const started = Date.now()
  while (Date.now() - started < 4_500 && readAt.length < 3) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    view.render()
  }
  assert.ok(readAt.length >= 2, `unresolved quotas should be re-read within seconds, saw ${readAt.length} reads`)
  assert.ok((readAt[1] ?? 0) - started < 4_000, 'the retry must not wait for the full polling interval')
})

test('关闭 Magpie 用量弹层会取消当前路由读取', async (t) => {
  const claudeModelId = 'auto/deepseek-v4.1-flash[1m]'
  const routedModel = 'sub2api/deepseek-v4.1-flash'
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  let routeSignal: AbortSignal | undefined
  let routeAborts = 0
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown, signal?: AbortSignal) => {
      if (method.endsWith('/session/get')) return { ok: true, value: { adapterId: 'claude-code', modelId: claudeModelId, providerSessionId: 'agent-session-1' } }
      assert.ok(method.endsWith('/subscription'))
      assert.equal((payload as { modelId?: string }).modelId, claudeModelId)
      if ((payload as { includeRoute?: boolean }).includeRoute !== true) {
        return { ok: true, value: { providerUsage: null, magpie: {
          agent: 'claude', modelId: claudeModelId, capturedAt: new Date().toISOString(), usageStatus: 'available',
          aggregate: { calls: 3, errors: 0, inputTokens: 300, outputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: 0.01 },
          sessionId: 'agent-session-1',
          session: { id: 'agent-session-1', agent: 'claude', calls: 1, errors: 0, inputTokens: 100, outputTokens: 50, cacheReadTokens: 25, cacheWriteTokens: 0, costUsd: 0.005 },
          routeStatus: 'available',
          route: { asked: 'group/auto-deepseek-v4-1-flash', group: 'auto-deepseek-v4-1-flash', rule: null, model: routedModel, effort: 'high', tries: [], done: false, status: '200', served: 'deepseek-v4.1-flash' },
          upstreamProvider: 'sub2api', upstreamProviders: ['sub2api'], quotaStatus: 'available', quotas: [{
            provider: 'sub2api', name: 'Sub2API', kind: 'subscription', user: 'Primary account', plan: 'Plus', alias: 'DeepSeek', balance: null, readAt: null,
            windows: [{ name: '7 days', usedPercent: 12, remainingPercent: 88, resetsAt: '2026-10-28T08:00:00Z', display: '12 / 100', amount: 12, limit: 100, unit: 'credits', holdsWhy: null }],
          }],
        } } }
      }
      routeSignal = signal
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { routeAborts++; reject(new Error('request aborted')) }, { once: true })
      })
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-session-1' })
  t.after(() => view.dispose())

  const flush = async (): Promise<void> => {
    for (let attempt = 0; attempt < 8; attempt++) {
      await setImmediate()
      view.render()
      if (routeSignal !== undefined) return
    }
  }
  const findTrigger = (node: unknown): { readonly props: { readonly onClick: () => void } } | null => {
    if (Array.isArray(node)) return node.map(findTrigger).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly className?: unknown; readonly children?: unknown; readonly onClick?: unknown } }
    if (element.type === 'button' && element.props?.className === 'codingns4dsh-subscription-trigger' && typeof element.props.onClick === 'function') return { props: element.props as { readonly onClick: () => void } }
    return findTrigger(element.props?.children)
  }

  view.render()
  await flush()
  const trigger = findTrigger(view.render())
  assert.ok(trigger, 'Magpie usage trigger should render')
  assert.match(JSON.stringify(trigger.props.children), /conic-gradient/u, 'available Magpie quota should use the subscription ring')
  assert.match(JSON.stringify(trigger.props.children), /88/u, 'the ring should display the remaining upstream percentage')
  assert.doesNotMatch(JSON.stringify(trigger.props.children), /Magpie/u, 'the quota ring should replace the Magpie label')
  trigger.props.onClick()
  const panel = view.render()
  assert.match(JSON.stringify(panel), /auto\/deepseek-v4\.1-flash\[1m\]/u)
  assert.match(JSON.stringify(panel), /agent-session-1/u)
  assert.match(JSON.stringify(panel), /api\/codingns\/provider-icons\/magpie\.png/u)
  const children = (panel as { readonly props: { readonly children: readonly unknown[] } }).props.children
  const popover = children.find((child) => typeof child === 'object' && child !== null
    && typeof (child as { readonly type?: unknown }).type === 'function') as { readonly type: (props: never) => unknown; readonly props: unknown } | undefined
  assert.ok(popover, 'Magpie popover should render its content component')
  const content = JSON.stringify(popover.type(popover.props as never))
  assert.match(content, /网关用量/u)
  assert.match(content, /当前 Agent 会话/u)
  assert.match(content, /缓存读取/u)
  assert.match(content, /更新于/u)
  assert.match(content, /"width":400/u, 'Magpie should open at the wider panel size')
  assert.match(content, /"padding":12/u, 'all four popover padding sides should be 12px')
  assert.doesNotMatch(content, /auto\/deepseek-v4\.1-flash\[1m\]/u, 'the model ID is omitted from the header')
  assert.doesNotMatch(content, /今日 · 所有 Magpie Agent/u, 'the all-agent scope label is omitted from the header')
  assert.match(content, /"gridTemplateColumns":"repeat\(3,/u, 'usage metrics should use a three-column grid')
  assert.equal((content.match(/"minHeight":40/gu) ?? []).length, 18, 'gateway and session usage should each contain nine scaled metric cells')
  assert.match(content, /缓存命中率/u)
  assert.match(content, /6\.3%/u)
  assert.match(content, /20\.0%/u)
  assert.ok(content.indexOf('缓存命中率') < content.indexOf('预估费用'), 'cache hit rate should appear to the left of estimated cost')
  const popoverProps = popover.props as { readonly usage: MagpieUsageSnapshot }
  const { usage } = popoverProps
  assert.ok(usage.aggregate)
  assert.ok(usage.session)
  for (const cacheTokens of [null, 0]) {
    const cacheContent = JSON.stringify(popover.type({ ...popoverProps, usage: { ...usage,
      aggregate: { ...usage.aggregate, cacheReadTokens: cacheTokens, cacheWriteTokens: cacheTokens },
      session: { ...usage.session, cacheReadTokens: cacheTokens, cacheWriteTokens: cacheTokens },
    } } as never))
    if (cacheTokens === null) {
      assert.equal((cacheContent.match(/上游未提供/gu) ?? []).length, 6)
      assert.doesNotMatch(cacheContent, /0\.0%/u)
    } else {
      assert.equal((cacheContent.match(/0\.0%/gu) ?? []).length, 2)
      assert.doesNotMatch(cacheContent, /上游未提供/u)
    }
  }
  const findRouteTab = (node: unknown): { readonly props: { readonly onClick: () => void } } | null => {
    if (Array.isArray(node)) return node.map(findRouteTab).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly id?: unknown; readonly children?: unknown; readonly onClick?: unknown } }
    if (element.type === 'button' && element.props?.id === 'codingns4dsh-magpie-tab-route' && typeof element.props.onClick === 'function') {
      return { props: { onClick: element.props.onClick as () => void } }
    }
    return findRouteTab(element.props?.children)
  }
  const routeTab = findRouteTab(popover.type(popover.props as never))
  assert.ok(routeTab, 'routing should have its own tab')
  routeTab.props.onClick()
  const routePanelView = view.render()
  const routeChildren = (routePanelView as { readonly props: { readonly children: readonly unknown[] } }).props.children
  const routePopover = routeChildren.find((child) => typeof child === 'object' && child !== null
    && typeof (child as { readonly type?: unknown }).type === 'function') as { readonly type: (props: never) => unknown; readonly props: unknown } | undefined
  assert.ok(routePopover)
  const routeContent = JSON.stringify(routePopover.type(routePopover.props as never))
  assert.match(routeContent, /codingns4dsh-magpie-panel-route/u)
  assert.match(routeContent, /codingns4dsh-magpie-route-node-active/u)
  assert.match(routeContent, /sub2api\/deepseek-v4\.1-flash/u)
  assert.match(routeContent, /请求的模型/u)
  assert.match(routeContent, /当前目标/u)
  assert.match(routeContent, /实际响应模型/u)
  const requestsEntry = findTestElement(routePopover.type(routePopover.props as never), (element) => typeof element.type === 'function'
    && element.props !== undefined
    && 'rpc' in element.props
    && 'agent' in element.props
    && 'sessionId' in element.props)
  assert.ok(requestsEntry, 'the route heading should render the session request entry')
  assert.equal(requestsEntry.props?.sessionId, 'agent-session-1')
  assert.match(routeContent, /gridTemplateColumns/u, 'route stages should use a vertically stacked, wrapping layout')
  assert.match(routeContent, /"height":28/u, 'vertical connectors should scale with the route stages')
  assert.doesNotMatch(routeContent, /codingns4dsh-magpie-tab-quota/u, 'quota and routing should share one tab')
  assert.match(routeContent, /Primary account/u)
  assert.match(routeContent, /88%/u)
  assert.match(routeContent, /12 \/ 100/u)
  await flush()
  assert.ok(routeSignal, 'opening the panel should start a route-aware read')
  assert.equal(routeSignal.aborted, false)

  const openTrigger = findTrigger(view.render())
  assert.ok(openTrigger)
  openTrigger.props.onClick()
  view.render()
  await setImmediate()
  assert.equal(routeSignal.aborted, true)
  assert.equal(routeAborts, 1)
  for (let attempt = 0; attempt < 8; attempt++) {
    await setImmediate()
    view.render()
  }
  assert.ok(findTrigger(view.render()), 'cancelling route refresh must not hide the usage trigger')
})

test('Agent 会话绑定更新后不会继续显示绑定前缓存的 Magpie 会话', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  let providerSessionId: string | undefined
  let subscriptionReads = 0
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) return {
        ok: true,
        value: {
          adapterId: 'claude-code',
          modelId: 'example-provider/model-one',
          ...(providerSessionId === undefined ? {} : { providerSessionId }),
        },
      }
      assert.ok(method.endsWith('/subscription'))
      subscriptionReads += 1
      const sessionId = providerSessionId ?? null
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'claude', modelId: 'example-provider/model-one', capturedAt: new Date().toISOString(), usageStatus: 'available',
            aggregate: { calls: 3, errors: 0, inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
            sessionId,
            session: sessionId === null ? null : {
              id: sessionId, agent: 'claude', calls: 1, errors: 0, inputTokens: 100, outputTokens: 50,
              cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.005,
            },
            routeStatus: (payload as { includeRoute?: boolean }).includeRoute ? 'unavailable' : 'not-requested', route: null,
          },
        },
      }
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const props = (running: boolean) => ({
    rpc,
    sessionId: 'dsh-session-1',
    useSession: (selector: (session: { readonly modelSelection: unknown; readonly running: boolean }) => unknown) => selector({ modelSelection: { modelId: 'example-provider/model-one' }, running }),
  })
  const view = createHookRenderer(component!, props(false) as never)
  t.after(() => view.dispose())

  const flushReads = async (expected: number): Promise<void> => {
    for (let attempt = 0; attempt < 12 && subscriptionReads < expected; attempt++) {
      await setImmediate()
      view.render()
    }
  }
  view.render()
  await flushReads(1)
  assert.equal(subscriptionReads, 1)

  view.render(props(true) as never)
  providerSessionId = 'agent-session-after-binding'
  view.render(props(false) as never)
  await flushReads(2)
  assert.equal(subscriptionReads, 2, 'binding a native Agent session must cause a fresh usage read')
  const findTrigger = (node: unknown): { readonly onClick: () => void } | null => {
    if (Array.isArray(node)) return node.map(findTrigger).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly className?: unknown; readonly children?: unknown; readonly onClick?: unknown } }
    if (element.type === 'button' && element.props?.className === 'codingns4dsh-subscription-trigger' && typeof element.props.onClick === 'function') {
      return { onClick: element.props.onClick as () => void }
    }
    return findTrigger(element.props?.children)
  }
  const trigger = findTrigger(view.render())
  assert.ok(trigger)
  trigger.onClick()
  assert.match(JSON.stringify(view.render()), /agent-session-after-binding/u)
})

test('旧版 Host 返回的普通订阅数据仍显示原用量入口', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  const rpc = {
    call: async (_channel: string, method: string) => method.endsWith('/session/get')
      ? { ok: true, value: { adapterId: 'claude-code', modelId: 'ordinary-model' } }
      : { ok: true, value: { primary: { remainingPercent: 42, resetsAt: null }, secondary: null, monthly: null } },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const view = createHookRenderer(component!, { rpc, sessionId: 'ordinary-session' })
  t.after(() => view.dispose())
  const findTrigger = (node: unknown): { readonly props: { readonly children: unknown } } | null => {
    if (Array.isArray(node)) return node.map(findTrigger).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly className?: unknown; readonly children?: unknown } }
    if (element.type === 'button' && element.props?.className === 'codingns4dsh-subscription-trigger') return { props: { children: element.props.children } }
    return findTrigger(element.props?.children)
  }
  const readText = (node: unknown): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(readText).join(' ')
    if (node === null || typeof node !== 'object') return ''
    return readText((node as { readonly props?: { readonly children?: unknown } }).props?.children)
  }
  let output: unknown
  let trigger: ReturnType<typeof findTrigger> = null
  for (let attempt = 0; attempt < 8 && trigger === null; attempt++) {
    await setImmediate()
    output = view.render()
    trigger = findTrigger(output)
  }
  assert.ok(trigger, 'ordinary subscription trigger should remain visible')
  assert.match(readText(trigger.props.children), /42/u)
  assert.doesNotMatch(readText(output), /Magpie/u)
})

test('Magpie 模型已确认但网关不可用时不回退显示 Command Code 订阅卡', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  const rpc = {
    call: async (_channel: string, method: string) => method.endsWith('/session/get')
      ? { ok: true, value: { adapterId: 'command-code', modelId: 'magpie/example-provider/model-one' } }
      : {
          ok: true,
          value: {
            providerUsage: { primary: { remainingPercent: 42, resetsAt: null }, secondary: null, monthly: null },
            magpie: {
              agent: 'commandcode', modelId: 'magpie/example-provider/model-one', capturedAt: new Date().toISOString(), usageStatus: 'unavailable',
              aggregate: null, sessionId: null, session: null, routeStatus: 'session-unavailable', route: null,
            },
          },
        },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const view = createHookRenderer(component!, { rpc, sessionId: 'command-code-magpie-session' })
  t.after(() => view.dispose())

  const findTrigger = (node: unknown): { readonly onClick: () => void } | null => {
    if (Array.isArray(node)) return node.map(findTrigger).find((item) => item !== null) ?? null
    if (node === null || typeof node !== 'object') return null
    const element = node as { readonly type?: unknown; readonly props?: { readonly className?: unknown; readonly children?: unknown; readonly onClick?: unknown } }
    if (element.type === 'button' && element.props?.className === 'codingns4dsh-subscription-trigger' && typeof element.props.onClick === 'function') {
      return { onClick: element.props.onClick as () => void }
    }
    return findTrigger(element.props?.children)
  }
  let output: unknown
  let trigger: ReturnType<typeof findTrigger> = null
  for (let attempt = 0; attempt < 8 && trigger === null; attempt++) {
    await setImmediate()
    output = view.render()
    trigger = findTrigger(output)
  }
  assert.ok(trigger)
  assert.match(JSON.stringify(output), /Magpie/u)
  assert.doesNotMatch(JSON.stringify(output), /42/u)
  trigger.onClick()
  const panel = view.render()
  const children = (panel as { readonly props: { readonly children: readonly unknown[] } }).props.children
  const popover = children.find((child) => typeof child === 'object' && child !== null
    && typeof (child as { readonly type?: unknown }).type === 'function') as { readonly type: (props: never) => unknown; readonly props: unknown } | undefined
  assert.ok(popover, 'Magpie popover should render its content component')
  assert.match(JSON.stringify(popover.type(popover.props as never)), /暂时无法读取 Magpie 用量/u)
})

interface TestElement {
  readonly type?: unknown
  readonly props?: {
    readonly children?: unknown
    readonly className?: unknown
    readonly role?: unknown
    readonly onClick?: unknown
    readonly disabled?: unknown
    readonly [key: string]: unknown
  }
}

/** 无 DOM 的组件树查找：只按元素属性匹配，不执行任何组件。 */
function findTestElement(node: unknown, predicate: (element: TestElement) => boolean): TestElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findTestElement(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }
  if (node === null || typeof node !== 'object') return null
  const element = node as TestElement
  if (predicate(element)) return element
  return findTestElement(element.props?.children, predicate)
}

/** 模态框是独立组件元素，查找后由测试直接展开它的内容树。 */
function findRequestDialogElement(node: unknown): TestElement | null {
  return findTestElement(node, (element) => typeof element.type === 'function'
    && element.props !== undefined
    && 'page' in element.props
    && 'onOffsetChange' in element.props
    && 'onClose' in element.props)
}

function renderRequestDialog(dialog: TestElement): unknown {
  return (dialog.type as (props: never) => unknown)(dialog.props as never)
}

/** 弹层里的请求明细直接复用管理页的 RequestsPage；测试再展开这一层读取内容。 */
function findRequestsPageElement(node: unknown): TestElement | null {
  return findTestElement(node, (element) => typeof element.type === 'function'
    && element.props !== undefined
    && 'page' in element.props
    && 'selectedSession' in element.props
    && 'onOffsetChange' in element.props)
}

function renderRequestsPageTree(dialog: TestElement): unknown {
  const pageElement = findRequestsPageElement(renderRequestDialog(dialog))
  assert.ok(pageElement, 'the dialog should embed the management request page')
  return (pageElement.type as (props: never) => unknown)(pageElement.props as never)
}

function renderRequestsPageContent(dialog: TestElement): string {
  return JSON.stringify(renderRequestsPageTree(dialog))
}

function magpieRequestFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    routeId: 1, time: '2026-10-24T01:20:05Z', agent: 'claude', provider: 'magpie', account: 'primary',
    requestedModel: 'group/auto-gpt-6-1-sol', servedModel: 'codex/gpt-6.1-sol', group: 'auto-gpt-6-1-sol', effort: 'xhigh',
    inputTokens: 1200, outputTokens: 340, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: null,
    cost: 0.004, priced: true, status: '200', durationMs: 2500, ttftMs: 600, firstTextMs: 620,
    firstReasoningMs: null, flowMs: null, sessionId: 'agent-session-1',
    ...overrides,
  }
}

test('路由卡片标题栏的查看请求按钮复用管理页请求视图并固定当前会话', async (t) => {
  const calls: { readonly endpoint: string; readonly payload: Record<string, unknown> }[] = []
  const requestsDialogRef = { current: null as never }
  const firstPage = {
    period: 'all', offset: 0, limit: 50, total: 120, hasMore: true,
    sessionId: 'agent-session-1', sessionAgent: 'claude',
    sessionName: 'Native DSH title',
    aggregate: {
      calls: 150, errors: 0, inputTokens: 4_900_000, outputTokens: 140_600, cacheReadTokens: 0, cacheWriteTokens: 0,
      reasoningTokens: null, cost: 0, unpriced: 150, credits: null, credited: null, timed: 150,
      ttftMs: 8_142.1, decodeMs: 1_342_857, decodeTokens: 140_600, decodeCount: 150,
    },
    sessionMetrics: { turns: 12, steps: 34 },
    items: [
      magpieRequestFixture({ time: '2026-10-25T01:20:05Z' }),
      magpieRequestFixture({ routeId: 2, status: '500', servedModel: null, cost: null }),
    ],
  }
  const secondPage = {
    period: 'all', offset: 50, limit: 50, total: 120, hasMore: true,
    sessionId: 'agent-session-1', sessionAgent: 'claude',
    sessionName: 'Native DSH title',
    aggregate: {
      calls: 150, errors: 0, inputTokens: 4_900_000, outputTokens: 140_600, cacheReadTokens: 0, cacheWriteTokens: 0,
      reasoningTokens: null, cost: 0, unpriced: 150, credits: null, credited: null, timed: 150,
      ttftMs: 8_142.1, decodeMs: 1_342_857, decodeTokens: 140_600, decodeCount: 150,
    },
    sessionMetrics: { turns: 12, steps: 34 },
    items: [magpieRequestFixture({ routeId: 51, time: '2026-10-23T01:20:05Z', requestedModel: 'group/auto-claude-5-opus', servedModel: 'claude/claude-5-opus' })],
  }
  const rpc = {
    call: async (_channel: string, endpoint: string, payload: unknown) => {
      const input = payload as { readonly offset: number }
      calls.push({ endpoint, payload: input as unknown as Record<string, unknown> })
      return { ok: true as const, value: input.offset === 0 ? firstPage : secondPage }
    },
  }
  const translate = resolveCodingNsTranslator()
  const view = createHookRenderer(MagpieRouteRequests, {
    rpc: rpc as never,
    sessionId: 'agent-session-1',
    sessionName: null,
    agent: 'claude',
    t: translate,
    requestsDialogRef,
  })
  t.after(() => view.dispose())

  let output: unknown = view.render()
  const requestsButton = findTestElement(output, (element) => element.type === 'button' && element.props?.className === 'codingns4dsh-magpie-route-requests')
  assert.ok(requestsButton, 'the route heading should offer a request entry next to the status badge')
  ;(requestsButton.props?.onClick as () => void)()
  for (let attempt = 0; attempt < 8; attempt++) {
    await setImmediate()
    output = view.render()
  }

  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.endpoint, 'magpie/usage/requests')
  assert.deepEqual(calls[0]!.payload, { period: 'all', offset: 0, limit: 50, sessionId: 'agent-session-1', sessionAgent: 'claude' })
  const dialog = findRequestDialogElement(output)
  assert.ok(dialog, 'clicking the entry should open the request dialog')
  const dialogTree = renderRequestDialog(dialog)
  assert.match(JSON.stringify(dialogTree), /"role":"dialog"/u)
  assert.match(JSON.stringify(dialogTree), /Magpie 请求/u)
  const overlay = findTestElement(dialogTree, (element) => element.type === 'div' && element.props?.className === 'codingns4dsh-magpie-requests-overlay')
  assert.equal((overlay?.props?.style as { readonly zIndex?: number } | undefined)?.zIndex, 2147483000, 'the request modal must stay above the right sidebar')
  assert.equal((overlay as { readonly ref?: unknown } | null)?.ref, requestsDialogRef, 'the portaled overlay must be registered as inside the usage popover for outside-pointer dismissal')
  const pageTree = renderRequestsPageTree(dialog)
  const pageContent = JSON.stringify(pageTree)
  assert.match(pageContent, /请求模型/u, 'the reused management view should render its table headers')
  assert.match(pageContent, /Native DSH title/u, 'the request dialog should display the matched DSH session name')
  assert.match(pageContent, /实际模型/u)
  assert.match(pageContent, /报告费用/u)
  assert.match(pageContent, /输出速度/u)
  assert.match(pageContent, /首字耗时/u)
  const statStrip = findTestElement(pageTree, (element) => Array.isArray(element.props?.stats))
  const stats = statStrip?.props?.stats
  assert.ok(Array.isArray(stats), 'the request page should render aggregate statistics')
  const tokens = stats.find((stat) => stat.label === translate('magpie.statTokens'))
  const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
  const { inputTokens, outputTokens, calls: totalCalls } = firstPage.aggregate
  assert.equal(tokens?.value, compact.format(inputTokens + outputTokens), 'the token total uses all requests')
  assert.equal(tokens?.detail, `${translate('magpie.metricInput')} ${compact.format(inputTokens)} · ${translate('magpie.metricOutput')} ${compact.format(outputTokens)}`)
  const requests = stats.find((stat) => stat.label === translate('magpie.statCalls'))
  assert.equal(requests?.value, new Intl.NumberFormat().format(totalCalls), 'the request count is not limited to the loaded page')
  assert.match(pageContent, /回合/u)
  assert.match(pageContent, /12/u)
  assert.match(pageContent, /步骤 34/u)
  assert.match(pageContent, /auto-gpt-6-1-sol/u)
  assert.match(pageContent, /gpt-6\.1-sol/u)
  assert.match(pageContent, /primary/u, 'the reused request view should render the account label')
  assert.match(pageContent, /500/u, 'failed requests should show their status')
  assert.match(pageContent, /2 \/ 120/u, 'the appended list should show how many requests are loaded out of the session total')
  assert.match(pageContent, /加载更多/u)

  const loadMore = findTestElement(renderRequestsPageTree(dialog), (element) => element.type === 'button' && element.props?.children === '加载更多')
  assert.ok(loadMore, 'the appended list should load the rest of the session on demand')
  ;(loadMore.props?.onClick as () => void)()
  for (let attempt = 0; attempt < 8; attempt++) {
    await setImmediate()
    output = view.render()
  }
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1]!.payload, { period: 'all', offset: 2, limit: 50, sessionId: 'agent-session-1', sessionAgent: 'claude' }, 'loading more keeps all dates in scope')
  const nextDialog = findRequestDialogElement(output)
  assert.ok(nextDialog)
  const nextContent = renderRequestsPageContent(nextDialog)
  assert.match(nextContent, /auto-gpt-6-1-sol/u, 'loading more keeps the rows already shown')
  assert.match(nextContent, /claude-5-opus/u, 'loading more appends the next page instead of replacing the list')
  assert.match(nextContent, /3 \/ 120/u)
  const nextPage = findRequestsPageElement(renderRequestDialog(nextDialog))
  assert.deepEqual((nextPage?.props?.page as { items: { time: string }[] }).items.map((item) => item.time), [
    '2026-10-25T01:20:05Z', '2026-10-24T01:20:05Z', '2026-10-23T01:20:05Z',
  ], 'requests from earlier dates remain in the appended list')

  const closeButton = findTestElement(renderRequestDialog(nextDialog), (element) => element.type === 'button' && element.props?.className === 'codingns4dsh-magpie-requests-close')
  assert.ok(closeButton)
  ;(closeButton.props?.onClick as () => void)()
  output = view.render()
  assert.equal(findRequestDialogElement(output), null, 'closing the dialog should remove it')
})

test('Codex request rows reconcile a stale provider id with the configured provider Agent', async () => {
  const paths: string[] = []
  const service = new MagpieUsageService({
    webApi: {
      async requestJson(path) {
        paths.push(path)
        if (path.startsWith('/api/usage/requests')) return {
          total: 1,
          rows: [{
            route_id: 22, t: '2026-10-24T01:20:05Z', agent: 'codex', session: 'codex-session',
            provider: 'grox-claude', req: 'group/auto-gpt-6-1-sol',
            model: 'gpt-6.1-sol', served: 'gpt-6.1-sol', status: 200,
          }],
        }
        if (path === '/api/providers') return { providers: [
          { id: 'grox-claude', name: 'Grox Claude', account: { Agent: 'claude' }, models: [{ id: 'gpt-6.1-sol' }] },
          { id: 'grox-codex', name: 'Grox Codex', account: { Agent: 'codex' }, models: [{ id: 'gpt-6.1-sol' }] },
        ] }
        throw new Error(`unexpected Magpie route: ${path}`)
      },
    },
  })

  const page = await service.readRequestPage({
    period: 'today', offset: 0, limit: 50, sessionId: 'codex-session', sessionAgent: 'codex',
  })
  assert.equal(page?.items[0]?.provider, 'grox-codex')
  assert.equal(page?.items[0]?.account, 'codex', 'a session row without providerAccount uses the configured provider account label')
  assert.deepEqual(paths, ['/api/usage?period=today', '/api/usage/requests?period=today&limit=100&offset=0&q=codex-session', '/api/providers'])
})

test('会话请求分页扫到整本账本末尾时给出精确总数，不再把最后一页标成还有更多', async () => {
  // `q` 是 Magpie 的自由文本候选过滤，`session` 里含有 ID 的其他会话行也会被带出来。
  // 149 条真实请求按时间从新到旧与这些行交错，旧的实现只按请求页大小截断候选，导致末尾丢失。
  const sessionId = 'dsh-session-1'
  const ledger: Record<string, unknown>[] = []
  for (let index = 0; index < 149; index++) {
    ledger.push({
      route_id: 1000 + index, t: `2026-10-${25 - Math.floor(index / 50)}T10:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}Z`,
      agent: 'dsh', session: sessionId, provider: 'grox-ds', req: 'group/auto-deepseek', model: 'deepseek-v4.1-flash', served: 'deepseek-v4.1-flash', status: 200,
    })
    if (index % 3 === 0) {
      ledger.push({
        route_id: 5000 + index, t: `2026-10-24T09:00:${String(index % 60).padStart(2, '0')}Z`,
        agent: 'claude', session: 'claude-other-session-1', provider: 'grox-claude', req: 'claude/model', model: 'model', served: 'model', status: 200,
      })
    }
  }
  ledger.sort((left, right) => String(right.t).localeCompare(String(left.t)))
  const paths: string[] = []
  const service = new MagpieUsageService({
    webApi: {
      async requestJson(path) {
        paths.push(path)
        const url = new URL(path, 'http://127.0.0.1:3430')
        assert.equal(url.searchParams.get('period'), 'all')
        const offset = Number(url.searchParams.get('offset'))
        const limit = Number(url.searchParams.get('limit'))
        return { total: ledger.length, rows: ledger.slice(offset, offset + limit) }
      },
    },
  })

  const first = await service.readRequestPage({ period: 'all', offset: 0, limit: 50, sessionId, sessionAgent: 'dsh' })
  assert.equal(first?.items.length, 50)
  assert.equal(first?.total, null, 'a page that stops at its probe does not know the identity total yet')
  assert.equal(first?.hasMore, true)
  assert.match(paths.find((path) => path.includes('/api/usage/requests')) ?? '', /limit=100&offset=0&q=dsh-session-1$/u, 'candidates are read in bounded pages')

  const second = await service.readRequestPage({ period: 'all', offset: 50, limit: 50, sessionId, sessionAgent: 'dsh' })
  assert.equal(second?.items.length, 50)
  assert.equal(second?.hasMore, true)

  const last = await service.readRequestPage({ period: 'all', offset: 100, limit: 50, sessionId, sessionAgent: 'dsh' })
  assert.equal(last?.items.length, 49, 'the last page keeps every remaining request of the session')
  assert.equal(last?.total, 149, 'the whole candidate window was read, so the exact total is known')
  assert.equal(last?.hasMore, false, 'the last page must not offer a next page')
  assert.equal(paths.filter((path) => path.includes('/api/usage/requests')).length, 5, 'each page reads only the candidate prefix it needs, not the whole ledger')
  assert.deepEqual(new Set([...first!.items, ...second!.items, ...last!.items].map((item) => item.time?.slice(0, 10))), new Set([
    '2026-10-25', '2026-10-24', '2026-10-23',
  ]), 'pagination preserves every date in the session history')
})

test('查看请求模态框在读取失败时给出重试，没有可绑定会话时不显示入口', async (t) => {
  let calls = 0
  const rpc = {
    call: async () => {
      calls += 1
      return calls === 1
        ? { ok: false as const, error: { code: 'CODINGNS_MAGPIE_DISABLED', message: 'disabled' } }
        : { ok: true as const, value: { period: 'today', offset: 0, limit: 50, total: 1, hasMore: false, sessionId: 'agent-session-1', sessionAgent: 'claude', items: [magpieRequestFixture()] } }
    },
  }
  const view = createHookRenderer(MagpieRouteRequests, {
    rpc: rpc as never,
    sessionId: 'agent-session-1',
    sessionName: null,
    agent: 'claude',
    t: resolveCodingNsTranslator(),
  })
  t.after(() => view.dispose())

  let output: unknown = view.render()
  const requestsButton = findTestElement(output, (element) => element.type === 'button' && element.props?.className === 'codingns4dsh-magpie-route-requests')
  assert.ok(requestsButton)
  ;(requestsButton.props?.onClick as () => void)()
  for (let attempt = 0; attempt < 8; attempt++) {
    await setImmediate()
    output = view.render()
  }
  let dialog = findRequestDialogElement(output)
  assert.ok(dialog)
  let content = renderRequestsPageContent(dialog)
  assert.match(content, /无法读取用量数据/u, 'the reused view should render its own unavailable notice')
  const retryButton = findTestElement(renderRequestDialog(dialog), (element) => element.type === 'button' && element.props?.className === 'codingns4dsh-magpie-requests-retry')
  assert.ok(retryButton, 'a failed read should offer retry')
  assert.equal(retryButton.props?.children, '刷新')
  ;(retryButton.props?.onClick as () => void)()
  for (let attempt = 0; attempt < 8; attempt++) {
    await setImmediate()
    output = view.render()
  }
  assert.equal(calls, 2)
  dialog = findRequestDialogElement(output)
  assert.ok(dialog)
  content = renderRequestsPageContent(dialog)
  assert.match(content, /1 \/ 1/u)
  assert.match(content, /auto-gpt-6-1-sol/u)

  const unboundView = createHookRenderer(MagpieRouteRequests, {
    rpc: rpc as never,
    sessionId: null,
    sessionName: null,
    agent: 'claude',
    t: resolveCodingNsTranslator(),
  })
  t.after(() => unboundView.dispose())
  assert.equal(findTestElement(unboundView.render(), (element) => element.type === 'button' && element.props?.className === 'codingns4dsh-magpie-route-requests'), null, 'a session without a Magpie binding cannot scope requests')
})

test('agy-cli 的池化窗口在 parseMagpieQuotas 与 parseMagpieQuotaCards 中自动合并去重', () => {
  const agyQuotaRow = {
    provider: 'agy-cli',
    name: 'Antigravity (local agy CLI)',
    user: 'zj59122.us@gmail.com',
    windows: [
      { name: 'Claude Opus 5.5', family: 'Claude', pool: 'Claude & GPT', used: 0, resetsAt: '2026-11-29T02:19:16Z' },
      { name: 'Claude Sonnet 5.5', family: 'Claude', pool: 'Claude & GPT', used: 0, resetsAt: '2026-11-29T02:19:16Z' },
      { name: 'Gemini 3.8 Flash', family: 'Gemini', pool: 'Gemini', used: 12, resetsAt: '2026-11-28T15:13:34Z' },
      { name: 'Gemini 4 Argon', family: 'Gemini', pool: 'Gemini 4 Argon', used: 0.03, resetsAt: '2026-11-28T15:22:33Z' },
      { name: 'Gemini 4 Hydrogen', family: 'Gemini', pool: 'Gemini', used: 12, resetsAt: '2026-11-28T15:13:34Z' },
      { name: 'Gemini 4 Neon', family: 'Gemini', pool: 'Gemini', used: 12, resetsAt: '2026-11-28T15:13:34Z' },
      { name: 'GPT-OSS 120B', family: 'GPT-OSS', pool: 'Claude & GPT', used: 0, resetsAt: '2026-11-29T02:19:16Z' },
      { name: 'Orchestrator (Neon)', family: 'Orchestrator', pool: 'Gemini', used: 12, resetsAt: '2026-11-28T15:13:34Z' },
      { name: '7 days', pool: 'Gemini', used: 12.9, resetsAt: '2026-11-28T15:13:34Z' },
      { name: '5 hours', pool: 'Gemini', used: 8.3, resetsAt: '2026-11-22T05:16:01Z' },
      { name: '7 days', pool: 'Claude & GPT', used: 0, resetsAt: '2026-11-29T02:19:16Z' },
      { name: '5 hours', pool: 'Claude & GPT', used: 0, resetsAt: '2026-11-22T07:19:16Z' },
      { name: '7 days', pool: 'Gemini 4 Argon', used: 0.03, resetsAt: '2026-11-28T15:22:33Z' },
    ],
  }

  const expectedWindows = [
    { name: 'Gemini · 5 hours', usedPercent: 8.3, remainingPercent: null, resetsAt: '2026-11-22T05:16:01Z' },
    { name: 'Gemini · 7 days', usedPercent: 12.9, remainingPercent: null, resetsAt: '2026-11-28T15:13:34Z' },
    { name: 'Claude & GPT · 5 hours', usedPercent: 0, remainingPercent: null, resetsAt: '2026-11-22T07:19:16Z' },
    { name: 'Claude & GPT · 7 days', usedPercent: 0, remainingPercent: null, resetsAt: '2026-11-29T02:19:16Z' },
    { name: 'Gemini 4 Argon · 7 days', usedPercent: 0.03, remainingPercent: null, resetsAt: '2026-11-28T15:22:33Z' },
  ]

  const sessionQuotas = parseMagpieQuotas([agyQuotaRow])
  assert.ok(sessionQuotas !== null)
  assert.deepEqual(
    sessionQuotas[0]!.windows.map((w) => ({
      name: w.name,
      usedPercent: w.usedPercent,
      remainingPercent: w.remainingPercent,
      resetsAt: w.resetsAt,
    })),
    expectedWindows,
  )

  const dashboardCards = parseMagpieQuotaCards([agyQuotaRow])
  assert.ok(dashboardCards !== null)
  assert.deepEqual(
    dashboardCards[0]!.windows.map((w) => ({
      name: w.name,
      usedPercent: w.usedPercent,
      remainingPercent: w.remainingPercent,
      resetsAt: w.resetsAt,
    })),
    expectedWindows,
  )

  // 已带池名前缀的 /v1/magpie/quotas 响应不会重复拼接前缀
  const preNamed = parseMagpieQuotas([{
    provider: 'agy-cli',
    name: 'Antigravity (local agy CLI)',
    windows: [
      { name: 'Gemini · 7 days', pool: 'Gemini', used: 12, remaining: 88, resetsAt: '2026-11-28T15:13:34Z' },
      { name: 'Gemini · 5 hours', pool: 'Gemini', used: 8, remaining: 92, resetsAt: '2026-11-22T05:16:01Z' },
    ],
  }])
  assert.deepEqual(preNamed?.[0]?.windows.map((w) => w.name), ['Gemini · 5 hours', 'Gemini · 7 days'])

  // 只有 family、没有 pool 的旧版按模型窗口也按模型族折叠并取最紧窗口
  const familyOnly = parseMagpieQuotas([{
    provider: 'antigravity',
    name: 'Antigravity',
    windows: [
      { name: 'Claude Opus 4.6 (Thinking)', family: 'Claude', used: 25, resetsAt: '2026-11-22T08:00:00Z' },
      { name: 'Claude Sonnet 4.6', family: 'Claude', used: 40, resetsAt: '2026-11-22T09:00:00Z' },
      { name: 'Gemini 3 Flash', family: 'Gemini', used: 10, resetsAt: '2026-11-22T07:00:00Z' },
      { name: 'Gemini 3.1 Pro (High)', family: 'Gemini', used: 60, resetsAt: '2026-11-22T06:00:00Z' },
      { name: 'GPT-OSS 120B (Medium)', family: 'GPT-OSS', used: 5, resetsAt: '2026-11-22T10:00:00Z' },
    ],
  }])
  assert.deepEqual(
    familyOnly?.[0]?.windows.map((w) => ({ name: w.name, usedPercent: w.usedPercent })),
    [
      { name: 'Gemini', usedPercent: 60 },
      { name: 'Claude', usedPercent: 40 },
      { name: 'GPT-OSS', usedPercent: 5 },
    ],
  )
})
