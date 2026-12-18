import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  type SessionLockState,
} from '../../../shared/contracts/cloud-computer.js'
import {
  CloudComputerClientError,
  type CloudComputerHttpClient,
  type CloudComputerTarget,
  type DaemonActorPayload,
} from './client.js'
import { extractTarGzToDirectory, packDirectoryToTarGz } from './tar-archive.js'

const MAX_HOST_UPLOAD_BYTES = 256 * 1024 * 1024
const LEGACY_UPLOAD_B64_CHUNK_CHARS = 2 * 1024 * 1024
const LEGACY_DOWNLOAD_RAW_CHUNK_BYTES = 512 * 1024

export interface UploadFileResult {
  readonly kind: 'file' | 'directory'
  readonly localPath: string
  readonly path: string
  readonly bytesTransferred: number
  readonly filesTransferred: number
  readonly archiveBytes?: number
  readonly sha256?: string
  readonly transferMode: 'stream' | 'legacy-fallback'
  readonly lock: SessionLockState
}

export interface DownloadFileResult {
  readonly kind: 'file' | 'directory'
  readonly localPath: string
  readonly path: string
  readonly bytesTransferred: number
  readonly filesTransferred: number
  readonly archiveBytes?: number
  readonly sha256?: string
  readonly transferMode: 'stream' | 'legacy-fallback'
}

export function resolveHostLocalPath(rawLocalPath: string, workspaceDir?: string): string {
  const trimmed = rawLocalPath.trim()
  if (!trimmed) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'localPath is required',
    )
  }
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2))
  }
  if (isAbsolute(trimmed)) {
    return resolve(trimmed)
  }
  if (workspaceDir && workspaceDir.trim() !== '') {
    return resolve(workspaceDir.trim(), trimmed)
  }
  throw new CloudComputerClientError(
    CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
    `localPath "${trimmed}" is relative and the session workspace directory is unknown; pass an absolute local path.`,
  )
}

