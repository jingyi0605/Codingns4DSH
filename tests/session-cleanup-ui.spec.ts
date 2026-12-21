import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import test from 'node:test'
import { DEFAULT_CODINGNS_SETTINGS } from '../src/shared/contracts/config.js'
import { createSessionDeletionUiRefreshAdapter } from '../src/dsh-capabilities/client/session-deletion-adapter.js'
import * as sessionCleanupLocale from '../src/client/locales/sessionCleanup.js'
import type { CodingNsLocale } from '../src/client/locale.js'
import { WorkspaceSessionEnhancementPanel } from '../src/client/features/workspace-session-enhancement-panel.js'
import { formatBytes, SESSION_CLEANUP_DIALOG_CSS, SessionCleanupDialog } from '../src/client/session-cleanup-dialog.js'
import {
  WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE,
  findWorkspaceHeaderActionsContainer,
  startWorkspaceSessionCleanupDom,
} from '../src/client/workspace-session-cleanup-dom.js'
import type { FeaturePanelProps } from '../src/client/features/types.js'

function createTestLocale(localeCode: 'zh-CN' | 'en-US'): CodingNsLocale {
  const dict = localeCode === 'zh-CN' ? sessionCleanupLocale.zh : sessionCleanupLocale.en
  return {
    getSnapshot: () => ({ locale: localeCode, revision: 1 }) as never,
    subscribe: () => () => undefined,
    register: () => () => undefined,
    bind: () => (key: string, params?: Record<string, unknown>) => {
      const template = dict[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/gu, (match, name) => (name in params ? String(params[name]) : match))
    },
  } as unknown as CodingNsLocale
}

function createPanelServices(localeCode: 'zh-CN' | 'en-US'): FeaturePanelProps['services'] {
  return {
    dshVersion: '0.3.0-rc.4',
    settings: {
      getSnapshot: () => ({ status: 'ready', value: DEFAULT_CODINGNS_SETTINGS, writable: true }),
      subscribe: () => () => undefined,
      mutate: async () => true,
    } as never,
    rpc: {
      call: async () => ({ ok: true, value: { backendSupported: true, workspaces: [], adapters: [], items: [], totalCount: 0, trashSummary: { count: 0, totalBytes: 0 } } }),
    },
    peerHost: {} as never,
    hostRouter: {} as never,
    peerHostSession: {} as never,
    locale: createTestLocale(localeCode),
  }
}

test('sessionCleanup locale dictionary has symmetric EN and ZH keys with non-empty values', () => {
  const enKeys = Object.keys(sessionCleanupLocale.en).sort()
  const zhKeys = Object.keys(sessionCleanupLocale.zh).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.ok(enKeys.length >= 60)
  for (const key of enKeys) {
    assert.ok(sessionCleanupLocale.en[key]!.trim().length > 0, `en key empty: ${key}`)
    assert.ok(sessionCleanupLocale.zh[key]!.trim().length > 0, `zh key empty: ${key}`)
  }
})

test('WorkspaceSessionEnhancementPanel renders Session Cleanup row and disables it when module is disabled', () => {
  const snapshot = { status: 'ready' as const, value: DEFAULT_CODINGNS_SETTINGS, writable: true }

  const enabledHtml = renderToStaticMarkup(createElement(WorkspaceSessionEnhancementPanel, {
    services: createPanelServices('zh-CN'),
    enabled: true,
    snapshot,
    notify: () => undefined,
  }))
  assert.ok(enabledHtml.includes('会话清理与回收站'))
  assert.ok(enabledHtml.includes('管理清理…'))
  assert.ok(enabledHtml.includes('aria-haspopup="dialog"'))

  const disabledHtml = renderToStaticMarkup(createElement(WorkspaceSessionEnhancementPanel, {
    services: createPanelServices('en-US'),
    enabled: false,
    snapshot,
    notify: () => undefined,
  }))
  assert.ok(disabledHtml.includes('Session cleanup &amp; Trash'))
  assert.ok(disabledHtml.includes('aria-disabled="true"'))
  assert.ok(disabledHtml.includes('disabled=""'))
})

test('SessionCleanupDialog renders bilingual tabs, filters, and external toggle', () => {
  const zhHtml = renderToStaticMarkup(createElement(SessionCleanupDialog, {
    services: createPanelServices('zh-CN'),
    notify: () => undefined,
    onClose: () => undefined,
  }))
  assert.ok(zhHtml.includes('role="dialog"'))
  assert.ok(zhHtml.includes('会话清理与回收站'))
  assert.ok(zhHtml.includes('回收站'))
  assert.ok(zhHtml.includes('任务列表'))
  assert.ok(zhHtml.includes('codingns-cleanup-segmented'))
  assert.ok(zhHtml.includes('同时关联清理外部 Agent 原生会话'))
  assert.ok(zhHtml.includes('7 天前归档'))

  const enHtml = renderToStaticMarkup(createElement(SessionCleanupDialog, {
    services: createPanelServices('en-US'),
    notify: () => undefined,
    onClose: () => undefined,
  }))
  assert.ok(enHtml.includes('Session cleanup &amp; Trash'))
  assert.ok(enHtml.includes('Trash'))
  assert.ok(enHtml.includes('Tasks'))
  assert.ok(enHtml.includes('Also clean matching native sessions in external Agents'))
})

