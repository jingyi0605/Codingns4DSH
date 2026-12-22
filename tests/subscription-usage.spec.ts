import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  DEFAULT_SUBSCRIPTION_USAGE_SETTINGS,
  SUBSCRIPTION_USAGE_REFRESH_INTERVAL_MINS_LIMITS,
  SUBSCRIPTION_USAGE_TIMEOUT_SECS_LIMITS,
  isSubscriptionUsageFresh,
  normalizeSubscriptionUsageSettings,
} from '../data/build/dist/shared/index.js'
import {
  ClaudeCodeSubscriptionService,
  CodexSubscriptionService,
  GrokSubscriptionService,
  KimiSubscriptionService,
  ProviderSubscriptionService,
} from '../data/build/dist/host/cli-adapters/provider-subscription.js'

test('用量查询设置默认值与边界收敛', () => {
  assert.deepEqual(DEFAULT_SUBSCRIPTION_USAGE_SETTINGS, { timeoutSecs: 10, refreshIntervalMins: 5 })
  assert.deepEqual(normalizeSubscriptionUsageSettings(undefined), DEFAULT_SUBSCRIPTION_USAGE_SETTINGS)
  assert.deepEqual(normalizeSubscriptionUsageSettings(null), DEFAULT_SUBSCRIPTION_USAGE_SETTINGS)
  assert.equal(normalizeSubscriptionUsageSettings({ timeoutSecs: 0 }).timeoutSecs, SUBSCRIPTION_USAGE_TIMEOUT_SECS_LIMITS.min)
  assert.equal(normalizeSubscriptionUsageSettings({ timeoutSecs: 9_999 }).timeoutSecs, SUBSCRIPTION_USAGE_TIMEOUT_SECS_LIMITS.max)
  assert.equal(normalizeSubscriptionUsageSettings({ refreshIntervalMins: -1 }).refreshIntervalMins, SUBSCRIPTION_USAGE_REFRESH_INTERVAL_MINS_LIMITS.min)
  assert.equal(normalizeSubscriptionUsageSettings({ refreshIntervalMins: 99_999 }).refreshIntervalMins, SUBSCRIPTION_USAGE_REFRESH_INTERVAL_MINS_LIMITS.max)
  assert.deepEqual(
    normalizeSubscriptionUsageSettings({ timeoutSecs: 'x', refreshIntervalMins: 15.6 }),
    { timeoutSecs: 10, refreshIntervalMins: 16 },
  )
})

test('用量查询超时统一下发给所有适配器读取器，单项覆盖优先', () => {
  const service = new ProviderSubscriptionService({ timeoutMs: 4_500 })
  for (const reader of [service.codex, service.claudeCode, service.sub2api, service.deepseek, service.official, service.kimi, service.grok, service.zcode, service.codebuddy]) {
    assert.equal(reader.timeoutMs, 4_500)
  }

  const overridden = new ProviderSubscriptionService({ timeoutMs: 4_500, codex: { timeoutMs: 900 } })
  assert.equal(overridden.codex.timeoutMs, 900)
  assert.equal(overridden.kimi.timeoutMs, 4_500)
  assert.equal(overridden.grok.timeoutMs, 4_500)
  assert.equal(overridden.codebuddy.timeoutMs, 4_500)
})

