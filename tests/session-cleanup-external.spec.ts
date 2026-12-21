import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { runSqliteWithAsyncBusyRetry } from '../src/host/session-cleanup/external/fs-utils.js'
import { ExternalSessionCleanupRegistry } from '../src/host/session-cleanup/external/registry.js'
import type { ExternalCleanupEnv } from '../src/host/session-cleanup/external/types.js'

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

async function writeAgedFile(filePath: string, content: string, ageMs = 120_000): Promise<void> {
  await mkdir(join(filePath, '..'), { recursive: true })
  await writeFile(filePath, content, 'utf8')
  const t = new Date(Date.now() - ageMs)
  await utimes(filePath, t, t)
}

test('ExternalSessionCleanupRegistry registers all 17 external adapters', () => {
  const registry = new ExternalSessionCleanupRegistry()
  const expected = [
    'antigravity', 'claude-code', 'codebuddy', 'codex', 'command-code',
    'cursor-cli', 'doubao', 'gemini', 'grok', 'kimi', 'kiro-cli',
    'mcode', 'opencode', 'pi', 'qoder', 'qoder-cn', 'workbuddy', 'zcode',
  ]
  assert.deepEqual(registry.registeredAdapterIds(), expected)
})

test('Claude Code handler trashes and restores transcript, subagent dir, file-history, session-env, todos while leaving history.jsonl untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-ext-claude-'))
  try {
    const claudeDir = join(root, '.claude')
    const id = 'claude-sess-001'
    const transcript = join(claudeDir, 'projects', '-proj', `${id}.jsonl`)
    const subDirFile = join(claudeDir, 'projects', '-proj', id, 'subagent.jsonl')
    const fileHist = join(claudeDir, 'file-history', id, 'v1.txt')
    const sessionEnv = join(claudeDir, 'session-env', id, 'env.json')
    const todoFile = join(claudeDir, 'todos', `${id}-agent-1.json`)
    const sharedHistory = join(claudeDir, 'history.jsonl')

    await writeAgedFile(transcript, '{"type":"user"}\n')
    await writeAgedFile(subDirFile, '{"type":"sub"}\n')
    await writeAgedFile(fileHist, 'snap')
    await writeAgedFile(sessionEnv, '{}')
    await writeAgedFile(todoFile, '[]')
    await writeAgedFile(sharedHistory, '{"prompt":"keep me"}\n')

    const registry = new ExternalSessionCleanupRegistry()
    const handler = registry.get('claude-code')!
    const env: ExternalCleanupEnv = { homeDir: root, claudeConfigDir: claudeDir }
    const trashEntryDir = join(root, 'trash', 't1')
    const externalTrashDir = join(trashEntryDir, 'external')

    const manifest = await handler.moveToTrash({
      target: { adapterId: 'claude-code', providerSessionId: id, rawStoreRef: transcript },
      externalTrashDir,
      trashEntryDir,
      now: Date.now(),
      env,
    })

    assert.equal(manifest.mode, 'moved')
    assert.ok(manifest.movedItems.length >= 5)
    assert.equal(await exists(transcript), false)
    assert.equal(await exists(subDirFile), false)
    assert.equal(await exists(fileHist), false)
    assert.equal(await exists(sessionEnv), false)
    assert.equal(await exists(todoFile), false)
    // Shared history.jsonl MUST remain intact.
    assert.equal(await exists(sharedHistory), true)

    // Restore puts every file back.
    await handler.restoreFromTrash({ manifest, externalTrashDir, trashEntryDir, env })
    assert.equal(await exists(transcript), true)
    assert.equal(await exists(subDirFile), true)
    assert.equal(await exists(fileHist), true)
    assert.equal(await exists(sessionEnv), true)
    assert.equal(await exists(todoFile), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex handler trashes and restores rollout files + local_thread_catalog SQLite rows while keeping session_index.jsonl', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-ext-codex-'))
  try {
    const codexHome = join(root, '.codex')
    const id = 'codex-thread-42'
    const rollout = join(codexHome, 'sessions', '2026', '12', `rollout-${id}.jsonl`)
    const sharedIndex = join(codexHome, 'session_index.jsonl')
    const catalogDb = join(codexHome, 'sqlite', 'codex.db')

    await writeAgedFile(rollout, '{"type":"session_meta"}\n')
    await writeAgedFile(sharedIndex, '{"id":"codex-thread-42"}\n')
    await mkdir(join(codexHome, 'sqlite'), { recursive: true })
    const db = new DatabaseSync(catalogDb)
    db.exec(`
      CREATE TABLE local_thread_catalog (thread_id TEXT PRIMARY KEY, title TEXT, revision INTEGER);
      CREATE TABLE local_thread_catalog_sync_state (id INTEGER PRIMARY KEY, catalog_revision INTEGER);
      INSERT INTO local_thread_catalog VALUES ('${id}', 'Fix bug', 1), ('other-thread', 'Keep', 1);
      INSERT INTO local_thread_catalog_sync_state VALUES (1, 10);
    `)
    db.close()

    const registry = new ExternalSessionCleanupRegistry()
    const handler = registry.get('codex')!
    const env: ExternalCleanupEnv = { homeDir: root, codexHome }
    const trashEntryDir = join(root, 'trash', 't-codex')
    const externalTrashDir = join(trashEntryDir, 'external')

    const manifest = await handler.moveToTrash({
      target: { adapterId: 'codex', providerSessionId: id },
      externalTrashDir,
      trashEntryDir,
      now: Date.now(),
      env,
    })

    assert.equal(manifest.mode, 'moved')
    assert.equal(await exists(rollout), false)
    assert.equal(await exists(sharedIndex), true)
    assert.equal(manifest.codexCatalogRows?.length, 1)

    const verifyAfterTrash = new DatabaseSync(catalogDb)
    assert.equal(
      verifyAfterTrash.prepare(`SELECT count(*) AS c FROM local_thread_catalog WHERE thread_id = ?`).get(id)?.c,
      0,
    )
    assert.equal(
      verifyAfterTrash.prepare(`SELECT count(*) AS c FROM local_thread_catalog WHERE thread_id = 'other-thread'`).get()?.c,
      1,
    )
    assert.equal(
      verifyAfterTrash.prepare(`SELECT catalog_revision AS r FROM local_thread_catalog_sync_state WHERE id = 1`).get()?.r,
      11,
    )
    verifyAfterTrash.close()

    await handler.restoreFromTrash({ manifest, externalTrashDir, trashEntryDir, env })
    assert.equal(await exists(rollout), true)
    const verifyAfterRestore = new DatabaseSync(catalogDb)
    const restoredRow = verifyAfterRestore.prepare(`SELECT title FROM local_thread_catalog WHERE thread_id = ?`).get(id) as { title?: string } | undefined
    assert.equal(restoredRow?.title, 'Fix bug')
    verifyAfterRestore.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Grok handler drops and restores session_search.sqlite rows alongside session folder', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-ext-grok-'))
  try {
    const grokHome = join(root, '.grok')
    const id = 'grok-sess-9'
    const updates = join(grokHome, 'sessions', 'proj-a', id, 'updates.jsonl')
    const searchDb = join(grokHome, 'sessions', 'session_search.sqlite')

    await writeAgedFile(updates, '{"type":"init"}\n')
    const db = new DatabaseSync(searchDb)
    db.exec(`
      CREATE TABLE session_docs (session_id TEXT PRIMARY KEY, title TEXT, content TEXT);
      CREATE TABLE session_docs_fts (session_id TEXT, content TEXT);
      CREATE TRIGGER session_docs_ad AFTER DELETE ON session_docs BEGIN
        DELETE FROM session_docs_fts WHERE session_id = old.session_id;
      END;
      CREATE TRIGGER session_docs_ai AFTER INSERT ON session_docs BEGIN
        INSERT INTO session_docs_fts(session_id, content) VALUES (new.session_id, new.content);
      END;
      INSERT INTO session_docs VALUES ('${id}', 'Grok task', 'hello world');
    `)
    db.close()

    const registry = new ExternalSessionCleanupRegistry()
    const handler = registry.get('grok')!
    const env: ExternalCleanupEnv = { homeDir: root, grokHome }
    const trashEntryDir = join(root, 'trash', 't-grok')
    const externalTrashDir = join(trashEntryDir, 'external')

    const manifest = await handler.moveToTrash({
      target: { adapterId: 'grok', providerSessionId: id },
      externalTrashDir,
      trashEntryDir,
      now: Date.now(),
      env,
    })

    assert.equal(manifest.mode, 'moved')
    assert.equal(await exists(updates), false)
    assert.ok(manifest.grokSearchBackupFile)

    const checkDeleted = new DatabaseSync(searchDb)
    assert.equal(checkDeleted.prepare(`SELECT count(*) AS c FROM session_docs WHERE session_id = ?`).get(id)?.c, 0)
    assert.equal(checkDeleted.prepare(`SELECT count(*) AS c FROM session_docs_fts WHERE session_id = ?`).get(id)?.c, 0)
    checkDeleted.close()

    await handler.restoreFromTrash({ manifest, externalTrashDir, trashEntryDir, env })
    assert.equal(await exists(updates), true)
    const checkRestored = new DatabaseSync(searchDb)
    assert.equal(checkRestored.prepare(`SELECT title FROM session_docs WHERE session_id = ?`).get(id)?.title, 'Grok task')
    assert.equal(checkRestored.prepare(`SELECT count(*) AS c FROM session_docs_fts WHERE session_id = ?`).get(id)?.c, 1)
    checkRestored.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Antigravity handler trashes and restores brain, conversations db+wal, and annotations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-ext-agy-'))
  try {
    const agyHome = join(root, '.gemini', 'antigravity-cli')
    const id = 'agy-conv-77'
    const brainFile = join(agyHome, 'brain', id, 'notes.md')
    const dbFile = join(agyHome, 'conversations', `${id}.db`)
    const walFile = join(agyHome, 'conversations', `${id}.db-wal`)
    const annFile = join(agyHome, 'annotations', `${id}.pbtxt`)

    await writeAgedFile(brainFile, '# notes')
    await writeAgedFile(dbFile, 'sqlite-bytes')
    await writeAgedFile(walFile, 'wal-bytes')
    await writeAgedFile(annFile, 'ann: 1')

    const registry = new ExternalSessionCleanupRegistry()
    const handler = registry.get('antigravity')!
    const env: ExternalCleanupEnv = { homeDir: root, antigravityHome: agyHome }
    const trashEntryDir = join(root, 'trash', 't-agy')
    const externalTrashDir = join(trashEntryDir, 'external')

    const manifest = await handler.moveToTrash({
      target: { adapterId: 'antigravity', providerSessionId: id },
      externalTrashDir,
      trashEntryDir,
      now: Date.now(),
      env,
    })

    assert.equal(manifest.mode, 'moved')
    assert.equal(await exists(brainFile), false)
    assert.equal(await exists(dbFile), false)
    assert.equal(await exists(walFile), false)
    assert.equal(await exists(annFile), false)

    await handler.restoreFromTrash({ manifest, externalTrashDir, trashEntryDir, env })
    assert.equal(await exists(brainFile), true)
    assert.equal(await exists(dbFile), true)
    assert.equal(await exists(walFile), true)
    assert.equal(await exists(annFile), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('OpenCode defers CLI deletion until purgePermanent, and Tier 3 adapters degrade cleanly to dsh-only', async () => {
  const registry = new ExternalSessionCleanupRegistry()
  const deletedIds: string[] = []
  const env: ExternalCleanupEnv = {
    runOpenCodeDelete: async (id) => {
      deletedIds.push(id)
    },
  }

  const oc = registry.get('opencode')!
  const ocManifest = await oc.moveToTrash({
    target: { adapterId: 'opencode', providerSessionId: 'oc-123' },
    externalTrashDir: '/tmp/unused/external',
    trashEntryDir: '/tmp/unused',
    now: Date.now(),
    env,
  })
  assert.equal(ocManifest.mode, 'cli-pending')
  assert.deepEqual(deletedIds, [])

  const purgeOutcome = await oc.purgePermanent!({ manifest: ocManifest, env })
  assert.equal(purgeOutcome.deleted, true)
  assert.deepEqual(deletedIds, ['oc-123'])

  for (const tier3 of ['kimi', 'zcode', 'kiro-cli', 'doubao']) {
    const handler = registry.get(tier3)!
    assert.equal(handler.support, 'unsupported')
    const m = await handler.moveToTrash({
      target: { adapterId: tier3, providerSessionId: 'ext-1' },
      externalTrashDir: '/tmp/unused/external',
      trashEntryDir: '/tmp/unused',
      now: Date.now(),
      env,
    })
    assert.equal(m.mode, 'dsh-only')
    assert.ok(m.reason && m.reason.length > 0)
  }
})

test('Active write window (60s) skips recently modified external session files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-ext-active-'))
  try {
    const piDir = join(root, 'pi-sessions')
    const id = 'pi-hot-1'
    const filePath = join(piDir, `2026_${id}.jsonl`)
    await writeAgedFile(filePath, JSON.stringify({ id }) + '\n', 0) // Modified just now!

    const registry = new ExternalSessionCleanupRegistry()
    const handler = registry.get('pi')!
    const env: ExternalCleanupEnv = { homeDir: root, piSessionRoots: [piDir], activeWindowMs: 60_000 }
    const inspected = await handler.inspect(
      { adapterId: 'pi', providerSessionId: id },
      { now: Date.now(), env },
    )
    assert.equal(inspected.active, true)
    assert.deepEqual(inspected.activeReasons, ['external-recently-modified'])
    await assert.rejects(
      () => handler.moveToTrash({
        target: { adapterId: 'pi', providerSessionId: id },
        externalTrashDir: join(root, 'trash', 'external'),
        trashEntryDir: join(root, 'trash'),
        now: Date.now(),
        env,
      }),
      /SESSION_CLEANUP_ACTIVE_SKIPPED|recently/u,
    )
    assert.equal(await exists(filePath), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runSqliteWithAsyncBusyRetry retries SQLITE_BUSY asynchronously without blocking the event loop', async () => {
  let attempts = 0
  let timerFiredDuringRetry = false
  const timer = setTimeout(() => {
    timerFiredDuringRetry = true
  }, 5)
  try {
    const value = await runSqliteWithAsyncBusyRetry(() => {
      attempts += 1
      if (attempts < 3) {
        const err = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
        throw err
      }
      return 'ok'
    }, undefined, 2_000)
    assert.equal(value, 'ok')
    assert.equal(attempts, 3)
    assert.equal(timerFiredDuringRetry, true)
  } finally {
    clearTimeout(timer)
  }
})
