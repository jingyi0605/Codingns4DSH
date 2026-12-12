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
import { clearAgentRolesCache } from '../src/client/roles/store.js'
import { agentRolesFeature } from '../src/client/features/agent-roles.js'
import {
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
  assert.ok(css.includes(`@keyframes ${ROLE_COMPOSER_PULSE_KEYFRAME}`))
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
  const evaluated = await browser.command('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const read = (id) => {
        const s = getComputedStyle(document.getElementById(id));
        return {
          accent: s.getPropertyValue('--codingns-role-accent').trim(),
          accentEnd: s.getPropertyValue('--codingns-role-accent-end').trim(),
          animationName: s.animationName,
          boxShadow: s.boxShadow,
        };
      };
      return { idle: read('idle'), working: read('working'), plain: read('plain') };
    })()`,
  })
  const result = evaluated.result.value as Record<string, { accent: string; accentEnd: string; animationName: string; boxShadow: string }>
  assert.equal(result.idle!.accent, ROLE_ACCENT_PALETTE.rose.accent)
  assert.equal(result.idle!.accentEnd, ROLE_ACCENT_PALETTE.rose.accentEnd)
  assert.equal(result.idle!.animationName, 'none')
  assert.notEqual(result.idle!.boxShadow, result.plain!.boxShadow)

  assert.equal(result.working!.accent, ROLE_ACCENT_PALETTE.rose.accent)
  assert.equal(result.working!.animationName, ROLE_COMPOSER_PULSE_KEYFRAME)

  assert.equal(result.plain!.accent, '')
  assert.equal(result.plain!.animationName, 'none')
})