test('Kimi 用量读取归一化五小时、周与月窗口', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-kimi-'))
  const credentialsPath = join(directory, 'kimi-code.json')
  writeFileSync(credentialsPath, JSON.stringify({
    access_token: 'header.payload.signature',
    expires_at: Math.floor(Date.now() / 1000) + 3_600,
  }))
  const requests = []
  const service = new KimiSubscriptionService({
    credentials: [credentialsPath],
    fetch: async (url) => {
      requests.push(String(url))
      return Response.json({
        usages: {
          limit_5h: { used_ratio: 0.25, reset_time: 4_102_444_800 },
          limit_7d: { used_ratio: 0.5 },
          limit_month_code: { used_ratio: 0.75 },
        },
      })
    },
  })

  const usage = await service.read()
  assert.equal(usage.planType, null)
  assert.equal(usage.primary.usedPercent, 25)
  assert.equal(usage.primary.remainingPercent, 75)
  assert.equal(usage.primary.windowDurationMins, 300)
  assert.equal(usage.primary.resetsAt, 4_102_444_800)
  assert.equal(usage.secondary.usedPercent, 50)
  assert.equal(usage.secondary.windowDurationMins, 10_080)
  assert.equal(usage.monthly.usedPercent, 75)
  assert.equal(usage.monthly.windowDurationMins, null)
  assert.deepEqual(requests, ['https://api.kimi.ai/coding/v1/usages'])
})

test('Kimi 缺失或过期凭据时不发起网络请求', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-kimi-expired-'))
  const expiredPath = join(directory, 'expired.json')
  writeFileSync(expiredPath, JSON.stringify({ access_token: 'a.b.c', expires_at: 1 }))
  const requests = []
  const request = async (url) => {
    requests.push(String(url))
    return Response.json({ usages: { limit_5h: { used_ratio: 0.1 } } })
  }

  const expired = new KimiSubscriptionService({ credentials: [expiredPath], fetch: request })
  assert.equal(await expired.read(), null)
  const missing = new KimiSubscriptionService({ credentials: [join(directory, 'missing.json')], fetch: request })
  assert.equal(await missing.read(), null)
  assert.deepEqual(requests, [])
})

test('Grok 账单 gRPC-web 帧解析出已用百分比与重置时间', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-grok-'))
  const authPath = join(directory, 'auth.json')
  writeFileSync(authPath, JSON.stringify({ 'https://auth.x.ai::client-id': { key: 'grok-token' } }))
  const resetsAt = Math.floor(Date.now() / 1000) + 6 * 86_400
  const payload = grokBillingPayload(30, resetsAt)
  const frame = new Uint8Array(5 + payload.length)
  // data 帧：1 字节 flags + 4 字节大端长度。
  frame.set([0, 0, 0, 0, payload.length], 0)
  frame.set(payload, 5)
  const requests = []
  const service = new GrokSubscriptionService({
    credentials: [authPath],
    fetch: async (url, options) => {
      if (String(url) === 'https://cli-chat-proxy.grok.com/v1/settings') return Response.json({ subscription_tier_display: 'SuperGrok' })
      requests.push({ url: String(url), authorization: options?.headers?.Authorization })
      return new Response(frame, { status: 200 })
    },
  })

  const usage = await service.read()
  assert.equal(usage.primary.usedPercent, 30)
  assert.equal(usage.primary.remainingPercent, 70)
  assert.equal(usage.primary.windowDurationMins, 10_080)
  assert.equal(usage.primary.resetsAt, resetsAt)
  assert.equal(usage.planType, 'SuperGrok')
  assert.deepEqual(requests, [{
    url: 'https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig',
    authorization: 'Bearer grok-token',
  }])
})

test('Grok 缺失凭据或鉴权失败时返回空用量', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-grok-missing-'))
  const request = async () => {
    throw new Error('不应发起请求')
  }
  const missing = new GrokSubscriptionService({ credentials: [join(directory, 'auth.json')], fetch: request })
  assert.equal(await missing.read(), null)

  const authPath = join(directory, 'auth.json')
  writeFileSync(authPath, JSON.stringify({ 'https://auth.x.ai::client-id': { key: 'grok-token' } }))
  const unauthorized = new GrokSubscriptionService({
    credentials: [authPath],
    fetch: async () => new Response('', { status: 401 }),
  })
  assert.equal(await unauthorized.read(), null)
})

