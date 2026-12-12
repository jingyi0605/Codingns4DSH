import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FeatureRegistry } from '../src/features/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { createAgentRolesFeature } from '../src/host/features/agent-roles.js'
import type { CodingNsHostServices } from '../src/host/features/types.js'
import { AgentRoleService } from '../src/host/roles/service.js'
import { AgentRoleToolExecutor, RoleUpdateApprovalCoordinator } from '../src/host/roles/agent-tools.js'
import { getAgentRoleBridge, setAgentRoleBridge } from '../src/host/cli-bridge/agent-role-bridge-holder.js'
import { setSubagentBridge } from '../src/host/cli-bridge/bridge-holder.js'
import { startSubagentBridgeServer } from '../src/host/cli-bridge/bridge-server.js'
import {
  acpBridgeMcpServers,
  agentRoleBridgeActive,
  bridgeMcpEntryPath,
  claudeBridgeArgs,
  codexBridgeDeveloperInstructions,
  commandCodeBridgeArgs,
  piBridgeArgs,
} from '../src/host/cli-bridge/injections.js'
import { createPiBridgeExtension } from '../src/host/cli-bridge/pi-extension.js'
import codingNsSubagentMod from '../src/host/cli-bridge/command-code-mod.js'
import {
  RoleApprovalClientCoordinator,
  RoleApprovalModal,
} from '../src/client/roles/role-approval-modal.js'
import { resolveCodingNsTranslator, type CodingNsLocale } from '../src/client/locale.js'
import {
  AGENT_ROLE_TOOL_NAMES,
  type AgentRole,
  type RoleApprovalChangedEvent,
  type RoleUpdateApprovalRequest,
} from '../src/shared/contracts/agent-role.js'

const MOCK_TYPEBOX = {
  Type: {
    Object: (properties: Record<string, unknown>, options?: Record<string, unknown>) => ({ type: 'object', properties, ...options }),
    Optional: (schema: unknown) => schema,
    String: (options?: Record<string, unknown>) => ({ type: 'string', ...options }),
    Boolean: (options?: Record<string, unknown>) => ({ type: 'boolean', ...options }),
    Number: (options?: Record<string, unknown>) => ({ type: 'number', ...options }),
    Array: (items: unknown, options?: Record<string, unknown>) => ({ type: 'array', items, ...options }),
    Union: (anyOf: readonly unknown[], options?: Record<string, unknown>) => ({ anyOf, ...options }),
    Literal: (value: string) => ({ const: value }),
  },
}

