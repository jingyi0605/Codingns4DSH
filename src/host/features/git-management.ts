import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { FeatureModule } from '../../shared/contracts/feature.js'
import type {
  GitBranchItem,
  GitBranchSnapshot,
  GitChangeItem,
  GitCommitChangedFile,
  GitCommitDiff,
  GitCommitResult,
  GitDiff,
  GitHistoryItem,
  GitHistoryOrigin,
  GitHistoryPage,
  GitHistoryRef,
  GitHistoryScope,
  GitSessionWorktree,
  GitStatus,
  GitWorktreeItem,
  GitWorktreeSnapshot,
} from '../../shared/contracts/git.js'
import { CodingNsRpcError } from '../rpc-table.js'
import type { CodingNsHostServices } from './types.js'
import { readSessionWrittenPaths } from '../session-changes.js'
import { createNativeLlmTextAdapter, type NativeLlmTextAdapter } from '../../dsh-capabilities/host/llm-text-adapter.js'
import { MAX_GIT_COMMIT_MESSAGE_CHARS, normalizeGitManagementSettings } from '../../shared/contracts/git.js'
import { generateGitCommitMessage } from './git-commit-message.js'

const execFile = promisify(execFileCallback)
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const MAX_DIFF_BYTES = 60_000
/** Inherited GIT_* keys that relocate the repository away from `cwd`. */
const GIT_REPOSITORY_REDIRECT_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
] as const

/**
 * Isolate plugin Git from DSH workspace-changes snapshot env and from any
 * inherited `GIT_DIR`. PeerHost Git runs in the target Host process, which may
 * have live sessions using private object directories.
 */
export function createGitCommandEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  for (const key of GIT_REPOSITORY_REDIRECT_KEYS) delete env[key]
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  return env
}

/** Host 侧 Git 工作区服务；优先 Registry 根目录，终端缓存只作回退。 */
export function createGitManagementFeature(options: { readonly llm?: NativeLlmTextAdapter } = {}): FeatureModule<CodingNsHostServices> {
  return {
    descriptor: {
      name: 'gitManagement',
      version: '0.1.0',
      enabledByDefault: true,
      dependencies: [],
      runtime: 'host',
      nativeReplacement: {
        dshFeature: '@deepseek-ai/dsh-experimental-tool-worktree change requests',
        since: '0.2.2-alpha.2',
        coverage: 'partial',
        note: 'Native worktrees and change requests cover isolated worktree operations; the plugin still owns Git status, history, commit, and push workflows.',
      },
      requires: [{ capability: 'llm.text', required: false, fallback: 'degrade' }],
    },
    start(context) {
      const lifetime = new AbortController()
      context.resources.add(() => lifetime.abort())
      const llm = options.llm ?? (context.services.dshVersion === undefined ? undefined : createNativeLlmTextAdapter(context.services.dshContext, context.services.dshVersion))
      context.resources.add(context.services.rpc.register('git', async (action, payload, rpcContext) => {
        if (action === 'models') return llm?.catalog() ?? { models: [], default: null, errors: ['The native model service is unavailable.'] }
        const input = record(payload)
        const workspaceId = requiredString(input.workspaceId, 'workspaceId')
        const workspaceRoot = context.services.resolveManagedWorkspaceRoot?.(workspaceId)
          ?? context.services.resolveWorkspaceRoot?.(workspaceId)
        if (workspaceRoot === null || workspaceRoot === undefined) throw new CodingNsRpcError('GIT_WORKSPACE_UNAVAILABLE', '当前 Workspace 没有可用的本地目录')
        if (action === 'worktrees') return readWorktrees(workspaceRoot)
        if (action === 'session-worktree') return readSessionWorktree(context.services, workspaceRoot, requiredString(input.sessionId, 'sessionId'))
        // 会话可能在同一仓库的另一个 worktree 里工作；只接受 `git worktree list` 列出的目录。
        const root = typeof input.worktreePath === 'string' && input.worktreePath.trim() !== ''
          ? await resolveWorktreeRoot(workspaceRoot, input.worktreePath.trim())
          : workspaceRoot
        switch (action) {
          case 'generate-message': {
            const settings = normalizeGitManagementSettings(context.services.settings?.get()?.gitManagement)
            if (!settings.commitMessageEnabled) throw new CodingNsRpcError('GIT_GENERATION_DISABLED', 'Commit message generation is disabled in Git repository management settings.')
            if (llm === undefined) throw new CodingNsRpcError('GIT_MODEL_UNAVAILABLE', 'The native model service is unavailable.')
            const requestSignal = (rpcContext as { signal?: AbortSignal } | undefined)?.signal
            const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(90_000), ...(requestSignal === undefined ? [] : [requestSignal])])
            signal.throwIfAborted()
            const diff = (await runGit(root, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', '--patch', '--'])).stdout
            if (diff.trim() === '') throw new CodingNsRpcError('GIT_NOTHING_STAGED', 'Stage changes before generating a commit message.')
            const content = diff.slice(0, MAX_DIFF_BYTES)
            return generateGitCommitMessage(llm, settings, content + (content.length < diff.length ? '\n[Diff truncated]' : ''), signal)
          }
          case 'status': return readStatus(workspaceId, root)
          case 'init': return runGit(root, ['init']).then(() => readStatus(workspaceId, root))
          case 'diff': return readDiff(workspaceId, root, requiredString(input.path, 'path'), input.staged === true)
          case 'stage': return mutateTargets(workspaceId, root, input.targets, 'add')
          case 'unstage': return mutateTargets(workspaceId, root, input.targets, 'reset')
          case 'discard': return discardTargets(workspaceId, root, input.targets)
          case 'commit': return commit(workspaceId, root, requiredString(input.subject, 'subject'))
          case 'commit-diff': return readCommitDiff(root, requiredString(input.commitHash, 'commitHash'))
          case 'history': return readHistory(workspaceId, root, input.limit, input.offset, input.scope)
          case 'branches': return readBranches(root)
          case 'switch': return switchBranch(root, requiredString(input.branchName, 'branchName'), input.create === true)
          case 'fetch': return syncRemote(workspaceId, root, ['fetch', '--all', '--prune'])
          // 自动暂存已跟踪的本地改动，快进完成后再恢复，避免本地未提交文件阻塞拉取。
          // `--ff-only` 仍然保留：远程与本地已经分叉时必须明确处理，不能偷偷创建合并提交。
          case 'pull': return syncRemote(workspaceId, root, ['pull', '--ff-only', '--autostash'])
          case 'push': return syncRemote(workspaceId, root, ['push'])
          case 'undo': return undoLastCommit(workspaceId, root)
          default: throw new CodingNsRpcError('CODINGNS_RPC_NOT_FOUND', `未知 Git RPC: git/${action}`)
        }
      }))
    },
  }
}

