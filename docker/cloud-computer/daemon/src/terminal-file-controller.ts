import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, type ReadStream } from 'node:fs'
import {
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  DaemonHttpError,
  type SessionLockActorType,
  type SessionLockState,
} from './contracts.js'
import type { LockManager } from './lock-manager.js'
import {
  buildSessionEnv,
  getOperationalIdentity,
  type SessionManager,
} from './session-manager.js'
import {
  extractTarGzToDirectory,
  packDirectoryToTarGz,
} from './tar-archive.js'

export interface FileActorContext {
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
}

export interface WorkspaceFileEntry {
  readonly name: string
  readonly path: string
  readonly kind: 'file' | 'directory' | 'symlink' | 'other'
  readonly size: number
  readonly mtimeMs: number
}

export interface ExecCommandInput {
  readonly command: string
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
}

export interface ExecCommandResult {
  readonly ok: true
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly lock: SessionLockState
}

export interface PtyRecord {
  readonly id: string
  readonly sessionId: string
  readonly pid: number | undefined
  readonly process: ChildProcess
  buffer: string
  running: boolean
  exitCode: number | null
  writerHolderId: string | null
  writeRevoked: boolean
  unregisterLockOp?: (() => void) | undefined
}

const MAX_PTY_BUFFER_CHARS = 256_000
const MAX_EXEC_OUTPUT_BYTES = 1_000_000
export const MAX_RAW_TRANSFER_BYTES = 256 * 1024 * 1024

const PYTHON_PTY_BRIDGE = `
import base64, errno, fcntl, os, pty, select, signal, struct, sys, termios

cols = int(sys.argv[1]) if len(sys.argv) > 1 else 120
rows = int(sys.argv[2]) if len(sys.argv) > 2 else 36
shell = sys.argv[3] if len(sys.argv) > 3 else "/bin/bash"

pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp(shell, [shell, "-i"])

def set_winsize(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

set_winsize(master_fd, rows, cols)
stdin_fd = sys.stdin.buffer.fileno()
stdout_fd = sys.stdout.buffer.fileno()
os.set_blocking(stdin_fd, False)
stdin_buf = b""

def handle_term(signum, frame):
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass

signal.signal(signal.SIGTERM, handle_term)

try:
    while True:
        rlist = [master_fd]
        if stdin_fd is not None:
            rlist.append(stdin_fd)
        readable, _, _ = select.select(rlist, [], [], 0.25)
        if master_fd in readable:
            try:
                data = os.read(master_fd, 4096)
                if not data:
                    break
                os.write(stdout_fd, data)
            except OSError as e:
                if e.errno == errno.EIO:
                    break
                raise
        if stdin_fd is not None and stdin_fd in readable:
            try:
                chunk = os.read(stdin_fd, 4096)
                if not chunk:
                    stdin_fd = None
                else:
                    stdin_buf += chunk
                    while b"\\n" in stdin_buf:
                        line, stdin_buf = stdin_buf.split(b"\\n", 1)
                        if line.startswith(b"D:"):
                            os.write(master_fd, base64.b64decode(line[2:]))
                        elif line.startswith(b"R:"):
                            parts = line[2:].split(b":")
                            if len(parts) == 2:
                                set_winsize(master_fd, int(parts[1]), int(parts[0]))
            except OSError:
                stdin_fd = None
        done_pid, status = os.waitpid(pid, os.WNOHANG)
        if done_pid == pid:
            break
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass
`

export interface TerminalFileControllerOptions {
  readonly sessionManager: SessionManager
  readonly lockManager: LockManager
  readonly workspaceRoot?: string
  readonly boxUid?: number
  readonly boxGid?: number
}

export class TerminalFileController {
  private readonly sessionManager: SessionManager
  private readonly lockManager: LockManager
  private readonly workspaceRoot: string
  private readonly boxUid: number
  private readonly boxGid: number
  private readonly ptys = new Map<string, PtyRecord>()

  constructor(options: TerminalFileControllerOptions) {
    this.sessionManager = options.sessionManager
    this.lockManager = options.lockManager
    this.workspaceRoot = resolve(
      options.workspaceRoot ?? process.env.CLOUD_COMPUTER_WORKSPACE ?? '/workspace',
    )
    this.boxUid = options.boxUid ?? Number(process.env.CLOUD_COMPUTER_BOX_UID ?? '1000')
    this.boxGid = options.boxGid ?? Number(process.env.CLOUD_COMPUTER_BOX_GID ?? '1000')
  }

