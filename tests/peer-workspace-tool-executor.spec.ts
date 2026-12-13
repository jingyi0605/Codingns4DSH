import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import {
  CROSS_HOST_ERROR_CODES,
  PEER_WORKSPACE_TOOL_NAMES,
} from '../src/shared/contracts/cross-host-agent.js'
import { PeerWorkspaceToolExecutor } from '../src/host/modules/peer-host/peer-workspace-tool-executor.js'

async function withTempDirs(fn: (workspaceDir: string, outsideDir: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'codingns-peer-ws-tool-'))
  const workspaceDir = join(base, 'workspace')
  const outsideDir = join(base, 'outside')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  try {
    await fn(workspaceDir, outsideDir)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

test('PeerWorkspaceToolExecutor runs info, list, write, read, edit, search, git, and exec inside workspace', async () => {
  await withTempDirs(async (workspaceDir) => {
    await mkdir(join(workspaceDir, 'src'), { recursive: true })
    await writeFile(join(workspaceDir, 'src', 'app.ts'), 'export const greeting = "hello"\nexport const count = 1\n', 'utf8')
    execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' })

    const executor = new PeerWorkspaceToolExecutor({
      resolveWorkspaceRoot: (id) => (id === 'ws-1' ? workspaceDir : null),
      hostLabel: 'Linux Dev',
    })

    const info = await executor.execute({ workspaceId: 'ws-1', toolName: PEER_WORKSPACE_TOOL_NAMES.INFO, args: {} })
    assert.equal(info.ok, true)
    assert.equal(info.data?.hostLabel, 'Linux Dev')

    const list = await executor.execute({ workspaceId: 'ws-1', toolName: PEER_WORKSPACE_TOOL_NAMES.LIST, args: { maxDepth: 3 } })
    assert.equal(list.ok, true)
    assert.ok((list.data?.entries as Array<{ path: string }>).some((e) => e.path === 'src/app.ts'))

    const writeRes = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.WRITE,
      args: { path: 'nested/new.txt', content: 'line1\nline2\nline3\n' },
    })
    assert.equal(writeRes.ok, true)
    assert.equal(await readFile(join(workspaceDir, 'nested', 'new.txt'), 'utf8'), 'line1\nline2\nline3\n')

    const readRes = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.READ,
      args: { path: 'nested/new.txt', startLine: 2, endLine: 3 },
    })
    assert.equal(readRes.ok, true)
    assert.equal(readRes.data?.content, 'line2\nline3')

    const editRes = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.EDIT,
      args: {
        path: 'src/app.ts',
        edits: [{ oldText: 'greeting = "hello"', newText: 'greeting = "cross-host"' }],
      },
    })
    assert.equal(editRes.ok, true)
    assert.equal(editRes.data?.appliedCount, 1)
    assert.match(await readFile(join(workspaceDir, 'src', 'app.ts'), 'utf8'), /cross-host/)

    const searchRes = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.SEARCH,
      args: { query: 'cross-host', glob: '*.ts' },
    })
    assert.equal(searchRes.ok, true)
    assert.equal((searchRes.data?.matches as unknown[]).length, 1)

    const gitRes = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.GIT,
      args: { action: 'status' },
    })
    assert.equal(gitRes.ok, true)
    assert.match(String(gitRes.data?.stdout), /src\/app\.ts/)

    const execRes = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.EXEC,
      args: { command: 'node -e "console.log(process.cwd())"' },
    })
    assert.equal(execRes.ok, true)
    assert.equal(execRes.data?.exitCode, 0)
    assert.match(String(execRes.data?.stdout), /workspace/)
  })
})

