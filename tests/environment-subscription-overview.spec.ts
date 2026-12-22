import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ClaudeCodeSubscriptionService, CodexSubscriptionService, GrokSubscriptionService } from '../src/host/cli-adapters/provider-subscription.js'
import { SubscriptionOverviewService } from '../src/host/cli-adapters/subscription-overview.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import type { CodingNsCliAdapterDescriptor } from '../src/shared/contracts/cli-adapter.js'
import {
  hasDisplayableSubscriptionUsage,
  type CliSubscriptionOverviewEntry,
  type CliSubscriptionUsage,
} from '../src/shared/contracts/subscription.js'
import { createVirtualSessionId, createVirtualWorkspaceId } from '../src/shared/contracts/peer-host.js'
import {
  AdapterHoverTip,
  areOverviewEntriesEquivalent,
  classifyQuotaSeverity,
  computeAdapterTipPlacement,
  computeOverviewPopoverPosition,
  ENVIRONMENT_SUBSCRIPTION_CACHE_KEY,
  EnvironmentSubscriptionPopover,
  environmentSubscriptionCacheKey,
  formatCompactResetCountdown,
  formatOverviewPlanBadge,
  mergeFullOverviewSnapshot,
  mergeOverviewAdapterResult,
  presentAdapterOverview,
  pruneOverviewEntries,
  readCachedOverviewSnapshot,
  resolveEnvironmentSubscriptionHostId,
  writeCachedOverviewSnapshot,
  type OverviewStorageLike,
} from '../src/client/environment-subscription-strip.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'

function adapterDescriptor(
  id: string,
  name: string,
  overrides: Partial<CodingNsCliAdapterDescriptor> = {},
): CodingNsCliAdapterDescriptor {
  return {
    id,
    name,
    installed: true,
    enabled: true,
    version: '1.0.0',
    command: id,
    ...overrides,
  }
}

function emptyUsage(overrides: Partial<CliSubscriptionUsage> = {}): CliSubscriptionUsage {
  return {
    authenticated: true,
    planType: null,
    primary: null,
    secondary: null,
    monthly: null,
    rateLimitReachedType: null,
    resetCredits: null,
    capturedAt: '2026-12-13T00:00:00.000Z',
    ...overrides,
  }
}

test('cli/subscription/overview resolves through CodingNsRpcTable', async () => {
  const table = new CodingNsRpcTable()
  table.register('cli', async (action, payload) => {
    assert.equal(action, 'subscription/overview')
    assert.deepEqual(payload, { refresh: true })
    return { entries: [], capturedAt: '2026-12-13T00:00:00.000Z' }
  })
  const target = table.resolve('cli/subscription/overview')
  assert.ok(target !== null)
  assert.equal(target.action, 'subscription/overview')
  const result = await target.handler(target.action, { refresh: true })
  assert.deepEqual(result, { entries: [], capturedAt: '2026-12-13T00:00:00.000Z' })
})

test('hasDisplayableSubscriptionUsage requires real windows, groups, or balance data', () => {
  assert.equal(hasDisplayableSubscriptionUsage(null), false)
  assert.equal(hasDisplayableSubscriptionUsage(emptyUsage()), false)
  assert.equal(hasDisplayableSubscriptionUsage(emptyUsage({ groups: [] })), false)
  assert.equal(hasDisplayableSubscriptionUsage(emptyUsage({
    primary: { usedPercent: 20, remainingPercent: 80, windowDurationMins: 300, resetsAt: null },
  })), true)
  assert.equal(hasDisplayableSubscriptionUsage(emptyUsage({
    deepseek: {
      isAvailable: true,
      balances: [{ currency: 'CNY', totalBalance: 12.5, grantedBalance: 0, toppedUpBalance: 12.5 }],
    },
  })), true)
})

test('SubscriptionOverviewService queries enabled installed adapters and dsh in parallel with fault isolation', async () => {
  let currentNow = 1_700_000_000_000
  const calls: string[] = []
  const service = new SubscriptionOverviewService({
    now: () => currentNow,
    cacheTtlMs: 15_000,
    readCatalog: async () => [
      adapterDescriptor('grok', 'Grok'),
      adapterDescriptor('claude-code', 'Claude Code'),
      adapterDescriptor('codex', 'Codex', { enabled: false }),
      adapterDescriptor('kimi', 'Kimi', { installed: false }),
      adapterDescriptor('antigravity', 'Antigravity'),
    ],
    readSubscription: async (adapterId) => {
      calls.push(adapterId)
      if (adapterId === 'grok') throw new Error('network timeout')
      if (adapterId === 'claude-code') {
        return emptyUsage({
          planType: 'pro',
          primary: { usedPercent: 86, remainingPercent: 14, windowDurationMins: 300, resetsAt: 1_700_003_480 },
          secondary: { usedPercent: 52, remainingPercent: 48, windowDurationMins: 10_080, resetsAt: 1_700_144_000 },
        })
      }
      if (adapterId === 'antigravity') {
        return emptyUsage({
          groups: [
            {
              id: 'gemini',
              displayName: 'Gemini',
              windows: [
                { kind: 'five-hour', label: '5h', window: { usedPercent: 16, remainingPercent: 84, windowDurationMins: 300, resetsAt: 1_700_000_030 } },
                { kind: 'weekly', label: 'Weekly', window: { usedPercent: 43, remainingPercent: 57, windowDurationMins: 10_080, resetsAt: 1_700_421_200 } },
              ],
            },
          ],
        })
      }
      if (adapterId === 'dsh') {
        return emptyUsage({
          deepseek: {
            isAvailable: true,
            balances: [{ currency: 'CNY', totalBalance: 36.8, grantedBalance: 0, toppedUpBalance: 36.8 }],
          },
        })
      }
      return null
    },
  })

  const first = await service.read()
  // Disabled codex and uninstalled kimi must not be queried; stable canonical order is preserved.
  assert.deepEqual(calls, ['claude-code', 'antigravity', 'grok', 'dsh'])
  assert.deepEqual(first.entries.map((entry) => entry.adapterId), ['claude-code', 'antigravity', 'dsh'])

  // Cached within TTL: healthy adapters hit per-adapter cache, while errored grok is not cached.
  currentNow += 5_000
  const cached = await service.read()
  assert.deepEqual(cached.entries.map((entry) => entry.adapterId), ['claude-code', 'antigravity', 'dsh'])
  assert.deepEqual(calls, ['claude-code', 'antigravity', 'grok', 'dsh', 'grok'])

  // Explicit refresh bypasses cache for every adapter.
  await service.read({ refresh: true })
  assert.equal(calls.length, 9)

  // Invalidate forces next read to re-fetch all adapters.
  service.invalidate()
  await service.read()
  assert.equal(calls.length, 13)
})

