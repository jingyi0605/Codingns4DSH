import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { CloudComputerHttpClient } from '../data/build/dist/host/modules/cloud-computer/client.js'
import { CloudComputerService } from '../data/build/dist/host/modules/cloud-computer/service.js'
import {
  CloudComputerStore,
  EncryptedFileCloudComputerCredentialStore,
  FileCloudComputerRecordStore,
  loadCloudComputerKey,
} from '../data/build/dist/host/modules/cloud-computer/store.js'
import {
  CLOUD_COMPUTER_TOOL_SCHEMAS,
  executeCloudComputerTool,
} from '../data/build/dist/host/modules/cloud-computer/tools.js'
import {
  extractTarGzToDirectory,
  packDirectoryToTarGz,
} from '../data/build/dist/host/modules/cloud-computer/tar-archive.js'
import { cloudComputerGuidance } from '../data/build/dist/host/cli-bridge/injections.js'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
  CLOUD_COMPUTER_TOOL_NAMES,
  COMPUTER_MANAGE_ACTIONS,
} from '../data/build/dist/shared/contracts/cloud-computer.js'

const execFileAsync = promisify(execFile)

async function createTestService(stateDir: string): Promise<CloudComputerService> {
  const key = await loadCloudComputerKey(join(stateDir, 'key.bin'))
  const credentials = new EncryptedFileCloudComputerCredentialStore(join(stateDir, 'creds.enc'), key)
  const recordStore = new FileCloudComputerRecordStore(join(stateDir, 'records.json'))
  const store = new CloudComputerStore(recordStore, credentials)
  return new CloudComputerService({
    store,
    credentials,
    client: new CloudComputerHttpClient(),
  })
}