export async function performHostUpload(options: {
  readonly client: CloudComputerHttpClient
  readonly target: CloudComputerTarget
  readonly desktopSessionId: string
  readonly actor: DaemonActorPayload
  readonly localPath: string
  readonly remotePath?: string
  readonly workspaceDir?: string
  readonly exclude?: readonly string[]
  readonly signal?: AbortSignal
}): Promise<UploadFileResult> {
  const resolvedLocal = resolveHostLocalPath(options.localPath, options.workspaceDir)
  let info
  try {
    info = await stat(resolvedLocal)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Local path not found on Host: ${resolvedLocal}`,
      )
    }
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Failed to inspect local path "${resolvedLocal}": ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const defaultRemoteName = basename(resolvedLocal) || 'uploaded'
  const remotePath =
    options.remotePath !== undefined && options.remotePath.trim() !== ''
      ? options.remotePath.trim()
      : defaultRemoteName

  if (info.isFile()) {
    if (info.size > MAX_HOST_UPLOAD_BYTES) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Local file exceeds transfer limit (${MAX_HOST_UPLOAD_BYTES} bytes): ${resolvedLocal}`,
      )
    }
    const data = await readFile(resolvedLocal)
    const mode = (info.mode & 0o111) !== 0 ? 0o755 : 0o644
    try {
      const res = await options.client.uploadFileRaw(
        options.target,
        options.desktopSessionId,
        {
          ...options.actor,
          path: remotePath,
          body: data,
          mode,
        },
        ...(options.signal !== undefined ? [{ signal: options.signal }] : []),
      )
      return {
        kind: 'file',
        localPath: resolvedLocal,
        path: res.path,
        bytesTransferred: res.bytesWritten,
        filesTransferred: 1,
        sha256: res.sha256,
        transferMode: 'stream',
        lock: res.lock,
      }
    } catch (error) {
      if (!isLegacyRouteMissingError(error)) throw error
      return legacyUploadFile({
        client: options.client,
        target: options.target,
        desktopSessionId: options.desktopSessionId,
        actor: options.actor,
        localPath: resolvedLocal,
        remotePath,
        data,
        mode,
      })
    }
  }

  if (info.isDirectory()) {
    const packed = await packDirectoryToTarGz(resolvedLocal, {
      ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (packed.archive.byteLength > MAX_HOST_UPLOAD_BYTES) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Packed directory archive exceeds transfer limit (${MAX_HOST_UPLOAD_BYTES} bytes); pass exclude patterns (e.g. [".git", "node_modules"]) to reduce size.`,
      )
    }
    try {
      const res = await options.client.uploadArchive(
        options.target,
        options.desktopSessionId,
        {
          ...options.actor,
          path: remotePath,
          archive: packed.archive,
        },
        ...(options.signal !== undefined ? [{ signal: options.signal }] : []),
      )
      return {
        kind: 'directory',
        localPath: resolvedLocal,
        path: res.path,
        bytesTransferred: res.bytesExtracted,
        filesTransferred: res.filesExtracted,
        archiveBytes: packed.archive.byteLength,
        transferMode: 'stream',
        lock: res.lock,
      }
    } catch (error) {
      if (!isLegacyRouteMissingError(error)) throw error
      return legacyUploadDirectory({
        client: options.client,
        target: options.target,
        desktopSessionId: options.desktopSessionId,
        actor: options.actor,
        localPath: resolvedLocal,
        remotePath,
        archive: packed.archive,
        filesPacked: packed.filesPacked,
        totalBytes: packed.totalBytes,
      })
    }
  }

  throw new CloudComputerClientError(
    CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
    `Local path must be a regular file or directory: ${resolvedLocal}`,
  )
}

export async function performHostDownload(options: {
  readonly client: CloudComputerHttpClient
  readonly target: CloudComputerTarget
  readonly desktopSessionId: string
  readonly actor: DaemonActorPayload
  readonly remotePath: string
  readonly localPath: string
  readonly workspaceDir?: string
  readonly exclude?: readonly string[]
  readonly overwrite?: boolean
  readonly signal?: AbortSignal
}): Promise<DownloadFileResult> {
  const remotePath = options.remotePath.trim()
  if (!remotePath) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'path is required for download_file',
    )
  }
  const resolvedLocal = resolveHostLocalPath(options.localPath, options.workspaceDir)
  const overwrite = options.overwrite !== false

  let downloaded:
    | {
        readonly kind: 'file'
        readonly path: string
        readonly data: Buffer
        readonly mode: number
        readonly transferMode: 'stream' | 'legacy-fallback'
      }
    | {
        readonly kind: 'directory'
        readonly path: string
        readonly archive: Buffer
        readonly transferMode: 'stream' | 'legacy-fallback'
      }

  try {
    const res = await options.client.downloadRaw(
      options.target,
      options.desktopSessionId,
      remotePath,
      {
        autoArchive: true,
        ...(options.exclude !== undefined ? { exclude: options.exclude } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
    downloaded =
      res.kind === 'file'
        ? { kind: 'file', path: res.path, data: res.data, mode: res.mode, transferMode: 'stream' }
        : { kind: 'directory', path: res.path, archive: res.archive, transferMode: 'stream' }
  } catch (error) {
    if (!isLegacyRouteMissingError(error)) throw error
    downloaded = await legacyDownload({
      client: options.client,
      target: options.target,
      desktopSessionId: options.desktopSessionId,
      actor: options.actor,
      remotePath,
    })
  }

  if (downloaded.kind === 'file') {
    const existing = await stat(resolvedLocal).catch(() => null)
    const destFile = existing?.isDirectory()
      ? join(resolvedLocal, basename(downloaded.path))
      : resolvedLocal

    if (!overwrite) {
      const destExists = await stat(destFile).catch(() => null)
      if (destExists !== null) {
        throw new CloudComputerClientError(
          CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          `Local destination already exists: ${destFile} (set overwrite: true to replace)`,
        )
      }
    }

    await mkdir(dirname(destFile), { recursive: true })
    const tempPath = join(dirname(destFile), `.cc-dl-${randomUUID()}`)
    const fileMode = (downloaded.mode & 0o111) !== 0 ? 0o755 : 0o644
    const handle = await open(tempPath, 'wx', fileMode)
    try {
      await handle.writeFile(downloaded.data)
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
    await handle.close()
    try {
      if (process.platform !== 'win32') {
        await chmod(tempPath, fileMode).catch(() => undefined)
      }
      await rename(tempPath, destFile)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }

    const sha256 = createHash('sha256').update(downloaded.data).digest('hex')
    return {
      kind: 'file',
      localPath: destFile,
      path: downloaded.path,
      bytesTransferred: downloaded.data.byteLength,
      filesTransferred: 1,
      sha256,
      transferMode: downloaded.transferMode,
    }
  }

  const existing = await stat(resolvedLocal).catch(() => null)
  if (existing !== null && !existing.isDirectory()) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Local destination exists and is not a directory: ${resolvedLocal}`,
    )
  }
  await mkdir(resolvedLocal, { recursive: true })
  const extracted = await extractTarGzToDirectory(downloaded.archive, resolvedLocal, {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  })
  return {
    kind: 'directory',
    localPath: resolvedLocal,
    path: downloaded.path,
    bytesTransferred: extracted.bytesExtracted,
    filesTransferred: extracted.filesExtracted,
    archiveBytes: downloaded.archive.byteLength,
    transferMode: downloaded.transferMode,
  }
}

