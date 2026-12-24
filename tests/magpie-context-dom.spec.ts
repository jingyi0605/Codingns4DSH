import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { useState } from 'react'
import type { ReactElement, ReactPortal } from 'react'
import { MagpieContextMeter } from '../src/client/magpie-context-meter.js'
import { AntigravityContextMeter } from '../src/client/antigravity-context-meter.js'
import type { CodingNsRpcResult } from '../src/client/features/types.js'
import { getMagpieContextStore } from '../src/client/magpie-context-store.js'
import { resolveCodingNsTranslator, type CodingNsLocale } from '../src/client/locale.js'
import { en, zh } from '../src/client/locales/magpie.js'
import { dshThemeColor } from '../src/client/theme.js'
import type { MagpieContextSession } from '../src/shared/contracts/magpie-management.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

class ContextElement extends EventTarget {
  readonly nodeType = 1
  readonly children: ContextElement[] = []
  readonly attributes = new Map<string, string>()
  readonly styleValues = new Map<string, string>()
  readonly style = { getPropertyValue: (name: string) => this.styleValues.get(name) ?? '' }
  parentElement: ContextElement | null = null
  readonly selector: string

  constructor(selector = '') { super(); this.selector = selector }
  append(child: ContextElement): void { child.parentElement = this; this.children.push(child) }
  remove(): void {
    this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1)
    this.parentElement = null
  }
  closest(selector: string): ContextElement | null {
    return this.selector === selector ? this : this.parentElement?.closest(selector) ?? null
  }
  querySelectorAll(selector: string): ContextElement[] {
    return this.children.flatMap(child => {
      const matches = selector === '[style]'
        ? child.styleValues.size > 0
        : selector === 'button[aria-haspopup="dialog"]'
          ? child.selector.startsWith('button') && child.attributes.get('aria-haspopup') === 'dialog'
          : child.selector === selector
      return [...(matches ? [child] : []), ...child.querySelectorAll(selector)]
    })
  }
  querySelector(selector: string): ContextElement | null { return this.querySelectorAll(selector)[0] ?? null }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
  removeAttribute(name: string): void { this.attributes.delete(name) }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  contains(node: ContextElement): boolean { return this === node || this.children.some(child => child.contains(node)) }
  getBoundingClientRect() { return { left: 900, top: 800, width: 54, height: 24 } }
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void {
    // Node's EventTarget requires an options object to remove capture listeners.
    super.removeEventListener(type, listener, typeof options === 'boolean' ? { capture: options } : options)
  }
}

class ContextObserver {
  static instances: ContextObserver[] = []
  target: unknown
  connected = false
  readonly callback: () => void
  constructor(callback: () => void) { this.callback = callback; ContextObserver.instances.push(this) }
  observe(target: unknown): void { this.target = target; this.connected = true }
  disconnect(): void { this.connected = false }
  flush(): void { if (this.connected) this.callback() }
}

function contextValue(): MagpieContextSession {
  return {
    agent: 'codex', key: 'codex-thread', title: null, model: 'auto/model-one',
    requests: 2, turns: 1, usedTokens: 21_900, contextWindow: 500_000,
    cacheTokens: 3_000, cacheRate: 0.17, compacts: 0, latestId: 2,
    parts: [
      { kind: 'system', tokens: 1_900, items: [] },
      { kind: 'tools', tokens: 8_000, items: [] },
      { kind: 'memory', tokens: 100, items: [] },
      { kind: 'files', tokens: 900, items: [] },
      { kind: 'results', tokens: 1_000, items: [{ name: 'bash', tokens: 1_000 }] },
      { kind: 'chat', tokens: 10_000, items: [{ name: '1', tokens: 10_000 }] },
    ],
    points: [{ id: 2, time: null, tokens: 21_900, window: 500_000, cacheTokens: 3_000 }],
  }
}

function nativeContext(dock: ContextElement, classPrefix = 'JObwrW'): ContextElement {
  const root = new ContextElement(`.${classPrefix}_root`)
  const trigger = new ContextElement(`button.${classPrefix}_trigger`)
  trigger.setAttribute('aria-expanded', 'false')
  root.append(trigger)
  dock.append(root)
  return trigger
}

function setupDom() {
  ContextObserver.instances = []
  const body = new ContextElement('body')
  const doc = Object.assign(new EventTarget(), { body, getElementById: () => ({}) })
  const win = Object.assign(new EventTarget(), { innerWidth: 1200, innerHeight: 900 })
  const restorers: Array<() => void> = []
  for (const [key, value] of Object.entries({ document: doc, window: win, MutationObserver: ContextObserver })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    restorers.push(() => {
      if (original === undefined) Reflect.deleteProperty(globalThis, key)
      else Object.defineProperty(globalThis, key, original)
    })
  }
  const dock = new ContextElement('[data-composer-dock]')
  body.append(dock)
  const slot = new ContextElement('[data-slot="codingns.grok-context.conversation.composer.dock"]')
  const entry = new ContextElement()
  const anchor = new ContextElement('[data-codingns-magpie-context-enhancer]')
  dock.append(slot)
  slot.append(entry)
  entry.append(anchor)
  return { body, doc, dock, anchor, restore: () => { for (const restore of restorers) restore() } }
}