async function readStatus(workspaceId: string, root: string): Promise<GitStatus> {
  let result: { stdout: string; stderr: string }
  try {
    // 必须按文件返回未跟踪项；Git 默认会把整个未跟踪目录折叠成一个目录项。
    // 嵌套在本检出之内的其他 linked worktree（DSH 默认建在 .agents/worktrees 下）会显示成一个
    // 未跟踪目录并让 isDirty 恒为真；它们有自己的状态，这里用 pathspec 排除。
    const nested = await nestedWorktreePathspecs(root)
    result = await runGit(root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', ...(nested.length === 0 ? [] : ['--', '.', ...nested])])
  } catch (error) {
    if (!isNotGitRepositoryError(error)) throw error
    return {
      snapshot: { workspaceId, repoRoot: root, enabled: false, branch: 'HEAD', ahead: 0, behind: 0, hasRemote: false, isDirty: false, lastFetchedAt: null },
      changes: [],
    }
  }
  const tokens = result.stdout.split('\0')
  const changes: GitChangeItem[] = []
  let branch = 'HEAD'
  let ahead = 0
  let behind = 0
  let hasRemote = false
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token) continue
    if (token.startsWith('## ')) {
      const tracking = parseBranchLine(token.slice(3))
      branch = tracking.branch
      ahead = tracking.ahead
      behind = tracking.behind
      hasRemote = tracking.hasRemote
      continue
    }
    if (token.length < 3) continue
    const stagedStatus = token[0] === ' ' || token[0] === '?' || token[0] === '!' ? null : token[0] ?? null
    const worktreeStatus = token[1] === ' ' || token[1] === '?' || token[1] === '!' ? null : token[1] ?? null
    const status = `${token[0] ?? ' '}${token[1] ?? ' '}`.trim() || '?'
    const path = normalizeGitPath(token.slice(3))
    let oldPath: string | null = null
    if ((token[0] === 'R' || token[0] === 'C' || token[1] === 'R' || token[1] === 'C') && tokens[index + 1]) {
      oldPath = normalizeGitPath(tokens[index + 1] ?? '')
      index += 1
    }
    changes.push({ path, status, staged: stagedStatus !== null, oldPath, binary: false, stagedStatus, worktreeStatus })
  }
  return {
    snapshot: { workspaceId, repoRoot: root, enabled: true, branch, ahead, behind, hasRemote, isDirty: changes.length > 0, lastFetchedAt: null },
    changes,
  }
}

