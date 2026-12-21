import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ACTIVATION_LOG_FILENAME,
  ACTIVATION_LOG_MAX_BYTES,
  installActivationFailureLog,
  resolveActivationLogPath,
  type ActivationLogRecord,
} from '../src/host/activation-failure-log.js'

type Listener = (fiber: unknown) => void

function makeContext(entries: Array<{ fiber?: unknown }> = []) {
  const listeners: Listener[] = []
  const options: unknown[] = []
  const ctx = {
    on: (_name: string, listener: Listener, listenerOptions: unknown) => {
      listeners.push(listener)
      options.push(listenerOptions)
      return () => true
    },
    loader: { entries: () => entries },
  }
  return { ctx: ctx as never, emit: (fiber: unknown) => { for (const listener of listeners) listener(fiber) }, options }
}

function collector() {
  const records: ActivationLogRecord[] = []
  return { records, write: async (record: ActivationLogRecord) => { records.push(record) } }
}

const fixedNow = () => new Date('2026-12-14T03:11:37.000Z')

test('组件进入失败状态时记下错误原文和所属条目', () => {
  const { ctx, emit, options } = makeContext()
  const { records, write } = collector()
  installActivationFailureLog(ctx, { source: 'host', write, now: fixedNow })
  assert.deepEqual(options, [{ global: true }])

  const entryFiber = { name: '@jingyi0605/dsh-more-agents', state: 2, entry: { options: { id: '@jingyi0605/dsh-more-agents', name: '@jingyi0605/dsh-more-agents' } } }
  const error = new Error('service "terminalController" has been registered at <TerminalController>')
  emit({ name: 'inject-child', state: 3, _error: error, parent: { fiber: entryFiber } })
  emit({ name: 'healthy', state: 2 })

  assert.equal(records.length, 1)
  const [record] = records
  assert.equal(record?.event, 'failed')
  assert.equal(record?.source, 'host')
  assert.equal(record?.fiber, 'inject-child')
  assert.equal(record?.entryId, '@jingyi0605/dsh-more-agents')
  assert.equal(record?.error?.message, error.message)
  assert.match(record?.error?.stack ?? '', /has been registered/u)
  assert.equal(record?.time, '2026-12-14T03:11:37.000Z')
  assert.equal(record?.pid, process.pid)
})

test('两个入口同时监听时同一次失败只记一行，换了新错误再记', () => {
  const { ctx, emit } = makeContext()
  const { records, write } = collector()
  installActivationFailureLog(ctx, { source: 'host', write })
  installActivationFailureLog(ctx, { source: 'directory-picker-pin', write })

  const fiber = { name: 'dup', state: 3, _error: new Error('first') } as { name: string; state: number; _error: unknown }
  emit(fiber)
  emit(fiber)
  assert.equal(records.length, 1)

  fiber._error = new Error('second')
  emit(fiber)
  assert.deepEqual(records.map((record) => record.error?.message), ['first', 'second'])
})

test('挂监听前已经失败的条目会被补记，非 Error 的失败也保留文字', () => {
  const { ctx } = makeContext([
    { fiber: { name: 'official-row', state: 3, _error: 'fiber state 5', entry: { options: { id: 'terminal-controller' } } } },
    { fiber: { name: 'ok-row', state: 2 } },
    {},
  ])
  const { records, write } = collector()
  installActivationFailureLog(ctx, { source: 'directory-picker-pin', write })
  assert.equal(records.length, 1)
  assert.equal(records[0]?.entryId, 'terminal-controller')
  assert.deepEqual(records[0]?.error, { message: 'fiber state 5' })
})

test('上下文没有事件接口时不抛错，入口仍能启动', () => {
  const { records, write } = collector()
  const log = installActivationFailureLog({} as never, { source: 'host', write })
  log('apply')
  assert.deepEqual(records.map((record) => record.event), ['apply'])
})

test('默认写入状态目录下的 logs，超过上限先轮转', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-activation-log-'))
  try {
    assert.equal(
      resolveActivationLogPath({ CODINGNS4DSH_STATE_DIR: dir }),
      join(dir, 'logs', ACTIVATION_LOG_FILENAME),
    )
    const filePath = join(dir, 'logs', ACTIVATION_LOG_FILENAME)
    const { ctx, emit } = makeContext()
    const log = installActivationFailureLog(ctx, { source: 'host', filePath })
    log('apply')
    emit({ name: 'broken', state: 3, _error: new Error('boom') })
    log('dispose')
    // 写入是排队异步追加，再排一条并等它落盘。
    await new Promise((resolve) => setTimeout(resolve, 50))
    const lines = (await readFile(filePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as ActivationLogRecord)
    assert.deepEqual(lines.map((line) => line.event), ['apply', 'failed', 'dispose'])

    await writeFile(filePath, 'x'.repeat(ACTIVATION_LOG_MAX_BYTES + 1))
    log('apply')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal((await stat(`${filePath}.1`)).size, ACTIVATION_LOG_MAX_BYTES + 1)
    assert.equal((await readFile(filePath, 'utf8')).trim().split('\n').length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
