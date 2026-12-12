import type { FeatureModule } from '../../shared/contracts/feature.js'
import { createNativeLlmTextAdapter } from '../../dsh-capabilities/host/llm-text-adapter.js'
import type {
  RoleAvatarGenerateRequest,
  RoleAvatarUploadRequest,
  RoleInstructionsGenerateRequest,
  SaveAgentRoleInput,
} from '../../shared/contracts/agent-role.js'
import { getAdapterRegistry } from '../cli-adapters/registry-holder.js'
import { CodingNsRpcError } from '../rpc-table.js'
import { createRoleAvatarHandler } from '../roles/avatar-assets.js'
import { AgentRoleService } from '../roles/service.js'
import type { CodingNsHostServices } from './types.js'

export interface AgentRolesFeatureOptions {
  readonly service?: AgentRoleService
}

export function createAgentRolesFeature(options: AgentRolesFeatureOptions = {}): FeatureModule<CodingNsHostServices> {
  return {
    descriptor: {
      name: 'agentRoles',
      version: '0.1.0',
      enabledByDefault: true,
      dependencies: [],
      runtime: 'host',
      requires: [{ capability: 'llm.text', required: false, fallback: 'degrade' }],
    },
    async start(context) {
      const lifetime = new AbortController()
      context.resources.add(() => lifetime.abort())
      const service = options.service ?? context.services.agentRoles ?? new AgentRoleService({
        llmText: () => context.services.dshContext === undefined
          ? undefined
          : createNativeLlmTextAdapter(context.services.dshContext, context.services.dshVersion ?? '0.2.3-alpha.4'),
        avatarAdapterRunner: () => getAdapterRegistry(),
      })
      // Prime cache immediately so synchronous prompt-assembly and delegation hooks have roles ready.
      await service.refresh()

      const emitChanged = (): void => {
        context.services.events?.emit?.('codingns/roles-changed', { revision: service.store.currentRevision })
      }
      context.resources.add(service.store.subscribe(emitChanged))
      context.resources.add(service.store.watch(() => {
        void service.refresh().catch(() => undefined)
      }))

      if (context.services.registerRoleAvatarRoute !== undefined) {
        const disposeRoute = context.services.registerRoleAvatarRoute(createRoleAvatarHandler(service.store))
        context.resources.add(disposeRoute)
      }

      const unregister = context.services.rpc.register('roles', async (action, payload) => {
        const record = isRecord(payload) ? payload : {}
        switch (action) {
          case 'list':
            return service.list(typeof record.locale === 'string' ? record.locale : undefined)
          case 'get': {
            const slug = typeof record.slug === 'string' ? record.slug : ''
            return { role: await service.get(slug) }
          }
          case 'save':
            return service.save(record as unknown as SaveAgentRoleInput)
          case 'delete': {
            const slug = typeof record.slug === 'string' ? record.slug : ''
            return service.delete(slug)
          }
          case 'avatar/upload':
            return service.uploadAvatar(record as unknown as RoleAvatarUploadRequest)
          case 'avatar/generate':
            return service.generateAvatar(record as unknown as RoleAvatarGenerateRequest, lifetime.signal)
          case 'instructions/generate':
            return service.generateInstructions(record as unknown as RoleInstructionsGenerateRequest, lifetime.signal)
          default:
            throw new CodingNsRpcError('ROLE_UNKNOWN_ACTION', `Unknown roles RPC action: ${action}`)
        }
      })
      context.resources.add(unregister)
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
