import type {
  RoleAvatarGenerateRequest,
  RoleAvatarGenerateResult,
  RoleInstructionsGenerateRequest,
  RoleInstructionsGenerateResult,
  RoleAvatarUploadRequest,
  RoleAvatarUploadResult,
  RolesDeleteResult,
  RolesGetResult,
  RolesListResult,
  RolesSaveResult,
  SaveAgentRoleInput,
} from '../../shared/contracts/agent-role.js'
import type { CodingNsRpcClient } from '../features/types.js'
import { callCodingNsRpcResult } from '../rpc-call.js'

async function callRolesRpc<T>(
  rpc: CodingNsRpcClient,
  endpoint: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const result = await callCodingNsRpcResult(rpc, endpoint, payload, signal)
  if (!result.ok) {
    throw new Error(result.error.message || `RPC ${endpoint} failed`)
  }
  return result.value as T
}

export async function listRolesRpc(
  rpc: CodingNsRpcClient,
  locale?: string,
  signal?: AbortSignal,
): Promise<RolesListResult> {
  return callRolesRpc<RolesListResult>(
    rpc,
    'roles/list',
    locale === undefined ? {} : { locale },
    signal,
  )
}

export async function getRoleRpc(
  rpc: CodingNsRpcClient,
  slug: string,
  signal?: AbortSignal,
): Promise<RolesGetResult> {
  return callRolesRpc<RolesGetResult>(rpc, 'roles/get', { slug }, signal)
}

export async function saveRoleRpc(
  rpc: CodingNsRpcClient,
  input: SaveAgentRoleInput,
  signal?: AbortSignal,
): Promise<RolesSaveResult> {
  return callRolesRpc<RolesSaveResult>(rpc, 'roles/save', input, signal)
}

export async function deleteRoleRpc(
  rpc: CodingNsRpcClient,
  slug: string,
  signal?: AbortSignal,
): Promise<RolesDeleteResult> {
  return callRolesRpc<RolesDeleteResult>(rpc, 'roles/delete', { slug }, signal)
}

export async function uploadRoleAvatarRpc(
  rpc: CodingNsRpcClient,
  request: RoleAvatarUploadRequest,
  signal?: AbortSignal,
): Promise<RoleAvatarUploadResult> {
  return callRolesRpc<RoleAvatarUploadResult>(rpc, 'roles/avatar/upload', request, signal)
}

export async function generateRoleAvatarRpc(
  rpc: CodingNsRpcClient,
  request: RoleAvatarGenerateRequest,
  signal?: AbortSignal,
): Promise<RoleAvatarGenerateResult> {
  return callRolesRpc<RoleAvatarGenerateResult>(rpc, 'roles/avatar/generate', request, signal)
}

export async function generateRoleInstructionsRpc(
  rpc: CodingNsRpcClient,
  request: RoleInstructionsGenerateRequest,
  signal?: AbortSignal,
): Promise<RoleInstructionsGenerateResult> {
  return callRolesRpc<RoleInstructionsGenerateResult>(rpc, 'roles/instructions/generate', request, signal)
}
