import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MagpieUsageService, parseMagpieQuotas } from '../src/host/cli-adapters/magpie-usage.js'
import { registerSubscriptionSlot } from '../src/client/subscription-slot.js'
import {
  classifyCheckin,
  describeCheckin,
  formatQuotaBalance,
  formatQuotaCredits,
  formatQuotaNumber,
  groupQuotasByProvider,
  localDayKey,
  parseQuotaBalance,
  quotaAccountLabel,
  quotaGroupTitle,
  quotaWindowAmount,
  quotaWindowRemaining,
  readWindowCreditBalance,
  resolveQuotaBalanceLabel,
  resolveQuotaCreditBalance,
  routeAccountLabel,
} from '../src/client/features/subscription-quota-groups.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'
import type { MagpieQuota } from '../src/shared/contracts/subscription.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

function quota(overrides: Partial<MagpieQuota> & Pick<MagpieQuota, 'provider'>): MagpieQuota {
  return {
    provider: overrides.provider,
    name: overrides.name ?? 'WorkBuddy',
    kind: null,
    user: null,
    plan: null,
    alias: null,
    balance: null,
    readAt: null,
    windows: [],
    ...overrides,
  }
}

interface SlotView { render: (props?: unknown) => unknown }

type Element = { readonly type?: unknown; readonly props?: Record<string, unknown> }

function walkElements(node: unknown, visit: (element: Element) => void): void {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit)
    return
  }
  const element = node as Element
  visit(element)
  walkElements(element.props?.children, visit)
}

function findElement(node: unknown, predicate: (props: Record<string, unknown>) => boolean): Element | null {
  let found: Element | null = null
  walkElements(node, (element) => {
    if (found === null && element.props !== undefined && predicate(element.props)) found = element
  })
  return found
}

/** 弹层内容由函数组件渲染，元素树里只有它的宿主元素；这里手动展开一次。 */
function renderPopoverContent(node: unknown): unknown {
  let content: unknown = null
  walkElements(node, (element) => {
    if (content === null && typeof element.type === 'function') {
      content = (element.type as (props: unknown) => unknown)(element.props)
    }
  })
  return content
}

/**
 * 打开订阅弹层并切到「路由/配额」页签，返回该页签展开后的内容树。
 *
 * 沿用仓库既有写法：点击后再次调用 `render()` 让状态反映到树上；配额分组只在
 * 「路由/配额」页签内渲染。
 */
async function openQuotaTab(view: SlotView): Promise<unknown> {
  let trigger: Element | null = null
  for (let attempt = 0; attempt < 24; attempt++) {
    await setImmediate()
    trigger = findElement(view.render(), (props) => props.className === 'codingns4dsh-subscription-trigger')
    if (trigger !== null) break
  }
  assert.ok(trigger, 'the subscription trigger should render once the snapshot arrives')
  ;(trigger.props!.onClick as () => void)()

  const popover = renderPopoverContent(view.render())
  const tab = findElement(popover, (props) => props.id === 'codingns4dsh-magpie-tab-route')
  assert.ok(tab, 'the popover should expose the route/quota tab')
  ;(tab.props!.onClick as () => void)()
  // 打开页签会补发一次带路由的读取；这一次调用的返回值仍是旧树，
  // 必须让状态刷新后重新展开弹层内容组件，才能看到带配额的页签。
  for (let attempt = 0; attempt < 24; attempt++) {
    await setImmediate()
    view.render()
    const content = renderPopoverContent(view.render())
    if (findElement(content, (props) => props.className === 'codingns4dsh-quota-group-toggle') !== null
      || findElement(content, (props) => typeof props.style === 'object' && props.style !== null) !== null) {
      const groups = findElement(content, (props) => props.className === 'codingns4dsh-quota-group-toggle')
      if (groups !== null) return content
    }
  }
  return renderPopoverContent(view.render())
}

/**
 * 取元素树里的全部可见文本，用来断言呈现给用户的内容。
 *
 * 用 `renderToStaticMarkup` 而不是手工展开函数组件：弹层内容里已经出现自带 Hook 的
 * 子组件（如「查看请求」），手工调用会脱离 React 的 dispatcher 直接抛错。
 */
function textOf(node: unknown): string {
  const html = renderToStaticMarkup(node as never)
  return html
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&quot;/gu, '"')
    .replace(/&#x27;|&apos;/gu, "'")
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/\s+/gu, ' ')
    .trim()
}

test('同一厂商的多个账号归为一组，并保持上游顺序', () => {
  const groups = groupQuotasByProvider([
    quota({ provider: 'workbuddy', user: 'jackson' }),
    quota({ provider: 'workbuddy', user: '燕子' }),
    quota({ provider: 'codex', name: 'Codex', user: 'me@example.com' }),
    quota({ provider: 'workbuddy', user: '白云5' }),
  ])
  assert.equal(groups.length, 2)
  assert.equal(groups[0]?.provider, 'workbuddy')
  assert.deepEqual(groups[0]?.accounts.map((account) => account.user), ['jackson', '燕子', '白云5'])
  assert.equal(groups[1]?.provider, 'codex')
  assert.equal(groups[1]?.accounts.length, 1)
})

test('单账号厂商的组头显示账号备注，多账号或没有备注时保持厂商名', () => {
  const single = groupQuotasByProvider([quota({ provider: 'antigravity-bridge', name: 'antigravity-bridge', user: 'API key', alias: 'zj59122.us' })])
  assert.equal(quotaGroupTitle(single[0]!), 'zj59122.us')
  const noAlias = groupQuotasByProvider([quota({ provider: 'antigravity-bridge', name: 'antigravity-bridge', user: 'API key', alias: '  ' })])
  assert.equal(quotaGroupTitle(noAlias[0]!), 'antigravity-bridge')
  const multiple = groupQuotasByProvider([
    quota({ provider: 'workbuddy', name: 'WorkBuddy', user: 'a', alias: '主号' }),
    quota({ provider: 'workbuddy', name: 'WorkBuddy', user: 'b', alias: '备用号' }),
  ])
  assert.equal(quotaGroupTitle(multiple[0]!), 'WorkBuddy')
  assert.equal(quotaGroupTitle({ provider: 'x', name: '', accounts: [], hasActive: false }), 'x')
})

