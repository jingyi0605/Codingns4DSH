import assert from 'node:assert/strict'
import test from 'node:test'
import { DSH_TESTED_VERSION } from '../src/shared/contracts/version.js'
import { createElement, useMemo, useState, useSyncExternalStore } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import { createSessionPerformanceAdapter } from '../src/dsh-capabilities/host/session-performance-adapter.js'
import { createSessionPerformancePresentation } from '../src/dsh-capabilities/client/session-performance-adapter.js'
import { MagpieContextMeter } from '../src/client/magpie-context-meter.js'
import { AntigravityContextMeter } from '../src/client/antigravity-context-meter.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'
import { CODEX_PERFORMANCE_PROJECTION } from '../src/shared/codex-performance.js'
import { ANTIGRAVITY_CONTEXT_PROJECTION, CLAUDE_PERFORMANCE_PROJECTION, GROK_CONTEXT_PROJECTION, GROK_PERFORMANCE_PROJECTION, PI_PERFORMANCE_PROJECTION } from '../src/shared/request-performance.js'
import { createPresentationSlots } from './fixtures/presentation-slots.ts'
import { createHookRenderer } from './fixtures/react-hook-renderer.ts'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { codexPerformanceProjection } from '../src/host/cli-adapters/codex-performance-projection.js'
import { claudePerformanceProjection } from '../src/host/cli-adapters/claude-performance-projection.js'
import { grokContextProjection, grokPerformanceProjection } from '../src/host/cli-adapters/grok-performance-projection.js'
import { antigravityContextProjection } from '../src/host/cli-adapters/provider-context-projection.js'
import { knownAntigravityContextWindow } from '../src/host/cli-adapters/model-catalog.js'
import { countSessionTurnSteps } from '../src/host/cli-adapters/session-performance-projection.js'
import { createCodingNsNativeSessionBridge } from '../src/host/native-session-bridge.js'

test('session turn and step counts fold completed native steps across the full history', () => {
  assert.deepEqual(countSessionTurnSteps([
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'step/end', data: { turn: 1, step: 2 } },
    { type: 'step/end', data: { turn: 2, step: 1 } },
    { type: 'assistant/attempt', data: { turn: 99 } },
  ]), { turns: 2, steps: 3 })
  assert.deepEqual(countSessionTurnSteps([]), { turns: 0, steps: 0 })
})

test('performance capability routes reject older API generations and probe newer hosts structurally', () => {
  const slots = createPresentationSlots()
  const context = { slots, sessionProjections: { register() {} } }
  for (const runtime of ['host', 'client'] as const) {
    for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2', '0.2.1-alpha.2']) {
      const profile = createDshCapabilityRegistry(version, runtime, context).getProfile(context)
      assert.equal(profile.capabilities.get('session.external-performance')?.status, 'unavailable')
      assert.ok(profile.diagnostics.some(item => item.capability === 'session.external-performance' && item.code === 'CAPABILITY_VERSION_UNSUPPORTED'))
    }
    for (const version of ['0.2.1-alpha.3', '0.2.1-alpha.4', '0.2.1-alpha.5', '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.3.0-alpha.1', '1.0.0']) {
      assert.equal(createDshCapabilityRegistry(version, runtime, context).getProfile(context).capabilities.get('session.external-performance')?.status, 'ready')
    }
    assert.equal(createDshCapabilityRegistry('0.2.1-alpha.3', runtime, {}).getProfile({}).capabilities.get('session.external-performance')?.status, 'unavailable')
  }
})

test('Host projection registration reads optional services through get and disposes registration', async () => {
  let registered: unknown, removed = 0
  const service = { register(value: unknown) { registered = value; return () => { removed++ } } }
  const context = { get: (key: string) => key === 'sessionProjections' ? service : undefined }
  const definition = { key: 'test' }
  const dispose = await createSessionPerformanceAdapter(context).install(definition)
  assert.equal(registered, definition)
  await dispose()
  assert.equal(removed, 1)
})