function parseBranchLine(value: string): { branch: string; ahead: number; behind: number; hasRemote: boolean } {
  const [rawBranch, rawTracking] = value.split('...')
  const branch = (rawBranch ?? 'HEAD').replace(/^No commits yet on /u, '').trim() || 'HEAD'
  const tracking = rawTracking ?? ''
  const ahead = Number(/\[ahead (\d+)/u.exec(tracking)?.[1] ?? 0)
  const behind = Number(/\[behind (\d+)/u.exec(tracking)?.[1] ?? 0)
  return { branch, ahead, behind, hasRemote: rawTracking !== undefined }
}

async function readDiff(workspaceId: string, root: string, target: string, staged: boolean): Promise<GitDiff> {
  const path = safeTarget(root, target)
  try {
    const result = await runGit(root, [...(staged ? ['diff', '--cached'] : ['diff']), '--binary', '--', path])
    if (!staged && result.stdout === '' && await isUntracked(root, path)) {
      try {
        await runGit(root, ['diff', '--no-index', '--binary', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', path])
      } catch (error) {
        if (error instanceof GitCommandError && error.stdout !== '') {
          const content = error.stdout.slice(0, MAX_DIFF_BYTES)
          return { workspaceId, path: normalizeGitPath(target), staged, binary: /Binary files /u.test(error.stdout), truncated: error.stdout.length > content.length, content }
        }
      }
    }
    const content = result.stdout.slice(0, MAX_DIFF_BYTES)
    return { workspaceId, path: normalizeGitPath(target), staged, binary: /Binary files /u.test(result.stdout), truncated: result.stdout.length > content.length, content }
  } catch (error) {
    if (error instanceof GitCommandError && error.stderr.includes('unknown revision')) throw error
    return { workspaceId, path: normalizeGitPath(target), staged, binary: false, truncated: false, content: '' }
  }
}

async function isUntracked(root: string, path: string): Promise<boolean> {
  try {
    await runGit(root, ['ls-files', '--error-unmatch', '--', path])
    return false
  } catch {
    return true
  }
}

async function mutateTargets(workspaceId: string, root: string, rawTargets: unknown, action: 'add' | 'reset'): Promise<GitStatus> {
  const targets = safeTargets(root, rawTargets)
  if (targets.length > 0) await runGit(root, action === 'add' ? ['add', '--', ...targets] : ['reset', '--', ...targets])
  return readStatus(workspaceId, root)
}

async function discardTargets(workspaceId: string, root: string, rawTargets: unknown): Promise<GitStatus> {
  const targets = safeTargets(root, rawTargets)
  if (targets.length > 0) {
    await runGit(root, ['restore', '--worktree', '--staged', '--', ...targets]).catch(() => undefined)
    await runGit(root, ['clean', '-f', '--', ...targets]).catch(() => undefined)
  }
  return readStatus(workspaceId, root)
}

async function commit(workspaceId: string, root: string, subject: string): Promise<GitCommitResult & { readonly status: GitStatus }> {
  if (subject.length > MAX_GIT_COMMIT_MESSAGE_CHARS) throw new TypeError(`Commit message cannot exceed ${MAX_GIT_COMMIT_MESSAGE_CHARS} characters`)
  const result = await runGit(root, ['commit', '-m', subject])
  const hash = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim()
  return { commitHash: hash, summary: result.stdout.trim() || `已提交 ${hash.slice(0, 8)}`, status: await readStatus(workspaceId, root) }
}

async function readCommitDiff(root: string, rawCommitHash: string): Promise<GitCommitDiff> {
  const commitHash = rawCommitHash.trim()
  if (!/^[0-9a-f]{7,40}$/iu.test(commitHash)) throw new TypeError('commitHash 无效')
  const [result, filesResult] = await Promise.all([
    runGit(root, ['-c', 'core.quotePath=false', 'show', '--format=', '--binary', '--no-ext-diff', '-M', commitHash, '--']),
    runGit(root, ['-c', 'core.quotePath=false', 'show', '--format=', '--name-status', '-M', commitHash, '--']),
  ])
  const content = result.stdout.slice(0, MAX_DIFF_BYTES)
  return { commitHash, files: parseCommitChangedFiles(filesResult.stdout, result.stdout), content, truncated: result.stdout.length > content.length }
}

function parseCommitChangedFiles(value: string, diffContent: string): readonly GitCommitChangedFile[] {
  const binaryPaths = new Set<string>()
  for (const line of diffContent.split(/\r?\n/u)) {
    const match = /^Binary files .* and .* differ$/u.exec(line)
    if (match !== null) {
      const paths = line.match(/(?:a|b)\/([^\s]+?)(?: differ)?$/u)
      if (paths?.[1] !== undefined) binaryPaths.add(paths[1])
    }
  }
  return value.split(/\r?\n/u).flatMap((line) => {
    const fields = line.split('\t')
    const statusToken = fields[0]?.trim() ?? ''
    if (statusToken === '' || fields.length < 2) return []
    const status = statusToken[0] ?? '?'
    const renamed = status === 'R' || status === 'C'
    const oldPath = renamed ? fields[1] ?? null : null
    const path = (renamed ? fields[2] : fields[1])?.trim() ?? ''
    if (path === '') return []
    return [{ path, oldPath, status, binary: binaryPaths.has(path) }]
  })
}

async function syncRemote(workspaceId: string, root: string, args: readonly string[]): Promise<GitStatus> {
  await runGit(root, args)
  return readStatus(workspaceId, root)
}

async function undoLastCommit(workspaceId: string, root: string): Promise<GitStatus> {
  await runGit(root, ['rev-parse', '--verify', 'HEAD'])
  await runGit(root, ['reset', '--soft', 'HEAD~1'])
  return readStatus(workspaceId, root)
}

async function readHistory(_workspaceId: string, root: string, rawLimit: unknown, rawOffset: unknown, rawScope: unknown): Promise<GitHistoryPage> {
  const limit = Math.max(1, Math.min(100, Number.isSafeInteger(rawLimit) ? Number(rawLimit) : 50))
  const offset = Math.max(0, Math.min(1_000_000, Number.isSafeInteger(rawOffset) ? Number(rawOffset) : 0))
  const scope: GitHistoryScope = rawScope === 'all' ? 'all' : 'head'
  // HEAD 之外的提交只有在 all 范围才可见；--date-order 保证父提交永远排在其子提交之后。
  // 空仓库没有 HEAD 时必须省略该 revision，否则 git log 会以 ambiguous argument 失败。
  const headHash = await readHeadHash(root)
  const hasHead = headHash !== null
  if (scope === 'head' && !hasHead) return { items: [], cursor: String(offset), nextCursor: null, totalCount: 0 }
  const revisions = scope === 'all' ? [...(hasHead ? ['HEAD'] : []), '--branches', '--remotes'] : ['HEAD']
  let result: { stdout: string; stderr: string }
  try {
    result = await runGit(root, ['log', ...revisions, `--skip=${String(offset)}`, `--max-count=${String(limit)}`, '--date-order', '--decorate=short', `--format=${HISTORY_FORMAT}`])
  } catch (error) {
    if (isEmptyRepositoryError(error)) return { items: [], cursor: String(offset), nextCursor: null, totalCount: 0 }
    throw error
  }
  const refRecords = await readRefRecords(root)
  const refByShortName = new Map(refRecords.map((record) => [record.shortName, record] as const))
  const refsKey = historyRefsCacheKey(root, headHash, refRecords)
  const originByHash = await readOriginIndex(root, refRecords, hasHead, refsKey)
  const items: GitHistoryItem[] = []
  for (const record of result.stdout.split('\x1e')) {
    const fields = record.trim().split('\x1f')
    if (fields.length < 6 || !fields[0]) continue
    const commitHash = fields[0]!
    const origin = originByHash?.get(commitHash)
    items.push({
      commitHash,
      authorName: fields[2] ?? '',
      authoredAt: fields[3] ?? '',
      subject: fields[4] ?? '',
      body: fields[5] ?? '',
      refs: parseHistoryRefs(fields[6] ?? '', refByShortName),
      parents: parseParentHashes(fields[1] ?? ''),
      ...(origin === undefined ? {} : { origin }),
    })
  }
  let total = 0
  try {
    total = await readHistoryTotalCount(root, revisions, `${refsKey}\0${scope}`)
  } catch (error) {
    if (!isEmptyRepositoryError(error)) throw error
  }
  return { items, cursor: String(offset), nextCursor: offset + items.length < total ? String(offset + items.length) : null, totalCount: total }
}

/** 提交字段分隔：哈希、父哈希、作者、时间、标题、正文、装饰；记录之间用 0x1e 分隔。 */
const HISTORY_FORMAT = '%H%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%b%x1f%D%x1e'
const MAX_HISTORY_CACHE_ENTRIES = 16
const originIndexCache = new Map<string, Map<string, GitHistoryOrigin> | null>()
const historyTotalCountCache = new Map<string, number>()

function historyRefsCacheKey(root: string, headHash: string | null, records: readonly GitRefRecord[]): string {
  return `${root}\0${headHash ?? ''}\0${records.map((record) => `${record.fullName}=${record.commitHash}`).join('\n')}`
}

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_HISTORY_CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
}

async function readHistoryTotalCount(root: string, revisions: readonly string[], cacheKey: string): Promise<number> {
  const cached = historyTotalCountCache.get(cacheKey)
  if (cached !== undefined) return cached
  const total = Number((await runGit(root, ['rev-list', '--count', ...revisions])).stdout.trim() || 0)
  setBoundedCache(historyTotalCountCache, cacheKey, total)
  return total
}

function parseParentHashes(value: string): readonly string[] {
  return value.split(' ').map((hash) => hash.trim()).filter((hash) => hash !== '')
}

/** HEAD 在空仓库或非仓库目录下不可解析；历史与归属统计都要先区分这两种情况。 */
async function readHeadHash(root: string): Promise<string | null> {
  try {
    const hash = (await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim()
    return hash === '' ? null : hash
  } catch {
    return null
  }
}

/**
 * 统计每个提交的归属。三个 rev-list 集合都是一次图遍历，命中内存缓冲上限时返回 null，
 * 由 Client 退化为“只按分支标签显示”，不会给出错误结论。按 (root, HEAD, refs) 精确缓存，
 * 分支或 HEAD 未变化时不重复拉起三路 git rev-list。
 */
async function readOriginIndex(
  root: string,
  records: readonly GitRefRecord[],
  hasHead: boolean,
  cacheKey: string,
): Promise<Map<string, GitHistoryOrigin> | null> {
  if (originIndexCache.has(cacheKey)) return originIndexCache.get(cacheKey)!
  const hasLocal = records.some((record) => record.kind === 'local')
  const hasRemote = records.some((record) => record.kind === 'remote')
  const [head, local, remote] = await Promise.all([
    hasHead ? revListHashes(root, ['HEAD']) : Promise.resolve(new Set<string>()),
    hasLocal ? revListHashes(root, ['--branches']) : Promise.resolve(new Set<string>()),
    hasRemote ? revListHashes(root, ['--remotes']) : Promise.resolve(new Set<string>()),
  ])
  if (head === null || local === null || remote === null) return null
  const index = new Map<string, GitHistoryOrigin>()
  for (const hash of new Set([...head, ...local, ...remote])) {
    if (head.has(hash)) index.set(hash, remote.has(hash) ? 'synced' : 'local')
    else if (local.has(hash)) index.set(hash, 'branch')
    else if (remote.has(hash)) index.set(hash, 'remote')
  }
  setBoundedCache(originIndexCache, cacheKey, index)
  return index
}

async function revListHashes(root: string, args: readonly string[]): Promise<Set<string> | null> {
  try {
    const result = await runGit(root, ['rev-list', ...args])
    const hashes = new Set<string>()
    for (const line of result.stdout.split(/\r?\n/u)) {
      const hash = line.trim()
      if (hash !== '') hashes.add(hash)
    }
    return hashes
  } catch {
    return null
  }
}

interface GitRefRecord {
  readonly fullName: string
  readonly shortName: string
  readonly commitHash: string
  readonly upstream: string | null
  readonly current: boolean
  readonly kind: 'local' | 'remote'
  readonly remoteName: string | null
}

/** 读取本地与远程分支的 ref 表；记录之间换行分隔，字段使用 Git 原生支持的 NUL 分隔符（for-each-ref 不展开 %xNN）。 */
async function readRefRecords(root: string): Promise<readonly GitRefRecord[]> {
  const result = await runGit(root, ['for-each-ref', '--format=%(refname)%00%(refname:short)%00%(objectname)%00%(upstream:short)%00%(HEAD)', 'refs/heads', 'refs/remotes'])
  const records: GitRefRecord[] = []
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line === '') continue
    const [fullName = '', shortName = '', commitHash = '', upstream = '', head = ''] = line.split('\0')
    if (shortName === '') continue
    const remote = fullName.startsWith('refs/remotes/')
    records.push({ fullName, shortName, commitHash, upstream: upstream.trim() || null, current: head.trim() === '*', kind: remote ? 'remote' : 'local', remoteName: remote && shortName.includes('/') ? shortName.split('/')[0] ?? null : null })
  }
  return records
}

/** 解析 git log 的 %D 装饰字段：HEAD -> 分支 记为 head，tag: x 记为 tag，其余通过 ref 表补全类型。 */
function parseHistoryRefs(decoration: string, refByShortName: ReadonlyMap<string, GitRefRecord>): readonly GitHistoryRef[] {
  const refs: GitHistoryRef[] = []
  for (const rawToken of decoration.split(',')) {
    const token = rawToken.trim()
    if (token === '') continue
    if (token === 'HEAD') {
      refs.push({ name: 'HEAD', kind: 'head', remoteName: null })
      continue
    }
    if (token.startsWith('HEAD -> ')) {
      const name = token.slice('HEAD -> '.length).trim()
      if (name !== '') refs.push({ name, kind: 'head', remoteName: null })
      continue
    }
    if (token.startsWith('tag: ')) {
      const name = token.slice('tag: '.length).trim()
      if (name !== '') refs.push({ name, kind: 'tag', remoteName: null })
      continue
    }
    const record = refByShortName.get(token)
    if (record === undefined || record.shortName.endsWith('/HEAD')) continue
    refs.push({ name: record.shortName, kind: record.kind, remoteName: record.remoteName })
  }
  return refs
}

/** 位于 root 之内的其他检出目录，转成 git 的排除 pathspec；查询失败时不排除，保持原有行为。 */
async function nestedWorktreePathspecs(root: string): Promise<string[]> {
  const [{ worktrees }, self] = await Promise.all([readWorktrees(root).catch(() => ({ worktrees: [] as GitWorktreeItem[] })), realpath(root).catch(() => root)])
  return worktrees.flatMap((item) => {
    const path = relative(self, item.path)
    return path === '' || path.startsWith('..') || isAbsolute(path) ? [] : [`:(exclude)${path.replaceAll('\\', '/')}`]
  })
}

/**
 * 外部 Agent 常把 worktree 建在仓库目录之外，会话的工作目录记录不会变化。
 * 它写入的文件才是实际所在位置：取最近一次写入的绝对路径，落在哪个检出里就是哪个。
 * 只在写入路径确实属于本仓库的某个检出时才给出答案，否则返回 null，由调用方沿用会话目录。
 */
async function readSessionWorktree(services: CodingNsHostServices, workspaceRoot: string, sessionId: string): Promise<GitSessionWorktree> {
  const written = await readSessionWrittenPaths(services, sessionId).catch(() => [] as readonly string[])
  if (written.length === 0) return { path: null }
  const { worktrees } = await readWorktrees(workspaceRoot)
  if (worktrees.length <= 1) return { path: null }
  // 最近的写入优先；已被删除的路径 realpath 会失败，退回按目录逐级向上找存在的祖先。
  for (const candidate of [...written].reverse()) {
    const resolved = await realpathOfNearestAncestor(candidate)
    if (resolved === undefined) continue
    let owner: GitWorktreeItem | undefined
    for (const item of worktrees) {
      if ((resolved === item.path || resolved.startsWith(item.path + sep)) && (owner === undefined || item.path.length > owner.path.length)) owner = item
    }
    if (owner !== undefined) return { path: owner.path }
  }
  return { path: null }
}

async function realpathOfNearestAncestor(path: string): Promise<string | undefined> {
  let current = path
  for (let depth = 0; depth < 64; depth += 1) {
    const real = await realpath(current).catch(() => undefined)
    if (real !== undefined) return current === path ? real : join(real, relative(current, path))
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

/** 列出工作区所在仓库的全部检出目录；非 Git 目录返回空列表。 */
async function readWorktrees(root: string): Promise<GitWorktreeSnapshot> {
  let output: string
  try {
    output = (await runGit(root, ['worktree', 'list', '--porcelain'])).stdout
  } catch (error) {
    if (isNotGitRepositoryError(error)) return { worktrees: [] }
    throw error
  }
  const worktrees: GitWorktreeItem[] = []
  for (const [index, block] of output.split(/\n\n+/u).entries()) {
    const lines = block.split('\n')
    const rawPath = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length)
    // 裸仓库没有工作文件；目录已被删除（prunable）的检出也无法在面板里使用。
    if (rawPath === undefined || lines.includes('bare')) continue
    const path = await realpath(rawPath).catch(() => undefined)
    if (path === undefined) continue
    const ref = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length)
    worktrees.push({ path, branch: ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null, main: index === 0 })
  }
  return { worktrees }
}

async function resolveWorktreeRoot(workspaceRoot: string, requested: string): Promise<string> {
  const target = await realpath(requested).catch(() => undefined)
  const match = target === undefined ? undefined : (await readWorktrees(workspaceRoot)).worktrees.find((item) => item.path === target)
  if (match === undefined) throw new CodingNsRpcError('GIT_WORKTREE_UNAVAILABLE', '该目录不是当前仓库的 worktree')
  return match.path
}

async function readBranches(root: string): Promise<GitBranchSnapshot> {
  const currentBranch = (await runGit(root, ['branch', '--show-current'])).stdout.trim() || 'HEAD'
  const records = await readRefRecords(root)
  const toItem = (record: GitRefRecord): GitBranchItem => ({ name: record.shortName, current: record.current, upstream: record.upstream, remote: record.kind === 'remote' })
  return { currentBranch, local: records.filter((record) => record.kind === 'local').map(toItem), remote: records.filter((record) => record.kind === 'remote').map(toItem) }
}

async function switchBranch(root: string, branchName: string, create: boolean): Promise<GitBranchSnapshot> {
  if (!/^[A-Za-z0-9._/-]+$/u.test(branchName) || branchName.startsWith('-')) throw new TypeError('branchName 无效')
  await runGit(root, create ? ['switch', '-c', branchName] : ['switch', branchName])
  return readBranches(root)
}

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFile('git', ['-c', 'safe.directory=*', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: 30_000,
      env: createGitCommandEnv(),
    }) as { stdout: string; stderr: string }
  } catch (error) {
    const detail = error as { stdout?: string; stderr?: string; code?: string | number }
    throw new GitCommandError(`git ${args.join(' ')} 执行失败`, detail.stderr ?? detail.stdout ?? String(error), detail.code, detail.stdout ?? '')
  }
}

