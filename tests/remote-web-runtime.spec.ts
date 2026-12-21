import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { headlessBrowser } from './headless-browser-driver.js'
import { createLocalDshWebRuntimeProvider, createRemoteWebRuntimeFeature, type DshWebRuntimeProvider } from '../data/build/dist/host/remote-web-runtime.js'
import type { DshEnvelope } from '../data/build/dist/transport/dsh-envelope.js'

const scope = { hostId: 'h1', kind: 'local' as const }

function context(operation: string, streamId: string, payload: unknown) {
  const sent: DshEnvelope[] = []
  const envelope: DshEnvelope = {
    version: 1,
    messageId: `${streamId}-open`,
    streamId,
    channel: 'web',
    type: 'stream.open',
    sequence: 1,
    generation: '1',
    hostScope: scope,
    meta: { operation, encoding: 'json' },
    body: new TextEncoder().encode(JSON.stringify(payload)),
  }
  return {
    sent,
    value: {
      envelope,
      session: undefined as never,
      send(type: string, meta: Record<string, unknown> = {}, body?: Uint8Array) {
        sent.push({ ...envelope, messageId: `${streamId}-${sent.length}`, type, meta, ...(body === undefined ? {} : { body }) })
      },
      close() {},
    },
  }
}

test('Remote Web Session 按 sessionId 保存并可继续读取 boot 和资源', async () => {
  const provider: DshWebRuntimeProvider = {
    async openSession() { return { sessionId: 'web-1', dshVersion: '0.1.6-alpha.2', capabilities: [] } as never },
    async getBoot(session) { assert.equal(session.sessionId, 'web-1'); return { dshVersion: '0.1.6-alpha.2', contentType: 'text/html', html: '<html></html>', capabilities: [] } },
    async getAsset(session, path) { assert.equal(session.sessionId, 'web-1'); assert.equal(path, '/assets/app.js'); return { contentType: 'text/javascript', body: new Uint8Array([1, 2]) } },
    async getPluginManifest() { return [] },
    async getPluginBundle() { return { contentType: 'application/javascript', body: new Uint8Array() } },
    async openWebSocket() { throw new Error('unused') },
  }
  const feature = createRemoteWebRuntimeFeature({ provider })
  const opened = context('web.session.open', 's-open', {})
  await feature.handleStream?.(opened.value)
  const session = JSON.parse(new TextDecoder().decode(opened.sent[0]?.body)) as { sessionId: string }
  assert.equal(session.sessionId, 'web-1')

  const boot = context('web.boot.get', 's-boot', { sessionId: session.sessionId })
  await feature.handleStream?.(boot.value)
  assert.equal(boot.sent[0]?.type, 'web.boot.response')

  const asset = context('web.asset.get', 's-asset', { sessionId: session.sessionId, path: '/assets/app.js' })
  await feature.handleStream?.(asset.value)
  assert.equal(asset.sent[0]?.type, 'web.asset.response')
  assert.deepEqual([...asset.sent[0]!.body!], [1, 2])
})