test('native activity UI uses corrected Codex statistics and preserves native sessions, inject, locale, settings, and disposal', async () => {
  const slots = createPresentationSlots()
  const root = slots.register({ name: 'root', children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } } }, (() => null) as never)
  let adapter = 'codex'
  const Native = (props: any) => createElement('span', undefined, JSON.stringify(props.useProjection('sessionStats')))
  const inject = () => ({ usePerformanceUsage: () => 'compact' })
  const native = slots.register({ name: 'conversation.composer.dock', id: 'activity', priority: 100, locale: 'codingns', inject }, Native as never)
  const dispose = createSessionPerformancePresentation({ slots }).install(() => adapter, createElement, { useMemo, useSyncExternalStore })
  const entries = slots.core.entriesOfSlot('conversation.composer.dock')
  assert.equal(entries.length, 1)
  assert.notEqual(entries[0]!.component, Native)
  assert.equal(entries[0]!.inject, inject)
  assert.equal(entries[0]!.locale, 'codingns')
  const Wrapper = entries[0]!.component as any
  const original = { turns: 1, steps: 5, toolMs: 20, decodeTokens: 1000, decodeMs: 59, llmMs: 59, ttftMs: 0, ttftSteps: 1 }
  let corrected: unknown = { ...original, decodeMs: 10_000 }
  const calls: string[] = []
  const render = () => renderToStaticMarkup(createElement(Wrapper, { sessionId: 'test', useProjection: (key: string) => {
    calls.push(key); return [CODEX_PERFORMANCE_PROJECTION, GROK_PERFORMANCE_PROJECTION, CLAUDE_PERFORMANCE_PROJECTION].includes(key) ? corrected : original
  } }))
  assert.match(render(), /10000/)
  assert.deepEqual(calls, ['sessionStats', CODEX_PERFORMANCE_PROJECTION])
  adapter = 'grok'
  assert.match(render(), /10000/)
  assert.deepEqual(calls.slice(-2), ['sessionStats', GROK_PERFORMANCE_PROJECTION])
  adapter = 'claude-code'
  assert.match(render(), /10000/)
  assert.deepEqual(calls.slice(-2), ['sessionStats', CLAUDE_PERFORMANCE_PROJECTION])
  corrected = undefined
  assert.match(render(), /decodeMs&quot;:0/)
  adapter = 'dsh'
  assert.match(render(), /decodeMs&quot;:59/)
  dispose()
  assert.equal(slots.core.entriesOfSlot('conversation.composer.dock')[0]!.component, Native)
  native(); root()
  await Promise.resolve()
})

test('Claude Code uses source timing when the Claude performance projection is available', () => {
  const slots = createPresentationSlots()
  const root = slots.register({ name: 'root', children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } } }, (() => null) as never)
  const Native = (props: any) => createElement('span', undefined, JSON.stringify(props.useProjection('sessionStats')))
  slots.register({ name: 'conversation.composer.dock', id: 'activity' }, Native as never)
  const dispose = createSessionPerformancePresentation({ slots }).install(() => 'claude-code', createElement, { useMemo, useSyncExternalStore })
  const Wrapper = slots.core.entriesOfSlot('conversation.composer.dock')[0]!.component as any
  const original = { turns: 1, steps: 2, toolMs: 2100, llmMs: 169000, decodeTokens: 3108, decodeMs: 2, ttftMs: 114446, ttftSteps: 1 }
  const source = { ...original, decodeTokens: 630, decodeMs: 10_000, ttftMs: 1_000, ttftSteps: 1 }
  const render = () => renderToStaticMarkup(createElement(Wrapper, {
    sessionId: 'claude-session',
    useProjection: (key: string) => key === CLAUDE_PERFORMANCE_PROJECTION ? source : key === 'sessionStats' ? original : undefined,
  }))
  const html = render()
  assert.match(html, /169000/)
  assert.match(html, /decodeTokens&quot;:630/)
  assert.match(html, /decodeMs&quot;:10000/)
  assert.match(html, /ttftMs&quot;:1000/)
  assert.match(html, /ttftSteps&quot;:1/)
  dispose()
  root()
})

