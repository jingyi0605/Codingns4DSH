import { execFile, spawn } from 'node:child_process'
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  CROSS_HOST_ERROR_CODES,
  PEER_WORKSPACE_TOOL_NAMES,
  isPeerWorkspaceToolName,
  type CrossHostWorkspacePlatform,
  type PeerWorkspaceToolName,
  type PeerWorkspaceToolResult,
} from '../../../shared/contracts/cross-host-agent.js'

const MAX_READ_FILE_BYTES = 4 * 1024 * 1024
const MAX_READ_OUTPUT_BYTES = 256 * 1024
const MAX_READ_OUTPUT_LINES = 2_000
const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_EXEC_OUTPUT_BYTES = 256 * 1024
const DEFAULT_EXEC_TIMEOUT_MS = 60_000
const MAX_EXEC_TIMEOUT_MS = 300_000
const MIN_EXEC_TIMEOUT_MS = 1_000
const SEARCH_TIMEOUT_MS = 15_000
const MAX_SEARCH_FILE_BYTES = 1 * 1024 * 1024
const DEFAULT_SKIP_DIRS = new Set(['.git', 'node_modules'])

export interface PeerWorkspaceToolExecutorOptions {
  /** Authoritative workspace root lookup by workspaceId on this Host. */
  readonly resolveWorkspaceRoot: (workspaceId: string) => string | null | undefined
  /** Optional display label of this Host for `peer_workspace_info`. */
  readonly hostLabel?: string
  /** Optional platform override for tests. */
  readonly platform?: NodeJS.Platform
}

export interface PeerWorkspaceToolCallInput {
  readonly workspaceId: string
  readonly toolName: string
  readonly args: Record<string, unknown>
  readonly signal?: AbortSignal
}

/**
 * Workspace-Host-side controlled executor for all `peer_workspace_*` tools.
 *
 * Enforces strict workspace root containment (including realpath symlink checks),
 * bounded payload sizes, atomic writes/edits, and cancellable subprocess execution.
 */
export class PeerWorkspaceToolExecutor {
  private readonly platform: NodeJS.Platform

  constructor(private readonly options: PeerWorkspaceToolExecutorOptions) {
    this.platform = options.platform ?? process.platform
  }