test('路由卡片的上游账号：同厂商同账号有备注就显示备注，对不上时保持原值', () => {
  const quotas = [
    quota({ provider: 'antigravity-bridge', user: 'API key', alias: 'zj59122.us' }),
    quota({ provider: 'other', user: 'API key', alias: '别家备注' }),
  ]
  assert.equal(routeAccountLabel('API key', ['antigravity-bridge'], quotas), 'zj59122.us')
  assert.equal(routeAccountLabel('API key', ['unknown'], quotas), 'API key')
  assert.equal(routeAccountLabel('someone', ['antigravity-bridge'], quotas), 'someone')
  assert.equal(routeAccountLabel(null, ['antigravity-bridge'], quotas), null)
  // 同厂商同账号名出现两个不同备注时无法确定，保持原值。
  assert.equal(routeAccountLabel('API key', ['antigravity-bridge', 'other'], quotas), 'API key')
  assert.equal(routeAccountLabel('API key', ['antigravity-bridge'], [quota({ provider: 'antigravity-bridge', user: 'API key', alias: null })]), 'API key')
})

test('组内有活动账号时提到首位，但不改动其它账号的相对顺序', () => {
  const groups = groupQuotasByProvider([
    quota({ provider: 'workbuddy', user: '燕子' }),
    quota({ provider: 'workbuddy', user: '白云5', active: true }),
    quota({ provider: 'workbuddy', user: '薛定谔的杰' }),
  ])
  assert.deepEqual(groups[0]?.accounts.map((account) => account.user), ['白云5', '燕子', '薛定谔的杰'])
  assert.equal(groups[0]?.hasActive, true)
})

test('分组不把 WorkBuddy 与 WorkBuddy AI 合并，并跳过空 provider', () => {
  const groups = groupQuotasByProvider([
    quota({ provider: 'workbuddy' }),
    quota({ provider: 'workbuddy-ai', name: 'WorkBuddy AI' }),
    quota({ provider: '   ' }),
  ])
  assert.deepEqual(groups.map((group) => group.provider), ['workbuddy', 'workbuddy-ai'])
})

test('账号显示名优先别名，其次账号，最后厂商名', () => {
  assert.equal(quotaAccountLabel(quota({ provider: 'workbuddy', alias: '个人03', user: '白云5' }), 'WorkBuddy'), '个人03')
  assert.equal(quotaAccountLabel(quota({ provider: 'workbuddy', user: '白云5' }), 'WorkBuddy'), '白云5')
  assert.equal(quotaAccountLabel(quota({ provider: 'workbuddy', name: '' }), 'WorkBuddy'), 'WorkBuddy')
})

test('窗口余量在上游只给 used 时反推，display 与 amount/limit 二选一', () => {
  assert.equal(quotaWindowRemaining({ name: 'Credits', usedPercent: 5.33, remainingPercent: null, resetsAt: null, display: null, amount: null, limit: null, unit: null, holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }), 94.67)
  assert.equal(quotaWindowAmount({ name: 'Credits', usedPercent: null, remainingPercent: null, resetsAt: null, display: '127.91 / 2400', amount: 127.91, limit: 2400, unit: 'credits', holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }), '127.91 / 2400')
  assert.equal(quotaWindowAmount({ name: 'Credits', usedPercent: null, remainingPercent: null, resetsAt: null, display: null, amount: 128.84, limit: 2400, unit: 'credits', holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }), '128.84 / 2400 credits')
  assert.equal(quotaWindowAmount({ name: 'Credits', usedPercent: null, remainingPercent: null, resetsAt: null, display: null, amount: null, limit: null, unit: null, holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }), null)
})

test('余额文本区分金额与积分，不把积分猜成货币', () => {
  assert.equal(formatQuotaBalance(parseQuotaBalance('$74.40')!), '$74.40')
  assert.equal(parseQuotaBalance('$74.40')?.money, true)
  assert.equal(formatQuotaBalance(parseQuotaBalance('12.5 USD')!), '$12.50')
  assert.equal(formatQuotaBalance(parseQuotaBalance('€3')!), '€3.00')
  // 只有币种符号才能确定是金额；裸小数视为单位未知，不猜美元。
  assert.equal(parseQuotaBalance('69643.12')?.money, false)
  assert.equal(formatQuotaBalance(parseQuotaBalance('CNY 8.126')!), '¥8.13')
  // Codex 的 credits 不是金额：原样展示，不会变成 $69643.12
  const credits = parseQuotaBalance('69643.12 credits')
  assert.equal(credits?.money, false)
  assert.equal(credits?.unit, 'credits')
  assert.equal(credits?.amount, 69643.12)
  // 状态词与空值不产生余额
  assert.equal(parseQuotaBalance('available'), null)
  assert.equal(parseQuotaBalance(null), null)
  assert.equal(parseQuotaBalance('  '), null)
})

test('底部栏余额优先取有金额的账号，零余额不参与', () => {
  assert.equal(resolveQuotaBalanceLabel([quota({ provider: 'newapi', balance: '$74.40' })]), '$74.40')
  assert.equal(resolveQuotaBalanceLabel([
    quota({ provider: 'codex', balance: '69643.12 credits' }),
    quota({ provider: 'newapi', balance: '$74.40' }),
  ]), '$74.40', 'a balance string alone is not a currency balance')
  // 只有 credits 文本、没有任何积分窗口时，仍不是金额。
  assert.equal(resolveQuotaBalanceLabel([quota({ provider: 'codex', balance: '69643.12 credits' })]), null)
  assert.equal(resolveQuotaBalanceLabel([
    quota({ provider: 'newapi', user: 'first', balance: '$1.00' }),
    quota({ provider: 'newapi', user: 'active', balance: '$2.50', active: true }),
  ]), '$2.50', 'the account this session used wins')
  assert.equal(resolveQuotaBalanceLabel([quota({ provider: 'newapi', balance: '$0.00' })]), null)
  assert.equal(resolveQuotaBalanceLabel([quota({ provider: 'codex', balance: '100000 credits' })]), null)
  assert.equal(resolveQuotaBalanceLabel(undefined), null, 'older hosts omit quotas entirely')
})

/** 只按积分计量、没有百分比的窗口（WorkBuddy 的 `0 / 350`）。 */
function creditWindow(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Credits', usedPercent: null, remainingPercent: null, resetsAt: null, display: null,
    amount: null, limit: null, unit: null, holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null,
    ...overrides,
  }
}