test('远程欢迎声明只扫描新增子树，兼容旧弹窗分批挂载', async t => {
  const browser = await headlessBrowser(t)
  if (!browser) return
  const source = await readFile(new URL('../src/client/remote-web-context.ts', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('const welcomeTitles ='), source.indexOf("addEventListener('message', (event)", source.indexOf('const welcomeTitles =')))
  const script = new Function('return `' + body + '`')()
  const result = await browser.evaluate(`(async () => {
    ${script}
    let fullScans = 0, clicks = 0;
    const query = document.querySelectorAll.bind(document);
    document.querySelectorAll = (...args) => { fullScans++; return query(...args); };
    const panel = document.createElement('section');
    document.body.append(panel);
    for (let i = 0; i < 50; i++) panel.append(document.createElement('span'));
    await Promise.resolve();
    const modal = document.createElement('section');
    modal.innerHTML = '<h2>Welcome   Notice</h2>';
    document.body.append(modal);
    await Promise.resolve();
    const button = document.createElement('button');
    button.textContent = 'Continue';
    button.onclick = () => { clicks++; modal.remove(); };
    modal.append(button);
    await new Promise(resolve => setTimeout(resolve, 20));
    return { fullScans, clicks };
  })()`)
  assert.deepEqual(result, { fullScans: 0, clicks: 1 })
})

test('Remote Web Session close 会删除会话，WebSocket 打开失败会返回稳定错误', async () => {
  let opened = false
  const provider: DshWebRuntimeProvider = {
    async openSession() { opened = true; return { sessionId: 'web-2', dshVersion: '0.1.6-alpha.2' } },
    async getBoot() { throw new Error('unused') },
    async getAsset() { throw new Error('unused') },
    async getPluginManifest() { return [] },
    async getPluginBundle() { throw new Error('unused') },
    async openWebSocket() { throw new Error('socket unavailable') },
  }
  const feature = createRemoteWebRuntimeFeature({ provider })
  const open = context('web.session.open', 's-open-2', {})
  await feature.handleStream?.(open.value)
  assert.equal(opened, true)
  const close = context('web.session.close', 's-close-2', { sessionId: 'web-2' })
  await feature.handleStream?.(close.value)
  const socket = context('web.ws.open', 's-ws-2', { sessionId: 'web-2', path: '/api/socket' })
  await feature.handleStream?.(socket.value)
  assert.equal(socket.sent[0]?.type, 'stream.error')
  assert.equal(socket.sent[0]?.meta.errorCode, 'WEB_SESSION_NOT_FOUND')
})

test('本地 DSH Web Provider 使用官方认证 URL 换取并复用 Cookie', async () => {
  const requests: Array<{ url: string; cookie: string | undefined }> = []
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    requests.push({ url, cookie: headers.get('cookie') ?? undefined })
    if (url.includes('?token=launch-token')) {
      return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-test=session-cookie; Path=/; HttpOnly' } })
    }
    if (url.endsWith('/api/plugins/manifest')) {
      assert.equal(headers.get('cookie'), 'dsh-auth-test=session-cookie')
      assert.equal(headers.get('x-codingns-relayed'), '1')
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    assert.equal(headers.get('cookie'), 'dsh-auth-test=session-cookie')
    assert.equal(headers.get('x-codingns-relayed'), '1')
    return new Response('<html><script src="/assets/app.js"></script></html>', { status: 200, headers: { 'content-type': 'text/html' } })
  }
  const provider = createLocalDshWebRuntimeProvider({
    port: 3080,
    dshVersion: '0.1.6-alpha.2',
    authenticatedUrl: 'http://127.0.0.1:3080/?token=launch-token',
    fetcher,
  })
  const session = await provider.openSession({})
  const boot = await provider.getBoot(session)
  assert.match(boot.html, /app\.js/u)
  await provider.getPluginManifest(session)
  assert.deepEqual(requests.map((item) => item.url), [
    'http://127.0.0.1:3080/?token=launch-token',
    'http://127.0.0.1:3080/',
    'http://127.0.0.1:3080/api/plugins/manifest',
  ])
  assert.equal(requests[1]?.cookie, 'dsh-auth-test=session-cookie')
  assert.equal(requests[2]?.cookie, 'dsh-auth-test=session-cookie')
})

test('本地 DSH Web Provider 兼容未包装 args 的旧版 Connection RPC 请求', async () => {
  let requestBody = ''
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/api/session/list')) requestBody = String(init?.body ?? '')
    return new Response(url.endsWith('/api/session/list') ? '{"items":[]}' : '<html></html>', {
      status: 200,
      headers: { 'content-type': url.endsWith('/api/session/list') ? 'application/json' : 'text/html' },
    })
  }
  const provider = createLocalDshWebRuntimeProvider({ port: 3080, dshVersion: '0.1.6-alpha.2', fetcher })
  const session = await provider.openSession({})
  await provider.request?.(session, {
    path: '/api/session/list',
    method: 'POST',
    body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: 'session/list', payload: { _request: {} } }),
  })
  const envelope = JSON.parse(requestBody) as { payload?: { args?: { _request?: unknown } } }
  assert.deepEqual(envelope.payload?.args, { _request: {} })
})