class GitCommandError extends Error {
  constructor(message: string, readonly stderr: string, readonly commandCode?: string | number, readonly stdout = '') { super(message) }
}

function safeTargets(root: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new TypeError('targets 必须是字符串数组')
  return value.map((item) => safeTarget(root, item)).filter((item, index, list) => list.indexOf(item) === index)
}

function safeTarget(root: string, value: string): string {
  const target = normalizeGitPath(value)
  if (!target || target.includes('\0') || isAbsolute(target) || target === '.' || target.split('/').includes('..')) throw new TypeError('Git 路径无效')
  const absolute = resolve(root, target)
  const escaped = relative(root, absolute)
  if (escaped.startsWith('..') || isAbsolute(escaped)) throw new TypeError('Git 路径超出 Workspace')
  return target
}

function normalizeGitPath(value: string): string { return value.replaceAll('\\', '/').replace(/^\.\//u, '').trim() }

function isNotGitRepositoryError(error: unknown): boolean {
  if (!(error instanceof GitCommandError)) return false
  return error.commandCode === 128 && /not a git repository|not a git repository/u.test(error.stderr)
}

function isEmptyRepositoryError(error: unknown): boolean {
  if (!(error instanceof GitCommandError)) return false
  return error.commandCode === 128 && /does not have any commits yet|your current branch/u.test(error.stderr)
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Git RPC 参数必须是对象')
  return value as Record<string, unknown>
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} 必须是非空字符串`)
  return value.trim()
}