test('积分窗口按数量读出余额，普通百分比窗口不参与', () => {
  const wb = resolveQuotaCreditBalance(quota({
    provider: 'workbuddy-ai',
    windows: [creditWindow({ display: '0 / 350', amount: 0, limit: 350, unit: 'credits', usedPercent: 100, remainingPercent: 0 })],
  }))
  assert.deepEqual(wb, { remaining: 0, limit: 350, unit: 'credits', display: '0 / 350' })
  // 上游只给上限与已用百分比时，用百分比还原剩余数量。
  const restored = resolveQuotaCreditBalance(quota({
    provider: 'workbuddy',
    windows: [creditWindow({ name: 'Credits', limit: 2400, amount: 223.12, unit: 'credits' })],
  }))
  assert.equal(restored?.remaining, 223.12)
  assert.equal(restored?.limit, 2400)
  // 5 hours / 7 days 这类窗口是百分比，不是积分。
  assert.equal(resolveQuotaCreditBalance(quota({
    provider: 'codex',
    windows: [creditWindow({ name: '5 hours', usedPercent: 2, remainingPercent: 98 })],
  })), null)
  assert.equal(readWindowCreditBalance(creditWindow({ name: 'Credits', limit: 130, remainingPercent: 100 }))?.remaining, 130)
  assert.equal(readWindowCreditBalance(creditWindow({ name: 'Weekly', remainingPercent: 80 })), null)
})

test('积分展示优先照抄上游 display，缺失时自己拼剩余与上限', () => {
  assert.equal(formatQuotaCredits({ remaining: 0, limit: 350, unit: 'credits', display: '0 / 350' }), '0 / 350')
  assert.equal(formatQuotaCredits({ remaining: 223.12, limit: 2400, unit: 'credits', display: null }), '223.12 / 2400 credits')
  assert.equal(formatQuotaCredits({ remaining: 130, limit: 130, unit: '积分', display: '  ' }), '130 / 130 积分')
})

test('没有金额时底部栏退回积分余额，零余额与状态词仍然不显示', () => {
  const creditsOnly = quota({
    provider: 'workbuddy',
    windows: [creditWindow({ name: 'Credits', amount: 223.12, limit: 2400, unit: 'credits', display: '223.12 / 2400' })],
  })
  assert.equal(resolveQuotaBalanceLabel([creditsOnly]), '223.12')
  // 金额优先于积分。
  assert.equal(resolveQuotaBalanceLabel([quota({ provider: 'newapi', balance: '$74.40', windows: [creditWindow({ amount: 5, limit: 10, unit: 'credits' })] })]), '$74.40')
  // 积分为 0 时没有可展示的余额。
  assert.equal(resolveQuotaBalanceLabel([quota({
    provider: 'workbuddy-ai',
    windows: [creditWindow({ display: '0 / 350', amount: 0, limit: 350, unit: 'credits', remainingPercent: 0 })],
  })]), null)
})

test('整数与小数按两位收敛显示，不使用指数记法', () => {
  assert.equal(formatQuotaNumber(2400), '2400')
  assert.equal(formatQuotaNumber(127.905), '127.91')
  assert.equal(formatQuotaNumber(Number.NaN), '--')
})

test('签到状态只把 claimed/done 视为成功，未知枚举不算成功', () => {
  const today = '2026-10-23'
  const base = { provider: 'workbuddy', checkins: true }
  assert.equal(classifyCheckin(quota({ ...base, checkin: { day: today, at: null, outcome: 'claimed', credit: 100, streak: 5 } }), today), 'claimed')
  assert.equal(classifyCheckin(quota({ ...base, checkin: { day: today, at: null, outcome: 'done', credit: null, streak: null } }), today), 'claimed')
  assert.equal(classifyCheckin(quota({ ...base, checkin: { day: today, at: null, outcome: 'captcha', credit: null, streak: null } }), today), 'captcha')
  assert.equal(classifyCheckin(quota({ ...base, checkin: { day: today, at: null, outcome: 'something-new', credit: null, streak: null } }), today), 'unknown')
  // 昨天的成功记录不能当成今天已签到
  assert.equal(classifyCheckin(quota({ ...base, checkin: { day: '2026-10-22', at: null, outcome: 'claimed', credit: 100, streak: 4 } }), today), 'pending')
})

test('签到文案区分成功、待签到与失败，并遵守同一天判定', () => {
  const t = resolveCodingNsTranslator(undefined)
  assert.match(describeCheckin('claimed', { day: '2026-10-23', at: null, outcome: 'claimed', credit: 100, streak: 5 }, t), /\+100.*5/u)
  assert.equal(describeCheckin('pending', null, t), '今日尚未签到')
  assert.equal(describeCheckin('failed', null, t), '签到失败')
})

test('localDayKey 用本地时区生成与上游一致的日期', () => {
  const date = new Date(2026, 9, 23, 15, 30)
  assert.equal(localDayKey(date.getTime()), '2026-10-23')
  assert.equal(localDayKey(new Date(2026, 0, 5, 0, 1).getTime()), '2026-01-05')
})

test('parseMagpieQuotas 保留签到、每日消耗、失败原因与重置卡字段', () => {
  const parsed = parseMagpieQuotas([
    {
      provider: 'workbuddy',
      name: 'WorkBuddy',
      user: 'Jackson Zhang',
      alias: '个人01',
      plan: 'Free',
      windows: [{ name: 'Credits', used: 5.33, display: '127.91 / 2400', amount: 127.91, limit: 2400, unit: 'credits', runsOut: 1500, runsOutAt: '2026-11-20T12:26:08Z' }],
      daily: { since: '2026-10-20', days: [{ day: '2026-10-20', used: 35.71 }, { day: '2026-10-23', used: 53.78 }] },
      checkins: true,
      checkin: { user: 'Jackson Zhang', day: '2026-10-23', at: '2026-10-23T00:00:19.658694+08:00', outcome: 'claimed', credit: 100, streak: 5 },
      error: 'Unauthorized',
      until: '2026-11-10T12:54:08Z',
      renew: 'auto',
      credits: '69643.12 credits',
      resets: { count: 2, until: '2026-11-01T00:00:00Z', each: [{ window: 'weekly', until: '2026-11-01T00:00:00Z' }], byWindow: false },
    },
  ])
  assert.ok(parsed !== null)
  const account = parsed[0]!
  assert.equal(account.error, 'Unauthorized')
  assert.equal(account.until, '2026-11-10T12:54:08Z')
  assert.equal(account.renew, 'auto')
  assert.equal(account.credits, '69643.12 credits')
  assert.equal(account.checkins, true)
  assert.deepEqual(account.checkin, {
    day: '2026-10-23',
    at: '2026-10-23T00:00:19.658694+08:00',
    outcome: 'claimed',
    credit: 100,
    streak: 5,
  })
  assert.deepEqual(account.daily, {
    since: '2026-10-20',
    days: [{ day: '2026-10-20', used: 35.71 }, { day: '2026-10-23', used: 53.78 }],
  })
  assert.equal(account.windows[0]?.runsOut, 1500)
  assert.equal(account.windows[0]?.runsOutAt, '2026-11-20T12:26:08Z')
  assert.equal(account.resets?.count, 2)
  assert.equal(account.resets?.byWindow, false)
  assert.deepEqual(account.resets?.each, [{ window: 'weekly', until: '2026-11-01T00:00:00Z' }])
})