function portalOf(output: ReactElement): ReactPortal {
  const portal = (output.props as { children?: ReactPortal }).children
  assert.ok(portal, 'clicking the native button must open the Magpie panel')
  return portal
}

function contextLocale(language: 'en' | 'zh'): CodingNsLocale {
  const dictionary = language === 'en' ? en : zh
  const snapshot = { active: language, locales: [], revision: 0 }
  return {
    bind: () => (key, params) => (dictionary[key] ?? key).replace(/\{(\w+)\}/gu,
      (slot, name) => String(params?.[name] ?? slot)),
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    register: () => () => undefined,
  }
}

for (const cacheRate of [null, 0] as const) test(`Magpie context panel renders cacheRate=${cacheRate} with the correct cache track`, async t => {
  const { dock, anchor, restore } = setupDom()
  const trigger = nativeContext(dock)
  const value = { ...contextValue(), cacheTokens: cacheRate, cacheRate }
  const rpc = { call: async () => ({ ok: true as const, value }) }
  const view = createHookRenderer(() => {
    const output = MagpieContextMeter({ rpc, sessionId: 'cache-render-session', locale: contextLocale('en') })!
    ;(output as unknown as { ref: { current: ContextElement } }).ref.current = anchor
    return output
  }, {})
  t.after(() => { view.dispose(); restore() })
  view.render()
  await setImmediate()
  view.render()
  trigger.dispatchEvent(new Event('click', { cancelable: true, bubbles: true }))
  const markup = renderToStaticMarkup(portalOf(view.render()).children as ReactElement)
  if (cacheRate === null) {
    assert.match(markup, /class="codingns4dsh-magpie-context-cache-value">—<\/strong>/u)
    assert.doesNotMatch(markup, /class="codingns4dsh-magpie-context-cache-track"/u)
  } else {
    assert.match(markup, /class="codingns4dsh-magpie-context-cache-value">0%<\/strong>/u)
    assert.match(markup, /class="codingns4dsh-magpie-context-cache-track"><span style="width:0%"/u)
  }
})

type AntigravityProps = Parameters<typeof AntigravityContextMeter>[0]
type AntigravityElement = ReactElement<AntigravityProps, (props: AntigravityProps) => ReactElement>

const usageLabel = '上下文已用'
const compactionLabel = '自动压缩'
const contextWindow = 1_048_576
const compactionThreshold = 512_000
const initialPressure = 128_000
const completeBreakdown = { systemTokens: 3_670, toolsTokens: 6_959, messageTokens: 1_825 }
const breakdownTotal = 12_454

function setupAntigravityPanel(t: TestContext, { classPrefix = 'JObwrW', fetchFallback = false, capacityKnown = true, portalWrapper = false } = {}) {
  const { body, dock, anchor, restore } = setupDom()
  nativeContext(dock, classPrefix).parentElement!.styleValues.set('anchor-name', '--dsh-context-current')
  const otherDock = new ContextElement('[data-composer-dock]')
  body.append(otherDock)
  nativeContext(otherDock, classPrefix).parentElement!.styleValues.set('anchor-name', '--dsh-context-other')
  const otherPanel = new ContextElement()
  otherPanel.setAttribute('role', 'dialog')
  otherPanel.styleValues.set('position-anchor', '--dsh-context-other')
  body.append(otherPanel)
  const modelAnchor = new ContextElement()
  modelAnchor.styleValues.set('anchor-name', '--dsh-model-anchor')
  dock.append(modelAnchor)
  const modelDialog = new ContextElement()
  modelDialog.setAttribute('role', 'dialog')
  modelDialog.styleValues.set('position-anchor', '--dsh-model-anchor')
  body.append(modelDialog)
  const locale = { ...contextLocale('zh'), bind: () => resolveCodingNsTranslator() }
  const requests: Array<{ channel: string; endpoint: string; payload: unknown }> = []
  const pending: Array<{ signal: AbortSignal; resolve: (result: CodingNsRpcResult) => void }> = []
  const rpc = { async call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) {
    requests.push({ channel, endpoint, payload })
    if (fetchFallback && channel === '/codingns') throw new Error('HTTP 404')
    assert.ok(signal, 'context reads must be cancellable')
    const { promise, resolve } = Promise.withResolvers<CodingNsRpcResult>()
    pending.push({ signal, resolve })
    return promise
  } }
  let props: AntigravityProps = {
    locale, sessionId: 'agy-session', rpc, pressureTokens: initialPressure,
    ...(capacityKnown ? { contextWindow } : {}),
  }
  const view = createHookRenderer((props: AntigravityProps) => {
    const component = AntigravityContextMeter(props) as AntigravityElement
    const output = component.type(component.props) as ReactElement<{
      ref: { current: ContextElement }
      children: (ReactPortal & { containerInfo: ContextElement }) | null
    }>
    output.props.ref.current = anchor
    return output
  }, props, { checkHookOrder: true })
  t.after(() => { view.dispose(); restore() })
  assert.equal(view.render().props.children, null, 'other composers and model dialogs must stay untouched')

  async function open() {
    const panel = new ContextElement(`.${classPrefix}_panel`)
    panel.setAttribute('role', 'dialog')
    panel.styleValues.set('position-anchor', '--dsh-context-current')
    let host: ContextElement = panel
    let portalObserver: ContextObserver | undefined
    if (portalWrapper) {
      const portalLayer = new ContextElement('[data-document-portal]')
      portalLayer.setAttribute('data-document-portal', '')
      body.append(portalLayer)
      ContextObserver.instances[0]!.flush()
      await Promise.resolve()
      portalObserver = ContextObserver.instances.find(instance => instance.target === portalLayer)
      assert.ok(portalObserver?.connected, 'portal wrapper must be observed for delayed dialog commits')
      portalLayer.append(panel)
      portalObserver.flush()
      await Promise.resolve()
      host = portalLayer
    } else {
      body.append(panel)
      ContextObserver.instances[0]!.flush()
      await Promise.resolve()
    }
    const getSummary = () => {
      const portal = view.render(props).props.children
      assert.equal(portal?.containerInfo, panel)
      return portal.children as AntigravityElement
    }
    const summary = getSummary()
    let firstRender: ReactElement | undefined
    const summaryView = createHookRenderer((props: AntigravityProps) => {
      const output = summary.type(props)
      firstRender ??= output
      return output
    }, summary.props, { checkHookOrder: true })
    t.after(() => summaryView.dispose())
    return {
      render(nextProps: Partial<AntigravityProps> = {}, { beforeEffects = false } = {}) {
        props = { ...props, ...nextProps }
        firstRender = undefined
        const settled = summaryView.render(getSummary().props)
        return renderToStaticMarkup(beforeEffects ? firstRender! : settled)
      },
      async close() {
        host.remove()
        ContextObserver.instances[0]!.flush()
        await Promise.resolve()
        if (portalObserver !== undefined) {
          assert.equal(portalObserver.connected, false, 'removing a portal wrapper must disconnect its observer')
        }
        assert.equal(view.render().props.children, null)
        summaryView.dispose()
      },
    }
  }

  return { open, requests, pending }
}