test('SubscriptionOverviewService supports progressive listCandidates and per-adapter readAdapter', async () => {
  let grokShouldFail = true
  const service = new SubscriptionOverviewService({
    cacheTtlMs: 15_000,
    readCatalog: async () => [
      adapterDescriptor('grok', 'Grok'),
      adapterDescriptor('claude-code', 'Claude Code'),
    ],
    readSubscription: async (adapterId) => {
      if (adapterId === 'grok') {
        if (grokShouldFail) throw new Error('temporary 503')
        return emptyUsage({
          planType: 'Free',
          secondary: { usedPercent: 1, remainingPercent: 99, windowDurationMins: 10_080, resetsAt: null },
        })
      }
      if (adapterId === 'claude-code') {
        return emptyUsage({
          planType: 'pro',
          primary: { usedPercent: 50, remainingPercent: 50, windowDurationMins: 300, resetsAt: null },
        })
      }
      return null
    },
  })

  const { candidates } = await service.listCandidates()
  assert.deepEqual(candidates.map((c) => c.id), ['claude-code', 'grok', 'dsh'])

  const claudeResult = await service.readAdapter('claude-code', { adapterName: 'Claude Code' })
  assert.equal(claudeResult.status, 'ok')
  assert.equal(claudeResult.entry?.adapterId, 'claude-code')

  const dshResult = await service.readAdapter('dsh', { adapterName: 'DeepSeek Harness' })
  assert.equal(dshResult.status, 'empty')
  assert.equal(dshResult.entry, null)

  const grokErr = await service.readAdapter('grok', { adapterName: 'Grok' })
  assert.equal(grokErr.status, 'error')

  // Errors are never cached, so the next read recovers immediately.
  grokShouldFail = false
  const grokOk = await service.readAdapter('grok', { adapterName: 'Grok' })
  assert.equal(grokOk.status, 'ok')
  assert.equal(grokOk.entry?.usage.planType, 'Free')
})

test('localStorage cache reads, writes, validates, and clears overview snapshots safely', () => {
  const store = new Map<string, string>()
  const storage: OverviewStorageLike = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value) },
    removeItem: (key) => { store.delete(key) },
  }

  assert.equal(readCachedOverviewSnapshot(storage), null)

  const snapshot = {
    capturedAt: '2026-12-13T00:00:00.000Z',
    entries: [
      {
        adapterId: 'claude-code',
        adapterName: 'Claude Code',
        usage: emptyUsage({
          planType: 'pro',
          primary: { usedPercent: 20, remainingPercent: 80, windowDurationMins: 300, resetsAt: null },
        }),
      },
    ],
  }
  writeCachedOverviewSnapshot(snapshot, storage)
  assert.ok(store.has(ENVIRONMENT_SUBSCRIPTION_CACHE_KEY))

  const restored = readCachedOverviewSnapshot(storage)
  assert.ok(restored !== null)
  assert.equal(restored.entries.length, 1)
  assert.equal(restored.entries[0]!.adapterId, 'claude-code')

  // Corrupted JSON is ignored safely.
  store.set(ENVIRONMENT_SUBSCRIPTION_CACHE_KEY, '{bad json')
  assert.equal(readCachedOverviewSnapshot(storage), null)

  // Empty snapshot removes key.
  writeCachedOverviewSnapshot({ entries: [], capturedAt: '2026-12-13T00:00:00.000Z' }, storage)
  assert.equal(store.has(ENVIRONMENT_SUBSCRIPTION_CACHE_KEY), false)
})

test('peer session overview caches are isolated from the local Host snapshot', () => {
  assert.equal(environmentSubscriptionCacheKey(), ENVIRONMENT_SUBSCRIPTION_CACHE_KEY)
  assert.notEqual(environmentSubscriptionCacheKey('local-session'), ENVIRONMENT_SUBSCRIPTION_CACHE_KEY)
  assert.notEqual(environmentSubscriptionCacheKey(createVirtualSessionId('peer-host-a', 'session-1')), ENVIRONMENT_SUBSCRIPTION_CACHE_KEY)
})

