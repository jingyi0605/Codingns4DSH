import {
  chmod,
  lchown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gunzip, gzip } from 'node:zlib'
import { promisify } from 'node:util'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

export const DEFAULT_ARCHIVE_MAX_FILES = 20_000
export const DEFAULT_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024
const TAR_BLOCK_SIZE = 512

export interface PackDirectoryOptions {
  readonly exclude?: readonly string[]
  readonly maxFiles?: number
  readonly maxTotalBytes?: number
  readonly signal?: AbortSignal
}

export interface PackDirectoryResult {
  readonly archive: Buffer
  readonly filesPacked: number
  readonly totalBytes: number
}

export interface ExtractArchiveOptions {
  readonly chownUid?: number
  readonly chownGid?: number
  readonly maxFiles?: number
  readonly maxTotalBytes?: number
  readonly signal?: AbortSignal
}

export interface ExtractArchiveResult {
  readonly filesExtracted: number
  readonly bytesExtracted: number
}

/**
 * Packs a directory into a standard POSIX ustar + PAX tar.gz buffer.
 * Works identically across macOS, Windows, and Linux without spawning external `tar`.
 */
export async function packDirectoryToTarGz(
  rootDir: string,
  options: PackDirectoryOptions = {},
): Promise<PackDirectoryResult> {
  const maxFiles = options.maxFiles ?? DEFAULT_ARCHIVE_MAX_FILES
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_ARCHIVE_MAX_BYTES
  const excludeMatchers = compileExcludePatterns(options.exclude)
  const rootReal = await realpath(rootDir)

  const blocks: Buffer[] = []
  let filesPacked = 0
  let totalBytes = 0

  const walk = async (currentDir: string, relDir: string): Promise<void> => {
    options.signal?.throwIfAborted()
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      options.signal?.throwIfAborted()
      const relPosix = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (isExcluded(relPosix, excludeMatchers)) continue

      const fullPath = join(currentDir, entry.name)
      const info = await lstat(fullPath)
      const mtimeSec = Math.max(0, Math.floor(info.mtimeMs / 1000))

      if (info.isDirectory()) {
        const dirTarPath = `${relPosix}/`
        blocks.push(...encodeTarEntry({
          path: dirTarPath,
          typeflag: '5',
          mode: 0o755,
          size: 0,
          mtimeSec,
        }))
        await walk(fullPath, relPosix)
        continue
      }

      if (info.isFile()) {
        filesPacked += 1
        if (filesPacked > maxFiles) {
          throw new Error(`Archive exceeds maximum file count (${maxFiles})`)
        }
        totalBytes += info.size
        if (totalBytes > maxTotalBytes) {
          throw new Error(`Archive exceeds maximum total size (${maxTotalBytes} bytes)`)
        }
        const data = await readFile(fullPath)
        const mode = (info.mode & 0o111) !== 0 ? 0o755 : 0o644
        blocks.push(...encodeTarEntry({
          path: relPosix,
          typeflag: '0',
          mode,
          size: data.length,
          mtimeSec,
          data,
        }))
        continue
      }

      if (info.isSymbolicLink()) {
        const rawTarget = await readlink(fullPath)
        const normalizedTarget = rawTarget.replace(/\\/gu, '/')
        if (isAbsolute(rawTarget) || /^[A-Za-z]:/u.test(normalizedTarget)) {
          // Skip host-absolute symlinks to avoid escaping the target directory.
          continue
        }
        const resolvedTarget = resolve(dirname(fullPath), rawTarget)
        const relTarget = relative(rootReal, resolvedTarget)
        if (relTarget === '..' || relTarget.startsWith(`..${sep}`) || isAbsolute(relTarget)) {
          // Skip symlinks pointing outside the source directory root.
          continue
        }
        filesPacked += 1
        if (filesPacked > maxFiles) {
          throw new Error(`Archive exceeds maximum file count (${maxFiles})`)
        }
        blocks.push(...encodeTarEntry({
          path: relPosix,
          typeflag: '2',
          mode: 0o777,
          size: 0,
          mtimeSec,
          linkname: normalizedTarget,
        }))
      }
    }
  }

  await walk(rootReal, '')
  blocks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2))
  const tarBuffer = Buffer.concat(blocks)
  const archive = await gzipAsync(tarBuffer, { level: 6 })
  return {
    archive,
    filesPacked,
    totalBytes,
  }
}