test('Grok 官方 OAuth 订阅优先于已配置的自定义上游', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-grok-priority-'))
  const authPath = join(directory, 'auth.json')
  writeFileSync(authPath, JSON.stringify({ 'https://auth.x.ai::client-id': { key: 'grok-token', first_name: 'Test', last_name: 'User' } }))
  const resetsAt = Math.floor(Date.now() / 1000) + 6 * 86_400
  const payload = grokBillingPayload(25, resetsAt)
  const frame = new Uint8Array(5 + payload.length)
  frame.set([0, 0, 0, 0, payload.length], 0)
  frame.set(payload, 5)
  let customUpstreamCalls = 0
  const service = new ProviderSubscriptionService({
    grok: {
      credentials: [authPath],
      fetch: async (url) => {
        if (String(url) === 'https://cli-chat-proxy.grok.com/v1/settings') return Response.json({ subscription_tier_display: 'SuperGrok' })
        assert.equal(url, 'https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig')
        return new Response(frame, { status: 200 })
      },
    },
    sub2api: {
      sources: { grok: { baseUrl: 'https://upstream.example.test/v1', apiKey: 'custom-secret' } },
      fetch: async () => {
        customUpstreamCalls += 1
        return new Response(JSON.stringify({ balance: 88, usage: { today: {}, total: {} } }), { status: 200 })
      },
    },
  })

  const usage = await service.read('grok')
  assert.equal(usage?.provider?.id, 'xai')
  assert.equal(usage?.planType, 'SuperGrok')
  assert.equal(usage?.accountName, 'Test User')
  assert.equal(usage?.primary?.usedPercent, 25)
  assert.equal(usage?.sub2api, undefined)
  assert.equal(customUpstreamCalls, 0)
})

test('Codex 订阅快照映射重置次数、到期明细与点数余额', async () => {
  await withoutOpenAiBaseUrl(async () => {
    const methods: string[] = []
    const service = createCodexService((request) => {
      methods.push(request.method)
      if (request.method === 'account/rateLimits/read') {
        return {
          rateLimits: {
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_800_000_000 },
            secondary: null,
            credits: { hasCredits: true, unlimited: false, balance: '123.45' },
          },
          rateLimitResetCredits: {
            availableCount: 2,
            credits: [
              { id: 'RateLimitResetCredit_1', resetType: 'codexRateLimits', status: 'available', grantedAt: 1_780_000_000, expiresAt: 1_784_000_000, title: 'Rate-limit reset', description: null },
              { id: 'RateLimitResetCredit_2', status: 'redeemed', expiresAt: 1_700_000_000 },
            ],
          },
        }
      }
      return {}
    })

    const usage = await service.read()
    assert.equal(usage?.resetCredits?.availableCount, 2)
    assert.deepEqual(usage?.resetCredits?.credits, [
      { id: 'RateLimitResetCredit_1', expiresAt: 1_784_000_000, title: 'Rate-limit reset', description: null },
    ])
    assert.deepEqual(usage?.credits, { hasCredits: true, unlimited: false, balance: '123.45' })
    assert.deepEqual(methods, ['initialize', 'account/rateLimits/read', 'account/read'])
  })
})

test('Codex 旧版快照缺少重置券与点数时安全降级', async () => {
  await withoutOpenAiBaseUrl(async () => {
    const service = createCodexService((request) => request.method === 'account/rateLimits/read'
      ? { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: null } }
      : {})
    const usage = await service.read()
    assert.equal(usage?.resetCredits, null)
    assert.equal(usage?.credits, null)
  })
})

