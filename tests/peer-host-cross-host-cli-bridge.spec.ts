import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ALL_PEER_WORKSPACE_TOOL_NAMES,
  CLAUDE_LOCAL_WORKSPACE_DISALLOWED_TOOLS,
  PEER_WORKSPACE_TOOL_NAMES,
  type CrossHostAgentSessionMeta,
} from '../src/shared/contracts/cross-host-agent.js'
import { startSubagentBridgeServer } from '../src/host/cli-bridge/bridge-server.js'
import { setSubagentBridge } from '../src/host/cli-bridge/bridge-holder.js'
import { setPeerWorkspaceBridge } from '../src/host/cli-bridge/peer-workspace-bridge-holder.js'
import {
  claudeBridgeArgs,
  codexBridgeDeveloperInstructions,
  commandCodeBridgeArgs,
  peerWorkspaceBridgeActive,
  piBridgeArgs,
} from '../src/host/cli-bridge/injections.js'
import { createPiBridgeExtension } from '../src/host/cli-bridge/pi-extension.js'

const CROSS_META: CrossHostAgentSessionMeta = {
  bindingId: 'bind-cli-1',
  sessionId: 'sess-cross-cli',
  scratchWorkspaceId: 'ws-scratch',
  scratchCwd: '/tmp/cross-scratch',
  workspaceHostId: 'peer-linux',
  workspaceHostLabel: 'Linux Dev',
  workspaceId: 'ws-linux',
  workspacePath: '/srv/linux-app',
  workspacePlatform: 'linux',
  relayMode: 'hub-direct',
  createdAt: 1,
}

test('cli-bridge exposes /v1/peer-workspace independently of subagentBridge and isolates injections strictly to cross-host sessions', async () => {
  const received: Array<{ sessionId: string; toolName: string; args: Record<string, unknown> }> = []
  const server = await startSubagentBridgeServer({
    subagentEnabled: false,
    dispatch: async () => ({ ok: false, text: 'disabled' }),
  })
  setSubagentBridge(server.runtime)
  setPeerWorkspaceBridge({
    getSessionMeta: (id) => (id === CROSS_META.sessionId ? CROSS_META : undefined),
    async execute(req) {
      received.push({ sessionId: req.sessionId, toolName: req.toolName, args: req.args })
      return { ok: true, data: { path: 'index.ts', content: 'hello' } }
    },
  })

  try {
    // Strictly per-session activation even when subagentBridge is disabled
    assert.equal(peerWorkspaceBridgeActive(CROSS_META.sessionId), true)
    assert.equal(peerWorkspaceBridgeActive('sess-normal-local'), false)

    // Claude args: injects MCP config, allowedTools with all 8 peer_workspace_*, disallowedTools with local fs/bash
    const claudeCross = claudeBridgeArgs(CROSS_META.sessionId, 'claude-code')
    const allowedIndex = claudeCross.indexOf('--allowedTools')
    assert.ok(allowedIndex >= 0)
    const allowedList = claudeCross[allowedIndex + 1]!.split(',')
    for (const tool of ALL_PEER_WORKSPACE_TOOL_NAMES) {
      assert.ok(allowedList.includes(`mcp__codingns__${tool}`), `Missing allowed tool ${tool}`)
    }
    const disallowedIndex = claudeCross.indexOf('--disallowedTools')
    assert.ok(disallowedIndex >= 0)
    for (const blocked of CLAUDE_LOCAL_WORKSPACE_DISALLOWED_TOOLS) {
      assert.ok(claudeCross.includes(blocked), `Missing disallowed local tool ${blocked}`)
    }
    // Normal local session gets zero Claude cross-host args when subagentBridge is off
    assert.deepEqual(claudeBridgeArgs('sess-normal-local', 'claude-code'), [])

    // Codex developer instructions
    const codexCross = codexBridgeDeveloperInstructions(CROSS_META.sessionId)
    assert.ok(codexCross !== undefined && codexCross.includes('Linux Dev') && codexCross.includes('codingns.peer_workspace_*'))
    assert.equal(codexBridgeDeveloperInstructions('sess-normal-local'), undefined)

    // Pi & Command Code args
    assert.ok(piBridgeArgs(CROSS_META.sessionId).includes('--extension'))
    assert.deepEqual(piBridgeArgs('sess-normal-local'), [])
    assert.ok(commandCodeBridgeArgs(CROSS_META.sessionId).includes('--mod'))
    assert.deepEqual(commandCodeBridgeArgs('sess-normal-local'), [])

    // Live HTTP call to /v1/peer-workspace succeeds with bearer token and rejects invalid tool name
    const response = await fetch(`${server.runtime.baseUrl}/v1/peer-workspace`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${server.runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: CROSS_META.sessionId,
        adapterId: 'codex',
        toolName: PEER_WORKSPACE_TOOL_NAMES.READ,
        args: { path: 'index.ts' },
      }),
    })
    assert.equal(response.status, 200)
    const json = await response.json() as { ok: boolean; data?: { content?: string } }
    assert.equal(json.ok, true)
    assert.equal(json.data?.content, 'hello')
    assert.equal(received.length, 1)

    const badTool = await fetch(`${server.runtime.baseUrl}/v1/peer-workspace`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${server.runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: CROSS_META.sessionId,
        toolName: 'not_a_real_tool',
        args: {},
      }),
    })
    assert.equal(badTool.status, 400)

    // Pi extension registers all 8 peer_workspace_* tools when CODINGNS_PEER_WORKSPACE_ENABLED=1
    const piRegistered: string[] = []
    createPiBridgeExtension(
      {
        registerTool(tool) { piRegistered.push(tool.name) },
      },
      {
        Type: {
          Object: () => ({}),
          String: () => ({}),
          Number: () => ({}),
          Integer: () => ({}),
          Boolean: () => ({}),
          Array: () => ({}),
          Optional: (x) => x,
          Union: () => ({}),
          Literal: (v) => v,
        },
      },
      {
        environment: {
          CODINGNS_PEER_WORKSPACE_ENABLED: '1',
          CODINGNS_BRIDGE_URL: server.runtime.baseUrl,
          CODINGNS_BRIDGE_TOKEN: server.runtime.token,
          CODINGNS_DSH_SESSION_ID: CROSS_META.sessionId,
          CODINGNS_ADAPTER_ID: 'pi',
        },
      },
    )
    for (const tool of ALL_PEER_WORKSPACE_TOOL_NAMES) {
      assert.ok(piRegistered.includes(tool), `Pi extension missing ${tool}`)
    }
    assert.equal(piRegistered.includes('agent_subagent'), false)
  } finally {
    setPeerWorkspaceBridge(undefined)
    setSubagentBridge(undefined)
    await server.close()
  }
})