test('Pi uses observed source timing when the Pi performance projection is available', () => {
  const slots = createPresentationSlots()
  const root = slots.register({ name: 'root', children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } } }, (() => null) as never)
  const Native = (props: any) => createElement('span', undefined, JSON.stringify(props.useProjection('sessionStats')))
  slots.register({ name: 'conversation.composer.dock', id: 'activity' }, Native as never)
  const dispose = createSessionPerformancePresentation({ slots }).install(() => 'pi', createElement, { useMemo, useSyncExternalStore })
  const Wrapper = slots.core.entriesOfSlot('conversation.composer.dock')[0]!.component as any
  const original = { turns: 1, steps: 1, toolMs: 500, llmMs: 1000, decodeTokens: 40, decodeMs: 10, ttftMs: 100, ttftSteps: 1 }
  const source = { ...original, decodeTokens: 40, decodeMs: 400, ttftMs: 15 }
  const calls: string[] = []
  const render = () => renderToStaticMarkup(createElement(Wrapper, {
    sessionId: 'pi-session',
    useProjection: (key: string) => {
      calls.push(key)
      return key === PI_PERFORMANCE_PROJECTION ? source : key === 'sessionStats' ? original : undefined
    },
  }))
  const html = render()
  assert.match(html, /decodeMs&quot;:400/)
  assert.deepEqual(calls, ['sessionStats', PI_PERFORMANCE_PROJECTION])
  dispose()
  root()
})

test('Grok context uses provider occupancy while preserving the native composer and its child slots', async () => {
  const slots = createPresentationSlots()
  const root = slots.register({ name: 'root', children: { 'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' } } }, (() => null) as never)
  const Native = (props: any) => {
    props.renderSlot('conversation.input.left')
    return createElement('span', undefined, JSON.stringify({ pressure: props.useProjection('contextPressure'), breakdown: props.useProjection('contextBreakdown') }))
  }
  const inject = () => ({}), store = {}, select = () => ({})
  const native = slots.register({ name: 'conversation.composer.bar', inject, store, select, locale: 'native', children: {
    'conversation.composer.dock': { kind: 'list', scope: 'session' }, 'conversation.input.left': { kind: 'list', scope: 'session' },
  } }, Native as never)
  const action = slots.register({ name: 'conversation.input.left', id: 'test' }, (() => null) as never)
  let adapter = 'grok'
  const dispose = createSessionPerformancePresentation({ slots }).install(() => adapter, createElement, { useMemo, useSyncExternalStore })
  const entry = slots.core.entriesOfSlot('conversation.composer.bar')[0]!
  assert.notEqual(entry.component, Native)
  assert.equal(entry.inject, inject)
  assert.equal(entry.store, store)
  assert.equal(entry.select, select)
  assert.equal(entry.locale, 'native')
  assert.equal(slots.core.entriesOfSlot('codingns.grok-context.conversation.input.left').length, 1)
  const calls: string[] = []
  let pressure: unknown = { contextWindow: 256000, pressureTokens: 19411 }
  const original = { contextWindow: 256000, pressureTokens: 38223 }
  const render = () => renderToStaticMarkup(createElement(entry.component as any, { sessionId: 'test', renderSlot: (name: string) => calls.push(name),
    useProjection: (key: string) => key === GROK_CONTEXT_PROJECTION ? pressure : key === 'contextPressure' ? original : { systemTokens: 100 },
  }))
  const html = render()
  assert.match(html, /19411/)
  assert.doesNotMatch(html, /38223|systemTokens/)
  assert.equal(calls[0], 'codingns.grok-context.conversation.input.left')
  adapter = 'dsh'
  assert.match(render(), /38223/)
  assert.match(render(), /systemTokens/)
  adapter = 'grok'; pressure = undefined
  assert.doesNotMatch(render(), /38223/)
  dispose()
  assert.equal(slots.core.entriesOfSlot('conversation.composer.bar')[0]!.component, Native)
  assert.equal(slots.entries('codingns.grok-context.conversation.input.left').length, 0)
  action(); native(); root()
  await Promise.resolve()
})

