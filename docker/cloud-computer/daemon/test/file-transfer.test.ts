import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { CloudComputerDaemon } from '../src/server.js'
import { extractTarGzToDirectory, packDirectoryToTarGz } from '../src/tar-archive.js'

async function startTestDaemon() {
  const root = await mkdtemp(join(tmpdir(), 'cc-daemon-xfer-'))
  const storeRoot = join(root, 'store')
  const workspaceRoot = join(root, 'workspace')
  const boxHome = join(root, 'home')
  await mkdir(storeRoot, { recursive: true })
  await mkdir(workspaceRoot, { recursive: true })
  await mkdir(boxHome, { recursive: true })

  const daemon = new CloudComputerDaemon({
    host: '127.0.0.1',
    port: 0,
    storeRoot,
    workspaceRoot,
    boxHome,
    initialPairingCode: 'CC-TEST-1234',
    dryRunSessions: true,
  })
  const { port } = await daemon.start()
  const baseUrl = `http://127.0.0.1:${port}`

  const pairRes = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      pairingCode: 'CC-TEST-1234',
      hostId: 'test-host',
      clientName: 'TestClient',
      minProtocolVersion: 1,
    }),
  })
  assert.equal(pairRes.status, 200)
  const pairBody = (await pairRes.json()) as { token: string }
  return {
    root,
    workspaceRoot,
    baseUrl,
    token: pairBody.token,
    daemon,
    close: async () => {
      await daemon.stop()
      await rm(root, { recursive: true, force: true })
    },
  }
}

function buildMaliciousTarGz(entryName: string, content: string): Buffer {
  const header = Buffer.alloc(512, 0)
  Buffer.from(entryName, 'utf8').copy(header, 0, 0, Math.min(entryName.length, 100))
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  const data = Buffer.from(content, 'utf8')
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = '0'.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i]!
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  const rem = data.length % 512
  const padded = rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem, 0)])
  return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024, 0)]))
}

