import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createExternalCompactionPressureAdapter, supportsExternalCompactionPressure } from '../src/dsh-capabilities/host/external-compaction-pressure-adapter.js'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'

const external = 'codingns-cli-pi'
const native = 'fixture-native'
const signal = new AbortController().signal
const header = (provider: string) => ({ config: { provider } })
const ownsPi = (provider: string | undefined) => provider === external
const getMethodDescriptor = (engine: object, key: string) => Object.getOwnPropertyDescriptor(engine, key)

class FixtureCompaction {
  readonly calls: unknown[][] = []
  async compactIfNeeded(agent: { session: { requestHeader(): ReturnType<typeof header> } }, trigger: string, callSignal: AbortSignal) {
    this.calls.push([trigger, agent.session.requestHeader().config.provider, callSignal])
    return 'automatic'
  }
  async compactPressure(_agent: unknown, proposed: ReturnType<typeof header>, callSignal: AbortSignal, requireBelowThreshold: boolean, summaryPaused?: boolean) {
    this.calls.push(summaryPaused === undefined
      ? ['switch', proposed.config.provider, callSignal, requireBelowThreshold]
      : ['switch', proposed.config.provider, callSignal, requireBelowThreshold, summaryPaused])
    return 'switch'
  }
  async compactNow() {
    this.calls.push(['manual'])
    return 'manual'
  }
}

const castContext = (ctx: Context) => ctx as unknown as {
  provide(name: string, service: unknown): unknown
  get(name: string): unknown
  waterfall<T>(name: string, payload: { agent: unknown }, next: () => T): T
}