test('本地 DSH Web Provider 中转 session/list 时保留会话列表响应', async () => {
  let requestBody = ''
  const sessionListResponse = {
    type: 'server-response',
    rpcId: 'rpc-session-list',
    result: {
      ok: true,
      value: {
        items: [{
          sessionId: 'session-1',
          updatedAt: 1_800_000_000_000,
          running: false,
          blank: false,
          cwd: '/work',
          projections: { asOfSeq: 1, values: { title: '工作会话' } },
        }],
      },
    },
  }
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/api/session/list')) {
      requestBody = String(init?.body ?? '')
      return new Response(JSON.stringify(sessionListResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
  }
  const provider = createLocalDshWebRuntimeProvider({ port: 3080, dshVersion: '0.1.6-alpha.2', fetcher })
  const session = await provider.openSession({})
  const response = await provider.request?.(session, {
    path: '/api/session/list',
    method: 'POST',
    body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-session-list', method: 'session/list', payload: { _request: {} } }),
  })

  assert.equal(response?.status, 200)
  assert.deepEqual(JSON.parse(response?.body ?? '{}'), sessionListResponse)
  assert.deepEqual((JSON.parse(requestBody) as { payload?: { args?: unknown } }).payload?.args, { _request: {} })
})

test('本地 DSH Web Provider 不改写 CodingNS 自有 RPC 的 payload', async () => {
  let requestBody = ''
  const fetcher: typeof fetch = async (_input, init) => {
    requestBody = String(init?.body ?? '')
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const provider = createLocalDshWebRuntimeProvider({ port: 3080, dshVersion: '0.1.6-alpha.2', fetcher })
  const session = await provider.openSession({})
  const body = JSON.stringify({ type: 'client-request', rpcId: 'rpc-codingns', method: 'codingns/settings/get', payload: {} })
  await provider.request?.(session, { path: '/api/codingns/settings/get', method: 'POST', body })
  assert.equal(requestBody, body)
})

test('本地 DSH Web Provider 为 WebSocket 握手注入认证 Cookie', async () => {
  let socketOptions: { readonly headers?: Readonly<Record<string, string>> } | undefined
  const fetcher: typeof fetch = async (input) => {
    if (String(input).includes('?token=launch-token')) {
      return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-test=session-cookie; Path=/; HttpOnly' } })
    }
    return new Response('<html></html>', { status: 200 })
  }
  const socket = {} as never
  const provider = createLocalDshWebRuntimeProvider({
    port: 3080,
    dshVersion: '0.1.6-alpha.2',
    authenticatedUrl: 'http://127.0.0.1:3080/?token=launch-token',
    fetcher,
    websocketFactory: (_url, options) => { socketOptions = options; return socket },
  })
  const session = await provider.openSession({})
  await provider.getBoot(session)
  assert.equal(await provider.openWebSocket(session, '/api/remote.mux'), socket)
  assert.equal(socketOptions?.headers?.cookie, 'dsh-auth-test=session-cookie')
  assert.equal(socketOptions?.headers?.origin, 'http://127.0.0.1:3080')
})

test('Remote Web 将 encoding=text 的 Envelope 恢复为本地 WebSocket 文本帧', async () => {
  const listeners = new Map<string, (event: Event) => void>()
  const sent: Array<string | Uint8Array> = []
  const socket = {
    readyState: 1,
    send(value: string | Uint8Array) { sent.push(value) },
    close() { listeners.get('close')?.({} as Event) },
    addEventListener(type: string, listener: (event: Event) => void) { listeners.set(type, listener) },
    removeEventListener(type: string) { listeners.delete(type) },
  }
  const provider: DshWebRuntimeProvider = {
    async openSession() { return { sessionId: 'web-text', dshVersion: '0.1.6-alpha.2' } },
    async getBoot() { throw new Error('unused') },
    async getAsset() { throw new Error('unused') },
    async getPluginManifest() { return [] },
    async getPluginBundle() { throw new Error('unused') },
    async openWebSocket() { return socket },
  }
  const feature = createRemoteWebRuntimeFeature({ provider })
  const openSession = context('web.session.open', 's-text-session', {})
  await feature.handleStream?.(openSession.value)
  const open = context('web.ws.open', 's-text-ws', { sessionId: 'web-text', path: '/api/remote.mux' })
  const running = feature.handleStream?.(open.value)
  for (let attempt = 0; attempt < 20 && !listeners.has('close'); attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  await feature.handleMessage?.({ ...open.value, envelope: { ...open.value.envelope, type: 'web.ws.data', meta: { encoding: 'text' }, body: new TextEncoder().encode('{"type":"open"}') } }, {
    ...open.value.envelope,
    type: 'web.ws.data',
    meta: { encoding: 'text' },
    body: new TextEncoder().encode('{"type":"open"}'),
  })
  assert.equal(sent.at(-1), '{"type":"open"}')
  listeners.get('close')?.({} as Event)
  await running
})

test('Remote Web 将 /api/remote.mux 的 Buffer 文本帧恢复为 encoding=text', async () => {
  const listeners = new Map<string, (event: Event) => void>()
  const socket = {
    readyState: 1,
    send() {},
    close() { listeners.get('close')?.({} as Event) },
    addEventListener(type: string, listener: (event: Event) => void) { listeners.set(type, listener) },
    removeEventListener(type: string) { listeners.delete(type) },
  }
  const provider: DshWebRuntimeProvider = {
    async openSession() { return { sessionId: 'web-buffer', dshVersion: '0.1.6-alpha.2' } },
    async getBoot() { throw new Error('unused') },
    async getAsset() { throw new Error('unused') },
    async getPluginManifest() { return [] },
    async getPluginBundle() { throw new Error('unused') },
    async openWebSocket() { return socket },
  }
  const feature = createRemoteWebRuntimeFeature({ provider })
  const openSession = context('web.session.open', 's-buffer-session', {})
  await feature.handleStream?.(openSession.value)
  const open = context('web.ws.open', 's-buffer-ws', { sessionId: 'web-buffer', path: '/api/remote.mux' })
  const running = feature.handleStream?.(open.value)
  // openWebSocketStream 会先等待 WebSocket 打开，再异步注册 message 监听器。
  // 测试必须等到监听器存在后再注入首帧，否则会把真实实现误判为丢帧。
  for (let attempt = 0; attempt < 20 && !listeners.has('message'); attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.equal(listeners.has('message'), true)
  listeners.get('message')?.({ data: Buffer.from(JSON.stringify({ type: 'item', streamId: 'events', value: { type: 'ready' } })) } as unknown as Event)
  await Promise.resolve()
  const forwarded = open.sent.find((item) => item.type === 'web.ws.data')
  assert.equal(forwarded?.meta.encoding, 'text')
  assert.equal(new TextDecoder().decode(forwarded?.body), JSON.stringify({ type: 'item', streamId: 'events', value: { type: 'ready' } }))
  listeners.get('close')?.({} as Event)
  await running
})

test('Web 请求用稳定错误码区分「会话已失效」与「路径非法」', async () => {
  // 中继页面空白只能靠错误码定位：旧实现把 provider 抛出的普通 Error 一律
  // 归成 WEB_RUNTIME_FAILED，日志里看不出是哪种失败。
  const callRequest = async (payload: (sessionId: string) => unknown): Promise<string[]> => {
    const feature = createRemoteWebRuntimeFeature({
      provider: {
        async openSession() { return { sessionId: 'web-9', dshVersion: '0.2.0-rc.1' } },
        async getBoot() { throw new Error('unused') },
        async getAsset() { throw new Error('unused') },
        async getPluginManifest() { return [] },
        async getPluginBundle() { throw new Error('unused') },
        async openWebSocket() { throw new Error('unused') },
        async request() { return { status: 200, headers: [], body: '{}' } },
      } as DshWebRuntimeProvider,
    })
    const opened = context('web.session.open', 's-open', {})
    await feature.handleStream?.(opened.value)
    const session = JSON.parse(new TextDecoder().decode(opened.sent[0]?.body)) as { sessionId: string }
    const call = context('web.request', 's-req', payload(session.sessionId))
    await feature.handleStream?.(call.value)
    return call.sent.map((envelope) => envelope.type === 'stream.error'
      ? `${envelope.type}:${String(envelope.meta.errorCode)}`
      : envelope.type)
  }

  // feature 只发自己的响应/错误帧；stream.accepted 由网关负责。
  assert.deepEqual(await callRequest(() => ({ sessionId: 'missing', path: '/api/x' })), [
    'stream.error:WEB_SESSION_NOT_FOUND',
  ])
  assert.deepEqual(await callRequest((sessionId) => ({ sessionId, path: '/api/../etc/passwd' })), [
    'stream.error:WEB_PATH_INVALID',
  ])
  assert.deepEqual(await callRequest((sessionId) => ({ sessionId, path: '/api/settings/describe' })), [
    'web.request.response',
  ])
})