function progressTrack(markup: string, label: string, used: number, limit: number): { attrs: string; fill: string } {
  const bars = [...markup.matchAll(/<div ([^>]*\brole="progressbar"[^>]*)>((?:<div [^>]+><\/div>)*)<\/div>/gu)]
  const matches = bars.filter(([, attrs]) => attrs!.includes(`aria-label="${label}"`))
  assert.equal(matches.length, 1, `expected one progressbar labelled ${label}`)
  const [, attrs, fill] = matches[0]!
  for (const attribute of ['aria-valuemin="0"', `aria-valuemax="${limit}"`, `aria-valuenow="${used}"`]) {
    assert.ok(attrs!.includes(attribute), `${label} must have ${attribute}`)
  }
  return { attrs: attrs!, fill: fill! }
}

function progressFill(markup: string, label: string, used: number, limit: number): string {
  return progressTrack(markup, label, used, limit).fill
}

function fillWidth(fill: string): number {
  const width = /[";]width:([\d.]+)%[;"]/u.exec(fill)
  assert.ok(width, 'fill width must be a percentage')
  return Number(width[1])
}

function assertPercent(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}%, got ${actual}%`)
}

function assertSolidFill(fill: string, percent: number, color: string) {
  assert.match(fill, /^<div [^>]+><\/div>$/u)
  assert.doesNotMatch(fill, /data-codingns-antigravity-(?:fill|segment)/u)
  assertPercent(fillWidth(fill), percent)
  assert.ok(fill.includes(`background:${color}"`))
}

function assertSegmentedProgress(
  markup: string,
  label: string,
  pressure: number,
  limit: number,
  shares: Record<string, number>,
) {
  const used = Math.min(pressure, limit)
  const percent = used / limit * 100
  const { attrs, fill } = progressTrack(markup, label, used, limit)
  for (const style of ['display:flex', 'gap:2px']) {
    assert.match(attrs, new RegExp(`[";]${style}[;"]`, 'u'))
  }
  const segments = fill.match(/<div [^>]+><\/div>/gu)
  assert.ok(segments && segments.length > 0, `${label} must render segmented bars`)
  assert.deepEqual(segments.map(segment => /data-codingns-antigravity-segment="([^"]+)"/u.exec(segment)?.[1]), Object.keys(shares))
  for (const segment of segments) {
    assert.match(segment, /[";]flex:0 1 auto[;"]/u)
    assert.match(segment, /[";]min-width:2px[;"]/u)
    assert.match(segment, /[";]border-radius:1px[;"]/u)
  }
  const widths = segments.map(fillWidth)
  Object.values(shares).forEach((share, index) => assertPercent(widths[index]!, percent * share))
  assertPercent(widths.reduce((sum, width) => sum + width, 0), percent)
  return segments
}

function assertSegmentedUsage(markup: string, pressure: number, shares: Record<string, number>) {
  return assertSegmentedProgress(markup, usageLabel, pressure, contextWindow, shares)
}

function assertSegmentedCompaction(markup: string, pressure: number, shares: Record<string, number>) {
  return assertSegmentedProgress(markup, compactionLabel, pressure, compactionThreshold, shares)
}

const completeShares = {
  systemTokens: completeBreakdown.systemTokens / breakdownTotal,
  toolsTokens: completeBreakdown.toolsTokens / breakdownTotal,
  messageTokens: completeBreakdown.messageTokens / breakdownTotal,
}