test('Codex 重置携带幂等键且不指定具体重置券', async () => {
  await withoutOpenAiBaseUrl(async () => {
    const consumed: Record<string, unknown>[] = []
    const service = createCodexService((request) => {
      if (request.method === 'account/rateLimitResetCredit/consume') {
        consumed.push(request.params ?? {})
        return { outcome: 'reset' }
      }
      return {}
    })

    assert.deepEqual(await service.reset(), { outcome: 'reset' })
    assert.equal(consumed.length, 1)
    assert.match(String(consumed[0]?.idempotencyKey), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
    assert.equal('creditId' in (consumed[0] ?? {}), false)
  })
})

test('Codex 订阅与重置请求保留 CodingNS 客户端标识和必填版本', async () => {
  await withoutOpenAiBaseUrl(async () => {
    const identities: unknown[] = []
    const service = createCodexService((request) => {
      if (request.method === 'initialize') identities.push(request.params?.clientInfo)
      return request.method === 'account/rateLimitResetCredit/consume' ? { outcome: 'reset' } : {}
    })

    await service.read()
    await service.reset()

    assert.deepEqual(identities, [
      { name: 'codingns4dsh', version: '0.1.1' },
      { name: 'codingns4dsh', version: '0.1.1' },
    ])
  })
})

test('Codex 重置遇到未知结果或缺少方法时报稳定错误', async () => {
  await withoutOpenAiBaseUrl(async () => {
    const unknown = createCodexService((request) => request.method === 'account/rateLimitResetCredit/consume' ? { outcome: 'mystery' } : {})
    await assert.rejects(() => unknown.reset(), /无法识别的重置结果/u)

    const unsupported = createCodexService((request) => request.method === 'account/rateLimitResetCredit/consume'
      ? { error: { code: -32601, message: 'Method not found' } }
      : {})
    await assert.rejects(() => unsupported.reset(), /升级 Codex/u)
  })
})

test('订阅重置仅对官方 Codex 与 Claude Code 开放，第三方上游与其它 Agent 被拒绝', async () => {
  const service = new ProviderSubscriptionService({
    sub2api: {
      sources: {
        codex: { baseUrl: 'https://upstream.example.test', apiKey: 'sub2api-secret' },
        'claude-code': { baseUrl: 'https://upstream.example.test', apiKey: 'sub2api-secret' },
      },
    },
  })
  await assert.rejects(() => service.reset('codex'), /第三方上游/u)
  await assert.rejects(() => service.reset('claude-code'), /第三方上游/u)
  await assert.rejects(() => service.reset('kimi'), /不支持重置订阅/u)
})

test('Claude Code 订阅服务携带 CLI User-Agent 与 cedar_ember 参数并解析重置卡列表', async () => {
  await withoutAnthropicOverrides(async () => {
    const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns-claude-reset-read-'))
    try {
      writeFileSync(join(homeDirectory, '.credentials.json'), JSON.stringify({
        claudeAiOauth: {
          accessToken: 'claude-secret-token',
          subscriptionType: 'pro',
          organizationUuid: '11111111-2222-3333-4444-555555555555',
        },
      }), 'utf8')
      const seen: { url: string; userAgent: string | null; beta: string | null }[] = []
      const service = new ClaudeCodeSubscriptionService({
        homeDirectory,
        readKeychain: async () => null,
        fetch: (async (url: string, init?: RequestInit) => {
          const headers = new Headers(init?.headers)
          seen.push({ url, userAgent: headers.get('user-agent'), beta: headers.get('anthropic-beta') })
          return Response.json({
            five_hour: { utilization: 98, resets_at: '2026-12-22T06:40:00+00:00' },
            seven_day: { utilization: 19, resets_at: '2026-12-28T09:00:00+00:00' },
            cedar_ember: {
              eligible: true,
              next_grant_id: 'full-reset-2612',
              grants: [
                {
                  id: 'later-grant',
                  label: 'Later reset',
                  resets_total: 2,
                  resets_left: 2,
                  ends_at: '2026-12-30T00:00:00+00:00',
                  paused: false,
                },
                {
                  id: 'paused-grant',
                  label: 'Paused reset',
                  resets_total: 1,
                  resets_left: 1,
                  ends_at: '2026-12-24T00:00:00+00:00',
                  paused: true,
                },
                {
                  id: 'spent-grant',
                  label: 'Spent reset',
                  resets_total: 1,
                  resets_left: 0,
                  ends_at: '2026-12-24T00:00:00+00:00',
                  paused: false,
                },
                {
                  id: 'full-reset-2612',
                  label: 'One full limit reset (December 2026)',
                  resets_total: 1,
                  resets_left: 1,
                  ends_at: '2026-12-25T07:59:00+00:00',
                  paused: false,
                  usable_now: true,
                },
              ],
            },
          })
        }) as typeof fetch,
      })

      const usage = await service.read()
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1')
      assert.match(seen[0]?.userAgent ?? '', /^claude-cli\//u)
      assert.equal(seen[0]?.beta, 'oauth-2025-04-20')
      assert.equal(usage?.resetCredits?.availableCount, 3)
      assert.deepEqual(usage?.resetCredits?.credits, [
        {
          id: 'full-reset-2612',
          expiresAt: Math.round(Date.parse('2026-12-25T07:59:00+00:00') / 1000),
          title: 'One full limit reset (December 2026)',
          description: null,
        },
        {
          id: 'later-grant',
          expiresAt: Math.round(Date.parse('2026-12-30T00:00:00+00:00') / 1000),
          title: 'Later reset',
          description: null,
        },
      ])
    } finally {
      rmSync(homeDirectory, { recursive: true, force: true })
    }
  })
})

test('Claude Code 重置卡消耗调用 reset_rate_limits 并按结果映射状态与清理缓存', async () => {
  await withoutAnthropicOverrides(async () => {
    const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns-claude-reset-consume-'))
    try {
      writeFileSync(join(homeDirectory, '.credentials.json'), JSON.stringify({
        claudeAiOauth: {
          accessToken: 'claude-secret-token',
          subscriptionType: 'pro',
        },
      }), 'utf8')
      const calls: { url: string; method: string; body: Record<string, unknown> | null; userAgent: string | null }[] = []
      let usageReads = 0
      const service = new ClaudeCodeSubscriptionService({
        homeDirectory,
        readKeychain: async () => null,
        fetch: (async (url: string, init?: RequestInit) => {
          const method = init?.method ?? 'GET'
          const headers = new Headers(init?.headers)
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null
          calls.push({ url, method, body, userAgent: headers.get('user-agent') })
          if (url.startsWith('https://api.anthropic.com/api/oauth/usage')) {
            usageReads += 1
            return Response.json({
              five_hour: { utilization: usageReads === 1 ? 98 : 0 },
              seven_day: { utilization: 19 },
              cedar_ember: usageReads === 1
                ? {
                    eligible: true,
                    next_grant_id: 'full-reset-2612',
                    grants: [{ id: 'full-reset-2612', label: 'One full limit reset', resets_left: 1, ends_at: '2026-12-25T07:59:00+00:00', paused: false }],
                  }
                : { eligible: true, next_grant_id: null, grants: [] },
            })
          }
          if (url === 'https://api.anthropic.com/api/oauth/profile') {
            return Response.json({ organization: { uuid: 'org-from-profile-123' } })
          }
          if (url === 'https://api.anthropic.com/api/organizations/org-from-profile-123/reset_rate_limits') {
            return Response.json({
              result: 'reset',
              reason: null,
              reset: true,
              grant_id: 'full-reset-2612',
              resets_left: 0,
              cleared: ['five_hour', 'seven_day'],
            })
          }
          return new Response('', { status: 404 })
        }) as typeof fetch,
      })

      const result = await service.reset()
      assert.deepEqual(result, { outcome: 'reset' })
      const postCall = calls.find((item) => item.method === 'POST')
      assert.equal(postCall?.url, 'https://api.anthropic.com/api/organizations/org-from-profile-123/reset_rate_limits')
      assert.equal(postCall?.body?.program, 'cedar_ember')
      assert.equal(postCall?.body?.grant_id, 'full-reset-2612')
      assert.match(String(postCall?.body?.request_id), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
      assert.match(postCall?.userAgent ?? '', /^claude-cli\//u)

      // Cache must have been cleared by reset(), so next read hits upstream and reflects updated usage.
      const after = await service.read()
      assert.equal(usageReads, 2)
      assert.equal(after?.primary?.remainingPercent, 100)
      assert.equal(after?.resetCredits, null)
    } finally {
      rmSync(homeDirectory, { recursive: true, force: true })
    }
  })
})

test('Claude Code 重置映射 already_used、not_limited、ineligible 与异常响应', async () => {
  await withoutAnthropicOverrides(async () => {
    const cases: { response: Response; expected?: string; errorPattern?: RegExp }[] = [
      { response: Response.json({ result: 'already_used', reset: false }), expected: 'alreadyRedeemed' },
      { response: Response.json({ result: 'not_limited', reset: false }), expected: 'nothingToReset' },
      { response: Response.json({ result: 'ineligible', reason: 'needs_limit', reset: false }), expected: 'nothingToReset' },
      { response: Response.json({ result: 'ineligible', reason: 'unknown_grant', reset: false }), expected: 'noCredit' },
      { response: Response.json({ result: 'cooldown', reset: false }), errorPattern: /冷却期/u },
      { response: Response.json({ result: 'ineligible', reason: 'blocked_seven_day', reset: false }), errorPattern: /无法重置/u },
      { response: new Response('', { status: 403 }), errorPattern: /鉴权失败/u },
      { response: new Response('', { status: 429 }), errorPattern: /过于频繁/u },
    ]
    for (const item of cases) {
      const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns-claude-reset-case-'))
      try {
        writeFileSync(join(homeDirectory, '.credentials.json'), JSON.stringify({
          claudeAiOauth: { accessToken: 'tok', organizationUuid: 'org-1' },
        }), 'utf8')
        const service = new ClaudeCodeSubscriptionService({
          homeDirectory,
          readKeychain: async () => null,
          fetch: (async (url: string) => {
            if (url.includes('/api/oauth/usage')) {
              return Response.json({
                five_hour: { utilization: 90 },
                cedar_ember: {
                  eligible: true,
                  next_grant_id: 'g-1',
                  grants: [{ id: 'g-1', resets_left: 1, ends_at: '2026-12-25T07:59:00+00:00', paused: false }],
                },
              })
            }
            return item.response
          }) as typeof fetch,
        })
        if (item.expected !== undefined) {
          assert.deepEqual(await service.reset(), { outcome: item.expected })
        } else {
          await assert.rejects(() => service.reset(), item.errorPattern!)
        }
      } finally {
        rmSync(homeDirectory, { recursive: true, force: true })
      }
    }
  })
})

test('Claude Code 订阅缓存与长 429 退避跨重启持久化，切换账号时立刻失效且不落盘凭据', async () => {
  await withoutAnthropicOverrides(async () => {
    const homeDirectory = mkdtempSync(join(tmpdir(), 'codingns-claude-persist-'))
    const cacheFilePath = join(homeDirectory, 'state', 'claude-usage-cache.json')
    try {
      writeFileSync(join(homeDirectory, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'top-secret-claude-token-a', subscriptionType: 'pro' },
      }), 'utf8')
      let nowMs = 1_700_000_000_000
      let fetchCalls = 0
      let return429 = false
      const fakeFetch = (async () => {
        fetchCalls += 1
        if (return429) {
          return new Response('', { status: 429, headers: { 'retry-after': '2557' } })
        }
        return Response.json({
          five_hour: { utilization: 40, resets_at: '2026-12-22T06:40:00+00:00' },
          seven_day: { utilization: 15, resets_at: '2026-12-28T09:00:00+00:00' },
          cedar_ember: {
            eligible: true,
            next_grant_id: 'full-reset-2612',
            grants: [{ id: 'full-reset-2612', label: 'Full reset', resets_left: 1, ends_at: '2026-12-25T07:59:00+00:00', paused: false }],
          },
        })
      }) as typeof fetch

      const firstInstance = new ClaudeCodeSubscriptionService({
        homeDirectory,
        cacheFilePath,
        cacheTtlMs: 60_000,
        now: () => nowMs,
        readKeychain: async () => null,
        fetch: fakeFetch,
      })

      const initial = await firstInstance.read()
      assert.equal(initial?.primary?.remainingPercent, 60)
      assert.equal(initial?.resetCredits?.availableCount, 1)
      assert.equal(fetchCalls, 1)

      // Trigger a long 429 Retry-After (2557s ~ 42.6 min) after TTL expires.
      nowMs += 61_000
      return429 = true
      const during429 = await firstInstance.read()
      assert.equal(during429?.primary?.remainingPercent, 60)
      assert.equal(during429?.resetCredits?.availableCount, 1)
      assert.equal(fetchCalls, 2)

      // Ensure raw OAuth token is never persisted to disk.
      const persistedRaw = await readFile(cacheFilePath, 'utf8')
      assert.doesNotMatch(persistedRaw, /top-secret-claude-token-a/u)

      // Simulate Host restart 10 minutes later (past old 5-minute cap, still inside 2557s Retry-After).
      nowMs += 10 * 60_000
      const restartedInstance = new ClaudeCodeSubscriptionService({
        homeDirectory,
        cacheFilePath,
        cacheTtlMs: 60_000,
        now: () => nowMs,
        readKeychain: async () => null,
        fetch: fakeFetch,
      })
      const restored = await restartedInstance.read({ refresh: true })
      assert.equal(restored?.primary?.remainingPercent, 60)
      assert.equal(restored?.resetCredits?.availableCount, 1)
      assert.equal(fetchCalls, 2)

      // Switching Claude account immediately invalidates persisted cache & backoff.
      writeFileSync(join(homeDirectory, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'top-secret-claude-token-b', subscriptionType: 'max' },
      }), 'utf8')
      return429 = false
      const switched = await restartedInstance.read()
      assert.equal(fetchCalls, 3)
      assert.equal(switched?.planType, 'max')
    } finally {
      rmSync(homeDirectory, { recursive: true, force: true })
    }
  })
})

