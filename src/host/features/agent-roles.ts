import type { FeatureModule } from '../../shared/contracts/feature.js'
import { isCodingNsOwnerPeer } from '../../dsh-capabilities/host/connection-peer-adapter.js'
import { createNativeLlmTextAdapter } from '../../dsh-capabilities/host/llm-text-adapter.js'
import type {
  RoleAvatarGenerateRequest,
  RoleAvatarUploadRequest,
  RoleInstructionsGenerateRequest,
  RoleUpdateApprovalResolveRequest,
  SaveAgentRoleInput,
} from '../../shared/contracts/agent-role.js'
import { getAdapterRegistry } from '../cli-adapters/registry-holder.js'
import { notifyAgentRoleBridgeChanged, setAgentRoleBridge } from '../cli-bridge/agent-role-bridge-holder.js'
import { CodingNsRpcError } from '../rpc-table.js'
import {
  AgentRoleToolExecutor,
  RoleUpdateApprovalCoordinator,
  createNativeAgentRoleTools,
} from '../roles/agent-tools.js'
import { createRoleAvatarHandler } from '../roles/avatar-assets.js'
import { AgentRoleService } from '../roles/service.js'
import type { CodingNsHostServices } from './types.js'

export interface AgentRolesFeatureOptions {
  readonly service?: AgentRoleService
  readonly approvalTimeoutMs?: number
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

      const approvals = new RoleUpdateApprovalCoordinator(service, {
        ...(options.approvalTimeoutMs === undefined ? {} : { timeoutMs: options.approvalTimeoutMs }),
        onChanged: (event) => {
          context.services.events?.emit?.('codingns/role-approval-changed', event)
        },
      })
      context.resources.add(() => approvals.dispose())

      const toolExecutor = new AgentRoleToolExecutor(service, approvals)
      const isAgentRolesAvailable = (): boolean => !lifetime.signal.aborted
        && context.services.settings?.get().modules.agentRoles !== false
      const executeRoleTool: AgentRoleToolExecutor['execute'] = async (request) => {
        if (!isAgentRolesAvailable()) {
          return {
            ok: false,
            errorCode: 'ROLE_MODULE_DISABLED',
            message: 'Custom Agent Roles module is disabled.',
          }
        }
        return toolExecutor.execute(request)
      }
      setAgentRoleBridge({
        available: isAgentRolesAvailable,
        execute: executeRoleTool,
      })
      if (typeof context.services.settings?.watch === 'function') {
        let previousAvailable = isAgentRolesAvailable()
        context.resources.add(context.services.settings.watch(() => {
          const nextAvailable = isAgentRolesAvailable()
          if (nextAvailable !== previousAvailable) {
            previousAvailable = nextAvailable
            notifyAgentRoleBridgeChanged()
          }
        }))
      }
      context.resources.add(() => {
        setAgentRoleBridge(undefined)
      })

      const dshContext = context.services.dshContext as
        | {
            readonly connection?: unknown
            readonly inject?: (
              services: readonly string[],
              callback: (scoped: {
                readonly get?: (name: string) => unknown
                readonly tools?: { register(definition: Record<string, unknown>): unknown }
                readonly effect?: (fn: () => unknown, label?: string) => unknown
              }) => unknown,
            ) => { dispose?: () => void } | undefined
          }
        | undefined
      if (dshContext && typeof dshContext.inject === 'function') {
        const directDisposers: Array<() => void> = []
        let effectBound = false
        const toolsScope = dshContext.inject(['tools'], (scoped) => {
          const tools = (scoped.tools ?? scoped.get?.('tools')) as
            | { register(definition: Record<string, unknown>): unknown }
            | undefined
          if (!tools || typeof tools.register !== 'function') return
          const registered: Array<() => void> = []
          for (const tool of createNativeAgentRoleTools({ execute: executeRoleTool })) {
            const dispose = tools.register(tool)
            if (typeof dispose === 'function') {
              registered.push(dispose as () => void)
              directDisposers.push(dispose as () => void)
            }
          }
          if (typeof scoped.effect === 'function') {
            effectBound = true
            scoped.effect(() => () => {
              for (const dispose of registered.splice(0).reverse()) dispose()
            }, 'CodingNS Agent Roles native tools')
          }
        })
        context.resources.add(() => {
          if (toolsScope && typeof toolsScope.dispose === 'function') {
            toolsScope.dispose()
          }
          if (!effectBound) {
            for (const dispose of directDisposers.splice(0).reverse()) dispose()
          }
        })
      }

      const connection = dshContext?.connection
      const requireOwner = (rpcContext: unknown): void => {
        const peer = isRecord(rpcContext) ? rpcContext.peer : undefined
        if (connection !== undefined && !isCodingNsOwnerPeer(connection, peer)) {
          throw new CodingNsRpcError(
            'CODINGNS_RPC_FORBIDDEN',
            'Role update approval requires the Host owner.',
          )
        }
      }

      const unregister = context.services.rpc.register('roles', async (action, payload, rpcContext) => {
        if (!isAgentRolesAvailable()) {
          throw new CodingNsRpcError('ROLE_MODULE_DISABLED', 'Custom Agent Roles module is disabled.')
        }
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
          case 'approval/pending':
            return { requests: approvals.listPending(), revision: approvals.currentRevision }
          case 'approval/watch': {
            const signal = isRecord(rpcContext) && rpcContext.signal instanceof AbortSignal ? rpcContext.signal : undefined
            const sinceRevision = typeof record.sinceRevision === 'number' ? record.sinceRevision : undefined
            const waitMs = typeof record.waitMs === 'number' ? record.waitMs : undefined
            return approvals.waitForChange({
              ...(sinceRevision === undefined ? {} : { sinceRevision }),
              ...(waitMs === undefined ? {} : { waitMs }),
              ...(signal === undefined ? {} : { signal: AbortSignal.any([lifetime.signal, signal]) }),
            })
          }
          case 'approval/resolve': {
            requireOwner(rpcContext)
            return approvals.resolve(record as unknown as RoleUpdateApprovalResolveRequest)
          }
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