test('parseMagpieQuotas 对缺失的新字段保持 undefined，旧版上游不受影响', () => {
  const parsed = parseMagpieQuotas([{ provider: 'codex', name: 'Codex', windows: [] }])
  assert.ok(parsed !== null)
  const account = parsed[0]!
  assert.equal(account.checkin, undefined)
  assert.equal(account.checkins, undefined)
  assert.equal(account.daily, undefined)
  assert.equal(account.resets, undefined)
  assert.equal(account.error, null)
})

test('会话快照严格区分本会话账号与同厂商的其它账号', async () => {
  const service = new MagpieUsageService({
    readModels: async () => { throw new Error('usage reads must not call the Magpie CLI') },
    readVersion: async () => { throw new Error('usage reads must not check the Magpie CLI version') },
    webApi: {
      async requestJson(path: string): Promise<unknown> {
        if (path.startsWith('/api/usage?')) {
          return { sessions: [{ agent: 'claude', id: 'provider-session', input: 10, output: 5, cache_read: 0, cache_write: 0, cost: 0.001 }] }
        }
        if (path === '/api/usage/quotas') {
          return [
            { provider: 'workbuddy', name: 'WorkBuddy', user: '燕子', windows: [] },
            { provider: 'workbuddy', name: 'WorkBuddy', user: '白云5', windows: [{ name: 'Credits', used: 5, limit: 2400, unit: 'credits' }] },
            { provider: 'workbuddy', name: 'WorkBuddy', user: '薛定谔的杰', windows: [] },
          ]
        }
        if (path.startsWith('/api/usage/requests')) {
          // 路由行的 `provider` 直接决定上游厂商；`providerAccount` 决定活动账号。
          return {
            rows: [{
              agent: 'claude',
              session: 'provider-session',
              provider: 'workbuddy',
              providerAccount: '白云5',
              model: 'deepseek-v4.1-flash',
              status: 200,
              t: new Date().toISOString(),
            }],
          }
        }
        return {}
      },
    },
  })
  // DSH 会话 ID 与 Provider 会话 ID 相同时会被视为无效身份，必须用两个不同的 ID。
  const snapshot = await service.read(
    { adapterId: 'claude-code', modelId: 'auto/deepseek-v4.1-flash', providerSessionId: 'provider-session' },
    undefined,
    true,
    'dsh-session',
  )
  assert.ok(snapshot !== null)
  // 本会话的配额只包含真正用过的账号，绝不把同厂商的其它账号算进来。
  assert.deepEqual((snapshot.quotas ?? []).map((item) => item.user), ['白云5'])
  assert.deepEqual((snapshot.quotas ?? []).map((item) => item.active === true), [true])
  // 同厂商其它账号单独下发，供分组展示，但不参与本会话余量。
  assert.deepEqual((snapshot.providerAccounts ?? []).map((item) => item.user), ['燕子', '薛定谔的杰'])
  assert.deepEqual((snapshot.providerAccounts ?? []).map((item) => item.active === true), [false, false])
})

/** 构造会话级 Magpie 快照响应，配额的账号来自 `accounts`。 */
function magpieSlotRpc(accounts: (includeRoute: boolean) => unknown, routeAccount: string | null, sessionName?: string,
  upstreamProvider = 'workbuddy', providerAccounts: readonly MagpieQuota[] = []) {
  return {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) {
        return { ok: true, value: { adapterId: 'claude-code', modelId: 'auto/deepseek-v4.1-flash', providerSessionId: 'provider-session' } }
      }
      assert.ok(method.endsWith('/subscription'))
      const includeRoute = (payload as { includeRoute?: boolean }).includeRoute === true
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'claude', modelId: 'auto/deepseek-v4.1-flash', capturedAt: new Date().toISOString(), usageStatus: 'available',
            aggregate: { calls: 1, errors: 0, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
            sessionId: 'provider-session',
            ...(sessionName === undefined ? {} : { sessionName }),
            session: { id: 'provider-session', agent: 'claude', calls: 1, errors: 0, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
            routeStatus: includeRoute ? 'available' : 'not-requested',
            route: includeRoute ? {
              asked: 'auto/deepseek-v4.1-flash', group: null, rule: null, model: `${upstreamProvider}/deepseek-v4.1-flash`, effort: null,
              tries: [], done: true, status: '200', served: 'deepseek-v4.1-flash', providerAccount: routeAccount,
            } : null,
            upstreamProvider: includeRoute ? upstreamProvider : null,
            upstreamProviders: includeRoute ? [upstreamProvider] : [],
            quotaStatus: includeRoute ? 'available' : 'provider-unavailable',
            quotas: includeRoute ? accounts(true) : accounts(false),
            providerAccounts,
          },
        },
      }
    },
  }
}

const multiAccountQuotas = [
  {
    provider: 'workbuddy', name: 'WorkBuddy', kind: null, user: '白云5', plan: 'Free', alias: '个人03', balance: null, readAt: null,
    active: true, checkins: true,
    checkin: { day: localDayKey(Date.now()), at: null, outcome: 'claimed', credit: 100, streak: 4 },
    windows: [{ name: 'Credits', usedPercent: 5, remainingPercent: 95, resetsAt: null, display: '127.91 / 2400', amount: 127.91, limit: 2400, unit: 'credits', holdsWhy: null, startsAt: null, runsOut: 1500, runsOutAt: null }],
  },
  {
    provider: 'workbuddy', name: 'WorkBuddy', kind: null, user: '燕子', plan: 'Free', alias: '个人02', balance: null, readAt: null,
    checkins: true, checkin: { day: '2026-01-01', at: null, outcome: 'claimed', credit: 100, streak: 3 },
    windows: [{ name: 'Credits', usedPercent: 90, remainingPercent: 10, resetsAt: null, display: null, amount: null, limit: null, unit: null, holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }],
  },
]

function registerSlot(t: { after: (fn: () => void) => void }) {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  return {
    slots,
    mount(rpc: unknown) {
      registerSubscriptionSlot(slots as never, rpc as never)
      assert.ok(component, 'the subscription slot should register a component')
      const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-session' })
      t.after(() => view.dispose())
      return view
    },
  }
}



