import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import type { CrossHostAgentHostOption, CrossHostSessionBinding } from '../src/shared/contracts/cross-host-agent.js'
import { CrossHostAgentHostSelector } from '../src/client/cross-host-agent-selector.js'
import {
  resetCrossHostClientStores,
  setCrossHostAgentHosts,
  setCrossHostBindings,
} from '../src/client/cross-host-bindings-store.js'
import { resolveCodingNsTranslator, type CodingNsLocale } from '../src/client/locale.js'
import {
  PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE,
  startPeerHostWorkspaceTag,
} from '../src/client/peer-host-workspace-tag.js'

const zhTranslator = resolveCodingNsTranslator()
const locale: CodingNsLocale = {
  bind: () => zhTranslator,
  getSnapshot: () => 'zh-CN',
  subscribe: () => () => undefined,
} as unknown as CodingNsLocale

class MiniElement {
  readonly attributes = new Map<string, string>()
  readonly dataset: Record<string, string> = {}
  readonly style: Record<string, string> = {}
  readonly children: MiniElement[] = []
  parentElement: MiniElement | null = null
  textContent = ''
  title = ''
  isConnected = true

  readonly tagName: string
  constructor(tagName: string) {
    this.tagName = tagName
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  append(...nodes: MiniElement[]): void {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
  }

  remove(): void {
    if (this.parentElement === null) return
    const idx = this.parentElement.children.indexOf(this)
    if (idx >= 0) this.parentElement.children.splice(idx, 1)
    this.parentElement = null
  }

  matchesSelector(selector: string): boolean {
    if (selector === '[role="treeitem"][aria-selected]') {
      return this.getAttribute('role') === 'treeitem' && this.attributes.has('aria-selected')
    }
    if (selector === '[role="treeitem"][aria-expanded]') {
      return this.getAttribute('role') === 'treeitem' && this.attributes.has('aria-expanded')
    }
    const attrMatch = /^\[([a-z0-9-]+)\]$/iu.exec(selector)
    if (attrMatch !== null) return this.attributes.has(attrMatch[1]!)
    return false
  }

  querySelectorAll(selector: string): MiniElement[] {
    const found: MiniElement[] = []
    const walk = (node: MiniElement): void => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

test('CrossHostAgentHostSelector renders nothing for single-host users or locked same-host sessions, and renders selector/locked badge appropriately', () => {
  resetCrossHostClientStores()
  const noopManagement = {
    async createCrossHostSession(): Promise<CrossHostSessionBinding> {
      throw new Error('unexpected')
    },
  }

  try {
    // 1. Single-host (only local host): renders nothing
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
    ])
    const singleHtml = renderToStaticMarkup(createElement(CrossHostAgentHostSelector, {
      sessionId: 'sess-1',
      useSession: (sel) => sel({ sessionId: 'sess-1', blank: true }),
      locale,
      management: noopManagement,
      resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
    }))
    assert.equal(singleHtml, '')

    // 2. Multi-host available: blank session shows interactive Agent Host selector
    const hosts: readonly CrossHostAgentHostOption[] = [
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', color: '#10b981', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-old', displayName: 'Old Box', status: 'ready', supportsCrossHost: false },
    ]
    setCrossHostAgentHosts(hosts)
    const blankRemoteSessionId = createVirtualSessionId('peer-1', 'remote-blank')
    const blankHtml = renderToStaticMarkup(createElement(CrossHostAgentHostSelector, {
      sessionId: blankRemoteSessionId,
      useSession: (sel) => sel({ sessionId: blankRemoteSessionId, blank: true }),
      locale,
      management: noopManagement,
      resolveWorkspaceForSession: () => ({ workspaceHostId: 'peer-1', workspaceId: 'ws-p1' }),
    }))
    assert.match(blankHtml, /data-codingns-cross-host-selector="peer-1"/)
    assert.match(blankHtml, /Linux Dev/)

    // 3. Locked same-host session renders nothing
    const lockedSameHtml = renderToStaticMarkup(createElement(CrossHostAgentHostSelector, {
      sessionId: 'sess-1',
      useSession: (sel) => sel({ sessionId: 'sess-1', blank: false }),
      locale,
      management: noopManagement,
      resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
    }))
    assert.equal(lockedSameHtml, '')

    // 4. Locked cross-host session renders read-only Agent Host badge
    setCrossHostBindings([{
      bindingId: 'b-1',
      agentHostId: 'local',
      agentSessionId: 'local-cross-1',
      agentScratchWorkspaceId: 'scratch-1',
      agentScratchCwd: '/tmp/s1',
      uiSessionId: 'local-cross-1',
      workspaceHostId: 'peer-1',
      workspaceId: 'ws-p1',
      workspacePath: '/srv/app',
      workspacePlatform: 'linux',
      workspaceAnchorSessionId: 'anchor-p1',
      createdAt: 1,
      updatedAt: 1,
    }])
    const lockedCrossHtml = renderToStaticMarkup(createElement(CrossHostAgentHostSelector, {
      sessionId: 'local-cross-1',
      useSession: (sel) => sel({ sessionId: 'local-cross-1', blank: false }),
      locale,
      management: noopManagement,
    }))
    assert.match(lockedCrossHtml, /data-codingns-cross-host-badge="local"/)
    assert.match(lockedCrossHtml, /Agent: 本机/)
  } finally {
    resetCrossHostClientStores()
  }
})

test('startPeerHostWorkspaceTag injects and disposes cross-host Agent Host badges on sidebar session rows', async () => {
  resetCrossHostClientStores()
  const root = new MiniElement('body')
  const crossRow = new MiniElement('div')
  crossRow.setAttribute('role', 'treeitem')
  crossRow.setAttribute('aria-selected', 'false')
  crossRow.setAttribute('data-row-key', 'session:local-cross-1')
  const normalRow = new MiniElement('div')
  normalRow.setAttribute('role', 'treeitem')
  normalRow.setAttribute('aria-selected', 'false')
  normalRow.setAttribute('data-row-key', 'session:normal-1')
  root.append(crossRow, normalRow)

  const fakeDoc = {
    documentElement: null,
    createElement: (tag: string) => new MiniElement(tag),
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    querySelector: (selector: string) => root.querySelector(selector),
  } as unknown as Document

  const controller = startPeerHostWorkspaceTag({
    document: fakeDoc,
    locale,
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
    ])
    setCrossHostBindings([{
      bindingId: 'b-1',
      agentHostId: 'local',
      agentSessionId: 'local-cross-1',
      agentScratchWorkspaceId: 'scratch-1',
      agentScratchCwd: '/tmp/s1',
      uiSessionId: 'local-cross-1',
      workspaceHostId: 'peer-1',
      workspaceId: 'ws-p1',
      workspacePath: '/srv/app',
      workspacePlatform: 'linux',
      workspaceAnchorSessionId: 'anchor-p1',
      createdAt: 1,
      updatedAt: 1,
    }])
    await new Promise((r) => setTimeout(r, 10))
    const badge = crossRow.querySelector(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`)
    assert.ok(badge !== null)
    assert.equal(badge.textContent, '本机')
    assert.equal(normalRow.querySelector(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`), null)
  } finally {
    controller.dispose()
    resetCrossHostClientStores()
  }
  assert.equal(root.querySelector(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`), null)
})
