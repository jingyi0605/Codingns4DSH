import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { appendDelegateCarrier, delegateRoleOptions } from '../src/client/delegate-plan.js'
import { registerCliConversationSlots } from '../src/client/cli-slots.js'
import {
  clearSessionAdapters,
  publishSessionSelection,
  replaceSessionAdapters,
  sessionRoleSnapshot,
} from '../src/client/session-adapter-cache.js'
import { buildAiCreateRolePrompt, buildAiOptimizeRolePrompt } from '../src/client/roles/roles-page.js'
import {
  ROLE_ACCENT_ATTR,
  ROLE_COMPOSER_PULSE_KEYFRAME,
  ROLE_WORKING_ATTR,
  buildRoleComposerAccentCss,
  resolveRoleComposerState,
} from '../src/client/roles/composer-accent.js'
import {
  clearAgentRolesCache,
  getAgentRolesState,
  isAgentRolesFeatureEnabled,
  refreshAgentRoles,
  setAgentRolesFeatureEnabled,
} from '../src/client/roles/store.js'
import { agentHostIdForSession, clearHostCatalogCache, getHostCatalog, prefetchHostCatalog, rememberHostAgents } from '../src/client/agent-host-catalog.js'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import { agentMenuPlacement, agentMenuVisibleBounds, crossHostUnsupportedItems, nearestCenteredHost, roleAvatarSource, selectableRolesForSession } from '../src/client/cli-slots.js'
import { agentRolesFeature } from '../src/client/features/agent-roles.js'
import {
  BUILTIN_ROLE_AVATAR_IDS,
  ROLE_ACCENT_COLORS,
  ROLE_ACCENT_PALETTE,
  createRoleSnapshot,
  roleAvatarUrl,
  type AgentRole,
} from '../src/shared/contracts/agent-role.js'
import { headlessBrowser } from './headless-browser-driver.js'