test('Antigravity shows context details in the Desktop rc.5 panel over the Fetch route', t =>
  assertAntigravityNativePanel(t, 'A6Bq1a', true))
test('Antigravity shows context details in the Stage0 rc.5 panel over the native channel', t =>
  assertAntigravityNativePanel(t, 'JObwrW', false))
test('Antigravity shows context details inside a DSH 0.2.3 data-document-portal wrapper', t =>
  assertAntigravityNativePanel(t, 'JObwrW', false, true))

async function assertAntigravityNativePanel(t: TestContext, classPrefix: string, fetchFallback: boolean, portalWrapper = false) {
  const { open, requests, pending } = setupAntigravityPanel(t, { classPrefix, fetchFallback, portalWrapper })
  await setImmediate()
  assert.deepEqual(requests, [], 'a closed popup must not request context details')
  const panel = await open()
  const beforeResponse = panel.render()
  assert.match(beforeResponse, /\[role="dialog"\]:has\(> \[data-codingns-antigravity-summary\]\) > div:nth-child\(-n \+ 2\)/u)
  assert.match(beforeResponse, /上下文已用<strong[^>]*> 12%<\/strong><\/span><strong[^>]*>~128K \/ 1M<\/strong>/u)
  assert.doesNotMatch(beforeResponse, /data-codingns-antigravity-(?:compaction|breakdown)/u)
  assertSolidFill(progressFill(beforeResponse, usageLabel, initialPressure, contextWindow),
    initialPressure / contextWindow * 100, dshThemeColor.accent)
  await setImmediate()
  assert.deepEqual(requests, [
    { channel: '/codingns', endpoint: 'cli/session/antigravity-context', payload: { sessionId: 'agy-session' } },
    ...(fetchFallback ? [{ channel: '/api', endpoint: 'codingns/cli/session/antigravity-context', payload: { sessionId: 'agy-session' } }] : []),
  ])
  assert.equal(pending.length, 1)
  assertSolidFill(progressFill(panel.render(), usageLabel, initialPressure, contextWindow),
    initialPressure / contextWindow * 100, dshThemeColor.accent)
  pending[0]!.resolve({ ok: true, value: { compactionThreshold, breakdown: completeBreakdown } })
  await setImmediate()
  const markup = panel.render()
  const segments = assertSegmentedUsage(markup, initialPressure, completeShares)
  const legend = [...markup.matchAll(/<dt[^>]*><span aria-hidden="true" style="[^"]*background:([^"]+)"><\/span>([^<]+)<\/dt>/gu)]
  assert.deepEqual(legend.map(([, , label]) => label), ['系统提示词', '工具定义', '对话消息'])
  for (const [index, themePart] of ['system', 'tools', 'messages'].entries()) {
    const color = legend[index]![1]!
    assert.ok(color.startsWith(`var(--dsw-alias-chart-${themePart},`))
    assert.ok(segments[index]!.includes(`background:${color}"`), `${themePart} segment and legend must use the same color`)
  }
  assert.match(markup, /自动压缩<strong[^>]*> 25%<\/strong><\/span><strong[^>]*>~128K \/ 512K<\/strong>/u)
  assert.ok(markup.includes(`title="${initialPressure.toLocaleString()} / ${compactionThreshold.toLocaleString()}"`))
  const compactionSegments = assertSegmentedCompaction(markup, initialPressure, completeShares)
  for (const [index, themePart] of ['system', 'tools', 'messages'].entries()) {
    const color = legend[index]![1]!
    assert.ok(compactionSegments[index]!.includes(`background:${color}"`), `${themePart} compaction segment and legend must use the same color`)
  }
  assert.doesNotMatch(markup, /AGY 上下文构成估算/u)
  assert.match(markup, /系统提示词<\/dt><dd[^>]*>~3\.7K<\/dd>/u)
  assert.match(markup, /工具定义<\/dt><dd[^>]*>~7K<\/dd>/u)
  assert.match(markup, /对话消息<\/dt><dd[^>]*>~1\.8K<\/dd>/u)
  await panel.close()
  assert.equal(pending[0]!.signal.aborted, true)
}

test('Antigravity context usage returns to the accent fill when a refreshed estimate has no positive token counts', async t => {
  const { open, pending } = setupAntigravityPanel(t)
  const panel = await open()
  const cases = [
    { value: { breakdown: {} } },
    { value: {} },
    { value: { breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } }, zeroCounts: true },
    { value: { breakdown: { systemTokens: -1, toolsTokens: Number.NaN, messageTokens: Number.POSITIVE_INFINITY } } },
    { value: { breakdown: { systemTokens: '3670', toolsTokens: null, messageTokens: false } } },
  ]
  let pressure = initialPressure
  for (const [index, { value, zeroCounts }] of cases.entries()) {
    panel.render({ pressureTokens: pressure })
    pending[index * 2]!.resolve({ ok: true, value: { compactionThreshold, breakdown: completeBreakdown } })
    await setImmediate()
    assertSegmentedUsage(panel.render(), pressure, completeShares)

    pressure += 1_000
    panel.render({ pressureTokens: pressure })
    pending[index * 2 + 1]!.resolve({ ok: true, value: { compactionThreshold, ...value } })
    await setImmediate()
    const markup = panel.render()
    assertSolidFill(progressFill(markup, usageLabel, pressure, contextWindow), pressure / contextWindow * 100, dshThemeColor.accent)
    assertSolidFill(progressFill(markup, compactionLabel, pressure, compactionThreshold), pressure / compactionThreshold * 100, dshThemeColor.warning)
    if (zeroCounts) {
      assert.match(markup, /<dl\b/u)
      assert.equal((markup.match(/<dd\b[^>]*>~0<\/dd>/gu) ?? []).length, 3)
    } else {
      assert.match(markup, /暂无 AGY 上下文构成数据/u)
      assert.doesNotMatch(markup, /<dl\b|~(?:NaN|-1|∞)|系统提示词|工具定义|对话消息/u)
    }
    pressure += 1_000
  }
})

