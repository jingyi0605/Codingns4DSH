import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readTrimmedEnv, resolveStateDirectory } from '../data/build/dist/host/state-directory.js'

function withHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'dma-state-dir-'))
  try { run(home) } finally { rmSync(home, { recursive: true, force: true }) }
}

test('全新安装默认使用 ~/.config/dma', () => {
  withHome((home) => {
    assert.equal(resolveStateDirectory({ env: {}, homeDir: home }), join(home, '.config', 'dma'))
  })
})

test('已有 ~/.config/codingns4dsh 时继续使用，不搬迁', () => {
  withHome((home) => {
    mkdirSync(join(home, '.config', 'codingns4dsh'), { recursive: true })
    assert.equal(resolveStateDirectory({ env: {}, homeDir: home }), join(home, '.config', 'codingns4dsh'))
  })
})

test('环境变量优先于已有旧目录，新变量优先于旧变量', () => {
  withHome((home) => {
    mkdirSync(join(home, '.config', 'codingns4dsh'), { recursive: true })
    assert.equal(resolveStateDirectory({ env: { CODINGNS4DSH_STATE_DIR: '/tmp/old-env' }, homeDir: home }), '/tmp/old-env')
    assert.equal(resolveStateDirectory({ env: { CODINGNS4DSH_STATE_DIR: '/tmp/old-env', DMA_STATE_DIR: '/tmp/new-env' }, homeDir: home }), '/tmp/new-env')
  })
})

test('环境变量为空串或纯空白时视为未设置，不会落到当前工作目录', () => {
  withHome((home) => {
    const expected = join(home, '.config', 'dma')
    assert.equal(resolveStateDirectory({ env: { DMA_STATE_DIR: '', CODINGNS4DSH_STATE_DIR: '   ' }, homeDir: home }), expected)
    assert.equal(resolveStateDirectory({ env: { DMA_STATE_DIR: '  ', CODINGNS4DSH_STATE_DIR: '/tmp/old-env ' }, homeDir: home }), '/tmp/old-env')
  })
})

test('显式参数优先于环境变量；空白参数被忽略', () => {
  withHome((home) => {
    const env = { DMA_STATE_DIR: '/tmp/env' }
    assert.equal(resolveStateDirectory({ explicit: ' /tmp/explicit ', env, homeDir: home }), '/tmp/explicit')
    assert.equal(resolveStateDirectory({ explicit: '   ', env, homeDir: home }), '/tmp/env')
  })
})

test('解析只读不写：全新安装解析后不会创建目录', () => {
  withHome((home) => {
    resolveStateDirectory({ env: {}, homeDir: home })
    assert.equal(existsSync(join(home, '.config')), false)
  })
})

test('readTrimmedEnv 把空串当作未设置', () => {
  assert.equal(readTrimmedEnv('X', { X: '' }), undefined)
  assert.equal(readTrimmedEnv('X', { X: '  v ' }), 'v')
  assert.equal(readTrimmedEnv('X', {}), undefined)
})