const ROLES: readonly AgentRole[] = [
  {
    slug: 'reviewer',
    name: 'Code Reviewer',
    description: 'Finds blocking bugs.',
    avatar: 'builtin:reviewer',
    accentColor: 'sage',
    adapterId: 'codex',
    instructions: '# Reviewer',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
  {
    slug: 'disabled-agent-role',
    name: 'Unavailable Role',
    description: 'Uses an uninstalled adapter.',
    avatar: 'builtin:ops',
    accentColor: 'stone',
    adapterId: 'gemini',
    instructions: '# Ops',
    updatedAt: '2026-12-12T00:00:00.000Z',
  },
]

test('delegateRoleOptions filters out roles whose adapter is unavailable and preserves avatar URL', () => {
  const options = delegateRoleOptions(ROLES, [
    { id: 'codex', name: 'Codex', installed: true, enabled: true, version: '1.0', command: 'codex' },
    { id: 'gemini', name: 'Gemini', installed: false, enabled: true, version: null, command: null },
  ])
  assert.equal(options.length, 1)
  assert.equal(options[0]?.id, 'role:reviewer')
  assert.equal(options[0]?.roleSlug, 'reviewer')
  assert.equal(options[0]?.avatarUrl, roleAvatarUrl('builtin:reviewer'))

  const carrier = appendDelegateCarrier('Check this', 'role:reviewer', 'Code Reviewer')
  assert.match(carrier, /<!--codingns:delegate:v3:role:reviewer:Code%20Reviewer-->/u)
  // Deduplicates repeated role mentions.
  assert.equal(appendDelegateCarrier(carrier, 'role:reviewer', 'Code Reviewer'), carrier)
})

test('session-adapter-cache stores and clears immutable role snapshots', () => {
  clearSessionAdapters()
  const snapshot = createRoleSnapshot(ROLES[0]!)
  replaceSessionAdapters([{ sessionId: 's-1', adapterId: 'codex', roleSnapshot: snapshot }])
  assert.deepEqual(sessionRoleSnapshot('s-1'), snapshot)

  publishSessionSelection('s-1', 'dsh', null)
  assert.equal(sessionRoleSnapshot('s-1'), undefined)
  clearSessionAdapters()
})

test('AI role authoring prompt helpers support both Chinese and English locales', () => {
  const createZh = buildAiCreateRolePrompt('/tmp/roles', 'zh-CN')
  assert.match(createZh, /\/tmp\/roles\/<slug>\.md/u)
  assert.match(createZh, /角色显示名称/u)
  assert.match(createZh, /builtin:lead/u)

  const createEn = buildAiCreateRolePrompt('/tmp/roles', 'en-US')
  assert.match(createEn, /Role Display Name/u)

  const optimizeZh = buildAiOptimizeRolePrompt('/tmp/roles', '代码审查官', 'reviewer', 'zh-CN')
  assert.match(optimizeZh, /\/tmp\/roles\/reviewer\.md/u)
  assert.match(optimizeZh, /代码审查官/u)

  const optimizeEn = buildAiOptimizeRolePrompt('/tmp/roles', 'Code Reviewer', 'reviewer', 'en-US')
  assert.match(optimizeEn, /Code Reviewer/u)
})

test('agentRoles client feature does not register a sidebar global panel', () => {
  assert.equal(agentRolesFeature.descriptor.name, 'agentRoles')
  assert.equal(agentRolesFeature.descriptor.requires, undefined)
})

test('resolveRoleComposerState links live role accentColor, falls back to snapshot, and tracks working state', () => {
  const staleSnapshot = { ...createRoleSnapshot(ROLES[0]!), accentColor: 'mist' as const }

  // Live role color overrides the frozen session snapshot when the role still exists.
  const liveWorking = resolveRoleComposerState({
    selectionRoleSlug: 'reviewer',
    selectionRoleSnapshot: staleSnapshot,
    roles: ROLES,
    session: { running: true },
  })
  assert.equal(liveWorking.accentColor, 'sage')
  assert.equal(liveWorking.working, true)

  // Idle session keeps the accent color without triggering the working pulse.
  const liveIdle = resolveRoleComposerState({
    selectionRoleSlug: 'reviewer',
    selectionRoleSnapshot: staleSnapshot,
    roles: ROLES,
    session: { running: false, awaitingFirstTurn: false },
  })
  assert.equal(liveIdle.accentColor, 'sage')
  assert.equal(liveIdle.working, false)

  // awaitingFirstTurn counts as working right after submitting the first prompt.
  const awaiting = resolveRoleComposerState({
    cachedRoleSnapshot: staleSnapshot,
    roles: [],
    session: { running: false, awaitingFirstTurn: true },
  })
  assert.equal(awaiting.accentColor, 'mist')
  assert.equal(awaiting.working, true)

  // Raw adapter sessions (no role) never report a role accent or working pulse.
  const plainRunning = resolveRoleComposerState({
    roles: ROLES,
    session: { running: true },
  })
  assert.equal(plainRunning.accentColor, undefined)
  assert.equal(plainRunning.working, false)
})

test('buildRoleComposerAccentCss covers every role accent color, dark theme, pulse animation, and reduced motion', () => {
  const css = buildRoleComposerAccentCss()
  for (const color of ROLE_ACCENT_COLORS) {
    const palette = ROLE_ACCENT_PALETTE[color]
    assert.ok(css.includes(`[${ROLE_ACCENT_ATTR}="${color}"]`), `missing selector for ${color}`)
    assert.ok(css.includes(`--codingns-role-accent:${palette.accent}`), `missing accent for ${color}`)
    assert.ok(css.includes(`--codingns-role-accent-end:${palette.accentEnd}`), `missing accentEnd for ${color}`)
  }
  const frames = css.split(`@keyframes ${ROLE_COMPOSER_PULSE_KEYFRAME}`)[1]?.match(/^.*?}}/)?.[0]
  assert.equal(frames, '{0%,100%{opacity:0}50%{opacity:1}}')
  assert.doesNotMatch(frames, /box-shadow/u)
  const glow = css.split('::after{')[1]?.split('}')[0] ?? ''
  assert.match(glow, /pointer-events:none/u)
  assert.match(glow, /will-change:opacity/u)
  assert.ok(css.includes(`[${ROLE_ACCENT_ATTR}][${ROLE_WORKING_ATTR}="true"]`))
  assert.ok(css.includes('body[data-ds-dark-theme]'))
  assert.ok(css.includes('@media (prefers-reduced-motion:reduce)'))
})

