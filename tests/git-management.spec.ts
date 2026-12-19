import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import test from 'node:test'
import { createCodingNsRpcHandler } from '../data/build/dist/host/rpc.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { createGitCommandEnv, createGitManagementFeature } from '../data/build/dist/host/features/git-management.js'
import { registerGitManagementUi, resolveGitWorkspaceId } from '../data/build/dist/client/git-management.js'

const execFile = promisify(execFileCallback)

interface ResourceScope {
  readonly disposers: Array<() => void | Promise<void>>
  add(disposer: () => void | Promise<void>): void
}

function startGitFeature(roots: Map<string, string>): { table: CodingNsRpcTable; resources: ResourceScope } {
  const table = new CodingNsRpcTable()
  const resources: ResourceScope = { disposers: [], add(disposer) { this.disposers.push(disposer) } }
  const feature = createGitManagementFeature()
  feature.start({
    descriptor: feature.descriptor,
    resources,
    services: { rpc: table, resolveWorkspaceRoot: (workspaceId: string) => roots.get(workspaceId) ?? null },
  })
  return { table, resources }
}

async function rpc(table: CodingNsRpcTable, endpoint: string, payload: unknown): Promise<unknown> {
  return createCodingNsRpcHandler(table)(endpoint, payload, new AbortController().signal).then((result) => {
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result.value
  })
}

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await execFile('git', args, { cwd })
}

async function gitOutput(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFile('git', args, { cwd, encoding: 'utf8' }) as unknown as { stdout: string }
  return result.stdout.trim()
}

