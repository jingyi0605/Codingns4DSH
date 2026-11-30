import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { ReactElement } from 'react'
import { readContextMenus, type DshContextMenuContribution } from '../src/dsh-capabilities/client/context-menu-adapter.js'
import { registerFileManagementContextMenus } from '../src/client/file-management-context-menu.js'
import { startFileManagementDom } from '../src/client/file-management-dom.js'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import { createPresentationSlots } from './fixtures/presentation-slots.js'

test('The existing Download action uses the selected file and session on LAN', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const downloads: Array<{ filename: string; url: string }> = []
  const notices: string[] = []
  const browserDocument = {
    location: new URL('http://192.0.2.10:13080'),
    querySelector: () => null, querySelectorAll: () => [],
    body: { append() {} },
    createElement: () => ({
      href: '', download: '',
      click() { downloads.push({ filename: this.download, url: this.href }) },
      remove() {},
    }),
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: browserDocument })
  t.after(() => {
    if (previousDocument !== undefined) Object.defineProperty(globalThis, 'document', previousDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const providers = new Map<string, DshContextMenuContribution>()
  type MenuTarget = { kind: string; value: { sessionId: string; path: string } }
  const slots = createPresentationSlots()
  t.after(slots.register({ name: 'root', children: { 'shell.overlay': { kind: 'list', scope: 'root' } } } as any, () => null))
  let active: MenuTarget | null = null
  let closes = 0
  const nativeSelections: string[] = []
  const contextMenus = readContextMenus({
    slots,
    contextMenus: {
      register(provider: DshContextMenuContribution) {
        providers.set(provider.target, provider)
        return () => { providers.delete(provider.target) }
      },
      notify(message: string) { notices.push(message) },
      active: { getSnapshot: () => active },
      close() { closes++; active = null },
    },
  })!
  let attachNative: (() => void) | undefined
  let detachNative: (() => void) | undefined
  const uiContext = {
    inject(names: string[], attach: (scope: unknown) => void) {
      assert.ok(names.includes('remote.workspaceFiles'))
      assert.ok(names.includes('remote.session'))
      attachNative = () => attach({
        get: (name: string) => name === 'fileActions' ? { save() {} } : undefined,
        effect: (bind: () => () => void) => { detachNative = bind() },
      })
      return { dispose: () => detachNative?.() }
    },
  } as unknown as Context
  const calls: Array<{ endpoint: string; payload: unknown }> = []
  const rpc = { async call(_channel: string, endpoint: string, payload: unknown) {
    calls.push({ endpoint, payload })
    return { ok: true as const, value: { fileName: 'report.bin', contentBase64: 'AAH/', mimeType: 'application/octet-stream' } }
  } }
  const controller = registerFileManagementContextMenus(rpc, contextMenus, undefined, uiContext)
  t.after(controller.dispose)
  controller.setEnabled(true)
  const signal = new AbortController().signal
  const nativeComponent = () => null
  slots.register({
    name: 'shell.overlay', id: 'context-menu',
    children: { 'contextMenu.icon': { kind: 'keyed', scope: 'root' } },
  } as any, nativeComponent)
  const nativeOverlay = slots.entries('shell.overlay').find(entry => entry.component === nativeComponent)!
  const nativeIcon = () => null
  slots.register({ name: 'contextMenu.icon', key: 'file-actions.download' } as any, nativeIcon)
  await new Promise(resolve => setImmediate(resolve))
  const electedOverlay = () => {
    const entries = slots.core.entriesOfSlot('shell.overlay')
    assert.equal(entries.length, 1)
    return entries[0]!
  }
  assert.equal(slots.entries('codingns.file-download.contextMenu.icon')[0]?.component, nativeIcon)
  const downloadId = 'file-actions.file/download'
  const open = (target: MenuTarget) => {
    active = target
    const renderSlot = (name: string) => name
    const renderOverlay = electedOverlay().component as (props: unknown) => ReactElement<any>
    const overlay = renderOverlay({
      useStore: (select: (state: { target: MenuTarget }) => unknown) => select({ target }),
      renderSlot,
      select: (id: string) => { nativeSelections.push(id) },
    })
    assert.equal(overlay.type, nativeComponent)
    assert.equal(overlay.props.renderSlot('contextMenu.icon'), 'codingns.file-download.contextMenu.icon')
    return overlay.props.select as (id: string) => void
  }
  for (const path of ['files/report.bin', 'archive/report.bin']) {
    const target = { sessionId: 'local-session', path }
    const read = async () => await providers.get('file')!.resolve(target, signal)
    const legacy = await read()
    assert.equal(legacy.filter(action => action.id === 'download').length, 1)
    attachNative?.()
    assert.deepEqual((await read()).map(action => action.id), legacy.filter(action => action.id !== 'download').map(action => action.id))
    const callCount = calls.length
    const stale = open({ kind: 'file', value: { sessionId: 'other-session', path } })
    const select = open({ kind: 'file', value: target })
    stale(downloadId)
    assert.equal(calls.length, callCount)
    select(downloadId)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls.slice(callCount), [{ endpoint: 'fileManagement/download', payload: target }])
    const saved = downloads.at(-1)!
    assert.equal(saved.filename, 'report.bin')
    const blob = await fetch(saved.url)
    assert.equal(blob.headers.get('content-type'), 'application/octet-stream')
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), new Uint8Array([0, 1, 255]))
    t.mock.timers.runAll()
    await assert.rejects(fetch(saved.url))
    detachNative?.()
    assert.equal((await read()).find(action => action.id === 'download')?.label, '下载文件')
  }
  assert.equal(closes, 2)
  assert.deepEqual(nativeSelections, [])
  const target = { sessionId: 'local-session', path: 'files/report.bin' }
  open({ kind: 'file', value: { ...target, sessionId: createVirtualSessionId('peer-a', 'first') } })(downloadId)
  open({ kind: 'image', value: target })('file-actions.image/download')
  controller.setEnabled(false)
  open({ kind: 'file', value: target })(downloadId)
  assert.deepEqual(nativeSelections, [downloadId, 'file-actions.image/download', downloadId])
  assert.equal(calls.length, 2)
  assert.deepEqual(notices, ['已开始下载', '已开始下载'])
  controller.dispose()
  assert.deepEqual(slots.entries('shell.overlay'), [nativeOverlay])
  assert.equal(slots.entries('codingns.file-download.contextMenu.icon').length, 0)
  for (const url of ['http://127.0.0.1:13080', 'http://[::1]:13080', 'dsh-app://app/']) {
    browserDocument.location = new URL(url)
    const local = registerFileManagementContextMenus(rpc, contextMenus, undefined, uiContext)
    local.setEnabled(true)
    assert.equal(electedOverlay(), nativeOverlay)
    local.dispose()
  }
})

