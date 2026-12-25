interface RoutedHeader {
  readonly config?: { readonly provider?: string }
}

interface CompactionAgent {
  readonly session?: { requestHeader?(): RoutedHeader | undefined }
}

interface BasicCompaction {
  compactIfNeeded(agent: CompactionAgent, trigger: string, signal: AbortSignal): Promise<unknown>
  compactPressure(agent: CompactionAgent, header: RoutedHeader, signal: AbortSignal, requireBelowThreshold: boolean, ...extra: unknown[]): Promise<unknown>
}

interface PresetRegistry {
  serviceFor(agent: CompactionAgent, name: 'compaction'): unknown
}

interface HostContext {
  get(name: 'compaction' | 'agentPresets'): unknown
  on(name: string, listener: (event: { agent: CompactionAgent }, next: () => unknown) => unknown,
    options: { global: true; prepend: true }): () => void
}

// Cordis returns a fresh tracing proxy on get(). Key the guard by its service instance.
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

export interface ExternalCompactionPressureAdapter {
  install(ownsProvider: (provider: string | undefined) => boolean): () => Promise<void>
}

export function supportsExternalCompactionPressure(context: unknown): boolean {
  const ctx = context as Partial<HostContext> | undefined
  return typeof ctx?.get === 'function' && typeof ctx.on === 'function'
}

/** DSH 0.4.0-alpha.1 still has no per-provider opt-out for automatic compaction. */
export function createExternalCompactionPressureAdapter(context: unknown): ExternalCompactionPressureAdapter {
  const ctx = context as HostContext
  return {
    install(ownsProvider) {
      let active = true
      const guarded = new WeakMap<BasicCompaction, (engine: BasicCompaction) => void>()
      const references = new Set<WeakRef<BasicCompaction>>()
      const installGuard = (value: unknown) => {
        if (typeof value !== 'object' || value === null) return
        const engine = ((value as { [CORDIS_ORIGINAL]?: unknown })[CORDIS_ORIGINAL] ?? value) as BasicCompaction
        if (guarded.has(engine)) return
        const restore = guardBasicCompaction(engine, provider => active && ownsProvider(provider))
        if (restore === undefined) return
        guarded.set(engine, restore)
        references.add(new WeakRef(engine))
      }
      // Desktop compaction commonly lives inside a preset's isolated group.
      // Resolve the retained preset on each boundary so cold resume and preset
      // revision changes receive the same guard as a newly created agent.
      const before = ({ agent }: { agent: CompactionAgent }, next: () => unknown) => {
        if (active) {
          const presets = ctx.get('agentPresets') as Partial<PresetRegistry> | undefined
          installGuard(presets?.serviceFor?.(agent, 'compaction'))
          installGuard(ctx.get('compaction'))
        }
        return next()
      }
      // DSH 0.4.0-alpha.1 replaced `agent/request-error` with `agent/request-finish`;
      // register both so 0.3.x and 0.4.x runtimes install the guard before compaction.
      const stops = ['agent/pre-step', 'agent/request', 'agent/request-finish', 'agent/request-error'].map(name =>
        ctx.on(name, before, { global: true, prepend: true }))
      return async () => {
        if (!active) return
        active = false
        for (const stop of stops.reverse()) if (typeof stop === 'function') stop()
        for (const reference of references) {
          const engine = reference.deref()
          if (engine !== undefined) guarded.get(engine)?.(engine)
        }
        references.clear()
      }
    },
  }
}

function guardBasicCompaction(engine: BasicCompaction, ownsProvider: (provider: string | undefined) => boolean): ((engine: BasicCompaction) => void) | undefined {
  const { compactIfNeeded: auto, compactPressure: pressure } = engine
  if (typeof auto !== 'function' || typeof pressure !== 'function') return undefined
  // Guard the instance methods called by BasicCompaction's own listeners.
  // A virtual route sends prompts to a CLI-managed conversation, so reducing
  // the DSH mirror cannot lower the CLI's context. DSH uses the logged route
  // for ordinary pressure and overflow, and the proposed (already fixed)
  // step route for model switches. The live model can change mid-step.
  const restoreAuto = replaceMethod(engine, 'compactIfNeeded', function (this: BasicCompaction, agent, trigger, signal) {
    const current = agent.session?.requestHeader?.()?.config?.provider
    if ((trigger === 'pressure' || trigger === 'context-overflow') && ownsProvider(current)) return Promise.resolve(null)
    return auto.call(this, agent, trigger, signal)
  })
  if (restoreAuto === undefined) return undefined
  const restorePressure = replaceMethod(engine, 'compactPressure', function (this: BasicCompaction, agent, header, signal, required, ...extra) {
    if (ownsProvider(header.config?.provider)) return Promise.resolve(null)
    return pressure.call(this, agent, header, signal, required, ...extra)
  })
  if (restorePressure === undefined) {
    restoreAuto(engine)
    return undefined
  }
  return (target) => { restorePressure(target); restoreAuto(target) }
}

function replaceMethod<K extends keyof BasicCompaction>(engine: BasicCompaction, key: K, method: BasicCompaction[K]): ((engine: BasicCompaction) => void) | undefined {
  const original = Object.getOwnPropertyDescriptor(engine, key)
  if (!Reflect.defineProperty(engine, key, { configurable: true, writable: true, value: method })) return undefined
  return target => {
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== method) return
    if (original === undefined) Reflect.deleteProperty(target, key)
    else Object.defineProperty(target, key, original)
  }
}
