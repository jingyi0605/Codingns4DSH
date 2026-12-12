/**
 * 「中转访问服务」面板里给普通用户看的状态和错误文案。
 *
 * Host RPC 和 Control API 的原始错误是给工程师排查用的，例如
 * `Control API 请求失败 (401)`、`fetch failed`；面板只展示能让用户知道下一步
 * 该做什么的话。无法识别的错误仍保留原文，避免把真实原因吞掉。
 */

/** 本机（当前 Host）在中转服务上的接入状态。 */
export type RelayHostAccessState = 'online' | 'recovering' | 'offline'

/** `auth/dsh/device/status` 的返回结构。 */
export interface RelayHostDeviceStatus {
  readonly device: unknown
  readonly online: boolean
}

/** 运行时在、信令断开 → 正在自动恢复；运行时不在 → 未接入。 */
export function resolveRelayHostAccess(status: RelayHostDeviceStatus): RelayHostAccessState {
  if (status.online) return 'online'
  return status.device === null || status.device === undefined ? 'offline' : 'recovering'
}

export const RELAY_HOST_ACCESS_LABEL_KEYS: Readonly<Record<RelayHostAccessState, string>> = {
  online: 'relay.hostAccessOnline',
  recovering: 'relay.hostAccessRecovering',
  offline: 'relay.hostAccessOffline',
}

/** 登录时 401/403 表示账号或密码错误；其它操作里表示登录已失效。 */
export type RelayErrorContext = 'login' | 'session'

const NETWORK_ERROR_PATTERN = /fetch failed|failed to fetch|networkerror|load failed|econnrefused|enotfound|etimedout|eai_again|econnreset|socket hang up/iu
const CONTROL_API_STATUS_PATTERN = /Control API 请求失败 \((\d{3})\)/u

/** 把 RPC 错误换成面板文案键；返回 null 表示没有更合适的说法，直接展示原文。 */
export function relayErrorMessageKey(error: unknown, context: RelayErrorContext): string | null {
  const code = readErrorCode(error)
  const message = error instanceof Error ? error.message : String(error)
  if (code === 'DSH_DEVICE_OFFLINE') return 'relay.error.hostOffline'
  if (code === 'CODINGNS_RPC_UNAUTHENTICATED') return 'relay.error.sessionExpired'
  const status = Number(CONTROL_API_STATUS_PATTERN.exec(message)?.[1] ?? Number.NaN)
  if (status === 401 || status === 403) return context === 'login' ? 'relay.error.badCredentials' : 'relay.error.sessionExpired'
  if (status === 429) return 'relay.error.tooManyRequests'
  if (status >= 500 && status <= 599) return 'relay.error.serverError'
  if (NETWORK_ERROR_PATTERN.test(message)) return 'relay.error.unreachable'
  return null
}

function readErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : ''
}
