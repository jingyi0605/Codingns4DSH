import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  chmod,
  chown,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  statfs,
  symlink,
  utimes,
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { AptTracker } from './apt-tracker.js'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  DaemonHttpError,
  type SnapshotManagedDirectoryEntry,
  type SnapshotManagedFileEntry,
  type SnapshotManifest,
  type SnapshotRecord,
} from './contracts.js'

export interface ManagedRootSpec {
  readonly logicalRoot: string
  readonly hostPath: string
  readonly defaultUid: number
  readonly defaultGid: number
}

export interface SnapshotIndexFile {
  readonly version: 1
  readonly activeSnapshotId: string | null
  readonly snapshots: SnapshotRecord[]
}

interface SignatureCacheEntry {
  readonly sig: string
  readonly sha256: string
  readonly size: number
}

interface SignatureCacheFile {
  readonly version: 1
  readonly entries: Record<string, SignatureCacheEntry>
}

export interface SnapshotEngineOptions {
  readonly storeRoot: string
  readonly aptTracker: AptTracker
  readonly managedRoots?: readonly ManagedRootSpec[]
  readonly minFreeBytes?: number
  readonly checkFreeBytes?: (path: string) => Promise<number>
  readonly beforeJumpRestore?: () => Promise<void>
  readonly afterJumpRestore?: () => Promise<void>
  readonly preserveOwnership?: boolean
}

export const DEFAULT_MIN_FREE_BYTES = 100 * 1024 * 1024 // 100 MiB

export const EXCLUDED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  'Cache',
  'Code Cache',
  'GPUCache',
  'CacheStorage',
  'component_crx_cache',
  'extensions_crx_cache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
])

const CHROMIUM_SINGLETON_NAMES = new Set([
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
])

const SQLITE_KNOWN_NAMES = new Set([
  'Cookies',
  'History',
  'Login Data',
  'Web Data',
  'Favicons',
  'Top Sites',
  'Shortcuts',
  'store.db',
  'conversation-blobs.db',
])

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')

function sha256Buffer(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', rejectPromise)
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })
}