test('AgentSlot renders role accent and working data attributes on composer slot and installs CSS', () => {
  clearSessionAdapters()
  clearAgentRolesCache()
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let installedCss = ''
  let AgentSlotComponent: ((props: any) => any) | undefined
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { appendChild: (style: { textContent: string }) => { installedCss = style.textContent } },
    },
  })
  try {
    const slots = {
      inject: (name: string, factory: () => () => void) => {
        if (name === 'conversation.input.right') factory()
        return () => undefined
      },
      register: (options: { id?: string }, component: (props: any) => any) => {
        if (options.id === 'codingns4dsh-agent') AgentSlotComponent = component
        return () => undefined
      },
    }
    const locale = {
      bind: () => (key: string) => key,
      getSnapshot: () => ({ active: 'en-US' }),
      subscribe: () => () => undefined,
    }
    const rpc = { call: async () => ({ ok: false, error: { code: 'E', message: 'stub' } }) }
    const dispose = registerCliConversationSlots(slots as never, rpc as never, locale as never)
    try {
      assert.ok(installedCss.includes(ROLE_COMPOSER_PULSE_KEYFRAME))
      assert.ok(AgentSlotComponent !== undefined)

      const snapshot = createRoleSnapshot(ROLES[0]!)
      replaceSessionAdapters([{ sessionId: 'role-sess-1', adapterId: 'codex', roleSnapshot: snapshot }])

      const idleHtml = renderToStaticMarkup(createElement(AgentSlotComponent, {
        sessionId: 'role-sess-1',
        rpc,
        locale,
        useSession: (selector: (value: any) => any) => selector({ sessionId: 'role-sess-1', running: false }),
      }))
      assert.ok(idleHtml.includes(`${ROLE_ACCENT_ATTR}="sage"`))
      assert.ok(!idleHtml.includes(ROLE_WORKING_ATTR))

      const workingHtml = renderToStaticMarkup(createElement(AgentSlotComponent, {
        sessionId: 'role-sess-1',
        rpc,
        locale,
        useSession: (selector: (value: any) => any) => selector({ sessionId: 'role-sess-1', running: true }),
      }))
      assert.ok(workingHtml.includes(`${ROLE_ACCENT_ATTR}="sage"`))
      assert.ok(workingHtml.includes(`${ROLE_WORKING_ATTR}="true"`))

      const plainHtml = renderToStaticMarkup(createElement(AgentSlotComponent, {
        sessionId: 'plain-sess-1',
        rpc,
        locale,
        useSession: (selector: (value: any) => any) => selector({ sessionId: 'plain-sess-1', running: true }),
      }))
      assert.ok(!plainHtml.includes(ROLE_ACCENT_ATTR))
      assert.ok(!plainHtml.includes(ROLE_WORKING_ATTR))
    } finally {
      dispose()
    }
  } finally {
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', originalDocument)
    clearSessionAdapters()
    clearAgentRolesCache()
  }
})