test('Antigravity distributes usage across positive counts and caps both progress bars at their own limits', async t => {
  const { open, pending } = setupAntigravityPanel(t)
  const panel = await open()
  const shares = { systemTokens: 0.25, messageTokens: 0.75 }
  const cases = [
    { pressure: initialPressure, breakdown: { systemTokens: 2_000, toolsTokens: 0, messageTokens: 6_000 }, zeroTools: true },
    { pressure: 540_000, breakdown: { systemTokens: 2_000, messageTokens: 6_000 } },
    { pressure: 1_100_000, breakdown: completeBreakdown },
    { pressure: 0, breakdown: completeBreakdown },
  ]
  for (const [index, { pressure, breakdown, zeroTools }] of cases.entries()) {
    panel.render({ pressureTokens: pressure })
    pending[index]!.resolve({ ok: true, value: { compactionThreshold, breakdown } })
    await setImmediate()
    const markup = panel.render()
    if (pressure === 0) {
      assert.match(markup, /系统提示词<\/dt><dd[^>]*>~3\.7K<\/dd>/u, 'the breakdown must be available when checking the empty track')
      assert.equal(progressFill(markup, usageLabel, 0, contextWindow), '', '0% usage must have no minimum-width fill')
      assert.equal(progressFill(markup, compactionLabel, 0, compactionThreshold), '', '0% compaction must have no minimum-width fill')
    } else {
      const expectedShares = pressure > contextWindow ? completeShares : shares
      assertSegmentedUsage(markup, pressure, expectedShares)
      if (zeroTools) assert.match(markup, /工具定义<\/dt><dd[^>]*>~0<\/dd>/u)
      assertSegmentedCompaction(markup, pressure, expectedShares)
    }
  }
})

test('Antigravity keeps each positive segment visible with a crisp gap at low usage', async t => {
  const { open, pending } = setupAntigravityPanel(t)
  const panel = await open()
  const pressure = 1_000
  panel.render({ pressureTokens: pressure })
  pending[0]!.resolve({ ok: true, value: { compactionThreshold, breakdown: completeBreakdown } })
  await setImmediate()
  const markup = panel.render()
  assertSegmentedUsage(markup, pressure, completeShares)
  assertSegmentedCompaction(markup, pressure, completeShares)
})

test('Antigravity omits both progress bars when usage or their limits are invalid', async t => {
  const { open, pending } = setupAntigravityPanel(t)
  const panel = await open()
  const cases = [
    { pressure: Number.NaN, capacity: contextWindow, threshold: compactionThreshold },
    { pressure: Number.POSITIVE_INFINITY, capacity: contextWindow, threshold: compactionThreshold },
    { pressure: -1, capacity: contextWindow, threshold: compactionThreshold },
    { pressure: initialPressure, capacity: 0, threshold: 0 },
    { pressure: initialPressure + 1, capacity: -1, threshold: -1 },
  ]
  for (const [index, { pressure, capacity, threshold }] of cases.entries()) {
    panel.render({ pressureTokens: pressure, contextWindow: capacity })
    pending[index]!.resolve({ ok: true, value: { compactionThreshold: threshold, breakdown: completeBreakdown } })
    await setImmediate()
    const markup = panel.render()
    assert.ok(markup.includes(usageLabel))
    assert.ok(markup.includes(compactionLabel))
    assert.doesNotMatch(markup, /NaN%|\brole="progressbar"|\baria-value(?:now|max|min)=|data-codingns-antigravity-segment/u,
      `invalid progress input: usage=${pressure}, context window=${capacity}, compaction threshold=${threshold}`)
  }
})

test('Antigravity shows pending usage for invalid counts when capacity is unknown', async t => {
  const { open } = setupAntigravityPanel(t, { capacityKnown: false })
  const panel = await open()
  for (const pressureTokens of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const markup = panel.render({ pressureTokens })
    assert.match(markup, /<div>暂无上下文用量<\/div>/u)
    assert.match(markup, /<div>上下文容量未知<\/div>/u)
    assert.doesNotMatch(markup, /最近一次模型调用使用了|\brole="progressbar"/u)
  }
})