test('Antigravity composer displays the last model call when total billed input exceeds the window', () => {
  const projection = antigravityContextProjection
  const route = (provider: string, model: string, contextWindow = 1_048_576) => ({ type: 'request/context', data: { provider, model, contextWindow } })
  const sample = (usage: object) => ({ type: 'assistant/attempt', data: { stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] } })
  const nativePressure = { pressureTokens: 1_080_000, contextWindow: 1_048_576 }
  const billed = { inputTokens: 180_000, cacheReadTokens: 900_000, outputTokens: 500 }
  const slots = createPresentationSlots()
  slots.register({ name: 'root', children: { 'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' } } }, (() => null) as never)
  const Native = (props: any) => {
    const pressure = props.useProjection('contextPressure')
    const breakdown = props.useProjection('contextBreakdown')
    const percent = pressure?.pressureTokens === undefined || pressure.contextWindow === undefined
      ? undefined : Math.min(100, Math.round(pressure.pressureTokens / pressure.contextWindow * 100))
    return createElement('span', undefined, JSON.stringify({ percent, breakdown }))
  }
  slots.register({ name: 'conversation.composer.bar', children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } } }, Native as never)
  let adapter = 'antigravity'
  let state = projection.apply(projection.init(), route('codingns-cli-antigravity', 'unknown-model', 1_000_000))
  let magpieSnapshot: any = null
  const locale = {
    bind: () => resolveCodingNsTranslator(), getSnapshot: () => ({ active: 'zh', locales: [], revision: 0 }),
    subscribe: () => () => undefined, register: () => () => undefined,
  }
  const dispose = createSessionPerformancePresentation({ slots }).install(() => adapter, createElement, { useMemo, useSyncExternalStore }, {
    antigravityContext: props => createElement(AntigravityContextMeter, { ...props, locale }),
    magpieContext: { component: () => null, rpc: {}, useSnapshot: () => magpieSnapshot },
  })
  try {
    const Composer = slots.entries('conversation.composer.bar')[0]!.component as any
    const Dock = slots.entries('codingns.grok-context.conversation.composer.dock')
      .find(entry => entry.options.id === 'codingns-antigravity-context')!.component
    const props = {
      sessionId: 'antigravity-session',
      useProjection: (key: string) => key === ANTIGRAVITY_CONTEXT_PROJECTION ? projection.wire.view(state)
        : key === 'contextPressure' ? nativePressure : { systemTokens: 500 },
    }
    const render = () => renderToStaticMarkup(createElement(Composer, props))
    const renderDock = () => renderToStaticMarkup(createElement(Dock, props))
    state = projection.apply(state, sample({ inputTokens: 588_044, cacheReadTokens: 3_293_145 }))
    assert.deepEqual(projection.wire.view(state), {})
    assert.doesNotMatch(render(), /percent/)
    assert.doesNotMatch(renderDock(), /<button|上下文/u, 'no standalone context button before native data arrives')
    state = projection.apply(state, sample({ ...billed, contextTokens: 187_713 }))
    assert.deepEqual(projection.wire.view(state), { pressureTokens: 187_713 })
    assert.doesNotMatch(render(), /percent/)
    assert.doesNotMatch(renderDock(), /<button/u)
    magpieSnapshot = { usedTokens: 20_000, contextWindow: 500_000 }
    assert.match(render(), /percent&quot;:4/)
    assert.equal(renderDock(), '')
    magpieSnapshot = null
    state = projection.apply(state, sample({ ...billed, contextWindow: 1_000_000, contextTokens: 187_713 }))
    assert.match(render(), /percent&quot;:19/)
    assert.match(renderDock(), /data-codingns-antigravity-compaction-anchor/u)
    assert.doesNotMatch(renderDock(), /<button/u)
    const neonWindow = knownAntigravityContextWindow('gemini-4-neon')
    assert.ok(neonWindow !== undefined && neonWindow !== 1_000_000)
    state = projection.apply(state, route('codingns-cli-antigravity', 'gemini-4-neon', 1_000_000))
    assert.doesNotMatch(render(), /percent/)
    state = projection.apply(state, sample({ ...billed, contextTokens: 187_713 }))
    assert.deepEqual(projection.wire.view(state), { pressureTokens: 187_713, contextWindow: neonWindow })
    assert.match(render(), new RegExp(`percent&quot;:${Math.round(187_713 / neonWindow * 100)}`))
    assert.match(renderDock(), /data-codingns-antigravity-compaction-anchor/u)
    assert.doesNotMatch(renderDock(), /<button/u)
    state = projection.apply(state, route('codingns-cli-antigravity', 'gemini-4-argon'))
    state = projection.apply(state, sample(billed))
    assert.doesNotMatch(render(), /percent/)
    state = projection.apply(state, sample({ ...billed, contextWindow: 1_048_576, contextTokens: 130_000 }))
    state = projection.apply(state, sample(billed))
    assert.deepEqual(projection.wire.view(state), { pressureTokens: 130_000, contextWindow: 1_048_576 })
    assert.match(render(), /percent&quot;:12/)
    assert.match(renderDock(), /data-codingns-antigravity-compaction-anchor/u)
    assert.doesNotMatch(renderDock(), /<button/u)
    assert.doesNotMatch(render(), /systemTokens/)
    state = projection.apply(state, route('codingns-cli-antigravity', 'gemini-4-hydrogen'))
    assert.doesNotMatch(render(), /percent/)
    state = projection.apply(state, route('codingns-cli-zcode', 'glm'))
    state = projection.apply(state, sample({ ...billed, contextWindow: 1_000_000, contextTokens: 20_000 }))
    assert.deepEqual(projection.wire.view(state), {})
    adapter = 'dsh'
    assert.match(render(), /percent&quot;:100/)
    assert.match(render(), /systemTokens/)
    assert.equal(renderDock(), '')
  } finally {
    dispose()
  }
  assert.equal(slots.entries('conversation.composer.dock').some(entry => entry.options.id === 'codingns-antigravity-context'), false)
})

