import {
  CLOUD_COMPUTER_ERROR_CODES,
  DaemonHttpError,
  type SessionLockActorType,
  type SessionLockState,
} from './contracts.js'
import type { LockManager } from './lock-manager.js'
import type { SessionManager } from './session-manager.js'

export type BrowserActionName =
  | 'navigate'
  | 'navigate_back'
  | 'snapshot'
  | 'find'
  | 'click'
  | 'type'
  | 'fill_form'
  | 'select_option'
  | 'hover'
  | 'drag'
  | 'press_key'
  | 'screenshot'
  | 'tabs'
  | 'console_messages'
  | 'handle_dialog'
  | 'file_upload'
  | 'wait_for'
  | 'run_code'

export interface BrowserCallRequest {
  readonly action: BrowserActionName
  readonly args?: Record<string, unknown>
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
}

export interface PlaywrightLocatorLike {
  click(options?: { button?: 'left' | 'middle' | 'right'; clickCount?: number; timeout?: number }): Promise<void>
  dblclick(options?: { timeout?: number }): Promise<void>
  hover(options?: { timeout?: number }): Promise<void>
  fill(value: string, options?: { timeout?: number }): Promise<void>
  type(text: string, options?: { delay?: number; timeout?: number }): Promise<void>
  press(key: string, options?: { timeout?: number }): Promise<void>
  selectOption(values: string | string[], options?: { timeout?: number }): Promise<string[]>
  dragTo(target: PlaywrightLocatorLike, options?: { timeout?: number }): Promise<void>
  setInputFiles(files: string | string[]): Promise<void>
  ariaSnapshot?(options?: { timeout?: number }): Promise<string>
  first(): PlaywrightLocatorLike
}

export interface PlaywrightPageLike {
  url(): string
  title(): Promise<string>
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number }): Promise<unknown>
  goBack(options?: { timeout?: number }): Promise<unknown>
  screenshot(options?: { fullPage?: boolean; type?: 'png' }): Promise<Buffer>
  bringToFront(): Promise<void>
  close(): Promise<void>
  locator(selector: string): PlaywrightLocatorLike
  keyboard: {
    press(key: string): Promise<void>
  }
  evaluate<T = unknown>(fn: string | ((...args: unknown[]) => T), arg?: unknown): Promise<T>
  waitForTimeout(ms: number): Promise<void>
  waitForSelector?(selector: string, options?: { state?: 'visible' | 'hidden'; timeout?: number }): Promise<unknown>
  on(event: string, listener: (...args: unknown[]) => void): void
  isClosed(): boolean
}

export interface PlaywrightContextLike {
  pages(): PlaywrightPageLike[]
  newPage(): Promise<PlaywrightPageLike>
}

export interface PlaywrightBrowserLike {
  contexts(): PlaywrightContextLike[]
  close(): Promise<void>
  isConnected(): boolean
}

export type PlaywrightCdpConnector = (endpointUrl: string) => Promise<PlaywrightBrowserLike>

async function defaultCdpConnector(endpointUrl: string): Promise<PlaywrightBrowserLike> {
  const pw = (await import('playwright-core')) as unknown as {
    chromium: { connectOverCDP: (url: string) => Promise<PlaywrightBrowserLike> }
  }
  return await pw.chromium.connectOverCDP(endpointUrl)
}

interface ConsoleEntry {
  readonly type: string
  readonly text: string
  readonly timestamp: string
}

interface DialogEntry {
  accept(promptText?: string): Promise<void>
  dismiss(): Promise<void>
}

interface SessionBrowserState {
  browser: PlaywrightBrowserLike | null
  pages: Map<string, PlaywrightPageLike>
  activeViewId: string | null
  nextViewOrdinal: number
  refs: Map<string, string>
  consoleMessages: ConsoleEntry[]
  pendingDialog: DialogEntry | null
  observedPages: WeakSet<object>
}

const READ_ONLY_BROWSER_ACTIONS = new Set<BrowserActionName>([
  'snapshot',
  'find',
  'screenshot',
  'console_messages',
])

export function isReadOnlyBrowserAction(
  action: BrowserActionName,
  args: Record<string, unknown> = {},
): boolean {
  if (READ_ONLY_BROWSER_ACTIONS.has(action)) return true
  if (action === 'tabs') {
    const tabAction = typeof args.tabAction === 'string' ? args.tabAction : 'list'
    return tabAction === 'list'
  }
  return false
}

export interface BrowserControllerOptions {
  readonly sessionManager: SessionManager
  readonly lockManager: LockManager
  readonly connectOverCDP?: PlaywrightCdpConnector
}