  async resolveWorkspacePath(rawPath: string): Promise<string> {
    if (!rawPath || rawPath.includes('\0')) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Invalid path',
      )
    }

    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    const candidate = isAbsolute(rawPath)
      ? resolve(rawPath)
      : resolve(rootReal, rawPath)

    const rel = relative(rootReal, candidate)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new DaemonHttpError(
        403,
        CLOUD_COMPUTER_ERROR_CODES.PATH_OUT_OF_BOUNDS,
        `Path escapes workspace root: ${rawPath}`,
      )
    }

    // Walk up until an existing ancestor is found and verify realpath does not escape via symlinks.
    let probe = candidate
    const suffix: string[] = []
    for (;;) {
      try {
        const resolvedExisting = await realpath(probe)
        const existingRel = relative(rootReal, resolvedExisting)
        if (
          existingRel === '..' ||
          existingRel.startsWith(`..${sep}`) ||
          isAbsolute(existingRel)
        ) {
          throw new DaemonHttpError(
            403,
            CLOUD_COMPUTER_ERROR_CODES.PATH_OUT_OF_BOUNDS,
            `Symlink escapes workspace root: ${rawPath}`,
          )
        }
        return suffix.length > 0 ? join(resolvedExisting, ...suffix.reverse()) : resolvedExisting
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          if (error instanceof DaemonHttpError) throw error
          throw error
        }
        const parent = dirname(probe)
        if (parent === probe) break
        suffix.push(probe.slice(parent.length === 1 ? 1 : parent.length + 1))
        probe = parent
      }
    }

    return candidate
  }

  async listFiles(
    sessionId: string,
    rawPath = '.',
  ): Promise<{ path: string; entries: WorkspaceFileEntry[] }> {
    this.sessionManager.getSession(sessionId)
    const target = await this.resolveWorkspacePath(rawPath)
    let items
    try {
      items = await readdir(target, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        throw new DaemonHttpError(404, CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND, `Directory not found: ${rawPath}`)
      }
      if (code === 'ENOTDIR') {
        throw new DaemonHttpError(400, CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST, `Not a directory: ${rawPath}`)
      }
      throw error
    }
    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    const entries: WorkspaceFileEntry[] = []
    for (const item of items) {
      const full = join(target, item.name)
      const info = await lstat(full).catch(() => null)
      if (!info) continue
      const rel = relative(rootReal, full) || '.'
      entries.push({
        name: item.name,
        path: rel,
        kind: item.isDirectory()
          ? 'directory'
          : item.isFile()
            ? 'file'
            : item.isSymbolicLink()
              ? 'symlink'
              : 'other',
        size: info.size,
        mtimeMs: info.mtimeMs,
      })
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    return { path: relative(rootReal, target) || '.', entries }
  }

  async readFile(
    sessionId: string,
    rawPath: string,
  ): Promise<{ path: string; content: string; size: number }> {
    this.sessionManager.getSession(sessionId)
    const target = await this.resolveWorkspacePath(rawPath)
    let content: string
    try {
      content = await readFile(target, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        throw new DaemonHttpError(404, CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND, `File not found: ${rawPath}`)
      }
      if (code === 'EISDIR') {
        throw new DaemonHttpError(400, CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST, `Path is a directory: ${rawPath}`)
      }
      throw error
    }
    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    return {
      path: relative(rootReal, target),
      content,
      size: Buffer.byteLength(content, 'utf8'),
    }
  }

  async writeFile(
    sessionId: string,
    actor: FileActorContext,
    rawPath: string,
    content: string,
  ): Promise<{ path: string; bytesWritten: number; lock: SessionLockState }> {
    this.sessionManager.getSession(sessionId)
    const lock = await this.lockManager.assertWriteAccess({
      sessionId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorLabel: actor.actorLabel,
      ...(actor.expectedRevision !== undefined ? { expectedRevision: actor.expectedRevision } : {}),
    })

    const target = await this.resolveWorkspacePath(rawPath)
    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    const abortController = new AbortController()
    const unregister = this.lockManager.registerActiveOperation(
      sessionId,
      lock.holderId!,
      'file',
      () => abortController.abort(new Error('File write aborted by lock takeover')),
    )

    try {
      abortController.signal.throwIfAborted()
      await this.mkdirOwned(dirname(target), rootReal)
      const tempPath = join(dirname(target), `.cc-write-${randomUUID()}`)
      const payload = Buffer.from(content, 'utf8')
      const handle = await open(tempPath, 'wx', 0o644)
      try {
        await handle.writeFile(payload)
        await handle.sync()
      } finally {
        await handle.close()
      }
      try {
        abortController.signal.throwIfAborted()
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
          await chown(tempPath, this.boxUid, this.boxGid)
        }
        await rename(tempPath, target)
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined)
        throw error
      }
      return {
        path: relative(rootReal, target),
        bytesWritten: payload.byteLength,
        lock: this.lockManager.getLock(sessionId),
      }
    } finally {
      unregister()
    }
  }

  async readFileRaw(
    sessionId: string,
    rawPath: string,
    options: { readonly autoArchive?: boolean; readonly exclude?: readonly string[] } = {},
  ): Promise<
    | {
        readonly kind: 'file'
        readonly path: string
        readonly size: number
        readonly mode: number
        readonly createStream: () => ReadStream
      }
    | {
        readonly kind: 'directory'
        readonly path: string
        readonly archive: Buffer
        readonly filesPacked: number
        readonly totalBytes: number
      }
  > {
    this.sessionManager.getSession(sessionId)
    const target = await this.resolveWorkspacePath(rawPath)
    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    let info
    try {
      info = await stat(target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        throw new DaemonHttpError(404, CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND, `Path not found: ${rawPath}`)
      }
      throw error
    }

    const relPath = relative(rootReal, target) || '.'
    if (info.isDirectory()) {
      if (options.autoArchive === true) {
        const packed = await packDirectoryToTarGz(target, {
          ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
        })
        return {
          kind: 'directory',
          path: relPath,
          archive: packed.archive,
          filesPacked: packed.filesPacked,
          totalBytes: packed.totalBytes,
        }
      }
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Path is a directory: ${rawPath}`,
      )
    }
    if (!info.isFile()) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Path is not a regular file: ${rawPath}`,
      )
    }
    if (info.size > MAX_RAW_TRANSFER_BYTES) {
      throw new DaemonHttpError(
        413,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `File exceeds transfer limit (${MAX_RAW_TRANSFER_BYTES} bytes)`,
      )
    }
    const mode = (info.mode & 0o111) !== 0 ? 0o755 : 0o644
    return {
      kind: 'file',
      path: relPath,
      size: info.size,
      mode,
      createStream: () => createReadStream(target),
    }
  }

  async writeFileRaw(
    sessionId: string,
    actor: FileActorContext,
    rawPath: string,
    source: AsyncIterable<Buffer | Uint8Array> | Buffer,
    options: { readonly mode?: number; readonly maxBytes?: number } = {},
  ): Promise<{
    readonly path: string
    readonly bytesWritten: number
    readonly sha256: string
    readonly mode: number
    readonly lock: SessionLockState
  }> {
    this.sessionManager.getSession(sessionId)
    const lock = await this.lockManager.assertWriteAccess({
      sessionId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorLabel: actor.actorLabel,
      ...(actor.expectedRevision !== undefined ? { expectedRevision: actor.expectedRevision } : {}),
    })

    const target = await this.resolveWorkspacePath(rawPath)
    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    const relPath = relative(rootReal, target)
    if (relPath === '' || relPath === '.') {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Target path must refer to a file, not the workspace root directory',
      )
    }
    const existingInfo = await stat(target).catch(() => null)
    if (existingInfo?.isDirectory()) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Target path is an existing directory: ${rawPath}`,
      )
    }

    const maxBytes = options.maxBytes ?? MAX_RAW_TRANSFER_BYTES
    const sanitizedMode = options.mode !== undefined && (options.mode & 0o111) !== 0 ? 0o755 : 0o644
    const abortController = new AbortController()
    const unregister = this.lockManager.registerActiveOperation(
      sessionId,
      lock.holderId!,
      'file',
      () => abortController.abort(new Error('File upload aborted by lock takeover')),
    )

    try {
      abortController.signal.throwIfAborted()
      await this.mkdirOwned(dirname(target), rootReal)
      const tempPath = join(dirname(target), `.cc-write-${randomUUID()}`)
      const handle = await open(tempPath, 'wx', sanitizedMode)
      const hash = createHash('sha256')
      let bytesWritten = 0

      try {
        if (Buffer.isBuffer(source)) {
          abortController.signal.throwIfAborted()
          if (source.byteLength > maxBytes) {
            throw new DaemonHttpError(
              413,
              CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
              `File exceeds transfer limit (${maxBytes} bytes)`,
            )
          }
          if (source.byteLength > 0) {
            await handle.writeFile(source)
            hash.update(source)
            bytesWritten = source.byteLength
          }
        } else {
          for await (const rawChunk of source) {
            abortController.signal.throwIfAborted()
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
            bytesWritten += chunk.byteLength
            if (bytesWritten > maxBytes) {
              throw new DaemonHttpError(
                413,
                CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
                `File exceeds transfer limit (${maxBytes} bytes)`,
              )
            }
            if (chunk.byteLength > 0) {
              await handle.write(chunk)
              hash.update(chunk)
            }
          }
        }
        await handle.sync()
      } catch (error) {
        await handle.close().catch(() => undefined)
        await rm(tempPath, { force: true }).catch(() => undefined)
        throw error
      }
      await handle.close()

      try {
        abortController.signal.throwIfAborted()
        await chmod(tempPath, sanitizedMode).catch(() => undefined)
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
          await chown(tempPath, this.boxUid, this.boxGid)
        }
        await rename(tempPath, target)
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined)
        throw error
      }

      return {
        path: relPath,
        bytesWritten,
        sha256: hash.digest('hex'),
        mode: sanitizedMode,
        lock: this.lockManager.getLock(sessionId),
      }
    } finally {
      unregister()
    }
  }

  async packArchive(
    sessionId: string,
    rawPath = '.',
    options: { readonly exclude?: readonly string[] } = {},
  ): Promise<{
    readonly path: string
    readonly archive: Buffer
    readonly filesPacked: number
    readonly totalBytes: number
  }> {
    this.sessionManager.getSession(sessionId)
    const target = await this.resolveWorkspacePath(rawPath)
    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    let info
    try {
      info = await stat(target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        throw new DaemonHttpError(404, CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND, `Directory not found: ${rawPath}`)
      }
      throw error
    }
    if (!info.isDirectory()) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Not a directory: ${rawPath}`,
      )
    }
    const packed = await packDirectoryToTarGz(target, {
      ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
    })
    return {
      path: relative(rootReal, target) || '.',
      archive: packed.archive,
      filesPacked: packed.filesPacked,
      totalBytes: packed.totalBytes,
    }
  }

  async extractArchive(
    sessionId: string,
    actor: FileActorContext,
    rawPath = '.',
    archive: Buffer,
  ): Promise<{
    readonly path: string
    readonly filesExtracted: number
    readonly bytesExtracted: number
    readonly lock: SessionLockState
  }> {
    this.sessionManager.getSession(sessionId)
    const lock = await this.lockManager.assertWriteAccess({
      sessionId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorLabel: actor.actorLabel,
      ...(actor.expectedRevision !== undefined ? { expectedRevision: actor.expectedRevision } : {}),
    })

    const target = await this.resolveWorkspacePath(rawPath)
    const rootReal = await realpath(this.workspaceRoot).catch(() => this.workspaceRoot)
    const existingInfo = await stat(target).catch(() => null)
    if (existingInfo !== null && !existingInfo.isDirectory()) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Archive destination exists and is not a directory: ${rawPath}`,
      )
    }

    const abortController = new AbortController()
    const unregister = this.lockManager.registerActiveOperation(
      sessionId,
      lock.holderId!,
      'file',
      () => abortController.abort(new Error('Archive extract aborted by lock takeover')),
    )

    try {
      abortController.signal.throwIfAborted()
      await this.mkdirOwned(target, rootReal)
      const extracted = await extractTarGzToDirectory(archive, target, {
        chownUid: this.boxUid,
        chownGid: this.boxGid,
        signal: abortController.signal,
      })
      return {
        path: relative(rootReal, target) || '.',
        filesExtracted: extracted.filesExtracted,
        bytesExtracted: extracted.bytesExtracted,
        lock: this.lockManager.getLock(sessionId),
      }
    } catch (error) {
      if (error instanceof DaemonHttpError) throw error
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        error instanceof Error ? error.message : String(error),
      )
    } finally {
      unregister()
    }
  }

  private async mkdirOwned(dirPath: string, rootReal: string): Promise<void> {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
    if (!isRoot) {
      await mkdir(dirPath, { recursive: true, mode: 0o755 })
      return
    }
    const missing: string[] = []
    let cursor = resolve(dirPath)
    const stop = resolve(rootReal)
    for (;;) {
      const info = await lstat(cursor).catch(() => null)
      if (info !== null) break
      missing.push(cursor)
      if (cursor === stop) break
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
    await mkdir(dirPath, { recursive: true, mode: 0o755 })
    for (let i = missing.length - 1; i >= 0; i -= 1) {
      await chown(missing[i]!, this.boxUid, this.boxGid).catch(() => undefined)
    }
  }

  async exec(sessionId: string, input: ExecCommandInput): Promise<ExecCommandResult> {
    const session = this.sessionManager.getSession(sessionId)
    if (!input.command.trim()) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'command is required',
      )
    }

    const lock = await this.lockManager.assertWriteAccess({
      sessionId,
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    })

    const cwd = input.cwd ? await this.resolveWorkspacePath(input.cwd) : this.workspaceRoot
    const timeoutMs = Math.max(100, Math.min(300_000, input.timeoutMs ?? 60_000))
    const identity = getOperationalIdentity(this.boxUid, this.boxGid)

    const child = spawn('/bin/bash', ['-lc', input.command], {
      cwd,
      env: buildSessionEnv(session),
      ...identity,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const killProcessGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
      const timer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }, 500)
      timer.unref()
    }

    let abortedByTakeover = false
    const unregister = this.lockManager.registerActiveOperation(
      sessionId,
      lock.holderId!,
      'terminal_exec',
      () => {
        abortedByTakeover = true
        killProcessGroup()
      },
    )

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_EXEC_OUTPUT_BYTES) {
        stdoutChunks.push(chunk.subarray(0, MAX_EXEC_OUTPUT_BYTES - stdoutBytes))
        stdoutBytes += chunk.length
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_EXEC_OUTPUT_BYTES) {
        stderrChunks.push(chunk.subarray(0, MAX_EXEC_OUTPUT_BYTES - stderrBytes))
        stderrBytes += chunk.length
      }
    })

    try {
      const outcome = await new Promise<{ exitCode: number | null; signal: string | null }>(
        (resolvePromise, rejectPromise) => {
          timeoutTimer = setTimeout(() => {
            killProcessGroup()
          }, timeoutMs)
          child.once('error', rejectPromise)
          child.once('close', (exitCode, sig) => {
            resolvePromise({ exitCode, signal: sig })
          })
        },
      )

      if (abortedByTakeover) {
        throw new DaemonHttpError(
          409,
          CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
          'Command terminated because session lock was taken over',
          this.lockManager.getLock(sessionId),
        )
      }

      return {
        ok: true,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        lock: this.lockManager.getLock(sessionId),
      }
    } finally {
      clearTimeout(timeoutTimer)
      unregister()
    }
  }

  async startPty(input: {
    sessionId: string
    actorType: SessionLockActorType
    actorId: string
    actorLabel: string
    expectedRevision?: number
    cwd?: string
    cols?: number
    rows?: number
  }): Promise<{ ptyId: string; running: boolean; lock: SessionLockState }> {
    const session = this.sessionManager.getSession(input.sessionId)
    const lock = await this.lockManager.assertWriteAccess({
      sessionId: input.sessionId,
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    })

    const cwd = input.cwd ? await this.resolveWorkspacePath(input.cwd) : this.workspaceRoot
    const cols = Math.max(20, Math.min(400, Math.trunc(input.cols ?? 120)))
    const rows = Math.max(5, Math.min(200, Math.trunc(input.rows ?? 36)))
    const identity = getOperationalIdentity(this.boxUid, this.boxGid)

    const child = spawn(
      'python3',
      ['-u', '-c', PYTHON_PTY_BRIDGE, String(cols), String(rows), '/bin/bash'],
      {
        cwd,
        env: buildSessionEnv(session),
        ...identity,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )

    const ptyId = `pty_${randomUUID()}`
    const record: PtyRecord = {
      id: ptyId,
      sessionId: input.sessionId,
      pid: child.pid,
      process: child,
      buffer: '',
      running: true,
      exitCode: null,
      writerHolderId: lock.holderId,
      writeRevoked: false,
    }

    const appendOutput = (chunk: Buffer) => {
      record.buffer += chunk.toString('utf8')
      if (record.buffer.length > MAX_PTY_BUFFER_CHARS) {
        record.buffer = record.buffer.slice(-MAX_PTY_BUFFER_CHARS)
      }
    }
    child.stdout?.on('data', appendOutput)
    child.stderr?.on('data', appendOutput)
    child.once('close', (code) => {
      record.running = false
      record.exitCode = code
      record.unregisterLockOp?.()
      record.unregisterLockOp = undefined
    })

    this.registerPtyLockCallback(record, lock.holderId!)
    this.ptys.set(ptyId, record)
    return { ptyId, running: true, lock }
  }

  async writePty(input: {
    sessionId: string
    ptyId: string
    input?: string
    cols?: number
    rows?: number
    actorType: SessionLockActorType
    actorId: string
    actorLabel: string
    expectedRevision?: number
  }): Promise<{ ptyId: string; running: boolean; lock: SessionLockState }> {
    const record = this.getPty(input.sessionId, input.ptyId)
    const lock = await this.lockManager.assertWriteAccess({
      sessionId: input.sessionId,
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    })

    // Re-bind active PTY write callback to the new lock holder (e.g., user after takeover) without restarting shell.
    if (record.writerHolderId !== lock.holderId || record.writeRevoked) {
      record.unregisterLockOp?.()
      record.writerHolderId = lock.holderId
      record.writeRevoked = false
      this.registerPtyLockCallback(record, lock.holderId!)
    }

    if (!record.running) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `PTY ${input.ptyId} has already exited`,
      )
    }

    if (input.cols !== undefined && input.rows !== undefined) {
      const cols = Math.max(20, Math.min(400, Math.trunc(input.cols)))
      const rows = Math.max(5, Math.min(200, Math.trunc(input.rows)))
      record.process.stdin?.write(`R:${cols}:${rows}\n`)
    }
    if (input.input !== undefined && input.input.length > 0) {
      const b64 = Buffer.from(input.input, 'utf8').toString('base64')
      record.process.stdin?.write(`D:${b64}\n`)
    }

    return { ptyId: record.id, running: record.running, lock }
  }

  readPty(
    sessionId: string,
    ptyId: string,
    offset = 0,
  ): {
    ptyId: string
    running: boolean
    exitCode: number | null
    output: string
    nextOffset: number
    writeRevoked: boolean
  } {
    const record = this.getPty(sessionId, ptyId)
    const safeOffset = Math.max(0, Math.min(record.buffer.length, Math.trunc(offset)))
    return {
      ptyId: record.id,
      running: record.running,
      exitCode: record.exitCode,
      output: record.buffer.slice(safeOffset),
      nextOffset: record.buffer.length,
      writeRevoked: record.writeRevoked,
    }
  }

  async killPty(input: {
    sessionId: string
    ptyId: string
    actorType: SessionLockActorType
    actorId: string
    actorLabel: string
    expectedRevision?: number
  }): Promise<{ ptyId: string; killed: boolean; lock: SessionLockState }> {
    const record = this.getPty(input.sessionId, input.ptyId)
    const lock = await this.lockManager.assertWriteAccess({
      sessionId: input.sessionId,
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    })
    await this.terminatePtyRecord(record)
    this.ptys.delete(record.id)
    return { ptyId: record.id, killed: true, lock }
  }

  async terminateAllPtys(): Promise<void> {
    const all = [...this.ptys.values()]
    this.ptys.clear()
    await Promise.all(all.map((record) => this.terminatePtyRecord(record)))
  }

  getPtyRecordForTest(ptyId: string): PtyRecord | undefined {
    return this.ptys.get(ptyId)
  }

  private registerPtyLockCallback(record: PtyRecord, holderId: string): void {
    record.unregisterLockOp = this.lockManager.registerActiveOperation(
      record.sessionId,
      holderId,
      'pty',
      () => {
        // Takeover revokes the agent's write permission without killing the interactive shell.
        record.writeRevoked = true
        record.writerHolderId = null
      },
    )
  }

  private getPty(sessionId: string, ptyId: string): PtyRecord {
    this.sessionManager.getSession(sessionId)
    const record = this.ptys.get(ptyId)
    if (!record || record.sessionId !== sessionId) {
      throw new DaemonHttpError(
        404,
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `PTY not found: ${ptyId}`,
      )
    }
    return record
  }

  private async terminatePtyRecord(record: PtyRecord): Promise<void> {
    record.unregisterLockOp?.()
    record.unregisterLockOp = undefined
    if (!record.running) return
    await new Promise<void>((resolvePromise) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolvePromise()
      }
      const timer = setTimeout(() => {
        try {
          if (record.process.pid) process.kill(-record.process.pid, 'SIGKILL')
        } catch {
          record.process.kill('SIGKILL')
        }
        setTimeout(finish, 200)
      }, 1_500)
      record.process.once('close', finish)
      try {
        if (record.process.pid) process.kill(-record.process.pid, 'SIGTERM')
      } catch {
        record.process.kill('SIGTERM')
      }
    })
  }
}
