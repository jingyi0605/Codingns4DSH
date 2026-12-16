import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { ClaudeCodeDriver } from '../data/build/dist/host/cli-adapters/claude-driver.js'
import { CodeBuddyCliDriver } from '../data/build/dist/host/cli-adapters/codebuddy-driver.js'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { CommandCodeDriver } from '../data/build/dist/host/cli-adapters/command-code-driver.js'
import { GeminiCliDriver } from '../data/build/dist/host/cli-adapters/gemini-driver.js'
import { GrokBuildDriver } from '../data/build/dist/host/cli-adapters/grok-driver.js'
import { KimiCliDriver } from '../data/build/dist/host/cli-adapters/kimi-driver.js'
import { OpenCodeDriver } from '../data/build/dist/host/cli-adapters/opencode-driver.js'
import { PiAgentDriver } from '../data/build/dist/host/cli-adapters/pi-driver.js'

function fixture(): { root: string; dispose(): void } {
  const root = mkdtempSync(join(tmpdir(), 'codingns4dsh-probe-'))
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) }
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

test('Claude 探测区分可用、已删除和损坏的原始会话', async () => {
  const files = fixture()
  try {
    const id = 'claude-session-1'
    const path = join(files.root, 'project', `${id}.jsonl`)
    write(path, `${JSON.stringify({ type: 'user', sessionId: id })}\n`)
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })
    assert.deepEqual(await driver.probeSession({ providerSessionId: id }), {
      state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: path,
    })
    assert.equal((await driver.probeSession({ providerSessionId: 'deleted' })).state, 'missing')
    write(path, `${JSON.stringify({ type: 'user', sessionId: 'other' })}\n`)
    assert.equal((await driver.probeSession({ providerSessionId: id, rawStoreRef: path })).state, 'corrupt')
    write(path, '{invalid}\n')
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'corrupt')
  } finally { files.dispose() }
})

test('Claude 在无会话标识的快照之后验证 user 记录', async () => {
  const files = fixture()
  try {
    const id = 'claude-snapshot-session'
    const path = join(files.root, 'project', `${id}.jsonl`)
    const snapshot = { type: 'file-history-snapshot', messageId: 'message-1', snapshot: { trackedFileBackups: {} } }
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })

    write(path, `${JSON.stringify(snapshot)}\r\n${JSON.stringify({ type: 'user', sessionId: id })}\n`)
    assert.deepEqual(await driver.probeSession({ providerSessionId: id }), {
      state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: path,
    })

    write(path, [snapshot, { type: 'user', sessionId: 'another-session' }, { type: 'user', sessionId: id }]
      .map((record) => JSON.stringify(record)).join('\n'))
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'corrupt')

    write(path, `${JSON.stringify(snapshot)}\n`)
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'unknown')
  } finally { files.dispose() }
})

test('Claude 验证超过 64 KiB 且末尾无换行的完整首条记录', async () => {
  const files = fixture()
  try {
    const id = 'claude-long-record'
    const path = join(files.root, 'project', `${id}.jsonl`)
    const message = { role: 'user', content: '中文'.repeat(16 * 1024) }
    write(path, JSON.stringify({ type: 'user', message, sessionId: id }))
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })

    assert.deepEqual(await driver.probeSession({ providerSessionId: id }), {
      state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: path,
    })
  } finally { files.dispose() }
})

test('Claude 在读取预算内只验证完整记录', async () => {
  const files = fixture()
  try {
    const id = 'claude-over-budget'
    const path = join(files.root, 'project', `${id}.jsonl`)
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })
    const budget = 1024 * 1024
    const user = { type: 'user', sessionId: id, message: { content: '' } }
    user.message.content = 'x'.repeat(budget - Buffer.byteLength(JSON.stringify(user)))
    const record = JSON.stringify(user)

    write(path, record)
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'available')

    user.message.content += 'x'
    write(path, `${JSON.stringify(user)}\n`)
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'unknown')

    const snapshotLine = `${JSON.stringify({ type: 'file-history-snapshot', snapshot: { trackedFileBackups: {} } })}\n`
    const preamble = snapshotLine.repeat(Math.ceil(budget / Buffer.byteLength(snapshotLine)))
    write(path, `${preamble}${JSON.stringify({ type: 'user', sessionId: id })}\n`)
    assert.equal((await driver.probeSession({ providerSessionId: id, rawStoreRef: path })).state, 'unknown')
  } finally { files.dispose() }
})

test('旧 rawStoreRef 删除后继续扫描权威目录并发现已移动会话', async () => {
  const files = fixture()
  try {
    const id = 'claude-moved-session'
    const movedPath = join(files.root, 'archived', `${id}.jsonl`)
    write(movedPath, `${JSON.stringify({ type: 'user', sessionId: id })}\n`)
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })
    assert.deepEqual(await driver.probeSession({
      providerSessionId: id,
      rawStoreRef: join(files.root, 'active', `${id}.jsonl`),
    }), {
      state: 'available',
      reason: 'Provider 原始会话可用',
      rawStoreRef: movedPath,
    })
  } finally { files.dispose() }
})