function isLegacyRouteMissingError(error: unknown): boolean {
  return (
    error instanceof CloudComputerClientError &&
    error.statusCode === 404 &&
    /route not found/iu.test(error.message)
  )
}

async function legacyUploadFile(options: {
  readonly client: CloudComputerHttpClient
  readonly target: CloudComputerTarget
  readonly desktopSessionId: string
  readonly actor: DaemonActorPayload
  readonly localPath: string
  readonly remotePath: string
  readonly data: Buffer
  readonly mode: number
}): Promise<UploadFileResult> {
  const b64 = options.data.toString('base64')
  const transferId = randomUUID()
  const chunkRelPaths: string[] = []
  let actor: DaemonActorPayload = options.actor

  const totalChunks = Math.max(1, Math.ceil(b64.length / LEGACY_UPLOAD_B64_CHUNK_CHARS))
  for (let i = 0; i < totalChunks; i += 1) {
    const slice = b64.slice(i * LEGACY_UPLOAD_B64_CHUNK_CHARS, (i + 1) * LEGACY_UPLOAD_B64_CHUNK_CHARS)
    const rel = `.cc-upload-${transferId}.${i}.b64`
    chunkRelPaths.push(rel)
    const res = await options.client.writeFile(options.target, options.desktopSessionId, {
      ...actor,
      path: rel,
      content: slice,
    })
    actor = { ...actor, expectedRevision: res.lock.revision }
  }

  const pyScript = [
    'import base64, json, os, sys',
    'root = os.path.realpath("/workspace")',
    'raw_target, mode_str = sys.argv[1], sys.argv[2]',
    'chunks = sys.argv[3:]',
    'cand = os.path.abspath(raw_target if os.path.isabs(raw_target) else os.path.join(root, raw_target))',
    'rel = os.path.relpath(cand, root)',
    'if rel == ".." or rel.startswith(".." + os.sep) or os.path.isabs(rel) or rel == ".":',
    '  raise SystemExit("PATH_OUT_OF_BOUNDS")',
    'tmp = cand + ".cc-tmp-" + str(os.getpid())',
    'try:',
    '  os.makedirs(os.path.dirname(cand), exist_ok=True)',
    '  with open(tmp, "wb") as out:',
    '    for c in chunks:',
    '      cp = os.path.join(root, c)',
    '      with open(cp, "rb") as f:',
    '        out.write(base64.b64decode(f.read()))',
    '  os.chmod(tmp, int(mode_str, 8))',
    '  os.replace(tmp, cand)',
    '  print(json.dumps({"path": rel}))',
    'finally:',
    '  for c in chunks:',
    '    cp = os.path.join(root, c)',
    '    if os.path.exists(cp): os.unlink(cp)',
    '  if os.path.exists(tmp): os.unlink(tmp)',
  ].join('\n')

  const cmd = [
    'python3',
    '-c',
    shellQuote(pyScript),
    shellQuote(options.remotePath),
    shellQuote(options.mode.toString(8)),
    ...chunkRelPaths.map(shellQuote),
  ].join(' ')

  const execRes = await options.client.execTerminal(options.target, options.desktopSessionId, {
    ...actor,
    command: cmd,
    timeoutMs: 120_000,
  })
  if (execRes.exitCode !== 0) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Legacy upload failed: ${(execRes.stderr || execRes.stdout).trim()}`,
    )
  }
  const parsed = parseLastJsonLine(execRes.stdout)
  const resolvedRemote = typeof parsed?.path === 'string' ? parsed.path : options.remotePath
  const sha256 = createHash('sha256').update(options.data).digest('hex')
  return {
    kind: 'file',
    localPath: options.localPath,
    path: resolvedRemote,
    bytesTransferred: options.data.byteLength,
    filesTransferred: 1,
    sha256,
    transferMode: 'legacy-fallback',
    lock: execRes.lock,
  }
}

async function legacyUploadDirectory(options: {
  readonly client: CloudComputerHttpClient
  readonly target: CloudComputerTarget
  readonly desktopSessionId: string
  readonly actor: DaemonActorPayload
  readonly localPath: string
  readonly remotePath: string
  readonly archive: Buffer
  readonly filesPacked: number
  readonly totalBytes: number
}): Promise<UploadFileResult> {
  const b64 = options.archive.toString('base64')
  const transferId = randomUUID()
  const chunkRelPaths: string[] = []
  let actor: DaemonActorPayload = options.actor

  const totalChunks = Math.max(1, Math.ceil(b64.length / LEGACY_UPLOAD_B64_CHUNK_CHARS))
  for (let i = 0; i < totalChunks; i += 1) {
    const slice = b64.slice(i * LEGACY_UPLOAD_B64_CHUNK_CHARS, (i + 1) * LEGACY_UPLOAD_B64_CHUNK_CHARS)
    const rel = `.cc-upload-${transferId}.${i}.tgz.b64`
    chunkRelPaths.push(rel)
    const res = await options.client.writeFile(options.target, options.desktopSessionId, {
      ...actor,
      path: rel,
      content: slice,
    })
    actor = { ...actor, expectedRevision: res.lock.revision }
  }

  const pyScript = [
    'import base64, io, json, os, sys, tarfile',
    'root = os.path.realpath("/workspace")',
    'raw_target = sys.argv[1]',
    'chunks = sys.argv[2:]',
    'cand = os.path.abspath(raw_target if os.path.isabs(raw_target) else os.path.join(root, raw_target))',
    'rel = os.path.relpath(cand, root)',
    'if rel == ".." or rel.startswith(".." + os.sep) or os.path.isabs(rel):',
    '  raise SystemExit("PATH_OUT_OF_BOUNDS")',
    'try:',
    '  os.makedirs(cand, exist_ok=True)',
    '  target_real = os.path.realpath(cand)',
    '  raw = bytearray()',
    '  for c in chunks:',
    '    with open(os.path.join(root, c), "rb") as f:',
    '      raw.extend(base64.b64decode(f.read()))',
    '  files = 0',
    '  total = 0',
    '  with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tf:',
    '    for m in tf.getmembers():',
    '      name = m.name.lstrip("./")',
    '      if not name: continue',
    '      dest = os.path.abspath(os.path.join(target_real, name))',
    '      drel = os.path.relpath(dest, target_real)',
    '      if drel == ".." or drel.startswith(".." + os.sep) or os.path.isabs(drel):',
    '        raise SystemExit("ARCHIVE_ESCAPE")',
    '      if m.isdir():',
    '        os.makedirs(dest, exist_ok=True)',
    '      elif m.isfile():',
    '        os.makedirs(os.path.dirname(dest), exist_ok=True)',
    '        src = tf.extractfile(m)',
    '        data = src.read() if src else b""',
    '        with open(dest, "wb") as out: out.write(data)',
    '        os.chmod(dest, 0o755 if (m.mode & 0o111) else 0o644)',
    '        files += 1',
    '        total += len(data)',
    '  print(json.dumps({"path": rel or ".", "files": files, "bytes": total}))',
    'finally:',
    '  for c in chunks:',
    '    cp = os.path.join(root, c)',
    '    if os.path.exists(cp): os.unlink(cp)',
  ].join('\n')

  const cmd = [
    'python3',
    '-c',
    shellQuote(pyScript),
    shellQuote(options.remotePath),
    ...chunkRelPaths.map(shellQuote),
  ].join(' ')

  const execRes = await options.client.execTerminal(options.target, options.desktopSessionId, {
    ...actor,
    command: cmd,
    timeoutMs: 120_000,
  })
  if (execRes.exitCode !== 0) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Legacy directory upload failed: ${(execRes.stderr || execRes.stdout).trim()}`,
    )
  }
  const parsed = parseLastJsonLine(execRes.stdout)
  return {
    kind: 'directory',
    localPath: options.localPath,
    path: typeof parsed?.path === 'string' ? parsed.path : options.remotePath,
    bytesTransferred: typeof parsed?.bytes === 'number' ? parsed.bytes : options.totalBytes,
    filesTransferred: typeof parsed?.files === 'number' ? parsed.files : options.filesPacked,
    archiveBytes: options.archive.byteLength,
    transferMode: 'legacy-fallback',
    lock: execRes.lock,
  }
}