test('Magpie context keeps the native meter and projects Magpie pressure without a duplicate trigger', () => {
  const slots = createPresentationSlots()
  const root = slots.register({ name: 'root', children: { 'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' } } }, (() => null) as never)
  const Native = (props: any) => createElement('span', undefined, JSON.stringify({
    pressure: props.useProjection('contextPressure'),
    breakdown: props.useProjection('contextBreakdown'),
  }))
  slots.register({ name: 'conversation.composer.bar', children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } } }, Native as never)
  const Magpie = () => createElement('span', { 'data-magpie-context': true }, 'magpie')
  let snapshot: any = null
  const dispose = createSessionPerformancePresentation({ slots }).install(() => 'dsh', createElement, { useMemo, useSyncExternalStore }, {
    magpieContext: { component: Magpie, rpc: {}, useSnapshot: () => snapshot },
  })
  const source = slots.entries('conversation.composer.dock').find((entry) => entry.options.id === 'codingns-magpie-context')
  const mirrored = slots.entries('codingns.grok-context.conversation.composer.dock').find((entry) => entry.options.id === 'codingns-magpie-context')
  assert.ok(source)
  assert.ok(mirrored)
  const composer = slots.entries('conversation.composer.bar')[0]!.component as any
  const render = () => renderToStaticMarkup(createElement(composer, {
    sessionId: 'magpie-session',
    useProjection: (key: string) => key === 'contextPressure' ? { pressureTokens: 42 } : { systemTokens: 7 },
  }))
  assert.match(render(), /42/)
  snapshot = { usedTokens: 19_411, contextWindow: 256_000 }
  assert.match(render(), /19411/)
  assert.doesNotMatch(render(), /systemTokens/)
  dispose()
  assert.equal(slots.entries('conversation.composer.dock').some((entry) => entry.options.id === 'codingns-magpie-context'), false)
  assert.equal(slots.entries('codingns.grok-context.conversation.composer.dock').some((entry) => entry.options.id === 'codingns-magpie-context'), false)
  root()
})

test('Magpie context enhancer has no standalone trigger while the native meter is unavailable', () => {
  const html = renderToStaticMarkup(createElement(MagpieContextMeter, { rpc: {}, sessionId: 'ordinary-session' }))
  assert.doesNotMatch(html, /<button/u)
  assert.match(html, /data-codingns-magpie-context-enhancer/u)
})

