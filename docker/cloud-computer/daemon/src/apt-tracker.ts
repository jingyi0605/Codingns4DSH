import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SnapshotAptPackageEntry, SnapshotManifest } from './contracts.js'

export interface CommandResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

export type AptCommandRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number },
) => Promise<CommandResult>

export interface AptTrackerOptions {
  readonly storeRoot: string
  readonly baselinePath?: string
  readonly runCommand?: AptCommandRunner
}

export interface InstalledDebInfo {
  readonly name: string
  readonly version: string
  readonly arch: string
}

export const APT_TOOL_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/root',
  DEBIAN_FRONTEND: 'noninteractive',
  LANG: 'C.UTF-8',
}

function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env ?? APT_TOOL_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    if (options.timeoutMs) {
      timer = setTimeout(() => child.kill('SIGTERM'), options.timeoutMs)
      timer.unref()
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

export function debFileNameForPackage(name: string, version: string, arch = 'amd64'): string {
  return `${name}_${version.replace(/:/g, '%3a')}_${arch}.deb`
}

export function parseDebFilename(
  filename: string,
): { readonly name: string; readonly version: string; readonly arch: string } | null {
  const match = /^([^_]+)_([^_]+)_([^_]+)\.deb$/.exec(filename)
  if (!match) return null
  return {
    name: match[1]!,
    version: match[2]!.replace(/%3a/gi, ':'),
    arch: match[3]!,
  }
}

export function parseDpkgQueryOutput(text: string): InstalledDebInfo[] {
  const result: InstalledDebInfo[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const [status, name, version, arch] = line.split('\t')
    if (name && version && status?.[1] && !'nc'.includes(status[1])) {
      result.push({ name, version, arch: arch || 'all' })
    }
  }
  return result
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tempPath = join(dirname(filePath), `.apt-tmp-${randomUUID()}`)
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(tempPath, filePath)
    await chmod(filePath, 0o600)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export class AptTracker {
  private readonly storeRoot: string
  private readonly aptRoot: string
  private readonly archivesDir: string
  private readonly currentPath: string
  private readonly baselinePath: string
  private readonly runCommand: AptCommandRunner

  constructor(options: AptTrackerOptions) {
    this.storeRoot = options.storeRoot
    this.aptRoot = join(this.storeRoot, 'apt')
    this.archivesDir = join(this.aptRoot, 'archives')
    this.currentPath = join(this.aptRoot, 'current.json')
    this.baselinePath = options.baselinePath ?? '/usr/share/cloud-computer/apt-baseline'
    this.runCommand = options.runCommand ?? defaultCommandRunner
  }

  getArchivesDir(): string {
    return this.archivesDir
  }

  async readBaseline(): Promise<Set<string>> {
    try {
      const text = await readFile(this.baselinePath, 'utf8')
      return new Set(
        text
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return new Set()
      }
      throw error
    }
  }

  async queryInstalledBeyondBaseline(): Promise<SnapshotAptPackageEntry[]> {
    const baseline = await this.readBaseline()
    const query = await this.runCommand(
      'dpkg-query',
      ['-W', '-f=${db:Status-Abbrev}\t${Package}\t${Version}\t${Architecture}\n'],
      { timeoutMs: 15_000 },
    ).catch(() => ({ code: 1, stdout: '', stderr: '' }))

    if (query.code !== 0) {
      // Fallback to current.json if dpkg-query is unavailable (e.g., non-Debian test host).
      return await this.readRecordedCurrent()
    }

    const installed = parseDpkgQueryOutput(query.stdout)
    const archiveFiles = new Set(await readdir(this.archivesDir).catch(() => []))

    const entries: SnapshotAptPackageEntry[] = []
    for (const pkg of installed) {
      if (baseline.has(pkg.name)) continue
      const expectedDeb = debFileNameForPackage(pkg.name, pkg.version, pkg.arch)
      const matchedDeb = archiveFiles.has(expectedDeb)
        ? expectedDeb
        : [...archiveFiles].find((file) => {
            const parsed = parseDebFilename(file)
            return parsed && parsed.name === pkg.name && parsed.version === pkg.version
          })
      entries.push({
        name: pkg.name,
        version: pkg.version,
        arch: pkg.arch,
        ...(matchedDeb ? { debFilename: matchedDeb } : {}),
      })
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))
    return entries
  }

  async recordCurrentPackages(): Promise<SnapshotAptPackageEntry[]> {
    const packages = await this.queryInstalledBeyondBaseline()
    await atomicWriteJson(this.currentPath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      packages,
    })
    return packages
  }

  async readRecordedCurrent(): Promise<SnapshotAptPackageEntry[]> {
    try {
      const raw = await readFile(this.currentPath, 'utf8')
      const parsed = JSON.parse(raw) as { packages?: SnapshotAptPackageEntry[] }
      return Array.isArray(parsed.packages) ? parsed.packages : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  async replayToPackages(
    targetPackages: readonly SnapshotAptPackageEntry[],
  ): Promise<{ removed: string[]; installedOffline: string[]; installedOnline: string[] }> {
    const current = await this.queryInstalledBeyondBaseline()
    const targetByName = new Map(targetPackages.map((pkg) => [pkg.name, pkg]))
    const currentByName = new Map(current.map((pkg) => [pkg.name, pkg]))

    const toRemove = current
      .filter((pkg) => {
        const target = targetByName.get(pkg.name)
        return !target || target.version !== pkg.version
      })
      .map((pkg) => pkg.name)

    const toInstall = targetPackages.filter((pkg) => {
      const existing = currentByName.get(pkg.name)
      return !existing || existing.version !== pkg.version
    })

    if (toRemove.length > 0) {
      const removeRes = await this.runCommand(
        'apt-get',
        ['remove', '-y', '--purge', ...toRemove],
        { timeoutMs: 180_000 },
      )
      if (removeRes.code !== 0) {
        throw new Error(
          `apt-get remove failed (${removeRes.code}): ${removeRes.stderr || removeRes.stdout}`,
        )
      }
      await this.runCommand('apt-get', ['autoremove', '-y'], { timeoutMs: 180_000 }).catch(
        () => undefined,
      )
    }

    const installedOffline: string[] = []
    const installedOnline: string[] = []

    if (toInstall.length > 0) {
      const archiveFiles = new Set(await readdir(this.archivesDir).catch(() => []))
      const localDebPaths: string[] = []
      const onlineSpecs: string[] = []

      for (const pkg of toInstall) {
        const candidateDeb =
          pkg.debFilename && archiveFiles.has(pkg.debFilename)
            ? pkg.debFilename
            : debFileNameForPackage(pkg.name, pkg.version, pkg.arch ?? 'amd64')
        const foundDeb = archiveFiles.has(candidateDeb)
          ? candidateDeb
          : [...archiveFiles].find((file) => {
              const parsed = parseDebFilename(file)
              return parsed && parsed.name === pkg.name && parsed.version === pkg.version
            })
        if (foundDeb) {
          localDebPaths.push(join(this.archivesDir, foundDeb))
          installedOffline.push(pkg.name)
        } else {
          onlineSpecs.push(pkg.version ? `${pkg.name}=${pkg.version}` : pkg.name)
          installedOnline.push(pkg.name)
        }
      }

      if (localDebPaths.length > 0) {
        const dpkgRes = await this.runCommand('dpkg', ['-i', ...localDebPaths], {
          timeoutMs: 180_000,
        })
        if (dpkgRes.code !== 0) {
          // Try fixing dependencies using cached archives only before failing or going online.
          const fixRes = await this.runCommand(
            'apt-get',
            [
              'install',
              '-y',
              '-f',
              '--no-download',
              '-o',
              `Dir::Cache::Archives=${this.archivesDir}/`,
            ],
            { timeoutMs: 180_000 },
          )
          if (fixRes.code !== 0) {
            throw new Error(
              `Offline .deb replay failed (${dpkgRes.code}): ${dpkgRes.stderr || fixRes.stderr}`,
            )
          }
        }
      }

      if (onlineSpecs.length > 0) {
        await this.runCommand('apt-get', ['update'], { timeoutMs: 180_000 })
        const installRes = await this.runCommand(
          'apt-get',
          [
            'install',
            '-y',
            '--allow-downgrades',
            '-o',
            `Dir::Cache::Archives=${this.archivesDir}/`,
            ...onlineSpecs,
          ],
          { timeoutMs: 300_000 },
        )
        if (installRes.code !== 0) {
          throw new Error(
            `Online apt-get replay failed (${installRes.code}): ${installRes.stderr || installRes.stdout}`,
          )
        }
      }
    }

    await atomicWriteJson(this.currentPath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      packages: [...targetPackages],
    })

    return { removed: toRemove, installedOffline, installedOnline }
  }

  async pruneUnreferencedDebs(remainingManifests: readonly SnapshotManifest[]): Promise<{
    deletedFiles: string[]
    deletedBytes: number
  }> {
    const referencedDebs = new Set<string>()
    for (const manifest of remainingManifests) {
      for (const pkg of manifest.aptPackages) {
        if (pkg.debFilename) referencedDebs.add(pkg.debFilename)
        if (pkg.arch) {
          referencedDebs.add(debFileNameForPackage(pkg.name, pkg.version, pkg.arch))
        }
      }
    }

    // Keep packages currently recorded as installed on the active system too.
    const current = await this.readRecordedCurrent().catch(() => [])
    for (const pkg of current) {
      if (pkg.debFilename) referencedDebs.add(pkg.debFilename)
      if (pkg.arch) {
        referencedDebs.add(debFileNameForPackage(pkg.name, pkg.version, pkg.arch))
      }
    }

    const entries = await readdir(this.archivesDir, { withFileTypes: true }).catch(() => [])
    const deletedFiles: string[] = []
    let deletedBytes = 0

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.deb')) continue
      if (referencedDebs.has(entry.name)) continue
      const fullPath = join(this.archivesDir, entry.name)
      const info = await stat(fullPath).catch(() => null)
      await rm(fullPath, { force: true })
      deletedFiles.push(entry.name)
      deletedBytes += info?.size ?? 0
    }

    return { deletedFiles, deletedBytes }
  }
}