async function atomicWriteFile(filePath: string, bytes: Uint8Array | string, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tempPath = join(dirname(filePath), `.cc-snap-tmp-${randomUUID()}`)
  const handle = await open(tempPath, 'wx', mode)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(tempPath, filePath)
    await chmod(filePath, mode)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function isSqliteFile(filePath: string, size: number): Promise<boolean> {
  const name = basename(filePath)
  if (SQLITE_KNOWN_NAMES.has(name) || /\.(?:db|sqlite|sqlite3)$/i.test(name)) {
    if (size < 16) return false
    const handle = await open(filePath, 'r').catch(() => null)
    if (!handle) return false
    try {
      const buf = Buffer.alloc(16)
      const { bytesRead } = await handle.read(buf, 0, 16, 0)
      return bytesRead === 16 && buf.equals(SQLITE_MAGIC)
    } finally {
      await handle.close().catch(() => undefined)
    }
  }
  return false
}

async function backupSqliteToTemp(sourcePath: string, tempDir: string): Promise<string | null> {
  await mkdir(tempDir, { recursive: true, mode: 0o700 })
  const destPath = join(tempDir, `.cc-sqlite-${randomUUID()}.db`)
  const ok = await new Promise<boolean>((resolvePromise) => {
    const escaped = destPath.replaceAll("'", "''")
    const child = spawn('sqlite3', [sourcePath, `.backup '${escaped}'`], {
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    child.once('error', () => resolvePromise(false))
    child.once('close', (code) => resolvePromise(code === 0))
  })
  if (ok) return destPath
  await rm(destPath, { force: true }).catch(() => undefined)
  return null
}

function isTemporarySnapshotArtifact(name: string): boolean {
  return (
    name.startsWith('.cc-snap-tmp-') ||
    name.startsWith('.cc-restore-') ||
    name.startsWith('.cc-write-') ||
    name.startsWith('.cc-sqlite-')
  )
}

function isSqliteSidecar(name: string): boolean {
  return /(?:^|.)(?:db|sqlite|sqlite3|Cookies|History|Login Data|Web Data)-(?:wal|shm|journal)$/i.test(
    name,
  )
}

function computeManifestEtag(manifest: Omit<SnapshotManifest, 'etag'>): string {
  return sha256Buffer(JSON.stringify(manifest))
}

export class SnapshotEngine {
  private readonly storeRoot: string
  private readonly blobsRoot: string
  private readonly snapshotsRoot: string
  private readonly indexPath: string
  private readonly sigCachePath: string
  private readonly lockFilePath: string
  private readonly aptTracker: AptTracker
  private readonly managedRoots: readonly ManagedRootSpec[]
  private readonly minFreeBytes: number
  private readonly checkFreeBytesOverride?: (path: string) => Promise<number>
  private readonly beforeJumpRestore?: () => Promise<void>
  private readonly afterJumpRestore?: () => Promise<void>
  private readonly preserveOwnership: boolean
  private currentState: 'ready' | 'creating' | 'jumping' | 'deleting' = 'ready'
  private inProcessLocked = false

  constructor(options: SnapshotEngineOptions) {
    this.storeRoot = resolve(options.storeRoot)
    this.blobsRoot = join(this.storeRoot, 'blobs')
    this.snapshotsRoot = join(this.storeRoot, 'snapshots')
    this.indexPath = join(this.snapshotsRoot, 'index.json')
    this.sigCachePath = join(this.storeRoot, '.signature-cache.json')
    this.lockFilePath = join(this.storeRoot, '.op.lock')
    this.aptTracker = options.aptTracker
    this.managedRoots = options.managedRoots ?? [
      { logicalRoot: 'workspace', hostPath: '/workspace', defaultUid: 1000, defaultGid: 1000 },
      { logicalRoot: 'home/box', hostPath: '/home/box', defaultUid: 1000, defaultGid: 1000 },
      { logicalRoot: 'usr/local', hostPath: '/usr/local', defaultUid: 1000, defaultGid: 1000 },
    ]
    this.minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES
    if (options.checkFreeBytes !== undefined) {
      this.checkFreeBytesOverride = options.checkFreeBytes
    }
    if (options.beforeJumpRestore !== undefined) {
      this.beforeJumpRestore = options.beforeJumpRestore
    }
    if (options.afterJumpRestore !== undefined) {
      this.afterJumpRestore = options.afterJumpRestore
    }
    this.preserveOwnership =
      options.preserveOwnership ??
      (typeof process.getuid === 'function' && process.getuid() === 0)
  }

  getState(): 'ready' | 'creating' | 'jumping' | 'deleting' {
    return this.currentState
  }

  async init(): Promise<void> {
    await mkdir(this.blobsRoot, { recursive: true, mode: 0o700 })
    await mkdir(this.snapshotsRoot, { recursive: true, mode: 0o700 })
    await this.cleanupTempArtifacts()
    // Ensure index exists.
    const index = await this.readIndex()
    if (!index) {
      await atomicWriteFile(
        this.indexPath,
        JSON.stringify({ version: 1, activeSnapshotId: null, snapshots: [] }, null, 2) + '\n',
        0o600,
      )
    }
  }

  async getActiveSnapshotId(): Promise<string | null> {
    const index = await this.readIndex()
    return index?.activeSnapshotId ?? null
  }

  async listSnapshots(): Promise<SnapshotRecord[]> {
    const index = await this.readIndex()
    if (!index) return []
    return index.snapshots.map((snap) => ({
      ...snap,
      isActive: snap.id === index.activeSnapshotId,
    }))
  }

  async getManifest(snapId: string): Promise<SnapshotManifest> {
    const filePath = join(this.snapshotsRoot, `${snapId}.json`)
    try {
      const text = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(text) as SnapshotManifest
      if (parsed.version !== 1 || parsed.id !== snapId) {
        throw new Error(`Invalid manifest for ${snapId}`)
      }
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new DaemonHttpError(
          404,
          CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_NOT_FOUND,
          `Snapshot not found: ${snapId}`,
        )
      }
      throw error
    }
  }

  async createSnapshot(input: {
    readonly name: string
    readonly description?: string
    readonly autoPreJump?: boolean
  }): Promise<SnapshotRecord> {
    const name = input.name.trim()
    if (!name || name.length > 80) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Snapshot name must be 1..80 characters',
      )
    }
    return await this.withOperationLock('creating', async () => {
      await this.assertSufficientDiskSpace()
      return await this.createSnapshotLocked({
        name,
        ...(input.description !== undefined ? { description: input.description.slice(0, 500) } : {}),
        autoPreJump: input.autoPreJump ?? false,
      })
    })
  }

  async jumpToSnapshot(snapId: string): Promise<{
    activeSnapshotId: string
    preJumpSnapshotId: string
    restoredFiles: number
    aptReplay: { removed: string[]; installedOffline: string[]; installedOnline: string[] }
  }> {
    return await this.withOperationLock('jumping', async () => {
      await this.assertSufficientDiskSpace()
      const targetManifest = await this.getManifest(snapId)
      await this.preflightVerifyBlobs(targetManifest)

      const priorIndex = (await this.readIndex()) ?? {
        version: 1 as const,
        activeSnapshotId: null,
        snapshots: [],
      }

      // Create automatic pre-jump safety snapshot before modifying any state.
      const preJumpRecord = await this.createSnapshotLocked({
        name: `pre-jump-${targetManifest.name}`.slice(0, 80),
        description: `Automatic safety snapshot before jumping to ${targetManifest.id}`,
        autoPreJump: true,
      })
      const preJumpManifest = await this.getManifest(preJumpRecord.id)

      await this.beforeJumpRestore?.()

      try {
        const restoreResult = await this.applyManifestDiff(targetManifest)
        const aptReplay = await this.aptTracker.replayToPackages(targetManifest.aptPackages)

        const latestIndex = (await this.readIndex()) ?? priorIndex
        await atomicWriteFile(
          this.indexPath,
          JSON.stringify(
            {
              version: 1,
              activeSnapshotId: targetManifest.id,
              snapshots: latestIndex.snapshots,
            },
            null,
            2,
          ) + '\n',
          0o600,
        )

        await this.afterJumpRestore?.()

        return {
          activeSnapshotId: targetManifest.id,
          preJumpSnapshotId: preJumpRecord.id,
          restoredFiles: restoreResult.restoredFiles,
          aptReplay,
        }
      } catch (error) {
        // Automatic rollback to pre-jump snapshot so failed jumps never leave a broken hybrid tree.
        try {
          await this.applyManifestDiff(preJumpManifest)
          await this.aptTracker.replayToPackages(preJumpManifest.aptPackages).catch(() => undefined)
        } finally {
          await this.afterJumpRestore?.().catch(() => undefined)
        }
        throw error
      }
    })
  }

  async deleteSnapshot(snapId: string): Promise<{
    deletedSnapshotId: string
    deletedBlobs: number
    deletedBlobBytes: number
    deletedDebs: string[]
  }> {
    return await this.withOperationLock('deleting', async () => {
      const index = await this.readIndex()
      if (!index || !index.snapshots.some((s) => s.id === snapId)) {
        throw new DaemonHttpError(
          404,
          CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_NOT_FOUND,
          `Snapshot not found: ${snapId}`,
        )
      }

      await rm(join(this.snapshotsRoot, `${snapId}.json`), { force: true })
      const remainingSnapshots = index.snapshots.filter((s) => s.id !== snapId)
      const nextActiveId = index.activeSnapshotId === snapId ? null : index.activeSnapshotId
      await atomicWriteFile(
        this.indexPath,
        JSON.stringify(
          {
            version: 1,
            activeSnapshotId: nextActiveId,
            snapshots: remainingSnapshots,
          },
          null,
          2,
        ) + '\n',
        0o600,
      )

      const remainingManifests: SnapshotManifest[] = []
      const referencedBlobs = new Set<string>()
      for (const snap of remainingSnapshots) {
        const manifest = await this.getManifest(snap.id).catch(() => null)
        if (!manifest) continue
        remainingManifests.push(manifest)
        for (const file of manifest.files) {
          if (file.kind === 'file' && file.sha256) {
            referencedBlobs.add(file.sha256)
          }
        }
      }

      const blobGc = await this.collectUnreferencedBlobs(referencedBlobs)
      const debGc = await this.aptTracker.pruneUnreferencedDebs(remainingManifests)

      return {
        deletedSnapshotId: snapId,
        deletedBlobs: blobGc.deletedBlobs,
        deletedBlobBytes: blobGc.deletedBytes,
        deletedDebs: debGc.deletedFiles,
      }
    })
  }

  private async createSnapshotLocked(input: {
    readonly name: string
    readonly description?: string
    readonly autoPreJump: boolean
  }): Promise<SnapshotRecord> {
    const index = (await this.readIndex()) ?? {
      version: 1 as const,
      activeSnapshotId: null,
      snapshots: [],
    }
    const sigCache = await this.readSignatureCache()
    const nextSigEntries: Record<string, SignatureCacheEntry> = {}
    const files: SnapshotManagedFileEntry[] = []
    const directories: SnapshotManagedDirectoryEntry[] = []
    let logicalBytes = 0
    let addedBlobBytes = 0

    for (const root of this.managedRoots) {
      const rootStat = await lstat(root.hostPath).catch(() => null)
      if (!rootStat || !rootStat.isDirectory()) continue
      await this.scanDirectory(
        root,
        root.hostPath,
        root.logicalRoot,
        files,
        directories,
        sigCache.entries,
        nextSigEntries,
        (bytes) => {
          logicalBytes += bytes
        },
        (bytes) => {
          addedBlobBytes += bytes
        },
      )
    }

    files.sort((a, b) => a.path.localeCompare(b.path))
    directories.sort((a, b) => a.path.localeCompare(b.path))

    const aptPackages = await this.aptTracker.queryInstalledBeyondBaseline()
    const id = `snap_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
    const createdAt = new Date().toISOString()

    const baseManifest: Omit<SnapshotManifest, 'etag'> = {
      version: 1,
      id,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      autoPreJump: input.autoPreJump,
      parentSnapshotId: index.activeSnapshotId,
      createdAt,
      roots: this.managedRoots.map((r) => r.logicalRoot),
      files,
      directories,
      aptPackages,
      fileCount: files.length,
      aptPackageCount: aptPackages.length,
      logicalBytes,
      addedBlobBytes,
    }

    const manifest: SnapshotManifest = {
      ...baseManifest,
      etag: computeManifestEtag(baseManifest),
    }

    await atomicWriteFile(
      join(this.snapshotsRoot, `${id}.json`),
      JSON.stringify(manifest, null, 2) + '\n',
      0o600,
    )

    const nextActiveId = input.autoPreJump ? index.activeSnapshotId : id
    const record: SnapshotRecord = {
      id,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      autoPreJump: input.autoPreJump,
      parentSnapshotId: index.activeSnapshotId,
      createdAt,
      fileCount: files.length,
      aptPackageCount: aptPackages.length,
      logicalBytes,
      addedBlobBytes,
      isActive: nextActiveId === id,
    }

    const updatedSnapshots = [
      ...index.snapshots.map((s) => ({ ...s, isActive: s.id === nextActiveId })),
      record,
    ]
    await atomicWriteFile(
      this.indexPath,
      JSON.stringify(
        {
          version: 1,
          activeSnapshotId: nextActiveId,
          snapshots: updatedSnapshots,
        },
        null,
        2,
      ) + '\n',
      0o600,
    )

    await atomicWriteFile(
      this.sigCachePath,
      JSON.stringify({ version: 1, entries: nextSigEntries }),
      0o600,
    ).catch(() => undefined)

    return record
  }

  private async scanDirectory(
    root: ManagedRootSpec,
    dirPath: string,
    logicalPrefix: string,
    files: SnapshotManagedFileEntry[],
    directories: SnapshotManagedDirectoryEntry[],
    prevSig: Record<string, SignatureCacheEntry>,
    nextSig: Record<string, SignatureCacheEntry>,
    addLogicalBytes: (n: number) => void,
    addAddedBlobBytes: (n: number) => void,
  ): Promise<void> {
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (
        isTemporarySnapshotArtifact(entry.name) ||
        isSqliteSidecar(entry.name) ||
        CHROMIUM_SINGLETON_NAMES.has(entry.name)
      ) {
        continue
      }

      const fullPath = join(dirPath, entry.name)
      const logicalPath = `${logicalPrefix}/${entry.name}`
      const info = await lstat(fullPath).catch(() => null)
      if (!info) continue

      if (info.isSymbolicLink()) {
        const target = await readlink(fullPath)
        files.push({
          path: logicalPath,
          kind: 'symlink',
          size: info.size,
          mode: info.mode & 0o777,
          uid: info.uid,
          gid: info.gid,
          target,
        })
        continue
      }

      if (info.isDirectory()) {
        if (EXCLUDED_DIR_NAMES.has(entry.name)) {
          continue
        }
        directories.push({
          path: logicalPath,
          mode: info.mode & 0o777,
          uid: info.uid,
          gid: info.gid,
        })
        await this.scanDirectory(
          root,
          fullPath,
          logicalPath,
          files,
          directories,
          prevSig,
          nextSig,
          addLogicalBytes,
          addAddedBlobBytes,
        )
        continue
      }

      if (!info.isFile()) {
        // Ignore special files (sockets, FIFOs, device nodes).
        continue
      }

      const sig = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`
      const cached = prevSig[logicalPath]
      if (cached && cached.sig === sig && (await this.blobExists(cached.sha256))) {
        files.push({
          path: logicalPath,
          kind: 'file',
          sha256: cached.sha256,
          size: cached.size,
          mode: info.mode & 0o777,
          uid: info.uid,
          gid: info.gid,
          mtimeMs: info.mtimeMs,
        })
        nextSig[logicalPath] = cached
        addLogicalBytes(cached.size)
        continue
      }

      let sourceForHash = fullPath
      let tempBackupPath: string | null = null
      let size = info.size
      if (await isSqliteFile(fullPath, info.size)) {
        tempBackupPath = await backupSqliteToTemp(fullPath, this.storeRoot)
        if (tempBackupPath) {
          sourceForHash = tempBackupPath
          size = (await stat(tempBackupPath)).size
        }
      }

      try {
        const sha256 = await sha256File(sourceForHash)
        const storedNew = await this.ensureBlobStored(sha256, sourceForHash)
        if (storedNew) addAddedBlobBytes(size)
        addLogicalBytes(size)
        files.push({
          path: logicalPath,
          kind: 'file',
          sha256,
          size,
          mode: info.mode & 0o777,
          uid: info.uid,
          gid: info.gid,
          mtimeMs: info.mtimeMs,
        })
        nextSig[logicalPath] = { sig, sha256, size }
      } finally {
        if (tempBackupPath) {
          await rm(tempBackupPath, { force: true }).catch(() => undefined)
        }
      }
    }
  }

  private async preflightVerifyBlobs(manifest: SnapshotManifest): Promise<void> {
    const checked = new Set<string>()
    for (const entry of manifest.files) {
      if (entry.kind !== 'file' || !entry.sha256) continue
      if (checked.has(entry.sha256)) continue
      const blobPath = this.blobPath(entry.sha256)
      const exists = await stat(blobPath).catch(() => null)
      if (!exists || !exists.isFile()) {
        throw new DaemonHttpError(
          422,
          CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_INTEGRITY_ERROR,
          `Missing blob ${entry.sha256} for ${entry.path}`,
        )
      }
      const actualHash = await sha256File(blobPath)
      if (actualHash !== entry.sha256) {
        throw new DaemonHttpError(
          422,
          CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_INTEGRITY_ERROR,
          `Corrupted blob ${entry.sha256} for ${entry.path}`,
        )
      }
      checked.add(entry.sha256)
    }
  }

  private async applyManifestDiff(
    manifest: SnapshotManifest,
  ): Promise<{ restoredFiles: number }> {
    const targetFiles = new Map(manifest.files.map((f) => [f.path, f]))
    const targetDirs = new Map((manifest.directories ?? []).map((d) => [d.path, d]))
    let restoredFiles = 0

    // Step 1: Delete managed files/symlinks not present in target manifest while preserving excluded directories.
    for (const root of this.managedRoots) {
      const rootStat = await lstat(root.hostPath).catch(() => null)
      if (!rootStat || !rootStat.isDirectory()) continue
      await this.pruneManagedTree(root.hostPath, root.logicalRoot, targetFiles, targetDirs)
    }

    // Step 2: Recreate target directories with original mode and ownership.
    for (const dirEntry of manifest.directories ?? []) {
      const targetPath = this.resolveManagedHostPath(dirEntry.path)
      await mkdir(targetPath, { recursive: true, mode: dirEntry.mode || 0o755 })
      await chmod(targetPath, dirEntry.mode || 0o755).catch(() => undefined)
      if (this.preserveOwnership) {
        await chown(targetPath, dirEntry.uid, dirEntry.gid).catch(() => undefined)
      }
    }

    // Step 3: Atomically restore files and symlinks that differ or are missing.
    for (const entry of manifest.files) {
      const targetPath = this.resolveManagedHostPath(entry.path)
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o755 })

      if (entry.kind === 'symlink' && entry.target !== undefined) {
        const existingInfo = await lstat(targetPath).catch(() => null)
        if (existingInfo?.isSymbolicLink()) {
          const existingTarget = await readlink(targetPath).catch(() => null)
          if (existingTarget === entry.target) continue
        }
        if (existingInfo?.isDirectory()) {
          await rm(targetPath, { recursive: true, force: true })
        }
        const tempLink = join(dirname(targetPath), `.cc-restore-${randomUUID()}`)
        await symlink(entry.target, tempLink)
        try {
          if (this.preserveOwnership) {
            const { lchown } = await import('node:fs/promises')
            await lchown(tempLink, entry.uid, entry.gid).catch(() => undefined)
          }
          await rename(tempLink, targetPath)
        } catch (error) {
          await rm(tempLink, { force: true }).catch(() => undefined)
          throw error
        }
        restoredFiles += 1
        continue
      }

      if (entry.kind === 'file' && entry.sha256) {
        const existingInfo = await lstat(targetPath).catch(() => null)
        if (existingInfo?.isFile()) {
          const currentHash = await sha256File(targetPath).catch(() => null)
          if (currentHash === entry.sha256) {
            await chmod(targetPath, entry.mode || 0o644).catch(() => undefined)
            if (this.preserveOwnership) {
              await chown(targetPath, entry.uid, entry.gid).catch(() => undefined)
            }
            continue
          }
        } else if (existingInfo?.isDirectory()) {
          await rm(targetPath, { recursive: true, force: true })
        }

        const blobPath = this.blobPath(entry.sha256)
        const tempFile = join(dirname(targetPath), `.cc-restore-${randomUUID()}`)
        await copyFile(blobPath, tempFile)
        try {
          await chmod(tempFile, entry.mode || 0o644)
          if (this.preserveOwnership) {
            await chown(tempFile, entry.uid, entry.gid)
          }
          if (entry.mtimeMs !== undefined) {
            const mtime = new Date(entry.mtimeMs)
            await utimes(tempFile, mtime, mtime).catch(() => undefined)
          }
          await rename(tempFile, targetPath)
        } catch (error) {
          await rm(tempFile, { force: true }).catch(() => undefined)
          throw error
        }
        restoredFiles += 1
      }
    }

    // Step 4: Clean Chromium Singleton* lock files under home/box so browser launches cleanly post-jump.
    const boxHomeRoot = this.managedRoots.find((r) => r.logicalRoot === 'home/box')?.hostPath
    if (boxHomeRoot) {
      await this.cleanChromiumSingletons(boxHomeRoot)
    }

    return { restoredFiles }
  }

  private async pruneManagedTree(
    dirPath: string,
    logicalPrefix: string,
    targetFiles: ReadonlyMap<string, SnapshotManagedFileEntry>,
    targetDirs: ReadonlyMap<string, SnapshotManagedDirectoryEntry>,
  ): Promise<boolean> {
    let containsExcluded = false
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name)
      const logicalPath = `${logicalPrefix}/${entry.name}`
      const info = await lstat(fullPath).catch(() => null)
      if (!info) continue

      if (info.isDirectory() && !info.isSymbolicLink()) {
        if (EXCLUDED_DIR_NAMES.has(entry.name)) {
          // Never touch or delete excluded directories (node_modules, .git, Cache, etc.).
          containsExcluded = true
          continue
        }
        const childHadExcluded = await this.pruneManagedTree(
          fullPath,
          logicalPath,
          targetFiles,
          targetDirs,
        )
        if (childHadExcluded) {
          containsExcluded = true
        } else if (!targetDirs.has(logicalPath)) {
          const remaining = await readdir(fullPath).catch(() => [])
          if (remaining.length === 0) {
            await rm(fullPath, { recursive: true, force: true })
          }
        }
        continue
      }

      if (info.isFile() || info.isSymbolicLink()) {
        if (CHROMIUM_SINGLETON_NAMES.has(entry.name) || isSqliteSidecar(entry.name)) {
          await rm(fullPath, { force: true })
          continue
        }
        if (!targetFiles.has(logicalPath)) {
          await rm(fullPath, { force: true })
        }
      }
    }
    return containsExcluded
  }

  private async cleanChromiumSingletons(homeDir: string): Promise<void> {
    const entries = await readdir(homeDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isDirectory() && /^chrome-profile/.test(entry.name)) {
        for (const lockName of CHROMIUM_SINGLETON_NAMES) {
          await rm(join(homeDir, entry.name, lockName), { force: true }).catch(() => undefined)
        }
      }
    }
  }

  private resolveManagedHostPath(logicalPath: string): string {
    for (const root of this.managedRoots) {
      if (logicalPath === root.logicalRoot) return resolve(root.hostPath)
      if (logicalPath.startsWith(`${root.logicalRoot}/`)) {
        const sub = logicalPath.slice(root.logicalRoot.length + 1)
        const target = resolve(root.hostPath, sub)
        const rel = relative(resolve(root.hostPath), target)
        if (rel === '..' || rel.startsWith(`..${sep}`)) break
        return target
      }
    }
    throw new DaemonHttpError(
      400,
      CLOUD_COMPUTER_ERROR_CODES.PATH_OUT_OF_BOUNDS,
      `Managed snapshot path outside allowed roots: ${logicalPath}`,
    )
  }

  private blobPath(sha256: string): string {
    return join(this.blobsRoot, sha256.slice(0, 2), sha256)
  }

  private async blobExists(sha256: string): Promise<boolean> {
    const info = await stat(this.blobPath(sha256)).catch(() => null)
    return Boolean(info && info.isFile())
  }

  private async ensureBlobStored(sha256: string, sourceFilePath: string): Promise<boolean> {
    const dest = this.blobPath(sha256)
    if (await this.blobExists(sha256)) return false
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    const tempDest = join(dirname(dest), `.cc-snap-tmp-${randomUUID()}`)
    await copyFile(sourceFilePath, tempDest)
    try {
      await chmod(tempDest, 0o600)
      await rename(tempDest, dest)
      return true
    } catch (error) {
      await rm(tempDest, { force: true }).catch(() => undefined)
      if (await this.blobExists(sha256)) return false
      throw error
    }
  }

  private async collectUnreferencedBlobs(
    referencedBlobs: ReadonlySet<string>,
  ): Promise<{ deletedBlobs: number; deletedBytes: number }> {
    let deletedBlobs = 0
    let deletedBytes = 0
    const prefixes = await readdir(this.blobsRoot, { withFileTypes: true }).catch(() => [])
    for (const prefixEntry of prefixes) {
      if (!prefixEntry.isDirectory()) continue
      const prefixDir = join(this.blobsRoot, prefixEntry.name)
      const blobEntries = await readdir(prefixDir, { withFileTypes: true }).catch(() => [])
      for (const blobEntry of blobEntries) {
        if (!blobEntry.isFile()) continue
        if (!/^[a-f0-9]{64}$/.test(blobEntry.name)) continue
        if (referencedBlobs.has(blobEntry.name)) continue
        const fullPath = join(prefixDir, blobEntry.name)
        const info = await stat(fullPath).catch(() => null)
        await rm(fullPath, { force: true })
        deletedBlobs += 1
        deletedBytes += info?.size ?? 0
      }
    }
    return { deletedBlobs, deletedBytes }
  }

  private async assertSufficientDiskSpace(): Promise<void> {
    const freeBytes = await this.getFreeBytes()
    if (freeBytes < this.minFreeBytes) {
      throw new DaemonHttpError(
        507,
        CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_DISK_LOW,
        `Insufficient disk space in ${this.storeRoot}: ${freeBytes} bytes free, need at least ${this.minFreeBytes}`,
      )
    }
  }

  async getDiskSpace(): Promise<{ freeBytes: number; totalBytes: number }> {
    if (this.checkFreeBytesOverride) {
      const freeBytes = await this.checkFreeBytesOverride(this.storeRoot)
      return { freeBytes, totalBytes: Math.max(freeBytes, this.minFreeBytes * 4) }
    }
    const info = await statfs(this.storeRoot)
    return {
      freeBytes: Number(info.bavail) * Number(info.bsize),
      totalBytes: Number(info.blocks) * Number(info.bsize),
    }
  }

  private async getFreeBytes(): Promise<number> {
    if (this.checkFreeBytesOverride) {
      return await this.checkFreeBytesOverride(this.storeRoot)
    }
    const info = await statfs(this.storeRoot)
    return Number(info.bavail) * Number(info.bsize)
  }

  private async withOperationLock<T>(
    state: 'creating' | 'jumping' | 'deleting',
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.inProcessLocked) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_BUSY,
        `Snapshot operation already in progress (${this.currentState})`,
      )
    }

    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      await mkdir(this.storeRoot, { recursive: true, mode: 0o700 })
      handle = await open(this.lockFilePath, 'wx', 0o600)
      await handle.writeFile(JSON.stringify({ pid: process.pid, state, at: new Date().toISOString() }))
      await handle.close()
      handle = null
    } catch (error) {
      await handle?.close().catch(() => undefined)
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new DaemonHttpError(
          409,
          CLOUD_COMPUTER_ERROR_CODES.SNAPSHOT_BUSY,
          'Snapshot operation lock (.op.lock) is currently held',
        )
      }
      throw error
    }

    this.inProcessLocked = true
    this.currentState = state
    try {
      return await fn()
    } finally {
      this.inProcessLocked = false
      this.currentState = 'ready'
      await rm(this.lockFilePath, { force: true }).catch(() => undefined)
    }
  }

  private async readIndex(): Promise<SnapshotIndexFile | null> {
    try {
      const text = await readFile(this.indexPath, 'utf8')
      const parsed = JSON.parse(text) as SnapshotIndexFile
      if (parsed.version !== 1 || !Array.isArray(parsed.snapshots)) return null
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  private async readSignatureCache(): Promise<SignatureCacheFile> {
    try {
      const text = await readFile(this.sigCachePath, 'utf8')
      const parsed = JSON.parse(text) as SignatureCacheFile
      if (parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        return parsed
      }
    } catch {
      // Ignore missing or corrupt signature cache.
    }
    return { version: 1, entries: {} }
  }

  private async cleanupTempArtifacts(): Promise<void> {
    await rm(this.lockFilePath, { force: true }).catch(() => undefined)
    for (const dir of [this.storeRoot, this.snapshotsRoot]) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (isTemporarySnapshotArtifact(entry.name)) {
          await rm(join(dir, entry.name), { recursive: true, force: true }).catch(() => undefined)
        }
      }
    }
  }
}