test('composer context preserves hook order and native state as Magpie data arrives and clears', () => {
  const slots = createPresentationSlots()
  const root = slots.register({ name: 'root', children: { 'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' } } }, (() => null) as never)
  const Native = (props: any) => {
    const pressure = props.useProjection('contextPressure')
    const breakdown = props.useProjection('contextBreakdown')
    const [open] = useState('native-meter-state')
    return createElement('span', undefined, JSON.stringify({ pressure, breakdown, open }))
  }
  slots.register({ name: 'conversation.composer.bar', children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } } }, Native as never)
  let snapshot: any = null
  let adapter = 'codex'
  const dispose = createSessionPerformancePresentation({ slots }).install(() => adapter,
    (component, props) => (component as (props: any) => any)(props), { useMemo, useSyncExternalStore }, {
      magpieContext: { component: () => null, rpc: {}, useSnapshot: () => snapshot },
    })
  const Composer = slots.entries('conversation.composer.bar')[0]!.component as (props: any) => any
  const view = createHookRenderer(Composer, {
    sessionId: 'new-codex',
    useProjection(key: string) {
      useState(key)
      return key === 'contextPressure' ? { pressureTokens: 42 } : { systemTokens: 7 }
    },
  }, { checkHookOrder: true })
  try {
    assert.match(JSON.stringify(view.render()), /42/)
    snapshot = { usedTokens: 19_411, contextWindow: 256_000 }
    assert.match(JSON.stringify(view.render()), /19411/)
    assert.match(JSON.stringify(view.render()), /native-meter-state/)
    adapter = 'dsh'
    snapshot = null
    assert.match(JSON.stringify(view.render()), /systemTokens/)
    snapshot = { usedTokens: 30_000, contextWindow: 270_000 }
    assert.match(JSON.stringify(view.render()), /30000/)
  } finally {
    view.dispose()
    dispose()
    root()
  }
})

test('performance UI follows late native registration and replacement', async () => {
  const slots = createPresentationSlots()
  const root = slots.register({ name: 'root', children: { 'conversation.composer.dock': { kind: 'list', scope: 'session' } } }, (() => null) as never)
  const dispose = createSessionPerformancePresentation({ slots }).install(() => 'codex', createElement, { useMemo, useSyncExternalStore })
  const first = slots.register({ name: 'conversation.composer.dock', id: 'activity' }, (() => null) as never)
  await Promise.resolve()
  assert.equal(slots.entries('conversation.composer.dock').length, 2)
  first()
  await Promise.resolve()
  assert.equal(slots.entries('conversation.composer.dock').length, 0)
  const second = slots.register({ name: 'conversation.composer.dock', id: 'activity' }, (() => null) as never)
  await Promise.resolve()
  assert.equal(slots.entries('conversation.composer.dock').length, 2)
  dispose(); second(); root()
})

// Read verified Stage0 libraries into memory only; no profile, server, persistence, or CLI is started.
const runtime = process.env.CODINGNS_STAGE0_RUNTIME_DIR
  ?? join(homedir(), `.local/share/codingns/deepseek-harness/${DSH_TESTED_VERSION}/node_modules/@deepseek-ai`)
const registryPath = join(runtime, 'dsh-session-projection/lib/index.js')
test('real DSH admits performance metadata and restores the same whole-session average from its checkpoint', { skip: !existsSync(registryPath) }, async () => {
  const [{ Context }, { SessionProjectionRegistry }, { Session }] = await Promise.all([
    import(pathToFileURL(join(runtime, 'cordis/lib/index.js')).href),
    import(pathToFileURL(registryPath).href),
    import(pathToFileURL(join(runtime, 'dsh-session/lib/index.js')).href),
  ])
  const ctx = new Context()
  const registry = new SessionProjectionRegistry(ctx)
  const remove = await createSessionPerformanceAdapter(ctx).install(codexPerformanceProjection)
  try {
    const session = new Session('performance-fixture')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const bridge = createCodingNsNativeSessionBridge({ get: (key: string) => key === 'sessions' ? { get: () => session, list: () => [session] } : undefined } as never)
    assert.equal(bridge.appendUsageSample?.('performance-fixture', {
      inputTokens: 100, outputTokens: 1000,
      codexPerformance: { id: 'real-request', startedAt: 0, firstTokenAt: 1000, completedAt: 11_000, outputTokens: 1000 },
    }), true)
    session.append('step/end', { turn: 1, step: 1 })
    const snapshot = registry.snapshot(session)
    const view = snapshot.values[CODEX_PERFORMANCE_PROJECTION]
    assert.equal(view.decodeTokens / (view.decodeMs / 1000), 100)
    assert.equal(view.steps, 1)
    const checkpoint = JSON.parse(JSON.stringify(registry.checkpoint(session)))
    assert.deepEqual(registry.viewCheckpoint(checkpoint)[CODEX_PERFORMANCE_PROJECTION], view)
    const events = session.snapshotEvents()
    const restored = registry.restore({}, events, 0, session.header, 0)
    assert.deepEqual(restored.snapshot.values[CODEX_PERFORMANCE_PROJECTION], view)
  } finally { await remove() }
})