test('composer card border tints when idle and pulses in role accent color when working', { timeout: 30_000 }, async (t) => {
  const browser = await headlessBrowser(t)
  if (browser === undefined) return
  const css = buildRoleComposerAccentCss()
  await browser.command('Page.enable')
  const { frameTree } = await browser.command('Page.getFrameTree')
  await browser.command('Page.setDocumentContent', {
    frameId: frameTree.frame.id,
    html: `<style>
      :root{--dsw-alias-border-l2:rgba(0,0,0,0.12);--dsw-elevation-soft:0 0 0 0.5px var(--dsw-alias-border-l2)}
      [data-composer-card]{box-shadow:var(--dsw-elevation-soft);border-radius:16px}
      ${css}
    </style>
    <div id="idle" data-composer-card><div data-codingns-agent="codex" ${ROLE_ACCENT_ATTR}="rose"></div></div>
    <div id="working" data-composer-card><div data-codingns-agent="codex" ${ROLE_ACCENT_ATTR}="rose" ${ROLE_WORKING_ATTR}="true"></div></div>
    <div id="plain" data-composer-card><div data-codingns-agent="dsh"></div></div>`,
  })
  const readStyles = () => browser.evaluate(`(() => {
      const read = (id) => {
        const card = document.getElementById(id);
        const s = getComputedStyle(card);
        const glow = getComputedStyle(card, '::after');
        return {
          accent: s.getPropertyValue('--codingns-role-accent').trim(),
          accentEnd: s.getPropertyValue('--codingns-role-accent-end').trim(),
          animationName: s.animationName,
          boxShadow: s.boxShadow,
          glowAnimation: glow.animationName,
          glowShadow: glow.boxShadow,
          glowOpacity: glow.opacity,
          pointerEvents: glow.pointerEvents,
        };
      };
      return { idle: read('idle'), working: read('working'), plain: read('plain') };
    })()`)
  const result = await readStyles()
  assert.equal(result.idle!.accent, ROLE_ACCENT_PALETTE.rose.accent)
  assert.equal(result.idle!.accentEnd, ROLE_ACCENT_PALETTE.rose.accentEnd)
  assert.equal(result.idle!.animationName, 'none')
  assert.equal(result.idle.glowAnimation, 'none')
  assert.notEqual(result.idle!.boxShadow, result.plain!.boxShadow)

  assert.equal(result.working!.accent, ROLE_ACCENT_PALETTE.rose.accent)
  assert.equal(result.working.animationName, 'none')
  assert.match(result.working.boxShadow, /1[.]25px/u)
  assert.equal(result.working.glowAnimation, ROLE_COMPOSER_PULSE_KEYFRAME)
  assert.equal(result.working.pointerEvents, 'none')
  assert.notEqual(result.working.glowShadow, 'none')

  assert.equal(result.plain!.accent, '')
  assert.equal(result.plain!.animationName, 'none')
  assert.equal(result.plain.glowAnimation, 'none')
  await browser.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  const reduced = await readStyles()
  assert.equal(reduced.working.glowAnimation, 'none')
  assert.equal(reduced.working.glowOpacity, '0')
  assert.match(reduced.working.boxShadow, /1[.]5px/u)
})

