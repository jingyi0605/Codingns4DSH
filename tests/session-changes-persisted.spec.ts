import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { readSessionChangedFiles, readSessionWrittenPaths } from '../data/build/dist/host/session-changes.js'

test('DSH 重启后未激活会话通过 sessionQuery.observeSession 被动读取历史变更并识别首字母大写 Path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-session-query-'))
  let disposed = 0
  try {
    const result = await readSessionChangedFiles({
      nativeSessions: { get: () => undefined } as never,
      dshContext: {
        get: (name: string) => name !== 'sessionQuery' ? undefined : {
          observeSession: async (sessionId: string, options: { projectionMode?: string }) => {
            assert.equal(sessionId, 'restarted-session')
            assert.equal(options?.projectionMode, 'none')
            return {
              events: [
                { type: 'tool/call', data: { callId: 'agy-1', name: 'edit', arguments: JSON.stringify({ Path: join(root, 'src/agy.ts'), Target: 'a', Replacement: 'b' }) } },
                { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'agy-1', content: [] } } },
                { type: 'tool/call', data: { callId: 'agy-read', name: 'read', arguments: JSON.stringify({ Path: join(root, 'src/read-only.ts') }) } },
                { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'agy-read', content: [] } } },
              ],
              [Symbol.dispose]() { disposed += 1 },
            }
          },
        },
      } as never,
    } as never, 'restarted-session', root)
    assert.deepEqual(result.paths, ['src/agy.ts'])
    assert.equal(disposed, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sessionQuery 仅提供 readSession 时同样可恢复重启后的写入路径', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-session-read-'))
  try {
    const target = join(root, 'src/from-read-session.ts')
    const written = await readSessionWrittenPaths({
      nativeSessions: { get: () => undefined } as never,
      dshContext: {
        get: (name: string) => name !== 'sessionQuery' ? undefined : {
          readSession: async (sessionId: string) => {
            assert.equal(sessionId, 'read-session-id')
            return {
              events: [
                { type: 'tool/call', data: { callId: 'w-1', name: 'write', arguments: JSON.stringify({ Path: target, Content: 'ok' }) } },
                { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'w-1', content: [] } } },
              ],
            }
          },
        },
      } as never,
    } as never, 'read-session-id')
    assert.deepEqual(written, [target])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sessionQuery 不可用时通过 sessionPersistence 定位并解压多帧 .jsonl.zstd 会话日志', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-session-zstd-'))
  const logPath = join(root, 'session.v4.jsonl.zstd')
  try {
    const frame1 = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', version: 4, id: 'zstd-session' })}\n`))
    const frame2 = zstdCompressSync(Buffer.from([
      JSON.stringify({ type: 'tool/call', data: { callId: 'write-1', name: 'write', arguments: JSON.stringify({ Path: join(root, 'src/frame2.ts'), Content: 'ok' }) } }),
      JSON.stringify({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'write-1', content: [] } } }),
    ].join('\n') + '\n'))
    const frame3 = zstdCompressSync(Buffer.from([
      JSON.stringify({ type: 'tool/call', data: { callId: 'edit-2', name: 'edit', arguments: JSON.stringify({ file_path: 'src/frame3.ts', old_string: 'x', new_string: 'y' }) } }),
      JSON.stringify({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'edit-2', content: [] }, meta: { diffs: [{ path: 'src/from-meta.ts', oldText: '', newText: 'ok' }] } } }),
    ].join('\n') + '\n'))
    // 末尾拼接一段截断帧，验证前面完整帧仍能正常解析。
    const truncatedTail = frame3.subarray(0, 6)
    await writeFile(logPath, Buffer.concat([frame1, frame2, frame3, truncatedTail]))

    const result = await readSessionChangedFiles({
      nativeSessions: { get: () => undefined } as never,
      dshContext: {
        get: (name: string) => name !== 'sessionPersistence' ? undefined : {
          stat: async (id: string) => id === 'zstd-session' ? { location: { kind: 'file', path: logPath } } : undefined,
        },
      } as never,
    } as never, 'zstd-session', root)
    assert.deepEqual(result.paths, ['src/frame2.ts', 'src/frame3.ts', 'src/from-meta.ts'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('损坏的 .jsonl.zstd 会话日志降级为空列表而不抛出异常', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-session-zstd-bad-'))
  const logPath = join(root, 'session.v4.jsonl.zstd')
  try {
    await writeFile(logPath, Buffer.from('not-a-valid-zstd-stream'))
    const result = await readSessionChangedFiles({
      nativeSessions: {
        get: () => ({ snapshotEvents: () => [], rawStoreRef: logPath }),
      } as never,
    } as never, 'broken-zstd', root)
    assert.deepEqual(result.paths, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('session history sources with no changed paths fall back to the persisted log', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-session-fallback-'))
  const logPath = join(root, 'session.jsonl')
  try {
    const events = [
      { type: 'tool/call', data: { callId: 'persisted-write', name: 'write', arguments: JSON.stringify({ file_path: 'src/persisted.ts' }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'persisted-write', content: [] } } },
    ]
    await writeFile(logPath, events.map(event => JSON.stringify(event)).join('\n'))

    const snapshot = {
      id: 'fallback-session',
      rawStoreRef: logPath,
      snapshotEvents: () => [{ type: 'turn/start', data: { turn: 2 } }],
    }
    const sources = {
      'live snapshot': { nativeSessions: { get: () => snapshot } },
      'remote snapshot': { nativeSessions: { get: () => undefined, listRemote: async () => [snapshot] } },
      'empty passive query': {
        dshContext: {
          sessionQuery: { observeSession: async () => ({ events: [] }) },
          sessionPersistence: { stat: async () => ({ location: { path: logPath } }) },
        },
      },
    }
    for (const [source, services] of Object.entries(sources)) {
      await context.test(source, async () => {
        const result = await readSessionChangedFiles(services as never, snapshot.id, root)
        assert.deepEqual(result.paths, ['src/persisted.ts'])
      })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('live sessions with zero changed paths skip sessionQuery.observeSession and persisted log reads refresh on file change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-session-cache-'))
  const logPath = join(root, 'session.jsonl')
  let observeCalls = 0
  try {
    await writeFile(logPath, `${JSON.stringify({ type: 'turn/start', data: { turn: 1 } })}\n`)
    const liveSession = {
      id: 'live-empty-session',
      rawStoreRef: logPath,
      snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
    }
    const services = {
      nativeSessions: { get: () => liveSession },
      dshContext: {
        get: (name: string) => name !== 'sessionQuery' ? undefined : {
          observeSession: async () => {
            observeCalls += 1
            return { events: [] }
          },
        },
      },
    }
    assert.deepEqual((await readSessionChangedFiles(services as never, liveSession.id, root)).paths, [])
    assert.deepEqual((await readSessionChangedFiles(services as never, liveSession.id, root)).paths, [])
    assert.equal(observeCalls, 0)

    // Updating the persisted log invalidates the stat-keyed cache immediately.
    await writeFile(logPath, [
      JSON.stringify({ type: 'turn/start', data: { turn: 1 } }),
      JSON.stringify({ type: 'tool/call', data: { callId: 'w-2', name: 'write', arguments: JSON.stringify({ file_path: 'src/updated.ts' }) } }),
      JSON.stringify({ type: 'tool/result', data: { message: { toolCallId: 'w-2', content: [] } } }),
    ].join('\n'))
    assert.deepEqual((await readSessionChangedFiles(services as never, liveSession.id, root)).paths, ['src/updated.ts'])
    assert.equal(observeCalls, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