async function startTransferDaemon(options: { readonly legacyOnly?: boolean } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'cc-host-xfer-ws-'))
  const token = 'cc_tok_xfer'
  let lock = {
    mode: 'idle' as 'idle' | 'agent' | 'user',
    holderId: null as string | null,
    holderLabel: null as string | null,
    revision: 0,
    acquiredAt: null as string | null,
    lastActivityAt: null as string | null,
    expiresAt: null as string | null,
  }

  const readBuffer = async (req: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    return Buffer.concat(chunks)
  }

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const text = (await readBuffer(req)).toString('utf8').trim()
    return text ? (JSON.parse(text) as Record<string, unknown>) : {}
  }

  const acquireAgentLock = (actorId: string, actorLabel: string, res: ServerResponse): boolean => {
    if (lock.mode !== 'idle' && lock.holderId !== actorId) {
      res.writeHead(423, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error_code: CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED, detail: 'locked', lock }))
      return false
    }
    lock = {
      mode: 'agent',
      holderId: actorId,
      holderLabel: actorLabel,
      revision: lock.revision + 1,
      acquiredAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    }
    return true
  }

  const server = createServer(async (req, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'POST' && url.pathname === '/v1/pair') {
      await readJson(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, token, computerId: 'cc-xfer', protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION, capabilities: ['desktop', 'terminal'] }))
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error_code: CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED, detail: 'unauth' }))
      return
    }
    if (method === 'GET' && url.pathname === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        computerId: 'cc-xfer',
        version: '0.1.0',
        protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION,
        activeSnapshotId: null,
        disk: { freeBytes: 1000, totalBytes: 2000 },
        sessions: [{ id: 'default', name: 'Default', slot: 0, state: 'ready', width: 1280, height: 800, browserRunning: false, viewerCount: 0, lock }],
        snapshotState: 'ready',
      }))
      return
    }

    const match = /^\/v1\/sessions\/([^/]+)\/(.*)$/.exec(url.pathname)
    if (match) {
      const sub = match[2]!

      if (!options.legacyOnly && sub === 'files/raw') {
        const rel = url.searchParams.get('path') ?? ''
        const full = join(workspace, rel)
        if (method === 'PUT') {
          const actorId = decodeURIComponent(String(req.headers['x-cc-actor-id'] ?? 'agent:unknown'))
          const actorLabel = decodeURIComponent(String(req.headers['x-cc-actor-label'] ?? actorId))
          if (!acquireAgentLock(actorId, actorLabel, res)) return
          const buf = await readBuffer(req)
          const rawMode = String(req.headers['x-cc-file-mode'] ?? '644')
          const mode = (Number.parseInt(rawMode, 8) & 0o111) !== 0 ? 0o755 : 0o644
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, buf)
          if (process.platform !== 'win32') await chmod(full, mode)
          const sha256 = createHash('sha256').update(buf).digest('hex')
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, kind: 'file', path: rel, bytesWritten: buf.byteLength, sha256, mode, lock }))
          return
        }
        if (method === 'GET') {
          const info = await stat(full).catch(() => null)
          if (!info) {
            res.writeHead(404, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error_code: CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND, detail: `Path not found: ${rel}` }))
            return
          }
          if (info.isDirectory()) {
            const exclude = url.searchParams.getAll('exclude')
            const packed = await packDirectoryToTarGz(full, { ...(exclude.length > 0 ? { exclude } : {}) })
            res.writeHead(200, {
              'content-type': 'application/gzip',
              'x-cc-entry-kind': 'directory',
              'x-cc-resolved-path': encodeURIComponent(rel || '.'),
              'x-cc-files-packed': String(packed.filesPacked),
              'x-cc-total-bytes': String(packed.totalBytes),
            })
            res.end(packed.archive)
            return
          }
          const data = await readFile(full)
          const mode = (info.mode & 0o111) !== 0 ? 0o755 : 0o644
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'x-cc-entry-kind': 'file',
            'x-cc-resolved-path': encodeURIComponent(rel),
            'x-cc-file-size': String(data.byteLength),
            'x-cc-file-mode': mode.toString(8),
          })
          res.end(data)
          return
        }
      }

      if (!options.legacyOnly && sub === 'files/archive' && method === 'PUT') {
        const rel = url.searchParams.get('path') ?? '.'
        const actorId = decodeURIComponent(String(req.headers['x-cc-actor-id'] ?? 'agent:unknown'))
        const actorLabel = decodeURIComponent(String(req.headers['x-cc-actor-label'] ?? actorId))
        if (!acquireAgentLock(actorId, actorLabel, res)) return
        const buf = await readBuffer(req)
        const target = join(workspace, rel)
        await mkdir(target, { recursive: true })
        const extracted = await extractTarGzToDirectory(buf, target)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          kind: 'directory',
          path: rel,
          filesExtracted: extracted.filesExtracted,
          bytesExtracted: extracted.bytesExtracted,
          lock,
        }))
        return
      }

      // Legacy endpoints: PUT /files and POST /terminal/exec
      if (sub === 'files' && method === 'PUT') {
        const body = await readJson(req)
        if (!acquireAgentLock(String(body.actorId ?? ''), String(body.actorLabel ?? ''), res)) return
        const rel = String(body.path ?? '')
        const content = String(body.content ?? '')
        const full = join(workspace, rel)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, content, 'utf8')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: rel, bytesWritten: Buffer.byteLength(content, 'utf8'), lock }))
        return
      }

      if (sub === 'terminal/exec' && method === 'POST') {
        const body = await readJson(req)
        if (!acquireAgentLock(String(body.actorId ?? ''), String(body.actorLabel ?? ''), res)) return
        const rawCmd = String(body.command ?? '').replace(/\/workspace/gu, workspace)
        try {
          const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', rawCmd], { maxBuffer: 4 * 1024 * 1024 })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, exitCode: 0, signal: null, stdout, stderr, lock }))
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            exitCode: typeof e.code === 'number' ? e.code : 1,
            signal: null,
            stdout: e.stdout ?? '',
            stderr: e.stderr ?? String(err),
            lock,
          }))
        }
        return
      }
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      ok: false,
      error_code: CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
      detail: `Route not found: ${method} ${url.pathname}`,
    }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  return {
    port,
    workspace,
    setUserLock: () => {
      lock = {
        mode: 'user',
        holderId: 'user:tab-1',
        holderLabel: 'Current User',
        revision: lock.revision + 1,
        acquiredAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

test('computer_manage upload_file and download_file transfer single binary files and directories with exclude, workspace-relative paths, and read-only lock semantics', async () => {
  const daemon = await startTransferDaemon()
  const stateDir = await mkdtemp(join(tmpdir(), 'cc-xfer-state-'))
  const localWs = await mkdtemp(join(tmpdir(), 'cc-xfer-local-'))
  const downloadDir = await mkdtemp(join(tmpdir(), 'cc-xfer-dl-'))

  try {
    // Schema & guidance assertions
    assert.equal(COMPUTER_MANAGE_ACTIONS.includes('upload_file'), true)
    assert.equal(COMPUTER_MANAGE_ACTIONS.includes('download_file'), true)
    const manageSchema = CLOUD_COMPUTER_TOOL_SCHEMAS.find((s) => s.name === CLOUD_COMPUTER_TOOL_NAMES.MANAGE)
    assert.ok(manageSchema)
    assert.match(cloudComputerGuidance(), /upload_file/u)
    assert.match(cloudComputerGuidance(), /download_file/u)

    const service = await createTestService(stateDir)
    await service.pairComputer({
      host: '127.0.0.1',
      port: daemon.port,
      pairingCode: 'pair-1',
      displayName: 'Transfer Box',
    })

    // Prepare local project with binary icon, executable script, nested source, and excluded dirs
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x42])
    const projDir = join(localWs, 'atrust-manager')
    await mkdir(join(projDir, 'backend'), { recursive: true })
    await mkdir(join(projDir, '.git'), { recursive: true })
    await writeFile(join(projDir, '.git', 'config'), '[core]\n')
    await writeFile(join(projDir, 'backend', 'main.go'), 'package main\nfunc main() {}\n', 'utf8')
    await writeFile(join(projDir, 'appicon.png'), pngBytes)
    await writeFile(join(projDir, 'build.sh'), '#!/bin/sh\nexit 0\n', 'utf8')
    if (process.platform !== 'win32') await chmod(join(projDir, 'build.sh'), 0o755)

    // 1. Upload single binary file using workspace-relative localPath and omitted remote path (defaults to basename)
    const singleUp = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'upload_file', localPath: 'atrust-manager/appicon.png' },
      { dshSessionId: 'sess-xfer', actorLabel: 'Antigravity（项目）', workspaceDir: localWs },
    )
    assert.equal(singleUp.ok, true)
    assert.equal(singleUp.kind, 'file')
    assert.equal(singleUp.path, 'appicon.png')
    assert.equal(singleUp.transferMode, 'stream')
    assert.equal(singleUp.bytesTransferred, pngBytes.byteLength)
    assert.deepEqual(await readFile(join(daemon.workspace, 'appicon.png')), pngBytes)

    // 2. Upload whole directory with exclude
    const dirUp = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'upload_file', localPath: 'atrust-manager', path: 'projects/atrust-manager', exclude: ['.git'] },
      { dshSessionId: 'sess-xfer', actorLabel: 'Antigravity（项目）', workspaceDir: localWs },
    )
    assert.equal(dirUp.ok, true)
    assert.equal(dirUp.kind, 'directory')
    assert.equal(dirUp.filesTransferred, 3)
    assert.equal(dirUp.transferMode, 'stream')
    assert.deepEqual(await readFile(join(daemon.workspace, 'projects', 'atrust-manager', 'appicon.png')), pngBytes)
    await assert.rejects(() => stat(join(daemon.workspace, 'projects', 'atrust-manager', '.git')))

    // 3. User holds lock -> download_file (read-only) must still work!
    daemon.setUserLock()
    const singleDl = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'download_file', path: 'projects/atrust-manager/appicon.png', localPath: downloadDir },
      { dshSessionId: 'sess-xfer', actorLabel: 'Antigravity（项目）', workspaceDir: localWs },
    )
    assert.equal(singleDl.ok, true)
    assert.equal(singleDl.kind, 'file')
    assert.equal(singleDl.localPath, join(downloadDir, 'appicon.png'))
    assert.deepEqual(await readFile(join(downloadDir, 'appicon.png')), pngBytes)

    // overwrite: false refuses replacing an existing local file
    const noOverwrite = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'download_file', path: 'projects/atrust-manager/appicon.png', localPath: downloadDir, overwrite: false },
      { dshSessionId: 'sess-xfer', actorLabel: 'Antigravity（项目）', workspaceDir: localWs },
    )
    assert.equal(noOverwrite.ok, false)
    assert.match(String(noOverwrite.message), /already exists/u)

    // 4. Download whole directory to Host
    const pulledDir = join(downloadDir, 'pulled-proj')
    const dirDl = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'download_file', path: 'projects/atrust-manager', localPath: pulledDir },
      { dshSessionId: 'sess-xfer', actorLabel: 'Antigravity（项目）', workspaceDir: localWs },
    )
    assert.equal(dirDl.ok, true)
    assert.equal(dirDl.kind, 'directory')
    assert.equal(dirDl.filesTransferred, 3)
    assert.deepEqual(await readFile(join(pulledDir, 'appicon.png')), pngBytes)
    assert.equal(await readFile(join(pulledDir, 'backend', 'main.go'), 'utf8'), 'package main\nfunc main() {}\n')
  } finally {
    await daemon.close()
    await rm(stateDir, { recursive: true, force: true })
    await rm(localWs, { recursive: true, force: true })
    await rm(downloadDir, { recursive: true, force: true })
  }
})