/**
 * Safely extracts a tar.gz buffer into `targetDir`, validating all paths and symlinks
 * against traversal escapes and enforcing file count / unpacked byte limits.
 */
export async function extractTarGzToDirectory(
  archive: Buffer,
  targetDir: string,
  options: ExtractArchiveOptions = {},
): Promise<ExtractArchiveResult> {
  const maxFiles = options.maxFiles ?? DEFAULT_ARCHIVE_MAX_FILES
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_ARCHIVE_MAX_BYTES
  const shouldChown =
    options.chownUid !== undefined &&
    options.chownGid !== undefined &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0

  options.signal?.throwIfAborted()
  const tarBuffer = await gunzipAsync(archive, {
    maxOutputLength: maxTotalBytes + 64 * 1024 * 1024,
  })

  await mkdirWithChown(targetDir, undefined, shouldChown ? options.chownUid : undefined, shouldChown ? options.chownGid : undefined)
  const targetReal = await realpath(targetDir)

  let offset = 0
  let filesExtracted = 0
  let bytesExtracted = 0
  let nextPax: Record<string, string> | null = null
  let nextGnuLongName: string | null = null
  let nextGnuLongLink: string | null = null

  while (offset + TAR_BLOCK_SIZE <= tarBuffer.length) {
    options.signal?.throwIfAborted()
    const header = tarBuffer.subarray(offset, offset + TAR_BLOCK_SIZE)
    if (isAllZeroBlock(header)) {
      break
    }
    verifyTarChecksum(header)

    const rawName = readNullTerminatedUtf8(header.subarray(0, 100))
    const rawPrefix = readNullTerminatedUtf8(header.subarray(345, 500))
    const mode = parseTarOctal(header.subarray(100, 108))
    const headerSize = parseTarNumber(header.subarray(124, 136))
    const typeByte = header[156] ?? 0
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
    const rawLinkname = readNullTerminatedUtf8(header.subarray(157, 257))

    offset += TAR_BLOCK_SIZE

    const paxSize = nextPax?.size !== undefined ? Number(nextPax.size) : undefined
    const size = paxSize !== undefined && Number.isFinite(paxSize) && paxSize >= 0 ? paxSize : headerSize
    if (size < 0 || offset + size > tarBuffer.length) {
      throw new Error('Truncated tar archive entry')
    }
    const content = tarBuffer.subarray(offset, offset + size)
    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE
    offset += paddedSize

    if (typeflag === 'x') {
      nextPax = parsePaxHeaders(content)
      continue
    }
    if (typeflag === 'g') {
      continue
    }
    if (typeflag === 'L') {
      nextGnuLongName = content.toString('utf8').replace(/\0+$/u, '')
      continue
    }
    if (typeflag === 'K') {
      nextGnuLongLink = content.toString('utf8').replace(/\0+$/u, '')
      continue
    }

    const baseName = rawPrefix !== '' ? `${rawPrefix}/${rawName}` : rawName
    const entryPath = nextPax?.path ?? nextGnuLongName ?? baseName
    const linkTarget = nextPax?.linkpath ?? nextGnuLongLink ?? rawLinkname
    nextPax = null
    nextGnuLongName = null
    nextGnuLongLink = null

    const cleanRel = sanitizeArchivePath(entryPath, typeflag === '5')
    if (cleanRel === null) continue

    const destPath = resolve(targetReal, ...cleanRel.split('/'))
    assertInsideRoot(targetReal, destPath, entryPath)

    if (typeflag === '5') {
      await ensureSafeAncestors(targetReal, destPath, entryPath)
      await mkdirWithChown(
        destPath,
        targetReal,
        shouldChown ? options.chownUid : undefined,
        shouldChown ? options.chownGid : undefined,
      )
      continue
    }

    if (typeflag === '0') {
      filesExtracted += 1
      if (filesExtracted > maxFiles) {
        throw new Error(`Archive exceeds maximum file count (${maxFiles})`)
      }
      bytesExtracted += content.length
      if (bytesExtracted > maxTotalBytes) {
        throw new Error(`Archive exceeds maximum unpacked size (${maxTotalBytes} bytes)`)
      }

      const parentDir = dirname(destPath)
      await ensureSafeAncestors(targetReal, parentDir, entryPath)
      await mkdirWithChown(
        parentDir,
        targetReal,
        shouldChown ? options.chownUid : undefined,
        shouldChown ? options.chownGid : undefined,
      )
      await ensureTargetNotSymlinkEscape(targetReal, destPath, entryPath)

      const sanitizedMode = (mode & 0o111) !== 0 ? 0o755 : 0o644
      const handle = await open(destPath, 'w', sanitizedMode)
      try {
        await handle.writeFile(content)
      } finally {
        await handle.close()
      }
      if (process.platform !== 'win32') {
        await chmod(destPath, sanitizedMode).catch(() => undefined)
      }
      if (shouldChown) {
        await lchown(destPath, options.chownUid!, options.chownGid!)
      }
      continue
    }

    if (typeflag === '2') {
      const normalizedLink = linkTarget.replace(/\\/gu, '/')
      if (
        normalizedLink === '' ||
        normalizedLink.includes('\0') ||
        isAbsolute(normalizedLink) ||
        /^[A-Za-z]:/u.test(normalizedLink)
      ) {
        throw new Error(`Archive symlink escapes target directory: ${entryPath}`)
      }
      const resolvedLinkDest = resolve(dirname(destPath), normalizedLink)
      assertInsideRoot(targetReal, resolvedLinkDest, entryPath)

      filesExtracted += 1
      if (filesExtracted > maxFiles) {
        throw new Error(`Archive exceeds maximum file count (${maxFiles})`)
      }
      const parentDir = dirname(destPath)
      await ensureSafeAncestors(targetReal, parentDir, entryPath)
      await mkdirWithChown(
        parentDir,
        targetReal,
        shouldChown ? options.chownUid : undefined,
        shouldChown ? options.chownGid : undefined,
      )
      await rm(destPath, { force: true }).catch(() => undefined)
      await symlink(normalizedLink, destPath)
      if (shouldChown) {
        await lchown(destPath, options.chownUid!, options.chownGid!).catch(() => undefined)
      }
      continue
    }
  }

  return {
    filesExtracted,
    bytesExtracted,
  }
}

