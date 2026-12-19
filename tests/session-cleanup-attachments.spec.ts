import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { readAttachmentCleanupAdapter } from '../src/dsh-capabilities/host/attachment-cleanup-adapter.js'
import {
  extractUserAttachmentsFromSessionDir,
  gcOrphanedUserAttachments,
} from '../src/host/session-cleanup/attachments.js'

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

test('extractUserAttachmentsFromSessionDir extracts only user-sent attachments from plain and multi-frame zstd logs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-att-extract-'))
  try {
    const imgSha = sha256Of('user-image-1')
    const fileSha = sha256Of('user-file-1')
    const pluginSha = sha256Of('plugin-injected-image')
    const toolSha = sha256Of('assistant-tool-screenshot')

    const frame1 = Buffer.from([
      JSON.stringify({ type: 'session', version: 4, id: 's1', createdAt: 1000 }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'text', text: 'check this' },
            { type: 'image', attachment: { attachmentId: `sha256:${imgSha}`, mediaType: 'image/png', bytes: 1234, width: 100, height: 100, name: 'shot.png' } },
          ],
        },
      }),
      // Non-user source must be ignored.
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        data: {
          source: { kind: 'plugin' },
          content: [
            { type: 'image', attachment: { attachmentId: `sha256:${pluginSha}`, mediaType: 'image/png', bytes: 999 } },
          ],
        },
      }),
    ].join('\n') + '\n', 'utf8')

    const frame2 = Buffer.from([
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'file', attachment: { attachmentId: `sha256:${fileSha}`, bytes: 456, name: 'spec.pdf' } },
          ],
        },
      }),
      // Assistant & tool events (including workspace edits) must be ignored.
      JSON.stringify({
        type: 'tool/call',
        seq: 4,
        data: {
          name: 'write_file',
          arguments: JSON.stringify({ path: '/workspace/src/app.ts', ref: `sha256:${toolSha}` }),
        },
      }),
    ].join('\n') + '\n', 'utf8')

    // Multi-frame concatenated zstd log.
    const multiFrameZstd = Buffer.concat([zstdCompressSync(frame1), zstdCompressSync(frame2)])
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), multiFrameZstd)

    const refs = await extractUserAttachmentsFromSessionDir(dir)
    assert.equal(refs.length, 2)
    assert.deepEqual(
      refs.map((r) => ({ id: r.attachmentId, kind: r.kind, name: r.name, bytes: r.bytes })),
      [
        { id: `sha256:${imgSha}`, kind: 'image', name: 'shot.png', bytes: 1234 },
        { id: `sha256:${fileSha}`, kind: 'file', name: 'spec.pdf', bytes: 456 },
      ],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('gcOrphanedUserAttachments preserves shared attachments and deletes only globally unreferenced objects and caches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-att-gc-'))
  try {
    const persistenceRoot = join(root, 'sessions')
    const attachmentRoot = join(root, 'attachments', 'v1')
    const cacheRoot = join(root, 'cache', 'attachments')
    const workspaceFile = join(root, 'workspace', 'important.ts')

    const sharedImgSha = sha256Of('shared-image')
    const orphanImgSha = sha256Of('orphan-image')
    const orphanFileSha = sha256Of('orphan-file')
    const trashHeldSha = sha256Of('trash-held-image')

    // Prepare attachment objects & aliases & cache.
    const writeObj = async (p: string, content: string): Promise<void> => {
      await mkdir(join(p, '..'), { recursive: true })
      await writeFile(p, content, 'utf8')
    }
    const adapter = readAttachmentCleanupAdapter({ attachments: { root: attachmentRoot, cacheRoot } })!
    await writeObj(adapter.imageObjectPath(sharedImgSha), 'shared-img-bytes')
    await writeObj(adapter.imageObjectPath(orphanImgSha), 'orphan-img-bytes-12345')
    await writeObj(adapter.fileObjectPath(orphanFileSha), 'orphan-file-bytes')
    await writeObj(join(adapter.fileAliasDirPath(orphanFileSha), 'report.pdf'), 'orphan-file-bytes')
    await writeObj(adapter.imageObjectPath(trashHeldSha), 'trash-held-bytes')
    await writeObj(join(cacheRoot, `${orphanImgSha}-w1024.webp`), 'cached-variant')
    await writeObj(workspaceFile, 'export const keepMe = true\n')

    // Surviving session references sharedImgSha.
    const survivingSessionDir = join(persistenceRoot, '--proj--', 'surviving-1')
    await mkdir(survivingSessionDir, { recursive: true })
    await writeFile(
      join(survivingSessionDir, 'session.jsonl'),
      JSON.stringify({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: `sha256:${sharedImgSha}` } }] } }) + '\n',
      'utf8',
    )

    const report = await gcOrphanedUserAttachments({
      adapter,
      persistenceRoot,
      candidateAttachmentIds: [
        `sha256:${sharedImgSha}`,
        `sha256:${orphanImgSha}`,
        `sha256:${orphanFileSha}`,
        `sha256:${trashHeldSha}`,
      ],
      remainingTrashAttachmentIds: new Set([`sha256:${trashHeldSha}`]),
    })

    assert.equal(report.aborted, false)
    assert.equal(report.scannedSessions, 1)
    assert.equal(report.candidateAttachments, 4)
    assert.equal(report.skippedShared, 2)
    assert.equal(report.removedObjects, 2)
    assert.ok(report.freedBytes > 0)

    // Shared, trash-held, and workspace files MUST survive.
    assert.equal(await exists(adapter.imageObjectPath(sharedImgSha)), true)
    assert.equal(await exists(adapter.imageObjectPath(trashHeldSha)), true)
    assert.equal(await exists(workspaceFile), true)

    // Truly orphaned objects, file aliases, and variant cache MUST be gone.
    assert.equal(await exists(adapter.imageObjectPath(orphanImgSha)), false)
    assert.equal(await exists(adapter.fileObjectPath(orphanFileSha)), false)
    assert.equal(await exists(adapter.fileAliasDirPath(orphanFileSha)), false)
    assert.equal(await exists(join(cacheRoot, `${orphanImgSha}-w1024.webp`)), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('gcOrphanedUserAttachments aborts safely when any surviving session log cannot be decoded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-att-gc-abort-'))
  try {
    const persistenceRoot = join(root, 'sessions')
    const attachmentRoot = join(root, 'attachments', 'v1')
    const orphanSha = sha256Of('do-not-delete-on-error')
    const adapter = readAttachmentCleanupAdapter({ attachments: { root: attachmentRoot } })!
    await mkdir(join(adapter.imageObjectPath(orphanSha), '..'), { recursive: true })
    await writeFile(adapter.imageObjectPath(orphanSha), 'precious', 'utf8')

    const brokenSessionDir = join(persistenceRoot, '--proj--', 'broken-1')
    await mkdir(brokenSessionDir, { recursive: true })
    await writeFile(join(brokenSessionDir, 'session.v4.jsonl.zstd'), Buffer.from('not-valid-zstd-data'))

    const report = await gcOrphanedUserAttachments({
      adapter,
      persistenceRoot,
      candidateAttachmentIds: [`sha256:${orphanSha}`],
    })

    assert.equal(report.aborted, true)
    assert.equal(report.removedObjects, 0)
    assert.ok(report.warnings.length > 0)
    assert.equal(await exists(adapter.imageObjectPath(orphanSha)), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