/** 只回放文件树菜单事件；不打开浏览器，也不执行真实文件操作。 */
class MenuNode extends EventTarget {
  readonly children: MenuNode[] = []
  readonly style: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  textContent = ''
  disabled = false
  parent: MenuNode | undefined
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  append(node: MenuNode) { this.children.push(node); node.parent = this }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1) }
  querySelector() { return null }
  querySelectorAll() { return [] }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
}

test('文件树菜单固定来源会话，完整携带操作路径，并禁止跨 Host 粘贴', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const listeners = new Map<string, (event: unknown) => void>()
  const body = new MenuNode()
  const document = {
    body, createElement: () => new MenuNode(), querySelectorAll: () => [],
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerWidth: 1000, innerHeight: 800, prompt: () => 'new.ts', confirm: () => true } })
  const calls: Array<{ endpoint: string; payload: any }> = []
  const controller = startFileManagementDom({ async call(_channel, endpoint, payload) {
    calls.push({ endpoint, payload })
    return { ok: true, value: { contentBase64: 'YQ==', fileName: 'test.ts' } }
  } }, { fileEditor: false, menuEnhancement: true })
  const open = (sessionId: string, path = 'test.ts') => {
    const owner = { sessionId }
    const panel = { getAttribute: (name: string) => name === 'data-files-root' ? 'C:\\repo' : null, querySelector: () => null, querySelectorAll: () => [] }
    const entry = {
      dataset: { filesPath: path, filesEntry: 'file' },
      closest: (selector: string): unknown => selector === '[data-sidebar-right-session]'
        ? { getAttribute: () => owner.sessionId }
        : selector === '[data-files-state="tree"]' ? panel : selector === '[data-sidebar-right-panel]' ? null : entry,
    }
    listeners.get('contextmenu')!({ target: entry, preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0 })
    const menu = body.children.find((node) => node.getAttribute('role') === 'menu')!
    return { owner, button: (label: string) => menu.children.find((node) => node.textContent === label)! }
  }
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const first = createVirtualSessionId('peer-a', 'first')
  const second = createVirtualSessionId('peer-a', 'second')
  const other = createVirtualSessionId('peer-b', 'first')
  try {
    for (const [label, action] of [
      ['下载文件', 'download'], ['新建文件', 'create-file'], ['新建目录', 'create-directory'],
      ['重命名/移动', 'rename'], ['添加到 Git 排除', 'git-ignore'], ['删除', 'delete'],
    ]) {
      const menu = open(first)
      // 菜单弹出后前台切到了另一会话，原操作仍属于打开菜单时的面板。
      menu.owner.sessionId = other
      menu.button(label!).click()
      await tick()
      assert.equal(calls.at(-1)?.endpoint, `fileManagement/${action}`)
      assert.equal(calls.at(-1)?.payload.sessionId, first)
      assert.match(calls.at(-1)?.payload.path, /^C:\\repo\\/u)
    }
    for (const [label, action] of [['复制', 'copy'], ['剪切', 'move']]) {
      open(first).button(label!).click()
      const count = calls.length
      for (const target of [other, 'local-session']) {
        const paste = open(target).button('粘贴')
        assert.equal(paste.disabled, true)
        paste.click()
      }
      assert.equal(calls.length, count)
      const paste = open(second, 'folder/target.ts').button('粘贴')
      assert.equal(paste.disabled, false)
      paste.click()
      await tick()
      assert.equal(calls.at(-1)?.endpoint, `fileManagement/${action}`)
      assert.equal(calls.at(-1)?.payload.sessionId, second)
      assert.deepEqual(calls.at(-1)?.payload.paths, ['C:\\repo\\test.ts'])
    }
  } finally {
    controller.dispose()
    context.mock.timers.runAll()
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
    else Reflect.deleteProperty(globalThis, 'document')
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
