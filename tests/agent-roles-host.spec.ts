import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeatureRegistry } from '../src/features/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { createCodingNsSettingsRpcHandler } from '../src/host/rpc.js'
import { DEFAULT_CODINGNS_SETTINGS, type CodingNsSettings } from '../src/shared/contracts/config.js'
import { createAgentRolesFeature } from '../src/host/features/agent-roles.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../src/host/cli-adapters/session-store.js'
import { setSubagentBridge } from '../src/host/cli-bridge/bridge-holder.js'
import { startSubagentBridgeServer } from '../src/host/cli-bridge/bridge-server.js'
import { acpBridgeMcpServers, agentRoleBridgeActive, claudeAllowedBridgeTools, commandCodeBridgeEnvironment } from '../src/host/cli-bridge/injections.js'
import type { CodingNsHostServices } from '../src/host/features/types.js'
import { createRoleAvatarHandler } from '../src/host/roles/avatar-assets.js'
import { generateRoleAvatar } from '../src/host/roles/avatar-generator.js'
import { generateRoleInstructions } from '../src/host/roles/instructions-generator.js'
import { parseRoleMarkdown, stringifyRoleMarkdown } from '../src/host/roles/frontmatter.js'
import { AgentRoleService } from '../src/host/roles/service.js'
import { RoleStore } from '../src/host/roles/store.js'
import { sanitizeRoleAvatarSvg } from '../src/host/roles/svg-sanitizer.js'
import { BUILTIN_ROLE_AVATAR_IDS, ROLE_AVATAR_HTTP_PATH, roleAvatarUrl } from '../src/shared/contracts/agent-role.js'
import type { NativeLlmTextAdapter } from '../src/dsh-capabilities/host/llm-text-adapter.js'

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

test('frontmatter preserves multiline Markdown body verbatim', () => {
  const body = '# Security Auditor\n\n| Check | Rule |\n|---|---|\n| Auth | Never bypass |\n\n```ts\nconst x = 1\n```\n'
  const raw = stringifyRoleMarkdown({
    name: 'Security: Auditor',
    description: 'Finds blocking defects #1',
    avatar: 'builtin:security',
    accentColor: 'rose',
    adapterId: 'codex',
  }, body)
  const parsed = parseRoleMarkdown(raw)
  assert.equal(parsed.frontmatter.name, 'Security: Auditor')
  assert.equal(parsed.frontmatter.description, 'Finds blocking defects #1')
  assert.equal(parsed.body, body)
})

