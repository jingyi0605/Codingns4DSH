import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import {
  ROLE_AVATAR_HTTP_PATH,
  isBuiltinRoleAvatar,
  isCustomRoleAvatar,
  type BuiltinRoleAvatarId,
} from '../../shared/contracts/agent-role.js'
import { BUILTIN_ROLE_AVATAR_ASSETS } from '../../shared/builtin-role-avatar-svgs.js'
import type { RoleStore } from './store.js'

export interface BuiltinRoleAvatarPayload {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly contentType: 'image/svg+xml' | 'image/webp'
}

export type ReadBuiltinRoleAvatar = (avatarId: string) => Promise<Uint8Array<ArrayBuffer> | BuiltinRoleAvatarPayload>

/**
 * Exact-path HTTP handler for built-in and custom/AI-generated role avatars.
 *
 * Served via `/api/codingns/roles/avatar?avatar=builtin:<id>` or `?avatar=custom:<filename>`.
 * All responses include strict `X-Content-Type-Options: nosniff`; custom and SVG avatars
 * also carry `Content-Security-Policy: sandbox; default-src 'none'`.
 */
export function createRoleAvatarHandler(
  store: RoleStore,
  readBuiltin: ReadBuiltinRoleAvatar = readInstalledBuiltinRoleAvatar,
): (request: Request) => Promise<Response> {
  const builtinCache = new Map<string, Promise<BuiltinRoleAvatarPayload>>()

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (url.pathname !== ROLE_AVATAR_HTTP_PATH) {
      return new Response(null, { status: 404 })
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    const avatar = url.searchParams.get('avatar')?.trim() ?? ''
    if (isBuiltinRoleAvatar(avatar)) {
      const id = avatar.slice('builtin:'.length)
      try {
        let pending = builtinCache.get(id)
        if (pending === undefined) {
          pending = Promise.resolve().then(async () => normalizeBuiltinPayload(id, await readBuiltin(id)))
          builtinCache.set(id, pending)
          void pending.catch(() => {
            if (builtinCache.get(id) === pending) builtinCache.delete(id)
          })
        }
        const payload = await pending
        return new Response(request.method === 'HEAD' ? null : payload.bytes, {
          headers: {
            'Content-Type': payload.contentType,
            'Content-Length': String(payload.bytes.byteLength),
            'Cache-Control': 'private, max-age=3600',
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
          },
        })
      } catch {
        return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } })
      }
    }
    if (isCustomRoleAvatar(avatar)) {
      const filename = avatar.slice('custom:'.length)
      const stored = await store.readCustomAvatar(filename)
      if (stored === null) return new Response(null, { status: 404 })
      return new Response(request.method === 'HEAD' ? null : stored.bytes, {
        headers: {
          'Content-Type': stored.contentType,
          'Content-Length': String(stored.bytes.byteLength),
          'Cache-Control': 'private, max-age=86400, immutable',
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    return new Response(null, { status: 400 })
  }
}

function normalizeBuiltinPayload(
  avatarId: string,
  result: Uint8Array<ArrayBuffer> | BuiltinRoleAvatarPayload,
): BuiltinRoleAvatarPayload {
  if (result instanceof Uint8Array) {
    const fallbackType = BUILTIN_ROLE_AVATAR_ASSETS[avatarId as BuiltinRoleAvatarId]?.contentType ?? 'image/svg+xml'
    return { bytes: result, contentType: fallbackType }
  }
  return result
}

async function readInstalledBuiltinRoleAvatar(avatarId: string): Promise<BuiltinRoleAvatarPayload> {
  const asset = BUILTIN_ROLE_AVATAR_ASSETS[avatarId as BuiltinRoleAvatarId]
  const contentType = asset?.contentType ?? 'image/svg+xml'
  const ext = contentType === 'image/webp' ? 'webp' : 'svg'
  try {
    const root = dirname(createRequire(import.meta.url).resolve('@jingyi0605/dsh-more-agents/package.json'))
    const buffer = await readFile(join(root, 'assets', 'role-avatars', `${avatarId}.${ext}`))
    const bytes = new Uint8Array(buffer.byteLength)
    bytes.set(buffer)
    return { bytes, contentType }
  } catch (error) {
    if (asset !== undefined) {
      const bytes = decodeDataUrlBytes(asset.dataUrl)
      return { bytes, contentType: asset.contentType }
    }
    throw error
  }
}

function decodeDataUrlBytes(dataUrl: string): Uint8Array<ArrayBuffer> {
  if (dataUrl.startsWith('data:image/webp;base64,')) {
    const buf = Buffer.from(dataUrl.slice('data:image/webp;base64,'.length), 'base64')
    const bytes = new Uint8Array(buf.byteLength)
    bytes.set(buf)
    return bytes
  }
  const encoded = dataUrl.replace(/^data:image\/svg\+xml;charset=utf-8,/u, '')
  const utf8 = new TextEncoder().encode(decodeURIComponent(encoded))
  const bytes = new Uint8Array(utf8.byteLength)
  bytes.set(utf8)
  return bytes
}