test('旧 rawStoreRef 内容已损坏或被复用时仍扫描权威目录', async () => {
  const files = fixture()
  try {
    const id = 'claude-reused-session'
    const oldPath = join(files.root, 'active', `${id}.jsonl`)
    const movedPath = join(files.root, 'archived', `${id}.jsonl`)
    write(oldPath, `${JSON.stringify({ type: 'user', sessionId: 'another-session' })}\n`)
    write(movedPath, `${JSON.stringify({ type: 'user', sessionId: id })}\n`)
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })

    assert.deepEqual(await driver.probeSession({ providerSessionId: id, rawStoreRef: oldPath }), {
      state: 'available',
      reason: 'Provider 原始会话可用',
      rawStoreRef: movedPath,
    })
  } finally { files.dispose() }
})

test('Claude 继续扫描经过探测仍无法确认的旧引用和候选文件', async () => {
  const files = fixture()
  try {
    const id = 'claude-inconclusive-hint'
    const oldPath = join(files.root, 'active', `${id}.jsonl`)
    const movedPath = join(files.root, 'archived', `${id}.jsonl`)
    write(oldPath, `${JSON.stringify({ type: 'file-history-snapshot', snapshot: { trackedFileBackups: {} } })}\n`)
    write(movedPath, `${JSON.stringify({ type: 'user', sessionId: id })}\n`)
    const driver = new ClaudeCodeDriver({ sessionRoots: [dirname(oldPath), dirname(movedPath)] })
    const expected = { state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: movedPath }

    assert.deepEqual(await driver.probeSession({ providerSessionId: id, rawStoreRef: oldPath }), expected)
    assert.deepEqual(await driver.probeSession({ providerSessionId: id }), expected)
  } finally { files.dispose() }
})

test('磁盘会话探测响应取消信号，不在超时后继续扫描', async () => {
  const files = fixture()
  try {
    const controller = new AbortController()
    controller.abort()
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })
    await assert.rejects(
      driver.probeSession({ providerSessionId: 'cancelled', signal: controller.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )
  } finally { files.dispose() }
})

test('Claude 在开始读取原始会话后仍可取消探测', async () => {
  const files = fixture()
  try {
    const id = 'claude-cancel-read'
    const path = join(files.root, 'project', `${id}.jsonl`)
    write(path, `${JSON.stringify({ type: 'user', sessionId: id })}\n`)
    const driver = new ClaudeCodeDriver({ sessionRoots: [files.root] })
    const controller = new AbortController()
    const pending = driver.probeSession({ providerSessionId: id, rawStoreRef: path, signal: controller.signal })
    controller.abort()

    await assert.rejects(pending, { name: 'AbortError' })
  } finally { files.dispose() }
})

test('CodeBuddy 仍按第一条非空记录验证会话', async () => {
  const files = fixture()
  try {
    const id = 'codebuddy-session-1'
    const path = join(files.root, 'project', `${id}.jsonl`)
    const record = JSON.stringify({ session_id: id })
    const driver = new CodeBuddyCliDriver({ sessionRoots: [files.root] })

    write(path, `\n${record}\n`)
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'available')

    write(path, `${JSON.stringify({ type: 'user' })}\n${record}\n`)
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'corrupt')
  } finally { files.dispose() }
})

test('Kimi 和 Gemini 按各自原生目录格式验证会话', async () => {
  const files = fixture()
  try {
    const kimiId = 'kimi-session-1'
    const kimiPath = join(files.root, 'kimi', 'workspace-hash', kimiId, 'context.jsonl')
    write(kimiPath, `${JSON.stringify({ id: 0, role: 'system' })}\n`)
    const kimi = new KimiCliDriver({ sessionRoots: [join(files.root, 'kimi')] })
    assert.deepEqual(await kimi.probeSession({ providerSessionId: kimiId }), {
      state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: join(files.root, 'kimi', 'workspace-hash', kimiId),
    })

    const geminiId = '26f8acca-7dc1-49ad-b80c-233c3afac316'
    const geminiPath = join(files.root, 'gemini', 'project', 'chats', 'session-2026-09-22T00-00-26f8acca.jsonl')
    write(geminiPath, `${JSON.stringify({ kind: 'session', sessionId: geminiId })}\n`)
    const gemini = new GeminiCliDriver({ sessionRoots: [join(files.root, 'gemini')] })
    assert.deepEqual(await gemini.probeSession({ providerSessionId: geminiId }), {
      state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: geminiPath,
    })
  } finally { files.dispose() }
})