test('Magpie usage displays the session name and ID on separate rows', async (t) => {
  const { mount } = registerSlot(t)
  const view = mount(magpieSlotRpc(() => [], null, 'Analyze module implementation'))
  const trigger = await waitForTrigger(view)
  ;(trigger.props!.onClick as () => void)()
  const popover = renderPopoverContent(view.render())
  const identity = findElement(popover, (props) => {
    const children = props.children as Element[] | undefined
    return props.style !== null && typeof props.style === 'object'
      && (props.style as { display?: string }).display === 'grid'
      && Array.isArray(children) && children[1]?.type === 'code' && children[1].props?.children === 'provider-session'
  })
  assert.ok(identity, 'the session identity should contain the name row and the ID row')
  const [nameRow, idRow] = identity.props!.children as Element[]
  assert.equal((nameRow!.props!.style as { display: string }).display, 'flex')
  assert.equal((nameRow!.props!.children as Element[])[1]?.props?.children, 'Analyze module implementation')
  assert.equal(idRow!.props!.children, 'provider-session')
})

test('订阅弹层按厂商分组显示多账号，并只展开会话实际使用的账号', async (t) => {
  const { mount } = registerSlot(t)
  const view = mount(magpieSlotRpc(() => multiAccountQuotas, '白云5'))
  const quotaPanel = await openQuotaTab(view)
  const markup = textOf(quotaPanel)
  assert.match(markup, /WorkBuddy/u, 'the provider group is titled with its own name; got: ' + markup.slice(0, 400))
  assert.match(markup, /2 个账号/u, 'the group reports how many accounts it holds')
  assert.match(markup, /个人03/u, 'the session account is expanded')
  assert.match(markup, /使用中/u, 'the session account is marked as in use')
  assert.match(markup, /今日已签到/u, 'the check-in state comes from the upstream payload')
  assert.match(markup, /连续 4 天/u, 'the check-in streak is shown')
  // 未展开的账号只保留余量，不显示签到与别名明细
  const detail = markup.slice(0, 900)
  assert.doesNotMatch(markup, /个人02/u, 'collapsed accounts hide their alias row; got: ' + detail)
  assert.match(markup, /10%/u, 'collapsed accounts still show their remaining percentage')
})

test('订阅弹层展开后显示组内全部账号的明细与各自签到状态', async (t) => {
  const { mount } = registerSlot(t)
  const view = mount(magpieSlotRpc(() => multiAccountQuotas, '白云5'))
  const collapsedPanel = await openQuotaTab(view)
  const collapsed = findElement(collapsedPanel, (props) => props.className === 'codingns4dsh-quota-group-toggle')
  assert.ok(collapsed, 'a multi-account provider offers an expand control; panel: ' + JSON.stringify(collapsedPanel).slice(0, 400))
  assert.equal(collapsed.props?.['aria-expanded'], false)

  ;(collapsed.props?.onClick as () => void)()
  const expandedPanel = renderPopoverContent(view.render())
  const expanded = findElement(expandedPanel, (props) => props.className === 'codingns4dsh-quota-group-toggle')
  assert.equal(expanded?.props?.['aria-expanded'], true)

  const markup = textOf(expandedPanel)
  assert.match(markup, /个人02/u, 'expanded group shows every account alias')
  assert.match(markup, /个人03/u)
  // 第二个账号的签到记录停留在过去，必须显示"今日尚未签到"而不是沿用活动账号的状态
  assert.match(markup, /今日尚未签到/u)
})

/** 等待订阅入口出现并返回按钮元素；余额来自会话快照，不需要打开弹层。 */
async function waitForTrigger(view: SlotView): Promise<Element> {
  let trigger: Element | null = null
  for (let attempt = 0; attempt < 24; attempt++) {
    await setImmediate()
    trigger = findElement(view.render(), (props) => props.className === 'codingns4dsh-subscription-trigger')
    if (trigger !== null) break
  }
  if (trigger === null) throw new Error('the Magpie trigger should render once the snapshot arrives')
  // 挂载后还有一次带路由的续读（用于识别上游厂商）；渲染以最新快照为准。
  for (let attempt = 0; attempt < 8; attempt++) await setImmediate()
  return findElement(view.render(), (props) => props.className === 'codingns4dsh-subscription-trigger') ?? trigger
}

test('Claude Code 入口正常显示重置倒计时，订阅等级仅放悬停提示，弹层按模型分组显示周额度', async (t) => {
  const { mount } = registerSlot(t)
  const window = (remainingPercent: number, resetsAt: number | null = null) => ({ usedPercent: 100 - remainingPercent, remainingPercent, windowDurationMins: null, resetsAt })
  const primaryResetsAt = Math.floor(Date.now() / 1000) + 150 * 60
  const view = mount({
    call: async (_channel: string, method: string) => ({
      ok: true,
      value: method.endsWith('/session/get')
        ? { adapterId: 'claude-code', modelId: 'claude-tier-test' }
        : {
            magpie: null,
            providerUsage: {
              authenticated: true, planType: 'max 20x', primary: window(90, primaryResetsAt), secondary: window(80), monthly: null,
              groups: [
                { id: 'all-models', displayName: 'All models', windows: [{ kind: 'weekly', label: null, window: window(80) }] },
                { id: 'model-opus', displayName: 'Opus', windows: [{ kind: 'weekly', label: null, window: window(70) }] },
              ],
              rateLimitReachedType: null, resetCredits: null, capturedAt: new Date().toISOString(),
            },
          },
    }),
  })
  const trigger = await waitForTrigger(view)
  assert.match(textOf(trigger), /2\s*小时/u, 'reset countdown renders normally in the trigger')
  assert.doesNotMatch(textOf(trigger), /Max 20x/u, 'subscription tier does not render in the trigger label')
  assert.equal(trigger.props?.title, 'Max 20x', 'subscription tier is shown only in the hover tooltip')
  ;(trigger.props!.onClick as () => void)()
  const popover = textOf(renderPopoverContent(view.render()))
  assert.match(popover, /Max 20x.*全部模型.*周额度.*Opus.*周额度/u)
  assert.doesNotMatch(popover, /月额度/u)
})

test('有额度窗口时入口显示百分比环，金额余额留在弹层里', async (t) => {
  const { mount } = registerSlot(t)
  const balanceQuotas = [{
    provider: 'newapi', name: 'newapi', kind: 'subscription', user: 'Codex-AiCode', plan: 'default', alias: null,
    balance: '$74.40', readAt: null, active: true,
    windows: [{ name: 'Credits', usedPercent: 20, remainingPercent: 80, resetsAt: null, display: null, amount: null, limit: null, unit: null, holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }],
  }]
  const view = mount(magpieSlotRpc(() => balanceQuotas, 'Codex-AiCode'))
  const trigger = await waitForTrigger(view)
  const markup = JSON.stringify(trigger.props?.children)
  assert.match(markup, /conic-gradient/u, 'the remaining percentage keeps the ring')
  assert.match(markup, /80/u, 'the ring shows the upstream remaining percentage')
  assert.doesNotMatch(textOf(trigger.props?.children), /74\.40/u, 'the folded entry stays a single readout')
})

