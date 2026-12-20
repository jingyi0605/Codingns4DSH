import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ArchiveTimestampTracker } from '../src/host/session-cleanup/archive-timestamps.js'
import { SessionCleanupService } from '../src/host/session-cleanup/service.js'

test('ArchiveTimestampTracker records archive/unarchive events, preserves first timestamp, and persists across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-archive-ts-'))
  try {
    const bus = new EventEmitter()
    let clock = 1_700_000_000_000
    const dshContext = {
      on(event: string, listener: (payload: unknown) => void) {
        bus.on(event, listener)
        return () => { bus.off(event, listener) }
      },
    }

    const tracker = new ArchiveTimestampTracker({
      stateDirectory: dir,
      dshContext,
      now: () => clock,
    })

    bus.emit('workspace/session-archived', { sessionId: 'sess-1' })
    assert.equal(tracker.get('sess-1'), 1_700_000_000_000)

    // Repeated archive event does not overwrite the original archive timestamp.
    clock += 60_000
    bus.emit('workspace/session-archived', { sessionId: 'sess-1' })
    assert.equal(tracker.get('sess-1'), 1_700_000_000_000)

    bus.emit('workspace/session-archived', { sessionId: 'sess-2' })
    assert.equal(tracker.get('sess-2'), 1_700_000_060_000)

    await tracker.flush()
    tracker.dispose()

    // Reload from disk.
    const reloaded = new ArchiveTimestampTracker({ stateDirectory: dir, now: () => clock })
    assert.equal(reloaded.get('sess-1'), 1_700_000_000_000)
    assert.equal(reloaded.get('sess-2'), 1_700_000_060_000)

    // Unarchiving removes timestamp.
    const bus2 = new EventEmitter()
    const tracker2 = new ArchiveTimestampTracker({
      stateDirectory: dir,
      dshContext: {
        on(event: string, listener: (payload: unknown) => void) {
          bus2.on(event, listener)
          return () => { bus2.off(event, listener) }
        },
      },
      now: () => clock,
    })
    bus2.emit('workspace/session-unarchiving', { sessionId: 'sess-1' })
    assert.equal(tracker2.get('sess-1'), undefined)
    assert.equal(tracker2.get('sess-2'), 1_700_000_060_000)
    await tracker2.flush()
    tracker2.dispose()

    const afterUnarchive = new ArchiveTimestampTracker({ stateDirectory: dir })
    assert.equal(afterUnarchive.get('sess-1'), undefined)
    assert.equal(afterUnarchive.get('sess-2'), 1_700_000_060_000)
    reloaded.dispose()
    afterUnarchive.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ArchiveTimestampTracker degrades gracefully on corrupted state file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-archive-ts-bad-'))
  try {
    await writeFile(join(dir, 'session-archive-timestamps.json'), '{not valid json', 'utf8')
    const tracker = new ArchiveTimestampTracker({ stateDirectory: dir, now: () => 123456 })
    assert.equal(tracker.get('sess-1'), undefined)
    tracker.record('sess-1')
    await tracker.flush()
    tracker.dispose()

    const reloaded = new ArchiveTimestampTracker({ stateDirectory: dir })
    assert.equal(reloaded.get('sess-1'), 123456)
    assert.deepEqual(reloaded.toRecord(), { 'sess-1': 123456 })
    reloaded.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionCleanupService reuses shared Host ArchiveTimestampTracker without disposing it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-archive-ts-shared-'))
  try {
    const bus = new EventEmitter()
    let clock = 1_750_000_000_000
    const dshContext = {
      on(event: string, listener: (payload: unknown) => void) {
        bus.on(event, listener)
        return () => { bus.off(event, listener) }
      },
    }
    const shared = new ArchiveTimestampTracker({ stateDirectory: dir, dshContext, now: () => clock })
    const service = new SessionCleanupService({
      dshContext,
      stateDirectory: dir,
      archiveTimestamps: shared,
      now: () => clock,
    })

    assert.equal(service.archiveTimestamps, shared)
    bus.emit('workspace/session-archived', { sessionId: 'sess-before-dispose' })
    assert.deepEqual(shared.toRecord(), { 'sess-before-dispose': 1_750_000_000_000 })

    // Disposing SessionCleanupService must keep the Host-owned tracker active.
    service.dispose()
    clock += 90_000
    bus.emit('workspace/session-archived', { sessionId: 'sess-after-dispose' })
    assert.deepEqual(shared.toRecord(), {
      'sess-before-dispose': 1_750_000_000_000,
      'sess-after-dispose': 1_750_000_090_000,
    })

    await shared.flush()
    shared.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
