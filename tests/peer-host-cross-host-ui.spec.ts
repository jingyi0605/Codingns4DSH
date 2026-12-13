import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import type { CrossHostAgentHostOption, CrossHostSessionBinding } from '../src/shared/contracts/cross-host-agent.js'
import {
  clearAgentMenuReopen,
  markAgentMenuReopen,
  registerCrossHostAgentSwitcher,
  shouldReopenAgentMenu,
  useCrossHostAgentHost,
  type CrossHostAgentHostState,
} from '../src/client/cross-host-agent-selector.js'
import { AgentSlot } from '../src/client/cli-slots.js'
import {
  isCrossHostBlankSession,
  resetCrossHostClientStores,
  setCrossHostAgentHosts,
  setCrossHostBindings,
} from '../src/client/cross-host-bindings-store.js'
import { refreshPeerHostNativeSessions } from '../src/client/peer-host-native-store-projection.js'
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

function renderHostState(sessionId: string): ReturnType<typeof JSON.parse> {
  const Probe = (): ReturnType<typeof createElement> => {
    const state = useCrossHostAgentHost(sessionId, locale)
    return createElement('pre', null, JSON.stringify(state === null ? null : { ...state, select: undefined }))
  }
  const html = renderToStaticMarkup(createElement(Probe))
  return JSON.parse(html.replace(/^<pre>/u, '').replace(/<\/pre>$/u, '').replace(/&quot;/gu, '"'))
}

test('useCrossHostAgentHost stays null for single-host users and reports host, color and choices for multi-host users', () => {
  resetCrossHostClientStores()
  const noopManagement = {
    async createCrossHostSession(): Promise<CrossHostSessionBinding> {
      throw new Error('unexpected')
    },
  }
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: noopManagement,
    resolveWorkspaceForSession: (sessionId) => sessionId === 'sess-1'
      ? { workspaceHostId: 'local', workspaceId: 'ws-local' }
      : { workspaceHostId: 'peer-1', workspaceId: 'ws-p1' },
  })

  try {
    // 1. Single-host (only local host): no heading, no color
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
    ])
    assert.equal(renderHostState('sess-1'), null)

    // 2. Multi-host: local session reports local host, remote session reports the Peerhost color
    const hosts: readonly CrossHostAgentHostOption[] = [
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', color: '#10b981', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-old', displayName: 'Old Box', status: 'ready', supportsCrossHost: false },
    ]
    setCrossHostAgentHosts(hosts)
    const localState = renderHostState('sess-1')
    assert.equal(localState.currentHostId, 'local')
    assert.equal(localState.remote, false)
    assert.equal(localState.canSwitch, true)
    assert.deepEqual(localState.choices.map((item: { hostId: string; disabled: boolean }) => [item.hostId, item.disabled]), [
      ['local', true],
      ['peer-1', false],
      ['peer-old', true],
    ])

    const remoteSessionId = createVirtualSessionId('peer-1', 'remote-blank')
    const remoteState = renderHostState(remoteSessionId)
    assert.equal(remoteState.currentHostId, 'peer-1')
    assert.equal(remoteState.currentName, 'Linux Dev')
    assert.equal(remoteState.color, '#10b981')
    assert.equal(remoteState.remote, true)

    // 3. Cross-host binding: the Agent runs locally while the workspace lives on the Peerhost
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
    const boundState = renderHostState('local-cross-1')
    assert.equal(boundState.currentHostId, 'local')
    assert.equal(boundState.remote, false)

    // 4. Without a registered switcher there is nothing to show
    disposeSwitcher()
    assert.equal(renderHostState('sess-1'), null)
  } finally {
    disposeSwitcher()
    resetCrossHostClientStores()
  }
})

test('AgentSlot shows the adapter name in the Peerhost color when the Agent runs on a Peerhost', () => {
  resetCrossHostClientStores()
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { appendChild: () => undefined },
    },
  })
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession(): Promise<CrossHostSessionBinding> { throw new Error('unexpected') } },
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', color: '#10b981', status: 'ready', supportsCrossHost: true },
    ])
    const rpc = { call: async () => ({ ok: false, error: { code: 'E', message: 'stub' } }) }
    const render = (sessionId: string): string => renderToStaticMarkup(createElement(AgentSlot, {
      sessionId,
      rpc: rpc as never,
      locale: locale as never,
      useSession: (selector: (value: never) => unknown) => selector({ sessionId, running: false } as never),
    } as never))

    const remoteHtml = render(createVirtualSessionId('peer-1', 'remote-blank'))
    assert.match(remoteHtml, /data-codingns-agent-host="peer-1"/)
    assert.match(remoteHtml, /codingns4dsh-agent-label" style="[^"]*color:#10b981/)
    // 窄屏名称收起后，Peerhost 会话的按钮变成「主机名 + 适配器图标」一体胶囊：
    // 按钮带远程标记与主机配色变量，第一个子元素是主机名，排在适配器图标左侧。
    assert.match(remoteHtml, /class="codingns4dsh-agent-trigger"[^>]*data-agent-host-remote="true"[^>]*style="[^"]*--codingns4dsh-agent-host-color:#10b981[^"]*"><span class="codingns4dsh-agent-host-chip" aria-hidden="true" style="[^"]*">Linux Dev<\/span>/)
    assert.match(remoteHtml, /aria-label="[^"]*Linux Dev/)

    // 本机会话只保留适配器图标，不显示主机名，也不套胶囊。
    const localHtml = render('sess-local')
    assert.match(localHtml, /data-codingns-agent-host="local"/)
    assert.doesNotMatch(localHtml, /codingns4dsh-agent-label" style="[^"]*color:/)
    assert.doesNotMatch(localHtml, /codingns4dsh-agent-host-chip|data-agent-host-remote|--codingns4dsh-agent-host-color/)

    // 只有本机一台主机时同样不显示，单机用户界面保持原样。
    setCrossHostAgentHosts([{ hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true }])
    assert.doesNotMatch(render('sess-local'), /codingns4dsh-agent-host-chip/)
  } finally {
    disposeSwitcher()
    resetCrossHostClientStores()
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', originalDocument)
  }
})

