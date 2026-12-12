import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  CrossHostEndpointId,
  CrossHostSessionBinding,
} from '../../../shared/contracts/cross-host-agent.js'

interface PersistedBindingFile {
  readonly version: 1
  readonly bindings: readonly CrossHostSessionBinding[]
}

/**
 * Hub-side persistent store of all N-to-M cross-host session bindings.
 *
 * Stores only routing identities and metadata (zero credentials or conversation text).
 */
export class CrossHostBindingStore {
  private loaded = false
  private readonly byBindingId = new Map<string, CrossHostSessionBinding>()
  private readonly byUiSessionId = new Map<string, CrossHostSessionBinding>()
  private readonly byAgentKey = new Map<string, CrossHostSessionBinding>()
  private readonly listeners = new Set<() => void>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown
      if (!isPersistedBindingFile(parsed)) return
      for (const item of parsed.bindings) {
        if (isValidBinding(item)) this.index(item)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  listSync(): readonly CrossHostSessionBinding[] {
    return [...this.byBindingId.values()].map(cloneBinding)
  }

  async list(): Promise<readonly CrossHostSessionBinding[]> {
    await this.load()
    return this.listSync()
  }

  getByBindingIdSync(bindingId: string): CrossHostSessionBinding | null {
    const found = this.byBindingId.get(bindingId)
    return found === undefined ? null : cloneBinding(found)
  }

  async getByBindingId(bindingId: string): Promise<CrossHostSessionBinding | null> {
    await this.load()
    return this.getByBindingIdSync(bindingId)
  }

  getByUiSessionIdSync(uiSessionId: string): CrossHostSessionBinding | null {
    const found = this.byUiSessionId.get(uiSessionId)
    return found === undefined ? null : cloneBinding(found)
  }

  async getByUiSessionId(uiSessionId: string): Promise<CrossHostSessionBinding | null> {
    await this.load()
    return this.getByUiSessionIdSync(uiSessionId)
  }

  getByAgentSessionSync(agentHostId: CrossHostEndpointId, agentSessionId: string): CrossHostSessionBinding | null {
    const found = this.byAgentKey.get(agentKey(agentHostId, agentSessionId))
    return found === undefined ? null : cloneBinding(found)
  }

  listByAgentHostSync(agentHostId: CrossHostEndpointId): readonly CrossHostSessionBinding[] {
    return [...this.byBindingId.values()]
      .filter((binding) => binding.agentHostId === agentHostId)
      .map(cloneBinding)
  }

  listByWorkspaceSync(workspaceHostId: CrossHostEndpointId, workspaceId: string): readonly CrossHostSessionBinding[] {
    return [...this.byBindingId.values()]
      .filter((binding) => binding.workspaceHostId === workspaceHostId && binding.workspaceId === workspaceId)
      .map(cloneBinding)
  }

  async put(binding: CrossHostSessionBinding): Promise<CrossHostSessionBinding> {
    await this.load()
    const cloned = cloneBinding(binding)
    const previous = this.byBindingId.get(cloned.bindingId)
    if (previous !== undefined) this.unindex(previous)
    this.index(cloned)
    await this.persist()
    this.notify()
    return cloneBinding(cloned)
  }

  async update(
    bindingId: string,
    patch: Partial<Pick<CrossHostSessionBinding, 'workspaceAnchorSessionId' | 'workspacePath' | 'archived' | 'updatedAt'>>,
  ): Promise<CrossHostSessionBinding | null> {
    await this.load()
    const current = this.byBindingId.get(bindingId)
    if (current === undefined) return null
    const next: CrossHostSessionBinding = {
      ...current,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    }
    this.unindex(current)
    this.index(next)
    await this.persist()
    this.notify()
    return cloneBinding(next)
  }

  async removeByBindingId(bindingId: string): Promise<CrossHostSessionBinding | null> {
    await this.load()
    const current = this.byBindingId.get(bindingId)
    if (current === undefined) return null
    this.unindex(current)
    await this.persist()
    this.notify()
    return cloneBinding(current)
  }

  async removeByUiSessionId(uiSessionId: string): Promise<CrossHostSessionBinding | null> {
    await this.load()
    const current = this.byUiSessionId.get(uiSessionId)
    if (current === undefined) return null
    return this.removeByBindingId(current.bindingId)
  }

  async removeByHost(hostId: CrossHostEndpointId): Promise<readonly CrossHostSessionBinding[]> {
    await this.load()
    const removed: CrossHostSessionBinding[] = []
    for (const binding of [...this.byBindingId.values()]) {
      if (binding.agentHostId === hostId || binding.workspaceHostId === hostId) {
        this.unindex(binding)
        removed.push(cloneBinding(binding))
      }
    }
    if (removed.length > 0) {
      await this.persist()
      this.notify()
    }
    return removed
  }

  private index(binding: CrossHostSessionBinding): void {
    this.byBindingId.set(binding.bindingId, binding)
    this.byUiSessionId.set(binding.uiSessionId, binding)
    this.byAgentKey.set(agentKey(binding.agentHostId, binding.agentSessionId), binding)
  }

  private unindex(binding: CrossHostSessionBinding): void {
    this.byBindingId.delete(binding.bindingId)
    if (this.byUiSessionId.get(binding.uiSessionId)?.bindingId === binding.bindingId) {
      this.byUiSessionId.delete(binding.uiSessionId)
    }
    const key = agentKey(binding.agentHostId, binding.agentSessionId)
    if (this.byAgentKey.get(key)?.bindingId === binding.bindingId) {
      this.byAgentKey.delete(key)
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* listener failure must not break store updates */ }
    }
  }

  private async persist(): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      const payload: PersistedBindingFile = {
        version: 1,
        bindings: [...this.byBindingId.values()],
      }
      await mkdir(dirname(this.filePath), { recursive: true })
      const tempPath = `${this.filePath}.${randomUUID()}.tmp`
      await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(tempPath, this.filePath)
    })
    this.writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }
}

function agentKey(agentHostId: string, agentSessionId: string): string {
  return `${agentHostId}\0${agentSessionId}`
}

function cloneBinding(binding: CrossHostSessionBinding): CrossHostSessionBinding {
  return { ...binding }
}

function isPersistedBindingFile(value: unknown): value is PersistedBindingFile {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { version?: unknown }).version === 1
    && Array.isArray((value as { bindings?: unknown }).bindings)
}

function isValidBinding(value: unknown): value is CrossHostSessionBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.bindingId === 'string' && rec.bindingId.trim() !== ''
    && typeof rec.agentHostId === 'string' && rec.agentHostId.trim() !== ''
    && typeof rec.agentSessionId === 'string' && rec.agentSessionId.trim() !== ''
    && typeof rec.agentScratchWorkspaceId === 'string'
    && typeof rec.agentScratchCwd === 'string'
    && typeof rec.uiSessionId === 'string' && rec.uiSessionId.trim() !== ''
    && typeof rec.workspaceHostId === 'string' && rec.workspaceHostId.trim() !== ''
    && typeof rec.workspaceId === 'string' && rec.workspaceId.trim() !== ''
    && typeof rec.workspacePath === 'string'
    && typeof rec.workspaceAnchorSessionId === 'string' && rec.workspaceAnchorSessionId.trim() !== ''
    && typeof rec.createdAt === 'number'
    && typeof rec.updatedAt === 'number'
}