test('ProviderSubscriptionService 可复用 Host 持有的 ClaudeCodeSubscriptionService 实例并同步超时', () => {
  const shared = new ClaudeCodeSubscriptionService({ timeoutMs: 3_000 })
  shared.setTimeoutMs(7_500)
  const service = new ProviderSubscriptionService({ timeoutMs: 5_000, claudeCodeService: shared })
  assert.equal(service.claudeCode, shared)
  assert.equal((service.claudeCode as unknown as { timeoutMs: number }).timeoutMs, 7_500)
})

test('订阅重置 RPC 已注册到 Host 路由与白名单', async () => {
  const [featureSource, rpcSource] = await Promise.all([
    readFile(new URL('../src/host/cli-adapters/feature.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/host/rpc.ts', import.meta.url), 'utf8'),
  ])
  assert.match(featureSource, /case 'subscription\/reset'/u)
  assert.match(rpcSource, /'cli\/subscription\/reset'/u)
})

interface FakeCodexRequest {
  readonly id?: number
  readonly method: string
  readonly params?: Record<string, unknown>
}

/** 假 app-server：按请求回写 result 或 error，信封与 codex JSONL 协议一致。 */
function createCodexService(handler: (request: FakeCodexRequest) => Record<string, unknown>): CodexSubscriptionService {
  const spawn = ((_command: string, _args: string[]) => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    return {
      stdout,
      stderr,
      stdin: {
        write(data: string): void {
          const request = JSON.parse(data) as FakeCodexRequest
          // 通知（initialized 等）没有 id，不产生响应。
          if (typeof request.id !== 'number') return
          const response = handler(request)
          if (response.error !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: response.error })}\n`)
          else stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: response })}\n`)
        },
      },
      kill() { stdout.end(); stderr.end(); return true },
    }
  }) as never
  return new CodexSubscriptionService({
    homeDirectory: '/definitely/missing',
    binaries: ['fake-codex'],
    spawnSync: (() => ({ status: 0, stdout: 'codex 1.0.0', stderr: '' })) as never,
    spawn,
  })
}