interface TarEntrySpec {
  readonly path: string
  readonly typeflag: '0' | '2' | '5'
  readonly mode: number
  readonly size: number
  readonly mtimeSec: number
  readonly linkname?: string
  readonly data?: Buffer
}

function encodeTarEntry(spec: TarEntrySpec): Buffer[] {
  const out: Buffer[] = []
  const paxRecords: Buffer[] = []

  const pathBytes = Buffer.from(spec.path, 'utf8')
  const needsPaxPath = pathBytes.length > 100 || !isAscii(spec.path)
  if (needsPaxPath) {
    paxRecords.push(encodePaxRecord('path', spec.path))
  }

  const linkname = spec.linkname ?? ''
  const linkBytes = Buffer.from(linkname, 'utf8')
  const needsPaxLink = linkname !== '' && (linkBytes.length > 100 || !isAscii(linkname))
  if (needsPaxLink) {
    paxRecords.push(encodePaxRecord('linkpath', linkname))
  }

  if (spec.size > 0o77777777777) {
    paxRecords.push(encodePaxRecord('size', String(spec.size)))
  }

  if (paxRecords.length > 0) {
    const paxBody = Buffer.concat(paxRecords)
    const paxName = truncateAsciiPath(`PaxHeaders/${spec.path}`, 100)
    out.push(buildTarHeader({
      name: paxName,
      mode: 0o644,
      size: paxBody.length,
      mtimeSec: spec.mtimeSec,
      typeflag: 'x',
      linkname: '',
    }))
    out.push(padTarData(paxBody))
  }

  const headerName = needsPaxPath ? truncateAsciiPath(spec.path, 100) : spec.path
  const headerLink = needsPaxLink ? truncateAsciiPath(linkname, 100) : linkname
  out.push(buildTarHeader({
    name: headerName,
    mode: spec.mode,
    size: spec.size > 0o77777777777 ? 0 : spec.size,
    mtimeSec: spec.mtimeSec,
    typeflag: spec.typeflag,
    linkname: headerLink,
  }))

  if (spec.data && spec.data.length > 0) {
    out.push(padTarData(spec.data))
  }

  return out
}