test('Codex quota trigger derives the ring from used percentage even before route status resolves', async (t) => {
  const { mount } = registerSlot(t)
  const codexQuotas = [{
    provider: 'codex', name: 'Codex', kind: 'subscription', user: 'codex@example.com', plan: 'Plus', alias: null,
    balance: '69643.12 credits', readAt: null,
    windows: [{ name: '5 hours', usedPercent: 10, remainingPercent: null, resetsAt: null, display: null, amount: null, limit: null, unit: null, holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }],
  }]
  const view = mount(magpieSlotRpc(() => codexQuotas, 'codex@example.com'))
  const trigger = await waitForTrigger(view)
  const markup = JSON.stringify(trigger.props?.children)
  assert.match(markup, /conic-gradient/u, 'a detected Codex quota should keep the circular readout')
  assert.match(markup, /90/u, 'the ring should derive remaining quota from used percentage')
  assert.doesNotMatch(textOf(trigger.props?.children), /Magpie/u, 'the fallback label should not replace a detected quota')
})

test('multi-account Codex displays the routed account and uses its quota in the trigger', async (t) => {
  const { mount } = registerSlot(t)
  const older = quota({ provider: 'codex', name: 'Codex', user: 'old@example.com', windows: [creditWindow({ name: '5 hours', remainingPercent: 40 })] })
  const current = quota({ provider: 'codex', name: 'Codex', user: 'new@example.com', alias: 'Current Codex', active: true,
    windows: [creditWindow({ name: '5 hours', remainingPercent: 89 })] })
  const idle = quota({ provider: 'codex', name: 'Codex', user: 'idle@example.com', windows: [creditWindow({ name: '5 hours', remainingPercent: 99 })] })
  const view = mount(magpieSlotRpc((includeRoute) => includeRoute ? [older, current] : [], 'New@Example.com', undefined, 'codex', [idle]))
  const panel = await openQuotaTab(view)
  const text = textOf(panel)
  assert.match(text, /3 个账号/u)
  assert.match(text, /Current Codex.*使用中/u)
  assert.match(text, /idle@example\.com/u)
  assert.match(text, /上游账号.*Current Codex/u)
  assert.match(textOf((await waitForTrigger(view)).props?.children), /89/u)
})

test('multi-account Codex displays unknown attribution and leaves the trigger without an account quota', async (t) => {
  const { mount } = registerSlot(t)
  const accounts = ['first', 'second'].map((name) => quota({ provider: 'codex', name: 'Codex',
    user: `${name}@example.com`, windows: [creditWindow({ name: '5 hours', remainingPercent: 89 })] }))
  const view = mount(magpieSlotRpc(() => accounts, null, undefined, 'codex'))
  const text = textOf(await openQuotaTab(view))
  assert.match(text, /当前账号未知/u)
  assert.match(text, /first@example\.com.*second@example\.com/u)
  assert.doesNotMatch(text, /使用中/u)
  assert.doesNotMatch(JSON.stringify((await waitForTrigger(view)).props?.children), /conic-gradient/u)
})

test('只有积分额度时入口显示剩余积分而不是 0% 空环', async (t) => {
  const { mount } = registerSlot(t)
  const creditQuotas = [{
    provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: '白云5', plan: 'Free', alias: '个人03',
    balance: null, readAt: null, active: true,
    windows: [{ name: 'Credits', usedPercent: null, remainingPercent: null, resetsAt: null, display: '223.12 / 2400', amount: 223.12, limit: 2400, unit: 'credits', holdsWhy: null, startsAt: null, runsOut: null, runsOutAt: null }],
  }]
  const view = mount(magpieSlotRpc(() => creditQuotas, '白云5'))
  const trigger = await waitForTrigger(view)
  const markup = JSON.stringify(trigger.props?.children)
  assert.doesNotMatch(markup, /conic-gradient/u, 'a credits window has no meaningful percentage')
  assert.match(textOf(trigger.props?.children), /223\.12/u, 'the remaining credits are shown instead')
})

test('非 Codex 供应商同厂商切换账号后，底部用量图标自动解析路由并显示当前活跃账号余量', async (t) => {
  const { mount } = registerSlot(t)
  const reads: boolean[] = []
  const oldAccount = quota({
    provider: 'agy-cli', name: 'Antigravity', user: 'old@gmail.com', active: false,
    windows: [creditWindow({ name: 'Gemini · 5 hours', usedPercent: 100, remainingPercent: 0 })],
  })
  const nextAccount = quota({
    provider: 'agy-cli', name: 'Antigravity', user: 'zhangjacksonus@gmail.com', active: true,
    windows: [creditWindow({ name: 'Gemini · 5 hours', usedPercent: 15, remainingPercent: 85 })],
  })
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) {
        return { ok: true, value: { adapterId: 'antigravity', modelId: 'agy-cli/gemini-4-neon', providerSessionId: 'agy-session' } }
      }
      assert.ok(method.endsWith('/subscription'))
      const includeRoute = (payload as { includeRoute?: boolean }).includeRoute === true
      reads.push(includeRoute)
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'agy', modelId: 'agy-cli/gemini-4-neon', capturedAt: new Date().toISOString(), usageStatus: 'available',
            aggregate: { calls: 2, errors: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
            sessionId: 'agy-session',
            session: { id: 'agy-session', agent: 'agy', calls: 2, errors: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
            routeStatus: includeRoute ? 'available' : 'not-requested',
            route: includeRoute ? {
              asked: 'agy-cli/gemini-4-neon', group: null, rule: null, model: 'agy-cli/gemini-4-neon', effort: 'high',
              tries: [], done: true, status: '200', served: 'gemini-4-neon', providerAccount: 'zhangjacksonus@gmail.com',
            } : null,
            upstreamProvider: 'agy-cli',
            upstreamProviders: ['agy-cli'],
            quotaStatus: 'available',
            // 旧账号在上游列表中排在前面，初始无路由快照不带 active 标记。
            quotas: includeRoute
              ? [oldAccount, nextAccount]
              : [{ ...oldAccount, active: undefined }, { ...nextAccount, active: undefined }],
          },
        },
      }
    },
  }
  const view = mount(rpc)
  const trigger = await waitForTrigger(view)
  assert.deepEqual(reads, [false, true], 'multi-account non-Codex providers should resolve route automatically in folded state')
  assert.match(textOf(trigger.props?.children), /85/u, 'trigger should show the active switched account instead of the older first account')
  assert.doesNotMatch(textOf(trigger.props?.children), /^0%$/u)
})

