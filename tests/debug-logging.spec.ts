import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CODINGNS4DSH_DEBUG_ENV,
  CODINGNS4DSH_DEBUG_LEVEL_ENV,
  createDebugInfoCheck,
  debugInfo,
  debugWarn,
  resolveCodingNsDebugEnabled,
  resolveCodingNsDebugLevel,
} from '../data/build/dist/shared/debug.js'

test('调试日志默认关闭', () => {
  const previous = process.env[CODINGNS4DSH_DEBUG_ENV]
  delete process.env[CODINGNS4DSH_DEBUG_ENV]
  try {
    assert.equal(resolveCodingNsDebugEnabled(), false)
    const records: unknown[][] = []
    const info = console.info
    const warn = console.warn
    console.info = (...args: unknown[]) => records.push(args)
    console.warn = (...args: unknown[]) => records.push(args)
    try {
      debugInfo('hidden')
      debugWarn('hidden')
    } finally {
      console.info = info
      console.warn = warn
    }
    assert.deepEqual(records, [])
  } finally {
    if (previous === undefined) delete process.env[CODINGNS4DSH_DEBUG_ENV]
    else process.env[CODINGNS4DSH_DEBUG_ENV] = previous
  }
})

test('高频 info 检查复用存储读取，URL 和全局调试开关立即生效', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let reads = 0
  let stored: string | null = null
  const location = { href: 'https://example.test/' }
  const localStorage = { getItem() { reads++; return stored } }
  for (const [key, value] of Object.entries({ location, localStorage, __CODINGNS4DSH_DEBUG_LEVEL__: undefined })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const enabled = createDebugInfoCheck()
  for (let i = 0; i < 100; i++) assert.equal(enabled(), false)
  assert.equal(reads, 4)
  stored = 'info'
  assert.equal(resolveCodingNsDebugLevel(), 'info')
  t.mock.timers.tick(500)
  assert.equal(enabled(), true)
  location.href += '?dshDebugLevel=warn'
  assert.equal(enabled(), false)
  Reflect.set(globalThis, '__CODINGNS4DSH_DEBUG_LEVEL__', 'info')
  assert.equal(enabled(), true)
})

test('CODINGNS4DSH_DEBUG=1 才允许调试日志输出', () => {
  const previous = process.env[CODINGNS4DSH_DEBUG_ENV]
  process.env[CODINGNS4DSH_DEBUG_ENV] = '1'
  try {
    assert.equal(resolveCodingNsDebugEnabled(), true)
    const records: unknown[][] = []
    const info = console.info
    console.info = (...args: unknown[]) => records.push(args)
    try {
      debugInfo('visible', { endpoint: 'host/status' })
    } finally {
      console.info = info
    }
    assert.deepEqual(records, [['visible', { endpoint: 'host/status' }]])
  } finally {
    if (previous === undefined) delete process.env[CODINGNS4DSH_DEBUG_ENV]
    else process.env[CODINGNS4DSH_DEBUG_ENV] = previous
  }
})

test('CODINGNS4DSH_DEBUG_LEVEL=warn 只输出警告，不输出普通调试信息', () => {
  const previousDebug = process.env[CODINGNS4DSH_DEBUG_ENV]
  const previousLevel = process.env[CODINGNS4DSH_DEBUG_LEVEL_ENV]
  delete process.env[CODINGNS4DSH_DEBUG_ENV]
  process.env[CODINGNS4DSH_DEBUG_LEVEL_ENV] = 'warn'
  try {
    assert.equal(resolveCodingNsDebugEnabled(), true)
    assert.equal(resolveCodingNsDebugLevel(), 'warn')
    const infoRecords: unknown[][] = []
    const warnRecords: unknown[][] = []
    const info = console.info
    const warn = console.warn
    console.info = (...args: unknown[]) => infoRecords.push(args)
    console.warn = (...args: unknown[]) => warnRecords.push(args)
    try {
      debugInfo('hidden')
      debugWarn('visible')
    } finally {
      console.info = info
      console.warn = warn
    }
    assert.deepEqual(infoRecords, [])
    assert.deepEqual(warnRecords, [['visible']])
  } finally {
    if (previousDebug === undefined) delete process.env[CODINGNS4DSH_DEBUG_ENV]
    else process.env[CODINGNS4DSH_DEBUG_ENV] = previousDebug
    if (previousLevel === undefined) delete process.env[CODINGNS4DSH_DEBUG_LEVEL_ENV]
    else process.env[CODINGNS4DSH_DEBUG_LEVEL_ENV] = previousLevel
  }
})

test('CODINGNS4DSH_DEBUG=warn 可作为警告模式简写', () => {
  const previous = process.env[CODINGNS4DSH_DEBUG_ENV]
  process.env[CODINGNS4DSH_DEBUG_ENV] = 'warn'
  try {
    assert.equal(resolveCodingNsDebugLevel(), 'warn')
    assert.equal(resolveCodingNsDebugEnabled(), true)
  } finally {
    if (previous === undefined) delete process.env[CODINGNS4DSH_DEBUG_ENV]
    else process.env[CODINGNS4DSH_DEBUG_ENV] = previous
  }
})