test('incremental overview merge preserves object identity on no-op, keeps cache on error, and updates only changed rows', () => {
  const claudeEntry: CliSubscriptionOverviewEntry = {
    adapterId: 'claude-code',
    adapterName: 'Claude Code',
    usage: emptyUsage({
      planType: 'pro',
      primary: { usedPercent: 86, remainingPercent: 14, windowDurationMins: 300, resetsAt: 1_700_003_480 },
      capturedAt: '2026-12-13T00:00:00.000Z',
    }),
  }
  const grokEntry: CliSubscriptionOverviewEntry = {
    adapterId: 'grok',
    adapterName: 'Grok',
    usage: emptyUsage({
      planType: 'Free',
      secondary: { usedPercent: 1, remainingPercent: 99, windowDurationMins: 10_080, resetsAt: null },
      capturedAt: '2026-12-13T00:00:00.000Z',
    }),
  }
  const initial = { entries: [claudeEntry, grokEntry], capturedAt: '2026-12-13T00:00:00.000Z' }
  const candidateIds = ['claude-code', 'grok', 'dsh']

  // Same usage with newer capturedAt must be considered equivalent (no flicker / no re-render).
  const sameClaude: CliSubscriptionOverviewEntry = {
    ...claudeEntry,
    usage: { ...claudeEntry.usage, capturedAt: '2026-12-13T00:05:00.000Z' },
  }
  assert.equal(areOverviewEntriesEquivalent(claudeEntry, sameClaude), true)
  const afterNoop = mergeOverviewAdapterResult(initial, {
    adapterId: 'claude-code',
    status: 'ok',
    entry: sameClaude,
    capturedAt: '2026-12-13T00:05:00.000Z',
  }, candidateIds)
  assert.equal(afterNoop, initial)

  // Transient error must keep cached entries intact.
  const afterError = mergeOverviewAdapterResult(initial, {
    adapterId: 'grok',
    status: 'error',
    entry: null,
    capturedAt: '2026-12-13T00:05:00.000Z',
  }, candidateIds)
  assert.equal(afterError, initial)

  // Updating one adapter preserves exact object reference of untouched adapters.
  const updatedGrok: CliSubscriptionOverviewEntry = {
    ...grokEntry,
    usage: emptyUsage({
      planType: 'Free',
      secondary: { usedPercent: 5, remainingPercent: 95, windowDurationMins: 10_080, resetsAt: null },
    }),
  }
  const afterUpdate = mergeOverviewAdapterResult(initial, {
    adapterId: 'grok',
    status: 'ok',
    entry: updatedGrok,
    capturedAt: '2026-12-13T00:06:00.000Z',
  }, candidateIds)
  assert.ok(afterUpdate !== null && afterUpdate !== initial)
  assert.equal(afterUpdate.entries[0], claudeEntry)
  assert.equal(afterUpdate.entries[1], updatedGrok)

  // Empty status preserves cached entry for an enabled candidate (protects against transient 429/timeout returning null);
  // disabled/uninstalled adapters are removed by pruneOverviewEntries.
  const afterEmpty = mergeOverviewAdapterResult(afterUpdate, {
    adapterId: 'grok',
    status: 'empty',
    entry: null,
    capturedAt: '2026-12-13T00:07:00.000Z',
  }, candidateIds)
  assert.equal(afterEmpty, afterUpdate)

  // Prune removes disabled adapters and returns same reference when unchanged.
  assert.equal(pruneOverviewEntries(afterUpdate, candidateIds), afterUpdate)
  const pruned = pruneOverviewEntries(afterUpdate, ['claude-code'])
  assert.deepEqual(pruned?.entries.map((e) => e.adapterId), ['claude-code'])

  // Full snapshot fallback also preserves unchanged references.
  const mergedFull = mergeFullOverviewSnapshot(initial, {
    capturedAt: '2026-12-13T00:08:00.000Z',
    entries: [sameClaude, grokEntry],
  })
  assert.equal(mergedFull, initial)
})

test('presentAdapterOverview projects flat windows, multi-group windows, and balances accurately', () => {
  const tZh = resolveCodingNsTranslator(undefined)
  const claudeEntry: CliSubscriptionOverviewEntry = {
    adapterId: 'claude-code',
    adapterName: 'Claude Code',
    usage: emptyUsage({
      planType: 'pro',
      accountName: 'alice@example.com',
      primary: { usedPercent: 86, remainingPercent: 14, windowDurationMins: 300, resetsAt: 1_700_003_480 },
      secondary: { usedPercent: 52, remainingPercent: 48, windowDurationMins: 10_080, resetsAt: 1_700_144_000 },
    }),
  }
  const claude = presentAdapterOverview(claudeEntry, tZh)
  assert.ok(claude !== null)
  assert.equal(claude.planLabel, 'Pro')
  assert.equal(claude.accountName, 'alice@example.com')
  assert.deepEqual(claude.ringPercents, [14, 48])
  assert.equal(claude.windows.length, 2)
  assert.equal(claude.windows[0]!.label, '5 小时额度')
  assert.equal(claude.windows[1]!.label, '7 天额度')
  assert.equal(classifyQuotaSeverity(claude.windows[0]!.remainingPercent), 'warning')
  assert.equal(classifyQuotaSeverity(claude.windows[1]!.remainingPercent), 'healthy')
  assert.equal(classifyQuotaSeverity(8), 'critical')

  const agyEntry: CliSubscriptionOverviewEntry = {
    adapterId: 'antigravity',
    adapterName: 'Antigravity',
    usage: emptyUsage({
      groups: [
        {
          id: 'gemini',
          displayName: 'Gemini',
          windows: [
            { kind: 'weekly', label: 'Weekly', window: { usedPercent: 43, remainingPercent: 57, windowDurationMins: 10_080, resetsAt: 1_700_421_200 } },
            { kind: 'five-hour', label: '5h', window: { usedPercent: 16, remainingPercent: 84, windowDurationMins: 300, resetsAt: 1_700_000_020 } },
          ],
        },
        {
          id: 'third-party',
          displayName: 'Third Party',
          windows: [
            { kind: 'five-hour', label: '5h', window: { usedPercent: 0, remainingPercent: 100, windowDurationMins: 300, resetsAt: null } },
          ],
        },
      ],
    }),
  }
  const agy = presentAdapterOverview(agyEntry, tZh)
  assert.ok(agy !== null)
  assert.deepEqual(agy.windows.map((w) => w.label), [
    'Gemini 模型 · 5 小时',
    'Gemini 模型 · 周额度',
    'Claude 与 GPT 模型 · 5 小时',
  ])
  assert.deepEqual(agy.ringPercents, [84, 57])

  const dshEntry: CliSubscriptionOverviewEntry = {
    adapterId: 'dsh',
    adapterName: 'DeepSeek Harness',
    usage: emptyUsage({
      deepseek: {
        isAvailable: true,
        balances: [{ currency: 'CNY', totalBalance: 18.5, grantedBalance: 0, toppedUpBalance: 18.5 }],
      },
    }),
  }
  const dsh = presentAdapterOverview(dshEntry, tZh)
  assert.ok(dsh !== null)
  assert.deepEqual(dsh.ringPercents, [])
  assert.equal(dsh.windows.length, 0)
  assert.deepEqual(dsh.balances, [{ key: 'deepseek-CNY', label: 'CNY', value: '¥18.50' }])

  const claudeWithReset = presentAdapterOverview({
    adapterId: 'claude-code',
    adapterName: 'Claude Code',
    usage: emptyUsage({
      planType: 'pro',
      primary: { usedPercent: 98, remainingPercent: 2, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 19, remainingPercent: 81, windowDurationMins: 10080, resetsAt: null },
      resetCredits: {
        availableCount: 1,
        credits: [{ id: 'full-reset-2612', expiresAt: 1_798_185_540, title: 'One full limit reset (December 2026)', description: null }],
      },
    }),
  }, tZh)
  assert.ok(claudeWithReset !== null)
  assert.deepEqual(claudeWithReset.balances, [{ key: 'reset-credits', label: '重置次数', value: '1 次' }])
})

