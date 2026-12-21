import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('..', import.meta.url))

test('release sync repairs stale marketplace metadata and can run again without changes', () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), 'codingns-version-sync-'))
  const files = [
    'version.json', 'package.json', 'profile/package.json', 'profile/version.json',
    'README.md', 'README.zh-CN.md', 'README.en.md', 'profile/README.md',
    'src/shared/contracts/version.ts', 'src/dsh-capabilities/matrix.ts',
    'scripts/set-dsh-version.mjs', 'scripts/check-version-sync.mjs',
  ]
  for (const file of files) {
    const destination = join(fixture.path, file)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(join(root, file), destination)
  }

  const run = (script: string, ...args: string[]) =>
    spawnSync(process.execPath, [join(fixture.path, 'scripts', script), ...args], { encoding: 'utf8' })
  const snapshot = () => files.map(file => readFileSync(join(fixture.path, file), 'utf8'))
  const { dshTestedVersion, dshCompatibility } = JSON.parse(readFileSync(join(fixture.path, 'version.json'), 'utf8'))
  const manifestPath = join(fixture.path, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.engines.dsh = '>=0.2.0-rc.2 <=0.2.0-rc.2'
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  for (const iteration of ['repair', 'repeat']) {
    const sync = run('set-dsh-version.mjs', dshTestedVersion, dshCompatibility)
    assert.equal(sync.status, 0, `${iteration}: ${sync.stderr}`)
    const check = run('check-version-sync.mjs')
    assert.equal(check.status, 0, check.stderr)
  }
  assert.deepEqual(snapshot(), files.map(file => readFileSync(join(root, file), 'utf8')))

  const newRange = `>=${dshTestedVersion}`
  const rangeUpdate = run('set-dsh-version.mjs', dshTestedVersion, newRange)
  assert.equal(rangeUpdate.status, 0, rangeUpdate.stderr)
  assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).engines.dsh, newRange)
  const check = run('check-version-sync.mjs')
  assert.equal(check.status, 0, check.stderr)

  const beforeInvalidSync = snapshot()
  const invalid = run('set-dsh-version.mjs', dshTestedVersion, '>=999.0.0')
  assert.match(invalid.stderr, /Tested DSH version .* does not satisfy/u)
  assert.equal(invalid.status, 1)
  assert.deepEqual(snapshot(), beforeInvalidSync)
})

test('independent Cloud Computer version sync updates daemon and contracts without changing pluginVersion', () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), 'codingns-cc-version-sync-'))
  const files = [
    'version.json', 'package.json', 'profile/package.json', 'profile/version.json',
    'src/shared/contracts/version.ts', 'src/dsh-capabilities/matrix.ts',
    'docker/cloud-computer/daemon/package.json',
    'docker/cloud-computer/daemon/package-lock.json',
    'docker/cloud-computer/daemon/src/contracts.ts',
    'scripts/set-cloud-computer-version.mjs',
    'scripts/check-version-sync.mjs',
  ]
  for (const file of files) {
    const destination = join(fixture.path, file)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(join(root, file), destination)
  }

  const run = (script: string, ...args: string[]) =>
    spawnSync(process.execPath, [join(fixture.path, 'scripts', script), ...args], { encoding: 'utf8' })

  const beforePluginVersion = JSON.parse(readFileSync(join(fixture.path, 'version.json'), 'utf8')).pluginVersion
  const sync = run('set-cloud-computer-version.mjs', '0.2.0')
  assert.equal(sync.status, 0, sync.stderr)

  const afterVersionJson = JSON.parse(readFileSync(join(fixture.path, 'version.json'), 'utf8'))
  assert.equal(afterVersionJson.pluginVersion, beforePluginVersion)
  assert.equal(afterVersionJson.cloudComputerVersion, '0.2.0')
  assert.equal(
    JSON.parse(readFileSync(join(fixture.path, 'docker/cloud-computer/daemon/package.json'), 'utf8')).version,
    '0.2.0',
  )
  assert.equal(
    JSON.parse(readFileSync(join(fixture.path, 'docker/cloud-computer/daemon/package-lock.json'), 'utf8')).version,
    '0.2.0',
  )
  assert.match(
    readFileSync(join(fixture.path, 'src/shared/contracts/version.ts'), 'utf8'),
    /CLOUD_COMPUTER_VERSION = '0\.2\.0'/u,
  )
  assert.match(
    readFileSync(join(fixture.path, 'docker/cloud-computer/daemon/src/contracts.ts'), 'utf8'),
    /CLOUD_COMPUTER_DAEMON_VERSION = '0\.2\.0'/u,
  )

  const checkOk = run('check-version-sync.mjs')
  assert.equal(checkOk.status, 0, checkOk.stderr)

  // Drift in daemon package.json must be caught by check-version-sync.mjs.
  const daemonPkgPath = join(fixture.path, 'docker/cloud-computer/daemon/package.json')
  const drifted = JSON.parse(readFileSync(daemonPkgPath, 'utf8'))
  drifted.version = '0.1.0'
  writeFileSync(daemonPkgPath, `${JSON.stringify(drifted, null, 2)}\n`)
  const checkDrift = run('check-version-sync.mjs')
  assert.equal(checkDrift.status, 1)
  assert.match(checkDrift.stderr, /daemon\/package\.json\.version/u)
})