  async execute(input: PeerWorkspaceToolCallInput): Promise<PeerWorkspaceToolResult> {
    if (!isPeerWorkspaceToolName(input.toolName)) {
      return {
        ok: false,
        errorCode: 'CODINGNS_RPC_INVALID',
        message: `Unsupported peer workspace tool: ${input.toolName}`,
      }
    }
    const rawRoot = this.options.resolveWorkspaceRoot(input.workspaceId)
    if (typeof rawRoot !== 'string' || rawRoot.trim() === '') {
      return {
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.WORKSPACE_NOT_FOUND,
        message: `Workspace not found on target host: ${input.workspaceId}`,
      }
    }
    let realRoot: string
    try {
      realRoot = await realpath(rawRoot)
    } catch {
      return {
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.WORKSPACE_NOT_FOUND,
        message: `Workspace directory is unavailable: ${input.workspaceId}`,
      }
    }

    if (input.signal?.aborted === true) {
      return {
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED,
        message: 'Tool call aborted before execution.',
      }
    }

    try {
      return await this.dispatch(realRoot, input.toolName, input.args ?? {}, input.signal)
    } catch (error) {
      if (error instanceof PathOutOfBoundsError) {
        return {
          ok: false,
          errorCode: CROSS_HOST_ERROR_CODES.PATH_OUT_OF_BOUNDS,
          message: error.message,
        }
      }
      if (Boolean(input.signal?.aborted)) {
        return {
          ok: false,
          errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED,
          message: 'Tool call aborted.',
        }
      }
      return {
        ok: false,
        errorCode: 'PEER_HOST_TOOL_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async dispatch(
    realRoot: string,
    toolName: PeerWorkspaceToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PeerWorkspaceToolResult> {
    switch (toolName) {
      case PEER_WORKSPACE_TOOL_NAMES.INFO:
        return this.runInfo(realRoot)
      case PEER_WORKSPACE_TOOL_NAMES.LIST:
        return this.runList(realRoot, args, signal)
      case PEER_WORKSPACE_TOOL_NAMES.READ:
        return this.runRead(realRoot, args)
      case PEER_WORKSPACE_TOOL_NAMES.WRITE:
        return this.runWrite(realRoot, args)
      case PEER_WORKSPACE_TOOL_NAMES.EDIT:
        return this.runEdit(realRoot, args)
      case PEER_WORKSPACE_TOOL_NAMES.SEARCH:
        return this.runSearch(realRoot, args, signal)
      case PEER_WORKSPACE_TOOL_NAMES.GIT:
        return this.runGit(realRoot, args, signal)
      case PEER_WORKSPACE_TOOL_NAMES.EXEC:
        return this.runExec(realRoot, args, signal)
    }
  }

  private runInfo(realRoot: string): PeerWorkspaceToolResult {
    return {
      ok: true,
      data: {
        workspacePath: realRoot,
        platform: normalizeWorkspacePlatform(this.platform),
        hostname: hostname().trim() || 'unknown',
        ...(this.options.hostLabel ? { hostLabel: this.options.hostLabel } : {}),
        readOnly: false,
      },
    }
  }

  private async runList(
    realRoot: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PeerWorkspaceToolResult> {
    const rawPath = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : '.'
    const maxDepth = clampInt(args.maxDepth, 2, 1, 6)
    const maxEntries = clampInt(args.maxEntries, 200, 1, 500)
    const includeHidden = args.includeHidden === true
    const targetDir = await resolveContainedPath(realRoot, rawPath, { mustExist: true })
    const targetStat = await stat(targetDir)
    if (!targetStat.isDirectory()) {
      return { ok: false, errorCode: 'PEER_HOST_NOT_DIRECTORY', message: `Path is not a directory: ${rawPath}` }
    }

    const entries: Array<{ path: string; type: 'file' | 'directory' | 'symlink'; size?: number }> = []
    let truncated = false
    const queue: Array<{ dir: string; depth: number }> = [{ dir: targetDir, depth: 0 }]

    while (queue.length > 0 && !truncated) {
      if (signal?.aborted === true) {
        return { ok: false, errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED, message: 'Directory listing aborted.' }
      }
      const current = queue.shift()!
      const dirents = await readdir(current.dir, { withFileTypes: true })
      dirents.sort((left, right) => left.name.localeCompare(right.name))
      for (const dirent of dirents) {
        if (dirent.name === '.git') continue
        if (!includeHidden && dirent.name.startsWith('.')) continue
        if (DEFAULT_SKIP_DIRS.has(dirent.name) && current.depth > 0) continue

        const fullPath = join(current.dir, dirent.name)
        const relPath = toPosixRelative(realRoot, fullPath)
        if (dirent.isSymbolicLink()) {
          entries.push({ path: relPath, type: 'symlink' })
        } else if (dirent.isDirectory()) {
          entries.push({ path: relPath, type: 'directory' })
          if (current.depth + 1 < maxDepth && !DEFAULT_SKIP_DIRS.has(dirent.name)) {
            queue.push({ dir: fullPath, depth: current.depth + 1 })
          }
        } else if (dirent.isFile()) {
          let size: number | undefined
          try { size = (await stat(fullPath)).size } catch { size = undefined }
          entries.push({ path: relPath, type: 'file', ...(size === undefined ? {} : { size }) })
        }
        if (entries.length >= maxEntries) {
          truncated = true
          break
        }
      }
    }

    return {
      ok: true,
      data: {
        path: toPosixRelative(realRoot, targetDir) || '.',
        entries,
        truncated,
      },
    }
  }

  private async runRead(realRoot: string, args: Record<string, unknown>): Promise<PeerWorkspaceToolResult> {
    const rawPath = requirePathArg(args.path)
    const targetFile = await resolveContainedPath(realRoot, rawPath, { mustExist: true })
    const info = await stat(targetFile)
    if (!info.isFile()) {
      return { ok: false, errorCode: 'PEER_HOST_NOT_FILE', message: `Target is not a regular file: ${rawPath}` }
    }
    if (info.size > MAX_READ_FILE_BYTES) {
      return {
        ok: false,
        errorCode: 'PEER_HOST_FILE_TOO_LARGE',
        message: `File exceeds ${MAX_READ_FILE_BYTES} bytes read limit (${info.size} bytes).`,
      }
    }
    const raw = await readFile(targetFile)
    if (isLikelyBinary(raw)) {
      return {
        ok: false,
        errorCode: 'PEER_HOST_BINARY_FILE',
        message: `File appears to be binary and cannot be read as UTF-8 text: ${rawPath}`,
      }
    }
    const text = raw.toString('utf8')
    const allLines = text.split(/\r?\n/u)
    const totalLines = allLines.length
    const startLine = args.startLine === undefined ? 1 : clampInt(args.startLine, 1, 1, Math.max(1, totalLines))
    const requestedEnd = args.endLine === undefined
      ? Math.min(totalLines, startLine + MAX_READ_OUTPUT_LINES - 1)
      : clampInt(args.endLine, totalLines, startLine, totalLines)
    const boundedEnd = Math.min(requestedEnd, startLine + MAX_READ_OUTPUT_LINES - 1)
    let sliced = allLines.slice(startLine - 1, boundedEnd).join('\n')
    let truncated = boundedEnd < (args.endLine === undefined ? totalLines : Math.min(totalLines, Math.max(startLine, Number(args.endLine) || totalLines)))
    if (Buffer.byteLength(sliced, 'utf8') > MAX_READ_OUTPUT_BYTES) {
      sliced = truncateUtf8(sliced, MAX_READ_OUTPUT_BYTES)
      truncated = true
    }
    return {
      ok: true,
      data: {
        path: toPosixRelative(realRoot, targetFile),
        content: sliced,
        totalLines,
        startLine,
        endLine: boundedEnd,
        truncated,
      },
    }
  }

  private async runWrite(realRoot: string, args: Record<string, unknown>): Promise<PeerWorkspaceToolResult> {
    const rawPath = requirePathArg(args.path)
    if (typeof args.content !== 'string') {
      return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: 'content must be a string' }
    }
    const bytes = Buffer.byteLength(args.content, 'utf8')
    if (bytes > MAX_WRITE_BYTES) {
      return {
        ok: false,
        errorCode: 'PEER_HOST_FILE_TOO_LARGE',
        message: `Content exceeds ${MAX_WRITE_BYTES} bytes write limit.`,
      }
    }
    const createParents = args.createParents !== false
    const targetFile = await resolveContainedPath(realRoot, rawPath, { mustExist: false })
    if (createParents) {
      await mkdir(dirname(targetFile), { recursive: true })
    }
    // Re-check parent containment after directory creation to defend against races.
    const realParent = await realpath(dirname(targetFile))
    if (!isInsideRoot(realRoot, realParent)) {
      throw new PathOutOfBoundsError(`Target directory escapes workspace root: ${rawPath}`)
    }
    await atomicWriteFile(targetFile, args.content)
    return {
      ok: true,
      data: {
        path: toPosixRelative(realRoot, targetFile),
        bytesWritten: bytes,
      },
    }
  }

  private async runEdit(realRoot: string, args: Record<string, unknown>): Promise<PeerWorkspaceToolResult> {
    const rawPath = requirePathArg(args.path)
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: 'edits must be a non-empty array' }
    }
    const targetFile = await resolveContainedPath(realRoot, rawPath, { mustExist: true })
    const info = await stat(targetFile)
    if (!info.isFile()) {
      return { ok: false, errorCode: 'PEER_HOST_NOT_FILE', message: `Target is not a regular file: ${rawPath}` }
    }
    if (info.size > MAX_WRITE_BYTES) {
      return { ok: false, errorCode: 'PEER_HOST_FILE_TOO_LARGE', message: `File exceeds ${MAX_WRITE_BYTES} bytes edit limit.` }
    }
    let content = await readFile(targetFile, 'utf8')
    let appliedCount = 0
    for (let index = 0; index < args.edits.length; index += 1) {
      const item = args.edits[index] as Record<string, unknown> | null
      if (typeof item !== 'object' || item === null || typeof item.oldText !== 'string' || typeof item.newText !== 'string') {
        return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: `Edit #${index + 1} requires string oldText and newText.` }
      }
      if (item.oldText === '') {
        return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: `Edit #${index + 1} oldText cannot be empty.` }
      }
      const occurrences = countOccurrences(content, item.oldText)
      if (occurrences === 0) {
        return {
          ok: false,
          errorCode: 'PEER_HOST_EDIT_MISMATCH',
          message: `Edit #${index + 1} target text was not found in ${rawPath}. No changes were written.`,
        }
      }
      if (item.replaceAll !== true && occurrences > 1) {
        return {
          ok: false,
          errorCode: 'PEER_HOST_EDIT_AMBIGUOUS',
          message: `Edit #${index + 1} matched ${occurrences} occurrences in ${rawPath}; provide more context or set replaceAll=true. No changes were written.`,
        }
      }
      const oldText = item.oldText
      const newText = item.newText
      content = item.replaceAll === true
        ? content.split(oldText).join(newText)
        : content.replace(oldText, () => newText)
      appliedCount += item.replaceAll === true ? occurrences : 1
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
      return { ok: false, errorCode: 'PEER_HOST_FILE_TOO_LARGE', message: `Resulting file exceeds ${MAX_WRITE_BYTES} bytes limit.` }
    }
    await atomicWriteFile(targetFile, content)
    return {
      ok: true,
      data: {
        path: toPosixRelative(realRoot, targetFile),
        appliedCount,
      },
    }
  }

  private async runSearch(
    realRoot: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PeerWorkspaceToolResult> {
    const query = typeof args.query === 'string' ? args.query : ''
    if (query === '') {
      return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: 'query cannot be empty' }
    }
    const rawPath = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : '.'
    const isRegex = args.isRegex === true
    const caseSensitive = args.caseSensitive === true
    const globPattern = typeof args.glob === 'string' && args.glob.trim() !== '' ? args.glob.trim() : undefined
    const maxResults = clampInt(args.maxResults, 100, 1, 300)

    let matcher: RegExp
    try {
      const source = isRegex ? query : escapeRegExp(query)
      matcher = new RegExp(source, caseSensitive ? 'u' : 'iu')
    } catch (error) {
      return {
        ok: false,
        errorCode: 'CODINGNS_RPC_INVALID',
        message: `Invalid search pattern: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    const globRegex = globPattern === undefined ? undefined : globToRegExp(globPattern)

    const startTarget = await resolveContainedPath(realRoot, rawPath, { mustExist: true })
    const startStat = await stat(startTarget)
    const deadline = Date.now() + SEARCH_TIMEOUT_MS
    const matches: Array<{ path: string; line: number; text: string }> = []
    let truncated = false

    const scanFile = async (filePath: string): Promise<void> => {
      if (truncated || Date.now() > deadline) {
        truncated = true
        return
      }
      if (signal?.aborted === true) return
      const rel = toPosixRelative(realRoot, filePath)
      if (globRegex !== undefined && !globRegex.test(basename(filePath)) && !globRegex.test(rel)) return
      let fileStat
      try { fileStat = await stat(filePath) } catch { return }
      if (!fileStat.isFile() || fileStat.size > MAX_SEARCH_FILE_BYTES) return
      let raw: Buffer
      try { raw = await readFile(filePath) } catch { return }
      if (isLikelyBinary(raw)) return
      const lines = raw.toString('utf8').split(/\r?\n/u)
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx]!
        if (matcher.test(lineText)) {
          matches.push({ path: rel, line: idx + 1, text: lineText.slice(0, 500) })
          if (matches.length >= maxResults) {
            truncated = true
            return
          }
        }
      }
    }

    if (startStat.isFile()) {
      await scanFile(startTarget)
    } else if (startStat.isDirectory()) {
      const stack: string[] = [startTarget]
      while (stack.length > 0 && !truncated) {
        if (signal?.aborted === true) {
          return { ok: false, errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED, message: 'Search aborted.' }
        }
        if (Date.now() > deadline) {
          truncated = true
          break
        }
        const dir = stack.pop()!
        let dirents
        try { dirents = await readdir(dir, { withFileTypes: true }) } catch { continue }
        dirents.sort((left, right) => left.name.localeCompare(right.name))
        for (const dirent of dirents) {
          if (DEFAULT_SKIP_DIRS.has(dirent.name) || dirent.isSymbolicLink()) continue
          const full = join(dir, dirent.name)
          if (dirent.isDirectory()) stack.push(full)
          else if (dirent.isFile()) await scanFile(full)
          if (truncated) break
        }
      }
    }

    return {
      ok: true,
      data: {
        matches,
        truncated,
      },
    }
  }

  private async runGit(
    realRoot: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PeerWorkspaceToolResult> {
    const action = typeof args.action === 'string' ? args.action : ''
    let gitArgs: string[]
    switch (action) {
      case 'status':
        gitArgs = ['status', '--short', '--branch', '--untracked-files=all']
        break
      case 'diff':
        gitArgs = args.staged === true ? ['diff', '--cached'] : ['diff']
        break
      case 'log': {
        const limit = clampInt(args.limit, 20, 1, 100)
        gitArgs = ['log', '-n', String(limit), '--oneline']
        break
      }
      case 'branch':
        gitArgs = ['branch', '--list']
        break
      default:
        return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: `Unsupported git action: ${action}` }
    }
    if (typeof args.path === 'string' && args.path.trim() !== '') {
      const contained = await resolveContainedPath(realRoot, args.path.trim(), { mustExist: false })
      const rel = toPosixRelative(realRoot, contained)
      if (rel !== '' && rel !== '.') {
        gitArgs.push('--', rel)
      }
    }
    return await new Promise<PeerWorkspaceToolResult>((resolveResult) => {
      const child = execFile('git', gitArgs, {
        cwd: realRoot,
        timeout: SEARCH_TIMEOUT_MS,
        maxBuffer: MAX_EXEC_OUTPUT_BYTES * 2,
        ...(signal === undefined ? {} : { signal }),
      }, (error, stdout, stderr) => {
        if (signal?.aborted === true) {
          resolveResult({ ok: false, errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED, message: 'Git command aborted.' })
          return
        }
        const out = String(stdout ?? '')
        const truncated = Buffer.byteLength(out, 'utf8') > MAX_EXEC_OUTPUT_BYTES
        const boundedOut = truncated ? truncateUtf8(out, MAX_EXEC_OUTPUT_BYTES) : out
        if (error !== null) {
          resolveResult({
            ok: false,
            errorCode: 'PEER_HOST_GIT_FAILED',
            message: String(stderr || error.message).trim() || 'Git command failed.',
          })
          return
        }
        resolveResult({
          ok: true,
          data: {
            action,
            stdout: boundedOut,
            truncated,
          },
        })
      })
      child.stdin?.end()
    })
  }

  private async runExec(
    realRoot: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PeerWorkspaceToolResult> {
    const command = typeof args.command === 'string' ? args.command.trim() : ''
    if (command === '') {
      return { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: 'command cannot be empty' }
    }
    const timeoutMs = clampInt(args.timeoutMs, DEFAULT_EXEC_TIMEOUT_MS, MIN_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS)
    const cwd = typeof args.subPath === 'string' && args.subPath.trim() !== ''
      ? await resolveContainedPath(realRoot, args.subPath.trim(), { mustExist: true })
      : realRoot
    const cwdStat = await stat(cwd)
    if (!cwdStat.isDirectory()) {
      return { ok: false, errorCode: 'PEER_HOST_NOT_DIRECTORY', message: `subPath is not a directory: ${String(args.subPath)}` }
    }

    const isWindows = this.platform === 'win32'
    const shellCmd = isWindows ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh'
    // cmd /s /c strips one outer pair. Keep the user's inner quotes intact instead
    // of letting the Windows argv encoder turn them into literal backslash-quotes.
    const shellArgs = isWindows ? ['/d', '/s', '/c', `"${command}"`] : ['-lc', command]

    return await new Promise<PeerWorkspaceToolResult>((resolveResult) => {
      const child = spawn(shellCmd, shellArgs, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWindows,
        windowsHide: true,
        windowsVerbatimArguments: isWindows,
      })

      let stdout = ''
      let stderr = ''
      let totalBytes = 0
      let truncated = false
      let timedOut = false
      let aborted = false
      let settled = false

      const killTree = (): void => {
        if (child.pid === undefined) return
        try {
          if (!isWindows) {
            process.kill(-child.pid, 'SIGKILL')
          } else if (child.exitCode === null && child.signalCode === null) {
            // Let taskkill enumerate descendants before stopping the cmd wrapper.
            // Otherwise a child can keep the pipes open after cancellation.
            const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
            execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3_000 }, (error) => {
              if (error && child.exitCode === null && child.signalCode === null) {
                try { child.kill('SIGKILL') } catch { /* already exited */ }
              }
            })
          }
        } catch {
          try { child.kill('SIGKILL') } catch { /* already exited */ }
        }
      }

      const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
        if (totalBytes >= MAX_EXEC_OUTPUT_BYTES) {
          truncated = true
          return
        }
        const remaining = MAX_EXEC_OUTPUT_BYTES - totalBytes
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
        if (chunk.byteLength > remaining) truncated = true
        totalBytes += slice.byteLength
        if (target === 'stdout') stdout += slice.toString('utf8')
        else stderr += slice.toString('utf8')
      }

      child.stdout?.on('data', (chunk: Buffer) => appendChunk('stdout', chunk))
      child.stderr?.on('data', (chunk: Buffer) => appendChunk('stderr', chunk))

      const finish = (exitCode: number | null, errorMessage?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (aborted) {
          resolveResult({
            ok: false,
            errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED,
            message: 'Command execution aborted.',
            data: { exitCode, stdout, stderr, timedOut: false, aborted: true, truncated },
          })
          return
        }
        if (timedOut) {
          resolveResult({
            ok: false,
            errorCode: CROSS_HOST_ERROR_CODES.TOOL_TIMEOUT,
            message: `Command timed out after ${timeoutMs}ms.`,
            data: { exitCode, stdout, stderr, timedOut: true, aborted: false, truncated },
          })
          return
        }
        if (errorMessage !== undefined) {
          resolveResult({ ok: false, errorCode: 'PEER_HOST_EXEC_FAILED', message: errorMessage })
          return
        }
        resolveResult({
          ok: true,
          data: {
            exitCode: exitCode ?? 0,
            stdout,
            stderr,
            timedOut: false,
            aborted: false,
            truncated,
          },
        })
      }

      const onAbort = (): void => {
        if (settled || timedOut || aborted) return
        aborted = true
        killTree()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted === true) onAbort()

      const timer = setTimeout(() => {
        if (settled || aborted) return
        timedOut = true
        killTree()
      }, timeoutMs)
      ;(timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()

      child.on('error', (error) => finish(null, error.message))
      child.on('close', (code) => finish(code))
    })
  }
}

class PathOutOfBoundsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PathOutOfBoundsError'
  }
}

/**
 * Resolve a workspace-relative (or contained absolute) path and verify that neither
 * the lexical path nor its realpath (or nearest existing ancestor's realpath) escapes `realRoot`.
 */
export async function resolveContainedPath(
  realRoot: string,
  rawPath: string,
  options: { readonly mustExist: boolean },
): Promise<string> {
  if (rawPath.includes('\0')) {
    throw new PathOutOfBoundsError('Path contains null bytes.')
  }
  const normalizedInput = rawPath.replace(/\\/gu, '/')
  const candidate = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(realRoot, normalizedInput)
  if (!isInsideRoot(realRoot, candidate)) {
    throw new PathOutOfBoundsError(`Requested path escapes the bound workspace root: ${rawPath}`)
  }

  try {
    const resolvedReal = await realpath(candidate)
    if (!isInsideRoot(realRoot, resolvedReal)) {
      throw new PathOutOfBoundsError(`Requested path symlink escapes the bound workspace root: ${rawPath}`)
    }
    return resolvedReal
  } catch (error) {
    if (error instanceof PathOutOfBoundsError) throw error
    if (options.mustExist) {
      throw error
    }
    // Walk up ancestors until an existing directory is found and validate its realpath.
    let probe = dirname(candidate)
    while (true) {
      if (!isInsideRoot(realRoot, probe)) {
        throw new PathOutOfBoundsError(`Requested path parent escapes the bound workspace root: ${rawPath}`)
      }
      try {
        const realAncestor = await realpath(probe)
        if (!isInsideRoot(realRoot, realAncestor)) {
          throw new PathOutOfBoundsError(`Requested path ancestor symlink escapes the bound workspace root: ${rawPath}`)
        }
        const suffix = relative(probe, candidate)
        return resolve(realAncestor, suffix)
      } catch (ancestorError) {
        if (ancestorError instanceof PathOutOfBoundsError) throw ancestorError
        const parent = dirname(probe)
        if (parent === probe) {
          throw new PathOutOfBoundsError(`Unable to verify workspace containment for: ${rawPath}`)
        }
        probe = parent
      }
    }
  }
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function toPosixRelative(realRoot: string, target: string): string {
  const rel = relative(realRoot, target)
  return sep === '/' ? rel : rel.split(sep).join('/')
}

function requirePathArg(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('path must be a non-empty string')
  }
  return value.trim()
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, parsed))
}

function isLikelyBinary(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.byteLength, 8192)
  for (let index = 0; index < sampleLength; index += 1) {
    if (buffer[index] === 0) return true
  }
  return false
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  return buf.subarray(0, maxBytes).toString('utf8')
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.codingns-${randomUUID()}.tmp`
  await writeFile(tempPath, content, 'utf8')
  await rename(tempPath, filePath)
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let position = 0
  while (true) {
    const found = haystack.indexOf(needle, position)
    if (found < 0) return count
    count += 1
    position = found + needle.length
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*')
    .replace(/\?/gu, '.')
  return new RegExp(`^${escaped}$`, 'iu')
}

export function normalizeWorkspacePlatform(platform: NodeJS.Platform): CrossHostWorkspacePlatform {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') return platform
  return 'unknown'
}