test('Agent picker preloads each Host catalog by Host id so switching Hosts shows lists without reloading', async () => {
  clearHostCatalogCache()
  const peerSession = createVirtualSessionId('peer-1', 'remote-session')
  assert.equal(agentHostIdForSession(undefined), 'local')
  assert.equal(agentHostIdForSession('local-session'), 'local')
  assert.equal(agentHostIdForSession(peerSession), 'peer-1')

  const calls: { channel: string; endpoint: string; payload: unknown }[] = []
  let rolesFail = false
  const envelope = (method: string): string => JSON.stringify({ result: method === 'cli/roles'
    ? (rolesFail ? { ok: false, error: { code: 'CODINGNS_RPC_NOT_FOUND', message: 'unknown' } } : { ok: true, value: { roles: [{ slug: 'peer-reviewer', name: 'Peer Reviewer', adapterId: 'codex' }] } })
    : { ok: true, value: [{ id: 'codex', name: 'Codex', installed: true, enabled: true, version: null, command: null }] } })
  const rpc = {
    async call(channel: string, endpoint: string, payload: unknown) {
      calls.push({ channel, endpoint, payload })
      if (endpoint === 'peerHost/request') {
        const body = JSON.parse(String((payload as { body?: string }).body)) as { method: string }
        return { ok: true as const, value: { status: 200, body: envelope(body.method) } }
      }
      return { ok: true as const, value: [{ id: 'claude-code', name: 'Claude Code', installed: true, enabled: true, version: null, command: null }] }
    },
  }
  const locale = { getSnapshot: () => ({ active: 'zh-CN' }), bind: () => (key: string) => key, subscribe: () => () => undefined }
  try {
    await prefetchHostCatalog(rpc as never, 'peer-1', locale as never)
    const peer = getHostCatalog('peer-1')
    assert.deepEqual(peer.agents?.map((agent) => agent.id), ['dsh', 'codex'], 'the Peerhost catalog is read by Host id, independent of the open session')
    assert.deepEqual(peer.roles?.map((role) => role.slug), ['peer-reviewer'])
    assert.equal(peer.rolesUnavailable, false)
    const proxied = calls.filter((call) => call.endpoint === 'peerHost/request').map((call) => (call.payload as { peerHostId: string; path: string }))
    assert.deepEqual(proxied.map((call) => [call.peerHostId, call.path]).sort(), [['peer-1', '/api/codingns/cli/catalog'], ['peer-1', '/api/codingns/cli/roles']])

    rolesFail = true
    await prefetchHostCatalog(rpc as never, 'peer-1', locale as never)
    assert.deepEqual(getHostCatalog('peer-1').roles?.map((role) => role.slug), ['peer-reviewer'], 'an older Peerhost without cli/roles keeps the previous list')
    assert.equal(getHostCatalog('peer-1').rolesUnavailable, true, 'the picker can tell the user why roles are missing')

    // 第一次就读不到角色的 Peerhost：角色为空并标记读不到，而不是一直停在“还没读到”。
    await prefetchHostCatalog(rpc as never, 'peer-old', locale as never)
    assert.deepEqual(getHostCatalog('peer-old').roles, [])
    assert.equal(getHostCatalog('peer-old').rolesUnavailable, true)

    // 对端更新后下次展开重新读取，标记随之清除。
    rolesFail = false
    await prefetchHostCatalog(rpc as never, 'peer-old', locale as never)
    assert.deepEqual(getHostCatalog('peer-old').roles?.map((role) => role.slug), ['peer-reviewer'])
    assert.equal(getHostCatalog('peer-old').rolesUnavailable, false)

    await prefetchHostCatalog(rpc as never, 'local', locale as never)
    assert.deepEqual(getHostCatalog('local').agents?.map((agent) => agent.id), ['dsh', 'claude-code'])
    assert.equal(getHostCatalog('local').roles, null, 'local roles keep coming from the local roles cache')
    assert.ok(calls.some((call) => call.endpoint === 'cli/catalog' && (call.payload as { catalogHostId?: string }).catalogHostId === 'local'))

    const fresh = [{ id: 'dsh', name: 'DeepSeek Harness', installed: true, enabled: true, version: null, command: null }]
    rememberHostAgents('peer-2', fresh)
    assert.equal(getHostCatalog('peer-2').agents, fresh, 'the session catalog subscription keeps the Host cache warm')
  } finally {
    clearHostCatalogCache()
  }
})