function buildTarHeader(fields: {
  readonly name: string
  readonly mode: number
  readonly size: number
  readonly mtimeSec: number
  readonly typeflag: string
  readonly linkname: string
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0)
  writeUtf8Field(header, 0, 100, fields.name)
  writeOctalField(header, 100, 8, fields.mode)
  writeOctalField(header, 108, 8, 0)
  writeOctalField(header, 116, 8, 0)
  writeOctalField(header, 124, 12, fields.size)
  writeOctalField(header, 136, 12, fields.mtimeSec)
  header.fill(0x20, 148, 156)
  header[156] = fields.typeflag.charCodeAt(0)
  writeUtf8Field(header, 157, 100, fields.linkname)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  writeOctalField(header, 329, 8, 0)
  writeOctalField(header, 337, 8, 0)

  let sum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    sum += header[i]!
  }
  const chksum = sum.toString(8).padStart(6, '0')
  header.write(`${chksum}\0 `, 148, 8, 'ascii')
  return header
}

function encodePaxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8')
  let totalLen = body.length + 1
  while (String(totalLen).length + body.length !== totalLen) {
    totalLen = String(totalLen).length + body.length
  }
  return Buffer.concat([Buffer.from(String(totalLen), 'ascii'), body])
}

function parsePaxHeaders(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let pos = 0
  while (pos < buf.length) {
    const spaceIdx = buf.indexOf(0x20, pos)
    if (spaceIdx === -1) break
    const len = Number.parseInt(buf.subarray(pos, spaceIdx).toString('ascii'), 10)
    if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) break
    const record = buf.subarray(spaceIdx + 1, pos + len - 1).toString('utf8')
    const eqIdx = record.indexOf('=')
    if (eqIdx > 0) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1)
    }
    pos += len
  }
  return out
}

function padTarData(data: Buffer): Buffer {
  const rem = data.length % TAR_BLOCK_SIZE
  if (rem === 0) return data
  return Buffer.concat([data, Buffer.alloc(TAR_BLOCK_SIZE - rem, 0)])
}

function writeUtf8Field(buf: Buffer, offset: number, length: number, value: string): void {
  const raw = Buffer.from(value, 'utf8')
  raw.copy(buf, offset, 0, Math.min(raw.length, length))
}

function writeOctalField(buf: Buffer, offset: number, length: number, value: number): void {
  const digits = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0')
  buf.write(digits.slice(-(length - 1)), offset, length - 1, 'ascii')
  buf[offset + length - 1] = 0
}

function isAllZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false
  }
  return true
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarOctal(header.subarray(148, 156))
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!
    unsignedSum += byte
    signedSum += byte < 128 ? byte : byte - 256
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new Error('Invalid tar archive header checksum')
  }
}

function readNullTerminatedUtf8(buf: Buffer): string {
  const nul = buf.indexOf(0)
  return (nul === -1 ? buf : buf.subarray(0, nul)).toString('utf8')
}