test('presentAdapterOverview keeps 5-hour outer and weekly inner rings across multi-group and 3-window adapters', () => {
  const tZh = resolveCodingNsTranslator(undefined)

  // Antigravity: Gemini weekly (19%) is much lower than 5-hour (99%), while third-party is 100%/100%.
  // Outer ring must still represent 5-hour (99%) and inner ring weekly (19%).
  const agyWeeklyLower = presentAdapterOverview({
    adapterId: 'antigravity',
    adapterName: 'Antigravity',
    usage: emptyUsage({
      planType: 'Google AI Ultra',
      groups: [
        {
          id: 'gemini',
          displayName: 'Gemini Models',
          windows: [
            { kind: 'five-hour', label: '5h', window: { usedPercent: 1, remainingPercent: 99, windowDurationMins: null, resetsAt: null } },
            { kind: 'weekly', label: 'Weekly', window: { usedPercent: 81, remainingPercent: 19, windowDurationMins: null, resetsAt: null } },
          ],
        },
        {
          id: 'third-party',
          displayName: 'Claude and GPT models',
          windows: [
            { kind: 'five-hour', label: '5h', window: { usedPercent: 0, remainingPercent: 100, windowDurationMins: null, resetsAt: null } },
            { kind: 'weekly', label: 'Weekly', window: { usedPercent: 0, remainingPercent: 100, windowDurationMins: null, resetsAt: null } },
          ],
        },
      ],
    }),
  }, tZh)
  assert.ok(agyWeeklyLower !== null)
  assert.deepEqual(agyWeeklyLower.ringPercents, [99, 19])

  // Antigravity: most constrained 5-hour (25%, third-party) on outer ring,
  // most constrained weekly (19%, gemini) on inner ring.
  const agyCrossGroup = presentAdapterOverview({
    adapterId: 'antigravity',
    adapterName: 'Antigravity',
    usage: emptyUsage({
      groups: [
        {
          id: 'gemini',
          displayName: 'Gemini Models',
          windows: [
            { kind: 'five-hour', label: '5h', window: { usedPercent: 1, remainingPercent: 99, windowDurationMins: null, resetsAt: null } },
            { kind: 'weekly', label: 'Weekly', window: { usedPercent: 81, remainingPercent: 19, windowDurationMins: null, resetsAt: null } },
          ],
        },
        {
          id: 'third-party',
          displayName: 'Claude and GPT models',
          windows: [
            { kind: 'five-hour', label: '5h', window: { usedPercent: 75, remainingPercent: 25, windowDurationMins: null, resetsAt: null } },
            { kind: 'weekly', label: 'Weekly', window: { usedPercent: 0, remainingPercent: 100, windowDurationMins: null, resetsAt: null } },
          ],
        },
      ],
    }),
  }, tZh)
  assert.ok(agyCrossGroup !== null)
  assert.deepEqual(agyCrossGroup.ringPercents, [25, 19])

  // Claude with model-scoped weekly limit: 5-hour stays outer (85%), constrained weekly stays inner (20%).
  const claudeGrouped = presentAdapterOverview({
    adapterId: 'claude-code',
    adapterName: 'Claude Code',
    usage: emptyUsage({
      groups: [
        {
          id: 'all-models',
          displayName: 'All models',
          windows: [
            { kind: 'five-hour', label: null, window: { usedPercent: 15, remainingPercent: 85, windowDurationMins: 300, resetsAt: null } },
            { kind: 'weekly', label: null, window: { usedPercent: 30, remainingPercent: 70, windowDurationMins: 10_080, resetsAt: null } },
          ],
        },
        {
          id: 'model-opus',
          displayName: 'Opus',
          windows: [
            { kind: 'weekly', label: null, window: { usedPercent: 80, remainingPercent: 20, windowDurationMins: 10_080, resetsAt: null } },
          ],
        },
      ],
    }),
  }, tZh)
  assert.ok(claudeGrouped !== null)
  assert.deepEqual(claudeGrouped.ringPercents, [85, 20])

  // Flat 3-window adapter (5h + 7d + monthly): 5-hour outer (95%), 7-day inner (60%), never displaced by lower monthly (10%).
  const threeFlat = presentAdapterOverview({
    adapterId: 'kimi',
    adapterName: 'Kimi',
    usage: emptyUsage({
      primary: { usedPercent: 5, remainingPercent: 95, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 40, remainingPercent: 60, windowDurationMins: 10_080, resetsAt: null },
      monthly: { usedPercent: 90, remainingPercent: 10, windowDurationMins: null, resetsAt: null },
    }),
  }, tZh)
  assert.ok(threeFlat !== null)
  assert.deepEqual(threeFlat.ringPercents, [95, 60])
})

test('formatCompactResetCountdown renders compact durations and soon fallback', () => {
  const tZh = resolveCodingNsTranslator(undefined)
  const nowMs = 1_700_000_000_000
  assert.equal(formatCompactResetCountdown(null, tZh, nowMs), null)
  assert.equal(formatCompactResetCountdown(Math.floor((nowMs + 30_000) / 1000), tZh, nowMs), '即将重置')
  assert.equal(formatCompactResetCountdown(Math.floor((nowMs + 58 * 60_000) / 1000), tZh, nowMs), '58m')
  assert.equal(formatCompactResetCountdown(Math.floor((nowMs + (40 * 60) * 60_000) / 1000), tZh, nowMs), '1d16h')
  // Year-9999 sentinel timestamps (e.g., Qoder CN no-expiry) must be hidden instead of showing millions of days.
  assert.equal(formatCompactResetCountdown(253_402_271_999, tZh, nowMs), null)
})

test('computeOverviewPopoverPosition opens left of right-docked Environment card and clamps on narrow viewports', () => {
  const rightDocked = computeOverviewPopoverPosition(
    { left: 960, right: 1240, top: 200, bottom: 236 },
    1280,
    800,
    312,
    520,
  )
  assert.equal(rightDocked.left, 960 - 312 - 10)
  assert.equal(rightDocked.width, 312)

  const narrow = computeOverviewPopoverPosition(
    { left: 20, right: 340, top: 180, bottom: 216 },
    360,
    700,
    312,
    520,
  )
  assert.ok(narrow.left >= 10)
  assert.ok(narrow.left + narrow.width <= 350)
  assert.ok(narrow.top >= 216)
})