test('Antigravity aborts a pending context read on close and requests the breakdown again on reopen', async t => {
  const { open, requests, pending } = setupAntigravityPanel(t)
  const request = { channel: '/codingns', endpoint: 'cli/session/antigravity-context', payload: { sessionId: 'agy-session' } }
  const panel = await open()
  panel.render()
  assert.equal(pending.length, 1)
  const first = pending[0]!
  assert.equal(first.signal.aborted, false)
  const onAbort = t.mock.fn()
  first.signal.addEventListener('abort', onAbort, { once: true })
  await panel.close()
  assert.equal(first.signal.aborted, true)
  assert.equal(onAbort.mock.callCount(), 1)
  assert.deepEqual(requests, [request])

  const reopened = await open()
  reopened.render()
  assert.deepEqual(requests, [request, request])
  assert.equal(pending.length, 2)
  assert.equal(pending[1]!.signal.aborted, false)
  first.resolve({ ok: true, value: { compactionThreshold, breakdown: { toolsTokens: 2_000 } } })
  await setImmediate()
  assertSolidFill(progressFill(reopened.render(), usageLabel, initialPressure, contextWindow),
    initialPressure / contextWindow * 100, dshThemeColor.accent)

  pending[1]!.resolve({ ok: true, value: { compactionThreshold, breakdown: completeBreakdown } })
  await setImmediate()
  assertSegmentedUsage(reopened.render(), initialPressure, completeShares)
})

test('Antigravity switches sessions without showing old segments and ignores an aborted response', async t => {
  const { open, requests, pending } = setupAntigravityPanel(t)
  const panel = await open()
  panel.render()
  pending[0]!.resolve({ ok: true, value: { compactionThreshold, breakdown: completeBreakdown } })
  await setImmediate()
  assertSegmentedUsage(panel.render(), initialPressure, completeShares)

  const pressure = 160_000
  assertSegmentedUsage(panel.render({ pressureTokens: pressure }), pressure, completeShares)
  assert.equal(pending[1]!.signal.aborted, false)
  const switched = panel.render({ sessionId: 'agy-next-session' }, { beforeEffects: true })
  assert.equal(pending[1]!.signal.aborted, true)
  assert.equal(pending[2]!.signal.aborted, false)
  assert.deepEqual(requests.map(({ payload }) => payload), [
    { sessionId: 'agy-session' }, { sessionId: 'agy-session' }, { sessionId: 'agy-next-session' },
  ])
  assertSolidFill(progressFill(switched, usageLabel, pressure, contextWindow), pressure / contextWindow * 100, dshThemeColor.accent)
  assert.doesNotMatch(switched, /data-codingns-antigravity-breakdown/u)

  pending[2]!.resolve({ ok: true, value: { compactionThreshold, breakdown: { toolsTokens: 2_000 } } })
  await setImmediate()
  assertSegmentedUsage(panel.render(), pressure, { toolsTokens: 1 })
  pending[1]!.resolve({ ok: true, value: { compactionThreshold, breakdown: completeBreakdown } })
  await setImmediate()
  assertSegmentedUsage(panel.render(), pressure, { toolsTokens: 1 })
})

test('the native context button opens Magpie through the slot outlet wrapper and refreshes in place', async t => {
  const { body, doc, dock, anchor, restore } = setupDom()
  const trigger = nativeContext(dock)
  let value = contextValue()
  let pressure = { projectedTokens: 12_500, pressureTokens: 42_600, contextWindow: 1_000_000 }
  let breakdown = { systemTokens: 1_900, toolsTokens: 8_300, messageTokens: 644 }
  const locale = contextLocale('en')
  const useProjection = (key: string): unknown => {
    useState(key)
    return key === 'contextPressure' ? pressure : breakdown
  }
  const rpc = { call: async () => ({ ok: true as const, value }) }
  const store = getMagpieContextStore(rpc, 'dsh-session')
  const view = createHookRenderer(() => {
    const output = MagpieContextMeter({ rpc, sessionId: 'dsh-session', useProjection, locale })!
    ;(output as unknown as { ref: { current: ContextElement } }).ref.current = anchor
    return output
  }, {}, { checkHookOrder: true })
  t.after(() => { view.dispose(); restore() })
  view.render()
  await setImmediate()
  view.render()
  assert.ok(ContextObserver.instances[0]?.target === dock, 'watch the composer dock, outside the slot outlet wrapper')

  const click = new Event('click', { cancelable: true, bubbles: true })
  trigger.dispatchEvent(click)
  assert.equal(click.defaultPrevented, true, 'capture must prevent the native popup from also opening')
  const opened = portalOf(view.render())
  assert.equal(opened.containerInfo, body, 'the panel must escape the hidden enhancer through a portal')
  const panel = opened.children as ReactElement
  assert.equal(panel.props.className, 'codingns4dsh-magpie-context-panel')
  assert.equal(panel.props.role, 'dialog')
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  const markup = renderToStaticMarkup(panel)
  for (const expected of [/21\.9K/u, /bash/u, /auto\/model-one/u, /17%/u,
    /context-block-system/u, /context-block-tools/u, /context-block-memory/u,
    /context-block-files/u, /context-block-results/u, /context-block-chat/u]) assert.match(markup, expected)
  const summary = panel.props.children[0] as ReactElement
  assert.equal(summary.type, 'section', 'native information belongs above the Magpie details')
  assert.equal(summary.props['aria-label'], 'DSH context')
  const nativeMarkup = renderToStaticMarkup(summary)
  assert.match(nativeMarkup, /Context used 1%/u)
  assert.match(nativeMarkup, /~12\.5K \/ 1M/u, 'prefer native projectedTokens over pressureTokens and Magpie tokens')
  assert.match(nativeMarkup, /System prompt<\/dt><dd><span>~1\.9K<\/span>.*?>17\.5%<\/span>/u)
  assert.match(nativeMarkup, /Tool definitions<\/dt><dd><span>~8\.3K<\/span>.*?>76\.5%<\/span>/u)
  assert.match(nativeMarkup, /Conversation messages<\/dt><dd><span>~644<\/span>.*?>5\.9%<\/span>/u)
  assert.doesNotMatch(nativeMarkup, /21\.9K|42\.6K|500K/u)

  pressure = { ...pressure, projectedTokens: 25_000 }
  breakdown = { systemTokens: 4_000, toolsTokens: 6_000, messageTokens: 10_000 }
  const nativeRefresh = portalOf(view.render()).children as ReactElement
  assert.equal(nativeRefresh.ref, panel.ref, 'native snapshot updates must retain the open panel')
  const updatedNativeMarkup = renderToStaticMarkup(nativeRefresh.props.children[0] as ReactElement)
  assert.match(updatedNativeMarkup, /~25K \/ 1M/u)
  assert.match(updatedNativeMarkup, /Context used 3%/u)
  for (const share of ['20%', '30%', '50%']) assert.ok(updatedNativeMarkup.includes(share))
  assert.match(renderToStaticMarkup(nativeRefresh), /21\.9K/u, 'native updates must not replace the Magpie details')

  value = { ...value, usedTokens: 30_000, requests: 3 }
  await store.refresh()
  const refreshed = portalOf(view.render()).children as ReactElement
  assert.equal(refreshed.type, panel.type)
  assert.equal(refreshed.ref, panel.ref, 'refresh must retain the panel ref and open state')
  assert.match(renderToStaticMarkup(refreshed), /30K/u)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.equal(ContextObserver.instances.length, 1, 'content refresh must not detach or rebind the trigger')

  doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }))
  assert.equal(view.render().props.children, null)
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  view.dispose()
  assert.equal(ContextObserver.instances[0]?.connected, false)
  const nativeClick = new Event('click', { cancelable: true })
  trigger.dispatchEvent(nativeClick)
  assert.equal(nativeClick.defaultPrevented, false, 'disposing must restore the native click behavior')
})