test('Codex 识别压缩后的旧绑定、分帧记录和归档目录，并核对首条记录 ID', async () => {
  const files = fixture()
  try {
    const id = 'compressed-codex-thread'
    const oldPath = join(files.root, 'sessions', 'rollout-' + id + '.jsonl')
    const path = join(files.root, 'archived_sessions', 'rollout-' + id + '.jsonl.zst')
    mkdirSync(dirname(path))
    const driver = new CodexAppServerDriver({ codexHome: files.root })
    const header = JSON.stringify({ type: 'session_meta', payload: { id, padding: 'a'.repeat(24000) } })
    writeFileSync(path, Buffer.concat([
      zstdCompressSync(header.slice(0, 12000)),
      zstdCompressSync(header.slice(12000) + '\n' + 'b'.repeat(200000)),
    ]))
    for (const rawStoreRef of [undefined, oldPath, path]) {
      assert.deepEqual(await driver.probeSession({ providerSessionId: id, rawStoreRef }), {
        state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: path,
      })
    }
    writeFileSync(path, zstdCompressSync(JSON.stringify({ payload: { id: 'other' } })))
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'corrupt')
    writeFileSync(path, 'not zstd')
    assert.equal((await driver.probeSession({ providerSessionId: id })).state, 'corrupt')
    assert.equal((await driver.probeSession({ providerSessionId: 'absent' })).state, 'missing')
    write(oldPath, header + '\n')
    assert.deepEqual(await driver.probeSession({ providerSessionId: id, rawStoreRef: path }), {
      state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: oldPath,
    })
    assert.equal((await driver.probeSession({ providerSessionId: id, rawStoreRef: oldPath + '.zst' })).rawStoreRef, oldPath)
  } finally { files.dispose() }
})

test('Codex、Pi 和 Grok 只读核对原生持久化记录', async () => {
  const files = fixture()
  try {
    const codexId = 'codex-thread-1'
    const codexPath = join(files.root, 'codex', '2026', '09', '22', `rollout-${codexId}.jsonl`)
    write(codexPath, `${JSON.stringify({ type: 'session_meta', payload: { id: codexId } })}\n`)
    const codex = new CodexAppServerDriver({ sessionRoots: [join(files.root, 'codex')] })
    assert.equal((await codex.probeSession({ providerSessionId: codexId })).state, 'available')

    const piId = 'pi-session-1'
    const piPath = join(files.root, 'pi', '--workspace--', `2026-09-22_${piId}.jsonl`)
    write(piPath, `${JSON.stringify({ type: 'session', id: piId })}\n`)
    const pi = new PiAgentDriver({ sessionRoots: [join(files.root, 'pi')] })
    assert.equal((await pi.probeSession({ providerSessionId: piId })).state, 'available')

    const grokId = 'grok-session-1'
    const grokPath = join(files.root, 'grok', '%2Fworkspace', grokId, 'updates.jsonl')
    write(grokPath, '')
    const grok = new GrokBuildDriver({ sessionRoots: [join(files.root, 'grok')] })
    assert.deepEqual(await grok.probeSession({ providerSessionId: grokId }), {
      state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: join(files.root, 'grok', '%2Fworkspace', grokId),
    })
  } finally { files.dispose() }
})

test('OpenCode 仅把权威 404 认定为删除，服务异常认定为不可达', async () => {
  const available = new OpenCodeDriver({
    binaries: [], serverUrls: ['http://opencode.test'],
    fetch: async (url: string) => {
      if (url.endsWith('/global/health')) return new Response('{}', { status: 200 })
      if (url.endsWith('/session/remote-1')) return new Response(JSON.stringify({ id: 'remote-1' }), { status: 200 })
      return new Response('{}', { status: 404 })
    },
  })
  assert.equal((await available.probeSession({ providerSessionId: 'remote-1' })).state, 'available')
  assert.equal((await available.probeSession({ providerSessionId: 'deleted' })).state, 'missing')

  const offline = new OpenCodeDriver({
    binaries: [], serverUrls: ['http://offline.test'], fetch: async () => { throw new Error('offline') },
  })
  assert.equal((await offline.probeSession({ providerSessionId: 'remote-1' })).state, 'unreachable')
})

test('无绑定会话保持未知，Command Code 会校验原生会话文件', async () => {
  const files = fixture()
  try {
    const claude = new ClaudeCodeDriver({ sessionRoots: [files.root] })
    assert.equal((await claude.probeSession({})).state, 'unknown')
    const command = new CommandCodeDriver({ binaries: [] })
    assert.equal((await command.probeSession({ providerSessionId: 'ignored' })).state, 'missing')
  } finally { files.dispose() }
})

test('Command Code 会话探测响应取消信号', async () => {
  const controller = new AbortController()
  controller.abort()
  const driver = new CommandCodeDriver({ binaries: [] })
  await assert.rejects(
    driver.probeSession({ providerSessionId: 'cancelled', signal: controller.signal }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  )
})