test('多账号供应商在折叠态刷新时绕过旧缓存并跟随同厂商账号切换更新图标', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  let switched = false
  let running = true
  const reads: boolean[] = []
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) {
        return { ok: true, value: { adapterId: 'antigravity', modelId: 'agy-cli/gemini-4-neon', providerSessionId: 'agy-session' } }
      }
      assert.ok(method.endsWith('/subscription'))
      const includeRoute = (payload as { includeRoute?: boolean }).includeRoute === true
      reads.push(includeRoute)
      const oldQuota = quota({
        provider: 'agy-cli', name: 'Antigravity', user: 'old@gmail.com', active: !switched,
        windows: [creditWindow({ name: 'Gemini · 5 hours', usedPercent: 100, remainingPercent: 0 })],
      })
      const newQuota = quota({
        provider: 'agy-cli', name: 'Antigravity', user: 'next@gmail.com', active: switched,
        windows: [creditWindow({ name: 'Gemini · 5 hours', usedPercent: 15, remainingPercent: 85 })],
      })
      return {
        ok: true,
        value: {
          providerUsage: null,
          magpie: {
            agent: 'agy', modelId: 'agy-cli/gemini-4-neon', capturedAt: new Date().toISOString(), usageStatus: 'available',
            aggregate: { calls: switched ? 2 : 1, errors: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
            sessionId: 'agy-session',
            session: { id: 'agy-session', agent: 'agy', calls: switched ? 2 : 1, errors: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
            routeStatus: includeRoute ? 'available' : 'not-requested',
            route: includeRoute ? {
              asked: 'agy-cli/gemini-4-neon', group: null, rule: null, model: 'agy-cli/gemini-4-neon', effort: 'high',
              tries: [], done: true, status: '200', served: 'gemini-4-neon', providerAccount: switched ? 'next@gmail.com' : 'old@gmail.com',
            } : null,
            upstreamProvider: 'agy-cli',
            upstreamProviders: ['agy-cli'],
            quotaStatus: 'available',
            quotas: switched ? [oldQuota, newQuota] : [oldQuota],
            ...(switched ? {} : { providerAccounts: [{ ...newQuota, active: false }] }),
          },
        },
      }
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const useSession = <Selected,>(selector: (value: { readonly modelSelection: string; readonly running: boolean }) => Selected): Selected =>
    selector({ modelSelection: 'agy-cli/gemini-4-neon', running })
  const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-session', useSession, getRefreshIntervalMins: () => 5 })
  t.after(() => view.dispose())

  const beforeSwitch = await waitForTrigger(view)
  assert.match(textOf(beforeSwitch.props?.children), /0/u)

  switched = true
  running = false
  view.render({ rpc, sessionId: 'dsh-session', useSession, getRefreshIntervalMins: () => 5 })
  let afterSwitch: Element | null = null
  for (let attempt = 0; attempt < 24; attempt++) {
    await setImmediate()
    afterSwitch = findElement(view.render({ rpc, sessionId: 'dsh-session', useSession, getRefreshIntervalMins: () => 5 }),
      (props) => props.className === 'codingns4dsh-subscription-trigger')
    if (afterSwitch !== null && /85/u.test(textOf(afterSwitch.props?.children))) break
  }
  assert.ok(afterSwitch !== null)
  assert.equal(reads.at(-1), true, 'folded refresh for a multi-account provider must still request route attribution')
  assert.match(textOf(afterSwitch.props?.children), /85/u, 'trigger should update to the switched account quota without waiting for cache expiry')
})

test('Antigravity 订阅弹层与工具栏圆圈优先显示 5 小时额度，再显示周额度', async (t) => {
  const { mount } = registerSlot(t)
  const nowSec = Math.floor(Date.now() / 1000)
  const makeWindow = (remainingPercent: number, offsetSecs: number) => ({
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    windowDurationMins: null,
    resetsAt: nowSec + offsetSecs,
  })
  const view = mount({
    call: async (_channel: string, method: string) => ({
      ok: true,
      value: method.endsWith('/session/get')
        ? { adapterId: 'antigravity', modelId: 'gemini-4-neon' }
        : {
            magpie: null,
            providerUsage: {
              authenticated: true,
              planType: 'Google AI Pro',
              accountName: 'alice@example.com',
              // Even if an older/remote Host supplies weekly before five-hour, both the ring and popover prefer 5-hour.
              primary: makeWindow(51, 4 * 86400 + 19 * 3600),
              secondary: makeWindow(98, 4 * 3600 + 52 * 60),
              monthly: null,
              activeGroupId: 'gemini',
              groups: [
                {
                  id: 'gemini',
                  displayName: 'Gemini Models',
                  windows: [
                    { kind: 'weekly', label: 'Weekly Limit Remaining', window: makeWindow(51, 4 * 86400 + 19 * 3600) },
                    { kind: 'five-hour', label: 'Five Hour Limit Remaining', window: makeWindow(98, 4 * 3600 + 52 * 60) },
                  ],
                },
                {
                  id: 'third-party',
                  displayName: 'Claude and GPT models',
                  windows: [
                    { kind: 'weekly', label: 'Weekly Limit Remaining', window: makeWindow(99, 4 * 86400 + 22 * 3600) },
                    { kind: 'five-hour', label: 'Five Hour Limit Remaining', window: makeWindow(100, 5 * 3600) },
                  ],
                },
              ],
              rateLimitReachedType: null,
              resetCredits: null,
              capturedAt: new Date().toISOString(),
              provider: { id: 'antigravity', displayName: 'Antigravity', baseUrl: '', capability: 'subscription-window' },
            },
          },
    }),
  })
  const trigger = await waitForTrigger(view)
  const triggerText = textOf(trigger)
  assert.match(triggerText, /98\s*%/u, 'toolbar ring should prefer the 5-hour quota over the weekly quota')
  assert.match(triggerText, /4小时52分钟后/u, 'toolbar countdown should match the 5-hour reset window')
  ;(trigger.props!.onClick as () => void)()
  const popover = textOf(renderPopoverContent(view.render()))
  assert.match(popover, /Antigravity 订阅.*alice@example\.com.*Google AI Pro.*Gemini 模型.*5 小时额度.*98%.*周额度.*51%.*Claude 与 GPT 模型.*5 小时额度.*100%.*周额度.*99%/u)
})