test('real DSH preserves Grok billing, provider context, and source timing through cold replay', { skip: !existsSync(registryPath) }, async () => {
  const [{ Context }, { SessionProjectionRegistry }, { Session }, { TokenMeter }] = await Promise.all([
    import(pathToFileURL(join(runtime, 'cordis/lib/index.js')).href), import(pathToFileURL(registryPath).href),
    import(pathToFileURL(join(runtime, 'dsh-session/lib/index.js')).href),
    import(pathToFileURL(join(runtime, 'dsh-token-meter/lib/index.js')).href),
  ])
  const ctx = new Context(), registry = new SessionProjectionRegistry(ctx)
  const meter = ctx.plugin(TokenMeter)
  await meter.await()
  const remove = await Promise.all([grokPerformanceProjection, grokContextProjection].map(projection => createSessionPerformanceAdapter(ctx).install(projection)))
  try {
    const session = new Session('grok-performance-fixture')
    session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
    const bridge = createCodingNsNativeSessionBridge({ get: (key: string) => key === 'sessions' ? { get: () => session, list: () => [session] } : undefined } as never)
    assert.equal(bridge.appendRequestContext?.(session.id, { provider: 'grok', model: 'grok-fast', contextWindow: 256000, confirmed: true }), true)
    assert.equal(bridge.appendUsageSample?.(session.id, {
      inputTokens: 0, outputTokens: 0,
      contextObservation: { contextModelId: 'grok-fast', contextWindow: 256000, contextTokens: 1710 },
      requestPerformance: { id: 'call-1', samples: [
        { id: 'call-1', startedAt: 0, firstTokenAt: 1000, completedAt: 11000, outputTokens: 114 },
      ] },
    }), true)
    session.append('step/end', { turn: 1, step: 1 })
    session.append('step/start', { turn: 1, step: 2 })
    assert.equal(bridge.appendUsageSample?.(session.id, {
      inputTokens: 0, outputTokens: 0,
      contextObservation: { contextModelId: 'grok-fast', contextWindow: 256000, contextTokens: 19411 },
      requestPerformance: { id: 'call-2', samples: [
        { id: 'call-2', startedAt: 16000, firstTokenAt: 17000, completedAt: 18000, outputTokens: 57 },
      ] },
    }), true)
    const billing = { inputTokens: 18255, cacheReadTokens: 19968, outputTokens: 171, totalTokens: 38394 }
    assert.equal(bridge.appendUsageSample?.(session.id, billing), true)
    session.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [] }, stream: [], usage: billing }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 2 })
    const view = registry.snapshot(session).values
    assert.equal(view[GROK_PERFORMANCE_PROJECTION].decodeTokens / (view[GROK_PERFORMANCE_PROJECTION].decodeMs / 1000), 171 / 11)
    assert.deepEqual(view[GROK_CONTEXT_PROJECTION], { pressureTokens: 19411, contextWindow: 256000 })
    assert.equal(view.tokenUsage.outputTokens, 171)
    assert.equal(view.tokenUsage.uncachedInputTokens, 18255)
    assert.equal(view.tokenUsage.cacheReadTokens, 19968)
    assert.equal(view.contextPressure.pressureTokens, 38223, 'The native accounting numerator remains independent')
    const checkpoint = JSON.parse(JSON.stringify(registry.checkpoint(session)))
    assert.deepEqual(registry.viewCheckpoint(checkpoint), view)
    assert.deepEqual(registry.restore({}, session.snapshotEvents(), 0, session.header, 0).snapshot.values, view)
    const switched = grokContextProjection.apply({ model: 'grok-fast', pressureTokens: 19411, contextWindow: 256000 }, {
      type: 'assistant/attempt', data: { stream: [{ type: 'chunk', chunk: { type: 'usage', codingnsContextObservation: { contextModelId: 'grok-small', contextWindow: 200000 } } }] },
    })
    assert.deepEqual(grokContextProjection.wire.view(switched), { contextWindow: 200000 })
    session.append('turn/start', { turn: 2 }); session.append('step/start', { turn: 2, step: 1 })
    assert.equal(bridge.appendUsageSample?.(session.id, {
      inputTokens: 0, outputTokens: 0, contextWindow: 500000,
      contextObservation: { contextModelId: 'grok-fast', contextWindow: 500000, contextTokens: 20000 },
    }), true)
    assert.deepEqual(registry.snapshot(session).values[GROK_CONTEXT_PROJECTION], { contextWindow: 500000, pressureTokens: 20000 }, 'A live capacity change is not rewritten by the legacy first-window anchor')
  } finally {
    for (const dispose of remove) await dispose()
    await meter.dispose()
  }
})

