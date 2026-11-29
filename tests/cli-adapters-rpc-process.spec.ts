import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as nextTick } from 'node:timers/promises'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import { JsonRpcProcess, type JsonRpcMessage } from '../src/host/cli-adapters/json-rpc-process.js'

type WriteCallback = (error?: Error | null) => void

function fixture(onWrite: (message: JsonRpcMessage, callback: WriteCallback) => void = (_message, callback) => callback()) {
  const messages: JsonRpcMessage[] = []
  let kills = 0
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new Writable({
      write(data, _encoding, callback) {
        const message = JSON.parse(String(data)) as JsonRpcMessage
        messages.push(message)
        onWrite(message, callback)
      },
    }),
    kill() {
      kills++
      child.stdout.end()
      child.stderr.end()
      child.emit('close', 0)
      return true
    },
  })
  const rpc = new JsonRpcProcess({ command: 'fixture-agent', spawn: (() => child) as never })
  return { rpc, child, messages, kills: () => kills }
}

test('JSON-RPC stdin 异步 EPIPE 拒绝所有 pending 请求并只通知一次退出', { timeout: 2_000 }, async (t) => {
  let completeWrite: WriteCallback | undefined
  const { rpc, child, kills } = fixture((_message, callback) => { completeWrite = callback })
  t.after(() => rpc.dispose())
  const exits: Error[] = []
  rpc.addExitListener(error => exits.push(error))
  const failure = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  const first = assert.rejects(rpc.request('session/prompt'), error => error === failure)
  const second = assert.rejects(rpc.request('session/new'), error => error === failure)
  assert.ok(completeWrite)
  completeWrite(failure)
  await Promise.all([first, second])
  assert.equal(rpc.isClosed, true)
  assert.deepEqual(exits, [failure])
  assert.equal(kills(), 1)
  assert.throws(() => rpc.notify('session/cancel'), /已关闭/u)
  rpc.dispose()
  child.stdin.emit('error', failure)
  assert.deepEqual(exits, [failure])
  assert.equal(kills(), 1)
})

for (const killOnAbort of [false, true]) {
  test(`JSON-RPC 取消后释放进程仍接住迟到的 EPIPE（killOnAbort=${killOnAbort}）`, { timeout: 2_000 }, async (t) => {
    let completeCancel: WriteCallback | undefined
    const { rpc, messages } = fixture((message, callback) => {
      if (message.method === '$/cancelRequest') completeCancel = callback
      else callback()
    })
    t.after(() => rpc.dispose())
    const exits: Error[] = []
    rpc.addExitListener(error => exits.push(error))
    const controller = new AbortController()
    const cancelled = assert.rejects(rpc.request('session/prompt', {}, {
      signal: controller.signal, killOnAbort,
    }), /请求已取消/u)
    controller.abort()
    if (!killOnAbort) rpc.notify('session/cancel', { sessionId: 'fixture-session' })
    rpc.dispose()
    await cancelled
    assert.ok(messages.some(message => message.method === '$/cancelRequest'))
    assert.ok(completeCancel)
    completeCancel(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    // Writable 在回调之后异步发出 error；此时 dispose 已完成，监听仍须有效。
    await nextTick()
    assert.equal(rpc.isClosed, true)
    assert.equal(exits.length, 1)
  })
}

for (const stream of ['stdout', 'stderr'] as const) {
  test(`JSON-RPC ${stream} 异步错误结束当前请求且不击穿宿主`, { timeout: 2_000 }, async (t) => {
    const { rpc, child } = fixture()
    t.after(() => rpc.dispose())
    const failure = new Error(`${stream} pipe closed`)
    const failed = assert.rejects(rpc.request('session/prompt'), error => error === failure)
    child[stream].destroy(failure)
    await failed
    assert.equal(rpc.isClosed, true)
  })
}

test('JSON-RPC 正常响应保持可复用，主动释放只通知一次退出', async (t) => {
  const { rpc, child, messages } = fixture()
  t.after(() => rpc.dispose())
  const exits: Error[] = []
  rpc.addExitListener(error => exits.push(error))
  for (const method of ['initialize', 'session/new']) {
    const response = rpc.request(method)
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: messages.at(-1)!.id, result: { method } })}\n`)
    assert.deepEqual(await response, { method })
    assert.equal(rpc.isClosed, false)
  }
  rpc.dispose()
  rpc.dispose()
  assert.equal(exits.length, 1)
})
