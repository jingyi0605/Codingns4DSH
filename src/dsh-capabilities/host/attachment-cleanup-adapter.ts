import { readService } from './session-deletion-adapter.js'

const ATTACHMENT_ID_PATTERN = /^sha256:([a-f0-9]{64})$/u

export interface DshAttachmentCleanupAdapter {
  /** Absolute `DSH_HOME/attachments/v1` root directory. */
  readonly root: string
  /** Optional request-image cache root directory if exposed by the attachment store. */
  readonly cacheRoot?: string
  imageObjectPath(sha256: string): string
  fileObjectPath(sha256: string): string
  fileAliasDirPath(sha256: string): string
}

export function extractAttachmentSha256(attachmentId: string): string | undefined {
  const match = ATTACHMENT_ID_PATTERN.exec(attachmentId)
  return match?.[1]
}

export function supportsAttachmentCleanup(context: unknown): boolean {
  return readAttachmentCleanupAdapter(context) !== undefined
}

export function readAttachmentCleanupAdapter(context: unknown): DshAttachmentCleanupAdapter | undefined {
  const attachments = readService(context, 'attachments')
  if (typeof attachments !== 'object' || attachments === null || Array.isArray(attachments)) return undefined
  const rawRoot = Reflect.get(attachments, 'root')
  if (typeof rawRoot !== 'string' || rawRoot.trim() === '' || !isAbsolutePath(rawRoot)) return undefined
  const root = rawRoot
  const rawCacheRoot = Reflect.get(attachments, 'cacheRoot')
  const cacheRoot = typeof rawCacheRoot === 'string' && rawCacheRoot.trim() !== '' && isAbsolutePath(rawCacheRoot)
    ? rawCacheRoot
    : undefined

  return {
    root,
    ...(cacheRoot === undefined ? {} : { cacheRoot }),
    imageObjectPath(sha256: string): string {
      assertSha256Hex(sha256)
      return joinPath(root, 'objects', sha256.slice(0, 2), sha256)
    },
    fileObjectPath(sha256: string): string {
      assertSha256Hex(sha256)
      return joinPath(root, 'file-objects', sha256.slice(0, 2), sha256)
    },
    fileAliasDirPath(sha256: string): string {
      assertSha256Hex(sha256)
      return joinPath(root, 'files', sha256.slice(0, 2), sha256)
    },
  }
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\')
}

function joinPath(base: string, ...segments: readonly string[]): string {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  const trimmedBase = base.replace(/[\\/]+$/u, '')
  return [trimmedBase, ...segments].join(sep)
}

function assertSha256Hex(sha256: string): void {
  if (!/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new Error(`Invalid attachment sha256 digest: ${sha256}`)
  }
}