test('Daemon /files/raw and /files/archive support binary streaming, PAX UTF-8/long paths, exclude, lock enforcement, and traversal protection', async () => {
  const ctx = await startTestDaemon()
  const localSrc = await mkdtemp(join(tmpdir(), 'cc-daemon-src-'))
  const localDst = await mkdtemp(join(tmpdir(), 'cc-daemon-dst-'))

  try {
    // 1. Raw binary file upload with executable mode & UTF-8 actor label in headers
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01, 0x02, 0x03])
    const uploadRes = await fetch(`${ctx.baseUrl}/v1/sessions/default/files/raw?path=${encodeURIComponent('bin/app.bin')}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ctx.token}`,
        'content-type': 'application/octet-stream',
        'x-cc-actor-type': 'agent',
        'x-cc-actor-id': encodeURIComponent('agent:s1'),
        'x-cc-actor-label': encodeURIComponent('Antigravity（测试项目）'),
        'x-cc-file-mode': '755',
      },
      body: binaryBytes,
    })
    assert.equal(uploadRes.status, 200)
    const uploadJson = (await uploadRes.json()) as {
      ok: boolean
      kind: string
      path: string
      bytesWritten: number
      mode: number
      lock: { holderLabel: string }
    }
    assert.equal(uploadJson.ok, true)
    assert.equal(uploadJson.kind, 'file')
    assert.equal(uploadJson.path, 'bin/app.bin')
    assert.equal(uploadJson.bytesWritten, binaryBytes.length)
    assert.equal(uploadJson.mode, 0o755)
    assert.equal(uploadJson.lock.holderLabel, 'Antigravity（测试项目）')

    const uploadedStat = await stat(join(ctx.workspaceRoot, 'bin', 'app.bin'))
    assert.equal((uploadedStat.mode & 0o111) !== 0, true)
    assert.deepEqual(await readFile(join(ctx.workspaceRoot, 'bin', 'app.bin')), binaryBytes)

    // 2. Archive upload with nested dirs, binary file, Chinese filename, >100-char path, and exclude
    const deepDir = join(localSrc, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(35))
    await mkdir(deepDir, { recursive: true })
    await mkdir(join(localSrc, '.git'), { recursive: true })
    await writeFile(join(localSrc, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(join(localSrc, 'appicon.png'), binaryBytes)
    await writeFile(join(localSrc, '中文说明.txt'), '你好，云电脑！\n', 'utf8')
    await writeFile(join(deepDir, 'deep-file.txt'), 'deep-ok', 'utf8')
    await writeFile(join(localSrc, 'debug.log'), 'skip-me', 'utf8')
    await writeFile(join(localSrc, 'run.sh'), '#!/bin/sh\necho ok\n', 'utf8')
    await chmod(join(localSrc, 'run.sh'), 0o755)

    const packed = await packDirectoryToTarGz(localSrc, { exclude: ['.git', '*.log'] })
    const archUp = await fetch(`${ctx.baseUrl}/v1/sessions/default/files/archive?path=${encodeURIComponent('my-proj')}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ctx.token}`,
        'content-type': 'application/gzip',
        'x-cc-actor-type': 'agent',
        'x-cc-actor-id': encodeURIComponent('agent:s1'),
        'x-cc-actor-label': encodeURIComponent('Agent 1'),
      },
      body: packed.archive,
    })
    assert.equal(archUp.status, 200)
    const archJson = (await archUp.json()) as { ok: boolean; filesExtracted: number; path: string }
    assert.equal(archJson.ok, true)
    assert.equal(archJson.path, 'my-proj')
    assert.equal(archJson.filesExtracted, 4)

    // Verify excluded entries did not land and deep/Chinese/binary files arrived intact
    await assert.rejects(() => stat(join(ctx.workspaceRoot, 'my-proj', '.git')))
    await assert.rejects(() => stat(join(ctx.workspaceRoot, 'my-proj', 'debug.log')))
    assert.deepEqual(await readFile(join(ctx.workspaceRoot, 'my-proj', 'appicon.png')), binaryBytes)
    assert.equal(await readFile(join(ctx.workspaceRoot, 'my-proj', '中文说明.txt'), 'utf8'), '你好，云电脑！\n')
    assert.equal(
      await readFile(join(ctx.workspaceRoot, 'my-proj', 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(35), 'deep-file.txt'), 'utf8'),
      'deep-ok',
    )

    // 3. User takes over lock -> writes must fail with 423, but read-only raw/archive download must still succeed!
    const takeoverRes = await fetch(`${ctx.baseUrl}/v1/sessions/default/lock`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ actorType: 'user', actorId: 'user:1', actorLabel: 'User', mode: 'takeover' }),
    })
    assert.equal(takeoverRes.status, 200)

    const blockedUpload = await fetch(`${ctx.baseUrl}/v1/sessions/default/files/raw?path=blocked.bin`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ctx.token}`,
        'x-cc-actor-type': 'agent',
        'x-cc-actor-id': 'agent:s1',
      },
      body: Buffer.from('nope'),
    })
    assert.equal(blockedUpload.status, 409)
    const blockedBody = (await blockedUpload.json()) as { error_code: string }
    assert.equal(blockedBody.error_code, 'SESSION_LOCKED')

    // Read-only single file download succeeds while locked by user
    const dlFileRes = await fetch(
      `${ctx.baseUrl}/v1/sessions/default/files/raw?path=${encodeURIComponent('bin/app.bin')}&autoArchive=1`,
      { headers: { authorization: `Bearer ${ctx.token}` } },
    )
    assert.equal(dlFileRes.status, 200)
    assert.equal(dlFileRes.headers.get('x-cc-entry-kind'), 'file')
    assert.equal(dlFileRes.headers.get('x-cc-file-mode'), '755')
    assert.deepEqual(Buffer.from(await dlFileRes.arrayBuffer()), binaryBytes)

    // Read-only directory autoArchive download succeeds while locked by user
    const dlDirRes = await fetch(
      `${ctx.baseUrl}/v1/sessions/default/files/raw?path=${encodeURIComponent('my-proj')}&autoArchive=1&exclude=${encodeURIComponent('run.sh')}`,
      { headers: { authorization: `Bearer ${ctx.token}` } },
    )
    assert.equal(dlDirRes.status, 200)
    assert.equal(dlDirRes.headers.get('x-cc-entry-kind'), 'directory')
    const dlBuf = Buffer.from(await dlDirRes.arrayBuffer())
    const extracted = await extractTarGzToDirectory(dlBuf, localDst)
    assert.equal(extracted.filesExtracted, 3)
    assert.deepEqual(await readFile(join(localDst, 'appicon.png')), binaryBytes)
    assert.equal(await readFile(join(localDst, '中文说明.txt'), 'utf8'), '你好，云电脑！\n')
    await assert.rejects(() => stat(join(localDst, 'run.sh')))

    // 4. Security: path escape & malicious tar.gz entry rejected
    await fetch(`${ctx.baseUrl}/v1/sessions/default/lock`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ actorId: 'user:1' }),
    })

    const escapeRes = await fetch(`${ctx.baseUrl}/v1/sessions/default/files/raw?path=${encodeURIComponent('../escape.txt')}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ctx.token}`,
        'x-cc-actor-type': 'agent',
        'x-cc-actor-id': 'agent:s1',
      },
      body: Buffer.from('bad'),
    })
    assert.equal(escapeRes.status, 403)

    const evilTar = buildMaliciousTarGz('../evil.txt', 'pwned')
    const evilRes = await fetch(`${ctx.baseUrl}/v1/sessions/default/files/archive?path=my-proj`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ctx.token}`,
        'content-type': 'application/gzip',
        'x-cc-actor-type': 'agent',
        'x-cc-actor-id': 'agent:s1',
      },
      body: evilTar,
    })
    assert.equal(evilRes.status, 400)
    await assert.rejects(() => stat(join(ctx.workspaceRoot, 'evil.txt')))
  } finally {
    await ctx.close()
    await rm(localSrc, { recursive: true, force: true })
    await rm(localDst, { recursive: true, force: true })
  }
})
