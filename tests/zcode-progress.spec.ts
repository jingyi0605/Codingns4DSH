import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ZcodeSubagentService } from '../data/build/dist/host/cli-adapters/zcode-subagent-service.js'
import { readZcodeProgress } from '../data/build/dist/host/cli-adapters/zcode-progress.js'

test('ZCode reads the bound native goal and ordered steps, including state changes and cleared lists', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-zcode-progress-'))
  const databasePath = join(directory, 'db.sqlite')
  const db = new DatabaseSync(databasePath)
  const bindings = {
    current: { adapterId: 'zcode', providerSessionId: 'sess-current' },
    imported: { adapterId: 'zcode', providerSessionId: 'sess-source' },
    archived: { adapterId: 'zcode', status: 'archived', providerSessionId: 'sess-current' },
    other: { adapterId: 'codex', providerSessionId: 'sess-current' },
  }
  const service = new ZcodeSubagentService({ get: ((id: keyof typeof bindings) => bindings[id]) as never }, databasePath)
  try {
    // Missing storage must not hide a live TodoWrite already projected by DSH.
    assert.deepEqual(readZcodeProgress(databasePath, 'sess-current'), { goal: null })
    // Older databases can store the native steps without a session_target table.
    db.exec(`CREATE TABLE todo (session_id TEXT, content TEXT, status TEXT, position INTEGER, PRIMARY KEY(session_id, position));
      INSERT INTO todo VALUES
        ('sess-current','Verify the result','pending',2),
        ('sess-current','Build the project','in_progress',1),
        ('sess-current','Read the source','completed',0),
        ('sess-source','Only in the original conversation','completed',0)`)
    const todos = [
      { content: 'Read the source', status: 'completed' },
      { content: 'Build the project', status: 'in_progress' },
      { content: 'Verify the result', status: 'pending' },
    ]
    assert.deepEqual(readZcodeProgress(databasePath, 'sess-current'), { goal: null, todos })
    db.exec(`CREATE TABLE session_target (session_id TEXT PRIMARY KEY, objective TEXT, status TEXT);
      INSERT INTO session_target VALUES
        ('sess-current','Ship the verified build','active'),
        ('sess-source','Original objective','paused')`)
    assert.deepEqual(await service.readProgress({ sessionId: 'current', providerSessionId: 'sess-source' }), {
      goal: { objective: 'Ship the verified build', status: 'active' }, todos,
    })
    assert.equal((await service.readProgress({ sessionId: 'imported' }))?.goal?.status, 'paused')
    assert.equal(await service.readProgress({ sessionId: 'archived' }), null)
    assert.equal(await service.readProgress({ sessionId: 'other' }), null)
    db.exec("UPDATE session_target SET status='complete' WHERE session_id='sess-current'; DELETE FROM todo WHERE session_id='sess-current'")
    const cleared = await service.readProgress({ sessionId: 'current' })
    assert.deepEqual(cleared, {
      goal: { objective: 'Ship the verified build', status: 'complete' }, todos: [],
    })
    // Repeated read with unchanged database reuses the cached snapshot.
    assert.strictEqual(await service.readProgress({ sessionId: 'current' }), cleared)
  } finally {
    service.dispose()
    db.close()
    unlinkSync(databasePath)
    rmdirSync(directory)
  }
})

test('ZCode readProgress returns empty goal quickly when database does not exist', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codingns-zcode-missing-'))
  const service = new ZcodeSubagentService(
    { get: (() => ({ adapterId: 'zcode', providerSessionId: 'sess-missing' })) as never },
    join(directory, 'missing.sqlite'),
  )
  try {
    assert.deepEqual(await service.readProgress({ sessionId: 's1' }), { goal: null })
  } finally {
    service.dispose()
    rmdirSync(directory)
  }
})