test('EnvironmentSubscriptionPopover renders multi-adapter quotas and progress bars', () => {
  const tZh = resolveCodingNsTranslator(undefined)
  const nowMs = 1_700_000_000_000
  const claude = presentAdapterOverview({
    adapterId: 'claude-code',
    adapterName: 'Claude Code',
    usage: emptyUsage({
      planType: 'pro',
      accountName: 'alice@example.com',
      primary: { usedPercent: 86, remainingPercent: 14, windowDurationMins: 300, resetsAt: Math.floor((nowMs + 58 * 60_000) / 1000) },
      secondary: { usedPercent: 52, remainingPercent: 48, windowDurationMins: 10_080, resetsAt: Math.floor((nowMs + 40 * 3_600_000) / 1000) },
    }),
  }, tZh)!
  const grok = presentAdapterOverview({
    adapterId: 'grok',
    adapterName: 'Grok',
    usage: emptyUsage({
      planType: 'Free',
      accountName: 'grok-user',
      secondary: { usedPercent: 1, remainingPercent: 99, windowDurationMins: 10_080, resetsAt: Math.floor((nowMs + 87 * 3_600_000) / 1000) },
    }),
  }, tZh)!
  const qoder = presentAdapterOverview({
    adapterId: 'qoder-cn',
    adapterName: 'Qoder CN',
    usage: emptyUsage({
      planType: 'personal_standard',
      primary: { usedPercent: 0, remainingPercent: 100, windowDurationMins: null, resetsAt: 253_402_271_999, remainingCredits: 1000, totalCredits: 1000 },
    }),
  }, tZh)!
  const codebuddy = presentAdapterOverview({
    adapterId: 'codebuddy',
    adapterName: 'CodeBuddy',
    usage: emptyUsage({
      planType: 'Free',
      accountName: 'BuddyUser',
      providerBalance: {
        providerId: 'codebuddy',
        planName: 'Free',
        remaining: 336.24,
        used: 33.76,
        total: 370,
        unit: 'credits',
        details: [],
      },
    }),
  }, tZh)!

  const html = renderToStaticMarkup(createElement(EnvironmentSubscriptionPopover, {
    items: [claude, grok, qoder, codebuddy],
    refreshing: false,
    nowMs,
    t: tZh,
    placement: { left: 100, top: 100, width: 312, maxHeight: 520 },
    onRefresh: () => undefined,
  }))

  assert.match(html, /账号额度/)
  assert.match(html, /剩余/)
  assert.match(html, /Claude Code/)
  assert.match(html, /data-quota-plan="Pro"/)
  assert.match(html, /data-quota-account="alice@example\.com"/)
  assert.match(html, /5 小时额度/)
  assert.match(html, /58m/)
  assert.match(html, /14%/)
  assert.match(html, /1d16h/)
  assert.match(html, /48%/)
  assert.match(html, /Grok/)
  assert.match(html, /data-quota-plan="Free"/)
  assert.match(html, /data-quota-account="grok-user"/)
  assert.match(html, /3d15h/)
  assert.match(html, /99%/)
  assert.match(html, /Personal Standard/)
  assert.match(html, /1000 \/ 1000/)
  assert.match(html, /data-quota-account="BuddyUser"/)
  assert.match(html, /官方余量/)
  assert.match(html, /role="progressbar"/)
})

test('AdapterHoverTip shows only the hovered subscription', () => {
  const tZh = resolveCodingNsTranslator(undefined)
  const nowMs = 1_700_000_000_000
  const claude = presentAdapterOverview({
    adapterId: 'claude-code',
    adapterName: 'Claude Code',
    usage: emptyUsage({
      planType: 'pro',
      accountName: 'alice@example.com',
      primary: { usedPercent: 86, remainingPercent: 14, windowDurationMins: 300, resetsAt: Math.floor((nowMs + 58 * 60_000) / 1000) },
    }),
  }, tZh)!

  const html = renderToStaticMarkup(createElement(AdapterHoverTip, {
    item: claude,
    placement: { left: 20, width: 264, top: 60 },
    nowMs,
    t: tZh,
  }))

  assert.match(html, /role="tooltip"/)
  assert.match(html, /data-quota-tip="claude-code"/)
  assert.match(html, /data-quota-account="alice@example\.com"/)
  assert.match(html, /14%/)
  assert.match(html, /pointer-events:none/)
  assert.doesNotMatch(html, /账号额度/)
  assert.doesNotMatch(html, /codingns-env-quota-refresh/)
})

test('computeAdapterTipPlacement centers under the badge and flips above near the bottom', () => {
  const badge = { left: 300, right: 328, top: 200, bottom: 228 }
  const below = computeAdapterTipPlacement(badge, 1280, 800)
  assert.equal(below.top, 236)
  assert.equal(below.bottom, undefined)
  assert.equal(below.left, 300 + 14 - 132)

  const nearLeftEdge = computeAdapterTipPlacement({ left: 4, right: 32, top: 200, bottom: 228 }, 1280, 800)
  assert.equal(nearLeftEdge.left, 10)

  const nearBottom = computeAdapterTipPlacement({ left: 100, right: 128, top: 700, bottom: 728 }, 1280, 800)
  assert.equal(nearBottom.top, undefined)
  assert.equal(nearBottom.bottom, 800 - 700 + 8)
})

test('formatOverviewPlanBadge normalizes plan tiers cleanly', () => {
  assert.equal(formatOverviewPlanBadge('pro'), 'Pro')
  assert.equal(formatOverviewPlanBadge('prolite'), 'Pro 5x')
  assert.equal(formatOverviewPlanBadge('max_5x'), 'Max 5x')
  assert.equal(formatOverviewPlanBadge('max_20x'), 'Max 20x')
  assert.equal(formatOverviewPlanBadge('personal_standard'), 'Personal Standard')
  assert.equal(formatOverviewPlanBadge('team'), 'Team')
  assert.equal(formatOverviewPlanBadge('Google AI Pro'), 'Google AI Pro')
  assert.equal(formatOverviewPlanBadge('钱包余额'), '钱包余额')
  assert.equal(formatOverviewPlanBadge('unknown'), null)
  assert.equal(formatOverviewPlanBadge(''), null)
})