test('startWorkspaceSessionCleanupDom mounts broom icon button in workspace header actions and disposes cleanly', () => {
  const appendedStyles: unknown[] = []
  const appendedButtons: Array<Record<string, unknown>> = []
  let removedButton = false
  let removedStyle = false
  let removedAttr = false
  let clicked = 0

  const actionsContainer: Record<string, unknown> = {
    tagName: 'DIV',
    attributes: {} as Record<string, string>,
    setAttribute(name: string, value: string) { (this.attributes as Record<string, string>)[name] = value },
    removeAttribute(name: string) {
      delete (this.attributes as Record<string, string>)[name]
      removedAttr = true
    },
    querySelector: (sel: string) => (sel === 'button' ? { tagName: 'BUTTON' } : null),
    append(node: Record<string, unknown>) {
      node.parentElement = actionsContainer
      appendedButtons.push(node)
    },
  }
  const searchSlot = {
    tagName: 'DIV',
    querySelector: (sel: string) => (sel === 'input' ? { tagName: 'INPUT' } : null),
  }
  const titleSpan = { tagName: 'SPAN', querySelector: () => null }
  const header = {
    children: [titleSpan, searchSlot, actionsContainer],
    childElementCount: 3,
    querySelector(sel: string) {
      if (sel === 'input') return { tagName: 'INPUT' }
      if (sel.includes(WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE)) return appendedButtons[0] ?? null
      return null
    },
  }
  assert.equal(findWorkspaceHeaderActionsContainer(header as unknown as HTMLElement), actionsContainer as unknown as HTMLElement)

  const styleElement = {
    id: '',
    dataset: {} as Record<string, string>,
    textContent: '',
    remove() { removedStyle = true },
  }
  const fakeDoc = {
    documentElement: null,
    head: { append: (el: unknown) => appendedStyles.push(el) },
    body: null,
    getElementById: () => (appendedStyles.length > 0 && !removedStyle ? styleElement : null),
    querySelectorAll(sel: string) {
      if (sel === '[data-sidebar-workspace-header]') return [header]
      if (sel.includes(WORKSPACE_SESSION_CLEANUP_BUTTON_ATTRIBUTE)) return appendedButtons
      if (sel.includes('data-codingns-cleanup-actions')) return [actionsContainer]
      return []
    },
    createElement(tag: string) {
      if (tag === 'style') return styleElement
      const attrs: Record<string, string> = {}
      const listeners: Record<string, (e: unknown) => void> = {}
      return {
        tagName: tag.toUpperCase(),
        type: '',
        title: '',
        parentElement: null as unknown,
        children: [] as unknown[],
        setAttribute(k: string, v: string) { attrs[k] = v },
        getAttribute(k: string) { return attrs[k] ?? null },
        append(child: unknown) { (this.children as unknown[]).push(child) },
        addEventListener(event: string, fn: (e: unknown) => void) { listeners[event] = fn },
        click() { listeners.click?.({ preventDefault() {}, stopPropagation() {} }) },
        remove() { removedButton = true },
      }
    },
    createElementNS(_ns: string, tag: string) {
      const attrs: Record<string, string> = {}
      return {
        tagName: tag,
        attrs,
        children: [] as unknown[],
        setAttribute(k: string, v: string) { attrs[k] = v },
        append(child: unknown) { (this.children as unknown[]).push(child) },
      }
    },
  }

  const controller = startWorkspaceSessionCleanupDom({
    services: createPanelServices('zh-CN'),
    document: fakeDoc as unknown as Document,
    onOpenDialog: () => { clicked += 1 },
  })

  assert.equal(appendedStyles.length, 1)
  assert.equal(appendedButtons.length, 1)
  const button = appendedButtons[0]! as { title: string; children: Array<{ tagName: string; children: unknown[] }>; click(): void }
  assert.equal(button.title, '会话清理与回收站')
  assert.equal(button.children[0]?.tagName, 'svg')
  assert.equal(button.children[0]?.children.length, 5)
  button.click()
  assert.equal(clicked, 1)

  controller.dispose()
  assert.equal(removedButton, true)
  assert.equal(removedStyle, true)
  assert.equal(removedAttr, true)
})

test('SESSION_CLEANUP_DIALOG_CSS uses global DSH font-family and never appends stray px after calc()', () => {
  assert.ok(SESSION_CLEANUP_DIALOG_CSS.includes('var(--dsw-font-family, inherit)'))
  assert.ok(SESSION_CLEANUP_DIALOG_CSS.includes('.codingns-cleanup-progress-track'))
  assert.ok(SESSION_CLEANUP_DIALOG_CSS.includes('.codingns-cleanup-job-card'))
  assert.doesNotMatch(SESSION_CLEANUP_DIALOG_CSS, /calc\([^)]+\)px/u)
})

test('formatBytes formats zero, bytes, KB, MB, and GB cleanly', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB')
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), '2.00 GB')
})

test('createSessionDeletionUiRefreshAdapter separates local removal notifications from coalesced refreshList RPCs', () => {
  const removed: string[] = []
  let refreshCount = 0
  const adapter = createSessionDeletionUiRefreshAdapter(
    {
      handleSessionRemoved(id: string) { removed.push(id) },
      refreshList() { refreshCount += 1 },
    },
    undefined,
  )

  adapter.notifySessionRemoved('s-1')
  adapter.notifySessionRemoved('s-2')
  adapter.notifySessionRemoved('s-3')
  assert.deepEqual(removed, ['s-1', 's-2', 's-3'])
  assert.equal(refreshCount, 0)

  adapter.refreshSessionListNow()
  assert.equal(refreshCount, 1)

  adapter.refreshSessionList('s-4')
  assert.deepEqual(removed, ['s-1', 's-2', 's-3', 's-4'])
  assert.equal(refreshCount, 2)
})