test('computer_manage upload_file and download_file transparently fall back on older Daemons without /files/raw or /files/archive', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Legacy fallback mock test executes /bin/sh + python3 directly')
    return
  }
  const daemon = await startTransferDaemon({ legacyOnly: true })
  const stateDir = await mkdtemp(join(tmpdir(), 'cc-xfer-legacy-state-'))
  const localDir = await mkdtemp(join(tmpdir(), 'cc-xfer-legacy-local-'))
  const outDir = await mkdtemp(join(tmpdir(), 'cc-xfer-legacy-out-'))

  try {
    const service = await createTestService(stateDir)
    await service.pairComputer({
      host: '127.0.0.1',
      port: daemon.port,
      pairingCode: 'pair-legacy',
      displayName: 'Legacy Box',
    })

    const binData = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x89, 0x50, 0x4e, 0x47])
    const binFile = join(localDir, 'icon.png')
    await writeFile(binFile, binData)

    const projDir = join(localDir, 'mini-proj')
    await mkdir(join(projDir, 'sub'), { recursive: true })
    await writeFile(join(projDir, 'sub', 'data.bin'), binData)
    await writeFile(join(projDir, 'README.md'), 'legacy ok\n', 'utf8')

    // Legacy single file upload
    const upFile = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'upload_file', localPath: binFile, path: 'legacy/icon.png' },
      { dshSessionId: 'sess-legacy' },
    )
    assert.equal(upFile.ok, true)
    assert.equal(upFile.transferMode, 'legacy-fallback')
    assert.deepEqual(await readFile(join(daemon.workspace, 'legacy', 'icon.png')), binData)

    // Legacy directory upload
    const upDir = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'upload_file', localPath: projDir, path: 'legacy-proj' },
      { dshSessionId: 'sess-legacy' },
    )
    assert.equal(upDir.ok, true)
    assert.equal(upDir.kind, 'directory')
    assert.equal(upDir.transferMode, 'legacy-fallback')
    assert.deepEqual(await readFile(join(daemon.workspace, 'legacy-proj', 'sub', 'data.bin')), binData)
    assert.equal(await readFile(join(daemon.workspace, 'legacy-proj', 'README.md'), 'utf8'), 'legacy ok\n')

    // Legacy single file download
    const dlFile = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'download_file', path: 'legacy/icon.png', localPath: join(outDir, 'icon.png') },
      { dshSessionId: 'sess-legacy' },
    )
    assert.equal(dlFile.ok, true)
    assert.equal(dlFile.transferMode, 'legacy-fallback')
    assert.deepEqual(await readFile(join(outDir, 'icon.png')), binData)

    // Legacy directory download
    const dlDir = await executeCloudComputerTool(
      service,
      CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
      { action: 'download_file', path: 'legacy-proj', localPath: join(outDir, 'pulled-legacy') },
      { dshSessionId: 'sess-legacy' },
    )
    assert.equal(dlDir.ok, true)
    assert.equal(dlDir.kind, 'directory')
    assert.equal(dlDir.transferMode, 'legacy-fallback')
    assert.deepEqual(await readFile(join(outDir, 'pulled-legacy', 'sub', 'data.bin')), binData)
    assert.equal(await readFile(join(outDir, 'pulled-legacy', 'README.md'), 'utf8'), 'legacy ok\n')
  } finally {
    await daemon.close()
    await rm(stateDir, { recursive: true, force: true })
    await rm(localDir, { recursive: true, force: true })
    await rm(outDir, { recursive: true, force: true })
  }
})