test('AgentRoleToolExecutor lists, reads, validates, and gates role updates behind explicit approval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-role-tools-'))
  try {
    const service = new AgentRoleService({ stateDir: dir })
    await service.refresh()

    const events: RoleApprovalChangedEvent[] = []
    const coordinator = new RoleUpdateApprovalCoordinator(service, {
      timeoutMs: 10_000,
      onChanged: (event) => events.push(event),
    })
    const executor = new AgentRoleToolExecutor(service, coordinator)

    // 1. agent_role_list returns metadata summaries without full instructions.
    const listed = await executor.execute({
      sessionId: 'sess-1',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.LIST,
      args: {},
    })
    assert.equal(listed.ok, true)
    const roles = listed.roles as Array<Record<string, unknown>>
    assert.equal(roles.length, 3)
    assert.equal('instructions' in roles[0]!, false)

    // 2. agent_role_get returns full role including instructions.
    const got = await executor.execute({
      sessionId: 'sess-1',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.GET,
      args: { slug: 'reviewer' },
    })
    assert.equal(got.ok, true)
    assert.equal((got.role as AgentRole).slug, 'reviewer')
    assert.match((got.role as AgentRole).instructions, /代码审查官/u)

    // 3. Invalid inputs and no-op updates never trigger an approval popup.
    const missing = await executor.execute({
      sessionId: 'sess-1',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'non-existent', name: 'Ghost' },
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.errorCode, 'ROLE_NOT_FOUND')
    assert.equal(events.length, 0)

    const empty = await executor.execute({
      sessionId: 'sess-1',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'reviewer' },
    })
    assert.equal(empty.ok, false)
    assert.equal(empty.errorCode, 'ROLE_UPDATE_EMPTY')
    assert.equal(events.length, 0)

    const invalid = await executor.execute({
      sessionId: 'sess-1',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'reviewer', accentColor: 'neon-pink' },
    })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.errorCode, 'ROLE_INVALID_INPUT')
    assert.equal(events.length, 0)

    const currentReviewer = got.role as AgentRole
    const noop = await executor.execute({
      sessionId: 'sess-1',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'reviewer', name: currentReviewer.name },
    })
    assert.equal(noop.ok, true)
    assert.equal(noop.unchanged, true)
    assert.equal(events.length, 0)

    // 4. Valid update pauses pending user approval and does NOT mutate disk until approved.
    const initialRevision = coordinator.currentRevision
    const watchPromise = coordinator.waitForChange({ sinceRevision: initialRevision, waitMs: 5_000 })

    const updatePromise = executor.execute({
      sessionId: 'sess-1',
      adapterId: 'codex',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: {
        slug: 'reviewer',
        name: '首席代码审查官',
        instructions: '# 首席代码审查官\n\n- 严格检查安全与兼容性边界。',
        reason: '根据用户要求升级审查标准',
      },
    })

    const watched = await watchPromise
    assert.equal(watched.requests.length, 1)
    assert.ok(watched.revision > initialRevision)
    const pending = watched.requests[0]!
    assert.equal(pending.slug, 'reviewer')
    assert.equal(pending.adapterId, 'codex')
    assert.equal(pending.reason, '根据用户要求升级审查标准')
    assert.deepEqual(pending.changes.map((c) => c.field), ['name', 'instructions'])

    // Verify disk still holds the old role before approval.
    assert.equal((await service.get('reviewer'))?.name, currentReviewer.name)

    // Approve and verify persistence.
    const resolved = await coordinator.resolve({ requestId: pending.requestId, decision: 'approve' })
    assert.equal(resolved.resolved, true)
    assert.equal(resolved.status, 'approved')
    assert.equal(resolved.role?.name, '首席代码审查官')

    const updateResult = await updatePromise
    assert.equal(updateResult.ok, true)
    assert.equal(updateResult.approved, true)
    assert.equal((await service.get('reviewer'))?.name, '首席代码审查官')
    assert.equal(coordinator.listPending().length, 0)

    // 5. Rejecting prevents disk mutation and reports ROLE_UPDATE_REJECTED.
    const rejectPromise = executor.execute({
      sessionId: 'sess-1',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'reviewer', description: 'Should never be saved' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const rejectReq = coordinator.listPending()[0]!
    assert.ok(rejectReq)
    const rejected = await coordinator.resolve({ requestId: rejectReq.requestId, decision: 'reject', note: '暂不需要修改' })
    assert.equal(rejected.status, 'rejected')
    const rejectResult = await rejectPromise
    assert.equal(rejectResult.ok, false)
    assert.equal(rejectResult.errorCode, 'ROLE_UPDATE_REJECTED')
    assert.match(String(rejectResult.message), /暂不需要修改/u)
    assert.notEqual((await service.get('reviewer'))?.description, 'Should never be saved')

    coordinator.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RoleUpdateApprovalCoordinator handles abort cancellation, timeout, and concurrent edit conflicts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-role-approval-edge-'))
  try {
    const service = new AgentRoleService({ stateDir: dir })
    await service.refresh()

    // Abort cancellation
    const coord = new RoleUpdateApprovalCoordinator(service, { timeoutMs: 5_000 })
    const executor = new AgentRoleToolExecutor(service, coord)
    const abortController = new AbortController()
    const abortedPromise = executor.execute({
      sessionId: 's-abort',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'lead', name: 'Aborted Name' },
      signal: abortController.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(coord.listPending().length, 1)
    abortController.abort()
    const abortedResult = await abortedPromise
    assert.equal(abortedResult.ok, false)
    assert.equal(abortedResult.errorCode, 'ROLE_UPDATE_CANCELLED')
    assert.equal(coord.listPending().length, 0)

    // Concurrent modification conflict
    const conflictPromise = executor.execute({
      sessionId: 's-conflict',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'lead', name: 'Stale Proposal' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const pendingConflict = coord.listPending()[0]!
    const currentLead = (await service.get('lead'))!
    await new Promise((resolve) => setTimeout(resolve, 5))
    await service.save({
      slug: currentLead.slug,
      name: 'Manual Concurrent Edit',
      description: currentLead.description,
      avatar: currentLead.avatar,
      accentColor: currentLead.accentColor,
      adapterId: currentLead.adapterId,
      instructions: currentLead.instructions,
    })
    await assert.rejects(
      () => coord.resolve({ requestId: pendingConflict.requestId, decision: 'approve' }),
      /modified while waiting for approval/u,
    )
    const conflictResult = await conflictPromise
    assert.equal(conflictResult.ok, false)
    assert.equal(conflictResult.errorCode, 'ROLE_UPDATE_CONFLICT')
    assert.equal((await service.get('lead'))?.name, 'Manual Concurrent Edit')
    coord.dispose()

    // Timeout expiry
    const shortCoord = new RoleUpdateApprovalCoordinator(service, { timeoutMs: 40 })
    const shortExec = new AgentRoleToolExecutor(service, shortCoord)
    const timedOut = await shortExec.execute({
      sessionId: 's-timeout',
      adapterId: 'dsh',
      toolName: AGENT_ROLE_TOOL_NAMES.UPDATE,
      args: { slug: 'lead', description: 'Timed out update' },
    })
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.errorCode, 'ROLE_UPDATE_TIMEOUT')
    assert.equal(shortCoord.listPending().length, 0)
    shortCoord.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createAgentRolesFeature registers native tools, CLI bridge, owner-gated approval RPC, and cleans up on stop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-role-feature-'))
  try {
    const rpc = new CodingNsRpcTable()
    const service = new AgentRoleService({ stateDir: dir })
    const registeredNativeTools = new Map<string, Record<string, unknown>>()
    let disposedCount = 0
    const ownerPeer = { principal: { kind: 'owner' } }
    const guestPeer = { principal: { kind: 'session' } }

    const fakeDshContext = {
      connection: {
        browserPeer: ownerPeer,
      },
      inject: (services: readonly string[], callback: (scoped: Record<string, unknown>) => unknown) => {
        if (services.includes('tools')) {
          callback({
            tools: {
              register: (definition: Record<string, unknown>) => {
                const name = String(definition.name)
                registeredNativeTools.set(name, definition)
                return () => {
                  disposedCount += 1
                  registeredNativeTools.delete(name)
                }
              },
            },
          })
        }
        return { dispose: () => undefined }
      },
    }

    const services = { rpc, agentRoles: service, dshContext: fakeDshContext } as unknown as CodingNsHostServices
    const registry = new FeatureRegistry<CodingNsHostServices>(services)
    registry.register(createAgentRolesFeature({ service }))
    await registry.reconcile(['agentRoles'])
    try {
      assert.deepEqual([...registeredNativeTools.keys()].sort(), [
        AGENT_ROLE_TOOL_NAMES.GET,
        AGENT_ROLE_TOOL_NAMES.LIST,
        AGENT_ROLE_TOOL_NAMES.UPDATE,
      ])
      assert.ok(getAgentRoleBridge() !== undefined)

      // Execute native agent_role_update tool and resolve via RPC.
      const updateTool = registeredNativeTools.get(AGENT_ROLE_TOOL_NAMES.UPDATE) as {
        execute: (input: unknown, exec: { agent?: unknown; signal?: AbortSignal }) => Promise<Record<string, unknown>>
      }
      const nativeUpdate = updateTool.execute(
        { slug: 'researcher', description: '深度源码与架构调研员' },
        { agent: { id: 'native-sess-1', session: { id: 'native-sess-1' } } },
      )
      await new Promise((resolve) => setTimeout(resolve, 15))

      const pendingTarget = rpc.resolve('roles/approval/pending')!
      const pendingRes = await pendingTarget.handler(pendingTarget.action, {}) as { requests: RoleUpdateApprovalRequest[] }
      assert.equal(pendingRes.requests.length, 1)
      const requestId = pendingRes.requests[0]!.requestId

      const resolveTarget = rpc.resolve('roles/approval/resolve')!
      // Non-owner peer must be rejected.
      await assert.rejects(
        () => resolveTarget.handler(resolveTarget.action, { requestId, decision: 'approve' }, { peer: guestPeer }),
        /Host owner/u,
      )

      // Approve via RPC (owner peer).
      const approved = await resolveTarget.handler(resolveTarget.action, { requestId, decision: 'approve' }, { peer: ownerPeer }) as { status: string }
      assert.equal(approved.status, 'approved')
      const nativeResult = await nativeUpdate
      assert.equal(nativeResult.ok, true)
      assert.equal((await service.get('researcher'))?.description, '深度源码与架构调研员')
    } finally {
      // Stopping feature unregisters native tools and clears bridge.
      await registry.reconcile([])
    }
    assert.equal(registeredNativeTools.size, 0)
    assert.equal(disposedCount, 3)
    assert.equal(getAgentRoleBridge(), undefined)
  } finally {
    setAgentRoleBridge(undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('CLI bridge server, injections, Pi extension, and Command Code mod expose agent_role_* tools end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-role-bridge-'))
  let bridgeServer: Awaited<ReturnType<typeof startSubagentBridgeServer>> | undefined
  const previousEnv = { ...process.env }
  try {
    const service = new AgentRoleService({ stateDir: dir })
    await service.refresh()
    const coordinator = new RoleUpdateApprovalCoordinator(service, { timeoutMs: 10_000 })
    const executor = new AgentRoleToolExecutor(service, coordinator)
    setAgentRoleBridge(executor)

    bridgeServer = await startSubagentBridgeServer({
      dispatch: async () => ({ ok: true, text: 'ok' }),
      subagentEnabled: false,
    })
    setSubagentBridge(bridgeServer.runtime)

    // Verify injections enable CODINGNS_AGENT_ROLES_ENABLED even when subagent bridge is disabled.
    assert.equal(agentRoleBridgeActive('sess-bridge'), true)
    assert.ok(commandCodeBridgeArgs('sess-bridge').includes('--mod'))
    assert.match(claudeBridgeArgs('sess-bridge', 'claude-code').join(' '), /mcp__codingns__agent_role_update/u)
    assert.match(codexBridgeDeveloperInstructions('sess-bridge') ?? '', /codingns\.agent_role_update/u)
    assert.match(piBridgeArgs('sess-bridge').join(' '), /agent_role_update/u)
    const acpServers = acpBridgeMcpServers('sess-bridge', 'gemini')
    assert.equal(acpServers.length, 1)

    // Direct HTTP call to /v1/roles (list + gated update).
    const unauth = await fetch(`${bridgeServer.runtime.baseUrl}/v1/roles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-bridge', toolName: 'agent_role_list', args: {} }),
    })
    assert.equal(unauth.status, 401)

    const listResp = await fetch(`${bridgeServer.runtime.baseUrl}/v1/roles`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridgeServer.runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: 'sess-bridge', adapterId: 'codex', toolName: 'agent_role_list', args: {} }),
    })
    assert.equal(listResp.status, 200)
    const listJson = await listResp.json() as { ok: boolean; count: number }
    assert.equal(listJson.ok, true)
    assert.equal(listJson.count, 3)

    // Pi extension registers and calls agent_role_get over /v1/roles.
    const piTools = new Map<string, { execute: (id: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>()
    createPiBridgeExtension(
      {
        registerTool: (tool) => {
          piTools.set(tool.name, tool as never)
        },
      },
      MOCK_TYPEBOX,
      {
        environment: {
          CODINGNS_AGENT_ROLES_ENABLED: '1',
          CODINGNS_BRIDGE_URL: bridgeServer.runtime.baseUrl,
          CODINGNS_BRIDGE_TOKEN: bridgeServer.runtime.token,
          CODINGNS_DSH_SESSION_ID: 'sess-pi',
          CODINGNS_ADAPTER_ID: 'pi',
        },
      },
    )
    assert.ok(piTools.has('agent_role_list'))
    assert.ok(piTools.has('agent_role_get'))
    assert.ok(piTools.has('agent_role_update'))
    const piGet = await piTools.get('agent_role_get')!.execute('call-1', { slug: 'lead' })
    assert.equal(piGet.isError, undefined)
    assert.match(piGet.content[0]!.text, /总控工程师/u)

    // Command Code mod registers and calls agent_role_list over /v1/roles.
    process.env.CODINGNS_AGENT_ROLES_ENABLED = '1'
    process.env.CODINGNS_BRIDGE_URL = bridgeServer.runtime.baseUrl
    process.env.CODINGNS_BRIDGE_TOKEN = bridgeServer.runtime.token
    process.env.CODINGNS_DSH_SESSION_ID = 'sess-cc'
    process.env.CODINGNS_ADAPTER_ID = 'command-code'
    delete process.env.CODINGNS_SUBAGENT_BRIDGE
    delete process.env.CODINGNS_DISABLE_NATIVE_AGENT
    const modTools = new Map<string, { run: (ctx: { input: unknown }) => Promise<{ ok: boolean; content?: readonly { text: string }[] }> }>()
    codingNsSubagentMod({
      addTool: (tool) => { modTools.set(tool.schema.name, tool) },
      hooks: () => undefined,
    })
    assert.ok(modTools.has('agent_role_list'))
    assert.ok(modTools.has('agent_role_get'))
    assert.ok(modTools.has('agent_role_update'))
    const ccList = await modTools.get('agent_role_list')!.run({ input: {} })
    assert.equal(ccList.ok, true)
    assert.match(ccList.content?.[0]?.text ?? '', /"count":3/u)

    // MCP stdio entry exposes agent_role_* tools and routes agent_role_list over /v1/roles.
    const mcpChild = spawn(process.execPath, [bridgeMcpEntryPath()], {
      env: {
        ...previousEnv,
        CODINGNS_AGENT_ROLES_ENABLED: '1',
        CODINGNS_BRIDGE_URL: bridgeServer.runtime.baseUrl,
        CODINGNS_BRIDGE_TOKEN: bridgeServer.runtime.token,
        CODINGNS_DSH_SESSION_ID: 'sess-mcp',
        CODINGNS_ADAPTER_ID: 'codex',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    try {
      const mcpLines: Array<Record<string, unknown>> = []
      let mcpBuf = ''
      mcpChild.stdout.setEncoding('utf8')
      const waitMessage = (expectedId: number): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const existing = mcpLines.find((m) => m.id === expectedId)
          if (existing) return resolve(existing)
          const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP response ${expectedId}`)), 5_000)
          const onData = (chunk: string): void => {
            mcpBuf += chunk
            let idx = mcpBuf.indexOf('\n')
            while (idx >= 0) {
              const line = mcpBuf.slice(0, idx).trim()
              mcpBuf = mcpBuf.slice(idx + 1)
              if (line !== '') {
                const parsed = JSON.parse(line) as Record<string, unknown>
                mcpLines.push(parsed)
                if (parsed.id === expectedId) {
                  clearTimeout(timer)
                  mcpChild.stdout.off('data', onData)
                  resolve(parsed)
                  return
                }
              }
              idx = mcpBuf.indexOf('\n')
            }
          }
          mcpChild.stdout.on('data', onData)
        })

      mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
      const listedMcp = await waitMessage(1)
      const mcpTools = ((listedMcp.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name)
      assert.deepEqual(mcpTools, ['agent_role_list', 'agent_role_get', 'agent_role_update'])

      mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_role_list', arguments: {} } })}\n`)
      const calledMcp = await waitMessage(2)
      const callResult = calledMcp.result as { content?: Array<{ text: string }>; isError?: boolean }
      assert.notEqual(callResult.isError, true)
      assert.match(callResult.content?.[0]?.text ?? '', /"count":3/u)
    } finally {
      mcpChild.kill()
    }

    coordinator.dispose()
  } finally {
    setAgentRoleBridge(undefined)
    setSubagentBridge(undefined)
    for (const key of Object.keys(process.env)) {
      if (!(key in previousEnv)) delete process.env[key]
    }
    Object.assign(process.env, previousEnv)
    await bridgeServer?.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('RoleApprovalClientCoordinator and RoleApprovalModal display diffs and submit decisions', async () => {
  const sampleBefore: AgentRole = {
    slug: 'reviewer',
    name: '代码审查官',
    description: '旧简介',
    avatar: 'builtin:reviewer',
    accentColor: 'sage',
    adapterId: 'codex',
    instructions: '# 旧指令',
    updatedAt: '2026-12-12T00:00:00.000Z',
  }
  const sampleAfter: AgentRole = {
    ...sampleBefore,
    name: '安全审查官',
    avatar: 'builtin:security',
    instructions: '# 新指令\n- 重点审计权限',
  }
  const sampleRequest: RoleUpdateApprovalRequest = {
    requestId: 'req-123',
    slug: 'reviewer',
    sessionId: 'sess-ui',
    adapterId: 'codex',
    reason: '增加安全审计职责',
    before: sampleBefore,
    after: sampleAfter,
    changes: [
      { field: 'name', before: '代码审查官', after: '安全审查官' },
      { field: 'avatar', before: 'builtin:reviewer', after: 'builtin:security' },
      { field: 'instructions', before: '# 旧指令', after: '# 新指令\n- 重点审计权限' },
    ],
    createdAt: '2026-12-12T00:00:00.000Z',
    expiresAt: '2026-12-12T00:04:00.000Z',
  }

  const zhTranslator = resolveCodingNsTranslator()
  const locale = {
    getSnapshot: () => ({ active: 'zh-CN', revision: 1 }),
    subscribe: () => () => undefined,
    bind: () => zhTranslator,
    register: () => () => undefined,
  } as unknown as CodingNsLocale
  const markup = renderToStaticMarkup(createElement(RoleApprovalModal, {
    request: sampleRequest,
    queueLength: 2,
    submitting: false,
    error: null,
    locale,
    onDecision: () => undefined,
  }))
  assert.match(markup, /允许 Agent 更新角色配置/u)
  assert.match(markup, /待确认 1 \/ 2/u)
  assert.match(markup, /增加安全审计职责/u)
  assert.match(markup, /安全审查官/u)
  assert.match(markup, /重点审计权限/u)
  assert.match(markup, /允许修改/u)
  assert.match(markup, /拒绝/u)

  const rpcCalls: Array<{ method: string; payload: unknown }> = []
  const fakeRpc = {
    call: async (_channel: string, method: string, payload: unknown) => {
      rpcCalls.push({ method, payload })
      if (method === 'roles/approval/resolve') {
        return { ok: true, value: { resolved: true, status: 'approved', role: sampleAfter } }
      }
      if (method === 'roles/list') {
        return { ok: true, value: { roles: [sampleAfter], diagnostics: [], directory: '/tmp/roles', revision: 2 } }
      }
      return { ok: true, value: { requests: [], revision: 1 } }
    },
  }

  const coordinator = new RoleApprovalClientCoordinator(fakeRpc, locale)
  coordinator.applyEvent({ type: 'requested', requestId: 'req-123', request: sampleRequest })
  assert.equal(coordinator.getState().queue.length, 1)

  await coordinator.decide('req-123', 'approve')
  assert.equal(coordinator.getState().queue.length, 0)
  assert.ok(rpcCalls.some((call) => call.method === 'roles/approval/resolve'))
  coordinator.dispose()
})