test('切换 Peerhost 会在目标会话打上「重新展开 Agent 下拉」标记并跳转，用户关闭后标记失效', async () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const created: CrossHostSessionBinding = {
    bindingId: 'b-new',
    agentHostId: 'peer-1',
    agentSessionId: 'agent-sess',
    agentScratchWorkspaceId: 'scratch',
    agentScratchCwd: '/tmp/scratch',
    uiSessionId: createVirtualSessionId('peer-1', 'agent-sess'),
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: '/srv/app',
    workspacePlatform: 'linux',
    workspaceAnchorSessionId: 'anchor',
    createdAt: 1,
    updatedAt: 1,
  }
  const requests: unknown[] = []
  const navigated: string[] = []
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession(input) { requests.push(input); return created } },
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
    onNavigateSession: (id) => { navigated.push(id) },
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost('sess-1', locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    assert.ok(captured !== null)
    await (captured as CrossHostAgentHostState).select('peer-1')

    assert.equal(requests.length, 1)
    assert.deepEqual(navigated, [created.uiSessionId])
    assert.equal(isCrossHostBlankSession(created.uiSessionId), true)
    assert.equal(shouldReopenAgentMenu(created.uiSessionId), true)
    assert.equal(shouldReopenAgentMenu('sess-1'), false)
    clearAgentMenuReopen()
    assert.equal(shouldReopenAgentMenu(created.uiSessionId), false)
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
  }
})

test('switching PeerHost forces native session refresh past cooldown and navigates via uiWorkspace.openSession', async () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const created: CrossHostSessionBinding = {
    bindingId: 'b-open-native',
    agentHostId: 'peer-1',
    agentSessionId: 'agent-sess-native',
    agentScratchWorkspaceId: 'scratch-native',
    agentScratchCwd: '/tmp/scratch-native',
    uiSessionId: createVirtualSessionId('peer-1', 'agent-sess-native'),
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: '/srv/app',
    workspacePlatform: 'linux',
    workspaceAnchorSessionId: 'anchor',
    createdAt: 1,
    updatedAt: 1,
  }
  let refreshCalls = 0
  let knownIds: string[] = ['sess-1']
  const opened: string[] = []
  const fakeUiContext = {
    get(name: string): unknown {
      if (name === 'sessions') {
        return {
          list: {
            getSnapshot: () => ({
              ids: knownIds,
              byId: Object.fromEntries(knownIds.map((id) => [id, { id, blank: true }])),
            }),
            subscribe: () => () => undefined,
          },
          async refresh(): Promise<void> {
            refreshCalls += 1
            // Simulate a coalesced stale refresh on the 2nd call; the 3rd follow-up pull brings in the new session.
            if (refreshCalls >= 3) knownIds = ['sess-1', created.uiSessionId]
          },
        }
      }
      if (name === 'uiWorkspace') {
        return {
          openSession(target: string): void {
            // Mirror DSH sessions.retain precondition: target must already be in sessions.list.
            assert.ok(knownIds.includes(target), `expected ${target} to be refreshed before openSession`)
            opened.push(target)
          },
        }
      }
      return undefined
    },
  }
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession() { return created } },
    uiContext: fakeUiContext,
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    // Prime the 5-second throttle before switching hosts.
    await refreshPeerHostNativeSessions(fakeUiContext as never)
    assert.equal(refreshCalls, 1)

    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost('sess-1', locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    assert.ok(captured !== null)
    await (captured as CrossHostAgentHostState).select('peer-1')

    assert.equal(refreshCalls, 3)
    assert.deepEqual(opened, [created.uiSessionId])
    assert.equal(isCrossHostBlankSession(created.uiSessionId), true)
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
  }
})

test('带重新展开标记的会话直接展开 Agent 下拉：标题右侧是主机按钮，新会话的 Agent 目录到达前显示加载中', () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { appendChild: () => undefined },
    },
  })
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession(): Promise<CrossHostSessionBinding> { throw new Error('unexpected') } },
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', color: '#10b981', status: 'ready', supportsCrossHost: true },
    ])
    const sessionId = createVirtualSessionId('peer-1', 'fresh')
    markAgentMenuReopen(sessionId)
    const rpc = { call: async () => ({ ok: false, error: { code: 'E', message: 'stub' } }) }
    const html = renderToStaticMarkup(createElement(AgentSlot, {
      sessionId,
      rpc: rpc as never,
      locale: locale as never,
      useSession: (selector: (value: never) => unknown) => selector({ sessionId, blank: true, running: false } as never),
    } as never))

    assert.match(html, /role="menu"/)
    assert.match(html, /<button[^>]*data-codingns-cross-host-heading="peer-1"[^>]*>/)
    assert.match(html, /color:#10b981[^>]*>Linux Dev/)
    assert.match(html, /正在加载 Agent…/)
    // 主机弹层默认收起，列表只在点击主机按钮后弹出。
    assert.doesNotMatch(html, /data-codingns-cross-host-popover/)
    assert.doesNotMatch(html, /data-cross-host-option/)
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', originalDocument)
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