test('automatic compaction guard is scoped to the tested Host version and requires lifecycle hooks', () => {
  assert.equal(supportsExternalCompactionPressure({}), false)
  const ctx = { get() {}, on() {} }
  for (const version of ['0.2.2-alpha.1', '0.2.2-alpha.2', '0.2.2-rc.5', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0-rc.2']) {
    const capability = createDshCapabilityRegistry(version, 'host', ctx).getProfile(ctx).capabilities.get('session.external-compaction-pressure')
    assert.equal(capability?.status, ['0.2.2-alpha.1', '0.4.0-rc.2'].includes(version) ? 'unavailable' : 'ready', version)
  }
})

test('root and isolated preset services skip only automatic external compaction and restore on unload', async () => {
  const context = new Context()
  const ctx = castContext(context)
  const root = new FixtureCompaction()
  let preset = new FixtureCompaction()
  let persisted = external
  let selected = external
  let enabled = true
  const agent = { session: { requestHeader: () => header(persisted) }, model: { current: () => ({ provider: selected }) } }
  const waterfall = <T>(name: string, next: () => T) => ctx.waterfall(name, { agent }, next)
  let resolvePreset = () => preset as unknown
  ctx.provide('compaction', root)
  ctx.provide('agentPresets', { serviceFor(owner: unknown, name: string) {
    assert.equal(owner, agent)
    assert.equal(name, 'compaction')
    return resolvePreset()
  } })
  const stop = createExternalCompactionPressureAdapter(context).install(provider => enabled && ownsPi(provider))
  try {
    assert.equal(await waterfall('agent/pre-step', () => root.compactIfNeeded(agent, 'pressure', signal)), null)
    assert.equal(await waterfall('agent/request-finish', () => preset.compactIfNeeded(agent, 'context-overflow', signal)), null)
    assert.equal(await waterfall('agent/request-error', () => preset.compactIfNeeded(agent, 'context-overflow', signal)), null)
    assert.deepEqual(root.calls, [])
    assert.deepEqual(preset.calls, [])

    persisted = native
    assert.equal(await waterfall('agent/pre-step', () => preset.compactIfNeeded(agent, 'pressure', signal)), 'automatic')
    assert.equal(await waterfall('agent/request', () => preset.compactPressure(agent, header(external), signal, true, true)), null)
    assert.deepEqual(preset.calls, [['pressure', native, signal]])
    assert.equal(await waterfall('agent/request-finish', () => preset.compactIfNeeded(agent, 'context-overflow', signal)), 'automatic')

    // When switching back, the stored header is still external; the proposed
    // native header must still get DSH's ordinary model-switch pressure check, preserving summaryPaused.
    persisted = external
    selected = native
    assert.equal(await waterfall('agent/request', () => preset.compactPressure(agent, header(native), signal, true, true)), 'switch')
    assert.equal(await preset.compactNow(), 'manual')
    assert.deepEqual(preset.calls, [['pressure', native, signal], ['context-overflow', native, signal], ['switch', native, signal, true, true], ['manual']])
    assert.equal(getMethodDescriptor(preset, 'compactNow'), undefined)

    persisted = native
    assert.equal(await waterfall('agent/pre-step', () => root.compactIfNeeded(agent, 'pressure', signal)), 'automatic')
    assert.equal(await waterfall('agent/request-error', () => root.compactIfNeeded(agent, 'context-overflow', signal)), 'automatic')
    assert.deepEqual(root.calls, [['pressure', native, signal], ['context-overflow', native, signal]])

    // An isolated preset can mount a later revision with a different engine.
    const previous = preset
    preset = new FixtureCompaction()
    persisted = selected = external
    assert.equal(await waterfall('agent/request', () => preset.compactPressure(agent, header(external), signal, true)), null)
    assert.deepEqual(preset.calls, [])
    enabled = false
    assert.equal(await waterfall('agent/pre-step', () => preset.compactIfNeeded(agent, 'pressure', signal)), 'automatic')
    enabled = true
    const retainedMethod = preset.compactIfNeeded.bind(preset)
    resolvePreset = () => undefined
    assert.equal(await waterfall('agent/pre-step', () => 'missing preset allowed'), 'missing preset allowed')
    await stop()
    await stop()
    for (const engine of [root, previous, preset]) {
      assert.equal(getMethodDescriptor(engine, 'compactIfNeeded'), undefined)
      assert.equal(getMethodDescriptor(engine, 'compactPressure'), undefined)
    }
    assert.equal(await waterfall('agent/pre-step', () => root.compactIfNeeded(agent, 'pressure', signal)), 'automatic')
    assert.equal(await retainedMethod(agent, 'pressure', signal), 'automatic')
  } finally {
    await stop()
    await context.fiber.dispose()
  }
})

const runtime = process.env.CODINGNS_STAGE0_RUNTIME_DIR
const compactionManifest = runtime === undefined ? undefined : join(runtime, 'dsh-compaction-basic', 'package.json')
const runtimeVersion = compactionManifest && existsSync(compactionManifest)
  ? JSON.parse(readFileSync(compactionManifest, 'utf8')).version
  : undefined

function resolveRuntimePackage(baseDir: string, name: string): string {
  const direct = join(baseDir, name, 'lib/index.js')
  if (existsSync(direct)) return direct
  const pnpmDir = dirname(dirname(dirname(baseDir)))
  if (existsSync(pnpmDir)) {
    const prefix = `@deepseek-ai+${name}@`
    for (const entry of readdirSync(pnpmDir)) {
      if (!entry.startsWith(prefix)) continue
      const candidate = join(pnpmDir, entry, 'node_modules/@deepseek-ai', name, 'lib/index.js')
      if (existsSync(candidate)) return candidate
    }
  }
  return direct
}

// The agent event dispatcher, journal, token meter and compaction middleware are
// the npm runtime's. Inputs and summary failure are synthetic and use no provider.
test('alpha.3/alpha.4 Pi 292 regression through the shipped compaction listeners', { skip: runtime === undefined }, async () => {
  assert.ok(runtimeVersion === '0.2.3-alpha.3' || runtimeVersion === '0.2.3-alpha.4', `unexpected runtime version: ${String(runtimeVersion)}`)
  const [cordis, agents, sessions, projections, meter, compact, llm] = await Promise.all([
    'cordis', 'dsh-agent', 'dsh-session', 'dsh-session-projection', 'dsh-token-meter', 'dsh-compaction-basic', 'dsh-llm',
  ].map(name => import(pathToFileURL(resolveRuntimePackage(runtime!, name)).href)))
  const ctx = new cordis.Context()
  const pricing: string[] = []
  const downstream: string[] = []
  let summaryCalls = 0
  let pruneCalls = 0
  let enabled = true
  const route = (provider: string) => ({ provider, model: 'fixture' })
  ctx.provide('sessions', {})
  ctx.provide('llm', {
    imageRequestPricing: () => undefined,
    async resolveModelInfo(provider: string) {
      pricing.push(provider)
      return { context: { contextWindow: provider === native ? 1_000_000 : 512 } }
    },
  })
  ctx.provide('toolResultPruner', { pruneSession() { pruneCalls++ } })
  class SummarySpy extends compact.BasicCompactionEngine {
    async summarize() {
      summaryCalls++
      throw new llm.LlmError('summary context overflow', llm.CONTEXT_WINDOW_EXCEEDED_CODE)
    }
  }
  const projection = ctx.plugin(projections.SessionProjectionRegistry)
  await projection.await()
  const tokenMeter = ctx.plugin(meter.TokenMeter)
  await tokenMeter.await()
  const engine = ctx.plugin(SummarySpy, { auto: true, headroomTokens: 16, retainTokens: 16 })
  await engine.await()
  const basic = ctx.get('compaction')[Symbol.for('cordis.original')]
  let session: any
  if (typeof sessions.Session === 'function') {
    session = new sessions.Session('pi-292')
  } else {
    const [sessionStore, sessionData] = await Promise.all([
      import(pathToFileURL(resolveRuntimePackage(runtime!, 'dsh-session-store')).href),
      import(pathToFileURL(resolveRuntimePackage(runtime!, 'dsh-session-data')).href),
    ])
    const dataService = {
      isLive: () => true,
      register: () => () => {},
      getState: () => undefined,
      getStates: () => ({ asOfSeq: 0, states: {}, meta: {} }),
    }
    const data = new sessionData.ArraySessionData({
      header: sessions.buildSessionHeader('pi-292'),
      inheritedEventCount: 0,
      events: [],
    }, dataService)
    session = sessionStore.Session.fromData(data, { mode: 'create' })
  }
  const agent = { ctx, session, options: route(external), model: { current: () => route(external) } }
  const events = agents.agentEvents(ctx, agent)
  const logHeader = (provider: string, reason: string) => session.append('request/header', { header: { config: route(provider) }, reason })
  const preStep = (provider: string, step: number) => events.waterfall('agent/pre-step', {
    turn: 0, step, messages: [], signal, modelSelection: route(provider),
  }, async () => ({ kind: 'enter', messages: [] }))
  const request = (provider: string, step: number) => events.waterfall('agent/request', { turn: 0, step, signal }, async () => {
    downstream.push('request')
    return route(provider)
  })
  const error = (provider: string, step: number, code = llm.CONTEXT_WINDOW_EXCEEDED_CODE) => events.waterfall('agent/request-error', {
    turn: 0, step, provider, signal, failure: { message: 'fixture request failed', code },
  }, async () => { downstream.push(code); return undefined })
  const stop = createExternalCompactionPressureAdapter(ctx).install(provider => enabled && ownsPi(provider))
  try {
    session.append('turn/start', { turn: 0 })
    logHeader(native, 'initial')
    assert.equal((await preStep(external, 0)).kind, 'enter', 'native-to-Pi model switch bypasses automatic pressure')
    assert.deepEqual(pricing, [])
    logHeader(external, 'change')
    for (let step = 1; step <= 292; step++) {
      const message = llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Pi transcript '.repeat(64) }] })
      session.append('user/message', message, { surfaceOp: 'append' })
      assert.equal((await preStep(external, step)).kind, 'enter')
      assert.deepEqual(await request(external, step), route(external))
      assert.equal(await error(external, step), undefined, 'preserve the request failure, without manufacturing a retry')
    }
    assert.equal(await error(external, 293, 'TRANSIENT'), undefined)
    assert.equal(downstream.filter(value => value === 'request').length, 292)
    assert.equal(downstream.filter(value => value === llm.CONTEXT_WINDOW_EXCEEDED_CODE).length, 292)
    assert.equal(downstream.at(-1), 'TRANSIENT')
    assert.equal(summaryCalls, 0)
    assert.equal(pruneCalls, 0)
    assert.equal(session.surface.replaceGeneration, 0)
    assert.deepEqual(pricing, [])

    assert.equal((await preStep(native, 294)).kind, 'enter', 'Pi-to-native switch uses the fixed step route')
    logHeader(native, 'change')
    assert.equal((await preStep(native, 295)).kind, 'enter', 'native pressure runs despite a different live selection')
    assert.deepEqual(pricing, [native, native])
    assert.equal(await error(native, 295), undefined)
    assert.equal(pruneCalls, 1, 'native overflow still reaches DSH recovery')
    assert.ok(summaryCalls > 0, 'the fixture reaches the summary spy when unguarded')
    const nativeSummaryCalls = summaryCalls

    logHeader(external, 'change')
    enabled = false
    await preStep(external, 296)
    assert.equal(pricing.at(-1), external, 'provider ownership updates on each call')
    enabled = true
    await stop()
    assert.equal(getMethodDescriptor(basic, 'compactIfNeeded'), undefined)
    assert.equal(getMethodDescriptor(basic, 'compactPressure'), undefined)
    const beforeUnloadCheck = summaryCalls
    assert.equal(await error(external, 297), undefined)
    assert.equal(pruneCalls > 1, true)
    assert.ok(summaryCalls > beforeUnloadCheck && beforeUnloadCheck >= nativeSummaryCalls)
  } finally {
    await stop()
    await ctx.fiber.dispose()
  }
})

test('missing, incompatible and immutable compaction services leave agent boundaries intact', async () => {
  const context = new Context()
  const ctx = castContext(context)
  const partial = { compactNow() { return 'manual-only' } }
  const frozen = Object.freeze(new FixtureCompaction())
  let preset: unknown
  ctx.provide('compaction', partial)
  ctx.provide('agentPresets', { serviceFor: () => preset })
  const stop = createExternalCompactionPressureAdapter(context).install(ownsPi)
  try {
    for (const service of [undefined, partial, frozen]) {
      preset = service
      const agent = { session: { requestHeader: () => header(external) }, model: { current: () => ({ provider: external }) } }
      assert.equal(await ctx.waterfall('agent/request', { agent }, () => 'continued'), 'continued')
    }
    assert.equal(partial.compactNow(), 'manual-only')
    assert.equal(getMethodDescriptor(frozen, 'compactPressure'), undefined)
  } finally {
    await stop()
    await context.fiber.dispose()
  }
})