test('Agent picker hides roles bound to Agents that cannot run across Hosts and falls back for Peerhost custom avatars', () => {
  const roles = [{ slug: 'a', adapterId: 'codex' }, { slug: 'b', adapterId: 'doubao' }]
  assert.deepEqual(selectableRolesForSession(roles, false).map((role) => role.slug), ['a', 'b'])
  assert.deepEqual(selectableRolesForSession(roles, true).map((role) => role.slug), ['a'])
  // 不支持的项不丢弃，而是收进底部折叠组；普通会话没有折叠组。
  assert.deepEqual(crossHostUnsupportedItems(roles, true, (role) => role.adapterId).map((role) => role.slug), ['b'])
  assert.deepEqual(crossHostUnsupportedItems(roles, false, (role) => role.adapterId), [])
  assert.deepEqual(crossHostUnsupportedItems([{ id: 'codex' }, { id: 'doubao' }], true, (agent) => agent.id).map((agent) => agent.id), ['doubao'])
  assert.ok(roleAvatarSource(`builtin:${BUILTIN_ROLE_AVATAR_IDS[0]}`, true)?.startsWith('data:'), 'built-in avatars are embedded and work on any Host')
  assert.equal(roleAvatarSource('custom:badge.png', true), undefined, 'a Peerhost custom avatar file is not reachable through the local URL')
  assert.match(roleAvatarSource('custom:badge.png', false) ?? '', /\/api\/codingns\/roles\/avatar\?avatar=custom%3Abadge\.png$/u)
})

test('Agent Host carousel picks the selectable Host closest to the center line', () => {
  const items = [{ hostId: 'local', center: 100 }, { hostId: 'peer-1', center: 200 }, { hostId: 'peer-2', center: 300 }]
  assert.equal(nearestCenteredHost(items, 190), 'peer-1')
  assert.equal(nearestCenteredHost(items, 260), 'peer-2')
  assert.equal(nearestCenteredHost(items, -50), 'local')
  assert.equal(nearestCenteredHost([], 100), undefined)
})

test('Agent menu height follows the visible space above the trigger so the top Host bar is never clipped', () => {
  // 手机新会话页：内容区从 85px 开始，按钮在 444px，菜单只能用按钮上方的 343px。
  assert.deepEqual(agentMenuPlacement(444, 476, 85, 844), { direction: 'up', maxHeight: 343 })
  // 桌面端空间充足时仍是最高 400px。
  assert.deepEqual(agentMenuPlacement(900, 932, 0, 1000), { direction: 'up', maxHeight: 400 })
  // 按钮贴近顶部、下方更宽裕时改为向下展开。
  assert.deepEqual(agentMenuPlacement(150, 182, 85, 844), { direction: 'down', maxHeight: 400 })
  // 上下都很挤时保留最小高度，仍朝空间大的一侧展开。
  assert.deepEqual(agentMenuPlacement(300, 332, 200, 400), { direction: 'up', maxHeight: 120 })
})

test('Agent menu stays inside the composer card horizontally even when nothing clips it', () => {
  const viewport = { left: 0, top: 0, right: 1200, bottom: 900 }
  // 没有外层容器裁剪（例如页面卡片右侧是盖在上面的侧栏）：横向收进输入框卡片左右范围，可与卡片边缘对齐。
  assert.deepEqual(
    agentMenuVisibleBounds(viewport, [], { left: 108, top: 375, right: 492, bottom: 486 }),
    { left: 96, right: 504, top: 0, bottom: 900 },
  )
  // 外层容器比输入框卡片更窄时以容器为准；纵向只看窗口和容器。
  assert.deepEqual(
    agentMenuVisibleBounds(viewport, [{ left: 92, top: 40, right: 500, bottom: 880 }], { left: 60, top: 375, right: 560, bottom: 486 }),
    { left: 92, right: 500, top: 40, bottom: 880 },
  )
  // 找不到输入框卡片时只按窗口和容器计算。
  assert.deepEqual(agentMenuVisibleBounds(viewport, []), viewport)
})