test('real DSH preserves Claude source timing and billing through translated delivery, checkpoints, and cold replay', { skip: !existsSync(registryPath) }, async () => {
  const [{ Context }, { SessionProjectionRegistry }, { Session }, { TokenMeter }] = await Promise.all([
    'cordis/lib/index.js', 'dsh-session-projection/lib/index.js', 'dsh-session/lib/index.js', 'dsh-token-meter/lib/index.js',
  ].map(path => import(pathToFileURL(join(runtime, path)).href)))
  const ctx = new Context(), registry = new SessionProjectionRegistry(ctx)
  const meter = ctx.plugin(TokenMeter)
  await meter.await()
  const remove = await createSessionPerformanceAdapter(ctx).install(claudePerformanceProjection)
  try {
    const session = new Session('claude-performance-fixture')
    session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
    const bridge = createCodingNsNativeSessionBridge({ get: (key: string) => key === 'sessions' ? { get: () => session, list: () => [session] } : undefined } as never)
    const batch = { adapterId: 'claude-code' as const, id: 'claude-request', samples: [
      { id: 'claude-request', startedAt: 0, firstTokenAt: 1000, completedAt: 11_000, outputTokens: 630 },
    ] }
    for (let copy = 0; copy < 2; copy++) assert.equal(bridge.appendUsageSample?.(session.id, {
      inputTokens: 0, outputTokens: 0, requestPerformance: batch,
    }), true)
    const usage = { inputTokens: 24_270, outputTokens: 630 }
    assert.equal(bridge.appendUsageSample?.(session.id, usage), true)
    session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Translated delivery' }] },
      stream: [{ type: 'text-chunks', time0: Date.now() - 7, index: 0, dt: [], texts: ['Translated delivery'] }], usage,
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    const view = registry.snapshot(session).values
    assert.equal(view[CLAUDE_PERFORMANCE_PROJECTION].decodeTokens, 630)
    assert.equal(view[CLAUDE_PERFORMANCE_PROJECTION].decodeMs, 10_000)
    assert.equal(view[CLAUDE_PERFORMANCE_PROJECTION].decodeTokens / (view[CLAUDE_PERFORMANCE_PROJECTION].decodeMs / 1000), 63)
    assert.equal(view[CLAUDE_PERFORMANCE_PROJECTION].steps, 1)
    assert.equal(view.tokenUsage.outputTokens, 630, 'Performance observations are not additional billing')
    const checkpoint = JSON.parse(JSON.stringify(registry.checkpoint(session)))
    assert.deepEqual(registry.viewCheckpoint(checkpoint), view)
    assert.deepEqual(registry.restore({}, session.snapshotEvents(), 0, session.header, 0).snapshot.values, view)

    const legacy = claudePerformanceProjection.apply(claudePerformanceProjection.init(), {
      type: 'assistant/message', time: 25_791, data: { turn: 1, step: 1, usage,
        stream: [{ type: 'text-chunks', time0: 25_784, index: 0, dt: [], texts: ['Old translated delivery'] }],
      },
    })
    assert.equal(legacy.decodeMs, 0)
    assert.equal(legacy.decodeTokens, 0, 'Old histories cannot recover source timing from a translated burst')
  } finally { await remove(); await meter.dispose() }
})
