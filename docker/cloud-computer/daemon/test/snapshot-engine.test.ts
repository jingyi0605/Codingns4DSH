import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { AptTracker, debFileNameForPackage } from '../src/apt-tracker.js'
import { CLOUD_COMPUTER_ERROR_CODES, DaemonHttpError } from '../src/contracts.js'
import { SnapshotEngine } from '../src/snapshot-engine.js'

const execFileAsync = promisify(execFile)

async function setupSnapshotFixture() {
  const root = await mkdtemp(join(tmpdir(), 'cc-snap-'))
  const storeRoot = join(root, 'store')
  const wsRoot = join(root, 'workspace')
  const homeRoot = join(root, 'home', 'box')
  const localRoot = join(root, 'usr', 'local')
  const baselinePath = join(root, 'apt-baseline')

  await mkdir(wsRoot, { recursive: true })
  await mkdir(join(homeRoot, 'chrome-profile', 'Cache'), { recursive: true })
  await mkdir(join(localRoot, 'bin'), { recursive: true })
  await mkdir(join(storeRoot, 'apt', 'archives'), { recursive: true })
  await writeFile(baselinePath, 'bash\ncoreutils\n', 'utf8')

  const installedAptState = new Map<string, { version: string; arch: string }>()
  const aptCalls: Array<{ cmd: string; args: readonly string[] }> = []
  let failNextReplay = false

  const aptTracker = new AptTracker({
    storeRoot,
    baselinePath,
    runCommand: async (cmd, args) => {
      aptCalls.push({ cmd, args })
      if (cmd === 'dpkg-query') {
        const lines = [
          'ii\tbash\t5.2\tamd64',
          ...[...installedAptState.entries()].map(
            ([name, info]) => `ii\t${name}\t${info.version}\t${info.arch}`,
          ),
        ]
        return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' }
      }
      if (failNextReplay) {
        return { code: 1, stdout: '', stderr: 'simulated apt replay error' }
      }
      if (cmd === 'apt-get' && args[0] === 'remove') {
        for (const name of args.slice(3)) installedAptState.delete(name)
        return { code: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'dpkg' && args[0] === '-i') {
        for (const debPath of args.slice(1)) {
          const file = debPath.split('/').pop()!
          const match = /^([^_]+)_([^_]+)_([^_]+)\.deb$/.exec(file)!
          installedAptState.set(match[1]!, { version: match[2]!, arch: match[3]! })
        }
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  })

  let freeBytes = 10 * 1024 * 1024 * 1024
  let beforeHookCount = 0
  let afterHookCount = 0

  const engine = new SnapshotEngine({
    storeRoot,
    aptTracker,
    managedRoots: [
      { logicalRoot: 'workspace', hostPath: wsRoot, defaultUid: 1000, defaultGid: 1000 },
      { logicalRoot: 'home/box', hostPath: homeRoot, defaultUid: 1000, defaultGid: 1000 },
      { logicalRoot: 'usr/local', hostPath: localRoot, defaultUid: 1000, defaultGid: 1000 },
    ],
    minFreeBytes: 50 * 1024 * 1024,
    checkFreeBytes: async () => freeBytes,
    beforeJumpRestore: async () => {
      beforeHookCount += 1
    },
    afterJumpRestore: async () => {
      afterHookCount += 1
    },
    preserveOwnership: false,
  })
  await engine.init()

  return {
    root,
    storeRoot,
    wsRoot,
    homeRoot,
    localRoot,
    installedAptState,
    aptCalls,
    engine,
    setFreeBytes: (n: number) => {
      freeBytes = n
    },
    setFailNextReplay: (v: boolean) => {
      failNextReplay = v
    },
    getHookCounts: () => ({ beforeHookCount, afterHookCount }),
  }
}

test('SnapshotEngine: incremental signature cache, excluded dirs, SQLite safe copy, disk-low & busy lock', async () => {
  const fx = await setupSnapshotFixture()
  try {
    await writeFile(join(fx.wsRoot, 'app.ts'), 'export const v = 1\n', 'utf8')
    await mkdir(join(fx.wsRoot, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(fx.wsRoot, 'node_modules', 'pkg', 'index.js'), 'ignored\n', 'utf8')
    await writeFile(join(fx.homeRoot, 'chrome-profile', 'Cache', 'c.bin'), 'cache\n', 'utf8')
    await writeFile(join(fx.homeRoot, 'chrome-profile', 'SingletonLock'), 'lock', 'utf8')

    // Create a real SQLite DB if sqlite3 binary exists
    const sqlitePath = join(fx.homeRoot, 'chrome-profile', 'Cookies')
    const hasSqlite3 = await execFileAsync('sqlite3', [
      sqlitePath,
      'CREATE TABLE c(k TEXT); INSERT INTO c VALUES("cookie-1");',
    ])
      .then(() => true)
      .catch(() => false)

    const s1 = await fx.engine.createSnapshot({ name: 'S1' })
    assert.ok(s1.addedBlobBytes > 0)

    const m1 = await fx.engine.getManifest(s1.id)
    assert.equal(
      m1.files.some((f) => f.path.includes('node_modules') || f.path.includes('Cache') || f.path.includes('SingletonLock')),
      false,
    )
    if (hasSqlite3) {
      assert.ok(m1.files.some((f) => f.path === 'home/box/chrome-profile/Cookies'))
    }

    // Immediate second snapshot hits signature cache -> 0 addedBlobBytes
    const s1Repeat = await fx.engine.createSnapshot({ name: 'S1-repeat' })
    assert.equal(s1Repeat.addedBlobBytes, 0)

    // Disk low guard
    fx.setFreeBytes(1024)
    await assert.rejects(
      () => fx.engine.createSnapshot({ name: 'ShouldFail' }),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_DISK_LOW,
    )
    fx.setFreeBytes(10 * 1024 * 1024 * 1024)

    // Concurrent .op.lock conflict -> SNAPSHOT_BUSY
    await writeFile(join(fx.storeRoot, '.op.lock'), 'busy', 'utf8')
    await assert.rejects(
      () => fx.engine.createSnapshot({ name: 'Busy' }),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_BUSY,
    )
    await rm(join(fx.storeRoot, '.op.lock'), { force: true })
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('SnapshotEngine: full S1 -> S2 -> jump(S1) [excluded preserved + offline .deb replay] -> jump(S2) -> delete(S1) + GC', async () => {
  const fx = await setupSnapshotFixture()
  try {
    // State S1: file-a + pkg-alpha 1.0 (with cached .deb)
    await writeFile(join(fx.wsRoot, 'state.txt'), 'state-1\n', 'utf8')
    await writeFile(join(fx.localRoot, 'bin', 'tool'), 'tool-v1\n', 'utf8')
    const debAlpha = debFileNameForPackage('pkg-alpha', '1.0', 'amd64')
    await writeFile(join(fx.storeRoot, 'apt', 'archives', debAlpha), 'deb-alpha-bytes', 'utf8')
    fx.installedAptState.set('pkg-alpha', { version: '1.0', arch: 'amd64' })

    const s1 = await fx.engine.createSnapshot({ name: 'S1' })

    // Mutate to S2: change state.txt, remove tool, add extra.txt, add excluded files, swap pkg-alpha -> pkg-beta
    await writeFile(join(fx.wsRoot, 'state.txt'), 'state-2\n', 'utf8')
    await writeFile(join(fx.wsRoot, 'extra.txt'), 'only-in-s2\n', 'utf8')
    await rm(join(fx.localRoot, 'bin', 'tool'))
    await mkdir(join(fx.wsRoot, 'node_modules', 'dep'), { recursive: true })
    await writeFile(join(fx.wsRoot, 'node_modules', 'dep', 'keep.js'), 'must-survive-jump\n', 'utf8')
    await writeFile(join(fx.homeRoot, 'chrome-profile', 'Cache', 'keep.cache'), 'cache-survives\n', 'utf8')
    await writeFile(join(fx.homeRoot, 'chrome-profile', 'SingletonLock'), 'stale-lock', 'utf8')

    fx.installedAptState.delete('pkg-alpha')
    const debBeta = debFileNameForPackage('pkg-beta', '2.0', 'amd64')
    await writeFile(join(fx.storeRoot, 'apt', 'archives', debBeta), 'deb-beta-bytes', 'utf8')
    fx.installedAptState.set('pkg-beta', { version: '2.0', arch: 'amd64' })

    const s2 = await fx.engine.createSnapshot({ name: 'S2' })

    // Jump back to S1
    const jump1 = await fx.engine.jumpToSnapshot(s1.id)
    assert.equal(jump1.activeSnapshotId, s1.id)
    assert.ok(jump1.preJumpSnapshotId.startsWith('snap_'))
    assert.equal(fx.getHookCounts().beforeHookCount, 1)
    assert.equal(fx.getHookCounts().afterHookCount, 1)

    // Verify managed files restored, extra.txt removed, excluded dirs preserved, SingletonLock cleaned
    assert.equal(await readFile(join(fx.wsRoot, 'state.txt'), 'utf8'), 'state-1\n')
    assert.equal(await readFile(join(fx.localRoot, 'bin', 'tool'), 'utf8'), 'tool-v1\n')
    assert.equal(await stat(join(fx.wsRoot, 'extra.txt')).catch(() => null), null)
    assert.equal(
      await readFile(join(fx.wsRoot, 'node_modules', 'dep', 'keep.js'), 'utf8'),
      'must-survive-jump\n',
    )
    assert.equal(
      await readFile(join(fx.homeRoot, 'chrome-profile', 'Cache', 'keep.cache'), 'utf8'),
      'cache-survives\n',
    )
    assert.equal(
      await stat(join(fx.homeRoot, 'chrome-profile', 'SingletonLock')).catch(() => null),
      null,
    )

    // Verify offline .deb replay restored pkg-alpha and removed pkg-beta
    assert.deepEqual(jump1.aptReplay.removed, ['pkg-beta'])
    assert.deepEqual(jump1.aptReplay.installedOffline, ['pkg-alpha'])
    assert.equal(fx.installedAptState.has('pkg-alpha'), true)
    assert.equal(fx.installedAptState.has('pkg-beta'), false)

    // Jump back to S2
    const jump2 = await fx.engine.jumpToSnapshot(s2.id)
    assert.equal(jump2.activeSnapshotId, s2.id)
    assert.equal(await readFile(join(fx.wsRoot, 'state.txt'), 'utf8'), 'state-2\n')
    assert.equal(await readFile(join(fx.wsRoot, 'extra.txt'), 'utf8'), 'only-in-s2\n')
    assert.equal(fx.installedAptState.has('pkg-beta'), true)

    // Delete S1 + any pre-jump snapshots that still reference S1's unique blobs, then verify GC!
    const allSnaps = await fx.engine.listSnapshots()
    for (const snap of allSnaps) {
      if (snap.id !== s2.id) {
        await fx.engine.deleteSnapshot(snap.id)
      }
    }

    const archivesAfterGc = await readdir(join(fx.storeRoot, 'apt', 'archives'))
    assert.equal(archivesAfterGc.includes(debAlpha), false, 'Unreferenced S1 .deb should be GCed')
    assert.equal(archivesAfterGc.includes(debBeta), true, 'Active S2 .deb must remain intact')

    // S2 blobs must still be 100% intact (verify by jumping to S2 again!)
    const jump2Again = await fx.engine.jumpToSnapshot(s2.id)
    assert.equal(jump2Again.activeSnapshotId, s2.id)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('SnapshotEngine: missing blob fails preflight and mid-jump failure rolls back to pre-jump', async () => {
  const fx = await setupSnapshotFixture()
  try {
    await writeFile(join(fx.wsRoot, 'file.txt'), 'v1\n', 'utf8')
    const s1 = await fx.engine.createSnapshot({ name: 'S1' })

    await writeFile(join(fx.wsRoot, 'file.txt'), 'v2\n', 'utf8')
    fx.installedAptState.set('pkg-gamma', { version: '1.0', arch: 'amd64' })
    const s2 = await fx.engine.createSnapshot({ name: 'S2' })

    // Mid-jump apt replay failure -> automatic rollback to pre-jump (restores v2 after v1 was written!)
    fx.setFailNextReplay(true)
    await assert.rejects(() => fx.engine.jumpToSnapshot(s1.id))
    assert.equal(await readFile(join(fx.wsRoot, 'file.txt'), 'utf8'), 'v2\n')
    fx.setFailNextReplay(false)

    // Missing blob preflight failure -> rejects before touching files
    const m1 = await fx.engine.getManifest(s1.id)
    const sha = m1.files.find((f) => f.path === 'workspace/file.txt')!.sha256!
    await rm(join(fx.storeRoot, 'blobs', sha.slice(0, 2), sha))

    await assert.rejects(
      () => fx.engine.jumpToSnapshot(s1.id),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_INTEGRITY_ERROR,
    )
    assert.equal(await readFile(join(fx.wsRoot, 'file.txt'), 'utf8'), 'v2\n')
    assert.equal(await fx.engine.getActiveSnapshotId(), s2.id)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})