test('RoleStore upgrades untouched legacy English defaults to Chinese and keeps user edits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-roles-legacy-'))
  try {
    const rolesDir = join(dir, 'roles')
    await mkdir(rolesDir, { recursive: true })
    const legacyFile = (name: string, description: string, body: string) => [
      '---',
      `name: ${name}`,
      `description: ${description}`,
      'avatar: builtin:lead',
      'accentColor: mist',
      'adapterId: dsh',
      'updatedAt: 2026-12-01T00:00:00.000Z',
      '---',
      body,
      '',
    ].join('\n')
    await writeFile(join(rolesDir, 'lead.md'), legacyFile(
      'Lead Engineer',
      'Splits complex work, delegates subtasks to child sessions or Team members, and verifies integration.',
      `# Lead Engineer

- Inspect the codebase first, then break work into small, independently verifiable subtasks.
- Delegate focused implementation, research, and review work to child sessions or Team members while owning architecture, interfaces, and final verification.
- Specify clear scope, file boundaries, and test commands for every subtask, and verify real outputs before reporting completion.`,
    ), 'utf8')
    await writeFile(join(rolesDir, 'reviewer.md'), legacyFile('Code Reviewer', 'My own tweaked description', '# Code Reviewer\n\nCustom body.'), 'utf8')
    await writeFile(join(rolesDir, '.initialized.json'), '{"initializedAt":"2026-12-01T00:00:00.000Z","version":1}\n', 'utf8')

    const store = new RoleStore({ stateDir: dir })
    const bySlug = new Map((await store.list()).roles.map((role) => [role.slug, role]))
    assert.equal(bySlug.get('lead')?.name, '总控工程师')
    assert.match(bySlug.get('lead')?.instructions ?? '', /^# 总控工程师/)
    assert.equal(bySlug.get('reviewer')?.name, 'Code Reviewer')
    assert.equal(bySlug.get('reviewer')?.description, 'My own tweaked description')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RoleStore seeds defaults once, tolerates malformed files, and supports CRUD', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-roles-store-'))
  try {
    const store = new RoleStore({ stateDir: dir, locale: () => 'en-US', defaultAdapterId: () => 'dsh' })
    const initial = await store.list()
    assert.deepEqual(initial.roles.map((r) => r.slug).sort(), ['lead', 'researcher', 'reviewer'])
    assert.equal(initial.diagnostics.length, 0)
    const bySlug = new Map(initial.roles.map((role) => [role.slug, role]))
    assert.equal(bySlug.get('lead')?.name, '总控工程师')
    assert.equal(bySlug.get('lead')?.description, '拆解复杂任务、委派子会话或 Team 成员并行执行，并统一验收与集成。')
    assert.equal(bySlug.get('reviewer')?.name, '代码审查官')
    assert.equal(bySlug.get('reviewer')?.description, '对抗性代码审查，优先定位阻塞缺陷、兼容性风险与回归缺口，区分必改项与建议项。')
    assert.equal(bySlug.get('researcher')?.name, '架构调研员')
    assert.equal(bySlug.get('researcher')?.description, '只读源码调研与方案对比，所有结论标注真实代码依据或外部来源。')

    // Delete a seeded role and verify re-initialization never resurrects it.
    const deleted = await store.delete('reviewer')
    assert.equal(deleted.deleted, true)

    const store2 = new RoleStore({ stateDir: dir, locale: () => 'en-US' })
    const afterRestart = await store2.list()
    assert.deepEqual(afterRestart.roles.map((r) => r.slug).sort(), ['lead', 'researcher'])

    // Write a malformed .md file; listing must skip it and emit a diagnostic.
    await writeFile(join(store.rolesDir, 'broken.md'), 'not valid frontmatter\n', 'utf8')
    const withBroken = await store2.list()
    assert.equal(withBroken.roles.length, 2)
    assert.equal(withBroken.diagnostics.length, 1)
    assert.equal(withBroken.diagnostics[0]?.file, 'broken.md')

    // Save custom role with auto-derived slug and reload.
    const saved = await store2.save({
      name: 'Security Auditor',
      description: 'Audits auth boundaries.',
      avatar: 'builtin:security',
      accentColor: 'rose',
      adapterId: 'codex',
      modelId: 'gpt-5.4',
      effortId: 'high',
      serviceTierId: 'priority',
      instructions: '# Security\nAlways check boundaries.',
    })
    assert.equal(saved.role.slug, 'security-auditor')
    const loaded = await store2.get('security-auditor')
    assert.equal(loaded?.modelId, 'gpt-5.4')
    assert.equal(loaded?.serviceTierId, 'priority')
    assert.equal(loaded?.instructions, '# Security\nAlways check boundaries.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SVG sanitizer allows static vector art and blocks active/external content', () => {
  const safe = sanitizeRoleAvatarSvg('```svg\n<svg viewBox="0 0 128 128"><rect width="128" height="128" rx="32" fill="#dde8f3"/><circle cx="64" cy="64" r="24" fill="#335273"/></svg>\n```')
  assert.equal(safe.ok, true)
  if (safe.ok) {
    assert.match(safe.svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u)
  }

  for (const unsafe of [
    '<svg viewBox="0 0 128 128"><script>alert(1)</script></svg>',
    '<svg viewBox="0 0 128 128" onload="alert(1)"><circle cx="64" cy="64" r="10"/></svg>',
    '<svg viewBox="0 0 128 128"><foreignObject><div>xss</div></foreignObject></svg>',
    '<svg viewBox="0 0 128 128"><image href="https://evil.example/a.png"/></svg>',
    '<svg viewBox="0 0 128 128"><rect fill="url(https://evil.example/g)"/></svg>',
  ]) {
    const result = sanitizeRoleAvatarSvg(unsafe)
    assert.equal(result.ok, false, `Expected rejection for ${unsafe}`)
  }
})

test('AI avatar generator persists sanitized SVG and rejects unsafe/missing LLM responses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-roles-ai-'))
  try {
    const store = new RoleStore({ stateDir: dir })
    const fakeLlm: NativeLlmTextAdapter = {
      async catalog() {
        return {
          models: [{ provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek / Chat' }],
          default: { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek / Chat' },
          errors: [],
        }
      },
      async reply() {
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="32" fill="#dcebe0"/><circle cx="64" cy="64" r="28" fill="#5f8b6d"/></svg>'
      },
    }
    const generated = await generateRoleAvatar(fakeLlm, store, {
      name: 'QA Bot',
      accentColor: 'sage',
    }, new AbortController().signal)
    assert.match(generated.avatar, /^custom:ai-[a-f0-9]+\.svg$/u)
    assert.equal(generated.url, roleAvatarUrl(generated.avatar))

    const handler = createRoleAvatarHandler(store)
    const response = await handler(new Request(`http://localhost${generated.url}`))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/svg+xml')
    assert.equal(response.headers.get('content-security-policy'), "sandbox; default-src 'none'")
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')

    await assert.rejects(
      () => generateRoleAvatar(undefined, store, { name: 'QA Bot' }, new AbortController().signal),
      /ROLE_AVATAR_LLM_UNAVAILABLE|llm\.text/u,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('agentRoles Host feature exposes roles/* RPC and avatar upload/HTTP serving', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-roles-feature-'))
  try {
    const rpc = new CodingNsRpcTable()
    let registeredHandler: ((request: Request) => Promise<Response>) | undefined
    const service = new AgentRoleService({ stateDir: dir, locale: () => 'zh-CN' })
    const services: CodingNsHostServices = {
      rpc,
      agentRoles: service,
      registerRoleAvatarRoute: (handler) => {
        registeredHandler = handler
        return async () => { registeredHandler = undefined }
      },
    }
    const registry = new FeatureRegistry<CodingNsHostServices>(services)
    registry.register(createAgentRolesFeature({ service }))
    await registry.start('agentRoles')

    const listTarget = rpc.resolve('roles/list')
    assert.ok(listTarget)
    const listed = await listTarget.handler(listTarget.action, {}) as { roles: readonly { slug: string }[] }
    assert.equal(listed.roles.length, 3)

    const uploadTarget = rpc.resolve('roles/avatar/upload')
    assert.ok(uploadTarget)
    const uploaded = await uploadTarget.handler(uploadTarget.action, {
      filename: 'badge.png',
      dataBase64: VALID_PNG.toString('base64'),
    }) as { avatar: string; url: string }
    assert.match(uploaded.avatar, /^custom:[0-9a-f-]+\.png$/u)

    assert.ok(registeredHandler)
    const res = await registeredHandler(new Request(`http://localhost${uploaded.url}`))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/png')
    assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'")

    for (const id of BUILTIN_ROLE_AVATAR_IDS) {
      const builtinRes = await registeredHandler(new Request(`http://localhost${ROLE_AVATAR_HTTP_PATH}?avatar=builtin:${id}`))
      assert.equal(builtinRes.status, 200, `Expected 200 for builtin:${id}`)
      const expectedType = id.startsWith('portrait-') ? 'image/webp' : 'image/svg+xml'
      assert.equal(builtinRes.headers.get('content-type'), expectedType)
    }

    await registry.dispose('agentRoles')
    assert.equal(rpc.resolve('roles/list'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AI instructions generator creates and polishes Markdown role instructions via llm.text', async () => {
  let lastSystem = ''
  const fakeLlm: NativeLlmTextAdapter = {
    async catalog() {
      return {
        models: [{ provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek / Chat' }],
        default: { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek / Chat' },
        errors: [],
      }
    },
    async reply(_model, system) {
      lastSystem = system
      return '```markdown\n# 产品经理\n\n- 明确用户问题与验收标准。\n```'
    },
  }
  const created = await generateRoleInstructions(fakeLlm, {
    name: '产品经理',
    description: '需求拆解与验收',
    locale: 'zh-CN',
  }, new AbortController().signal)
  assert.equal(created.instructions, '# 产品经理\n\n- 明确用户问题与验收标准。')
  assert.match(lastSystem, /核心职责/u)

  const polished = await generateRoleInstructions(fakeLlm, {
    name: 'Product Manager',
    existingInstructions: 'Write PRDs.',
    locale: 'en-US',
  }, new AbortController().signal)
  assert.equal(polished.instructions, '# 产品经理\n\n- 明确用户问题与验收标准。')
  assert.match(lastSystem, /existing draft/iu)

  await assert.rejects(
    () => generateRoleInstructions(undefined, { name: 'PM' }, new AbortController().signal),
    /ROLE_INSTRUCTIONS_LLM_UNAVAILABLE|llm\.text/u,
  )
})

test('all 36 built-in avatars inline as data URIs and adapter image generator captures image-artifact PNGs', async () => {
  assert.equal(BUILTIN_ROLE_AVATAR_IDS.length, 36)
  for (const id of BUILTIN_ROLE_AVATAR_IDS) {
    const uri = roleAvatarUrl(`builtin:${id}`)
    if (id.startsWith('portrait-')) {
      assert.ok(uri.startsWith('data:image/webp;base64,'), `Expected inline WebP data URI for builtin:${id}`)
    } else {
      assert.ok(uri.startsWith('data:image/svg+xml;charset=utf-8,'), `Expected inline SVG data URI for builtin:${id}`)
      assert.ok(decodeURIComponent(uri).includes('<svg '), `Expected valid SVG markup for builtin:${id}`)
    }
  }

  const dir = await mkdtemp(join(tmpdir(), 'codingns-roles-adapter-img-'))
  try {
    const store = new RoleStore({ stateDir: dir })
    let receivedPrompt = ''
    const fakeRunner = {
      getAdapterDisplayName: (adapterId: string) => (adapterId === 'doubao' ? 'Doubao App' : adapterId),
      async *executeEphemeralTurn(_adapterId: string, input: { readonly prompt: string }) {
        receivedPrompt = input.prompt
        yield {
          type: 'image-artifact' as const,
          data: VALID_PNG.toString('base64'),
          mediaType: 'image/png' as const,
          name: 'generated.png',
        }
      },
    }
    const generated = await generateRoleAvatar(
      undefined,
      store,
      {
        name: 'Product Designer',
        accentColor: 'aqua',
        adapterId: 'doubao',
        prompt: 'Minimal studio badge portrait for a product designer',
      },
      new AbortController().signal,
      fakeRunner,
    )
    assert.equal(receivedPrompt, 'Minimal studio badge portrait for a product designer')
    assert.equal(generated.source, 'adapter-image')
    assert.equal(generated.adapterId, 'doubao')
    assert.equal(generated.model.label, 'Doubao App')
    assert.match(generated.avatar, /^custom:[0-9a-f-]+\.png$/u)
    assert.equal(generated.url, roleAvatarUrl(generated.avatar))

    const emptyRunner = {
      getAdapterDisplayName: () => 'Codex',
      async *executeEphemeralTurn() {
        yield { type: 'text-delta' as const, text: 'No image generated.' }
      },
    }
    await assert.rejects(
      () => generateRoleAvatar(undefined, store, { name: 'PM', adapterId: 'codex' }, new AbortController().signal, emptyRunner),
      /did not return an image/u,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cli/roles lists the Agent Host roles for the picker without sending role instructions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-cli-roles-'))
  const table = new CodingNsRpcTable()
  const service = new AgentRoleService({ stateDir: dir, locale: () => 'zh-CN' })
  const registry = new CodingNsCliAdapterRegistry(
    [{ descriptor: { id: 'codex', name: 'Codex' } } as never],
    undefined,
    { sessionStore: new CodingNsCliSessionStore() },
  )
  const features = new FeatureRegistry<CodingNsHostServices>({ rpc: table, agentRoles: service })
  features.register(createCliAdaptersFeature({ registry }) as never)
  try {
    await features.start('cliAdapters')
    const target = table.resolve('cli/roles')
    assert.ok(target)
    const listed = await target.handler(target.action, { locale: 'zh-CN', sessionId: 'peer-session' }) as { roles: readonly { slug: string; name: string; instructions: string }[] }
    const expected = await service.list('zh-CN')
    assert.deepEqual(listed.roles.map((role) => role.slug), expected.roles.map((role) => role.slug))
    assert.ok(listed.roles.length > 0)
    assert.ok(listed.roles.every((role) => role.instructions === ''), 'role instructions stay on the Agent Host')
    assert.deepEqual(Object.keys(listed), ['roles'], 'local role directory paths are not exposed to other Hosts')
  } finally {
    await features.disable('cliAdapters')
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings whitelist allows toggling modules.agentRoles off and back on', async () => {
  let storedModules: Record<string, boolean> = {}
  const settingsHandler = createCodingNsSettingsRpcHandler({
    writable: true,
    describe: () => [{ ns: 'codingns', revision: 1, value: { ...DEFAULT_CODINGNS_SETTINGS, modules: storedModules } }],
    get: () => ({ ...DEFAULT_CODINGNS_SETTINGS, modules: storedModules }),
    mutate: async (_ns: string, ops: readonly { op: string; path: readonly string[]; value?: unknown }[]) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path.join('.') === 'modules.agentRoles') {
          storedModules = { ...storedModules, agentRoles: op.value === true }
        }
      }
    },
  } as never)

  const disabled = (await settingsHandler('set', {
    ops: [{ op: 'set', path: ['modules', 'agentRoles'], value: false }],
  })) as { value: { modules: Record<string, boolean> } }
  assert.equal(disabled.value.modules.agentRoles, false)

  const reenabled = (await settingsHandler('set', {
    ops: [{ op: 'set', path: ['modules', 'agentRoles'], value: true }],
  })) as { value: { modules: Record<string, boolean> } }
  assert.equal(reenabled.value.modules.agentRoles, true)
})

test('disabling agentRoles module stops cli/roles and cli/session/set role resolution while cliAdapters stays active', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-cli-roles-toggle-'))
  const table = new CodingNsRpcTable()
  const service = new AgentRoleService({ stateDir: dir, locale: () => 'zh-CN' })
  await service.refresh()
  const seeded = (await service.list('zh-CN')).roles
  assert.ok(seeded.length > 0)
  const sampleSlug = seeded[0]!.slug

  let currentSettings: CodingNsSettings = {
    ...DEFAULT_CODINGNS_SETTINGS,
    modules: { agentRoles: false },
  }
  const settingsHandle = {
    get: () => currentSettings,
    watch: () => () => undefined,
  }
  const registry = new CodingNsCliAdapterRegistry(
    [{ descriptor: { id: 'codex', name: 'Codex' } } as never],
    undefined,
    { sessionStore: new CodingNsCliSessionStore() },
  )
  const features = new FeatureRegistry<CodingNsHostServices>({
    rpc: table,
    agentRoles: service,
    settings: settingsHandle as never,
  })
  features.register(createCliAdaptersFeature({ registry }) as never)
  try {
    await features.start('cliAdapters')
    const rolesRpc = table.resolve('cli/roles')
    const setSessionRpc = table.resolve('cli/session/set')
    assert.ok(rolesRpc)
    assert.ok(setSessionRpc)

    const disabledList = await rolesRpc.handler(rolesRpc.action, { locale: 'zh-CN' }) as { roles: readonly unknown[] }
    assert.deepEqual(disabledList.roles, [])

    const disabledSession = await setSessionRpc.handler(setSessionRpc.action, {
      sessionId: 'sess-disabled-role',
      adapterId: 'codex',
      roleSlug: sampleSlug,
      roleSnapshot: {
        slug: sampleSlug,
        name: seeded[0]!.name,
        avatar: seeded[0]!.avatar,
        accentColor: seeded[0]!.accentColor,
        adapterId: 'codex',
      },
    }) as { roleSlug?: string; roleSnapshot?: unknown }
    assert.equal(disabledSession.roleSlug, undefined)
    assert.equal(disabledSession.roleSnapshot, undefined)

    // Explicit clear (roleSlug: '') remains allowed while disabled so legacy sessions can drop their role binding.
    registry.setSession('sess-legacy-role', {
      adapterId: 'codex',
      roleSlug: sampleSlug,
      roleSnapshot: {
        slug: sampleSlug,
        name: seeded[0]!.name,
        avatar: seeded[0]!.avatar,
        accentColor: seeded[0]!.accentColor,
        adapterId: 'codex',
      },
    })
    const adapterMapRpc = table.resolve('cli/session/adapter-map')
    assert.ok(adapterMapRpc)
    const disabledMap = await adapterMapRpc.handler(adapterMapRpc.action, {}) as ReadonlyArray<{ sessionId: string; roleSnapshot?: unknown }>
    assert.equal(disabledMap.find((item) => item.sessionId === 'sess-legacy-role')?.roleSnapshot, undefined)

    const clearedSession = await setSessionRpc.handler(setSessionRpc.action, {
      sessionId: 'sess-legacy-role',
      adapterId: 'codex',
      roleSlug: '',
    }) as { roleSlug?: string; roleSnapshot?: unknown }
    assert.equal(clearedSession.roleSlug, undefined)
    assert.equal(clearedSession.roleSnapshot, undefined)

    currentSettings = {
      ...DEFAULT_CODINGNS_SETTINGS,
      modules: { agentRoles: true },
    }
    const enabledList = await rolesRpc.handler(rolesRpc.action, { locale: 'zh-CN' }) as { roles: readonly { slug: string }[] }
    assert.ok(enabledList.roles.some((role) => role.slug === sampleSlug))

    const enabledSession = await setSessionRpc.handler(setSessionRpc.action, {
      sessionId: 'sess-enabled-role',
      adapterId: 'codex',
      roleSlug: sampleSlug,
    }) as { roleSnapshot?: { slug: string } }
    assert.equal(enabledSession.roleSnapshot?.slug, sampleSlug)
    const enabledMap = await adapterMapRpc.handler(adapterMapRpc.action, {}) as ReadonlyArray<{ sessionId: string; roleSnapshot?: { slug: string } }>
    assert.equal(enabledMap.find((item) => item.sessionId === 'sess-enabled-role')?.roleSnapshot?.slug, sampleSlug)
  } finally {
    await features.disable('cliAdapters')
    await rm(dir, { recursive: true, force: true })
  }
})

test('toggling agentRoles off mid-flight prevents cli/session/set and prompt-assembly from applying the resolved role', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-role-midflight-'))
  const table = new CodingNsRpcTable()
  const baseService = new AgentRoleService({ stateDir: dir, locale: () => 'zh-CN' })
  await baseService.refresh()
  const seeded = (await baseService.list('zh-CN')).roles
  const sampleRole = seeded[0]!

  let currentSettings: CodingNsSettings = {
    ...DEFAULT_CODINGNS_SETTINGS,
    modules: { agentRoles: true },
  }
  const settingsHandle = {
    get: () => currentSettings,
    watch: () => () => undefined,
  }

  let releaseGet: (() => void) | undefined
  let onGetStarted: (() => void) | undefined
  const delayedService = {
    list: baseService.list.bind(baseService),
    getCached: () => undefined,
    get: async (slug: string) => {
      onGetStarted?.()
      await new Promise<void>((resolve) => { releaseGet = resolve })
      return baseService.get(slug)
    },
  } as unknown as AgentRoleService

  const promptHooks: Array<(assembly: { sections: Array<{ name: string; order?: number; text: string }> }, scope: { sessionId: string }) => Promise<{ sections: Array<{ name: string; order?: number; text: string }> }>> = []
  const fakeDshContext = {
    prompt: {
      addSection: () => () => undefined,
      transform: (fn: (typeof promptHooks)[number]) => {
        promptHooks.push(fn)
        return () => undefined
      },
    },
    on: (name: string, listener: (typeof promptHooks)[number]) => {
      if (name === 'agent/prompt-assembly' || name === 'session/prompt-assembly') promptHooks.push(listener)
      return () => undefined
    },
    get: (name: string) => (name === 'prompt' ? fakeDshContext.prompt : undefined),
  }

  const registry = new CodingNsCliAdapterRegistry(
    [{ descriptor: { id: 'codex', name: 'Codex' } } as never],
    undefined,
    { sessionStore: new CodingNsCliSessionStore() },
  )
  const features = new FeatureRegistry<CodingNsHostServices>({
    rpc: table,
    agentRoles: delayedService,
    settings: settingsHandle as never,
    dshContext: fakeDshContext as never,
    dshVersion: '0.2.3-alpha.4',
  })
  features.register(createCliAdaptersFeature({ registry }) as never)
  try {
    await features.start('cliAdapters')
    const setSessionRpc = table.resolve('cli/session/set')
    assert.ok(setSessionRpc)

    // 1. Disabling agentRoles while cli/session/set is awaiting roles.get() must not attach roleSnapshot.
    const started = new Promise<void>((resolve) => { onGetStarted = resolve })
    const pendingSet = setSessionRpc.handler(setSessionRpc.action, {
      sessionId: 'sess-race',
      adapterId: 'codex',
      roleSlug: sampleRole.slug,
    }) as Promise<{ roleSnapshot?: unknown }>
    await started
    currentSettings = { ...DEFAULT_CODINGNS_SETTINGS, modules: { agentRoles: false } }
    releaseGet?.()
    const raceResult = await pendingSet
    assert.equal((raceResult as { roleSlug?: unknown }).roleSlug, undefined)
    assert.equal(raceResult.roleSnapshot, undefined)

    // 2. Existing DSH session with a saved roleSlug must not receive role instructions after disabling.
    registry.setSession('sess-existing-dsh', { adapterId: 'dsh', roleSlug: sampleRole.slug })
    const baseAssembly = { sections: [{ name: 'system', order: 100, text: 'base' }] }
    for (const hook of promptHooks) {
      const result = await hook(baseAssembly, { sessionId: 'sess-existing-dsh' })
      assert.equal(result.sections.some((section) => section.name === 'codingns-role'), false)
    }

    // 3. Re-enable before prompt-assembly starts, then disable while awaiting roles.get().
    currentSettings = { ...DEFAULT_CODINGNS_SETTINGS, modules: { agentRoles: true } }
    for (const hook of promptHooks) {
      const hookStarted = new Promise<void>((resolve) => { onGetStarted = resolve })
      const pendingAssembly = hook(baseAssembly, { sessionId: 'sess-existing-dsh' })
      await hookStarted
      currentSettings = { ...DEFAULT_CODINGNS_SETTINGS, modules: { agentRoles: false } }
      releaseGet?.()
      const result = await pendingAssembly
      assert.equal(result.sections.some((section) => section.name === 'codingns-role'), false)
    }
  } finally {
    await features.disable('cliAdapters')
    await rm(dir, { recursive: true, force: true })
  }
})

test('agentRoleBridgeActive, CLI bridge injections, and /v1/roles immediately respect modules.agentRoles toggle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-role-bridge-toggle-'))
  const table = new CodingNsRpcTable()
  const service = new AgentRoleService({ stateDir: dir, locale: () => 'zh-CN' })
  let currentSettings: CodingNsSettings = {
    ...DEFAULT_CODINGNS_SETTINGS,
    modules: { agentRoles: true },
  }
  const watchers = new Set<() => void>()
  const settingsHandle = {
    get: () => currentSettings,
    watch: (listener: () => void) => {
      watchers.add(listener)
      return () => { watchers.delete(listener) }
    },
  }
  const registeredTools = new Map<string, { execute: (input: unknown, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }>()
  const fakeDshContext = {
    inject: (services: readonly string[], callback: (scoped: Record<string, unknown>) => void) => {
      if (services.includes('tools')) {
        callback({
          tools: {
            register: (tool: { name: string; execute: (input: unknown, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }) => {
              registeredTools.set(tool.name, tool)
              return () => { registeredTools.delete(tool.name) }
            },
          },
        })
      }
      return { dispose: () => { registeredTools.clear() } }
    },
  }
  const features = new FeatureRegistry<CodingNsHostServices>({
    rpc: table,
    agentRoles: service,
    settings: settingsHandle as never,
    dshContext: fakeDshContext as never,
  })
  features.register(createAgentRolesFeature({ service }))
  const server = await startSubagentBridgeServer({
    subagentEnabled: () => false,
    dispatch: async () => ({ ok: false, error: 'unused' }),
  })
  setSubagentBridge(server.runtime)
  try {
    await features.start('agentRoles')
    assert.equal(agentRoleBridgeActive('sess-bridge-1'), true)
    assert.match(claudeAllowedBridgeTools(false), /mcp__codingns__agent_role_list/u)
    assert.equal(commandCodeBridgeEnvironment('sess-bridge-1', 'command-code').CODINGNS_AGENT_ROLES_ENABLED, '1')
    assert.ok(acpBridgeMcpServers('sess-bridge-1', 'kimi').length > 0)
    assert.ok(registeredTools.has('agent_role_list'))
    const nativeEnabledResult = await registeredTools.get('agent_role_list')!.execute({}, {})
    assert.equal(nativeEnabledResult.ok, true)
    const rolesListRpc = table.resolve('roles/list')
    assert.ok(rolesListRpc)
    await rolesListRpc.handler(rolesListRpc.action, {})

    const enabledResp = await fetch(`${server.runtime.baseUrl}/v1/roles`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${server.runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: 'sess-bridge-1', toolName: 'agent_role_list', args: {} }),
    })
    assert.equal(enabledResp.status, 200)

    // Flip setting to false even before FeatureRegistry finishes disposing agentRoles.
    currentSettings = { ...DEFAULT_CODINGNS_SETTINGS, modules: { agentRoles: false } }
    for (const listener of watchers) listener()

    assert.equal(agentRoleBridgeActive('sess-bridge-1'), false)
    assert.doesNotMatch(claudeAllowedBridgeTools(false), /mcp__codingns__agent_role_list/u)
    assert.equal(commandCodeBridgeEnvironment('sess-bridge-1', 'command-code').CODINGNS_AGENT_ROLES_ENABLED, undefined)
    assert.deepEqual(acpBridgeMcpServers('sess-bridge-1', 'kimi'), [])

    const nativeDisabledResult = await registeredTools.get('agent_role_list')!.execute({}, {})
    assert.equal(nativeDisabledResult.ok, false)
    assert.equal(nativeDisabledResult.errorCode, 'ROLE_MODULE_DISABLED')
    await assert.rejects(
      () => rolesListRpc.handler(rolesListRpc.action, {}),
      (error: unknown) => (error as { code?: string })?.code === 'ROLE_MODULE_DISABLED',
    )

    const disabledResp = await fetch(`${server.runtime.baseUrl}/v1/roles`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${server.runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: 'sess-bridge-1', toolName: 'agent_role_list', args: {} }),
    })
    assert.equal(disabledResp.status, 503)
  } finally {
    await features.dispose('agentRoles')
    setSubagentBridge(undefined)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
