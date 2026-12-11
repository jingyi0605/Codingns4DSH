import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const nextVersion = process.argv[2]?.trim()
if (!nextVersion || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(nextVersion)) {
  throw new Error('Usage: pnpm run version:set-cloud-computer -- 0.1.1')
}

const root = fileURLToPath(new URL('../', import.meta.url))
const readJson = async (relativePath) => JSON.parse(await readFile(join(root, relativePath), 'utf8'))
const writeJson = async (relativePath, value) => {
  await writeFile(join(root, relativePath), `${JSON.stringify(value, null, 2)}\n`)
}

const versionFile = await readJson('version.json')
versionFile.cloudComputerVersion = nextVersion
await writeJson('version.json', versionFile)

const versionTsPath = join(root, 'src/shared/contracts/version.ts')
const versionTs = await readFile(versionTsPath, 'utf8')
const ccVersionPattern = /^(export const CLOUD_COMPUTER_VERSION = ')[^']+(' as const)$/mu
if (!ccVersionPattern.test(versionTs)) {
  throw new Error('Could not find CLOUD_COMPUTER_VERSION in src/shared/contracts/version.ts')
}
await writeFile(versionTsPath, versionTs.replace(ccVersionPattern, `$1${nextVersion}$2`))

const daemonPkg = await readJson('docker/cloud-computer/daemon/package.json')
daemonPkg.version = nextVersion
await writeJson('docker/cloud-computer/daemon/package.json', daemonPkg)

const daemonLockPath = 'docker/cloud-computer/daemon/package-lock.json'
const daemonLock = await readJson(daemonLockPath).catch(() => undefined)
if (daemonLock && typeof daemonLock === 'object') {
  daemonLock.version = nextVersion
  if (daemonLock.packages && typeof daemonLock.packages[''] === 'object') {
    daemonLock.packages[''].version = nextVersion
  }
  await writeJson(daemonLockPath, daemonLock)
}

const daemonContractsPath = join(root, 'docker/cloud-computer/daemon/src/contracts.ts')
const daemonContracts = await readFile(daemonContractsPath, 'utf8')
const daemonVersionPattern = /^(export const CLOUD_COMPUTER_DAEMON_VERSION = ')[^']+(' as const)$/mu
if (!daemonVersionPattern.test(daemonContracts)) {
  throw new Error('Could not find CLOUD_COMPUTER_DAEMON_VERSION in docker/cloud-computer/daemon/src/contracts.ts')
}
await writeFile(daemonContractsPath, daemonContracts.replace(daemonVersionPattern, `$1${nextVersion}$2`))

console.log(`Updated Cloud Computer version to ${nextVersion}`)
console.log('Run `pnpm run version:check` next to verify synchronization.')
