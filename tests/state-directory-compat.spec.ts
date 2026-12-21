import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CredentialService } from '../data/build/dist/host/credentials/service.js'
import { resolveTerminalStartupIdentity } from '../data/build/dist/host/terminal/startup.js'
import { terminalStorePath } from '../data/build/dist/host/terminal/terminal-store.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

async function withHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'dma-home-'))
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, a: process.env.DMA_STATE_DIR, b: process.env.CODINGNS4DSH_STATE_DIR }
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.DMA_STATE_DIR
  delete process.env.CODINGNS4DSH_STATE_DIR
  try { return await run(home) } finally {
    const restore = (key: string, value: string | undefined): void => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    restore('HOME', saved.HOME); restore('USERPROFILE', saved.USERPROFILE)
    restore('DMA_STATE_DIR', saved.a); restore('CODINGNS4DSH_STATE_DIR', saved.b)
    await rm(home, { recursive: true, force: true })
  }
}

async function saveAndReload(): Promise<void> {
  const writer = new CredentialService()
  writer.activate()
  await writer.save({ id: 'github', label: 'GitHub', fields: { apiKey: 'api-secret' } })
  writer.deactivate()
  // 另起一个实例（模拟升级后重启）：必须能用原来的密钥解开原来的密文。
  const reader = new CredentialService()
  reader.activate()
  const listed = await reader.list()
  assert.deepEqual(listed.map((item: { id: string }) => item.id), ['github'])
  assert.deepEqual(await reader.resolve({ credentialId: 'github', bindings: [{ field: 'apiKey', env: 'TOKEN' }] }), { TOKEN: 'api-secret' })
  reader.deactivate()
}

test('老用户：已有 ~/.config/codingns4dsh 时凭据继续写在同一个目录，密文和密钥文件名不变，重启后可解密', async () => {
  await withHome(async (home) => {
    const legacy = join(home, '.config', 'codingns4dsh')
    await mkdir(legacy, { recursive: true })
    await saveAndReload()
    const files = await readdir(legacy)
    assert.ok(files.includes('credentials.enc'), files.join(','))
    assert.ok(files.includes('credentials.key'), files.join(','))
    assert.equal(existsSync(join(home, '.config', 'dma')), false, '不能因为升级凭空创建新目录')
  })
})

test('全新安装：凭据写到 ~/.config/dma，同样的文件名，重启后可解密', async () => {
  await withHome(async (home) => {
    await saveAndReload()
    const files = await readdir(join(home, '.config', 'dma'))
    assert.ok(files.includes('credentials.enc') && files.includes('credentials.key'), files.join(','))
    assert.equal(existsSync(join(home, '.config', 'codingns4dsh')), false)
  })
})

test('终端恢复：Profile 下的 host-id 与 terminals.json 路径保持旧位置，重启后 Host ID 不变', async () => {
  const settingsDir = await mkdtemp(join(tmpdir(), 'dma-terminal-'))
  try {
    const settingsPath = join(settingsDir, 'settings.yaml')
    assert.equal(terminalStorePath(settingsPath), join(settingsDir, 'codingns4dsh', 'terminals.json'))
    const first = await resolveTerminalStartupIdentity(settingsPath)
    assert.equal(first.hostIdFilename, join(settingsDir, 'codingns4dsh', 'host-id'))
    const second = await resolveTerminalStartupIdentity(settingsPath)
    assert.equal(second.hostId, first.hostId)
    assert.match(readFileSync(first.hostIdFilename, 'utf8'), /^local-/u)
  } finally { await rm(settingsDir, { recursive: true, force: true }) }
})

test('成对的加密文件名在源码中保持不变（改名会让旧密文再也解不开）', () => {
  const expectations: Array<[string, string]> = [
    ['src/host/credentials/service.ts', 'credentials.enc'],
    ['src/host/credentials/service.ts', 'credentials.key'],
    ['src/host/credentials/service.ts', 'credentials.password'],
    ['src/host/features/peer-host.ts', 'peer-host-credentials.enc'],
    ['src/host/features/peer-host.ts', 'peer-host-key.bin'],
    ['src/host/features/cloud-computer.ts', 'cloud-computer-credentials.enc'],
    ['src/host/features/cloud-computer.ts', 'cloud-computer-key.bin'],
    ['src/host/terminal/startup.ts', "'codingns4dsh'"],
    ['src/host/terminal/terminal-store.ts', "'codingns4dsh', 'terminals.json'"],
  ]
  for (const [file, literal] of expectations) {
    assert.ok(readFileSync(join(root, file), 'utf8').includes(literal), `${file} 缺少 ${literal}`)
  }
})