test('CodexSubscriptionService ignores base_url inside unused [model_providers.*] sections when no top-level model_provider is set', async () => {
  const prevBaseUrl = process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_BASE_URL
  const tempHome = mkdtempSync(join(tmpdir(), 'codingns-codex-toml-'))
  const createFakeCodex = (homeDirectory: string): CodexSubscriptionService => new CodexSubscriptionService({
    homeDirectory,
    binaries: ['codex'],
    spawnSync: (() => ({ status: 0, stdout: 'codex 0.160.0\n', stderr: '' })) as unknown as typeof import('node:child_process').spawnSync,
    spawn: (() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      return {
        stdout,
        stderr,
        stdin: {
          write(data: string): void {
            const request = JSON.parse(data) as { id?: number; method?: string }
            if (typeof request.id !== 'number') return
            const result = request.method === 'account/rateLimits/read'
              ? {
                  rateLimits: {
                    planType: 'team',
                    primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_797_111_091 },
                    secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 1_797_671_334 },
                  },
                }
              : request.method === 'account/read'
                ? { account: { email: 'team@example.com', planType: 'team' } }
                : {}
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
          },
        },
        kill() { stdout.end(); stderr.end(); return true },
      }
    }) as unknown as typeof import('node:child_process').spawn,
  })

  try {
    // No top-level model_provider: unused custom/magpie sections must NOT block official Codex quota.
    writeFileSync(join(tempHome, 'config.toml'), [
      'model = "gpt-6.3-astra"',
      '',
      '[model_providers.custom]',
      'base_url = "http://127.0.0.1:3425/v1"',
      'requires_openai_auth = true',
      '',
      '[model_providers.magpie]',
      'base_url = "http://127.0.0.1:3425/v1"',
    ].join('\n'))
    const officialUsage = await createFakeCodex(tempHome).read()
    assert.ok(officialUsage !== null)
    assert.equal(officialUsage.planType, 'team')
    assert.equal(officialUsage.accountName, 'team@example.com')
    assert.equal(officialUsage.primary?.remainingPercent, 90)
    assert.equal(officialUsage.secondary?.remainingPercent, 80)

    // Explicit top-level model_provider pointing to custom third-party section must still block official quota.
    writeFileSync(join(tempHome, 'config.toml'), [
      'model_provider = "custom"',
      'model = "gpt-6.3-astra"',
      '',
      '[model_providers.custom]',
      'base_url = "http://127.0.0.1:3425/v1"',
    ].join('\n'))
    const thirdPartyBlocked = await createFakeCodex(tempHome).read()
    assert.equal(thirdPartyBlocked, null)
  } finally {
    if (prevBaseUrl === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = prevBaseUrl
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('ClaudeCodeSubscriptionService reads accountName from local .claude.json and survives 429 rate limits via cache', async () => {
  const prevBaseUrl = process.env.ANTHROPIC_BASE_URL
  const prevApiKey = process.env.ANTHROPIC_API_KEY
  const prevAuthToken = process.env.ANTHROPIC_AUTH_TOKEN
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.ANTHROPIC_AUTH_TOKEN
  const tempHome = mkdtempSync(join(tmpdir(), 'codingns-claude-account-'))
  try {
    writeFileSync(join(tempHome, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'test-token', subscriptionType: 'pro' },
    }))
    writeFileSync(join(tempHome, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'claude-user@example.com', displayName: 'Claude User' },
    }))
    let nowMs = 1_700_000_000_000
    let fetchCount = 0
    let nextStatus = 200
    const service = new ClaudeCodeSubscriptionService({
      homeDirectory: tempHome,
      cacheTtlMs: 60_000,
      now: () => nowMs,
      readKeychain: async () => null,
      fetch: async () => {
        fetchCount += 1
        if (nextStatus === 429) return new Response('', { status: 429, headers: { 'retry-after': '45' } })
        if (nextStatus === 401) return new Response('', { status: 401 })
        return Response.json({
          five_hour: { utilization: 35, resets_at: '2026-12-13T05:00:00Z' },
          seven_day: { utilization: 50, resets_at: '2026-12-18T00:00:00Z' },
        })
      },
    })
    const first = await service.read()
    assert.ok(first !== null)
    assert.equal(first.planType, 'pro')
    assert.equal(first.accountName, 'claude-user@example.com')
    assert.equal(fetchCount, 1)

    // Within 60s cache window: returns cached snapshot without hitting Anthropic again.
    nowMs += 10_000
    const cached = await service.read()
    assert.equal(cached, first)
    assert.equal(fetchCount, 1)

    // After TTL expires, HTTP 429 preserves last known-good snapshot and sets Retry-After backoff.
    nowMs += 60_000
    nextStatus = 429
    const on429 = await service.read()
    assert.equal(on429, first)
    assert.equal(fetchCount, 2)

    // During 45s backoff window: does not poke Anthropic again.
    nowMs += 20_000
    const duringBackoff = await service.read()
    assert.equal(duringBackoff, first)
    assert.equal(fetchCount, 2)

    // After backoff expires, 401 clears cache and returns null.
    nowMs += 30_000
    nextStatus = 401
    const on401 = await service.read()
    assert.equal(on401, null)
    assert.equal(fetchCount, 3)
  } finally {
    if (prevBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = prevBaseUrl
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevApiKey
    if (prevAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
    else process.env.ANTHROPIC_AUTH_TOKEN = prevAuthToken
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('ClaudeCodeSubscriptionService invalidates cache and 429 backoff immediately on account switch and honors refresh', async () => {
  const prevBaseUrl = process.env.ANTHROPIC_BASE_URL
  const prevApiKey = process.env.ANTHROPIC_API_KEY
  const prevAuthToken = process.env.ANTHROPIC_AUTH_TOKEN
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.ANTHROPIC_AUTH_TOKEN
  const tempHome = mkdtempSync(join(tmpdir(), 'codingns-claude-switch-'))
  try {
    writeFileSync(join(tempHome, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'token-account-a', subscriptionType: 'pro' },
    }))
    writeFileSync(join(tempHome, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'account-a@example.com' },
    }))
    let nowMs = 1_700_000_000_000
    let fetchCount = 0
    let return429 = false
    const seenTokens: string[] = []
    const service = new ClaudeCodeSubscriptionService({
      homeDirectory: tempHome,
      cacheTtlMs: 60_000,
      now: () => nowMs,
      readKeychain: async () => null,
      fetch: async (_url, init) => {
        fetchCount += 1
        const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? ''
        seenTokens.push(authHeader)
        if (return429) return new Response('', { status: 429, headers: { 'retry-after': '120' } })
        const isAccountB = authHeader.includes('token-account-b')
        return Response.json({
          five_hour: { utilization: isAccountB ? 5 : 100, resets_at: '2026-12-13T05:00:00Z' },
        })
      },
    })

    const first = await service.read()
    assert.equal(first?.accountName, 'account-a@example.com')
    assert.equal(first?.primary?.remainingPercent, 0)
    assert.equal(fetchCount, 1)

    // Force a 429 backoff on account A after cache expires.
    nowMs += 61_000
    return429 = true
    assert.equal((await service.read())?.accountName, 'account-a@example.com')
    assert.equal(fetchCount, 2)

    // Switching to account B must bypass both account A's cache and 429 backoff immediately.
    nowMs += 5_000
    return429 = false
    writeFileSync(join(tempHome, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'token-account-b', subscriptionType: 'max_5x' },
    }))
    writeFileSync(join(tempHome, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'account-b@example.com' },
    }))
    const switched = await service.read()
    assert.equal(fetchCount, 3)
    assert.equal(switched?.accountName, 'account-b@example.com')
    assert.equal(switched?.primary?.remainingPercent, 95)

    // Explicit refresh bypasses the 60s cache even for the same account.
    nowMs += 1_000
    await service.read({ refresh: true })
    assert.equal(fetchCount, 4)
    assert.deepEqual(seenTokens, ['Bearer token-account-a', 'Bearer token-account-a', 'Bearer token-account-b', 'Bearer token-account-b'])
  } finally {
    if (prevBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = prevBaseUrl
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevApiKey
    if (prevAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
    else process.env.ANTHROPIC_AUTH_TOKEN = prevAuthToken
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('SubscriptionOverviewService forwards refresh flag to readSubscription', async () => {
  const calls: Array<{ adapterId: string; refresh: boolean }> = []
  const service = new SubscriptionOverviewService({
    readCatalog: async () => [adapterDescriptor('antigravity', 'Antigravity')],
    readSubscription: async (adapterId, options) => {
      calls.push({ adapterId, refresh: options?.refresh === true })
      return emptyUsage({
        accountName: options?.refresh ? 'new@example.com' : 'old@example.com',
        primary: { usedPercent: 10, remainingPercent: 90, windowDurationMins: 300, resetsAt: null },
      })
    },
  })

  const initial = await service.readAdapter('antigravity')
  assert.equal(initial.entry?.usage.accountName, 'old@example.com')
  const refreshed = await service.readAdapter('antigravity', { refresh: true })
  assert.equal(refreshed.entry?.usage.accountName, 'new@example.com')
  assert.deepEqual(calls, [
    { adapterId: 'antigravity', refresh: false },
    { adapterId: 'antigravity', refresh: true },
  ])
})

test('resolveEnvironmentSubscriptionHostId groups local sessions together and isolates PeerHost views', () => {
  const localSelection = {
    get: (name: string) => name === 'uiWorkspace'
      ? { selection: { getSnapshot: () => ({ sessionId: 'local-session-a', workspaceId: 'ws-local' }), subscribe: () => () => undefined } }
      : undefined,
  }
  const peerSessionSelection = {
    get: (name: string) => name === 'uiWorkspace'
      ? {
          selection: {
            getSnapshot: () => ({
              sessionId: createVirtualSessionId('peer-win', 'remote-1'),
              workspaceId: createVirtualWorkspaceId('peer-win', 'ws-1'),
            }),
            subscribe: () => () => undefined,
          },
        }
      : undefined,
  }

  // Two local sessions share the exact same Host cache scope.
  assert.equal(resolveEnvironmentSubscriptionHostId('local-session-a', { uiContext: localSelection }), 'local')
  assert.equal(resolveEnvironmentSubscriptionHostId('local-session-b', { uiContext: localSelection }), 'local')
  assert.equal(
    environmentSubscriptionCacheKey(resolveEnvironmentSubscriptionHostId('local-session-a', { uiContext: localSelection })),
    environmentSubscriptionCacheKey(resolveEnvironmentSubscriptionHostId('local-session-b', { uiContext: localSelection })),
  )

  // Virtual session ID resolves directly to its PeerHost ID.
  assert.equal(resolveEnvironmentSubscriptionHostId(createVirtualSessionId('peer-win', 'remote-1')), 'peer-win')

  // Ordinary DOM session ID falls back to native selection when viewing a PeerHost session.
  assert.equal(resolveEnvironmentSubscriptionHostId('native-session-id', { uiContext: peerSessionSelection }), 'peer-win')
})

test('SubscriptionOverviewService supports dynamic cacheTtlMs provider', async () => {
  let nowMs = 1_700_000_000_000
  let ttlMs = 120_000
  let calls = 0
  const service = new SubscriptionOverviewService({
    now: () => nowMs,
    cacheTtlMs: () => ttlMs,
    readCatalog: async () => [adapterDescriptor('codex', 'Codex')],
    readSubscription: async () => {
      calls += 1
      return emptyUsage({
        primary: { usedPercent: 10, remainingPercent: 90, windowDurationMins: 300, resetsAt: null },
      })
    },
  })

  await service.readAdapter('codex')
  nowMs += 90_000
  await service.readAdapter('codex')
  assert.equal(calls, 1)

  nowMs += 31_000
  ttlMs = 30_000
  await service.readAdapter('codex')
  assert.equal(calls, 2)
})

test('ClaudeCodeSubscriptionService enforces active 429 backoff even on refresh and coalesces concurrent reads', async () => {
  const prevBaseUrl = process.env.ANTHROPIC_BASE_URL
  const prevApiKey = process.env.ANTHROPIC_API_KEY
  const prevAuthToken = process.env.ANTHROPIC_AUTH_TOKEN
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.ANTHROPIC_AUTH_TOKEN
  const tempHome = mkdtempSync(join(tmpdir(), 'codingns-claude-backoff-'))
  try {
    writeFileSync(join(tempHome, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'token-rate-limit', subscriptionType: 'pro' },
    }))
    let nowMs = 1_700_000_000_000
    let fetchCount = 0
    let nextStatus = 200
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const service = new ClaudeCodeSubscriptionService({
      homeDirectory: tempHome,
      cacheTtlMs: 60_000,
      now: () => nowMs,
      readKeychain: async () => null,
      fetch: async () => {
        fetchCount += 1
        if (fetchCount === 1) await firstGate
        if (nextStatus === 429) return new Response('', { status: 429, headers: { 'retry-after': '90' } })
        return Response.json({
          five_hour: { utilization: 25, resets_at: '2026-12-13T05:00:00Z' },
        })
      },
    })

    // Concurrent calls coalesce into a single upstream request.
    const pendingA = service.read()
    const pendingB = service.read()
    releaseFirst()
    const [resA, resB] = await Promise.all([pendingA, pendingB])
    assert.equal(fetchCount, 1)
    assert.equal(resA?.primary?.remainingPercent, 75)
    assert.equal(resB, resA)

    // Trigger 429 after cache expires.
    nowMs += 61_000
    nextStatus = 429
    const on429 = await service.read()
    assert.equal(on429, resA)
    assert.equal(fetchCount, 2)

    // Forced refresh during active 429 backoff for the same account MUST NOT hit Anthropic.
    nowMs += 10_000
    const forcedDuringBackoff = await service.read({ refresh: true })
    assert.equal(forcedDuringBackoff, resA)
    assert.equal(fetchCount, 2)
  } finally {
    if (prevBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = prevBaseUrl
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevApiKey
    if (prevAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
    else process.env.ANTHROPIC_AUTH_TOKEN = prevAuthToken
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('GrokSubscriptionService caches responses, coalesces concurrent reads, and enforces 429 backoff', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'codingns-grok-cache-'))
  const authPath = join(tempDir, 'auth.json')
  try {
    writeFileSync(authPath, JSON.stringify({
      'https://auth.x.ai::client-id': { key: 'grok-token-a', email: 'a@example.com' },
    }))
    let nowMs = 1_700_000_000_000
    const resetsAt = Math.floor(nowMs / 1000) + 6 * 86_400
    const resetVarint: number[] = []
    let rest = resetsAt
    while (rest > 0x7f) {
      resetVarint.push((rest & 0x7f) | 0x80)
      rest = Math.floor(rest / 128)
    }
    resetVarint.push(rest)
    const floatField = new Uint8Array(4)
    new DataView(floatField.buffer).setFloat32(0, 20, true)
    const nested = new Uint8Array(5 + 2 + resetVarint.length)
    nested.set([0x0d, ...floatField], 0)
    nested.set([0x2a, resetVarint.length, ...resetVarint], 5)
    const payload = new Uint8Array(2 + nested.length)
    payload.set([0x0a, nested.length], 0)
    payload.set(nested, 2)
    const frame = new Uint8Array(5 + payload.length)
    frame.set([0, 0, 0, 0, payload.length], 0)
    frame.set(payload, 5)

    let billingCalls = 0
    let return429 = false
    const service = new GrokSubscriptionService({
      credentials: [authPath],
      cacheTtlMs: 60_000,
      now: () => nowMs,
      fetch: async (url) => {
        if (String(url).includes('/v1/settings')) return Response.json({ subscription_tier_display: 'SuperGrok' })
        billingCalls += 1
        if (return429) return new Response('', { status: 429, headers: { 'retry-after': '60' } })
        return new Response(frame, { status: 200 })
      },
    })

    const [first, concurrent] = await Promise.all([service.read(), service.read()])
    assert.equal(billingCalls, 1)
    assert.equal(first?.primary?.remainingPercent, 80)
    assert.equal(concurrent, first)

    // Subsequent read within TTL reuses cache without hitting Grok.
    nowMs += 30_000
    assert.equal(await service.read(), first)
    assert.equal(billingCalls, 1)

    // After TTL expires, 429 retains cached snapshot and blocks forced refreshes during backoff.
    nowMs += 35_000
    return429 = true
    assert.equal(await service.read(), first)
    assert.equal(billingCalls, 2)
    nowMs += 10_000
    assert.equal(await service.read({ refresh: true }), first)
    assert.equal(billingCalls, 2)

    // Switching account credentials clears backoff immediately.
    return429 = false
    writeFileSync(authPath, JSON.stringify({
      'https://auth.x.ai::client-id': { key: 'grok-token-b', email: 'b@example.com' },
    }))
    const switched = await service.read()
    assert.equal(billingCalls, 3)
    assert.equal(switched?.accountName, 'b@example.com')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('CodexSubscriptionService caches app-server responses, coalesces concurrent reads, and honors explicit refresh', async () => {
  const prevBaseUrl = process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_BASE_URL
  const tempHome = mkdtempSync(join(tmpdir(), 'codingns-codex-cache-'))
  try {
    let nowMs = 1_700_000_000_000
    let spawnCount = 0
    const service = new CodexSubscriptionService({
      homeDirectory: tempHome,
      binaries: ['codex'],
      cacheTtlMs: 60_000,
      now: () => nowMs,
      spawnSync: (() => ({ status: 0, stdout: 'codex 0.160.0\n', stderr: '' })) as unknown as typeof import('node:child_process').spawnSync,
      spawn: (() => {
        spawnCount += 1
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        return {
          stdout,
          stderr,
          stdin: {
            write(data: string): void {
              const request = JSON.parse(data) as { id?: number; method?: string }
              if (typeof request.id !== 'number') return
              const result = request.method === 'account/rateLimits/read'
                ? {
                    rateLimits: {
                      planType: 'plus',
                      primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1_797_111_091 },
                    },
                  }
                : request.method === 'account/read'
                  ? { account: { email: 'codex@example.com', planType: 'plus' } }
                  : {}
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
            },
          },
          kill() { stdout.end(); stderr.end(); return true },
        }
      }) as unknown as typeof import('node:child_process').spawn,
    })

    const [a, b] = await Promise.all([service.read('gpt-5'), service.read('gpt-5-mini')])
    assert.equal(spawnCount, 1)
    assert.equal(a?.primary?.remainingPercent, 85)
    assert.equal(b?.primary?.remainingPercent, 85)

    nowMs += 30_000
    await service.read('gpt-5')
    assert.equal(spawnCount, 1)

    await service.read('gpt-5', { refresh: true })
    assert.equal(spawnCount, 2)
  } finally {
    if (prevBaseUrl === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = prevBaseUrl
    rmSync(tempHome, { recursive: true, force: true })
  }
})
