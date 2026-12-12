import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WorkspaceAnchorStore } from '../src/host/modules/peer-host/workspace-anchor-store.js'
import { createDshNativeSummarySource } from '../src/host/modules/peer-host/dsh-native-summary-source.js'
import type { DshNativeDispatch } from '../src/host/modules/peer-host/peer-host-native-dispatch.js'

test('WorkspaceAnchorStore deduplicates concurrent creation, persists across restarts, and self-heals deleted anchors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-anchor-'))
  try {
    const filePath = join(dir, 'peer-host-workspace-anchors.json')
    const liveSessions = new Set<string>()
    const archivedSessions = new Set<string>()
    let createCalls = 0

    const nativeDispatch: DshNativeDispatch = {
      async rpc(method, payload) {
        if (method === 'session/list') {
          return { items: [...liveSessions].map((sessionId) => ({ sessionId })) }
        }
        if (method === 'session/create') {
          createCalls += 1
          await new Promise((r) => setTimeout(r, 10))
          const sessionId = `anchor-session-${createCalls}`
          liveSessions.add(sessionId)
          return { sessionId }
        }
        if (method === 'workspace/archiveSession') {
          const req = ((payload as { args?: { request?: { sessionId?: string }; sessionId?: string } })?.args?.request)
            ?? (payload as { args?: { sessionId?: string } })?.args
          if (req?.sessionId) archivedSessions.add(req.sessionId)
          return { archived: true }
        }
        throw new Error(`unexpected rpc: ${method}`)
      },
      async stream() {
        throw new Error('unexpected stream')
      },
    }

    const store = new WorkspaceAnchorStore(filePath)
    const [first, second] = await Promise.all([
      store.ensureAnchor({ workspaceId: 'ws-1', resolveWorkspaceRoot: () => '/srv/repo', nativeDispatch }),
      store.ensureAnchor({ workspaceId: 'ws-1', resolveWorkspaceRoot: () => '/srv/repo', nativeDispatch }),
    ])
    assert.equal(createCalls, 1)
    assert.equal(first.workspaceAnchorSessionId, 'anchor-session-1')
    assert.equal(second.workspaceAnchorSessionId, 'anchor-session-1')
    assert.equal(archivedSessions.has('anchor-session-1'), true)
    assert.equal(store.isAnchorSession('anchor-session-1'), true)

    // Reload in a fresh store instance: reuses live persisted anchor.
    const reloaded = new WorkspaceAnchorStore(filePath)
    const reused = await reloaded.ensureAnchor({ workspaceId: 'ws-1', resolveWorkspaceRoot: () => '/srv/repo', nativeDispatch })
    assert.equal(reused.workspaceAnchorSessionId, 'anchor-session-1')
    assert.equal(createCalls, 1)

    // If the anchor session disappears from DSH, self-heal by creating a fresh anchor.
    liveSessions.delete('anchor-session-1')
    const healed = await reloaded.ensureAnchor({ workspaceId: 'ws-1', resolveWorkspaceRoot: () => '/srv/repo', nativeDispatch })
    assert.equal(healed.workspaceAnchorSessionId, 'anchor-session-2')
    assert.equal(createCalls, 2)
    assert.equal(reloaded.isAnchorSession('anchor-session-1'), false)
    assert.equal(reloaded.isAnchorSession('anchor-session-2'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createDshNativeSummarySource hides anchor sessions and scratch workspaces when filter is provided', async () => {
  const fakeCtx = {
    get(name: string) {
      if (name === 'workspaceRegistry') {
        return {
          list: () => [
            { id: 'ws-real', displayName: 'App', path: '/srv/app' },
            { id: 'ws-scratch', displayName: 'CrossHost Scratch', path: '/tmp/scratch' },
          ],
        }
      }
      return undefined
    },
  } as never
  const fakeSessions = {
    list: () => [],
    async listRemote() {
      return [
        { id: 'sess-normal', workspaceId: 'ws-real', title: 'Normal', status: 'idle', updatedAt: 10 },
        { id: 'sess-anchor', workspaceId: 'ws-real', title: '', status: 'idle', updatedAt: 5 },
        { id: 'sess-cross', workspaceId: 'ws-scratch', title: 'Cross', status: 'idle', updatedAt: 20 },
      ]
    },
  }
  const source = createDshNativeSummarySource(fakeCtx, fakeSessions, {
    isHiddenSession: (id) => id === 'sess-anchor',
    isHiddenWorkspace: (id) => id === 'ws-scratch',
  })
  const workspaces = await source.load()
  assert.equal(workspaces.length, 1)
  assert.equal(workspaces[0]!.workspaceId, 'ws-real')
  assert.deepEqual(workspaces[0]!.sessions.map((s) => s.sessionId), ['sess-normal'])
})