test('native summary handles absent, zero, and independently arriving projection fields', async t => {
  const { dock, anchor, restore } = setupDom()
  const trigger = nativeContext(dock)
  let pressure: unknown = { pressureTokens: 12_500, contextWindow: 1_000_000 }
  let breakdown: unknown
  let locale = contextLocale('en')
  const rpc = { call: async () => ({ ok: true as const, value: contextValue() }) }
  const view = createHookRenderer(() => {
    const output = MagpieContextMeter({
      rpc, sessionId: 'dsh-session', locale,
      useProjection: key => { useState(key); return key === 'contextPressure' ? pressure : breakdown },
    })!
    ;(output as unknown as { ref: { current: ContextElement } }).ref.current = anchor
    return output
  }, {}, { checkHookOrder: true })
  t.after(() => { view.dispose(); restore() })
  view.render()
  await setImmediate()
  view.render()
  trigger.dispatchEvent(new Event('click', { cancelable: true }))
  const opened = portalOf(view.render()).children as ReactElement
  const readSummary = (): string => {
    const panel = portalOf(view.render()).children as ReactElement
    assert.equal(panel.ref, opened.ref)
    const summary = panel.props.children[0] as ReactElement | null
    return summary === null ? '' : renderToStaticMarkup(summary)
  }
  assert.match(readSummary(), /~12\.5K \/ 1M/u, 'native pressureTokens is the fallback without projectedTokens')
  assert.doesNotMatch(readSummary(), /<dl/u, 'missing breakdown must not invent category counts')

  breakdown = { systemTokens: 0, toolsTokens: 0, messageTokens: 0 }
  const zeroMarkup = readSummary()
  assert.equal((zeroMarkup.match(/<span>~0<\/span>/gu) ?? []).length, 3)
  assert.equal((zeroMarkup.match(/>0%<\/span>/gu) ?? []).length, 3)
  assert.doesNotMatch(zeroMarkup, /NaN|Infinity/u)

  breakdown = { systemTokens: 100, toolsTokens: 200 }
  assert.doesNotMatch(readSummary(), /<dl/u, 'an incomplete estimate must not display a fabricated zero')

  for (const unavailable of [undefined, { pressureTokens: 12_500 }, { pressureTokens: 12_500, contextWindow: 0 }]) {
    pressure = unavailable
    assert.equal(readSummary(), '', 'wait for both native usage and capacity')
  }
  pressure = { projectedTokens: 0, pressureTokens: 12_500, contextWindow: 1_000_000 }
  assert.match(readSummary(), /~0 \/ 1M/u, 'zero projected usage must not fall back to older pressure')
  pressure = { pressureTokens: 2_000_000, contextWindow: 1_000_000 }
  assert.match(readSummary(), /Context used 100%/u, 'bound occupancy as the native meter does')
  locale = contextLocale('zh')
  breakdown = { systemTokens: 1_900, toolsTokens: 8_300, messageTokens: 644 }
  const localized = readSummary()
  for (const key of ['magpie.context.native', 'magpie.context.nativeTools', 'magpie.context.nativeMessages']) {
    assert.ok(localized.includes(zh[key]!))
  }
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.equal(ContextObserver.instances.length, 1)
})