function parseTarOctal(buf: Buffer): number {
  const str = readNullTerminatedUtf8(buf).trim()
  if (str === '') return 0
  const parsed = Number.parseInt(str, 8)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar octal field: ${str}`)
  }
  return parsed
}

function parseTarNumber(buf: Buffer): number {
  if ((buf[0]! & 0x80) !== 0) {
    // GNU base-256 big-endian integer encoding for files >= 8 GiB.
    let val = 0
    for (let i = 1; i < buf.length; i += 1) {
      val = val * 256 + buf[i]!
    }
    return val
  }
  return parseTarOctal(buf)
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

function truncateAsciiPath(text: string, maxBytes: number): string {
  const safe = text.replace(/[^\x20-\x7e]/gu, '_')
  return safe.length <= maxBytes ? safe : safe.slice(safe.length - maxBytes)
}

function sanitizeArchivePath(rawPath: string, isDir: boolean): string | null {
  if (rawPath.includes('\0')) {
    throw new Error('Archive entry contains NUL byte')
  }
  let normalized = rawPath.replace(/\\/gu, '/')
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2)
  }
  normalized = normalized.replace(/\/+$/u, '')
  if (normalized === '' || normalized === '.') {
    if (isDir) return null
    throw new Error(`Invalid archive file path: ${rawPath}`)
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) {
    throw new Error(`Archive entry path must be relative: ${rawPath}`)
  }
  const parts = normalized.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`Archive entry path escapes target directory: ${rawPath}`)
    }
  }
  return parts.join('/')
}

function assertInsideRoot(rootReal: string, candidate: string, rawPath: string): void {
  const rel = relative(rootReal, candidate)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Archive entry escapes target directory: ${rawPath}`)
  }
}

async function ensureSafeAncestors(rootReal: string, candidate: string, rawPath: string): Promise<void> {
  let probe = candidate
  for (;;) {
    try {
      const existing = await realpath(probe)
      assertInsideRoot(rootReal, existing, rawPath)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(probe)
      if (parent === probe) return
      probe = parent
    }
  }
}

async function ensureTargetNotSymlinkEscape(rootReal: string, destPath: string, rawPath: string): Promise<void> {
  const existing = await lstat(destPath).catch(() => null)
  if (existing?.isSymbolicLink()) {
    await rm(destPath, { force: true })
  } else if (existing) {
    const existingReal = await realpath(destPath)
    assertInsideRoot(rootReal, existingReal, rawPath)
  }
}

async function mkdirWithChown(
  dirPath: string,
  stopAtRoot: string | undefined,
  uid: number | undefined,
  gid: number | undefined,
): Promise<void> {
  if (uid === undefined || gid === undefined) {
    await mkdir(dirPath, { recursive: true, mode: 0o755 })
    return
  }
  const missing: string[] = []
  let cursor = resolve(dirPath)
  const stop = stopAtRoot ? resolve(stopAtRoot) : undefined
  for (;;) {
    const info = await lstat(cursor).catch(() => null)
    if (info !== null) break
    missing.push(cursor)
    if (stop && cursor === stop) break
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  await mkdir(dirPath, { recursive: true, mode: 0o755 })
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    await lchown(missing[i]!, uid, gid).catch(() => undefined)
  }
}

interface CompiledExclude {
  readonly segmentOnly: boolean
  readonly regex: RegExp
  readonly exactPrefix?: string
}

function compileExcludePatterns(patterns: readonly string[] | undefined): readonly CompiledExclude[] {
  if (!patterns || patterns.length === 0) return []
  const compiled: CompiledExclude[] = []
  for (const raw of patterns) {
    let cleaned = raw.trim().replace(/\\/gu, '/')
    while (cleaned.startsWith('./')) cleaned = cleaned.slice(2)
    cleaned = cleaned.replace(/^\/+|\/+$/gu, '')
    if (cleaned === '') continue
    const segmentOnly = !cleaned.includes('/')
    const hasGlob = /[*?]/u.test(cleaned)
    compiled.push({
      segmentOnly,
      regex: globToRegExp(cleaned),
      ...(!segmentOnly && !hasGlob ? { exactPrefix: cleaned } : {}),
    })
  }
  return compiled
}

function isExcluded(relPosix: string, matchers: readonly CompiledExclude[]): boolean {
  if (matchers.length === 0) return false
  const segments = relPosix.split('/')
  for (const m of matchers) {
    if (m.segmentOnly) {
      if (segments.some((seg) => m.regex.test(seg))) return true
    } else {
      if (m.exactPrefix !== undefined && (relPosix === m.exactPrefix || relPosix.startsWith(`${m.exactPrefix}/`))) {
        return true
      }
      if (m.regex.test(relPosix)) return true
    }
  }
  return false
}

function globToRegExp(pattern: string): RegExp {
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*'
        i += 1
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (/[.+^${}()|[\]\\]/u.test(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  out += '$'
  return new RegExp(out, 'u')
}