/** 排除真实环境里指向第三方上游的 OPENAI_BASE_URL 干扰 Codex 用例。 */
async function withoutOpenAiBaseUrl(run: () => Promise<void>): Promise<void> {
  const previous = process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_BASE_URL
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = previous
  }
}

/** 排除本机 Anthropic 自定义环境变量干扰 Claude Code 官方订阅用例。 */
async function withoutAnthropicOverrides(run: () => Promise<void>): Promise<void> {
  const saved = {
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
  }
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.ANTHROPIC_AUTH_TOKEN
  try {
    await run()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function grokBillingPayload(usedPercent, resetsAt) {
  const resetField = [0x08, ...varint(resetsAt)]
  const floatField = new Uint8Array(4)
  new DataView(floatField.buffer).setFloat32(0, usedPercent, true)
  const nested = new Uint8Array(5 + 2 + resetField.length)
  nested.set([0x0d, ...floatField], 0)
  nested.set([0x2a, resetField.length, ...resetField], 5)
  const top = new Uint8Array(2 + nested.length)
  top.set([0x0a, nested.length], 0)
  top.set(nested, 2)
  return top
}

function varint(value) {
  const bytes = []
  let rest = value
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80)
    rest = Math.floor(rest / 128)
  }
  bytes.push(rest)
  return bytes
}