test('native context binding survives button replacement and stays inside its own composer', async t => {
  const { body, dock, anchor, restore } = setupDom()
  const first = nativeContext(dock)
  const otherDock = new ContextElement('[data-composer-dock]')
  body.append(otherDock)
  const other = nativeContext(otherDock)
  const rpc = { call: async () => ({ ok: true as const, value: contextValue() }) }
  const view = createHookRenderer(() => {
    const output = MagpieContextMeter({
      rpc, sessionId: 'dsh-session',
      useProjection: key => {
        useState(key)
        return key === 'contextPressure' ? { pressureTokens: 12_500, contextWindow: 1_000_000 }
          : { systemTokens: 1_900, toolsTokens: 8_300, messageTokens: 644 }
      },
    })!
    ;(output as unknown as { ref: { current: ContextElement } }).ref.current = anchor
    return output
  }, {})
  t.after(() => { view.dispose(); restore() })
  view.render()
  await setImmediate()
  view.render()
  first.parentElement!.remove()
  const replacement = nativeContext(dock)
  ContextObserver.instances[0]!.flush()
  for (const untouched of [first, other]) {
    const click = new Event('click', { cancelable: true })
    untouched.dispatchEvent(click)
    assert.equal(click.defaultPrevented, false, 'a detached or different composer button must stay native')
  }
  replacement.dispatchEvent(new Event('click', { cancelable: true }))
  assert.equal((portalOf(view.render()).children as ReactElement).props.role, 'dialog')
  view.dispose()
  assert.equal(replacement.getAttribute('aria-expanded'), 'false', 'unmounting an open Magpie panel restores native accessibility state')
})

test('the native popup stays available until Magpie is ready and is restored when its data clears', async t => {
  const { dock, anchor, restore } = setupDom()
  const trigger = nativeContext(dock)
  let value: MagpieContextSession | null = null
  const rpc = { call: async () => ({ ok: true as const, value }) }
  const store = getMagpieContextStore(rpc, 'dsh-session')
  const view = createHookRenderer(() => {
    const output = MagpieContextMeter({ rpc, sessionId: 'dsh-session' })!
    ;(output as unknown as { ref: { current: ContextElement } }).ref.current = anchor
    return output
  }, {}, { checkHookOrder: true })
  t.after(() => { view.dispose(); restore() })
  view.render()
  await setImmediate()
  view.render()
  const initialClick = new Event('click', { cancelable: true })
  trigger.dispatchEvent(initialClick)
  assert.equal(initialClick.defaultPrevented, false)
  assert.equal(ContextObserver.instances.length, 0, 'a non-Magpie session must keep its native interaction')

  value = contextValue()
  await store.refresh()
  view.render()
  trigger.dispatchEvent(new Event('click', { cancelable: true }))
  portalOf(view.render())
  value = null
  await store.refresh()
  assert.equal(view.render().props.children, undefined)
  assert.equal(ContextObserver.instances[0]?.connected, false)
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  const nativeClick = new Event('click', { cancelable: true })
  trigger.dispatchEvent(nativeClick)
  assert.equal(nativeClick.defaultPrevented, false)
})

test('Magpie context meter binds to native ContextMeter regardless of CSS module hash without hijacking other dialog buttons', async t => {
  const { dock, anchor, restore } = setupDom()
  const turnUsageRoot = new ContextElement('.BI5uFG_root')
  turnUsageRoot.styleValues.set('anchor-name', '--dsh-turn-usage-1')
  const turnUsageButton = new ContextElement('button.BI5uFG_trigger')
  turnUsageButton.setAttribute('aria-haspopup', 'dialog')
  turnUsageButton.setAttribute('aria-expanded', 'false')
  turnUsageRoot.append(turnUsageButton)
  dock.append(turnUsageRoot)

  const desktopContext = nativeContext(dock, 'A6Bq1a')
  desktopContext.setAttribute('aria-haspopup', 'dialog')
  desktopContext.parentElement!.styleValues.set('anchor-name', '--dsh-context-r1')

  const rpc = { call: async () => ({ ok: true as const, value: contextValue() }) }
  const view = createHookRenderer(() => {
    const output = MagpieContextMeter({ rpc, sessionId: 'desktop-hash-session' })!
    ;(output as unknown as { ref: { current: ContextElement } }).ref.current = anchor
    return output
  }, {}, { checkHookOrder: true })
  t.after(() => { view.dispose(); restore() })
  view.render()
  await setImmediate()
  view.render()

  const otherClick = new Event('click', { cancelable: true })
  turnUsageButton.dispatchEvent(otherClick)
  assert.equal(otherClick.defaultPrevented, false, 'other dialog triggers in the same dock must stay native')

  const contextClick = new Event('click', { cancelable: true })
  desktopContext.dispatchEvent(contextClick)
  assert.equal(contextClick.defaultPrevented, true, 'ContextMeter with a different CSS module hash must still open the Magpie panel')
  assert.equal((portalOf(view.render()).children as ReactElement).props.role, 'dialog')
})