test('Git Host 模块能处理未初始化目录、状态、暂存、提交和历史', async () => {
  const root = await mkdtemp(`${tmpdir()}/codingns-git-`)
  try {
    const roots = new Map([['workspace-1', root]])
    const { table, resources } = startGitFeature(roots)

    const empty = await rpc(table, 'git/status', { workspaceId: 'workspace-1' }) as { snapshot: { enabled?: boolean }; changes: readonly unknown[] }
    assert.equal(empty.snapshot.enabled, false)
    assert.deepEqual(empty.changes, [])

    await rpc(table, 'git/init', { workspaceId: 'workspace-1' })
    await writeFile(`${root}/README.md`, '# Git\n', 'utf8')
    const changed = await rpc(table, 'git/status', { workspaceId: 'workspace-1' }) as { changes: readonly { path: string; staged: boolean }[] }
    assert.deepEqual(changed.changes.map((item) => [item.path, item.staged]), [['README.md', false]])

    const staged = await rpc(table, 'git/stage', { workspaceId: 'workspace-1', targets: ['README.md'] }) as { changes: readonly { path: string; staged: boolean }[] }
    assert.deepEqual(staged.changes.map((item) => [item.path, item.staged]), [['README.md', true]])

    await git(root, ['config', 'user.name', 'CodingNS Test'])
    await git(root, ['config', 'user.email', 'codingns-test@example.invalid'])
    const commit = await rpc(table, 'git/commit', { workspaceId: 'workspace-1', subject: '初始化 Git 管理测试' }) as { commitHash: string; status: { readonly changes: readonly unknown[] } }
    assert.match(commit.commitHash, /^[0-9a-f]{40}$/u)
    assert.deepEqual(commit.status.changes, [])
    const history = await rpc(table, 'git/history', { workspaceId: 'workspace-1', limit: 20 }) as { items: readonly { commitHash: string; subject: string }[]; totalCount: number }
    assert.equal(history.items[0]?.commitHash, commit.commitHash)
    assert.equal(history.items[0]?.subject, '初始化 Git 管理测试')
    assert.equal(history.totalCount, 1)

    await assert.rejects(() => rpc(table, 'git/stage', { workspaceId: 'workspace-1', targets: ['../outside'] }), /Git 路径无效/u)
    for (const dispose of resources.disposers.reverse()) await dispose()
    assert.equal(table.resolve('git/status'), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Git Host 状态按文件返回未跟踪目录内容', async () => {
  const root = await mkdtemp(`${tmpdir()}/codingns-git-untracked-tree-`)
  try {
    const { table } = startGitFeature(new Map([['workspace-untracked-tree', root]]))
    await rpc(table, 'git/init', { workspaceId: 'workspace-untracked-tree' })
    await mkdir(`${root}/outputs`, { recursive: true })
    const names = ['one.md', 'two.md', 'three.md', 'four.md', 'five.md']
    for (const name of names) await writeFile(`${root}/outputs/${name}`, `${name}\n`, 'utf8')

    const status = await rpc(table, 'git/status', { workspaceId: 'workspace-untracked-tree' }) as { changes: readonly { path: string; status: string; staged: boolean }[] }
    const expected = names.map((name) => [`outputs/${name}`, '??', false] as const).sort(([left], [right]) => left.localeCompare(right))
    assert.deepEqual(status.changes.map((item) => [item.path, item.status, item.staged]), expected)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Git Host 模块拒绝不存在的 Workspace', async () => {
  const { table } = startGitFeature(new Map())
  await assert.rejects(() => rpc(table, 'git/status', { workspaceId: 'missing' }), /当前 Workspace 没有可用的本地目录/u)
})

test('Git Host 优先使用 Registry 根目录，不依赖终端缓存', async () => {
  const root = await mkdtemp(`${tmpdir()}/codingns-git-managed-`)
  try {
    const table = new CodingNsRpcTable()
    const resources: ResourceScope = { disposers: [], add(disposer) { this.disposers.push(disposer) } }
    const feature = createGitManagementFeature()
    feature.start({
      descriptor: feature.descriptor,
      resources,
      services: {
        rpc: table,
        resolveManagedWorkspaceRoot: (workspaceId: string) => workspaceId === 'workspace-managed' ? root : null,
        resolveWorkspaceRoot: () => '/stale-terminal-root',
      },
    })
    const empty = await rpc(table, 'git/status', { workspaceId: 'workspace-managed' }) as { snapshot: { enabled?: boolean; repoRoot?: string } }
    assert.equal(empty.snapshot.enabled, false)
    assert.equal(empty.snapshot.repoRoot, root)
    for (const dispose of resources.disposers.reverse()) await dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Git 命令环境剥离仓库重定向变量', () => {
  const env = createGitCommandEnv({
    PATH: '/usr/bin',
    GIT_DIR: '/tmp/poison.git',
    GIT_WORK_TREE: '/tmp/poison-tree',
    GIT_INDEX_FILE: '/tmp/poison.index',
    GIT_OBJECT_DIRECTORY: '/tmp/poison-objects',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/tmp/poison-alt',
    GIT_COMMON_DIR: '/tmp/poison-common',
    GIT_PREFIX: 'src/',
    HOME: '/Users/dev',
  })
  assert.equal(env.GIT_DIR, undefined)
  assert.equal(env.GIT_WORK_TREE, undefined)
  assert.equal(env.GIT_INDEX_FILE, undefined)
  assert.equal(env.GIT_OBJECT_DIRECTORY, undefined)
  assert.equal(env.GIT_ALTERNATE_OBJECT_DIRECTORIES, undefined)
  assert.equal(env.GIT_COMMON_DIR, undefined)
  assert.equal(env.GIT_PREFIX, undefined)
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/Users/dev')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0')
})

test('Git Host 模块支持提交 Diff 和撤销最近提交', async () => {
  const root = await mkdtemp(`${tmpdir()}/codingns-git-undo-`)
  try {
    const { table } = startGitFeature(new Map([['workspace-undo', root]]))
    await rpc(table, 'git/init', { workspaceId: 'workspace-undo' })
    await git(root, ['config', 'user.name', 'CodingNS Test'])
    await git(root, ['config', 'user.email', 'codingns-test@example.invalid'])

    await writeFile(`${root}/README.md`, 'first\n', 'utf8')
    await rpc(table, 'git/stage', { workspaceId: 'workspace-undo', targets: ['README.md'] })
    const first = await rpc(table, 'git/commit', { workspaceId: 'workspace-undo', subject: '第一次提交' }) as { commitHash: string }

    await writeFile(`${root}/README.md`, 'second\n', 'utf8')
    await rpc(table, 'git/stage', { workspaceId: 'workspace-undo', targets: ['README.md'] })
    const second = await rpc(table, 'git/commit', { workspaceId: 'workspace-undo', subject: '第二次提交' }) as { commitHash: string }

    const diff = await rpc(table, 'git/commit-diff', { workspaceId: 'workspace-undo', commitHash: second.commitHash }) as { commitHash: string; files: readonly { path: string; status: string }[]; content: string }
    assert.equal(diff.commitHash, second.commitHash)
    assert.deepEqual(diff.files, [{ path: 'README.md', oldPath: null, status: 'M', binary: false }])
    assert.match(diff.content, /second/u)

    const pagedHistory = await rpc(table, 'git/history', { workspaceId: 'workspace-undo', limit: 1, offset: 1 }) as { items: readonly { commitHash: string }[]; cursor: string; nextCursor: string | null }
    assert.equal(pagedHistory.items[0]?.commitHash, first.commitHash)
    assert.equal(pagedHistory.cursor, '1')
    assert.equal(pagedHistory.nextCursor, null)

    const undone = await rpc(table, 'git/undo', { workspaceId: 'workspace-undo' }) as { changes: readonly { path: string; staged: boolean }[] }
    assert.deepEqual(undone.changes.map((item) => [item.path, item.staged]), [['README.md', true]])
    const history = await rpc(table, 'git/history', { workspaceId: 'workspace-undo', limit: 20 }) as { items: readonly { commitHash: string }[] }
    assert.deepEqual(history.items.map((item) => item.commitHash), [first.commitHash])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Git Host 历史记录带分支标签并支持文件 Diff', async () => {
  const root = await mkdtemp(`${tmpdir()}/codingns-git-refs-`)
  try {
    const { table } = startGitFeature(new Map([['workspace-refs', root]]))
    await rpc(table, 'git/init', { workspaceId: 'workspace-refs' })
    await git(root, ['config', 'user.name', 'CodingNS Test'])
    await git(root, ['config', 'user.email', 'codingns-test@example.invalid'])
    await writeFile(`${root}/README.md`, 'refs\n', 'utf8')

    const unstaged = await rpc(table, 'git/diff', { workspaceId: 'workspace-refs', path: 'README.md', staged: false }) as { staged: boolean; content: string }
    assert.equal(unstaged.staged, false)
    assert.match(unstaged.content, /\+refs/u)

    await rpc(table, 'git/stage', { workspaceId: 'workspace-refs', targets: ['README.md'] })
    const staged = await rpc(table, 'git/diff', { workspaceId: 'workspace-refs', path: 'README.md', staged: true }) as { staged: boolean; content: string }
    assert.equal(staged.staged, true)
    assert.match(staged.content, /\+refs/u)

    await rpc(table, 'git/commit', { workspaceId: 'workspace-refs', subject: '记录分支标签' })
    await git(root, ['branch', 'feature/refs'])
    const currentBranch = await gitOutput(root, ['branch', '--show-current'])

    const history = await rpc(table, 'git/history', { workspaceId: 'workspace-refs', limit: 5 }) as { items: readonly { refs: readonly { name: string; kind: string; remoteName: string | null }[] }[] }
    const refs = history.items[0]?.refs ?? []
    assert.ok(refs.some((ref) => ref.name === currentBranch && ref.kind === 'head'), `期望当前分支以 head 出现，实际 ${JSON.stringify(refs)}`)
    assert.ok(refs.some((ref) => ref.name === 'feature/refs' && ref.kind === 'local'), `期望本地分支以 local 出现，实际 ${JSON.stringify(refs)}`)

    const branches = await rpc(table, 'git/branches', { workspaceId: 'workspace-refs' }) as { currentBranch: string; local: readonly { name: string; current: boolean }[] }
    assert.equal(branches.currentBranch, currentBranch)
    assert.deepEqual(branches.local.map((branch) => branch.name).sort(), ['feature/refs', currentBranch].sort())
    assert.deepEqual(branches.local.filter((branch) => branch.current).map((branch) => branch.name), [currentBranch])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Git Host 历史记录返回父提交、标签与提交归属', async () => {
  const root = await mkdtemp(`${tmpdir()}/codingns-git-origin-`)
  interface HistoryItem { commitHash: string; parents?: readonly string[]; origin?: string; refs: readonly { name: string; kind: string; remoteName: string | null }[] }
  interface HistoryPage { items: readonly HistoryItem[]; totalCount: number }
  try {
    const { table } = startGitFeature(new Map([['workspace-origin', root]]))
    await rpc(table, 'git/init', { workspaceId: 'workspace-origin' })
    await git(root, ['config', 'user.name', 'CodingNS Test'])
    await git(root, ['config', 'user.email', 'codingns-test@example.invalid'])
    const trunk = await gitOutput(root, ['branch', '--show-current'])

    // A：主线基线，同时挂标签与远程跟踪 ref（origin/main 之后停在 A）。
    await writeFile(`${root}/README.md`, 'A\n', 'utf8')
    await rpc(table, 'git/stage', { workspaceId: 'workspace-origin', targets: ['README.md'] })
    const a = (await rpc(table, 'git/commit', { workspaceId: 'workspace-origin', subject: 'A 基线' }) as { commitHash: string }).commitHash
    await git(root, ['tag', 'v1'])
    // B：只属于本地特性分支，随后被合并进主线。
    await git(root, ['switch', '-c', 'feature/topic'])
    await writeFile(`${root}/feature.md`, 'B\n', 'utf8')
    await rpc(table, 'git/stage', { workspaceId: 'workspace-origin', targets: ['feature.md'] })
    const b = (await rpc(table, 'git/commit', { workspaceId: 'workspace-origin', subject: 'B 特性' }) as { commitHash: string }).commitHash
    // C：主线新增提交，尚未出现在远程跟踪分支上。
    await git(root, ['switch', trunk])
    await writeFile(`${root}/README.md`, 'C\n', 'utf8')
    await rpc(table, 'git/stage', { workspaceId: 'workspace-origin', targets: ['README.md'] })
    const c = (await rpc(table, 'git/commit', { workspaceId: 'workspace-origin', subject: 'C 主线' }) as { commitHash: string }).commitHash
    await git(root, ['merge', '--no-ff', '-m', 'M 合并特性', 'feature/topic'])
    const m = await gitOutput(root, ['rev-parse', 'HEAD'])
    await git(root, ['update-ref', 'refs/remotes/origin/main', a])
    // D：只被远程跟踪 ref 包含（本地分支随后删除）。
    await git(root, ['switch', '-c', 'tmp/remote', a])
    await writeFile(`${root}/remote.md`, 'D\n', 'utf8')
    await rpc(table, 'git/stage', { workspaceId: 'workspace-origin', targets: ['remote.md'] })
    const d = (await rpc(table, 'git/commit', { workspaceId: 'workspace-origin', subject: 'D 仅远程' }) as { commitHash: string }).commitHash
    await git(root, ['update-ref', 'refs/remotes/origin/tmp', d])
    await git(root, ['switch', trunk])
    await git(root, ['branch', '-D', 'tmp/remote'])

    const headPage = await rpc(table, 'git/history', { workspaceId: 'workspace-origin', limit: 20, scope: 'head' }) as HistoryPage
    assert.deepEqual(headPage.items.map((item) => item.commitHash).sort(), [a, b, c, m].sort())
    assert.equal(headPage.totalCount, 4)
    const headByHash = new Map(headPage.items.map((item) => [item.commitHash, item]))
    assert.equal(headByHash.get(m)?.parents?.length, 2, '合并提交应有两个父提交')
    assert.equal(headByHash.get(a)?.parents?.length, 0, '根提交没有父提交')
    assert.equal(headByHash.get(c)?.parents?.[0], a)
    assert.equal(headByHash.get(m)?.origin, 'local')
    assert.equal(headByHash.get(b)?.origin, 'local')
    assert.equal(headByHash.get(a)?.origin, 'synced')
    assert.ok(headByHash.get(a)?.refs.some((ref) => ref.kind === 'tag' && ref.name === 'v1'), `期望 A 带标签，实际 ${JSON.stringify(headByHash.get(a)?.refs)}`)
    assert.ok(headByHash.get(b)?.refs.some((ref) => ref.kind === 'local' && ref.name === 'feature/topic'), `期望 B 带本地分支标签，实际 ${JSON.stringify(headByHash.get(b)?.refs)}`)
    assert.ok(headByHash.get(m)?.refs.some((ref) => ref.kind === 'head' && ref.name === trunk), `期望 M 带当前分支标签，实际 ${JSON.stringify(headByHash.get(m)?.refs)}`)

    const allPage = await rpc(table, 'git/history', { workspaceId: 'workspace-origin', limit: 20, scope: 'all' }) as HistoryPage
    assert.deepEqual(allPage.items.map((item) => item.commitHash).sort(), [a, b, c, d, m].sort())
    assert.equal(allPage.totalCount, 5)
    const allByHash = new Map(allPage.items.map((item) => [item.commitHash, item]))
    assert.equal(allByHash.get(d)?.origin, 'remote')
    assert.equal(allByHash.get(a)?.origin, 'synced')
    assert.ok(allByHash.get(d)?.refs.some((ref) => ref.kind === 'remote' && ref.name === 'origin/tmp' && ref.remoteName === 'origin'), `期望 D 带远程分支标签，实际 ${JSON.stringify(allByHash.get(d)?.refs)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Git Host 允许脏工作区 Push，并在 Pull 后恢复本地改动', async () => {
  const root = await mkdtemp(`${tmpdir()}/codingns-git-sync-`)
  const remote = await mkdtemp(`${tmpdir()}/codingns-git-remote-`)
  const peerParent = await mkdtemp(`${tmpdir()}/codingns-git-peer-`)
  const peer = `${peerParent}/clone`
  try {
    await git(remote, ['init', '--bare'])
    await git(root, ['init'])
    await git(root, ['config', 'user.name', 'CodingNS Test'])
    await git(root, ['config', 'user.email', 'codingns-test@example.invalid'])
    await writeFile(`${root}/README.md`, 'base\n', 'utf8')
    await git(root, ['add', 'README.md'])
    await git(root, ['commit', '-m', '基础提交'])
    await git(root, ['branch', '-M', 'main'])
    await git(root, ['remote', 'add', 'origin', remote])
    await git(root, ['push', '--set-upstream', 'origin', 'main'])

    const roots = new Map([['workspace-sync', root]])
    const { table } = startGitFeature(roots)
    await writeFile(`${root}/pushed.md`, '待推送提交\n', 'utf8')
    await rpc(table, 'git/stage', { workspaceId: 'workspace-sync', targets: ['pushed.md'] })
    await rpc(table, 'git/commit', { workspaceId: 'workspace-sync', subject: '脏工作区前的提交' })
    await writeFile(`${root}/README.md`, 'base\n本地未提交改动\n', 'utf8')

    // Push 只发送提交对象，工作区仍有未提交改动时也必须能够完成。
    await rpc(table, 'git/push', { workspaceId: 'workspace-sync' })
    // 裸仓库的默认 HEAD 在不同 Git 发行版中可能仍指向 master，显式检出 main 才能
    // 验证 push 后的提交内容，而不是依赖运行环境的 init.defaultBranch 配置。
    await execFile('git', ['clone', '--branch', 'main', remote, peer])
    assert.equal((await readFile(`${peer}/pushed.md`, 'utf8')).replaceAll('\r\n', '\n'), '待推送提交\n')

    await git(peer, ['config', 'user.name', 'CodingNS Peer'])
    await git(peer, ['config', 'user.email', 'codingns-peer@example.invalid'])
    await writeFile(`${peer}/remote.md`, '远程新增提交\n', 'utf8')
    await git(peer, ['add', 'remote.md'])
    await git(peer, ['commit', '-m', '远程新增提交'])
    await git(peer, ['push'])

    // Pull 使用 autostash：快进远程提交后，本地已跟踪改动仍然保留。
    await rpc(table, 'git/pull', { workspaceId: 'workspace-sync' })
    assert.equal((await readFile(`${root}/README.md`, 'utf8')).replaceAll('\r\n', '\n'), 'base\n本地未提交改动\n')
    assert.equal((await readFile(`${root}/remote.md`, 'utf8')).replaceAll('\r\n', '\n'), '远程新增提交\n')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
    await rm(peerParent, { recursive: true, force: true })
  }
})

test('Git Client 与 Host 接线包含侧栏面板和所有版本 RPC', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { dsh: { client: { inject: string[] } } }
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'))
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'))
  const source = await readFile(new URL('../src/client/git-management.ts', import.meta.url), 'utf8')
  const hostRpc = await readFile(new URL('../src/host/rpc.ts', import.meta.url), 'utf8')
  for (const marker of ['sidebarRightTabs.register', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', 'git/status', 'git/commit', 'git/commit-diff', 'git/history', 'git/branches', 'git/${action}', 'notifyGitWorkspaceChanged', 'buildChangeTree', 'collectTreeTargets', 'onBatchAction', 'git.unstageDirectory', 'git.discardDirectory', 'gitPanelClass.rowActions', 'contentGridStyle', 'commitSectionStyle', 'commitEditorRowStyle', 'git.commitChanges', 'submitActionStyle', 'gitPanelClass.buttonPrimary', 'gitPanelClass.segment', 'git.commitPlaceholder', '生成提交信息', 'commitActionsStyle', 'git.stageAll', 'git.viewAllVersions', "onOperation('refresh')", 'groupHistoryByDate', 'historyDateHeaderStyle', 'historyTimeStyle', 'formatHistoryTimestamp', 'git.switchToFiles', 'git.switchToHistory', 'columnSwitchStyle', 'SegmentedControl', 'gitPanelClass', 'installGitPanelStyles', 'gitPanelClass.contentGrid', 'data-active-column', 'data-git-column', 'onDoubleClick', "'git/diff'", 'FileDiffViewer', 'historyRefPillStyle', 'historyRefListStyle', 'REMOTE_REF_PALETTE', "position: 'relative', userSelect: 'none'", 'buildHistoryGraph', 'GitGraphTrack', 'GitGraphRails', 'describeCommitOrigin', 'describeCommitNode', 'dashProps', 'historyListStyle', 'segmentStroke(row.incomingOrigin', 'laneColor(row.color)', 'laneStroke', 'laneDashed', 'git.graphLegend', 'graphRailStyle', 'scopeSelectStyle', 'git.currentBranch', 'git.allBranches', 'scope: historyScope']) {
    assert.match(source, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  }
  assert.doesNotMatch(source, /snapshot\.repoRoot/u)
  assert.match(source, /historyRowMainStyle: CSSProperties = \{[^}]*minHeight: 28/u)
  assert.doesNotMatch(source, /historyRowStyle: CSSProperties = \{[^}]*padding/u)
  assert.ok(source.includes('if (activeScope !== cacheScope)'))
  assert.ok(source.includes('const page = historyExpanded.current ? null : nextHistory'))
  assert.doesNotMatch(source, /hoveredPath|setHoveredPath/u)
  assert.doesNotMatch(source, /sidebar\.panellist/u)
  assert.doesNotMatch(source, /name: 'main'/u)
  assert.match(source, /String\(props\.sessionId\)/u)
  assert.doesNotMatch(source, /info\.tab\.sessionId/u)
  for (const marker of ['git/status', 'git/init', 'git/diff', 'git/stage', 'git/unstage', 'git/discard', 'git/commit', 'git/commit-diff', 'git/history', 'git/branches', 'git/worktrees', 'git/session-worktree', 'git/switch', 'git/fetch', 'git/pull', 'git/push', 'git/undo']) {
    assert.match(hostRpc, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
  }
})

test('Git Client 遇到热重载残留的 Sidebar 注册时保持幂等', () => {
  const ctx = {
    sidebarRight: {},
    sidebarRightTabs: {
      register: () => { throw new Error('sidebarRight: tab type id "codingns4dsh/git" is already registered') },
    },
    slots: {},
  } as unknown as Parameters<typeof registerGitManagementUi>[0]
  assert.doesNotThrow(() => registerGitManagementUi(ctx, { rpc: {} as never }))
})

test('Git Client 按当前会话归属解析 Workspace', async () => {
  const follow = (value: unknown): AsyncIterable<unknown> => (async function* () { yield value })()
  const bySessionId = await resolveGitWorkspaceId({
    workspace: { follow: async () => follow({ value: { items: [{ workspaceId: 'workspace-a', path: '/work/a', sessionIds: ['session-a'] }] } }) },
  }, 'session-a')
  assert.equal(bySessionId, 'workspace-a')

  const byRemoteResult = await resolveGitWorkspaceId({
    workspace: { follow: async () => follow({ ok: true, value: { items: [{ workspaceId: 'workspace-b', path: '/work/b', sessionIds: ['session-b'] }] } }) },
  }, 'session-b')
  assert.equal(byRemoteResult, 'workspace-b')

  const byCwd = await resolveGitWorkspaceId({
    workspace: { follow: async () => follow({ value: { items: [
      { workspaceId: 'workspace-parent', path: '/work', sessionIds: [] },
      { workspaceId: 'workspace-child', path: 'C:\\work\\repo', sessionIds: [] },
      { workspaceId: 'workspace-similar', path: '/work/repository', sessionIds: [] },
    ] } }) },
    session: { list: async () => ({ items: [{ sessionId: 'session-c', cwd: 'C:\\work\\repo\\src' }] }) },
  }, 'session-c')
  assert.equal(byCwd, 'workspace-child')

  const bySingleWorkspaceFallback = await resolveGitWorkspaceId({
    workspace: { follow: async () => follow({ value: { items: [{ workspaceId: 'workspace-only', path: '/work/only', sessionIds: [] }] } }) },
    session: { list: async () => ({ items: [] }) },
  }, 'session-missing')
  assert.equal(bySingleWorkspaceFallback, 'workspace-only')
})

test('Git 工作区恢复复用原生会话快照，已知与未知会话都不再读取完整列表', async () => {
  let listCalls = 0
  const remote = { session: { list: async () => { listCalls += 1; return { items: [] } } } }
  const services = {
    workspaces: { list: { subscribe: () => () => undefined, getSnapshot: () => ({ items: [
      { workspaceId: 'workspace-a', path: '/repo/a', sessionIds: [] },
      { workspaceId: 'workspace-b', path: '/repo/b', sessionIds: [] },
    ] }) } },
    sessions: { list: { getSnapshot: () => ({ byId: {
      'session-a': { id: 'session-a', cwd: '/repo/a/src' },
      'session-b': { id: 'session-b', workspaceId: 'workspace-b' },
    } }) } },
  }
  const context = { get: (name: string) => services[name as keyof typeof services] } as never
  assert.equal(await resolveGitWorkspaceId(remote, 'session-a', context), 'workspace-a')
  assert.equal(await resolveGitWorkspaceId(remote, 'session-b', context), 'workspace-b')
  assert.equal(await resolveGitWorkspaceId(remote, 'missing', context), undefined)
  assert.equal(await resolveGitWorkspaceId(remote, 'missing', context), undefined)
  assert.equal(listCalls, 0)
})

test('旧宿主的多个会话解析并发共享一次 session/list 基线', async () => {
  let listCalls = 0
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const remote = {
    workspace: { follow: () => (async function* () { yield { items: [
      { workspaceId: 'workspace-a', path: '/repo/a', sessionIds: [] },
      { workspaceId: 'workspace-b', path: '/repo/b', sessionIds: [] },
    ] } })() },
    session: { list: async () => {
      listCalls += 1
      await pending
      return { items: [{ sessionId: 'session-a', cwd: '/repo/a' }, { sessionId: 'session-b', cwd: '/repo/b' }] }
    } },
  }
  const first = resolveGitWorkspaceId(remote, 'session-a')
  const second = resolveGitWorkspaceId(remote, 'session-b')
  release()
  assert.deepEqual(await Promise.all([first, second]), ['workspace-a', 'workspace-b'])
  assert.equal(await resolveGitWorkspaceId(remote, 'missing'), undefined)
  assert.equal(listCalls, 1)
})

async function createRepositoryWithWorktree(): Promise<{ root: string; linked: string; outside: string }> {
  const parent = await mkdtemp(`${tmpdir()}/codingns-git-worktree-`)
  const root = `${parent}/repo`
  const outside = `${parent}/outside`
  await mkdir(root, { recursive: true })
  await mkdir(outside, { recursive: true })
  await git(root, ['init', '-b', 'main'])
  await git(root, ['config', 'user.email', 'test@example.com'])
  await git(root, ['config', 'user.name', 'Test'])
  await writeFile(`${root}/README.md`, '# main\n', 'utf8')
  await git(root, ['add', '.'])
  await git(root, ['commit', '-m', 'init'])
  const linked = `${root}/.agents/worktrees/feature`
  await git(root, ['worktree', 'add', '-b', 'feature', linked])
  return { root, linked, outside }
}

test('Git Host 列出同一仓库的主检出和 linked worktree', async () => {
  const { root, linked } = await createRepositoryWithWorktree()
  try {
    const { table } = startGitFeature(new Map([['workspace-1', root]]))
    const result = await rpc(table, 'git/worktrees', { workspaceId: 'workspace-1' }) as { worktrees: readonly { path: string; branch: string | null; main: boolean }[] }
    assert.deepEqual(result.worktrees.map((item) => [item.branch, item.main]), [['main', true], ['feature', false]])
    assert.equal(result.worktrees[1]?.path, await realpath(linked))
  } finally {
    await rm(root.replace(/\/repo$/u, ''), { recursive: true, force: true })
  }
})

test('Git Host 非仓库目录返回空的 worktree 列表', async () => {
  const directory = await mkdtemp(`${tmpdir()}/codingns-git-worktree-none-`)
  try {
    const { table } = startGitFeature(new Map([['workspace-1', directory]]))
    assert.deepEqual(await rpc(table, 'git/worktrees', { workspaceId: 'workspace-1' }), { worktrees: [] })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('Git Host 按 worktreePath 在对应检出里执行，且不影响主检出', async () => {
  const { root, linked } = await createRepositoryWithWorktree()
  try {
    const { table } = startGitFeature(new Map([['workspace-1', root]]))
    await writeFile(`${linked}/feature.txt`, 'only in feature\n', 'utf8')
    const mainStatus = await rpc(table, 'git/status', { workspaceId: 'workspace-1' }) as { snapshot: { branch: string }; changes: readonly { path: string }[] }
    const linkedStatus = await rpc(table, 'git/status', { workspaceId: 'workspace-1', worktreePath: linked }) as { snapshot: { branch: string }; changes: readonly { path: string }[] }
    assert.equal(mainStatus.snapshot.branch, 'main')
    // 嵌套在主检出之内的 linked worktree 有自己的状态，不能让主检出显示成脏。
    assert.deepEqual(mainStatus.changes, [])
    assert.equal((mainStatus as unknown as { snapshot: { isDirty: boolean } }).snapshot.isDirty, false)
    assert.equal(linkedStatus.snapshot.branch, 'feature')
    assert.deepEqual(linkedStatus.changes.map((item) => item.path), ['feature.txt'])

    await rpc(table, 'git/stage', { workspaceId: 'workspace-1', worktreePath: linked, targets: ['feature.txt'] })
    await rpc(table, 'git/commit', { workspaceId: 'workspace-1', worktreePath: linked, subject: 'add feature file' })
    assert.equal(await gitOutput(linked, ['log', '-1', '--format=%s']), 'add feature file')
    assert.equal(await gitOutput(root, ['log', '-1', '--format=%s']), 'init')
  } finally {
    await rm(root.replace(/\/repo$/u, ''), { recursive: true, force: true })
  }
})

test('Git Host 拒绝不属于当前仓库的 worktreePath', async () => {
  const { root, outside } = await createRepositoryWithWorktree()
  try {
    const { table } = startGitFeature(new Map([['workspace-1', root]]))
    await git(outside, ['init', '-b', 'main'])
    for (const worktreePath of [outside, `${root}/.agents`, '/', `${root}/missing`]) {
      await assert.rejects(() => rpc(table, 'git/status', { workspaceId: 'workspace-1', worktreePath }), /GIT_WORKTREE_UNAVAILABLE/u)
    }
  } finally {
    await rm(root.replace(/\/repo$/u, ''), { recursive: true, force: true })
  }
})

function sessionWriting(...paths: string[]) {
  return {
    get: () => ({ snapshotEvents: () => paths.flatMap((path, index) => [
      { type: 'tool/call', data: { callId: `write-${index}`, name: 'write', arguments: JSON.stringify({ file_path: path, content: 'x' }) } },
      { type: 'tool/result', data: { message: { role: 'tool', toolCallId: `write-${index}`, content: [] } } },
    ]) }),
  }
}

function startGitFeatureWithSession(roots: Map<string, string>, nativeSessions: unknown): { table: CodingNsRpcTable } {
  const table = new CodingNsRpcTable()
  const resources: ResourceScope = { disposers: [], add(disposer) { this.disposers.push(disposer) } }
  const feature = createGitManagementFeature()
  feature.start({
    descriptor: feature.descriptor,
    resources,
    services: { rpc: table, resolveWorkspaceRoot: (workspaceId: string) => roots.get(workspaceId) ?? null, nativeSessions } as never,
  })
  return { table }
}

test('Git Host 根据会话最近写入的文件推断它所在的 worktree，包括仓库目录之外的', async () => {
  const { root, linked } = await createRepositoryWithWorktree()
  const outsideParent = await mkdtemp(`${tmpdir()}/codingns-git-outside-wt-`)
  const external = `${outsideParent}/external`
  try {
    await git(root, ['worktree', 'add', '-b', 'external', external])
    const roots = new Map([['workspace-1', root]])
    const ask = (...paths: string[]) => rpc(startGitFeatureWithSession(roots, sessionWriting(...paths)).table, 'git/session-worktree', { workspaceId: 'workspace-1', sessionId: 's' })
    assert.deepEqual(await ask(`${external}/novel.md`), { path: await realpath(external) })
    assert.deepEqual(await ask(`${linked}/a.txt`), { path: await realpath(linked) })
    // 最近一次写入优先。
    assert.deepEqual(await ask(`${external}/old.md`, `${root}/README.md`), { path: await realpath(root) })
    assert.deepEqual(await ask(`${root}/README.md`, `${external}/new.md`), { path: await realpath(external) })
    // 文件还没落盘（目录存在、文件不存在）也能按所在目录判断。
    assert.deepEqual(await ask(`${external}/not-created-yet/deep/file.md`), { path: await realpath(external) })
  } finally {
    await rm(root.replace(/\/repo$/u, ''), { recursive: true, force: true })
    await rm(outsideParent, { recursive: true, force: true })
  }
})

test('Git Host 没有依据时不推断：无写入、写入在仓库之外、只有主检出', async () => {
  const { root, outside } = await createRepositoryWithWorktree()
  try {
    const roots = new Map([['workspace-1', root]])
    const ask = (nativeSessions: unknown) => rpc(startGitFeatureWithSession(roots, nativeSessions).table, 'git/session-worktree', { workspaceId: 'workspace-1', sessionId: 's' })
    assert.deepEqual(await ask(sessionWriting()), { path: null })
    assert.deepEqual(await ask(sessionWriting(`${outside}/elsewhere.md`)), { path: null })
    assert.deepEqual(await ask(undefined), { path: null })
    // 相对路径需要会话当时的目录才能还原，不猜。
    assert.deepEqual(await ask(sessionWriting('relative/file.md')), { path: null })

    const lone = await mkdtemp(`${tmpdir()}/codingns-git-lone-`)
    try {
      await git(lone, ['init', '-b', 'main'])
      const table = startGitFeatureWithSession(new Map([['workspace-1', lone]]), sessionWriting(`${lone}/a.md`)).table
      assert.deepEqual(await rpc(table, 'git/session-worktree', { workspaceId: 'workspace-1', sessionId: 's' }), { path: null })
    } finally {
      await rm(lone, { recursive: true, force: true })
    }
  } finally {
    await rm(root.replace(/\/repo$/u, ''), { recursive: true, force: true })
  }
})