test('用量结果只在刷新间隔内复用', () => {
  const now = 1_700_000_000_000
  assert.equal(isSubscriptionUsageFresh(now - 60_000, now, 5), true)
  assert.equal(isSubscriptionUsageFresh(now - 5 * 60_000, now, 5), false)
  assert.equal(isSubscriptionUsageFresh(now - 5 * 60_000 + 1, now, 5), true)
  assert.equal(isSubscriptionUsageFresh(now - 60_000, now, 0), false)
  assert.equal(isSubscriptionUsageFresh(now - 60_000, now, -1), false)
  assert.equal(isSubscriptionUsageFresh(now + 1_000, now, 5), false)
  assert.equal(isSubscriptionUsageFresh(Number.NaN, now, 5), false)
})

test('Codex 多额度桶优先读取 codex 并在指定模型时切换到对应槽位', async () => {
  await withoutOpenAiBaseUrl(async () => {
    const payload = {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        normalModelSlug: null,
        planType: 'pro',
        primary: { usedPercent: 20, windowDurationMins: 300 },
        secondary: { usedPercent: 40, windowDurationMins: 10080 },
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          limitName: null,
          normalModelSlug: null,
          planType: 'pro',
          primary: { usedPercent: 20, windowDurationMins: 300 },
          secondary: { usedPercent: 40, windowDurationMins: 10080 },
        },
        codex_spark: {
          limitId: 'codex_spark',
          limitName: 'GPT-5.3-Codex-Spark',
          normalModelSlug: 'gpt-5.3-codex-spark',
          planType: 'pro',
          primary: { usedPercent: 5, windowDurationMins: 300 },
          secondary: { usedPercent: 10, windowDurationMins: 10080 },
        },
      },
    }
    const service = createCodexService(request => request.method === 'account/rateLimits/read' ? payload : {})
    const defaultUsage = await service.read('gpt-6.2-sol')
    assert.equal(defaultUsage?.activeGroupId, 'codex')
    assert.equal(defaultUsage?.primary?.remainingPercent, 80)
    assert.equal(defaultUsage?.groups?.length, 2)

    const sparkUsage = await service.read('gpt-5.3-codex-spark')
    assert.equal(sparkUsage?.activeGroupId, 'codex-spark')
    assert.equal(sparkUsage?.primary?.remainingPercent, 95)
    assert.equal(sparkUsage?.secondary?.remainingPercent, 90)
    assert.equal(sparkUsage?.groups?.find(group => group.id === 'codex-spark')?.displayName, 'GPT-5.3-Codex-Spark')
  })
})