test('agentRoles client store ignores stale in-flight fetches and skips refresh while disabled', async () => {
  setAgentRolesFeatureEnabled(true)
  clearAgentRolesCache()
  let calls = 0
  let resolveFirst!: (value: { ok: true; value: { roles: readonly AgentRole[]; diagnostics: []; directory: string; revision: number } }) => void
  const rpc = {
    call: async () => {
      calls += 1
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve as typeof resolveFirst
        })
      }
      return { ok: true as const, value: { roles: ROLES, diagnostics: [], directory: '/tmp/roles', revision: 2 } }
    },
  }
  try {
    const first = refreshAgentRoles(rpc as never, { locale: 'zh-CN' })
    setAgentRolesFeatureEnabled(false)
    assert.equal(isAgentRolesFeatureEnabled(), false)

    // Stale response from before disabling must not repopulate the cache.
    resolveFirst({ ok: true, value: { roles: ROLES, diagnostics: [], directory: '/tmp/roles', revision: 1 } })
    await first
    assert.deepEqual(getAgentRolesState().roles, [])
    assert.equal(getAgentRolesState().loaded, false)

    // Refresh while disabled must not issue RPC calls.
    await refreshAgentRoles(rpc as never, { force: true, locale: 'zh-CN' })
    assert.equal(calls, 1)

    // Re-enabling allows fresh loads again.
    setAgentRolesFeatureEnabled(true)
    const reloaded = await refreshAgentRoles(rpc as never, { force: true, locale: 'zh-CN' })
    assert.equal(calls, 2)
    assert.equal(reloaded.roles.length, ROLES.length)
  } finally {
    setAgentRolesFeatureEnabled(true)
    clearAgentRolesCache()
  }
})

test('AgentSlot hides local role state and skips roles/list when modules.agentRoles is disabled in settings', () => {
  clearSessionAdapters()
  setAgentRolesFeatureEnabled(true)
  clearAgentRolesCache()
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  let AgentSlotComponent: ((props: any) => any) | undefined
  let injectedProps: Record<string, unknown> | undefined
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { appendChild: () => undefined },
    },
  })
  try {
    const slots = {
      inject: (name: string, factory: () => () => void) => {
        if (name === 'conversation.input.right') factory()
        return () => undefined
      },
      register: (options: { id?: string; inject?: (sessionId: string) => Record<string, unknown> }, component: (props: any) => any) => {
        if (options.id === 'codingns4dsh-agent') {
          AgentSlotComponent = component
          injectedProps = options.inject?.('role-sess-disabled')
        }
        return () => undefined
      },
    }
    const locale = {
      bind: () => (key: string) => key,
      getSnapshot: () => ({ active: 'zh-CN' }),
      subscribe: () => () => undefined,
    }
    let rolesListCalls = 0
    const rpc = {
      call: async (_channel: string, endpoint: string) => {
        if (endpoint === 'roles/list') rolesListCalls += 1
        return { ok: false, error: { code: 'E', message: 'stub' } }
      },
    }
    const disabledSettings = {
      getSnapshot: () => ({ status: 'ready', value: { modules: { agentRoles: false } }, revision: 1, writable: true }),
      subscribe: () => () => undefined,
    }
    const dispose = registerCliConversationSlots(slots as never, rpc as never, locale as never, undefined, disabledSettings as never)
    try {
      assert.ok(AgentSlotComponent !== undefined)
      assert.equal(injectedProps?.settings, disabledSettings)

      const snapshot = createRoleSnapshot(ROLES[0]!)
      replaceSessionAdapters([{ sessionId: 'role-sess-disabled', adapterId: 'codex', roleSnapshot: snapshot }])

      const html = renderToStaticMarkup(createElement(AgentSlotComponent, {
        ...injectedProps,
        sessionId: 'role-sess-disabled',
        useSession: (selector: (value: any) => any) => selector({ sessionId: 'role-sess-disabled', running: true }),
      }))
      assert.ok(!html.includes('data-codingns-role='))
      assert.ok(!html.includes(ROLE_ACCENT_ATTR))
      assert.ok(!html.includes(ROLE_WORKING_ATTR))
      assert.equal(rolesListCalls, 0)
    } finally {
      dispose()
    }
  } finally {
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', originalDocument)
    clearSessionAdapters()
    setAgentRolesFeatureEnabled(true)
    clearAgentRolesCache()
  }
})