export class BrowserController {
  private readonly sessionManager: SessionManager
  private readonly lockManager: LockManager
  private readonly connectOverCDP: PlaywrightCdpConnector
  private readonly states = new Map<string, SessionBrowserState>()

  constructor(options: BrowserControllerOptions) {
    this.sessionManager = options.sessionManager
    this.lockManager = options.lockManager
    this.connectOverCDP = options.connectOverCDP ?? defaultCdpConnector
  }

  async call(sessionId: string, request: BrowserCallRequest): Promise<Record<string, unknown>> {
    const args = request.args ?? {}
    const readOnly = isReadOnlyBrowserAction(request.action, args)

    let lock: SessionLockState
    let unregisterOp: (() => void) | undefined
    const abortController = new AbortController()

    if (readOnly) {
      lock = this.lockManager.getLock(sessionId)
    } else {
      lock = await this.lockManager.assertWriteAccess({
        sessionId,
        actorType: request.actorType,
        actorId: request.actorId,
        actorLabel: request.actorLabel,
        ...(request.expectedRevision !== undefined
          ? { expectedRevision: request.expectedRevision }
          : {}),
      })
      unregisterOp = this.lockManager.registerActiveOperation(
        sessionId,
        lock.holderId!,
        'browser',
        () => {
          abortController.abort(new Error('Browser operation aborted by lock takeover'))
        },
      )
    }

    try {
      abortController.signal.throwIfAborted()
      const result = await this.executeBrowserAction(
        sessionId,
        request.action,
        args,
        abortController.signal,
      )
      return {
        ok: true,
        action: request.action,
        lock: this.lockManager.getLock(sessionId),
        ...result,
      }
    } finally {
      unregisterOp?.()
    }
  }