async function legacyDownload(options: {
  readonly client: CloudComputerHttpClient
  readonly target: CloudComputerTarget
  readonly desktopSessionId: string
  readonly actor: DaemonActorPayload
  readonly remotePath: string
}): Promise<
  | { readonly kind: 'file'; readonly path: string; readonly data: Buffer; readonly mode: number; readonly transferMode: 'legacy-fallback' }
  | { readonly kind: 'directory'; readonly path: string; readonly archive: Buffer; readonly transferMode: 'legacy-fallback' }
> {
  const probeScript = [
    'import json, os, sys, tarfile, tempfile',
    'root = os.path.realpath("/workspace")',
    'raw_target = sys.argv[1]',
    'cand = os.path.abspath(raw_target if os.path.isabs(raw_target) else os.path.join(root, raw_target))',
    'if not os.path.exists(cand): raise SystemExit("NOT_FOUND")',
    'real = os.path.realpath(cand)',
    'rel = os.path.relpath(real, root)',
    'if rel == ".." or rel.startswith(".." + os.sep) or os.path.isabs(rel): raise SystemExit("PATH_OUT_OF_BOUNDS")',
    'if os.path.isdir(real):',
    '  fd, tmp = tempfile.mkstemp(prefix="cc-dl-", suffix=".tar.gz")',
    '  os.close(fd)',
    '  with tarfile.open(tmp, "w:gz") as tf:',
    '    for name in sorted(os.listdir(real)):',
    '      tf.add(os.path.join(real, name), arcname=name)',
    '  print(json.dumps({"kind": "directory", "path": rel or ".", "src": tmp, "cleanup": True, "size": os.path.getsize(tmp), "mode": 0o755}))',
    'else:',
    '  st = os.stat(real)',
    '  print(json.dumps({"kind": "file", "path": rel, "src": real, "cleanup": False, "size": st.st_size, "mode": st.st_mode & 0o777}))',
  ].join('\n')

  let actor: DaemonActorPayload = options.actor
  const probeRes = await options.client.execTerminal(options.target, options.desktopSessionId, {
    ...actor,
    command: `python3 -c ${shellQuote(probeScript)} ${shellQuote(options.remotePath)}`,
    timeoutMs: 60_000,
  })
  if (probeRes.exitCode !== 0) {
    const errText = (probeRes.stderr || probeRes.stdout).trim()
    const code = errText.includes('NOT_FOUND')
      ? CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND
      : errText.includes('PATH_OUT_OF_BOUNDS')
        ? CLOUD_COMPUTER_ERROR_CODES.PATH_OUT_OF_BOUNDS
        : CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST
    throw new CloudComputerClientError(code, `Legacy download failed: ${errText}`)
  }
  actor = { ...actor, expectedRevision: probeRes.lock.revision }
  const meta = parseLastJsonLine(probeRes.stdout)
  if (!meta || typeof meta.src !== 'string' || typeof meta.size !== 'number') {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Legacy download probe returned invalid metadata',
    )
  }

  const srcPath = meta.src
  const totalSize = meta.size
  const shouldCleanup = meta.cleanup === true
  const readScript = [
    'import base64, sys',
    'p, off, ln = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])',
    'with open(p, "rb") as f:',
    '  f.seek(off)',
    '  sys.stdout.write(base64.b64encode(f.read(ln)).decode("ascii"))',
  ].join('\n')

  const chunks: Buffer[] = []
  try {
    for (let offset = 0; offset < totalSize; offset += LEGACY_DOWNLOAD_RAW_CHUNK_BYTES) {
      const sliceRes = await options.client.execTerminal(options.target, options.desktopSessionId, {
        ...actor,
        command: `python3 -c ${shellQuote(readScript)} ${shellQuote(srcPath)} ${offset} ${LEGACY_DOWNLOAD_RAW_CHUNK_BYTES}`,
        timeoutMs: 60_000,
      })
      if (sliceRes.exitCode !== 0) {
        throw new CloudComputerClientError(
          CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          `Legacy download read failed: ${(sliceRes.stderr || sliceRes.stdout).trim()}`,
        )
      }
      actor = { ...actor, expectedRevision: sliceRes.lock.revision }
      chunks.push(Buffer.from(sliceRes.stdout.trim(), 'base64'))
    }
  } finally {
    if (shouldCleanup) {
      await options.client
        .execTerminal(options.target, options.desktopSessionId, {
          ...actor,
          command: `rm -f ${shellQuote(srcPath)}`,
          timeoutMs: 10_000,
        })
        .catch(() => undefined)
    }
  }

  const combined = Buffer.concat(chunks)
  const resolvedPath = typeof meta.path === 'string' ? meta.path : options.remotePath
  if (meta.kind === 'directory') {
    return {
      kind: 'directory',
      path: resolvedPath,
      archive: combined,
      transferMode: 'legacy-fallback',
    }
  }
  return {
    kind: 'file',
    path: resolvedPath,
    data: combined,
    mode: typeof meta.mode === 'number' ? meta.mode : 0o644,
    transferMode: 'legacy-fallback',
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

function parseLastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // keep scanning
    }
  }
  return null
}