test('Magpie 工具栏用量圆圈在同池同时存在 7 天与 5 小时窗口时优先显示 5 小时余量', async (t) => {
  const { mount } = registerSlot(t)
  const agyQuotas = [{
    provider: 'agy-cli', name: 'Antigravity', kind: 'subscription', user: 'user@example.com', plan: 'Pro', alias: null,
    balance: null, readAt: null, active: true,
    windows: [
      creditWindow({ name: 'Gemini · 7 days', usedPercent: 49, remainingPercent: 51 }),
      creditWindow({ name: 'Gemini · 5 hours', usedPercent: 2, remainingPercent: 98 }),
    ],
  }]
  const view = mount(magpieSlotRpc(() => agyQuotas, 'user@example.com', undefined, 'agy-cli'))
  const trigger = await waitForTrigger(view)
  assert.match(textOf(trigger.props?.children), /98\s*%/u, 'toolbar ring should pick the 5-hour window ahead of the 7-day window')
})

test('官方订阅账号额度耗尽（0%）后，切换账号并在回合结束、打开弹层或点击刷新按钮时立即刷新显示最新账号', async (t) => {
  let component: ((props: unknown) => unknown) | undefined
  const slots = {
    inject: (_name: string, register: () => unknown) => register(),
    register: (_options: unknown, render: (props: unknown) => unknown) => { component = render; return () => undefined },
  }
  const nowSec = Math.floor(Date.now() / 1000)
  const makeUsage = (accountName: string, fiveHourRemaining: number) => ({
    authenticated: true,
    planType: 'Google AI Pro',
    accountName,
    primary: { usedPercent: 100 - fiveHourRemaining, remainingPercent: fiveHourRemaining, windowDurationMins: null, resetsAt: nowSec + 3 * 3600 },
    secondary: { usedPercent: 26, remainingPercent: 74, windowDurationMins: null, resetsAt: nowSec + 6 * 86400 },
    monthly: null,
    activeGroupId: 'gemini',
    groups: [
      {
        id: 'gemini',
        displayName: 'Gemini Models',
        windows: [
          { kind: 'five-hour', label: 'Five Hour Limit Remaining', window: { usedPercent: 100 - fiveHourRemaining, remainingPercent: fiveHourRemaining, windowDurationMins: null, resetsAt: nowSec + 3 * 3600 } },
          { kind: 'weekly', label: 'Weekly Limit Remaining', window: { usedPercent: 26, remainingPercent: 74, windowDurationMins: null, resetsAt: nowSec + 6 * 86400 } },
        ],
      },
    ],
    rateLimitReachedType: fiveHourRemaining <= 0 ? 'quota' : null,
    resetCredits: null,
    capturedAt: new Date().toISOString(),
    provider: { id: 'antigravity', displayName: 'Antigravity', baseUrl: '', capability: 'subscription-window' },
  })

  let currentAccount = 'old-exhausted@gmail.com'
  let currentRemaining = 0
  let running = true
  const refreshFlags: boolean[] = []
  const rpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      if (method.endsWith('/session/get')) {
        return { ok: true, value: { adapterId: 'antigravity', modelId: 'gemini-4-neon' } }
      }
      assert.ok(method.endsWith('/subscription'))
      refreshFlags.push((payload as { refresh?: boolean }).refresh === true)
      return { ok: true, value: { magpie: null, providerUsage: makeUsage(currentAccount, currentRemaining) } }
    },
  }
  registerSubscriptionSlot(slots as never, rpc as never)
  assert.ok(component)
  const useSession = <Selected,>(selector: (value: { readonly modelSelection: string; readonly running: boolean }) => Selected): Selected =>
    selector({ modelSelection: 'gemini-4-neon', running })
  const view = createHookRenderer(component!, { rpc, sessionId: 'dsh-agy-switch', useSession, getRefreshIntervalMins: () => 5 })
  t.after(() => view.dispose())

  const initialTrigger = await waitForTrigger(view)
  assert.match(textOf(initialTrigger.props?.children), /0\s*%/u)

  // 1. Account exhausted -> switch account -> open popover: automatically sends refresh: true.
  currentAccount = 'switched-on-open@gmail.com'
  currentRemaining = 0
  ;(initialTrigger.props!.onClick as () => void)()
  let openPopoverText = ''
  for (let attempt = 0; attempt < 24; attempt++) {
    await setImmediate()
    openPopoverText = textOf(renderPopoverContent(view.render({ rpc, sessionId: 'dsh-agy-switch', useSession, getRefreshIntervalMins: () => 5 })))
    if (openPopoverText.includes('switched-on-open@gmail.com')) break
  }
  assert.match(openPopoverText, /switched-on-open@gmail\.com/u, 'opening an exhausted popover must refresh to the latest account')
  assert.equal(refreshFlags.at(-1), true)

  // 2. Turn finishes while exhausted -> automatically bypasses cache with refresh: true and updates to new healthy account.
  currentAccount = 'switched-after-turn@gmail.com'
  currentRemaining = 96
  running = false
  let afterTurnText = ''
  for (let attempt = 0; attempt < 24; attempt++) {
    await setImmediate()
    afterTurnText = textOf(renderPopoverContent(view.render({ rpc, sessionId: 'dsh-agy-switch', useSession, getRefreshIntervalMins: () => 5 })))
    if (afterTurnText.includes('switched-after-turn@gmail.com')) break
  }
  assert.match(afterTurnText, /switched-after-turn@gmail\.com/u, 'turn completion after exhausted quota must refresh to the new account')
  assert.match(afterTurnText, /96%/u)
  assert.equal(refreshFlags.at(-1), true)

  // 3. Even when healthy (96%), clicking the popover manual refresh button forces a fresh read for a newly switched account.
  currentAccount = 'manual-refreshed@gmail.com'
  currentRemaining = 88
  const popoverTree = renderPopoverContent(view.render({ rpc, sessionId: 'dsh-agy-switch', useSession, getRefreshIntervalMins: () => 5 }))
  const refreshButton = findElement(popoverTree, (props) => props.className === 'codingns4dsh-subscription-refresh')
  assert.ok(refreshButton !== null, 'SubscriptionPopover must render a manual refresh button')
  ;(refreshButton.props!.onClick as () => void)()
  let manualText = ''
  for (let attempt = 0; attempt < 24; attempt++) {
    await setImmediate()
    manualText = textOf(renderPopoverContent(view.render({ rpc, sessionId: 'dsh-agy-switch', useSession, getRefreshIntervalMins: () => 5 })))
    if (manualText.includes('manual-refreshed@gmail.com')) break
  }
  assert.match(manualText, /manual-refreshed@gmail\.com/u)
  assert.match(manualText, /88%/u)
  assert.equal(refreshFlags.at(-1), true)
})