  async disconnectSession(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId)
    if (!state) return
    if (state.browser) {
      await state.browser.close().catch(() => undefined)
    }
    this.states.delete(sessionId)
  }

  private async getState(sessionId: string): Promise<SessionBrowserState> {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        browser: null,
        pages: new Map(),
        activeViewId: null,
        nextViewOrdinal: 1,
        refs: new Map(),
        consoleMessages: [],
        pendingDialog: null,
        observedPages: new WeakSet(),
      }
      this.states.set(sessionId, state)
    }
    if (!state.browser || !state.browser.isConnected()) {
      const cdpPort = await this.sessionManager.ensureBrowserRunning(sessionId)
      try {
        state.browser = await this.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
      } catch (error) {
        throw new DaemonHttpError(
          503,
          CLOUD_COMPUTER_ERROR_CODES.BROWSER_UNAVAILABLE,
          `Failed to attach to Chromium CDP on 127.0.0.1:${cdpPort}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      state.pages.clear()
      state.activeViewId = null
    }
    return state
  }

  private async ensurePage(
    state: SessionBrowserState,
    requestedViewId?: unknown,
  ): Promise<{ viewId: string; page: PlaywrightPageLike }> {
    const context = state.browser!.contexts()[0]
    if (!context) {
      throw new DaemonHttpError(
        503,
        CLOUD_COMPUTER_ERROR_CODES.BROWSER_UNAVAILABLE,
        'No Chromium browser context available',
      )
    }

    for (const [id, page] of state.pages) {
      if (page.isClosed()) {
        state.pages.delete(id)
        if (state.activeViewId === id) state.activeViewId = null
      }
    }

    for (const page of context.pages()) {
      if (!page.isClosed() && ![...state.pages.values()].includes(page)) {
        const viewId = `tab_${state.nextViewOrdinal++}`
        state.pages.set(viewId, page)
        this.attachPageListeners(state, page)
        if (!state.activeViewId) state.activeViewId = viewId
      }
    }

    if (typeof requestedViewId === 'string' && state.pages.has(requestedViewId)) {
      state.activeViewId = requestedViewId
      return { viewId: requestedViewId, page: state.pages.get(requestedViewId)! }
    }

    if (state.activeViewId && state.pages.has(state.activeViewId)) {
      return { viewId: state.activeViewId, page: state.pages.get(state.activeViewId)! }
    }

    const page = await context.newPage()
    const viewId = `tab_${state.nextViewOrdinal++}`
    state.pages.set(viewId, page)
    state.activeViewId = viewId
    this.attachPageListeners(state, page)
    return { viewId, page }
  }

  private attachPageListeners(state: SessionBrowserState, page: PlaywrightPageLike): void {
    if (state.observedPages.has(page)) return
    state.observedPages.add(page)
    page.on('console', (msg: unknown) => {
      const m = msg as { type?: () => string; text?: () => string }
      state.consoleMessages.push({
        type: typeof m.type === 'function' ? m.type() : 'log',
        text: typeof m.text === 'function' ? m.text() : String(msg),
        timestamp: new Date().toISOString(),
      })
      if (state.consoleMessages.length > 500) {
        state.consoleMessages.splice(0, state.consoleMessages.length - 500)
      }
    })
    page.on('dialog', (dialog: unknown) => {
      state.pendingDialog = dialog as DialogEntry
    })
  }

  private resolveTargetSelector(state: SessionBrowserState, args: Record<string, unknown>): string {
    const raw =
      (typeof args.target === 'string' && args.target) ||
      (typeof args.ref === 'string' && args.ref) ||
      ''
    if (!raw) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Browser element target/ref is required',
      )
    }
    return state.refs.get(raw) ?? raw
  }

  private async executeBrowserAction(
    sessionId: string,
    action: BrowserActionName,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const state = await this.getState(sessionId)
    const { viewId, page } = await this.ensurePage(state, args.viewId)
    signal.throwIfAborted()

    switch (action) {
      case 'navigate': {
        const url = String(args.url ?? '').trim()
        if (!url) {
          throw new DaemonHttpError(
            400,
            CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
            'url is required for navigate',
          )
        }
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        return { viewId, url: page.url(), title: await page.title().catch(() => '') }
      }
      case 'navigate_back': {
        await page.goBack({ timeout: 15_000 })
        return { viewId, url: page.url(), title: await page.title().catch(() => '') }
      }
      case 'snapshot': {
        const items = await page.evaluate(() => {
          const selectors =
            'a[href],button,input:not([type="hidden"]),textarea,select,summary,[contenteditable="true"],[role],[tabindex]'
          const nodes = Array.from((globalThis as unknown as { document: { querySelectorAll: (s: string) => unknown[] } }).document.querySelectorAll(selectors))
          return nodes.slice(0, 120).map((el, idx) => {
            const elem = el as {
              tagName: string
              id?: string
              getAttribute: (n: string) => string | null
              textContent?: string | null
              value?: string
            }
            const ref = `e${idx + 1}`
            const role = elem.getAttribute('role') || elem.tagName.toLowerCase()
            const name =
              elem.getAttribute('aria-label') ||
              elem.getAttribute('placeholder') ||
              elem.textContent?.trim().slice(0, 80) ||
              ''
            const selector = elem.id
              ? `#${elem.id}`
              : `[data-cc-ref="${ref}"]`
            return { ref, role, name, selector }
          })
        })
        await page.evaluate((count) => {
          const selectors =
            'a[href],button,input:not([type="hidden"]),textarea,select,summary,[contenteditable="true"],[role],[tabindex]'
          const nodes = Array.from((globalThis as unknown as { document: { querySelectorAll: (s: string) => unknown[] } }).document.querySelectorAll(selectors))
          nodes.slice(0, Number(count)).forEach((el, idx) => {
            ;(el as { setAttribute: (k: string, v: string) => void }).setAttribute('data-cc-ref', `e${idx + 1}`)
          })
        }, items.length)
        state.refs.clear()
        const lines: string[] = []
        for (const item of items) {
          state.refs.set(item.ref, item.selector)
          lines.push(`[${item.ref}] ${item.role}${item.name ? `: ${JSON.stringify(item.name)}` : ''}`)
        }
        return {
          viewId,
          url: page.url(),
          title: await page.title().catch(() => ''),
          snapshot: lines.join('\n'),
        }
      }
      case 'find': {
        const query = String(args.query ?? args.text ?? '').trim().toLowerCase()
        const snapshotResult = await this.executeBrowserAction(sessionId, 'snapshot', args, signal)
        const lines = String(snapshotResult.snapshot ?? '')
          .split('\n')
          .filter((line) => (query ? line.toLowerCase().includes(query) : Boolean(line)))
        return { viewId, url: page.url(), matches: lines }
      }
      case 'click': {
        const selector = this.resolveTargetSelector(state, args)
        const loc = page.locator(selector).first()
        if (args.doubleClick === true) {
          await loc.dblclick({ timeout: 10_000 })
        } else {
          const button =
            args.button === 'right' || args.button === 'middle' ? args.button : 'left'
          await loc.click({ button, timeout: 10_000 })
        }
        return { viewId, url: page.url() }
      }
      case 'type': {
        const selector = this.resolveTargetSelector(state, args)
        const loc = page.locator(selector).first()
        const text = String(args.text ?? '')
        if (args.clear === true) {
          await loc.fill(text, { timeout: 10_000 })
        } else {
          await loc.type(text, { timeout: 10_000 })
        }
        if (args.submit === true) {
          await loc.press('Enter', { timeout: 5_000 })
        }
        return { viewId, url: page.url() }
      }
      case 'fill_form': {
        const fields = Array.isArray(args.fields)
          ? (args.fields as Array<{ target?: string; ref?: string; value?: string }>)
          : []
        for (const field of fields) {
          signal.throwIfAborted()
          const selector = this.resolveTargetSelector(state, field)
          await page.locator(selector).first().fill(String(field.value ?? ''), { timeout: 10_000 })
        }
        return { viewId, url: page.url() }
      }
      case 'select_option': {
        const selector = this.resolveTargetSelector(state, args)
        const values = Array.isArray(args.values)
          ? args.values.map(String)
          : args.value !== undefined
            ? [String(args.value)]
            : []
        await page.locator(selector).first().selectOption(values, { timeout: 10_000 })
        return { viewId, url: page.url() }
      }
      case 'hover': {
        const selector = this.resolveTargetSelector(state, args)
        await page.locator(selector).first().hover({ timeout: 10_000 })
        return { viewId, url: page.url() }
      }
      case 'drag': {
        const startSel = this.resolveTargetSelector(state, {
          target: args.startTarget ?? args.sourceRef,
        })
        const endSel = this.resolveTargetSelector(state, {
          target: args.endTarget ?? args.targetRef,
        })
        await page.locator(startSel).first().dragTo(page.locator(endSel).first(), { timeout: 10_000 })
        return { viewId, url: page.url() }
      }
      case 'press_key': {
        const key = String(args.key ?? '')
        if (!key) {
          throw new DaemonHttpError(400, CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST, 'key required')
        }
        await page.keyboard.press(key)
        return { viewId, url: page.url() }
      }
      case 'screenshot': {
        const png = await page.screenshot({ fullPage: args.fullPage === true, type: 'png' })
        return {
          viewId,
          url: page.url(),
          screenshotBase64: png.toString('base64'),
        }
      }
      case 'tabs': {
        const tabAction = String(args.tabAction ?? 'list')
        const context = state.browser!.contexts()[0]!
        if (tabAction === 'new') {
          const newPage = await context.newPage()
          const newViewId = `tab_${state.nextViewOrdinal++}`
          state.pages.set(newViewId, newPage)
          state.activeViewId = newViewId
          this.attachPageListeners(state, newPage)
          if (typeof args.url === 'string' && args.url) {
            await newPage.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
          }
        } else if (tabAction === 'select' || tabAction === 'close') {
          const entries = [...state.pages.entries()]
          const idx = typeof args.tabIndex === 'number' ? args.tabIndex : -1
          const target =
            typeof args.viewId === 'string' && state.pages.has(args.viewId)
              ? ([args.viewId, state.pages.get(args.viewId)!] as const)
              : entries[idx]
          if (target) {
            if (tabAction === 'select') {
              state.activeViewId = target[0]
              await target[1].bringToFront()
            } else {
              await target[1].close()
              state.pages.delete(target[0])
              if (state.activeViewId === target[0]) {
                state.activeViewId = state.pages.keys().next().value ?? null
              }
            }
          }
        }
        const tabs = await Promise.all(
          [...state.pages.entries()].map(async ([id, p], index) => ({
            index,
            viewId: id,
            url: p.url(),
            title: await p.title().catch(() => ''),
            active: id === state.activeViewId,
          })),
        )
        return { viewId: state.activeViewId ?? viewId, tabs }
      }
      case 'console_messages':
        return { viewId, consoleMessages: [...state.consoleMessages] }
      case 'handle_dialog': {
        if (!state.pendingDialog) {
          return { viewId, message: 'No active dialog' }
        }
        const dialog = state.pendingDialog
        state.pendingDialog = null
        if (args.accept === false) {
          await dialog.dismiss()
        } else {
          await dialog.accept(typeof args.promptText === 'string' ? args.promptText : undefined)
        }
        return { viewId, message: 'Dialog handled' }
      }
      case 'file_upload': {
        const selector = this.resolveTargetSelector(state, args)
        const paths = Array.isArray(args.paths) ? args.paths.map(String) : []
        await page.locator(selector).first().setInputFiles(paths)
        return { viewId, url: page.url() }
      }
      case 'wait_for': {
        if (typeof args.waitMs === 'number' && args.waitMs > 0) {
          await page.waitForTimeout(Math.min(30_000, args.waitMs))
        }
        return { viewId, url: page.url() }
      }
      case 'run_code': {
        const code = String(args.code ?? '')
        const fn = new Function('page', `return (async () => { ${code} })()`) as (
          page: PlaywrightPageLike,
        ) => Promise<unknown>
        const result = await fn(page)
        return { viewId, url: page.url(), result }
      }
    }
  }
}