test('PeerWorkspaceToolExecutor enforces strict path containment and symlink escape checks', async () => {
  await withTempDirs(async (workspaceDir, outsideDir) => {
    const secretFile = join(outsideDir, 'secret.txt')
    await writeFile(secretFile, 'top-secret', 'utf8')
    await symlink(secretFile, join(workspaceDir, 'link-file.txt'))
    await symlink(outsideDir, join(workspaceDir, 'link-dir'))

    const executor = new PeerWorkspaceToolExecutor({
      resolveWorkspaceRoot: (id) => (id === 'ws-1' ? workspaceDir : null),
    })

    const missingWs = await executor.execute({
      workspaceId: 'unknown',
      toolName: PEER_WORKSPACE_TOOL_NAMES.INFO,
      args: {},
    })
    assert.equal(missingWs.ok, false)
    assert.equal(missingWs.errorCode, CROSS_HOST_ERROR_CODES.WORKSPACE_NOT_FOUND)

    for (const badPath of ['../outside/secret.txt', secretFile, 'link-file.txt', 'link-dir/secret.txt']) {
      const res = await executor.execute({
        workspaceId: 'ws-1',
        toolName: PEER_WORKSPACE_TOOL_NAMES.READ,
        args: { path: badPath },
      })
      assert.equal(res.ok, false, `Expected read to fail for ${badPath}`)
      assert.equal(res.errorCode, CROSS_HOST_ERROR_CODES.PATH_OUT_OF_BOUNDS, `Expected PATH_OUT_OF_BOUNDS for ${badPath}`)
    }

    const writeThroughSymlink = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.WRITE,
      args: { path: 'link-dir/new-escape.txt', content: 'pwned' },
    })
    assert.equal(writeThroughSymlink.ok, false)
    assert.equal(writeThroughSymlink.errorCode, CROSS_HOST_ERROR_CODES.PATH_OUT_OF_BOUNDS)
  })
})

test('PeerWorkspaceToolExecutor rejects ambiguous/missing edits atomically and supports binary rejection + exec timeout/abort', async () => {
  await withTempDirs(async (workspaceDir) => {
    await writeFile(join(workspaceDir, 'dup.txt'), 'foo\nfoo\n', 'utf8')
    await writeFile(join(workspaceDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]))

    const executor = new PeerWorkspaceToolExecutor({
      resolveWorkspaceRoot: (id) => (id === 'ws-1' ? workspaceDir : null),
    })

    const ambiguous = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.EDIT,
      args: { path: 'dup.txt', edits: [{ oldText: 'foo', newText: 'bar' }] },
    })
    assert.equal(ambiguous.ok, false)
    assert.equal(ambiguous.errorCode, 'PEER_HOST_EDIT_AMBIGUOUS')
    assert.equal(await readFile(join(workspaceDir, 'dup.txt'), 'utf8'), 'foo\nfoo\n')

    const binary = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.READ,
      args: { path: 'bin.dat' },
    })
    assert.equal(binary.ok, false)
    assert.equal(binary.errorCode, 'PEER_HOST_BINARY_FILE')

    const timedOut = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.EXEC,
      args: { command: 'node -e "setTimeout(() => console.log(12345), 5000)"', timeoutMs: 1000 },
    })
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.errorCode, CROSS_HOST_ERROR_CODES.TOOL_TIMEOUT)
    assert.equal(timedOut.data?.stdout, '', 'a timed out command must not keep writing to the pipe')

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 150)
    const aborted = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.EXEC,
      args: { command: 'node -e "setTimeout(() => {}, 5000)"', timeoutMs: 5000 },
      signal: controller.signal,
    })
    assert.equal(aborted.ok, false)
    assert.equal(aborted.errorCode, CROSS_HOST_ERROR_CODES.TOOL_ABORTED)
  })
})

test('PeerWorkspaceToolExecutor preserves a quoted Windows executable, working directory and argument', { skip: process.platform !== 'win32' }, async () => {
  await withTempDirs(async (workspaceDir) => {
    const executor = new PeerWorkspaceToolExecutor({ resolveWorkspaceRoot: () => workspaceDir })
    await mkdir(join(workspaceDir, 'nested folder'))
    const result = await executor.execute({
      workspaceId: 'ws-1',
      toolName: PEER_WORKSPACE_TOOL_NAMES.EXEC,
      args: {
        subPath: 'nested folder',
        command: `"${process.execPath}" -e "console.log(process.argv[1], require('node:path').basename(process.cwd()))" "two words"`,
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.data?.exitCode, 0, String(result.data?.stderr))
    assert.equal(String(result.data?.stdout).trim(), 'two words nested folder')
  })
})
